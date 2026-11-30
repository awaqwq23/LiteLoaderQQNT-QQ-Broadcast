"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ipcMain, BrowserWindow } = require("electron");
const { BroadcastStore, parseMessages } = require("./store");
const { NtBridge, RejectedError } = require("./nt_bridge");
const { BroadcastScheduler } = require("./scheduler");
const { importFromLegacyDb, defaultLegacyDbPath } = require("./importer");

const dataDir = LiteLoader?.plugins?.qq_broadcast?.path?.data || path.join(__dirname, "..", "..", "data");
const storePath = path.join(dataDir, "broadcast_store.json");
const statusFilePath = path.join(dataDir, "last_status.json");
const store = new BroadcastStore(storePath);
store.recoverAll();

function writeStatusSnapshot(event, info) {
    try {
        fs.mkdirSync(dataDir, { recursive: true });
        fs.writeFileSync(
            statusFilePath,
            JSON.stringify({ ts: new Date().toISOString(), event, ...info }, null, 2),
            "utf-8"
        );
    } catch { /* ignore */ }
}

function broadcastToWindows(channel, payload) {
    for (const win of BrowserWindow.getAllWindows()) {
        try {
            if (!win.isDestroyed()) {
                win.webContents.send(channel, payload);
            }
        } catch { /* ignore */ }
    }
}

let _startupAutoSyncDone = false;
const bridge = new NtBridge({
    onAuthUpdate(auth) {
        broadcastToWindows("qq_broadcast:auth_updated", auth);
        if (auth?.uin && !_startupAutoSyncDone) {
            _startupAutoSyncDone = true;
            setTimeout(async () => {
                try {
                    const liveContacts = await bridge.fetchAllContacts();
                    const account = String(auth.uin);
                    if (liveContacts.length) {
                        const existing = store.getContacts(account);
                        const merged = new Map(existing.contacts.map((c) => [`${c.kind}:${c.peer}`, c]));
                        for (const c of liveContacts) {
                            const k = `${c.kind}:${c.peer}`;
                            const prev = merged.get(k);
                            merged.set(k, {
                                ...prev,
                                ...c,
                                uid: c.uid || prev?.uid || "",
                                category: (c.category && c.category !== "默认分组") ? c.category : (prev?.category || c.category || "默认分组"),
                            });
                        }
                        store.cacheContacts(account, Array.from(merged.values()));
                    }
                    writeStatusSnapshot("startup_ready", {
                        auth: bridge.getAuth(),
                        liveContactsCount: liveContacts.length,
                        totalCachedContacts: store.getContacts(account).contacts.length,
                        savedLists: store.getLists(account).map((l) => ({
                            id: l.id,
                            name: l.name,
                            count: l.members.length,
                            uidResolved: l.members.filter((m) => m.uid).length,
                        })),
                    });
                } catch (err) {
                    writeStatusSnapshot("startup_sync_error", {
                        auth: bridge.getAuth(),
                        error: err?.message || String(err),
                    });
                }
            }, 3500);
        }
    },
    onContactsPassive() {
        // Silently cached in bridge; merges on refresh
    },
    onStatusNote(event, info) {
        writeStatusSnapshot(event, info);
    },
});

const scheduler = new BroadcastScheduler({
    store,
    getActiveAccount: () => bridge.getAuth().uin,
    sendMessage: (kind, peer, text, uid) => bridge.sendTextMessage(kind, peer, text, uid),
    RejectedError,
    onStateChanged: (event) => {
        broadcastToWindows("qq_broadcast:state_changed", {
            event,
            status: scheduler.getStatus(),
        });
    },
});

bridge.init();
scheduler.start();

async function requireAccount(explicitAccount) {
    if (!explicitAccount && !bridge.getAuth().uin) {
        await bridge.ensureAuth();
    }
    const acc = String(explicitAccount || bridge.getAuth().uin || "").trim();
    if (!acc) {
        throw new Error("未检测到当前登录 QQ 号，请先确认 QQ 主界面已登录（若刚启动可稍等 2 秒再点刷新）。");
    }
    return acc;
}

ipcMain.handle("qq_broadcast:reportAuth", (event, info) => {
    return bridge.reportRendererAuth({
        ...(info || {}),
        webContentsId: event.sender?.id,
    });
});

ipcMain.handle("qq_broadcast:getState", async () => {
    const auth = await bridge.ensureAuth();
    const account = auth.uin;
    const settings = store.getSettings();
    const legacyDbPath = defaultLegacyDbPath();
    if (!account) {
        return {
            auth,
            settings,
            legacyDbPath,
            scheduler: scheduler.getStatus(),
            contacts: [],
            contactsUpdatedAt: "",
            lists: [],
            tasks: [],
            history: [],
        };
    }
    const { contacts, updatedAt } = store.getContacts(account);
    return {
        auth,
        settings,
        legacyDbPath,
        scheduler: scheduler.getStatus(),
        contacts,
        contactsUpdatedAt: updatedAt,
        lists: store.getLists(account),
        tasks: store.getTasks(account),
        history: store.getHistory(account),
    };
});

ipcMain.handle("qq_broadcast:refreshContacts", async () => {
    const liveContacts = await bridge.fetchAllContacts();
    const account = await requireAccount();
    const existing = store.getContacts(account);
    if (!liveContacts.length) {
        if (existing.contacts.length) return existing;
        return store.cacheContacts(account, []);
    }
    // Merge existing cached contacts with freshly synced live contacts (live contacts win & backfill uid)
    const merged = new Map(existing.contacts.map((c) => [`${c.kind}:${c.peer}`, c]));
    for (const c of liveContacts) {
        const k = `${c.kind}:${c.peer}`;
        const prev = merged.get(k);
        merged.set(k, {
            ...prev,
            ...c,
            uid: c.uid || prev?.uid || "",
            category: (c.category && c.category !== "默认分组") ? c.category : (prev?.category || c.category || "默认分组"),
        });
    }
    return store.cacheContacts(account, Array.from(merged.values()));
});

ipcMain.handle("qq_broadcast:saveList", async (_e, { name, members, listId }) => {
    const account = await requireAccount();
    return store.saveList(account, name, members, listId ?? null);
});

ipcMain.handle("qq_broadcast:removeList", async (_e, { listId, deleteTasks }) => {
    const account = await requireAccount();
    return store.removeList(account, listId, { deleteTasks: Boolean(deleteTasks) });
});

ipcMain.handle("qq_broadcast:saveTask", async (_e, payload) => {
    const account = await requireAccount();
    return store.saveTask(account, payload || {});
});

ipcMain.handle("qq_broadcast:toggleTask", async (_e, { taskId }) => {
    const account = await requireAccount();
    return store.toggleTask(account, taskId);
});

ipcMain.handle("qq_broadcast:deleteTask", async (_e, { taskId }) => {
    const account = await requireAccount();
    store.deleteTask(account, taskId);
    return { ok: true };
});

ipcMain.handle("qq_broadcast:startBroadcast", async (_e, { title, members, rawText }) => {
    const account = await requireAccount();
    const messages = parseMessages(rawText);
    const run = store.enqueue(account, title || "手动群发", members, messages, null);
    scheduler.scheduleRun(account, run.id);
    return run;
});

ipcMain.handle("qq_broadcast:stopRun", async (_e, { runId }) => {
    const account = await requireAccount();
    const skipped = scheduler.stopRun(account, runId);
    return { skipped };
});

ipcMain.handle("qq_broadcast:getRunDetails", async (_e, { runId }) => {
    const account = await requireAccount();
    return store.getRun(account, runId);
});

ipcMain.handle("qq_broadcast:clearHistory", async () => {
    const account = await requireAccount();
    store.clearHistory(account);
    return { ok: true };
});

ipcMain.handle("qq_broadcast:updateSettings", async (_e, patch) => {
    return store.updateSettings(patch || {});
});

ipcMain.handle("qq_broadcast:importLegacy", async (_e, { dbPath } = {}) => {
    const account = await requireAccount();
    return importFromLegacyDb(store, account, dbPath || defaultLegacyDbPath());
});

function onBrowserWindowCreated(window) {
    bridge.trackWindow(window);
}

module.exports = {
    onBrowserWindowCreated,
};
