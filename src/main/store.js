"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

/**
 * Split multi-message text by standalone `---` lines (compatible with original QQ群发助手).
 */
function parseMessages(text) {
    if (typeof text !== "string") {
        throw new Error("请先填写消息正文。");
    }
    const messages = text
        .split(/^---[ \t]*\r?$/m)
        .map((s) => s.trim())
        .filter(Boolean);
    if (!messages.length) {
        throw new Error("请先填写消息正文。");
    }
    return messages;
}

/**
 * Deduplicate and validate recipient rows.
 * Each row: { kind: "friend"|"group", peer: string, uid?: string, name: string, category: string }
 */
function normalizeRecipients(rows, { allowEmpty = false } = {}) {
    if (!Array.isArray(rows)) {
        throw new Error("名单格式错误。");
    }
    const unique = new Map();
    for (const r of rows) {
        const kind = r?.kind;
        const peer = String(r?.peer ?? "").trim();
        if ((kind !== "friend" && kind !== "group") || !/^[0-9]+$/.test(peer)) {
            throw new Error("名单中包含无效的接收对象。");
        }
        const key = `${kind}:${peer}`;
        unique.set(key, {
            kind,
            peer,
            uid: typeof r?.uid === "string" ? r.uid.trim() : "",
            name: String(r?.name || peer),
            category: String(r?.category || (kind === "group" ? "群聊" : "默认分组")),
        });
    }
    const list = Array.from(unique.values());
    if (!list.length && !allowEmpty) {
        throw new Error("请至少选择一个好友或群。");
    }
    return list;
}

function cleanMessagesForStore(messages, merge) {
    if (!Array.isArray(messages)) messages = parseMessages(messages);
    const result = messages.map(m => {
        if (typeof m === "string") return m.trim();
        if (m?.type === "forward") {
            if (![1, 2].includes(m.srcContact?.chatType) || !m.srcContact.peerUid || !Array.isArray(m.msgInfos)
                || !m.msgInfos.length || !m.msgInfos.every(info => /^[1-9]\d*$/.test(info.msgId))) {
                throw new Error("聊天记录无效，请重新选择。");
            }
            return { type: "forward", title: m.title, srcContact: m.srcContact, msgInfos: m.msgInfos };
        }
        if (!["file", "image", "voice"].includes(m?.type) || !path.isAbsolute(m.path || "") || !m.size || !m.mtimeMs) {
            throw new Error("附件无效，请重新选择。");
        }
        return { type: m.type, path: m.path, size: m.size, mtimeMs: m.mtimeMs };
    }).filter(Boolean);
    if (merge && (result.length < 2 || result.some(m => m.type === "forward"))) {
        throw new Error("合并新内容至少需要两条消息，不能嵌套已有转发记录。");
    }
    return result;
}

function preview(message) {
    if (typeof message === "string") return message.slice(0, 80);
    if (message.type === "forward") return "[聊天记录] " + message.title + " · " + message.msgInfos.length + " 条";
    return (message.type === "voice" ? "[语音] " : message.type === "image" ? "[图片] " : "[文件] ") + path.basename(message.path);
}

function isValidClock(value) {
    return typeof value === "string" && /^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(value);
}

function formatDateLocal(d) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatDateTimeLocal(d, withSeconds = true) {
    const pad = (n) => String(n).padStart(2, "0");
    const base = `${formatDateLocal(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return withSeconds ? `${base}:${pad(d.getSeconds())}` : base;
}

function formatClock(d) {
    const pad = (n) => String(n).padStart(2, "0");
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * Convert JS Date.getDay() (0=Sun..6=Sat) to Python weekday() (0=Mon..6=Sun)
 * so day indices stay 100% compatible with original QQ群发助手 dispatch.sqlite3.
 */
function pyWeekday(d) {
    return (d.getDay() + 6) % 7;
}

/**
 * Deterministic integer in [0, maxExclusive - 1] from seed string.
 */
function deterministicOffset(seedStr, maxExclusive) {
    if (maxExclusive <= 1) return 0;
    const hash = crypto.createHash("sha256").update(String(seedStr)).digest();
    const num = hash.readUInt32BE(0);
    return num % maxExclusive;
}

function parseClockOnDate(dateObj, clockStr) {
    const [hh, mm] = clockStr.split(":").map(Number);
    return new Date(dateObj.getFullYear(), dateObj.getMonth(), dateObj.getDate(), hh, mm, 0, 0);
}

function parseLocalDateTime(str) {
    // Expects "YYYY-MM-DD HH:MM" or ISO string
    const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(String(str || ""));
    if (!m) return new Date(0);
    return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), 0, 0);
}

/**
 * Compute the exact scheduled trigger minute (Date) for a task on the window covering `now`,
 * or null if not scheduled for this window/day.
 */
function computeTaskTriggerForNow(task, now) {
    if (!task || !task.enabled) return null;
    const minute = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), 0, 0);
    let start = parseClockOnDate(now, task.clock);
    let windowEnd = null;
    let drawn = start;

    if (task.endClock) {
        let end = parseClockOnDate(now, task.endClock);
        if (end < start) {
            if (minute < start) {
                start = new Date(start.getTime() - 24 * 60 * 60 * 1000);
            } else {
                end = new Date(end.getTime() + 24 * 60 * 60 * 1000);
            }
        }
        const activatedStr = String(task.windowSeed || "").split("|")[0];
        const activated = activatedStr ? parseLocalDateTime(activatedStr) : new Date(0);
        const first = start > activated ? start : activated;
        if (first > end) return null;
        const spanMin = Math.floor((end.getTime() - first.getTime()) / 60000);
        const offset = deterministicOffset(`${task.windowSeed}@${formatDateLocal(start)}`, spanMin + 1);
        drawn = new Date(first.getTime() + offset * 60000);
        windowEnd = end;
    }

    const days = Array.isArray(task.days) ? task.days : [];
    if (!days.includes(pyWeekday(start))) {
        return null;
    }

    return {
        start,
        drawn,
        windowEnd,
        occurrence: `${task.id}@${formatDateLocal(start)}`,
    };
}

class BroadcastStore {
    constructor(filePath) {
        this.filePath = filePath;
        this.data = this._load();
    }

    _defaultData() {
        return {
            version: 1,
            nextId: { list: 1, task: 1, run: 1, item: 1 },
            settings: {
                minDelaySec: 3,
                maxDelaySec: 7,
                stopOnUncertain: true,
            },
            accounts: {},
        };
    }

    _load() {
        try {
            if (fs.existsSync(this.filePath)) {
                const raw = fs.readFileSync(this.filePath, "utf-8");
                const parsed = JSON.parse(raw);
                if (parsed && typeof parsed === "object") {
                    const def = this._defaultData();
                    return {
                        version: 1,
                        nextId: Object.assign(def.nextId, parsed.nextId || {}),
                        settings: Object.assign(def.settings, parsed.settings || {}),
                        accounts: parsed.accounts && typeof parsed.accounts === "object" ? parsed.accounts : {},
                    };
                }
            }
        } catch {
            // Corrupt file falls back to clean store; backup corrupt file once if present
            try {
                if (fs.existsSync(this.filePath)) {
                    fs.copyFileSync(this.filePath, this.filePath + ".corrupt");
                }
            } catch { /* ignore */ }
        }
        return this._defaultData();
    }

    _save() {
        fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
        const tmp = this.filePath + ".tmp";
        fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), "utf-8");
        fs.renameSync(tmp, this.filePath);
    }

    _ensureAccount(account) {
        const acc = String(account || "").trim();
        if (!acc) throw new Error("未检测到当前登录的 QQ 号。");
        if (!this.data.accounts[acc]) {
            this.data.accounts[acc] = {
                contacts: [],
                contactsUpdatedAt: "",
                lists: [],
                tasks: [],
                runs: [],
            };
        }
        return this.data.accounts[acc];
    }

    getSettings() {
        return { ...this.data.settings };
    }

    updateSettings(patch) {
        const parseDelay = (val, fallback) => {
            if (val === undefined || val === null || val === "") return fallback;
            const cleaned = typeof val === "string" ? val.trim().replace(/[。，,]/g, ".") : val;
            const num = Number(cleaned);
            if (!Number.isFinite(num)) {
                throw new Error("发送间隔必须填写有效数字（支持小数，例如 0.5）。");
            }
            return num;
        };
        const rawMin = parseDelay(patch?.minDelaySec, this.data.settings.minDelaySec);
        const rawMax = parseDelay(patch?.maxDelaySec, this.data.settings.maxDelaySec);
        const minDelaySec = Math.round(Math.max(0, Math.min(120, rawMin)) * 1000) / 1000;
        const maxDelaySec = Math.round(Math.max(minDelaySec, Math.min(300, rawMax)) * 1000) / 1000;
        const stopOnUncertain = patch?.stopOnUncertain === undefined
            ? this.data.settings.stopOnUncertain
            : Boolean(patch.stopOnUncertain);
        this.data.settings = { minDelaySec, maxDelaySec, stopOnUncertain };
        this._save();
        return this.getSettings();
    }

    cacheContacts(account, contacts) {
        const bucket = this._ensureAccount(account);
        const dedup = new Map();
        for (const c of contacts || []) {
            const kind = c?.kind;
            const peer = String(c?.peer || "").trim();
            if ((kind !== "friend" && kind !== "group") || !/^[0-9]+$/.test(peer)) continue;
            const rawRole = String(c?.role || "").trim();
            const role = kind === "group" ? (["owner", "admin", "member"].includes(rawRole) ? rawRole : "member") : "";
            dedup.set(`${kind}:${peer}`, {
                kind,
                peer,
                uid: String(c?.uid || ""),
                nickname: String(c?.nickname || ""),
                remark: String(c?.remark || ""),
                name: String(c?.remark || c?.nickname || c?.name || peer),
                role,
                category: String(c?.category || (kind === "group" ? "我加入的群聊" : "默认分组")),
            });
        }
        bucket.contacts = Array.from(dedup.values());
        bucket.contactsUpdatedAt = formatDateTimeLocal(new Date());

        // Backfill uid on existing saved lists when freshly synced
        const uidMap = new Map();
        for (const c of bucket.contacts) {
            if (c.uid) uidMap.set(`${c.kind}:${c.peer}`, c.uid);
        }
        for (const lst of bucket.lists) {
            for (const m of lst.members || []) {
                const u = uidMap.get(`${m.kind}:${m.peer}`);
                if (u) m.uid = u;
            }
        }
        this._save();
        return { contacts: bucket.contacts, updatedAt: bucket.contactsUpdatedAt };
    }

    getContacts(account) {
        const bucket = this._ensureAccount(account);
        return { contacts: bucket.contacts, updatedAt: bucket.contactsUpdatedAt };
    }

    getLists(account) {
        const bucket = this._ensureAccount(account);
        return [...bucket.lists].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
    }

    saveList(account, name, rows, listId = null) {
        const bucket = this._ensureAccount(account);
        const trimmed = String(name || "").trim();
        if (!trimmed) throw new Error("名单名称不能为空。");
        const members = normalizeRecipients(rows, { allowEmpty: listId !== null });

        // Backfill uid from cached contacts
        const uidMap = new Map(bucket.contacts.filter((c) => c.uid).map((c) => [`${c.kind}:${c.peer}`, c.uid]));
        for (const m of members) {
            if (!m.uid && uidMap.has(`${m.kind}:${m.peer}`)) {
                m.uid = uidMap.get(`${m.kind}:${m.peer}`);
            }
        }

        const duplicate = bucket.lists.find((l) => l.name === trimmed && l.id !== listId);
        if (duplicate) throw new Error("该账号已有同名名单。");

        if (listId === null || listId === undefined) {
            const id = this.data.nextId.list++;
            const entry = { id, name: trimmed, members };
            bucket.lists.push(entry);
            this._save();
            return entry;
        }
        const existing = bucket.lists.find((l) => l.id === Number(listId));
        if (!existing) throw new Error("名单不存在。");
        existing.name = trimmed;
        existing.members = members;
        this._save();
        return existing;
    }

    removeList(account, listId, { deleteTasks = false } = {}) {
        const bucket = this._ensureAccount(account);
        const id = Number(listId);
        const linked = bucket.tasks.filter((t) => t.listId === id);
        if (linked.length && !deleteTasks) {
            throw new Error(`仍有 ${linked.length} 个定时任务使用这份名单，请先确认一并删除。`);
        }
        if (deleteTasks) {
            bucket.tasks = bucket.tasks.filter((t) => t.listId !== id);
        }
        bucket.lists = bucket.lists.filter((l) => l.id !== id);
        this._save();
        return { removedTasks: linked.length };
    }

    getTasks(account, now = new Date()) {
        const bucket = this._ensureAccount(account);
        const listById = new Map(bucket.lists.map((l) => [l.id, l]));
        return [...bucket.tasks]
            .sort((a, b) => a.clock.localeCompare(b.clock) || a.id - b.id)
            .map((t) => {
                const lst = listById.get(t.listId);
                const plan = computeTaskTriggerForNow(t, now);
                return {
                    ...t,
                    listName: lst ? lst.name : "(名单已删除)",
                    memberCount: lst ? lst.members.length : 0,
                    nextTriggerDisplay: plan ? formatDateTimeLocal(plan.drawn, false) : "",
                };
            });
    }

    saveTask(account, { listId, clock, endClock = null, days, messages, merge = false, taskId = null, enabled = true, windowSeed = null }) {
        const bucket = this._ensureAccount(account);
        if (!isValidClock(clock)) throw new Error("请按 24 小时制填写开始时间，例如 08:05。");
        const cleanEndClock = endClock ? String(endClock).trim() : null;
        if (cleanEndClock !== null && !isValidClock(cleanEndClock)) {
            throw new Error("请按 24 小时制填写结束时间，例如 09:30。");
        }
        const cleanDays = Array.from(new Set((days || []).map(Number))).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort((a, b) => a - b);
        if (!cleanDays.length) throw new Error("请至少选择一个星期。");
        const cleanMessages = cleanMessagesForStore(messages, merge);
        if (!cleanMessages.length) throw new Error("请填写定时消息。");
        const lid = Number(listId);
        if (!bucket.lists.some((l) => l.id === lid)) {
            throw new Error("请选择当前账号的有效名单。");
        }

        const existing = taskId !== null && taskId !== undefined
            ? bucket.tasks.find((t) => t.id === Number(taskId))
            : null;
        if (taskId !== null && taskId !== undefined && !existing) {
            throw new Error("定时任务不存在。");
        }

        let seed = windowSeed || (existing ? existing.windowSeed : null);
        if (cleanEndClock !== null && (!seed || (existing && (existing.clock !== clock || existing.endClock !== cleanEndClock)))) {
            seed = `${formatDateTimeLocal(new Date(), false)}|${crypto.randomBytes(16).toString("hex")}`;
        }
        if (cleanEndClock === null) {
            seed = null;
        }

        if (!existing) {
            const entry = {
                id: this.data.nextId.task++,
                listId: lid,
                clock,
                endClock: cleanEndClock,
                windowSeed: seed,
                days: cleanDays,
                messages: cleanMessages,
                merge: Boolean(merge),
                enabled: Boolean(enabled),
            };
            bucket.tasks.push(entry);
            this._save();
            return entry;
        }

        existing.listId = lid;
        existing.clock = clock;
        existing.endClock = cleanEndClock;
        existing.windowSeed = seed;
        existing.days = cleanDays;
        existing.messages = cleanMessages;
        existing.merge = Boolean(merge);
        existing.enabled = Boolean(enabled);
        this._save();
        return existing;
    }

    toggleTask(account, taskId) {
        const bucket = this._ensureAccount(account);
        const t = bucket.tasks.find((x) => x.id === Number(taskId));
        if (!t) throw new Error("定时任务不存在。");
        t.enabled = !t.enabled;
        this._save();
        return t;
    }

    deleteTask(account, taskId) {
        const bucket = this._ensureAccount(account);
        bucket.tasks = bucket.tasks.filter((x) => x.id !== Number(taskId));
        this._save();
    }

    enqueue(account, title, rows, messages, occurrence = null, merge = false) {
        const bucket = this._ensureAccount(account);
        const members = normalizeRecipients(rows);
        const cleanMessages = cleanMessagesForStore(messages, merge);
        if (!cleanMessages.length) throw new Error("请填写消息正文。");

        if (occurrence && bucket.runs.some((r) => r.occurrence === occurrence)) {
            return null;
        }

        const uidMap = new Map(bucket.contacts.filter((c) => c.uid).map((c) => [`${c.kind}:${c.peer}`, c.uid]));
        const runId = this.data.nextId.run++;
        const items = [];
        for (const m of members) {
            const uid = m.uid || uidMap.get(`${m.kind}:${m.peer}`) || "";
            for (let seq = 0; seq < (merge ? 1 : cleanMessages.length); seq++) {
                items.push({
                    id: this.data.nextId.item++,
                    kind: m.kind,
                    peer: m.peer,
                    uid,
                    name: m.name,
                    seq,
                    state: "等待中",
                    detail: "",
                });
            }
        }
        const run = {
            id: runId,
            account: String(account),
            title: String(title || "手动群发"),
            created: formatDateTimeLocal(new Date()),
            messages: cleanMessages,
            merge: Boolean(merge),
            occurrence: occurrence || null,
            items,
        };
        bucket.runs.unshift(run);
        if (bucket.runs.length > 100) {
            bucket.runs = bucket.runs.slice(0, 100);
        }
        this._save();
        return run;
    }

    collectDueRuns(account, now = new Date()) {
        const bucket = this._ensureAccount(account);
        const listById = new Map(bucket.lists.map((l) => [l.id, l]));
        const minute = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours(), now.getMinutes(), 0, 0);
        const createdRuns = [];

        for (const task of bucket.tasks) {
            if (!task.enabled) continue;
            const lst = listById.get(task.listId);
            if (!lst || !lst.members || !lst.members.length) continue;
            const plan = computeTaskTriggerForNow(task, now);
            if (!plan) continue;
            if (plan.drawn.getTime() !== minute.getTime()) continue;
            if (bucket.runs.some((r) => r.occurrence === plan.occurrence)) continue;

            const run = this.enqueue(account, `定时 · ${lst.name}`, lst.members, task.messages, plan.occurrence, task.merge);
            if (run) createdRuns.push(run);
        }
        return createdRuns;
    }

    getRun(account, runId) {
        const bucket = this._ensureAccount(account);
        return bucket.runs.find((r) => r.id === Number(runId)) || null;
    }

    updateItem(account, runId, itemId, state, detail = "") {
        const run = this.getRun(account, runId);
        if (!run) return;
        const item = run.items.find((i) => i.id === Number(itemId));
        if (!item) return;
        item.state = state;
        item.detail = String(detail || "");
        this._save();
    }

    skipPendingItems(account, runId, reason) {
        const run = this.getRun(account, runId);
        if (!run) return 0;
        let count = 0;
        for (const item of run.items) {
            if (item.state === "等待中") {
                item.state = "已跳过";
                item.detail = String(reason || "已停止");
                count++;
            }
        }
        if (count > 0) this._save();
        return count;
    }

    getHistory(account) {
        const bucket = this._ensureAccount(account);
        return bucket.runs.map((r) => {
            const summary = {
                id: r.id,
                account: r.account,
                title: r.title,
                created: r.created,
                messagesCount: r.messages.length,
                messagesPreview: (r.merge ? "[合并 " + r.messages.length + " 条] " : "") + preview(r.messages[0] || ""),
                total: r.items.length,
                accepted: 0,
                failed: 0,
                uncertain: 0,
                skipped: 0,
                pending: 0,
            };
            for (const i of r.items) {
                if (i.state === "已受理") summary.accepted++;
                else if (i.state === "失败") summary.failed++;
                else if (i.state === "结果未知") summary.uncertain++;
                else if (i.state === "已跳过") summary.skipped++;
                else summary.pending++;
            }
            return summary;
        });
    }

    clearHistory(account) {
        const bucket = this._ensureAccount(account);
        // Keep only actively running batches
        bucket.runs = bucket.runs.filter((r) => r.items.some((i) => i.state === "等待中" || i.state === "发送中"));
        this._save();
    }

    recoverAll() {
        let changed = false;
        for (const acc of Object.values(this.data.accounts)) {
            for (const run of acc.runs || []) {
                for (const item of run.items || []) {
                    if (item.state === "发送中") {
                        item.state = "结果未知";
                        item.detail = "QQ 在发送期间退出";
                        changed = true;
                    } else if (item.state === "等待中") {
                        item.state = "已跳过";
                        item.detail = "上次运行已中断";
                        changed = true;
                    }
                }
            }
        }
        if (changed) this._save();
    }
}

module.exports = {
    BroadcastStore,
    parseMessages,
    normalizeRecipients,
    computeTaskTriggerForNow,
    formatClock,
    formatDateLocal,
    formatDateTimeLocal,
    pyWeekday,
};
