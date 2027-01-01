"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { app, nativeImage } = require("electron");
const files = require("./attachments");

const selections = new WeakMap();
const MAX_IMAGE_BYTES = 32 * 1024 * 1024;

function mime(header) {
    if (header.subarray(0, 3).equals(Buffer.from([255, 216, 255]))) return "image/jpeg";
    if (header.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
    if (/^GIF8[79]a/.test(header.toString("ascii", 0, 6))) return "image/gif";
    if (header.toString("ascii", 0, 4) === "RIFF" && header.toString("ascii", 8, 12) === "WEBP") return "image/webp";
    return null;
}

async function imageInfo(filename) {
    const stat = await fs.lstat(filename);
    if (!stat.isFile() || !stat.size || stat.size > MAX_IMAGE_BYTES) return null;
    if (path.relative(await fs.realpath(filename), path.resolve(filename))) return null;
    const handle = await fs.open(filename, "r");
    try {
        const header = Buffer.alloc(16);
        await handle.read(header, 0, header.length, 0);
        const type = mime(header);
        return type ? { type, size: stat.size, mtimeMs: stat.mtimeMs } : null;
    } finally {
        await handle.close();
    }
}

async function entries(directory) {
    try {
        // Do not follow a junction out of the account's personal-emoji cache.
        if (!(await fs.lstat(directory)).isDirectory()) return [];
        return (await fs.readdir(directory, { withFileTypes: true })).filter(e => e.isFile());
    } catch (error) {
        if (error.code === "ENOENT") return [];
        throw error;
    }
}

async function listStickers(sender, account) {
    if (!/^\d+$/.test(String(account))) throw new Error("当前 QQ 账号无效。");
    const root = path.join(app.getPath("documents"), "Tencent Files", String(account), "nt_qq", "nt_data", "Emoji", "personal_emoji");
    // Reject redirected cache ancestors as well as symlinked image files.
    let ancestor = root;
    const documents = path.resolve(app.getPath("documents"));
    while (ancestor !== documents) {
        try {
            if ((await fs.lstat(ancestor)).isSymbolicLink()) throw new Error("收藏表情缓存不能使用链接目录。");
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        ancestor = path.dirname(ancestor);
    }
    const originals = await entries(path.join(root, "Ori"));
    const thumbnails = await entries(path.join(root, "Thumb"));
    if (!originals.length && thumbnails.length) throw new Error("本机仅有收藏表情缩略图，请先在 QQ 中打开表情以缓存原图。");
    const thumbs = new Map(thumbnails.map(e => [path.parse(e.name).name, path.join(root, "Thumb", e.name)]));
    const refs = new Map();
    const result = [];
    for (const entry of originals.sort((a, b) => a.name.localeCompare(b.name))) {
        const filename = path.join(root, "Ori", entry.name);
        let info;
        try { info = await imageInfo(filename); } catch (error) {
            if (error.code === "ENOENT") continue;
            throw error;
        }
        if (!info) continue; // Unknown/encrypted resources are never decoded or offered.
        const token = randomUUID();
        refs.set(token, { account, filename, thumbnail: thumbs.get(path.parse(entry.name).name), ...info });
        result.push({ token, name: `收藏表情 ${result.length + 1}${info.type === "image/gif" ? "（GIF）" : ""}` });
    }
    selections.set(sender, refs);
    return result;
}

async function resolveSticker(sender, account, token) {
    const ref = selections.get(sender)?.get(token);
    if (!ref || ref.account !== account) throw new Error("收藏表情选择已失效，请刷新后重新选择。");
    const info = await imageInfo(ref.filename);
    if (!info || info.size !== ref.size || info.mtimeMs !== ref.mtimeMs || info.type !== ref.type) {
        throw new Error("收藏表情缓存已变更，请刷新后重新选择。");
    }
    return ref;
}

async function previewSticker(sender, account, token) {
    const ref = await resolveSticker(sender, account, token);
    if (ref.thumbnail) {
        try {
            const info = await imageInfo(ref.thumbnail);
            if (info && info.size <= 2 * 1024 * 1024) {
                return `data:${info.type};base64,${(await fs.readFile(ref.thumbnail)).toString("base64")}`;
            }
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
    // shortcut: without a thumbnail Electron decodes one original on demand; listing never decodes images.
    const image = nativeImage.createFromPath(ref.filename);
    if (image.isEmpty()) throw new Error("无法预览该收藏表情。");
    return image.resize({ width: 160 }).toDataURL();
}

async function pickStickers(sender, account, tokens) {
    if (!Array.isArray(tokens) || !tokens.every(token => typeof token === "string")) throw new Error("收藏表情选择格式错误。");
    const refs = await Promise.all(tokens.map(token => resolveSticker(sender, account, token)));
    return Promise.all(refs.map(async ref => files.grant(sender, account, await files.describe(ref.filename, "image"))));
}

module.exports = { listStickers, previewSticker, pickStickers };
