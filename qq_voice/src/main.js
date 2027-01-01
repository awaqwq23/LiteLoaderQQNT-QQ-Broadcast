"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { ipcMain, BrowserWindow, dialog, app } = require("electron");
const { NtBridge } = require("./nt_bridge");
const { createVoiceService, saveAudio } = require("./audio");

const outbox = path.join(LiteLoader.plugins.qq_voice.path.data, "outbox");
const service = createVoiceService(outbox);
const bridge = new NtBridge();
globalThis.__qqVoiceV1 = Object.freeze({ prepare: service.prepare, preview: service.preview });
service.cleanup().catch(err => console.warn("[qq_voice]", err.message));

const formats = ["mp4", "m4a", "mp3", "wav", "silk"];
const audio = ["amr", "silk", "wav", "mp3", "m4a", "mp4", "aac", "ogg", "opus", "flac", "wma", "webm"];
const sessions = new WeakMap();

async function choose(win, title, directory) {
    const result = await dialog.showOpenDialog(win, {
        title, defaultPath: directory, properties: ["openFile"],
        filters: [{ name: "音频与视频", extensions: audio }, { name: "所有文件", extensions: ["*"] }],
    });
    return result.filePaths[0];
}

ipcMain.handle("qq_voice:contacts", async ({ sender }, refresh) => {
    const initial = await bridge.probeMainWindowStore();
    const account = initial.auth?.uin;
    if (!account) throw new Error("请先登录并打开 QQ 主窗口。");
    const contacts = refresh ? await bridge.fetchAllContacts() : [...initial.friends, ...initial.groups];
    const session = { account, contacts };
    sessions.set(sender, session);
    return { account, contacts: contacts.map(({ kind, name, peer }) => ({ kind, name, peer })) };
});

ipcMain.handle("qq_voice:send", async ({ sender }, { account, kind, peer }) => {
    const session = sessions.get(sender);
    const target = session?.contacts.find(c => c.kind === kind && c.peer === peer);
    if (!target || session.account !== account) throw new Error("请刷新并重新选择收件人。");
    const win = BrowserWindow.fromWebContents(sender);
    const input = await choose(win, "选择要作为 QQ 语音发送的音频");
    if (!input) return;
    const element = await service.prepare(input);
    const confirm = await dialog.showMessageBox(win, {
        type: "question", buttons: ["取消", "发送语音"], defaultId: 0, cancelId: 0,
        message: "发给" + (kind === "group" ? "群聊" : "好友") + "「" + target.name + "」(" + peer + ")？",
        detail: "发送账号 " + account + "\n" + input + "\n时长 " + element.pttElement.duration + " 秒",
    });
    if (confirm.response !== 1) return;
    const current = await bridge.probeMainWindowStore();
    if (current.auth?.uin !== account) throw new Error("登录账号已变更，请刷新重试。");
    return bridge.sendElement(kind, peer, element, target.uid, () => bridge.getAuth().uin === account);
});

async function findCachedVoice({ filePath, md5, account }) {
    if (typeof filePath === "string" && path.isAbsolute(filePath) && !/^[\\/]{2}/.test(filePath)) {
        const local = path.resolve(filePath);
        if ((/[\\/]ptt[\\/]/i.test(local) || path.dirname(local) === outbox)
            && /\.(amr|silk|opus|wav)$/i.test(local) && (await fs.lstat(local).catch(() => null))?.isFile()) {
            return local;
        }
    }
    // QQ can leave filePath blank even after playback. Look only for this account and digest.
    if (!/^[a-f0-9]{32}$/i.test(md5) || !/^\d{5,15}$/.test(account)) return;
    const root = path.join(app.getPath("documents"), "Tencent Files", account, "nt_qq", "nt_data", "Ptt");
    const months = await fs.readdir(root).catch(() => []);
    for (const month of months.sort().reverse()) {
        if (!/^\d{4}-\d{2}$/.test(month)) continue;
        for (const dir of ["Ori", "OriTemp"]) {
            const candidate = path.join(root, month, dir, md5 + ".amr");
            if ((await fs.lstat(candidate).catch(() => null))?.isFile()) return candidate;
        }
    }
}

ipcMain.handle("qq_voice:export", async ({ sender }, request = {}) => {
    const win = BrowserWindow.fromWebContents(sender);
    let input = await findCachedVoice(request);
    if (!input) {
        const title = request.fromChat ? "未找到这条语音，请先播放再试，或手动选择缓存" : "选择 QQ 语音缓存或本地音频";
        input = await choose(win, title, path.join(app.getPath("documents"), "Tencent Files"));
        if (!input) return;
    }
    const preferred = formats.includes(request.format) ? request.format : "mp4";
    const result = await dialog.showSaveDialog(win, {
        title: "导出语音（请使用新文件名）", defaultPath: "QQ语音-" + Date.now() + "." + preferred,
        filters: [preferred, ...formats.filter(f => f !== preferred)].map(f => ({
            name: f === "mp4" ? "MP4（仅 AAC 音轨）" : f.toUpperCase(), extensions: [f],
        })),
    });
    if (result.canceled) return;
    const file = result.filePath;
    return saveAudio(input, path.extname(file) ? file : file + "." + preferred);
});

module.exports = {};
