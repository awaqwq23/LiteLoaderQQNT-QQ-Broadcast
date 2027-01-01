"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { ipcMain, BrowserWindow, dialog } = require("electron");
const { BroadcastStore, parseMessages } = require("./store");
const { NtBridge, RejectedError, nativeGroupCategoryFromRole } = require("./nt_bridge");
const files = require("./attachments");
const records = require("./chat_records");
const stickers = require("./stickers");
const { composeCard } = require("./compose_card");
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

/**
 * Optional zero-coupling integration with `qq_group_categories` plugin.
 * - Works seamlessly when `qq_group_categories` is installed (reads live custom categories + exact order + roles).
 * - Gracefully degrades to QQ's native 3 group sections (我创建的群聊 / 我管理的群聊 / 我加入的群聊) when not installed.
 */
function loadGroupCategoriesMeta(account) {
    const empty = { available: false, pluginActive: false, categories: [], assignments: {}, roles: {} };
    const acc = String(account || "").trim();
    if (!acc) return empty;

    // 1. Live in-process bridge from qq_group_categories (preferred, always up-to-date)
    try {
        const liveApi = globalThis.__qqGroupCategoriesApi;
        if (liveApi && typeof liveApi.getAccountCategories === "function") {
            const snap = liveApi.getAccountCategories(acc);
            if (snap && Array.isArray(snap.categories) && snap.categories.length) {
                return {
                    available: true,
                    pluginActive: true,
                    categories: snap.categories,
                    assignments: snap.assignments || {},
                    roles: snap.roles || {},
                };
            }
        }
    } catch { /* ignore */ }

    // 2. Fallback: read qq_group_categories disk store if plugin data exists
    try {
        const gcPlugin = LiteLoader?.plugins?.qq_group_categories;
        const candidates = [];
        if (gcPlugin?.path?.data) {
            candidates.push(path.join(gcPlugin.path.data, "group_categories.json"));
        }
        candidates.push(path.join(path.dirname(dataDir), "qq_group_categories", "group_categories.json"));

        for (const candidate of candidates) {
            if (!candidate || !fs.existsSync(candidate)) continue;
            const parsed = JSON.parse(fs.readFileSync(candidate, "utf-8"));
            const bucket = parsed?.accounts?.[acc];
            if (bucket && Array.isArray(bucket.categories) && bucket.categories.length) {
                const roles = {};
                for (const [code, g] of Object.entries(bucket.groups || {})) {
                    if (g && ["owner", "admin", "member"].includes(g.role)) {
                        roles[code] = g.role;
                    }
                }
                return {
                    available: true,
                    pluginActive: Boolean(gcPlugin && !gcPlugin.disabled),
                    categories: bucket.categories.map((c) => ({
                        id: c.id,
                        name: c.name,
                        isDefault: c.id === "default",
                    })),
                    assignments: { ...(bucket.assignments || {}) },
                    roles,
                };
            }
        }
    } catch { /* ignore */ }

    return empty;
}

function mergeContactsList(existingContacts, liveContacts) {
    const merged = new Map((existingContacts || []).map((c) => [`${c.kind}:${c.peer}`, c]));
    for (const c of liveContacts || []) {
        const k = `${c.kind}:${c.peer}`;
        const prev = merged.get(k);
        const role = c.kind === "group"
            ? (!c.roleUnknown && c.role ? c.role : (c.role && c.role !== "member" ? c.role : prev?.role || c.role || "member"))
            : "";
        const category = c.kind === "group"
            ? nativeGroupCategoryFromRole(role)
            : ((c.category && c.category !== "默认分组") ? c.category : (prev?.category || c.category || "默认分组"));
        merged.set(k, {
            ...prev,
            ...c,
            uid: c.uid || prev?.uid || "",
            role,
            category,
        });
    }
    return Array.from(merged.values());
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
                        store.cacheContacts(account, mergeContactsList(existing.contacts, liveContacts));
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
    prepareCard: (run, canSend) => composeCard(bridge, run, canSend),
    async sendMessage(kind, peer, message, uid, canSend) {
        if (typeof message === "string") return bridge.sendTextMessage(kind, peer, message, uid, canSend);
        if (message.type === "forward") return bridge.sendElement(kind, peer, message, uid, canSend);
        let media;
        try {
            media = await files.element(message, bridge);
        } catch (err) {
            throw new RejectedError(err.message);
        }
        return bridge.sendElement(kind, peer, media, uid, canSend);
    },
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

require("./greeting_ipc").install({ dataDir, bridge, scheduler, store, requireAccount,
    onChange: (id, revision) => broadcastToWindows("qq_broadcast:greeting_changed", { id, revision }),
});

// Subscribe to live category changes from qq_group_categories if loaded now or shortly after
let _gcSubscribed = false;
function trySubscribeGroupCategories() {
    if (_gcSubscribed) return;
    const liveApi = globalThis.__qqGroupCategoriesApi;
    if (liveApi && typeof liveApi.subscribe === "function") {
        _gcSubscribed = true;
        liveApi.subscribe((reason) => {
            if (reason === "auth") return;
            broadcastToWindows("qq_broadcast:state_changed", {
                event: "group_categories_updated",
                status: scheduler.getStatus(),
            });
        });
    }
}
trySubscribeGroupCategories();
setTimeout(trySubscribeGroupCategories, 2500);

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

function checkSettings(sender) {
    const url = new URL(sender.getURL());
    if (!["app:", "file:", "local:"].includes(url.protocol) || !url.hash.includes("setting")) {
        throw new Error("请在 QQ 设置中的群发助手选择内容。");
    }
}

for (const action of ["listStickers", "previewSticker", "pickStickers"]) {
    ipcMain.handle("qq_broadcast:" + action, async ({ sender }, input) => {
        checkSettings(sender);
        return stickers[action](sender, await requireAccount(), input);
    });
}

ipcMain.handle("qq_broadcast:loadChats", async ({ sender }) => {
    checkSettings(sender);
    const account = await requireAccount();
    return records.loadChats(sender, account, bridge.getChatWindows(), async () => {
        if (bridge.sessionUid) return bridge.verifySessionAccount();
        const { auth } = await bridge.probeMainWindowStore();
        return auth?.uin && auth.uin === bridge.getAuth().uin ? auth.uin : "";
    });
});

ipcMain.handle("qq_broadcast:selectRecords", async ({ sender }, { token, indices }) => {
    const account = await requireAccount();
    return files.grant(sender, account, records.selection(sender, account, token, indices));
});

ipcMain.handle("qq_broadcast:pickAttachments", async ({ sender }) => {
    const account = await requireAccount();
    const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(sender), {
        title: "选择附件", properties: ["openFile", "multiSelections"],
    });
    return Promise.all(result.filePaths.map(async f => files.grant(sender, account, await files.describe(f, /\.(png|jpe?g|gif|webp|bmp)$/i.test(f) ? "image" : "file"))));
});

ipcMain.handle("qq_broadcast:importDraft", async ({ sender }) => {
    const account = await requireAccount();
    const win = BrowserWindow.fromWebContents(sender);
    const result = await dialog.showOpenDialog(win, {
        title: "导入任务草稿", properties: ["openFile"], filters: [{ name: "JSON 草稿", extensions: ["json"] }],
    });
    if (result.canceled) return null;
    const draft = await files.readDraft(result.filePaths[0], account, store.getLists(account), store.getContacts(account).contacts);
    if (draft.attachments.length) {
        const consent = await dialog.showMessageBox(win, {
            type: "question", buttons: ["取消", "加入草稿"], defaultId: 0, cancelId: 0,
            message: "确认允许草稿使用以下本机文件？",
            detail: draft.attachments.map(f => (f.type === "voice" ? "[语音] " : f.type === "image" ? "[图片] " : "[文件] ") + f.path).join("\n"),
        });
        if (consent.response !== 1) return null;
    }
    draft.attachments = draft.attachments.map(f => files.grant(sender, account, f));
    return draft;
});

ipcMain.handle("qq_broadcast:getState", async ({ sender }) => {
    trySubscribeGroupCategories();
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
            groupCategories: loadGroupCategoriesMeta(""),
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
        groupCategories: loadGroupCategoriesMeta(account),
        lists: store.getLists(account),
        voiceReady: Boolean(globalThis.__qqVoiceV1?.prepare),
        tasks: store.getTasks(account).map(t => ({
            ...t, messages: t.messages.map(m => typeof m === "string" ? m : files.grant(sender, account, m)),
        })),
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
    return store.cacheContacts(account, mergeContactsList(existing.contacts, liveContacts));
});

ipcMain.handle("qq_broadcast:saveList", async (_e, { name, members, listId }) => {
    const account = await requireAccount();
    return store.saveList(account, name, members, listId ?? null);
});

ipcMain.handle("qq_broadcast:removeList", async (_e, { listId, deleteTasks }) => {
    const account = await requireAccount();
    return store.removeList(account, listId, { deleteTasks: Boolean(deleteTasks) });
});

async function confirmMerge(sender, account, messages, scheduled) {
    if (messages.length < 2 || messages.some(m => m.type === "forward")) {
        throw new Error("请选择至少两条新内容，已有聊天记录请单独转发。");
    }
    const answer = await dialog.showMessageBox(BrowserWindow.fromWebContents(sender), {
        type: "question", buttons: ["取消", scheduled ? "保存合并任务" : "确认合并发送"], defaultId: 0, cancelId: 0,
        message: "允许先将 " + messages.length + " 条素材发送到自己的 QQ 会话？",
        detail: "账号 " + account + "。" + (scheduled ? "任务每次触发时" : "本批次开始时") +
            "会先发给自己一份，保留聊天记录并可能同步到其他设备。全部准备好后才向每位收件人发送一张合并卡片。",
    });
    if (answer.response !== 1) throw new Error("已取消合并。");
}

ipcMain.handle("qq_broadcast:saveTask", async (_e, payload) => {
    const account = await requireAccount();
    if (payload.expectedAccount && payload.expectedAccount !== account) throw new Error("账号已切换，请重试。");
    const messages = payload.parts ? await files.collectParts(_e.sender, account, payload.parts)
        : await files.collect(_e.sender, account, payload.messages, payload.attachments);
    if (payload.merge) await confirmMerge(_e.sender, account, messages, true);
    if (account !== bridge.getAuth().uin) throw new Error("账号已切换，请重试。");
    return store.saveTask(account, { ...payload, messages });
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

ipcMain.handle("qq_broadcast:startBroadcast", async (_e, { title, members, rawText, attachments, parts, merge, expectedAccount }) => {
    const account = await requireAccount();
    if (expectedAccount && expectedAccount !== account) throw new Error("登录账号已切换，请重新核对收件人。");
    const messages = parts ? await files.collectParts(_e.sender, account, parts)
        : await files.collect(_e.sender, account, rawText?.trim() ? parseMessages(rawText) : [], attachments);
    if (merge) await confirmMerge(_e.sender, account, messages, false);
    if (account !== bridge.getAuth().uin) throw new Error("账号已切换，请重试。");
    const run = store.enqueue(account, title || "手动群发", members, messages, null, merge);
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
    loadGroupCategoriesMeta,
};
