"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID, createHash } = require("node:crypto");
const { encodeVoice, exportAudio } = require("./codec");

// Retain staged media after sendMsg returns. QQ can read it asynchronously during upload.
function createVoiceService(directory) {
    const cache = new Map();

    async function prepare(input) {
        const stat = await fs.stat(input);
        const key = JSON.stringify([input, stat.size, stat.mtimeMs]);
        const existing = cache.get(key);
        if (existing && Date.now() - existing.created < 86400000) {
            try {
                await fs.access(existing.value.pttElement.filePath);
                return existing.value;
            } catch { cache.delete(key); }
        }
        await fs.mkdir(directory, { recursive: true });
        const fileName = randomUUID() + ".amr";
        const filePath = path.join(directory, fileName);
        const { duration, waveform } = await encodeVoice(input, filePath);
        const data = await fs.readFile(filePath);
        if (data.length <= 10) throw new Error("音频过短，无法生成有效语音。");
        const value = {
            elementType: 4, elementId: "",
            pttElement: {
                fileName, filePath, fileSize: String(data.length),
                md5HexStr: createHash("md5").update(data).digest("hex"),
                duration, formatType: 1, voiceType: 1, voiceChangeType: 0,
                canConvert2Text: true, waveAmplitudes: waveform, fileSubId: "",
                playState: 1, autoConvertText: 0, storeID: 0, otherBusinessInfo: { aiVoiceType: 0 },
            },
        };
        if (cache.size >= 64) cache.delete(cache.keys().next().value);
        cache.set(key, { value, created: Date.now() });
        return value;
    }

    async function cleanup() {
        for (const name of await fs.readdir(directory).catch(() => [])) {
            if (!/^[a-f0-9-]{36}\.amr$/.test(name)) continue;
            const file = path.join(directory, name);
            const stat = await fs.lstat(file);
            if (stat.isFile() && Date.now() - stat.mtimeMs > 86400000) await fs.unlink(file);
        }
    }

    async function preview(input) {
        await fs.mkdir(directory, { recursive: true });
        const output = path.join(directory, randomUUID() + ".wav");
        try {
            await exportAudio(input, output);
            return await fs.readFile(output);
        } finally { await fs.unlink(output).catch(() => {}); }
    }
    return { prepare, cleanup, preview };
}

async function saveAudio(input, output) {
    if (path.resolve(input).toLowerCase() === path.resolve(output).toLowerCase()) throw new Error("请另选一个文件名。");
    const stage = path.join(path.dirname(output), "." + randomUUID() + path.extname(output));
    try {
        await exportAudio(input, stage);
        await fs.copyFile(stage, output, fs.constants.COPYFILE_EXCL);
    } catch (err) {
        if (err.code === "EEXIST") throw new Error("目标文件已存在，请更换文件名。");
        throw err;
    } finally { await fs.unlink(stage).catch(() => {}); }
    return output;
}

module.exports = { createVoiceService, saveAudio };
