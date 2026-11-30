"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");

function defaultLegacyDbPath() {
    const localAppData = process.env.LOCALAPPDATA || "";
    if (!localAppData) return "";
    return path.join(localAppData, "QQBroadcast", "dispatch.sqlite3");
}

/**
 * Read lists, scheduled tasks, and cached address_books from the original standalone QQBroadcast
 * SQLite DB in strict read-only mode (never writes to or locks the legacy database).
 */
function readLegacySqlite(dbPath) {
    return new Promise((resolve, reject) => {
        if (!dbPath || !fs.existsSync(dbPath)) {
            return reject(new Error(`未找到原软件数据库：${dbPath || "%LOCALAPPDATA%\\QQBroadcast\\dispatch.sqlite3"}`));
        }

        const pyScript = `
import json, sqlite3, sys
db_path = sys.argv[1]
uri = "file:" + db_path.replace("\\\\", "/") + "?mode=ro"
conn = sqlite3.connect(uri, uri=True, timeout=5)
conn.row_factory = sqlite3.Row
lists = [dict(r) for r in conn.execute("SELECT id, account, name, members FROM lists")]
cols = {r[1] for r in conn.execute("PRAGMA table_info(tasks)")}
extra_end = "end_clock" if "end_clock" in cols else "NULL AS end_clock"
extra_seed = "window_seed" if "window_seed" in cols else "NULL AS window_seed"
tasks = [dict(r) for r in conn.execute(f"SELECT id, list_id, clock, days, messages, enabled, {extra_end}, {extra_seed} FROM tasks")]
tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
address_books = [dict(r) for r in conn.execute("SELECT account, contacts FROM address_books")] if "address_books" in tables else []
conn.close()
print(json.dumps({"lists": lists, "tasks": tasks, "address_books": address_books}, ensure_ascii=False))
`;

        execFile("python", ["-c", pyScript, dbPath], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
            if (err) {
                return reject(new Error(`读取原软件 SQLite 失败：${(stderr || err.message || "").trim()}`));
            }
            try {
                resolve(JSON.parse(stdout));
            } catch (parseErr) {
                reject(new Error(`解析原软件数据失败：${parseErr.message}`));
            }
        });
    });
}

async function importFromLegacyDb(store, targetAccount, dbPath = defaultLegacyDbPath()) {
    const raw = await readLegacySqlite(dbPath);
    const acc = String(targetAccount || "").trim();
    if (!acc) throw new Error("未检测到当前登录的 QQ 号，无法导入。");

    // 1. Import cached contacts if current plugin store has no contacts yet
    let importedContacts = 0;
    const existingContacts = store.getContacts(acc).contacts;
    const abRow = (raw.address_books || []).find((a) => String(a.account) === acc);
    if (abRow && !existingContacts.length) {
        const parsed = JSON.parse(abRow.contacts || "[]");
        const mapped = parsed.map((r) => ({
            kind: r[0],
            peer: String(r[1]),
            uid: r[0] === "group" ? String(r[1]) : "",
            name: String(r[2] || r[1]),
            category: String(r[3] || (r[0] === "group" ? "群聊" : "默认分组")),
            nickname: String(r[4] || ""),
            remark: String(r[5] || ""),
        }));
        if (mapped.length) {
            store.cacheContacts(acc, mapped);
            importedContacts = mapped.length;
        }
    }

    // 2. Import saved lists
    const accountLists = (raw.lists || []).filter((l) => String(l.account) === acc);
    const allAccounts = Array.from(new Set((raw.lists || []).map((l) => String(l.account))));

    if (!accountLists.length) {
        const hint = allAccounts.length
            ? `原数据库中仅包含账号：${allAccounts.join(", ")}，未找到当前账号 ${acc} 的名单。`
            : "原数据库中没有已保存的名单。";
        return { importedContacts, importedLists: 0, skippedLists: 0, importedTasks: 0, skippedTasks: 0, message: hint };
    }

    const oldListIdToNewId = new Map();
    const existingLists = store.getLists(acc);
    let importedLists = 0;
    let skippedLists = 0;

    for (const l of accountLists) {
        const membersRaw = JSON.parse(l.members || "[]");
        const rows = membersRaw.map((m) => ({
            kind: m[0],
            peer: String(m[1]),
            name: String(m[2] || m[1]),
            category: String(m[3] || (m[0] === "group" ? "群聊" : "默认分组")),
        }));
        const existed = existingLists.find((x) => x.name === l.name);
        if (existed) {
            oldListIdToNewId.set(l.id, existed.id);
            skippedLists++;
        } else {
            const saved = store.saveList(acc, l.name, rows, null);
            oldListIdToNewId.set(l.id, saved.id);
            importedLists++;
        }
    }

    // 3. Import scheduled tasks
    const existingTasks = store.getTasks(acc);
    let importedTasks = 0;
    let skippedTasks = 0;

    for (const t of raw.tasks || []) {
        const newListId = oldListIdToNewId.get(t.list_id);
        if (!newListId) continue;
        const days = JSON.parse(t.days || "[]");
        const messages = JSON.parse(t.messages || "[]");
        const endClock = t.end_clock || null;
        const dup = existingTasks.some(
            (x) =>
                x.listId === newListId &&
                x.clock === t.clock &&
                (x.endClock || null) === endClock &&
                JSON.stringify(x.days) === JSON.stringify(days) &&
                JSON.stringify(x.messages) === JSON.stringify(messages)
        );
        if (dup) {
            skippedTasks++;
            continue;
        }
        store.saveTask(acc, {
            listId: newListId,
            clock: t.clock,
            endClock,
            days,
            messages,
            enabled: Boolean(t.enabled),
            windowSeed: t.window_seed || null,
        });
        importedTasks++;
    }

    const contactPart = importedContacts ? `，同步原通讯录缓存 ${importedContacts} 个对象` : "";
    return {
        importedContacts,
        importedLists,
        skippedLists,
        importedTasks,
        skippedTasks,
        message: `导入完成：新增名单 ${importedLists} 个（跳过同名 ${skippedLists} 个），新增定时任务 ${importedTasks} 个（跳过重复 ${skippedTasks} 个）${contactPart}。`,
    };
}

module.exports = {
    defaultLegacyDbPath,
    readLegacySqlite,
    importFromLegacyDb,
};
