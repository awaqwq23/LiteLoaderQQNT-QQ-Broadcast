"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// The renderer may change the delivery mode, never the path behind a file picker grant.
const grants = new WeakMap();
function grant(sender, account, file) {
    if (!grants.has(sender)) grants.set(sender, new Map());
    for (const [token, existing] of grants.get(sender)) {
        if (existing.account === account && existing.file === file) return { ...file, token };
    }
    const token = randomUUID();
    grants.get(sender).set(token, { account, file });
    return { ...file, token };
}

async function describe(filePath, type = "file") {
    if (!["file", "voice", "image"].includes(type) || typeof filePath !== "string" || !path.isAbsolute(filePath)
        || /^[\\/]{2}/.test(filePath) || filePath.slice(path.parse(filePath).root.length).includes(":")) {
        throw new Error("请指定本机文件的绝对路径和 file、image 或 voice 类型。");
    }
    const stat = await fs.lstat(filePath);
    if (!stat.isFile() || !stat.size) throw new Error("附件为空或不是普通文件：" + filePath);
    return { type, path: filePath, size: stat.size, mtimeMs: stat.mtimeMs };
}

async function verify(file) {
    const current = await describe(file.path, file.type);
    if (file.size !== current.size || file.mtimeMs !== current.mtimeMs) {
        throw new Error("附件已变更，请重新选择：" + file.path);
    }
    if (file.type === "voice" && !globalThis.__qqVoiceV1?.prepare) {
        throw new Error("请安装并启用 QQ 语音助手，或改为发送普通文件。");
    }
    return current;
}

async function collect(sender, account, texts, attachments = []) {
    if (!Array.isArray(texts) || !texts.every(m => typeof m === "string") || !Array.isArray(attachments)) {
        throw new Error("消息格式错误。");
    }
    const result = [...texts];
    for (const item of attachments) {
        const ref = grants.get(sender)?.get(item.token);
        if (!ref || ref.account !== account) throw new Error("附件选择已失效，请重新选择。");
        if (ref.file.type === "forward") {
            result.push(ref.file);
            continue;
        }
        if (!["file", "image", "voice"].includes(item.type)) throw new Error("附件类型无效。");
        const file = await verify({ ...ref.file, type: item.type });
        if (file.type === "voice") await globalThis.__qqVoiceV1.prepare(file.path);
        result.push(file);
    }
    return result;
}

async function collectParts(sender, account, parts) {
    if (!Array.isArray(parts)) throw new Error("消息顺序格式错误。");
    const attachments = await collect(sender, account, [], parts.filter(m => typeof m !== "string"));
    let index = 0;
    return parts.map(m => typeof m === "string" ? m : attachments[index++]);
}

async function element(file, bridge) {
    await verify(file);
    if (file.type === "image") return bridge.preparePicture(file.path);
    if (file.type === "voice" && file.prepared) {
        return { elementType: 4, elementId: "", pttElement: { ...file.prepared, filePath: file.path, fileName: path.basename(file.path) } };
    }
    if (file.type === "voice") return globalThis.__qqVoiceV1.prepare(file.path);
    return {
        elementType: 3, elementId: "",
        fileElement: { fileName: path.basename(file.path), filePath: file.path, fileSize: String(file.size), folderId: "" },
    };
}

async function readDraft(filename, account, lists, contacts) {
    if ((await fs.stat(filename)).size > 1024 * 1024) throw new Error("草稿不能超过 1 MB。");
    const draft = JSON.parse((await fs.readFile(filename, "utf8")).replace(/^\uFEFF/, ""));
    if (draft?.version !== 1 || typeof (draft.text ?? "") !== "string" || !Array.isArray(draft.attachments ?? [])) {
        throw new Error("需要版本 1 的 JSON 草稿。");
    }
    if (draft.account != null && String(draft.account) !== account) throw new Error("草稿指定的 QQ 账号与当前账号不符。");
    const list = lists.find(l => l.id === draft.listId);
    if (draft.listId != null && (!list || draft.recipients != null)) throw new Error("名单无效，或同时指定了名单和收件人。");
    const recipients = list?.members ?? draft.recipients ?? [];
    if (!Array.isArray(recipients)) throw new Error("收件人须为数组。");
    const keys = recipients.map(r => {
        if (!list && !contacts.some(c => c.kind === r.kind && c.peer === String(r.peer))) {
            throw new Error("通讯录中找不到收件人，请先刷新通讯录并核对号码。");
        }
        return r.kind + ":" + r.peer;
    });
    const s = draft.schedule;
    if (s && (!list || !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.clock)
        || (s.endClock != null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(s.endClock))
        || !Array.isArray(s.days) || !s.days.length || s.days.some(d => !Number.isInteger(d) || d < 0 || d > 6))) {
        throw new Error("定时草稿需要有效的 listId、HH:mm 时间和星期数组（周一 0 至周日 6）。");
    }
    if (draft.parts !== undefined && (!Array.isArray(draft.parts) || draft.text != null || draft.attachments != null)) {
        throw new Error("parts 必须是有序数组，不能同时指定 text 或 attachments。");
    }
    const attachments = [], order = [];
    for (const item of draft.parts ?? draft.attachments ?? []) {
        if (draft.parts && typeof item === "string") order.push(item);
        else {
            order.push(attachments.length);
            attachments.push(await describe(item.path, item.type));
        }
    }
    return { keys, text: draft.text || "", listId: list?.id, schedule: s, attachments,
        order: draft.parts ? order : undefined, merge: draft.merge === true };
}

module.exports = { grant, describe, verify, collect, collectParts, element, readDraft };
