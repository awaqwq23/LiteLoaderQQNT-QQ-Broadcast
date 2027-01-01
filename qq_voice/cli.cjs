"use strict";

const path = require("node:path");
const fs = require("node:fs/promises");
const { saveAudio } = require("./src/audio");

async function main([command, arg, file, out, kind, peer]) {
    if (command === "export" && arg && file && !out) {
        return { output: await saveAudio(path.resolve(arg), path.resolve(file)) };
    }
    if (command !== "draft" || !["voice", "file", "image"].includes(arg) || !file || !out || !/\.json$/i.test(out)
        || ((kind || peer) && (!["friend", "group"].includes(kind) || !/^\d+$/.test(peer)))) {
        throw new Error("node cli.cjs export <输入音频> <输出文件>  或  node cli.cjs draft <voice|file|image> <文件> <草稿.json> [friend|group 号码]");
    }
    const input = path.resolve(file);
    const stat = await fs.lstat(input);
    if (!stat.isFile() || !stat.size) throw new Error("请选择非空本机文件。");
    const draft = { version: 1, attachments: [{ type: arg, path: input }] };
    if (kind) draft.recipients = [{ kind, peer }];
    await fs.writeFile(out, JSON.stringify(draft, null, 2) + "\n", { flag: "wx" });
    return { output: path.resolve(out), sent: false };
}

main(process.argv.slice(2)).then(result => console.log(JSON.stringify(result))).catch(err => {
    console.error(JSON.stringify({ error: err.message }));
    process.exitCode = 1;
});
