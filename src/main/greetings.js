"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { randomDelayMs } = require("./scheduler");
const files = require("./attachments");
const defaultPace = { min: 3, max: 8 };

function timeWindow({ date, start, end }) {
    if (!/^\d{4}-\d\d-\d\d$/.test(date) || ![start, end].every(s => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s)) || start === end) {
        throw new Error("请选择日期和不同的起止时间。");
    }
    const a = new Date(date + "T" + start), b = new Date(date + "T" + end);
    if (!Number.isFinite(+a) || !Number.isFinite(+b) || a.getDate() !== Number(date.slice(-2))) throw new Error("日期无效。");
    if (end < start) b.setDate(b.getDate() + 1);
    return { from: +a, until: +b };
}

function content(row) {
    return [row.text, row.image, row.voice].filter(Boolean);
}

function pending(row) {
    return row.state === "待发送";
}

// Formal immediate runs include only recorded recipients. Scheduled runs still require everyone.
function recipients(task, immediate = task.immediate) {
    return task.rows.filter(row => pending(row) && (!immediate || row.voice));
}

function planImport(paths, rows) {
    const byPeer = new Map(), issues = [], matches = [];
    for (const filename of paths) {
        const name = path.basename(filename);
        const peer = /^([1-9]\d{4,14})(?=[_. -])/.exec(name)?.[1];
        if (!peer || !/\.(wav|m4a|mp3|ogg|opus|aac|amr|silk|flac|webm|wma|mp4)$/i.test(name)) {
            issues.push(name + " · 文件名或格式不匹配"); continue;
        }
        if (!byPeer.has(peer)) byPeer.set(peer, []);
        byPeer.get(peer).push(filename);
    }
    for (const [peer, inputs] of byPeer) {
        const row = rows.find(r => r.peer === peer);
        if (!row) issues.push(peer + " · 未在名单中");
        else if (inputs.length !== 1) issues.push(peer + " · 多个录音，已跳过");
        else if (row.voice) issues.push(peer + " · 已有录音，未覆盖");
        else matches.push({ row, input: inputs[0] });
    }
    return { matches, issues };
}

class Greetings {
    constructor({ directory, store, scheduler, account, liveAccount, now = Date.now, onChange }) {
        Object.assign(this, { directory, store, scheduler, account, liveAccount, now, onChange });
        this.books = new Map();
        this.nextAt = 0;
        this.busy = false;
    }

    folder(task) {
        return path.join(this.directory, task.account, task.id);
    }

    book(account) {
        if (!/^[1-9]\d{4,14}$/.test(account)) throw new Error("请登录 QQ 后再打开专属祝福。");
        if (this.books.has(account)) return this.books.get(account);
        const base = path.join(this.directory, account);
        const tasks = [];
        if (fs.existsSync(base)) {
            for (const id of fs.readdirSync(base)) {
                if (!/^[a-f0-9-]{36}$/.test(id)) continue;
                const file = path.join(base, id, "task.json");
                if (!fs.existsSync(file)) continue;
                const task = JSON.parse(fs.readFileSync(file, "utf8"));
                if (task.id !== id || task.account !== account) throw new Error("任务账号不匹配。");
                task.pace ??= { ...defaultPace };
                let recovered = false;
                task.preflight = false;
                if (task.immediate && task.status === "armed") {
                    task.status = "paused";
                    task.note = "立即执行的任务已中断，核对后可继续未发部分。";
                    recovered = true;
                }
                // Only unlock legacy test receipts on unscheduled drafts, never expand an approved schedule.
                if (task.status === "draft") {
                    for (const row of [...task.rows, ...(task.removed || [])]) {
                        if (!row.early) continue;
                        delete row.early;
                        Object.assign(row, { state: "待发送", next: 0, detail: "" });
                        recovered = true;
                    }
                }
                for (const row of task.rows) {
                    if (row.state === "发送中") {
                        row.state = "结果未知";
                        row.detail = "发送中断，需人工核实，不自动重发。";
                        recovered = true;
                    }
                }
                if (recovered) this.save(task);
                tasks.push(task);
            }
        }
        tasks.sort((a, b) => b.created - a.created);
        this.books.set(account, tasks);
        return tasks;
    }

    save(task) {
        const dir = this.folder(task);
        fs.mkdirSync(dir, { recursive: true });
        task.revision++;
        const file = path.join(dir, "task.json");
        fs.writeFileSync(file + ".tmp", JSON.stringify(task));
        fs.renameSync(file + ".tmp", file);
        this.onChange?.(task.id, task.revision);
    }

    setPace(task, { min, max }) {
        if (!["draft", "paused"].includes(task.status) || task.rows.some(r => r.state === "发送中")) {
            throw new Error("请先暂停任务，等待当前发送结束。");
        }
        if (!Number.isFinite(min) || !Number.isFinite(max) || min < 1 || max > 300 || min > max) {
            throw new Error("好友间隔须为 1 至 300 秒，最长间隔不能小于最短间隔。");
        }
        task.pace = { min, max };
        this.save(task);
    }

    create(account) {
        const now = new Date(this.now());
        now.setDate(now.getDate() + 1);
        const date = [now.getFullYear(), String(now.getMonth() + 1).padStart(2, "0"), String(now.getDate()).padStart(2, "0")].join("-");
        const task = { id: randomUUID(), account, name: "专属祝福", date, start: "09:00", end: "10:00",
            created: this.now(), status: "draft", revision: 0, rows: [], pace: { ...defaultPace } };
        const book = this.book(account);
        this.save(task);
        book.unshift(task);
        return task;
    }

    edit(task, input) {
        if (task.status !== "draft") throw new Error("只有草稿可以修改。");
        const friends = new Map(this.store.getContacts(task.account).contacts.filter(c => c.kind === "friend").map(c => [c.peer, c]));
        const existing = new Map(task.rows.map(row => [row.peer, row]));
        const removed = new Map((task.removed || []).map(row => [row.peer, row]));
        const seen = new Set();
        const rows = input.rows.map(item => {
            const friend = friends.get(item.peer);
            if (!friend || seen.has(item.peer)) throw new Error("存在重复或未知好友，请刷新通讯录。");
            seen.add(item.peer);
            const old = existing.get(item.peer) || removed.get(item.peer);
            if (old?.uid && friend.uid && old.uid !== friend.uid) throw new Error("好友身份变更，请重新核实：" + item.peer);
            if (old && !pending(old)) return old;
            if (removed.has(item.peer)) item = old;
            return { ...old, peer: friend.peer, name: friend.name, uid: friend.uid || old?.uid || "",
                priority: Boolean(item.priority), merge: Boolean(item.merge), text: String(item.text || "").trim(),
                state: "待发送", next: 0, detail: "" };
        });
        for (const row of task.rows) if (!seen.has(row.peer)) removed.set(row.peer, row);
        for (const peer of seen) removed.delete(peer);
        task.removed = [...removed.values()];
        Object.assign(task, { name: String(input.name || "").trim() || "专属祝福", date: String(input.date),
            start: String(input.start), end: String(input.end), rows });
        this.save(task);
    }

    async validate(task, rows = recipients(task)) {
        const issues = [];
        const friends = new Map(this.store.getContacts(task.account).contacts.filter(c => c.kind === "friend").map(c => [c.peer, c]));
        if (!task.rows.length) issues.push("请先选择好友。");
        if (!globalThis.__qqVoiceV1?.prepare) issues.push("请启用 QQ 语音助手。");
        const ids = new Set();
        for (const row of rows) {
            const friend = friends.get(row.peer);
            const prefix = row.name + " (" + row.peer + ") · ";
            if (!friend || !row.uid?.startsWith("u_") || friend.uid !== row.uid || ids.has(row.uid)) {
                issues.push(prefix + "好友身份缺失、变化或重复，请刷新通讯录。");
            }
            ids.add(row.uid);
            if (!row.voice) issues.push(prefix + "缺少专属录音");
            if (row.merge && content(row).length < 2) issues.push(prefix + "合并需要额外文字或图片");
            for (const media of [row.voice, row.image].filter(Boolean)) {
                try { await files.verify(media); }
                catch (err) { issues.push(prefix + err.message); }
            }
        }
        return issues;
    }

    async sendOne(task, peer, confirm) {
        const row = task.rows.find(r => r.peer === peer);
        if (task.status !== "draft" || !row || !pending(row)) throw new Error("请选择草稿中待发送的好友试发。");
        const revision = task.revision;
        const issues = await this.validate(task, [row]);
        if (issues.length) return issues;
        if (!await confirm()) return ["已取消，未发送。"];
        if (this.account() !== task.account || task.revision !== revision) throw new Error("账号或任务已变化，请重新核对。");
        if (this.busy || this.scheduler.getStatus().running) throw new Error("发送队列正在忙，请稍后再试。");
        // Test receipts are ephemeral. Never write a test checkpoint into the formal task.
        const trial = { ...row, next: 0, detail: "" };
        this.busy = true;
        try {
            await this.scheduler.runWhenIdle(() => this.deliver(task, trial));
        } finally { this.busy = false; }
        return trial.state === "已受理" ? [] : ["试发" + trial.state + " · " + trial.detail];
    }

    async arm(task, confirm, immediate = false) {
        const early = immediate && task.status === "armed" && this.now() < task.from;
        if (task.status !== "draft" && !early) throw new Error("任务已开始或已结束。");
        const waiting = recipients(task, immediate);
        if (!waiting.length) return [immediate ? "暂无准备好的待发好友，请先录音或导入录音。" : "没有待发送的好友。"];
        const window = immediate ? { from: this.now(), until: Number.MAX_SAFE_INTEGER } : timeWindow(task);
        if (window.until <= this.now()) throw new Error("发送窗口已经结束，请修改日期或时间。");
        const revision = task.revision;
        const issues = await this.validate(task, waiting);
        if (issues.length) return issues;
        if (!await confirm(waiting)) return ["已取消，任务保持原状。"];
        if (immediate && await this.liveAccount() !== task.account) throw new Error("无法核实当前 QQ 账号，请打开主窗口并刷新通讯录。");
        if (task.revision !== revision || this.account() !== task.account || window.until <= this.now()) throw new Error("任务或登录状态已变化，请重新核对。");
        Object.assign(task, window, { status: "armed", immediate, preflight: false, note: "" });
        task.runStart = this.now();
        this.save(task);
        return [];
    }

    change(task, action) {
        if (action === "pause" && task.status === "armed") task.status = "paused";
        else if (action === "resume" && task.status === "paused" && this.now() < task.until) {
            task.status = "armed"; task.note = ""; task.preflight = false; task.runStart = this.now();
        } else if (action === "edit" && ["paused", "armed"].includes(task.status)
            && !task.rows.some(r => !r.early && (!pending(r) || r.next))) {
            task.status = "draft"; task.immediate = false; task.note = "";
        } else if (action === "stop" && ["armed", "paused"].includes(task.status)) {
            task.status = "stopped";
            for (const row of recipients(task)) row.state = "已停止";
            if (task.immediate && task.rows.some(pending) && !task.rows.some(r => r.state === "发送中")) this.finish(task);
        } else throw new Error("任务状态已变化，无法进行此操作。");
        this.save(task);
    }

    async tick() {
        const account = this.account();
        if (this.busy || !account) return;
        this.busy = true;
        try {
            const now = this.now();
            const tasks = this.book(account).filter(t => ["armed", "paused"].includes(t.status)).sort((a, b) => a.until - b.until);
            for (const task of tasks) {
                if (now >= task.until) {
                    task.status = "expired";
                    for (const row of task.rows.filter(pending)) row.state = "已截止";
                    this.save(task);
                } else if (task.status === "armed" && !task.preflight && now >= task.from - 15 * 60000) {
                    const rev = task.revision;
                    const issues = await this.validate(task);
                    if (rev !== task.revision) continue;
                    if (issues.length) {
                        task.status = "paused";
                        task.note = issues.slice(0, 3).join("\n");
                    } else task.preflight = true;
                    this.save(task);
                }
            }
            if (now < this.nextAt || this.scheduler.getStatus().running) return;
            const task = tasks.find(t => t.status === "armed" && t.preflight && now >= t.from && now >= (t.nextAt || 0));
            if (!task) return;
            await this.scheduler.runWhenIdle(() => this.deliver(task));
        } finally { this.busy = false; }
    }

    finish(task) {
        if (task.immediate && task.rows.some(pending)) {
            task.status = "draft";
            task.immediate = false;
            task.note = "本次执行已结束。未录音的好友仍在草稿中，可继续准备。";
        } else task.status = "done";
    }

    async deliver(task, direct = null) {
        const active = () => this.account() === task.account && (direct ? task.status === "draft" :
            task.status === "armed" && this.now() >= task.from && this.now() < task.until);
        const waiting = direct ? [direct] : recipients(task);
        const row = waiting.find(r => r.next > 0) || waiting.find(r => r.priority) || waiting[0];
        if (!row) { this.finish(task); this.save(task); return; }
        // Keep one queue slot for this friend, rechecking the account and deadline before every part.
        do {
            if (!await this.sendPart(task, row, direct, active)) return;
        } while (active() && (direct ? row.state === "发送中" : pending(row)));
        if (direct && row.state === "发送中") {
            row.state = "未完成";
            row.detail = "账号或任务已变化，已提交部分内容，请核实。";
        }
    }

    async sendPart(task, row, direct, active) {
        const live = await this.liveAccount();
        if (live !== task.account || !active()) {
            if (direct) {
                if (!row.next) throw new Error("未发送，无法核实当前 QQ 账号，请打开主窗口并刷新通讯录。");
                row.state = "未完成";
                row.detail = "账号已切换或主窗口不可用，已提交部分内容，请核实。";
                return;
            }
            if (active() && !task.note) {
                task.note = "正在等待当前账号的 QQ 主窗口，暂不发送。";
                this.save(task);
            }
            return;
        }
        if (!direct) task.note = "";
        const settings = this.store.getSettings();
        const messages = content(row);
        row.state = "发送中";
        if (!direct) this.save(task); // Crash after this point must never automatically replay an uncertain delivery.
        try {
            const message = row.merge
                ? await this.scheduler.prepareCard({ account: task.account, messages }, active)
                : messages[row.next];
            if (!active()) throw new Error("任务暂停或时间已截止。");
            const detail = await this.scheduler.sendMessage("friend", row.peer, message, row.uid, active);
            row.next = row.merge ? messages.length : row.next + 1;
            row.state = row.next === messages.length ? "已受理" : direct ? "发送中" : task.status === "stopped" ? "已停止" : "待发送";
            row.detail = detail;
        } catch (err) {
            row.state = this.scheduler.RejectedError && err instanceof this.scheduler.RejectedError ? "失败" : "结果未知";
            row.detail = err.message;
            if (row.state === "结果未知" && settings.stopOnUncertain && task.status === "armed") {
                task.status = "paused";
                task.note = "回执不明，已暂停。核实后继续将跳过该好友。";
            }
        }
        if (direct) return true;
        if (row.state === "已受理") row.acceptedAt = this.now();
        if (!pending(row)) {
            this.nextAt = this.now() + randomDelayMs(task.pace.min, task.pace.max);
            task.nextAt = this.nextAt;
        }
        if (task.status === "armed" && !recipients(task).length) this.finish(task);
        if (task.status === "stopped" && task.immediate && task.rows.some(pending)) this.finish(task);
        this.save(task);
        return true;
    }
}

module.exports = { Greetings, timeWindow, content, planImport };
