"use strict";
const fs = require("node:fs/promises");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { BrowserWindow, dialog, ipcMain, shell } = require("electron");
const { Greetings, planImport } = require("./greetings");
const files = require("./attachments");

const audio = ["mp3", "wav", "m4a", "aac", "webm", "amr", "silk", "ogg", "opus", "flac", "wma", "mp4"];
const pictures = ["jpg", "jpeg", "png", "gif", "webp", "bmp"];
const authProbe = `(() => {
    const gp = (document.getElementById("app") || window.app)?.__vue_app__?.config?.globalProperties;
    const accounts = new Set();
    for (const state of [gp?.$store?.state, gp?.$pinia?.state?.value]) {
        if (!state) continue;
        for (const self of [state.common_Auth?.authData, state.common_Login?.authData, state.common_Auth,
            state.auth?.authData, state.user?.selfInfo]) {
            if (/^[1-9][0-9]{4,14}$/.test(self?.uin)) accounts.add(String(self.uin));
        }
    }
    return accounts.size > 1 ? "conflict" : [...accounts][0] || "";
})()`;

function snapshot(book, task, issues = []) {
    const tasks = book.map(({ id, name, status, date, immediate }) => ({ id, name, status, date, immediate }));
    if (!task) return { tasks, issues };
    const rows = task.rows.map(({ uid, voice, image, ...row }) => ({
        ...row, duration: voice?.prepared?.duration, voice: voice?.source || "", image: image ? path.basename(image.path) : "",
    }));
    const { removed, ...visible } = task;
    return { tasks, task: { ...visible, rows }, issues };
}

async function choose(win, title, extensions, multiple = false) {
    const { filePaths } = await dialog.showOpenDialog(win, {
        title, filters: [{ name: title, extensions }],
        properties: multiple ? ["openFile", "multiSelections"] : ["openFile"],
    });
    return filePaths;
}

async function convert(taskDir, input, source) {
    const service = globalThis.__qqVoiceV1;
    if (!service?.prepare) throw new Error("请启用 QQ 语音助手并重启 QQ。");
    await files.describe(input, "voice");
    const { pttElement } = await service.prepare(input);
    const output = path.join(taskDir, randomUUID() + ".amr");
    await fs.copyFile(pttElement.filePath, output, fs.constants.COPYFILE_EXCL);
    const prepared = { ...pttElement, filePath: output, fileName: path.basename(output) };
    return { ...await files.describe(output, "voice"), prepared, source };
}

function install({ dataDir, bridge, scheduler, store, requireAccount, onChange }) {
    const manager = new Greetings({
        directory: path.join(dataDir, "greetings"), store, scheduler, onChange, account: () => bridge.getAuth().uin,
        liveAccount: async () => {
            const windows = bridge.getChatWindows();
            const win = windows.find(w => w.webContents.getURL().includes("#/main")) || windows[0];
            if (!win) return "";
            const current = await win.webContents.executeJavaScript(authProbe).catch(() => "");
            if (current) return current;
            if (bridge.sessionUid) return bridge.verifySessionAccount();
            const { auth } = await bridge.probeMainWindowStore();
            return auth?.uin || "";
        },
    });
    const timer = setInterval(() => manager.tick().catch(e => console.warn("[qq_broadcast] 祝福队列", e.message)), 500);
    timer.unref();
    const locked = new Set();

    ipcMain.handle("qq_broadcast:greeting", async (event, action, data = {}) => {
        const { sender } = event;
        const url = new URL(sender.getURL());
        if (!["app:", "file:", "local:"].includes(url.protocol) || !url.hash.startsWith("#/setting")
            || (event.senderFrame && event.senderFrame !== sender.mainFrame)) throw new Error("请在 QQ 设置中操作。");
        const account = await requireAccount();
        if (account !== data.account) throw new Error("登录账号已变化，请刷新。");
        const book = manager.book(account);
        const task = data.id ? book.find(t => t.id === data.id) : book[0];
        if (action === "list") return snapshot(book, task);
        if (action === "create") return snapshot(book, manager.create(account));
        if (!task || task.id !== data.id) throw new Error("请选择一份任务。");
        const win = BrowserWindow.fromWebContents(sender);
        if (locked.has(task.id)) throw new Error("正在处理，请稍候。");
        async function confirm(label, message, detail) {
            const answer = await dialog.showMessageBox(win, {
                type: "question", buttons: ["取消", label], defaultId: 0, cancelId: 0, message,
                detail: "账号 " + account + " · " + task.name + "\n" + detail,
            });
            if (answer.response !== 1) return false;
            if (manager.account() !== account || data.revision !== task.revision || !book.includes(task)) {
                throw new Error("任务或登录账号已变化，请重新载入后核对。");
            }
            return true;
        }
        if (["pause", "resume", "stop", "edit"].includes(action)) {
            if (action === "stop") {
                const answer = await dialog.showMessageBox(win, {
                    type: "question", buttons: ["取消", "终止任务"], defaultId: 0, cancelId: 0,
                    message: "终止「" + task.name + "」剩余的发送？",
                    detail: "已提交给 QQ 的内容不会撤回，终止后不能继续。",
                });
                if (answer.response !== 1) return snapshot(book, task);
                if (!book.includes(task) || locked.has(task.id) || manager.account() !== account) {
                    throw new Error("任务或账号已变化，请重新载入。");
                }
            }
            manager.change(task, action);
            return snapshot(book, task);
        }
        const row = task.rows.find(r => r.peer === data.peer);
        if (action === "preview") {
            if (!row?.voice || !globalThis.__qqVoiceV1?.preview) throw new Error("请先录音并启用新版 QQ 语音助手。");
            await files.verify(row.voice);
            return (await globalThis.__qqVoiceV1.preview(row.voice.path)).toString("base64");
        }
        if (action === "export") {
            const { filePath } = await dialog.showSaveDialog(win, {
                title: "导出文案表（包含好友名称和 QQ 号）", defaultPath: "祝福文案.json", filters: [{ name: "JSON", extensions: ["json"] }],
            });
            if (filePath) {
                const greetings = task.rows.filter(r => r.state === "待发送").map(({ peer, name, text, priority, merge }) => ({ peer, name, text, priority, merge }));
                await fs.writeFile(filePath, JSON.stringify({ version: 1, greetings }, null, 2), { flag: "wx" });
            }
            return snapshot(book, task);
        }
        if (task.revision !== data.revision) throw new Error("任务已变化，请重新载入。");
        if (action === "pace") {
            manager.setPace(task, data);
            return snapshot(book, task);
        }
        if (!["delete", "now"].includes(action) && task.status !== "draft") throw new Error("只有草稿可以修改。");
        locked.add(task.id);
        const issues = [];
        const dir = manager.folder(task);
        try {
            if (action === "delete") {
                if (task.status === "armed" || task.rows.some(r => r.state === "发送中")) throw new Error("请先暂停任务，等待当前发送结束。");
                if (!await confirm("删除祝福", "删除「" + task.name + "」？",
                    "任务及其录音副本将移到回收站。原始文件不受影响，已发消息不会撤回。")) return snapshot(book, task);
                // A paused task can reach its deadline while the OS is moving the folder.
                const index = book.indexOf(task);
                book.splice(index, 1);
                try { await shell.trashItem(dir); }
                catch (error) { book.splice(index, 0, task); throw error; }
                return snapshot(book, book[0]);
            } else if (action === "save") {
                manager.edit(task, data);
            } else if (action === "saveDraft") {
                if (!await confirm("保存草稿", "保存当前祝福任务？",
                    task.rows.length + " 位好友。仅保存到本机，不会发送。编辑时的自动保存仍然有效。")) {
                    return snapshot(book, task, ["已取消手动保存，自动保存的草稿仍保留。"]);
                }
                manager.save(task);
            } else if (action === "members") {
                const keep = new Set(data.peers);
                const removed = task.rows.filter(r => !keep.has(r.peer));
                if (removed.length) {
                    const names = removed.slice(0, 6).map(r => r.name + " (" + r.peer + ")").join("、");
                    if (!await confirm("确认移除", "从本任务移除 " + removed.length + " 位好友？",
                        names + (removed.length > 6 ? " 等" : "") + "\n仅更改本任务，重新加入可恢复录音、文案和发送记录。")) {
                        return snapshot(book, task, ["已取消名单更改。"]);
                    }
                }
                const existing = new Map(task.rows.map(r => [r.peer, r]));
                const rows = [...keep].map(peer => existing.get(peer) || { peer });
                manager.edit(task, { ...task, rows });
            } else if (action === "check") {
                issues.push(...await manager.validate(task));
            } else if (action === "one") {
                issues.push(...await manager.sendOne(task, data.peer, () => confirm("确认试发",
                    "现在试发给 " + row.name + " (" + row.peer + ")？",
                    [row.text && "文字 · " + row.text.slice(0, 120), row.image && "图片 · " + path.basename(row.image.path),
                        "语音 · " + row.voice.source + " " + row.voice.prepared.duration + " 秒",
                        row.merge ? "合并为一张卡片，会在本人会话留下素材记录。" : "按顺序逐条发送。",
                        "这会真实发给该好友。试发不计入正式进度，正式执行时还会发送。"].filter(Boolean).join("\n"))));
            } else if (action === "arm" || action === "now") {
                const now = action === "now";
                issues.push(...await manager.arm(task, waiting => {
                    const merges = waiting.filter(r => r.merge).length;
                    const missing = task.rows.filter(r => r.state === "待发送" && !r.voice).length;
                    const summary = waiting.slice(0, 8).map(r => r.name + " (" + r.peer + ")").join("、");
                    return confirm(now ? "确认立即执行" : "确认排期",
                        (now ? "立即正式发送给 " : "按时段发送给 ") + waiting.length + " 位好友？",
                        summary + (waiting.length > 8 ? " 等" : "") + "\n" +
                        (now ? "本次仅发送已录音的待发好友，另有 " + missing + " 人未录音，留在草稿中。忽略原日期和截止时间，重启后暂停。" :
                            task.date + " " + task.start + " 至 " + (task.end < task.start ? "次日 " : "") + task.end +
                            "（本机时间）。已进入时段将立即开始，截止后停止新增发送。") +
                        "\n同一好友按顺序连续发送，好友之间等待 " + task.pace.min + "～" + task.pace.max + " 秒。" +
                        "\n试发过的好友也会正式收到消息。" +
                        (merges ? "\n其中 " + merges + " 人使用合并卡片，会在本人会话保留素材。" : ""));
                }, now));
            } else if (action === "copy") {
                const [file] = await choose(win, "导入祝福文案", ["json"]);
                if (file) {
                    if ((await fs.stat(file)).size > 4 * 1024 * 1024) throw new Error("文案文件过大。");
                    const input = JSON.parse((await fs.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
                    if (input?.version !== 1 || !Array.isArray(input.greetings)) throw new Error("请使用导出的文案表格式。");
                    const edits = new Map();
                    for (const item of input.greetings) {
                        const target = task.rows.find(r => r.peer === item.peer);
                        if (!target || target.state !== "待发送" || edits.has(target) || typeof item.text !== "string") throw new Error("QQ 号重复、不在待发送名单或文案无效，已取消整次导入。");
                        edits.set(target, item);
                    }
                    for (const [target, item] of edits) {
                        target.text = item.text.trim();
                        if (typeof item.priority === "boolean") target.priority = item.priority;
                        if (typeof item.merge === "boolean") target.merge = item.merge;
                    }
                    manager.save(task);
                }
            } else if (action === "bulk" || action === "folder") {
                let paths;
                if (action === "folder") {
                    const { filePaths } = await dialog.showOpenDialog(win, { title: "选择录音文件夹", properties: ["openDirectory"] });
                    if (!filePaths.length) return snapshot(book, task);
                    const entries = await fs.readdir(filePaths[0], { withFileTypes: true });
                    paths = entries.filter(e => e.isFile()).map(e => path.join(filePaths[0], e.name));
                } else paths = await choose(win, "选择以 QQ 号开头的录音", audio, true);
                const plan = planImport(paths, task.rows);
                issues.push(...plan.issues);
                let count = 0;
                for (const { row: target, input } of plan.matches) {
                    if (account !== manager.account()) throw new Error("登录账号已变化，导入已停止。");
                    try {
                        target.voice = await convert(dir, input, path.basename(input));
                        count++;
                        if (count % 10 === 0) manager.save(task);
                    } catch (err) { issues.push(path.basename(input) + " · " + err.message); }
                }
                if (count) manager.save(task);
                issues.unshift("已导入 " + count + " 份，尚缺 " + task.rows.filter(r => !r.voice).length + " 份。");
            } else {
                if (!row || row.state !== "待发送") throw new Error("请先选中待发送的好友。");
                if (action === "record") {
                    if (!(data.bytes instanceof Uint8Array) || !data.bytes.length || data.bytes.length > 16 * 1024 * 1024) {
                        throw new Error("录音为空或过大。");
                    }
                    const input = path.join(dir, randomUUID() + ".webm");
                    try {
                        await fs.writeFile(input, data.bytes, { flag: "wx" });
                        row.voice = await convert(dir, input, "本机录制");
                    } finally { await fs.unlink(input).catch(() => {}); }
                } else if (action === "voice") {
                    const [file] = await choose(win, "选择给 " + row.name + " 的录音", audio);
                    if (file) {
                        const number = /^([1-9]\d{4,14})[_. -]/.exec(path.basename(file))?.[1];
                        if (number && number !== row.peer) throw new Error("文件名中的 QQ 号与当前好友不符，请核对录音。");
                        row.voice = await convert(dir, file, path.basename(file));
                    }
                } else if (action === "image") {
                    const [file] = await choose(win, "选择祝福图片", pictures);
                    if (file) row.image = await files.describe(file, "image");
                } else if (action === "removeImage") delete row.image;
                else throw new Error("不支持的操作。");
                manager.save(task);
            }
            return snapshot(book, task, issues);
        } finally { locked.delete(task.id); }
    });
}
module.exports = { install };
