"use strict";

const crypto = require("node:crypto");
const path = require("node:path");
const fs = require("node:fs/promises");
const { ipcMain, webContents, BrowserWindow } = require("electron");

class RejectedError extends Error {
    constructor(message) {
        super(message);
        this.name = "RejectedError";
    }
}

class UncertainError extends Error {
    constructor(message) {
        super(message);
        this.name = "UncertainError";
    }
}

function asEntries(collection) {
    if (!collection) return [];
    if (collection instanceof Map) return Array.from(collection.entries());
    if (Array.isArray(collection)) return collection.map((v, i) => [v?.uid || v?.simpleInfo?.uid || String(i), v]);
    if (typeof collection === "object") return Object.entries(collection);
    return [];
}

function extractBuddyProfile(uid, raw) {
    if (!raw || typeof raw !== "object") return null;
    const core = raw.simpleInfo?.coreInfo || raw.coreInfo || raw;
    const uinCandidates = [core.uin, raw.simpleInfo?.uin, raw.uin, raw.baseInfo?.uin, raw.simpleInfo?.baseInfo?.uin];
    const uin = uinCandidates.map((x) => String(x ?? "").trim()).find((x) => /^[1-9][0-9]{4,14}$/.test(x)) || "";
    const resolvedUid = String(core.uid || raw.simpleInfo?.uid || raw.uid || uid || "").trim();
    const nick = String(core.nick || raw.nick || raw.nickName || "").trim();
    const remark = String(core.remark || raw.remark || "").trim();
    if (!uin) return null;
    return { uid: resolvedUid, uin, nickname: nick, remark };
}

function inferGroupRole(raw, selfUid = "", selfUin = "") {
    if (!raw || typeof raw !== "object") return { role: "member", roleUnknown: true };
    if (raw.memberRole !== undefined && raw.memberRole !== null && raw.memberRole !== 0) {
        const num = Number(raw.memberRole);
        if (num === 4) return { role: "owner", roleUnknown: false };
        if (num === 3) return { role: "admin", roleUnknown: false };
        if (num === 2 || num === 1) return { role: "member", roleUnknown: false };
    }
    if (selfUid && raw.ownerUid && String(raw.ownerUid) === String(selfUid)) {
        return { role: "owner", roleUnknown: false };
    }
    if (selfUin && raw.ownerUin && String(raw.ownerUin) === String(selfUin)) {
        return { role: "owner", roleUnknown: false };
    }
    if (typeof raw.role === "string" && ["owner", "admin", "member"].includes(raw.role)) {
        return { role: raw.role, roleUnknown: false };
    }
    if (raw.isOwner === true) return { role: "owner", roleUnknown: false };
    if (raw.isAdmin === true) return { role: "admin", roleUnknown: false };
    if (typeof raw.privilegeFlag === "number" && raw.privilegeFlag > 0) {
        if ((raw.privilegeFlag & 1) !== 0) return { role: "owner", roleUnknown: false };
        if ((raw.privilegeFlag & 2) !== 0) return { role: "admin", roleUnknown: false };
    }
    return { role: "member", roleUnknown: true };
}

function nativeGroupCategoryFromRole(role) {
    if (role === "owner") return "我创建的群聊";
    if (role === "admin") return "我管理的群聊";
    return "我加入的群聊";
}

function extractGroupEntry(g, selfUid = "", selfUin = "") {
    if (!g || typeof g !== "object") return null;
    const code = String(g.groupCode || g.groupId || g.group_id || "").trim();
    if (!/^[0-9]+$/.test(code)) return null;
    const nickname = String(g.groupName || g.group_name || "").trim();
    const remark = String(g.remarkName || g.groupRemark || g.group_remark || "").trim();
    const { role, roleUnknown } = inferGroupRole(g, selfUid, selfUin);
    return {
        kind: "group",
        peer: code,
        uid: code,
        nickname,
        remark,
        name: remark || nickname || code,
        role,
        roleUnknown,
        category: nativeGroupCategoryFromRole(role),
    };
}

/**
 * In-page probe executed inside QQ's main window to extract current logged-in auth
 * AND already-loaded buddy categories + group list straight from QQNT's live Vue/Vuex/Pinia store.
 */
const MAIN_WINDOW_STORE_PROBE_JS = `(() => {
    const out = { auth: null, friends: [], groups: [], debug: {} };
    try {
        const appEl = document.getElementById('app') || window.app;
        const vueApp = appEl?.__vue_app__;
        const gp = vueApp?.config?.globalProperties || {};
        const vuexState = gp.$store?.state;
        const piniaState = gp.$pinia?.state?.value;
        out.debug.hasVuex = Boolean(vuexState);
        out.debug.hasPinia = Boolean(piniaState);
        out.debug.vuexKeys = vuexState ? Object.keys(vuexState).slice(0, 40) : [];
        out.debug.piniaKeys = piniaState ? Object.keys(piniaState).slice(0, 40) : [];

        const roots = [vuexState, piniaState].filter((x) => x && typeof x === 'object');
        if (!roots.length) return out;

        for (const root of roots) {
            const directCandidates = [
                root.common_Auth?.authData,
                root.common_Login?.authData,
                root.common_Auth,
                root.auth?.authData,
                root.user?.selfInfo,
            ];
            for (const cand of directCandidates) {
                if (cand && cand.uin && /^[0-9]{5,15}$/.test(String(cand.uin))) {
                    out.auth = {
                        uid: String(cand.uid || ''),
                        uin: String(cand.uin),
                        nickName: String(cand.nickName || cand.nick || ''),
                    };
                    break;
                }
            }
            if (out.auth) break;
        }

        const friendMap = new Map();
        const groupMap = new Map();
        const uidToCat = new Map();
        const seen = new Set(roots);
        const queue = roots.map((r) => ({ obj: r, depth: 0, cat: '' }));
        let visited = 0;

        const addFriend = (raw, cat) => {
            if (!raw || typeof raw !== 'object') return;
            const core = raw.simpleInfo?.coreInfo || raw.coreInfo || raw;
            const uin = String(core.uin || raw.simpleInfo?.uin || raw.uin || '').trim();
            const uid = String(core.uid || raw.simpleInfo?.uid || raw.uid || '').trim();
            if (!/^[0-9]{5,15}$/.test(uin) || !uid.startsWith('u_')) return;
            const nick = String(core.nick || raw.nick || raw.nickName || '').trim();
            const remark = String(core.remark || raw.remark || '').trim();
            const prev = friendMap.get(uin);
            const category = cat || uidToCat.get(uid) || prev?.category || '默认分组';
            friendMap.set(uin, {
                kind: 'friend',
                peer: uin,
                uid,
                nickname: nick || prev?.nickname || '',
                remark: remark || prev?.remark || '',
                name: remark || nick || prev?.name || uin,
                category,
            });
        };

        const addGroup = (raw) => {
            if (!raw || typeof raw !== 'object') return;
            const code = String(raw.groupCode || '').trim();
            if (!/^[0-9]{5,15}$/.test(code)) return;
            const gname = String(raw.groupName || '').trim();
            if (!gname && !('memberCount' in raw) && !('maxMember' in raw) && !('memberRole' in raw)) return;
            const remark = String(raw.remarkName || raw.groupRemark || '').trim();
            const prev = groupMap.get(code);
            const memberRole = Number(raw.memberRole || prev?.memberRole || 0) || 0;
            const privilegeFlag = raw.privilegeFlag ?? prev?.privilegeFlag;
            const ownerUid = String(raw.ownerUid || prev?.ownerUid || '');
            let role = prev?.role || 'member';
            let roleUnknown = prev ? Boolean(prev.roleUnknown) : true;
            if (memberRole === 4 || (out.auth?.uid && ownerUid && ownerUid === out.auth.uid) || (typeof privilegeFlag === 'number' && (privilegeFlag & 1) !== 0)) {
                role = 'owner';
                roleUnknown = false;
            } else if (memberRole === 3 || (typeof privilegeFlag === 'number' && (privilegeFlag & 2) !== 0)) {
                role = 'admin';
                roleUnknown = false;
            } else if (memberRole === 2 || memberRole === 1) {
                role = 'member';
                roleUnknown = false;
            }
            const nativeCat = role === 'owner' ? '我创建的群聊' : role === 'admin' ? '我管理的群聊' : '我加入的群聊';
            groupMap.set(code, {
                kind: 'group',
                peer: code,
                uid: code,
                nickname: gname || prev?.nickname || '',
                remark: remark || prev?.remark || '',
                name: remark || gname || prev?.name || code,
                memberRole,
                privilegeFlag,
                ownerUid,
                role,
                roleUnknown,
                category: nativeCat,
            });
        };

        while (queue.length && visited < 4000) {
            const { obj, depth, cat } = queue.shift();
            if (!obj || typeof obj !== 'object' || depth > 7) continue;
            visited++;

            if (!out.auth) {
                const ad = obj.authData || obj.selfInfo;
                if (ad && ad.uin && /^[0-9]{5,15}$/.test(String(ad.uin))) {
                    out.auth = {
                        uid: String(ad.uid || ''),
                        uin: String(ad.uin),
                        nickName: String(ad.nickName || ad.nick || ''),
                    };
                }
            }

            const catName = obj.categroyName || obj.categoryName;
            if (typeof catName === 'string' && catName.trim()) {
                const cleanCat = catName.trim();
                if (Array.isArray(obj.buddyUids)) {
                    for (const u of obj.buddyUids) {
                        if (typeof u === 'string' && u.startsWith('u_')) uidToCat.set(u, cleanCat);
                    }
                }
                if (Array.isArray(obj.buddyList)) {
                    for (const b of obj.buddyList) addFriend(b, cleanCat);
                }
            }

            if (obj.uid && obj.uin) addFriend(obj, cat);
            if (obj.coreInfo && obj.coreInfo.uid && obj.coreInfo.uin) addFriend(obj, cat);
            if (obj.simpleInfo?.coreInfo?.uid && obj.simpleInfo?.coreInfo?.uin) addFriend(obj, cat);
            if (obj.groupCode && ('groupName' in obj || 'maxMember' in obj)) addGroup(obj);

            if (obj instanceof Map) {
                let c = 0;
                for (const v of obj.values()) {
                    if (c++ > 600) break;
                    if (v && typeof v === 'object' && !seen.has(v)) {
                        seen.add(v);
                        queue.push({ obj: v, depth: depth + 1, cat: catName || cat });
                    }
                }
            } else if (Array.isArray(obj)) {
                const lim = Math.min(obj.length, 600);
                for (let i = 0; i < lim; i++) {
                    const v = obj[i];
                    if (v && typeof v === 'object' && !seen.has(v)) {
                        seen.add(v);
                        queue.push({ obj: v, depth: depth + 1, cat: catName || cat });
                    }
                }
            } else {
                const keys = Object.keys(obj);
                for (let i = 0; i < keys.length && i < 200; i++) {
                    const k = keys[i];
                    if (k.startsWith('__') || k === 'dep' || k === 'curMsgs' || k === 'msgListRef' || k === 'aio_chatMsgArea') continue;
                    let v;
                    try { v = obj[k]; } catch { continue; }
                    if (v && typeof v === 'object' && !seen.has(v)) {
                        seen.add(v);
                        queue.push({ obj: v, depth: depth + 1, cat: catName || cat });
                    }
                }
            }
        }

        for (const f of friendMap.values()) {
            if (f.category === '默认分组' && uidToCat.has(f.uid)) {
                f.category = uidToCat.get(f.uid);
            }
        }

        out.friends = Array.from(friendMap.values());
        out.groups = Array.from(groupMap.values());
    } catch (e) {
        out.error = String(e && e.message ? e.message : e);
    }
    return out;
})()`;

class NtBridge {
    constructor({ onAuthUpdate, onContactsPassive, onStatusNote } = {}) {
        this.onAuthUpdate = onAuthUpdate || (() => {});
        this.onContactsPassive = onContactsPassive || (() => {});
        this.onStatusNote = onStatusNote || (() => {});
        this.primaryWebContentsId = null;
        this.sessionUid = "";
        this.auth = { uid: "", uin: "", nickName: "" };
        this.passiveGroups = new Map();
        this.passiveBuddyCategories = [];
        this._hooked = false;
        this.lastDiag = {};
    }

    init() {
        if (this._hooked) return;
        const interceptor = globalThis.IpcInterceptor;
        if (!interceptor) {
            this.lastDiag.interceptorMissing = true;
            this.onStatusNote("ipc_interceptor_missing", this.lastDiag);
            return;
        }
        this._hooked = true;

        interceptor.onIpcSendEvents("nodeIKernelSessionListener/onSessionInitComplete", (...args) => {
            try {
                const payload = args?.[2]?.payload || args?.[1]?.payload;
                this.lastDiag.sessionInitPayloadKeys = payload ? Object.keys(payload) : [];
                if (payload?.uid) {
                    this.sessionUid = String(payload.uid);
                    if (this.auth.uid !== this.sessionUid) this.auth = { uid: this.sessionUid, uin: "", nickName: "" };
                    if (payload.uin && /^[0-9]+$/.test(String(payload.uin))) {
                        this.auth.uin = String(payload.uin);
                    }
                    this._resolveSelfUinIfNeeded()
                        .then(() => this.onStatusNote("session_init_resolved", { auth: this.getAuth(), diag: this.lastDiag }))
                        .catch((err) => this.onStatusNote("session_init_resolve_err", { err: err?.message, auth: this.getAuth() }));
                    this.onAuthUpdate(this.getAuth());
                }
            } catch { /* ignore */ }
        });

        interceptor.onIpcSendEvents("nodeIKernelGroupListener/onGroupListUpdate", (...args) => {
            try {
                const payload = args?.[2]?.payload || args?.[1]?.payload;
                const list = payload?.groupList || (Array.isArray(payload) ? payload : []);
                if (Array.isArray(list) && list.length) {
                    for (const g of list) {
                        const entry = extractGroupEntry(g, this.auth.uid, this.auth.uin);
                        if (entry) this.passiveGroups.set(entry.peer, entry);
                    }
                    this.onContactsPassive();
                }
            } catch { /* ignore */ }
        });

        interceptor.onIpcSendEvents(["nodeIKernelBuddyListener/onBuddyListChangedV2", "nodeIKernelBuddyListener/onBuddyListChange"], (...args) => {
            try {
                const payload = args?.[2]?.payload || args?.[1]?.payload;
                const data = payload?.data || payload?.categoryList || (Array.isArray(payload) ? payload : null);
                if (Array.isArray(data) && data.length) {
                    this.passiveBuddyCategories = data;
                    this.onContactsPassive();
                }
            } catch { /* ignore */ }
        });
    }

    trackWindow(win) {
        if (!win || !win.webContents) return;
        const wc = win.webContents;
        const update = () => {
            try {
                const url = wc.getURL() || "";
                if (url.includes("#/main") || url.includes("#/chat")) {
                    this.primaryWebContentsId = wc.id;
                    if (!this.auth.uin) {
                        setTimeout(() => {
                            if (!this.auth.uin) this.ensureAuth().catch(() => {});
                        }, 1500);
                    }
                }
            } catch { /* ignore */ }
        };
        wc.on("did-finish-load", update);
        wc.on("did-navigate-in-page", update);
        update();
    }

    reportRendererAuth(info) {
        if (!info || typeof info !== "object") return this.getAuth();
        let changed = false;
        if (info.uid && info.uid !== this.auth.uid) {
            this.auth.uid = String(info.uid);
            changed = true;
        }
        if (info.uin && /^[0-9]+$/.test(String(info.uin)) && String(info.uin) !== this.auth.uin) {
            this.auth.uin = String(info.uin);
            changed = true;
        }
        if (info.nickName && info.nickName !== this.auth.nickName) {
            this.auth.nickName = String(info.nickName);
            changed = true;
        }
        if (info.webContentsId && Number.isInteger(info.webContentsId)) {
            this.primaryWebContentsId = info.webContentsId;
        }
        if (changed) {
            this.onAuthUpdate(this.getAuth());
            this.onStatusNote("auth_updated", { auth: this.getAuth() });
        }
        return this.getAuth();
    }

    getAuth() {
        return { ...this.auth };
    }

    getChatWindows() {
        const wins = [];
        try {
            const all = BrowserWindow.getAllWindows();
            this.lastDiag.windowUrls = all.filter((w) => w && !w.isDestroyed()).map((w) => ({
                id: w.webContents?.id,
                url: w.webContents?.getURL?.() || "",
            }));
            for (const win of all) {
                if (!win || win.isDestroyed()) continue;
                const url = win.webContents.getURL() || "";
                if (url.includes("#/main") || url.includes("#/chat")) {
                    wins.push(win);
                }
            }
        } catch { /* ignore */ }
        return wins;
    }

    async probeMainWindowStore() {
        const wins = this.getChatWindows();
        let best = { auth: null, friends: [], groups: [] };
        for (const win of wins) {
            try {
                const res = await win.webContents.executeJavaScript(MAIN_WINDOW_STORE_PROBE_JS, true);
                if (!res) continue;
                this.lastDiag.probeDebug = res.debug || {};
                if (res.error) this.lastDiag.probeError = res.error;
                if (res.auth && res.auth.uin) {
                    this.reportRendererAuth({ ...res.auth, webContentsId: win.webContents.id });
                    best.auth = res.auth;
                }
                if (Array.isArray(res.friends) && res.friends.length > best.friends.length) {
                    best.friends = res.friends;
                }
                if (Array.isArray(res.groups) && res.groups.length > best.groups.length) {
                    best.groups = res.groups;
                }
            } catch (err) {
                this.lastDiag.probeExecError = err?.message || String(err);
            }
        }
        return best;
    }

    async verifySessionAccount() {
        // The QQ login event, not the renderer, supplies the session UID.
        const uid = this.sessionUid;
        if (!uid.startsWith("u_") || uid !== this.auth.uid || !this.getChatWindows().length) return "";
        const profile = (await this.fetchUserDetailMap([uid])).get(uid);
        if (!profile || profile.uid !== uid || this.sessionUid !== uid || this.auth.uid !== uid) return "";
        return profile.uin === this.auth.uin ? profile.uin : "";
    }

    async ensureAuth() {
        if (this.auth.uin) return this.getAuth();
        // Layer 1: Resolve selfUid via verified QQNT 9.9.37 fetchUserDetailInfo(uid: [selfUid])
        await this._resolveSelfUinIfNeeded();
        if (this.auth.uin) return this.getAuth();
        // Layer 2: Live main window Vue/Vuex/Pinia store probe
        await this.probeMainWindowStore();
        if (this.auth.uin) return this.getAuth();
        // Layer 3: If probe found uid without uin, resolve again
        await this._resolveSelfUinIfNeeded();
        return this.getAuth();
    }

    _pickWebContentsId() {
        const candidates = [2];
        if (this.primaryWebContentsId && !candidates.includes(this.primaryWebContentsId)) {
            candidates.push(this.primaryWebContentsId);
        }
        for (const win of this.getChatWindows()) {
            if (!candidates.includes(win.webContents.id)) candidates.push(win.webContents.id);
        }
        try {
            for (const wc of webContents.getAllWebContents()) {
                if (!wc.isDestroyed() && !candidates.includes(wc.id)) {
                    candidates.push(wc.id);
                }
            }
        } catch { /* ignore */ }

        for (const id of candidates) {
            const wc = webContents.fromId(id);
            if (!wc || wc.isDestroyed()) continue;
            const listeners = ipcMain.listeners(`RM_IPCFROM_RENDERER${id}`);
            if (listeners && listeners.length > 0) {
                return id;
            }
        }
        return null;
    }

    invokeNt(cmdName, payload, { wait = true, timeoutMs = 12000, cmdType = "invoke", eventName = "ntApi" } = {}) {
        const interceptor = globalThis.IpcInterceptor;
        if (!interceptor) {
            return Promise.reject(new UncertainError("前置插件 ipc_interceptor 未加载"));
        }
        const wcId = this._pickWebContentsId();
        if (!wcId) {
            return Promise.reject(new UncertainError("未找到活跃的 QQ 主窗口内核通道"));
        }
        const wc = webContents.fromId(wcId);
        const inChannel = `RM_IPCFROM_MAIN${wcId}`;
        const outChannel = `RM_IPCFROM_RENDERER${wcId}`;
        const listeners = ipcMain.listeners(outChannel);
        if (!listeners.length) {
            return Promise.reject(new UncertainError("QQ 内核监听尚未就绪"));
        }

        const callbackId = crypto.randomUUID();
        let responsePromise = Promise.resolve(null);

        if (wait) {
            responsePromise = new Promise((resolve, reject) => {
                let settled = false;
                let unhook = () => {};
                const timer = setTimeout(() => {
                    if (settled) return;
                    settled = true;
                    unhook();
                    reject(new UncertainError(`QQ 内核调用超时 (${cmdName})`));
                }, timeoutMs);

                const finish = (val) => {
                    if (settled) return;
                    settled = true;
                    clearTimeout(timer);
                    unhook();
                    resolve(val);
                };

                unhook = interceptor.interceptIpcSend((channel, ...args) => {
                    if (channel !== inChannel) return { action: "pass" };
                    if (typeof wait === "boolean") {
                        if (args[0]?.callbackId === callbackId) {
                            finish(args[1]);
                            return { action: "block" };
                        }
                    } else if (typeof wait === "string") {
                        if (args?.[1]?.cmdName === wait) {
                            finish(args[1]?.payload);
                            return { action: "pass" };
                        }
                    }
                    return { action: "pass" };
                });
            });
        }

        const fakeEvent = {
            sender: wc,
            reply(...replyArgs) {
                if (wc && !wc.isDestroyed()) {
                    wc.send(outChannel, ...replyArgs);
                }
            },
        };
        const header = { peerId: wcId, callbackId, type: "request", eventName };
        const body = { cmdName, cmdType, payload };

        for (const fn of listeners) {
            try {
                fn(fakeEvent, header, body);
            } catch (err) {
                console.error(`[qq_broadcast] invokeNt(${cmdName}) listener error:`, err?.message || err);
            }
        }

        return responsePromise;
    }

    /**
     * Fetch profile map for an array of UIDs using the exact QQNT 9.9.37 `fetchUserDetailInfo`
     * signature verified in lite-tools v4.0.6:
     *   payload: [{ callFrom: "BuddyProfileStore", uid: [uid1, ...], bizList: [0], source: 0 }, null]
     *   returns: { detail: Map<uid, { simpleInfo: { coreInfo: { uin, uid, nick, remark } } }> }
     */
    async fetchUserDetailMap(uids) {
        const list = (uids || []).map((u) => String(u || "").trim()).filter(Boolean);
        if (!list.length) return new Map();
        const res = await this.invokeNt(
            "nodeIKernelProfileService/fetchUserDetailInfo",
            [{ callFrom: "BuddyProfileStore", uid: list, bizList: [0], source: 0 }, null],
            { wait: true, timeoutMs: 10000 }
        );
        const out = new Map();
        for (const [k, v] of asEntries(res?.detail || res)) {
            const prof = extractBuddyProfile(k, v);
            if (prof) out.set(prof.uid || k, prof);
        }
        return out;
    }

    async _resolveSelfUinIfNeeded() {
        if (!this.auth.uid || this.auth.uin) return;
        try {
            const uid = this.auth.uid;
            const detailMap = await this.fetchUserDetailMap([uid]);
            if (uid !== this.auth.uid) return;
            const prof = detailMap.get(uid);
            this.lastDiag.fetchSelfDetailResult = prof || { mapSize: detailMap.size };
            if (prof && prof.uin) {
                this.auth.uin = prof.uin;
                if (prof.nickname) this.auth.nickName = prof.nickname;
                this.onAuthUpdate(this.getAuth());
                return;
            }
        } catch (err) {
            this.lastDiag.fetchSelfDetailErr = err?.message || String(err);
        }
    }

    async fetchAllContacts() {
        await this.ensureAuth();
        const probed = await this.probeMainWindowStore();
        await this._resolveSelfUinIfNeeded();

        const merged = new Map();
        const put = (c) => {
            if (!c || !c.kind || !c.peer) return;
            const key = `${c.kind}:${c.peer}`;
            const prev = merged.get(key);
            if (!prev) {
                merged.set(key, {
                    kind: c.kind,
                    peer: String(c.peer),
                    uid: String(c.uid || ""),
                    nickname: String(c.nickname || ""),
                    remark: String(c.remark || ""),
                    name: String(c.remark || c.nickname || c.name || c.peer),
                    role: c.kind === "group" ? String(c.role || "member") : "",
                    roleUnknown: Boolean(c.roleUnknown),
                    category: String(c.category || (c.kind === "group" ? nativeGroupCategoryFromRole(c.role) : "默认分组")),
                });
                return;
            }
            const resolvedRole = c.kind === "group"
                ? (!c.roleUnknown && c.role ? c.role : !prev.roleUnknown && prev.role ? prev.role : (c.role && c.role !== "member" ? c.role : prev.role || "member"))
                : "";
            const resolvedCat = c.kind === "group"
                ? nativeGroupCategoryFromRole(resolvedRole)
                : ((c.category && c.category !== "默认分组") ? c.category : (prev.category || c.category || "默认分组"));
            merged.set(key, {
                kind: c.kind,
                peer: String(c.peer),
                uid: String(c.uid || prev.uid || ""),
                nickname: String(c.nickname || prev.nickname || ""),
                remark: String(c.remark || prev.remark || ""),
                name: String(c.remark || c.nickname || c.name || prev.name || c.peer),
                role: resolvedRole,
                roleUnknown: Boolean(c.roleUnknown && prev.roleUnknown),
                category: resolvedCat,
            });
        };

        // 1. Live main window store contacts
        for (const f of probed.friends || []) put(f);
        for (const g of probed.groups || []) put(g);

        // 2. Active ntApi buddy categories (try QQNT 9.9.37 IPC shapes & listener event)
        let categories = [];
        for (const [args, waitOpt] of [
            [[{ force_refresh: true }, null], true],
            [[{ force_refresh: true }, null], "nodeIKernelBuddyListener/onBuddyListChangedV2"],
            [["0", true, 0, null], true],
            [["0", true, 0], true],
        ]) {
            try {
                const res = await this.invokeNt("nodeIKernelBuddyService/getBuddyListV2", args, { wait: waitOpt, timeoutMs: 3500 });
                const arr = res?.data || res?.categoryList || (Array.isArray(res) ? res : null);
                if (Array.isArray(arr) && arr.length) {
                    categories = arr;
                    break;
                }
            } catch { /* try next shape */ }
        }
        if (!categories.length && this.passiveBuddyCategories.length) {
            categories = this.passiveBuddyCategories;
        }

        const uidToCategory = new Map();
        const allUids = [];
        for (const cat of categories) {
            const catName = String(cat?.categroyName || cat?.categoryName || "默认分组").trim() || "默认分组";
            const uids = Array.isArray(cat?.buddyUids) ? cat.buddyUids : [];
            for (const u of uids) {
                const uidStr = String(u || "").trim();
                if (!uidStr || uidToCategory.has(uidStr)) continue;
                uidToCategory.set(uidStr, catName);
                allUids.push(uidStr);
            }
            if (!uids.length && Array.isArray(cat?.buddyList)) {
                for (const b of cat.buddyList) {
                    const prof = extractBuddyProfile(b?.uid, b);
                    if (prof) {
                        put({
                            kind: "friend",
                            peer: prof.uin,
                            uid: prof.uid,
                            nickname: prof.nickname,
                            remark: prof.remark,
                            name: prof.remark || prof.nickname || prof.uin,
                            category: catName,
                        });
                    }
                }
            }
        }

        // Resolve all buddy UIDs using verified fetchUserDetailInfo in chunks of 100
        for (let i = 0; i < allUids.length; i += 100) {
            const chunk = allUids.slice(i, i + 100);
            try {
                const detailMap = await this.fetchUserDetailMap(chunk);
                for (const [uidKey, prof] of detailMap.entries()) {
                    put({
                        kind: "friend",
                        peer: prof.uin,
                        uid: prof.uid || uidKey,
                        nickname: prof.nickname,
                        remark: prof.remark,
                        name: prof.remark || prof.nickname || prof.uin,
                        category: uidToCategory.get(prof.uid || uidKey) || "默认分组",
                    });
                }
            } catch { /* ignore */ }
        }

        // 3. Active ntApi group list refresh (also backfills exact memberRole for native 我创建/我管理/我加入分组)
        for (const args of [
            [{ force_refresh: false }, null],
            [false, null],
            [false],
        ]) {
            try {
                const payload = await this.invokeNt("nodeIKernelGroupService/getGroupList", args, {
                    wait: "nodeIKernelGroupListener/onGroupListUpdate",
                    timeoutMs: 3500,
                });
                const list = payload?.groupList || (Array.isArray(payload) ? payload : []);
                if (Array.isArray(list) && list.length) {
                    for (const g of list) {
                        const entry = extractGroupEntry(g, this.auth.uid, this.auth.uin);
                        if (entry) {
                            this.passiveGroups.set(entry.peer, entry);
                            put(entry);
                        }
                    }
                    break;
                }
            } catch { /* try next shape */ }
        }

        for (const g of this.passiveGroups.values()) put(g);

        const list = Array.from(merged.values());
        this.onStatusNote("refresh_contacts", {
            auth: this.getAuth(),
            liveContactsCount: list.length,
            probedFriends: probed.friends?.length || 0,
            probedGroups: probed.groups?.length || 0,
            categoriesCount: categories.length,
            passiveGroups: this.passiveGroups.size,
            diag: this.lastDiag,
        });
        return list;
    }

    async resolveFriendUid(uin, knownUid = "") {
        if (knownUid && typeof knownUid === "string" && knownUid.startsWith("u_")) {
            return knownUid;
        }
        const probed = await this.probeMainWindowStore();
        const hit = (probed.friends || []).find((f) => String(f.peer) === String(uin) && f.uid);
        if (hit) return hit.uid;

        for (const args of [
            [{ uinList: [String(uin)] }, null],
            ["nodeStore", [String(uin)], null],
            ["nodeStore", [String(uin)]],
        ]) {
            try {
                const res = await this.invokeNt("nodeIKernelProfileService/getUidByUin", args, { timeoutMs: 5000 });
                for (const [, val] of asEntries(res?.uidInfo || res)) {
                    if (typeof val === "string" && val.startsWith("u_")) return val;
                }
            } catch { /* try next */ }
        }
        return "";
    }

    async preparePicture(input) {
        // Use the same QQ media copy as pasting an image. The copy may differ in size after stripping EXIF.
        const copy = await this.invokeNt("nodeIKernelMsgService/copyFileWithDelExifInfo",
            [{ sourcePath: input, elementSubType: 0 }, null]);
        if (!copy?.newPath || !copy.md5) throw new Error("QQ 无法准备图片，请检查格式或选择作为文件发送。");
        const sourcePath = copy.newPath;
        const fileApi = { eventName: "FileApi" };
        const [dimensions, type, stat] = await Promise.all([
            this.invokeNt("getImageSizeFromPath", [sourcePath], fileApi),
            this.invokeNt("getFileType", [sourcePath], fileApi),
            fs.stat(sourcePath),
        ]);
        if (!(dimensions?.width > 0 && dimensions?.height > 0 && stat.size > 0)) {
            throw new Error("图片无法解码，请选择其他图片或作为文件发送。");
        }
        return {
            elementType: 2, elementId: "",
            picElement: {
                sourcePath, md5HexStr: copy.md5, fileSize: String(stat.size), fileName: path.basename(sourcePath),
                picWidth: dimensions.width, picHeight: dimensions.height, original: true,
                picType: type?.ext === "gif" ? 2000 : 1000, picSubType: 0,
                thumbPath: null, fileUuid: "", fileSubId: "", thumbFileSize: 0, summary: "",
            },
        };
    }

    textElement(text) {
        const content = String(text || "");
        if (!content.trim()) {
            throw new RejectedError("发送内容不能为空");
        }
        return {
            elementType: 1,
            elementId: "",
            textElement: { content, atType: 0, atUid: "", atTinyId: "", atNtUid: "" },
        };
    }

    async sendTextMessage(kind, peer, text, knownUid = "", canSend) {
        return this.sendElement(kind, peer, this.textElement(text), knownUid, canSend);
    }

    async sendElement(kind, peer, element, knownUid = "", canSend = () => true) {
        let chatType;
        let peerUid;
        if (kind === "group") {
            chatType = 2;
            peerUid = String(peer);
        } else if (kind === "friend") {
            chatType = 1;
            peerUid = await this.resolveFriendUid(peer, knownUid);
            if (!peerUid) {
                throw new RejectedError(`无法解析好友 ${peer} 的内部 UID，请先在 QQ 左侧点开一次「联系人」列表，再点「刷新通讯录」`);
            }
        } else {
            throw new RejectedError("无效的接收对象类型");
        }

        const contact = { chatType, peerUid, guildId: "" };
        const msgAttributeInfos = new Map();
        let method = "sendMsg";
        let request = { msgId: "0", peer: contact, msgElements: [element], msgAttributeInfos };
        if (element.type === "forward") {
            const { srcContact, msgInfos } = element;
            if (msgInfos.length === 1) {
                method = "forwardMsgWithComment";
                request = { srcContact, dstContacts: [contact], msgIds: [msgInfos[0].msgId], commentElements: [], msgAttributeInfos };
            } else {
                method = "multiForwardMsgWithComment";
                request = { srcContact, dstContact: contact, msgInfos, commentElements: [], msgAttributeInfos };
            }
        }
        if (!canSend()) throw new RejectedError("已停止发送或登录账号已变更");
        const res = await this.invokeNt("nodeIKernelMsgService/" + method, [request, null], {
            wait: true, timeoutMs: method === "sendMsg" ? 15000 : 30000,
        });

        if (res && typeof res === "object" && "result" in res) {
            if (res.result === 0) {
                return res.msgId ? `msgId:${res.msgId}` : "已提交发送";
            }
            throw new RejectedError(`QQ 返回错误码 ${res.result}${res.errMsg ? `：${res.errMsg}` : ""}`);
        }
        if (res === null || res === undefined || method !== "sendMsg") {
            throw new UncertainError("未收到 QQ 发送回执；消息可能已发出，请核实聊天记录");
        }
        return "已提交发送";
    }
}

module.exports = {
    NtBridge,
    RejectedError,
    UncertainError,
    extractBuddyProfile,
    extractGroupEntry,
    inferGroupRole,
    nativeGroupCategoryFromRole,
};
