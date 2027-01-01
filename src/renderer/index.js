// Renderer entry for QQ Broadcast (LiteLoaderQQNT v4)

const api = window.qq_broadcast;
const DAY_LABELS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

// --- 1. Quietly sync logged-in authData from main QQ window Vue store ---
function findAuthDataInApp() {
    try {
        const direct = window.app?.__vue_app__?.config?.globalProperties?.$store?.state?.common_Auth?.authData;
        if (direct && direct.uin) return direct;
    } catch { /* fallback BFS */ }

    try {
        const root = window.app?.__vue_app__?.config?.globalProperties?.$store?.state;
        if (!root || typeof root !== "object") return null;
        const queue = [root];
        const seen = new Set([root]);
        let steps = 0;
        while (queue.length && steps < 400) {
            steps++;
            const cur = queue.shift();
            if (!cur || typeof cur !== "object") continue;
            if (cur.authData && cur.authData.uin) return cur.authData;
            for (const key of Object.keys(cur)) {
                if (key.startsWith("__") || key === "dep") continue;
                const val = cur[key];
                if (val && typeof val === "object" && !seen.has(val)) {
                    seen.add(val);
                    queue.push(val);
                }
            }
        }
    } catch { /* ignore */ }
    return null;
}

let _authSyncStarted = false;
function trySyncMainWindowAuth() {
    if (!api || _authSyncStarted) return;
    if (!location.hash.includes("#/main") && !location.hash.includes("#/chat")) return;
    _authSyncStarted = true;
    let attempts = 0;
    const timer = setInterval(() => {
        attempts++;
        const auth = findAuthDataInApp();
        if (auth && auth.uin) {
            clearInterval(timer);
            api.reportAuth({
                uid: String(auth.uid || ""),
                uin: String(auth.uin || ""),
                nickName: String(auth.nickName || auth.nick || ""),
            }).catch(() => {});
        } else if (attempts >= 45) {
            clearInterval(timer);
            _authSyncStarted = false;
        }
    }, 1000);
}

try {
    if (location.pathname === "/renderer/index.html") {
        trySyncMainWindowAuth();
        if (window.navigation) {
            navigation.addEventListener("navigatesuccess", () => trySyncMainWindowAuth());
        }
        window.addEventListener("hashchange", () => trySyncMainWindowAuth());
    }
} catch { /* ignore */ }

// --- 2. Helper utilities for Settings UI ---
function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
        if (v === undefined || v === null) continue;
        if (k === "class") node.className = v;
        else if (k === "style" && typeof v === "string") node.setAttribute("style", v);
        else if (k.startsWith("on") && typeof v === "function") node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === "checked" || k === "disabled" || k === "selected" || k === "indeterminate") node[k] = Boolean(v);
        else if (k === "value") node.value = v;
        else node.setAttribute(k, String(v));
    }
    for (const ch of children.flat()) {
        if (ch === undefined || ch === null || ch === false) continue;
        node.appendChild(typeof ch === "string" || typeof ch === "number" ? document.createTextNode(String(ch)) : ch);
    }
    return node;
}

// QQ settings may scroll several levels above the plugin. Restore after synchronous DOM replacement.
function rememberScroll(host) {
    const parents = [];
    for (let node = host; node; node = node.parentElement || node.getRootNode().host) {
        if (node.scrollTop) parents.push([node, node.scrollTop]);
    }
    const lists = [".qqb-tree", ".qqb-selected-chips", ".qqb-modal", ".qqg-list", ".qqg-issues"]
        .map(selector => [selector, Array.from(host.querySelectorAll(selector), item => item.scrollTop)]);
    return () => {
        for (const [selector, offsets] of lists) {
            host.querySelectorAll(selector).forEach((item, i) => {
                if (offsets[i] != null) item.scrollTop = offsets[i];
            });
        }
        for (const [node, top] of parents) node.scrollTop = top;
    };
}

function contactKey(c) {
    return `${c.kind}:${c.peer}`;
}

function avatarUrlFor(c) {
    const peer = encodeURIComponent(String(c.peer || ""));
    if (c.kind === "group") {
        return `https://p.qlogo.cn/gh/${peer}/${peer}/100/`;
    }
    return `https://q1.qlogo.cn/g?b=qq&nk=${peer}&s=100`;
}

function createAvatarNode(c, small = false) {
    const fallbackChar = (c.remark || c.nickname || c.name || c.peer || "?").trim().slice(0, 1).toUpperCase();
    const wrap = el("span", { class: `qqb-avatar-wrap${small ? " sm" : ""}` });
    const img = el("img", {
        class: "qqb-avatar-img",
        src: avatarUrlFor(c),
        loading: "lazy",
        referrerpolicy: "no-referrer",
        alt: fallbackChar,
        onError: () => {
            img.remove();
            wrap.textContent = fallbackChar;
        },
    });
    wrap.appendChild(img);
    return wrap;
}

function formatContactPrimaryAndOrig(c) {
    const remark = String(c.remark || "").trim();
    const nick = String(c.nickname || "").trim();
    const fallback = String(c.name || c.peer || "").trim();
    if (remark && nick && remark !== nick) {
        return { primary: remark, orig: `(${nick})` };
    }
    return { primary: remark || nick || fallback, orig: "" };
}

function splitMessagesClient(text) {
    return String(text || "")
        .split(/^---[ \t]*\r?$/m)
        .map((s) => s.trim())
        .filter(Boolean);
}

const GROUP_ROLE_PRIORITY = { owner: 0, admin: 1, member: 2 };
const NATIVE_GROUP_CATS = ["我创建的群聊", "我管理的群聊", "我加入的群聊"];

function resolveGroupRole(c, groupCategories) {
    const gcRole = groupCategories?.roles?.[c.peer];
    if (gcRole === "owner" || gcRole === "admin") return gcRole;
    if (c.role === "owner" || c.role === "admin") return c.role;
    if (c.category === "我创建的群聊") return "owner";
    if (c.category === "我管理的群聊") return "admin";
    return gcRole || c.role || "member";
}

function nativeGroupCatForRole(role) {
    if (role === "owner") return "我创建的群聊";
    if (role === "admin") return "我管理的群聊";
    return "我加入的群聊";
}

function createGroupRoleBadge(role) {
    if (role === "owner") return el("span", { class: "qqb-role-badge owner", title: "你是本群群主" }, "群主");
    if (role === "admin") return el("span", { class: "qqb-role-badge admin", title: "你是本群管理员" }, "管理员");
    return null;
}

/**
 * Group friends & QQ groups into selectable tree sections.
 * Compatible with BOTH:
 * - Standalone QQ native group categories (我创建的群聊 / 我管理的群聊 / 我加入的群聊)
 * - `qq_group_categories` custom categories (preserving user's exact drag order)
 */
function groupContactsByCategory(contacts, query, kindFilter = "all", groupCategories = null, groupViewMode = "auto") {
    const q = String(query || "").trim().toLowerCase();
    const useCustomGroups = Boolean(groupCategories?.available) && groupViewMode !== "native";
    const sections = [];

    // 1. Friends (grouped by QQ native friend category)
    if (kindFilter === "all" || kindFilter === "friend") {
        const friendBuckets = new Map();
        for (const c of contacts || []) {
            if (c.kind !== "friend") continue;
            const cat = c.category || "默认分组";
            if (q) {
                const hay = `${c.name} ${c.nickname} ${c.remark} ${c.peer} ${cat}`.toLowerCase();
                if (!hay.includes(q)) continue;
            }
            if (!friendBuckets.has(cat)) friendBuckets.set(cat, []);
            friendBuckets.get(cat).push(c);
        }
        const friendEntries = Array.from(friendBuckets.entries()).sort(([a], [b]) => a.localeCompare(b, "zh-CN"));
        for (const [catName, rows] of friendEntries) {
            sections.push({
                key: `friend:${catName}`,
                label: catName,
                scope: "friend",
                rows,
            });
        }
    }

    // 2. Groups (custom categories from qq_group_categories OR native 我创建/我管理/我加入)
    if (kindFilter === "all" || kindFilter === "group") {
        const groupContacts = (contacts || [])
            .filter((c) => c.kind === "group")
            .map((c) => ({ ...c, _resolvedRole: resolveGroupRole(c, groupCategories) }));

        const sortGroupRows = (rows) =>
            rows.sort((a, b) => {
                const ra = GROUP_ROLE_PRIORITY[a._resolvedRole] ?? 2;
                const rb = GROUP_ROLE_PRIORITY[b._resolvedRole] ?? 2;
                if (ra !== rb) return ra - rb;
                const na = String(a.remark || a.nickname || a.name || a.peer);
                const nb = String(b.remark || b.nickname || b.name || b.peer);
                return na.localeCompare(nb, "zh-CN") || String(a.peer).localeCompare(String(b.peer));
            });

        if (useCustomGroups) {
            const customCats = groupCategories.categories || [];
            const assignments = groupCategories.assignments || {};
            const validIds = new Set(customCats.map((c) => c.id));
            const fallbackId = validIds.has("default") ? "default" : customCats[0]?.id || "default";
            const catNameById = new Map(customCats.map((c) => [c.id, c.name]));
            const buckets = new Map(customCats.map((c) => [c.id, []]));

            for (const g of groupContacts) {
                const assigned = assignments[g.peer];
                const catId = assigned && validIds.has(assigned) ? assigned : fallbackId;
                const catName = catNameById.get(catId) || "默认分组";
                if (q) {
                    const hay = `${g.name} ${g.nickname} ${g.remark} ${g.peer} ${catName}`.toLowerCase();
                    if (!hay.includes(q)) continue;
                }
                if (!buckets.has(catId)) buckets.set(catId, []);
                buckets.get(catId).push(g);
            }

            for (const cat of customCats) {
                const rows = sortGroupRows(buckets.get(cat.id) || []);
                if (!rows.length) continue;
                sections.push({
                    key: `group_custom:${cat.id}`,
                    label: cat.name,
                    scope: "group",
                    rows,
                });
            }
        } else {
            const nativeBuckets = new Map(NATIVE_GROUP_CATS.map((name) => [name, []]));
            for (const g of groupContacts) {
                const nativeCat = nativeGroupCatForRole(g._resolvedRole);
                if (q) {
                    const hay = `${g.name} ${g.nickname} ${g.remark} ${g.peer} ${nativeCat}`.toLowerCase();
                    if (!hay.includes(q)) continue;
                }
                nativeBuckets.get(nativeCat).push(g);
            }
            for (const catName of NATIVE_GROUP_CATS) {
                const rows = sortGroupRows(nativeBuckets.get(catName) || []);
                if (!rows.length) continue;
                sections.push({
                    key: `group_native:${catName}`,
                    label: catName,
                    scope: "group",
                    rows,
                });
            }
        }
    }

    return sections;
}

/**
 * Create an IME-safe search input whose DOM node is NOT destroyed while typing Chinese.
 * Only invokes `onQueryChange(value)` when IME composition is inactive or finished.
 */
function createImeSearchInput({ placeholder, value, onQueryChange }) {
    let composing = false;
    const input = el("input", {
        class: "qqb-input",
        type: "text",
        placeholder,
        value: value || "",
    });
    input.addEventListener("compositionstart", () => {
        composing = true;
    });
    input.addEventListener("compositionend", (e) => {
        composing = false;
        onQueryChange(e.target.value);
    });
    input.addEventListener("input", (e) => {
        if (composing || e.isComposing) return;
        onQueryChange(e.target.value);
    });
    return input;
}

// --- 3. Settings Page Entrypoint ---
export const onSettingWindowCreated = async (view) => {
    if (!api) {
        view.innerHTML = `<div style="padding:16px;color:#e05252;">QQ 群发助手预加载脚本未就绪，请完全重启 QQ 后重试。</div>`;
        return;
    }

    const pluginPath = LiteLoader?.plugins?.qq_broadcast?.path?.plugin?.replaceAll("\\", "/");
    if (pluginPath && !document.head.querySelector(".qq-broadcast-css")) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.className = "qq-broadcast-css";
        link.href = `local:///${pluginPath}/src/renderer/style.css`;
        document.head.appendChild(link);
    }

    const ui = {
        tab: "compose", // compose | lists | tasks | history | settings
        state: null,
        notice: null,
        loadingContacts: false,
        // Compose tab state
        search: "",
        kindFilter: "all", // all | friend | group
        groupViewMode: "auto", // auto (custom if qq_group_categories available, else native) | custom | native
        expandedCats: new Set(["group_native:我创建的群聊", "group_native:我管理的群聊", "group_native:我加入的群聊", "group_custom:default"]),
        selectedKeys: new Set(),
        parts: [""],
        merge: false,
        selectedListId: "",
        // Lists tab state
        editingListId: null,
        editingListName: "",
        editingListMembers: [],
        editingListRemoveKeys: new Set(),
        editingListAddKeys: new Set(),
        editingListSearch: "",
        editingListKindFilter: "all",
        // Tasks tab state
        taskForm: null,
        // Modal state
        modal: null,
    };

    let greetings;
    const root = el("div", { class: "qqb-root" });
    view.innerHTML = "";
    view.appendChild(root);

    function setNotice(type, text) {
        ui.notice = text ? { type, text } : null;
        render();
    }

    async function reloadState() {
        try {
            ui.state = await api.getState();
            render();
        } catch (err) {
            setNotice("err", err?.message || String(err));
        }
    }

    const unsubState = api.onStateChanged(() => {
        if (!root.isConnected) {
            unsubState();
            return;
        }
        reloadState();
    });
    const unsubAuth = api.onAuthUpdated(() => {
        if (!root.isConnected) {
            unsubAuth();
            return;
        }
        reloadState();
    });

    async function handleRefreshContacts() {
        ui.loadingContacts = true;
        render();
        try {
            const res = await api.refreshContacts();
            await reloadState();
            setNotice("ok", `通讯录已同步：共 ${res.contacts.length} 个对象（好友 + 群聊）。`);
        } catch (err) {
            setNotice("err", `同步通讯录失败：${err?.message || err}`);
        } finally {
            ui.loadingContacts = false;
            render();
        }
    }

    async function handleImportLegacy() {
        try {
            const res = await api.importLegacy({});
            await reloadState();
            setNotice("ok", res.message);
        } catch (err) {
            setNotice("err", err?.message || String(err));
        }
    }

    function enrichContact(m) {
        const cached = (ui.state?.contacts || []).find((c) => contactKey(c) === contactKey(m));
        if (!cached) return m;
        return {
            ...cached,
            ...m,
            uid: m.uid || cached.uid || "",
            nickname: m.nickname || cached.nickname || "",
            remark: m.remark || cached.remark || "",
            category: m.category || cached.category || (m.kind === "group" ? "群聊" : "默认分组"),
        };
    }

    function getSelectedMembers(keysSet) {
        const byKey = new Map((ui.state?.contacts || []).map((c) => [contactKey(c), c]));
        // Also merge from any saved list in case user loaded a list with members not yet in cache
        for (const lst of ui.state?.lists || []) {
            for (const m of lst.members || []) {
                if (!byKey.has(contactKey(m))) byKey.set(contactKey(m), m);
            }
        }
        const out = [];
        for (const k of keysSet) {
            const c = byKey.get(k);
            if (c) {
                out.push({
                    kind: c.kind,
                    peer: c.peer,
                    uid: c.uid || "",
                    name: c.name,
                    nickname: c.nickname || "",
                    remark: c.remark || "",
                    category: c.category || (c.kind === "group" ? "群聊" : "默认分组"),
                });
            }
        }
        return out;
    }

    function renderGroupModeBar(kindFilter, onModeChange) {
        if (kindFilter === "friend") return null;
        const gc = ui.state?.groupCategories;
        if (!gc?.available) {
            return el(
                "div",
                { class: "qqb-group-mode-bar" },
                el("span", {}, "群聊分组：QQ 原生（我创建 / 我管理 / 我加入）")
            );
        }
        const activeCustom = ui.groupViewMode !== "native";
        return el(
            "div",
            { class: "qqb-group-mode-bar" },
            el("span", {}, "群聊分组方式："),
            el(
                "div",
                { class: "qqb-mode-switch" },
                el(
                    "button",
                    {
                        class: `qqb-mode-pill${activeCustom ? " active" : ""}`,
                        type: "button",
                        onClick: () => {
                            ui.groupViewMode = "custom";
                            onModeChange();
                        },
                    },
                    "自定义群分组"
                ),
                el(
                    "button",
                    {
                        class: `qqb-mode-pill${!activeCustom ? " active" : ""}`,
                        type: "button",
                        onClick: () => {
                            ui.groupViewMode = "native";
                            onModeChange();
                        },
                    },
                    "原生群分组"
                )
            )
        );
    }

    function renderContactTree(contacts, selectedSet, searchValue, kindFilter, expandedSet, onChange) {
        const gc = ui.state?.groupCategories || null;
        const grouped = groupContactsByCategory(contacts, searchValue, kindFilter, gc, ui.groupViewMode);
        if (!grouped.length) {
            return el(
                "div",
                { class: "qqb-tree" },
                el("div", { class: "qqb-empty" }, contacts.length ? "没有匹配的联系人或群聊" : "暂无通讯录缓存，请先点右上角「刷新通讯录」")
            );
        }
        const forceExpand = Boolean(searchValue && searchValue.trim());
        const showScopeTag = kindFilter === "all";
        const tree = el("div", { class: "qqb-tree" });

        for (const sec of grouped) {
            const rows = sec.rows;
            const selectedInCat = rows.filter((r) => selectedSet.has(contactKey(r))).length;
            const allChecked = selectedInCat === rows.length && rows.length > 0;
            const partial = selectedInCat > 0 && selectedInCat < rows.length;
            const isOpen = forceExpand || expandedSet.has(sec.key);

            const catCheckbox = el("input", {
                type: "checkbox",
                checked: allChecked,
                indeterminate: partial,
                onClick: (e) => {
                    e.stopPropagation();
                    if (allChecked) {
                        for (const r of rows) selectedSet.delete(contactKey(r));
                    } else {
                        for (const r of rows) selectedSet.add(contactKey(r));
                    }
                    onChange();
                },
            });

            const header = el(
                "div",
                {
                    class: "qqb-cat-header",
                    onClick: () => {
                        if (expandedSet.has(sec.key)) expandedSet.delete(sec.key);
                        else expandedSet.add(sec.key);
                        onChange();
                    },
                },
                el("span", { class: "qqb-cat-arrow" }, isOpen ? "▾" : "▸"),
                catCheckbox,
                showScopeTag ? el("span", { class: `qqb-cat-tag ${sec.scope}` }, sec.scope === "group" ? "群聊" : "好友") : null,
                el("span", {}, sec.label),
                el("span", { class: "qqb-cat-count" }, `${selectedInCat}/${rows.length}`)
            );
            tree.appendChild(header);

            if (isOpen) {
                for (const c of rows) {
                    const k = contactKey(c);
                    const checked = selectedSet.has(k);
                    const { primary, orig } = formatContactPrimaryAndOrig(c);
                    const roleBadge = c.kind === "group" ? createGroupRoleBadge(c._resolvedRole || resolveGroupRole(c, gc)) : null;
                    const row = el(
                        "label",
                        { class: `qqb-contact-row${checked ? " is-selected" : ""}` },
                        el("input", {
                            type: "checkbox",
                            checked,
                            onChange: () => {
                                if (selectedSet.has(k)) selectedSet.delete(k);
                                else selectedSet.add(k);
                                onChange();
                            },
                        }),
                        createAvatarNode(c, false),
                        el(
                            "div",
                            { class: "qqb-contact-meta" },
                            el(
                                "div",
                                { class: "qqb-contact-line1" },
                                el("span", { class: "qqb-contact-name", title: primary }, primary),
                                orig ? el("span", { class: "qqb-contact-orig", title: orig }, orig) : null,
                                roleBadge
                            ),
                            el(
                                "div",
                                { class: "qqb-contact-line2" },
                                el("span", {}, c.kind === "group" ? "群号" : "QQ"),
                                el("span", { class: "qqb-contact-peer" }, c.peer)
                            )
                        )
                    );
                    tree.appendChild(row);
                }
            }
        }
        return tree;
    }

    // --- Tab 1: Compose & Send (with IME-safe persistent search & live partial updates) ---
    function label(m) {
        if (typeof m === "string") return m;
        if (m.stickerName) return "[表情] " + m.stickerName;
        if (m.type === "forward") {
            return (m.msgInfos.length > 1 ? "[合并转发] " : "[转发] ") + m.title + " · " + m.msgInfos.length + " 条";
        }
        return (m.type === "voice" ? "[语音] " : m.type === "image" ? "[图片] " : "[文件] ") + m.path.split(/[\\/]/).pop();
    }

    async function importDraft() {
        try {
            const d = await api.importDraft();
            if (!d) return;
            const parts = d.order ? d.order.map(i => typeof i === "string" ? i : d.attachments[i])
                : [...splitMessagesClient(d.text), ...d.attachments];
            if (d.schedule) {
                ui.tab = "tasks";
                openTaskForm({
                    ...d.schedule, id: null, listId: d.listId, enabled: false,
                    messages: parts, merge: Boolean(d.merge),
                });
                setNotice("ok", "已载入定时草稿。核对名单、附件和时间后保存，随后在任务列表启用。");
            } else {
                ui.selectedKeys = new Set(d.keys);
                ui.selectedListId = String(d.listId || "");
                ui.parts = parts;
                ui.merge = Boolean(d.merge);
                setNotice("ok", "已载入草稿，请核对收件人和内容后再发送。");
            }
        } catch (err) { setNotice("err", err.message); }
    }

    function picker(title) {
        const panel = el("div", { class: "qqb-picker" });
        const box = el("dialog", { class: "qqb-picker-dialog", "aria-label": title },
            el("div", { class: "qqb-row" }, el("strong", { style: "flex:1" }, title),
                el("button", { class: "qqb-btn sm", onClick: () => box.close() }, "关闭")), panel);
        box.addEventListener("close", () => box.remove(), { once: true });
        root.append(box);
        box.showModal();
        return { panel, close: () => box.close(), open: () => box.open && box.isConnected };
    }

    function appendParts(form, parts) {
        if (form.parts.length === 1 && form.parts[0] === "") form.parts.pop();
        form.parts.push(...parts);
        render();
    }

    async function chooseStickers(form) {
        const { panel, close, open } = picker("我的 QQ 收藏表情");
        panel.textContent = "正在读取本机收藏表情…";
        let items;
        try { items = await api.listStickers(); }
        catch (err) { panel.textContent = err.message; return; }
        if (!open()) return;
        if (!items.length) {
            panel.textContent = "本机还没有可用的收藏表情原图。请在 QQ 聊天里打开收藏表情后重试。";
            return;
        }
        const selected = new Set();
        const grid = el("div", { class: "qqb-sticker-grid" });
        const count = el("span", { class: "qqb-muted" });
        const pageSize = 30;
        let page = 0;
        const prev = el("button", { class: "qqb-btn sm", onClick: () => { page--; show(); } }, "上一页");
        const next = el("button", { class: "qqb-btn sm", onClick: () => { page++; show(); } }, "下一页");
        const submit = el("button", { class: "qqb-btn primary", disabled: true, onClick: async () => {
            submit.disabled = true;
            try {
                const chosen = items.filter(i => selected.has(i.token));
                const parts = await api.pickStickers(chosen.map(i => i.token));
                if (!open()) return;
                close();
                appendParts(form, parts.map((part, i) => ({ ...part, stickerName: chosen[i].name })));
            } catch (err) { panel.textContent = err.message; }
        } }, "添加到消息");
        function show() {
            const total = Math.ceil(items.length / pageSize);
            prev.disabled = page === 0;
            next.disabled = page + 1 === total;
            count.textContent = (page + 1) + " / " + total + " 页";
            grid.replaceChildren(...items.slice(page * pageSize, (page + 1) * pageSize).map(item => {
                const image = el("img", { alt: item.name });
                const tile = el("button", { class: "qqb-sticker", title: item.name,
                    "aria-pressed": selected.has(item.token), onClick: () => {
                        if (selected.has(item.token)) selected.delete(item.token); else selected.add(item.token);
                        tile.setAttribute("aria-pressed", selected.has(item.token));
                        submit.disabled = !selected.size;
                        submit.textContent = "添加到消息（" + selected.size + "）";
                    } }, image, item.name.includes("GIF") && el("small", {}, "GIF"));
                api.previewSticker(item.token).then(url => { image.src = url; })
                    .catch(() => { tile.disabled = true; tile.title = "预览失败，请重新打开"; });
                return tile;
            }));
            grid.scrollTop = 0;
        }
        panel.replaceChildren(el("div", { class: "qqb-muted" },
            "本机 " + items.length + " 个收藏表情 · 可跨页多选，按图片发送。GIF 使用静态预览。"),
            grid, el("div", { class: "qqb-row" }, prev, count, next, submit));
        show();
    }

    async function chooseRecords(form) {
        const { panel, close, open } = picker("选取已打开会话的聊天记录");
        const refresh = el("button", { class: "qqb-btn sm", onClick: () => { close(); chooseRecords(form); } }, "刷新会话");
        panel.textContent = "正在读取已打开的会话…";
        let chats;
        try { chats = await api.loadChats(); }
        catch (err) { panel.replaceChildren(err.message, refresh); return; }
        if (!open()) return;
        if (!chats.length) {
            panel.replaceChildren("请在 QQ 主窗口或独立窗口打开目标会话，滚动到需要的记录，再点刷新会话。", refresh);
            return;
        }
        const selected = new Set();
        const rows = el("div", { style: "max-height:42vh;overflow:auto;display:grid;gap:6px" });
        const submit = el("button", { class: "qqb-btn primary", disabled: true, onClick: async () => {
            submit.disabled = true;
            try {
                const token = chats[Number(source.value)].token;
                const chosen = await api.selectRecords({ token, indices: [...selected] });
                if (!open()) return;
                close();
                appendParts(form, [chosen]);
            } catch (err) {
                panel.replaceChildren(err.message, refresh);
            }
        } }, "请选择消息");
        const update = () => {
            submit.disabled = selected.size === 0;
            submit.textContent = selected.size > 1 ? "合并为一张卡片（" + selected.size + " 条）" : selected.size ? "转发这一条" : "请选择消息";
        };
        function showRows() {
            selected.clear();
            update();
            rows.replaceChildren(...chats[Number(source.value)].rows.map((row, i) => el("label",
                { class: "qqb-row", style: "cursor:pointer;flex-wrap:nowrap;padding:6px;border-bottom:1px solid var(--qqb-border)" },
                el("input", { type: "checkbox", onChange: e => {
                    if (e.target.checked) selected.add(i); else selected.delete(i);
                    update();
                } }),
                el("div", { style: "min-width:0;overflow-wrap:anywhere" },
                    el("div", { class: "qqb-muted" }, row.senderShowName + (row.time ? " · " + new Date(row.time * 1000).toLocaleString() : "")),
                    el("div", {}, row.summary)
                )
            )));
        }
        const source = el("select", { class: "qqb-select", onChange: showRows },
            ...chats.map((c, i) => el("option", { value: String(i) }, c.title + "（" + c.rows.length + " 条）")));
        panel.replaceChildren(source, el("div", { class: "qqb-muted" },
            "只列出会话已加载的消息。单选直接转发，多选按时间合并。"), rows,
            el("div", { class: "qqb-row" }, refresh, submit));
        showRows();
        rows.scrollTop = rows.scrollHeight;
    }

    function deliveryMode(f) {
        if (f.type === "forward") return null;
        if (f.type === "image" || /\.(png|jpe?g|gif|webp|bmp)$/i.test(f.path)) {
            return el("select", { class: "qqb-select", "aria-label": "图片发送方式", style: "width:auto",
                onChange: e => { f.type = e.target.value; render(); } },
                el("option", { value: "image", selected: f.type === "image" }, "直接发图片"),
                el("option", { value: "file", selected: f.type === "file" }, "作为文件"));
        }
        return el("label", { class: "qqb-row" },
            el("input", { type: "checkbox", checked: f.type === "voice", disabled: !ui.state?.voiceReady && f.type !== "voice",
                onChange: e => { f.type = e.target.checked ? "voice" : "file"; render(); } }),
            "作为语音");
    }


    function orderedParts(form) {
        return form.parts.flatMap(m => typeof m === "string" ? splitMessagesClient(m) : [{ ...m }]);
    }

    function messageEditor(form, onInput = () => {}) {
        const parts = form.parts;
        function move(from, to) {
            if (from === to || !Number.isInteger(from) || from < 0 || from >= parts.length || to < 0 || to >= parts.length) return;
            parts.splice(to, 0, parts.splice(from, 1)[0]);
            render();
        }
        let dragging;
        const rows = parts.map((part, i) => {
            const isText = typeof part === "string";
            const row = el("div", {
                style: "display:grid;gap:6px;padding:9px;border:1px solid var(--qqb-border);border-radius:9px;min-width:0",
                onDragover: e => { if (dragging !== undefined) e.preventDefault(); },
                onDrop: e => {
                    if (dragging === undefined) return;
                    e.preventDefault();
                    move(dragging, i);
                },
            });
            const handle = el("span", {
                draggable: "true", title: "拖动排序", style: "cursor:grab;user-select:none;font-weight:600",
                onDragstart: e => { dragging = i; e.dataTransfer.setData("application/x-qqb-order", String(i + 1)); },
                onDragend: () => { dragging = undefined; },
            }, "⠿ " + (i + 1));
            const controls = el("div", { class: "qqb-row" },
                handle,
                el("span", { title: part.path, style: "flex:1;min-width:64px;overflow-wrap:anywhere" }, isText ? "文字" : label(part)),
                isText ? null : deliveryMode(part),
                el("button", { class: "qqb-btn sm", disabled: i === 0, onClick: () => move(i, i - 1) }, "上移"),
                el("button", { class: "qqb-btn sm", disabled: i === parts.length - 1, onClick: () => move(i, i + 1) }, "下移"),
                el("button", { class: "qqb-btn sm", onClick: () => { parts.splice(i, 1); render(); } }, "移除")
            );
            row.append(controls);
            if (isText) {
                const split = el("button", { class: "qqb-btn sm", onClick: () => {
                    parts.splice(i, 1, ...splitMessagesClient(parts[i]));
                    render();
                } }, "拆成多条");
                split.hidden = splitMessagesClient(part).length < 2;
                controls.append(split);
                row.append(el("textarea", {
                    class: "qqb-textarea", style: "min-height:65px;height:76px",
                    placeholder: "输入一条消息，也可用单独一行 --- 分段",
                    value: part,
                    onInput: e => {
                        parts[i] = e.target.value;
                        split.hidden = splitMessagesClient(parts[i]).length < 2;
                        onInput();
                    },
                }));
            }
            return row;
        });
        return el("div", { style: "display:grid;gap:8px;min-width:0" },
            el("div", { class: "qqb-row" },
                el("button", { class: "qqb-btn sm", onClick: () => { parts.push(""); render(); } }, "＋ 文字"),
                el("button", { class: "qqb-btn sm", onClick: async () => {
                    try {
                        const files = await api.pickAttachments();
                        if (files.length) {
                            if (parts.length === 1 && parts[0] === "") parts.pop();
                            parts.push(...files);
                            render();
                        }
                    } catch (err) { setNotice("err", err.message); }
                } }, "＋ 添加文件"),
                el("button", { class: "qqb-btn sm", onClick: () => chooseStickers(form) }, "＋ 收藏表情"),
                el("button", { class: "qqb-btn sm", onClick: () => chooseRecords(form) }, "选聊天记录"),
                form === ui && el("button", { class: "qqb-btn sm", onClick: importDraft }, "导入 JSON 草稿")
            ),
            el("label", { class: "qqb-row", style: "cursor:pointer;font-weight:600" },
                el("input", { type: "checkbox", checked: form.merge,
                    onChange: e => { form.merge = e.target.checked; render(); } }),
                "合并成一条聊天记录"
            ),
            el("div", { class: "qqb-muted" }, form.merge
                ? "至少两条新内容。将先依次发给自己并保留记录，再给每位收件人发一张卡片。已有聊天记录请单独转发。"
                : "按下方顺序逐条发送。拖动序号或使用上下移调整顺序。" + (ui.state?.voiceReady ? "语音最长 60 秒。" : "启用 QQ 语音助手可发语音。")),
            ...rows,
            parts.some(f => f.path) && form !== ui && el("div", { class: "qqb-muted" }, "定时任务会读取原路径。移动或修改文件后，请重新选择并保存。")
        );
    }
    function renderComposeTab() {
        const s = ui.state;
        const contacts = s?.contacts || [];
        const lists = s?.lists || [];
        const settings = s?.settings || { minDelaySec: 3, maxDelaySec: 7 };
        const friendCnt = contacts.filter((c) => c.kind === "friend").length;
        const groupCnt = contacts.filter((c) => c.kind === "group").length;

        const leftTitleEl = el("span", {}, `选择接收对象（已选 ${ui.selectedKeys.size}）`);
        const groupModeHost = el("div", {});
        const treeHost = el("div", {});
        const selectedChipsHost = el("div", {});
        const composeStatsEl = el("div", { class: "qqb-muted" });

        function updateComposeStats() {
            const count = orderedParts(ui).length;
            const total = ui.selectedKeys.size * (ui.merge && count ? 1 : count);
            composeStatsEl.textContent = "共 " + count + " 条内容 · 向收件人发送 " + total + (ui.merge ? " 张卡片" : " 条消息")
                + " · 间隔 " + settings.minDelaySec + " ~ " + settings.maxDelaySec + " 秒";
        }

        function refreshComposeSelectionUI() {
            const restore = rememberScroll(root);
            leftTitleEl.textContent = `选择接收对象（已选 ${ui.selectedKeys.size}）`;
            groupModeHost.innerHTML = "";
            const modeBar = renderGroupModeBar(ui.kindFilter, refreshComposeSelectionUI);
            if (modeBar) groupModeHost.appendChild(modeBar);
            treeHost.innerHTML = "";
            treeHost.appendChild(
                renderContactTree(contacts, ui.selectedKeys, ui.search, ui.kindFilter, ui.expandedCats, refreshComposeSelectionUI)
            );
            selectedChipsHost.innerHTML = "";
            const chosen = getSelectedMembers(ui.selectedKeys);
            if (chosen.length) {
                selectedChipsHost.appendChild(
                    el(
                        "div",
                        { class: "qqb-selected-chips" },
                        ...chosen.map((c) => {
                            const { primary } = formatContactPrimaryAndOrig(c);
                            return el(
                                "span",
                                { class: "qqb-chip", title: `${primary} (${c.peer})` },
                                createAvatarNode(c, true),
                                el("span", { class: "qqb-chip-name" }, primary),
                                el(
                                    "button",
                                    {
                                        class: "qqb-chip-x",
                                        type: "button",
                                        onClick: () => {
                                            ui.selectedKeys.delete(contactKey(c));
                                            refreshComposeSelectionUI();
                                        },
                                    },
                                    "×"
                                )
                            );
                        })
                    )
                );
            }
            updateComposeStats();
            restore();
        }

        const filterBar = el(
            "div",
            { class: "qqb-filter-bar" },
            ...[
                ["all", `全部 (${contacts.length})`],
                ["friend", `好友 (${friendCnt})`],
                ["group", `群聊 (${groupCnt})`],
            ].map(([val, label]) =>
                el(
                    "button",
                    {
                        class: `qqb-filter-btn${ui.kindFilter === val ? " active" : ""}`,
                        type: "button",
                        onClick: (e) => {
                            ui.kindFilter = val;
                            for (const btn of filterBar.children) btn.classList.remove("active");
                            e.currentTarget.classList.add("active");
                            refreshComposeSelectionUI();
                        },
                    },
                    label
                )
            )
        );

        const searchInput = createImeSearchInput({
            placeholder: "搜索备注、原QQ昵称、群名或号码（支持中文输入法）...",
            value: ui.search,
            onQueryChange: (val) => {
                ui.search = val;
                refreshComposeSelectionUI();
            },
        });

        const leftCard = el(
            "div",
            { class: "qqb-card" },
            el(
                "div",
                { class: "qqb-card-header" },
                leftTitleEl,
                el(
                    "div",
                    { class: "qqb-row" },
                    el(
                        "button",
                        {
                            class: "qqb-btn sm",
                            onClick: () => {
                                ui.selectedKeys.clear();
                                ui.selectedListId = "";
                                render();
                            },
                        },
                        "清空勾选"
                    )
                )
            ),
            el(
                "div",
                { class: "qqb-row" },
                el(
                    "select",
                    {
                        class: "qqb-select",
                        style: "flex:1",
                        value: ui.selectedListId,
                        onChange: (e) => {
                            ui.selectedListId = e.target.value;
                            const found = lists.find((l) => String(l.id) === ui.selectedListId);
                            if (found) {
                                ui.selectedKeys.clear();
                                for (const m of found.members || []) {
                                    ui.selectedKeys.add(contactKey(m));
                                }
                            }
                            refreshComposeSelectionUI();
                        },
                    },
                    el("option", { value: "" }, "-- 从已保存的收件名单加载 --"),
                    ...lists.map((l) =>
                        el(
                            "option",
                            { value: String(l.id), selected: String(l.id) === ui.selectedListId },
                            `${l.name}（${(l.members || []).length} 个对象）`
                        )
                    )
                ),
                el(
                    "button",
                    {
                        class: "qqb-btn sm",
                        onClick: () => openSaveNewListModal(),
                    },
                    "保存为新名单"
                )
            ),
            filterBar,
            groupModeHost,
            searchInput,
            treeHost
        );

        const activeRun = s?.scheduler?.activeRun;
        const rightCard = el(
            "div",
            { class: "qqb-card" },
            el("div", { class: "qqb-card-header" }, "消息与附件"),
            selectedChipsHost,
            messageEditor(ui, updateComposeStats),
            composeStatsEl,
            el(
                "div",
                { class: "qqb-row", style: "justify-content:flex-end;margin-top:auto" },
                activeRun
                    ? el(
                          "button",
                          {
                              class: "qqb-btn danger",
                              onClick: async () => {
                                  await api.stopRun({ runId: activeRun.runId });
                                  setNotice("ok", `已停止批次 #${activeRun.runId}。`);
                              },
                          },
                          `停止当前发送（批次 #${activeRun.runId}）`
                      )
                    : null,
                el(
                    "button",
                    {
                        class: "qqb-btn primary",
                        disabled: !s?.auth?.uin,
                        onClick: () => openConfirmSendModal(),
                    },
                    "立即群发"
                )
            )
        );

        refreshComposeSelectionUI();
        return el("div", { class: "qqb-grid-2" }, leftCard, rightCard);
    }

    function openSaveNewListModal() {
        const members = getSelectedMembers(ui.selectedKeys);
        if (!members.length) {
            setNotice("err", "请先在左侧勾选至少一个好友或群。");
            return;
        }
        let nameVal = "";
        const input = el("input", {
            class: "qqb-input",
            placeholder: "输入名单名称，例如：工作群、重要通知",
            onInput: (e) => {
                nameVal = e.target.value;
            },
        });
        ui.modal = {
            title: `保存新名单（共 ${members.length} 个对象）`,
            bodyEl: el("div", {}, input),
            actions: [
                el("button", { class: "qqb-btn", onClick: () => { ui.modal = null; render(); } }, "取消"),
                el(
                    "button",
                    {
                        class: "qqb-btn primary",
                        onClick: async () => {
                            try {
                                const saved = await api.saveList({ name: nameVal, members });
                                ui.modal = null;
                                ui.selectedListId = String(saved.id);
                                await reloadState();
                                setNotice("ok", `已保存名单「${saved.name}」（${saved.members.length} 个对象）。`);
                            } catch (err) {
                                setNotice("err", err?.message || String(err));
                            }
                        },
                    },
                    "保存"
                ),
            ],
        };
        render();
        setTimeout(() => input.focus(), 20);
    }

    function openConfirmSendModal() {
        const s = ui.state;
        const lists = s?.lists || [];
        const selectedList = lists.find((l) => String(l.id) === ui.selectedListId);
        const members = getSelectedMembers(ui.selectedKeys);
        const messages = orderedParts(ui);
        const merge = ui.merge;
        if (merge && (messages.length < 2 || messages.some(m => m.type === "forward"))) {
            return setNotice("err", "请选择至少两条新内容，已有聊天记录请单独转发。");
        }
        if (!members.length) return setNotice("err", "请先勾选至少一个接收对象。");
        if (!messages.length) return setNotice("err", "请填写文字或选择文件。");

        const total = members.length * (merge ? 1 : messages.length);
        const minSec = Number(s.settings.minDelaySec) || 0;
        const maxSec = Number(s.settings.maxDelaySec) || minSec;
        const avgSec = ((minSec + maxSec) / 2) * Math.max(0, total - 1);
        const avgDisplay = avgSec < 10 ? avgSec.toFixed(1) : String(Math.ceil(avgSec));

        ui.modal = {
            title: "确认立即群发",
            bodyEl: el(
                "div",
                { class: "qqb-card", style: "gap:6px" },
                el("div", {}, `发送账号：${s.auth.uin}${s.auth.nickName ? `（${s.auth.nickName}）` : ""}`),
                el("div", {}, `接收对象：${members.length} 个（${selectedList ? `基于名单「${selectedList.name}」` : "自定义勾选"}）`),
                el("div", {}, merge ? "先发给本人 " + messages.length + " 条，再向每人发送一张卡片，共 " + total + " 张"
                    : "每人 " + messages.length + " 条，共 " + total + " 条"),
                el("div", { class: "qqb-muted" }, "仅收件人间隔约 " + avgDisplay + " 秒，另需上传和处理时间。"),
                el("div", { style: "max-height:240px;overflow:auto;overflow-wrap:anywhere" },
                    members.map(m => (m.kind === "group" ? "群 " : "好友 ") + m.name + " (" + m.peer + ")").join("、"),
                    ...messages.map((m, i) => el("div", { style: "white-space:pre-wrap;margin-top:6px" },
                        (i + 1) + ". " + label(m) + (m.path ? " · " + m.path : m.msgInfos ? " · " + [...new Set(m.msgInfos.map(v => v.senderShowName))].join("、") : ""))))
            ),
            actions: [
                el("button", { class: "qqb-btn", onClick: () => { ui.modal = null; render(); } }, "取消"),
                el(
                    "button",
                    {
                        class: "qqb-btn primary",
                        onClick: async event => {
                            const button = event.currentTarget;
                            button.disabled = true;
                            try {
                                const title = selectedList ? `群发 · ${selectedList.name}` : "手动群发";
                                const run = await api.startBroadcast({ title, members, parts: messages, merge, expectedAccount: s.auth.uin });
                                ui.parts = [""];
                                ui.merge = false;
                                ui.modal = null;
                                ui.tab = "history";
                                await reloadState();
                                setNotice("ok", `已启动群发批次 #${run.id}（共 ${run.items.length} 条），正在后台按安全间隔发送。`);
                            } catch (err) {
                                setNotice("err", err?.message || String(err));
                            } finally { button.disabled = false; }
                        },
                    },
                    "确认发送"
                ),
            ],
        };
        render();
    }

    // --- Tab 2: Recipient Lists (with QQ avatars, remarks/nicks & IME-safe search) ---
    function renderListsTab() {
        const lists = ui.state?.lists || [];
        const contacts = ui.state?.contacts || [];

        if (ui.editingListId !== null) {
            const editGroupModeHost = el("div", {});
            const addTreeHost = el("div", {});
            const addBtn = el(
                "button",
                {
                    class: "qqb-btn sm primary",
                    disabled: ui.editingListAddKeys.size === 0,
                    onClick: () => {
                        const existed = new Set(ui.editingListMembers.map(contactKey));
                        for (const m of getSelectedMembers(ui.editingListAddKeys)) {
                            if (!existed.has(contactKey(m))) {
                                ui.editingListMembers.push(m);
                                existed.add(contactKey(m));
                            }
                        }
                        ui.editingListAddKeys.clear();
                        render();
                    },
                },
                `加入勾选（${ui.editingListAddKeys.size}）`
            );

            function refreshEditAddTree() {
                const restore = rememberScroll(root);
                addBtn.textContent = `加入勾选（${ui.editingListAddKeys.size}）`;
                addBtn.disabled = ui.editingListAddKeys.size === 0;
                editGroupModeHost.innerHTML = "";
                const modeBar = renderGroupModeBar(ui.editingListKindFilter, refreshEditAddTree);
                if (modeBar) editGroupModeHost.appendChild(modeBar);
                addTreeHost.innerHTML = "";
                addTreeHost.appendChild(
                    renderContactTree(
                        contacts,
                        ui.editingListAddKeys,
                        ui.editingListSearch,
                        ui.editingListKindFilter,
                        ui.expandedCats,
                        refreshEditAddTree
                    )
                );
                restore();
            }

            const editSearchInput = createImeSearchInput({
                placeholder: "搜索要添加的好友或群（支持中文输入法）...",
                value: ui.editingListSearch,
                onQueryChange: (val) => {
                    ui.editingListSearch = val;
                    refreshEditAddTree();
                },
            });

            const editFilterBar = el(
                "div",
                { class: "qqb-filter-bar" },
                ...[
                    ["all", "全部"],
                    ["friend", "好友"],
                    ["group", "群聊"],
                ].map(([val, label]) =>
                    el(
                        "button",
                        {
                            class: `qqb-filter-btn${ui.editingListKindFilter === val ? " active" : ""}`,
                            type: "button",
                            onClick: (e) => {
                                ui.editingListKindFilter = val;
                                for (const btn of editFilterBar.children) btn.classList.remove("active");
                                e.currentTarget.classList.add("active");
                                refreshEditAddTree();
                            },
                        },
                        label
                    )
                )
            );

            const memberListEl = el(
                "div",
                { class: "qqb-tree" },
                ui.editingListMembers.length
                    ? ui.editingListMembers.map((rawM) => {
                          const m = enrichContact(rawM);
                          const k = contactKey(m);
                          const { primary, orig } = formatContactPrimaryAndOrig(m);
                          const checked = ui.editingListRemoveKeys.has(k);
                          return el(
                              "label",
                              { class: `qqb-contact-row${checked ? " is-selected" : ""}`, style: "padding-left:10px" },
                              el("input", {
                                  type: "checkbox",
                                  checked,
                                  onChange: () => {
                                      if (ui.editingListRemoveKeys.has(k)) ui.editingListRemoveKeys.delete(k);
                                      else ui.editingListRemoveKeys.add(k);
                                      render();
                                  },
                              }),
                              createAvatarNode(m, false),
                              el(
                                  "div",
                                  { class: "qqb-contact-meta" },
                                  el(
                                      "div",
                                      { class: "qqb-contact-line1" },
                                      el("span", { class: "qqb-contact-name" }, primary),
                                      orig ? el("span", { class: "qqb-contact-orig" }, orig) : null
                                  ),
                                  el(
                                      "div",
                                      { class: "qqb-contact-line2" },
                                      el("span", { class: "qqb-pill" }, m.kind === "group" ? "群聊" : m.category || "好友"),
                                      el("span", { class: "qqb-contact-peer" }, m.peer)
                                  )
                              )
                          );
                      })
                    : el("div", { class: "qqb-empty" }, "该名单当前为空")
            );

            refreshEditAddTree();
            return el(
                "div",
                { class: "qqb-card" },
                el(
                    "div",
                    { class: "qqb-row", style: "justify-content:space-between" },
                    el("input", {
                        class: "qqb-input",
                        style: "max-width:300px",
                        value: ui.editingListName,
                        onInput: (e) => {
                            ui.editingListName = e.target.value;
                        },
                    }),
                    el(
                        "div",
                        { class: "qqb-row" },
                        el("button", { class: "qqb-btn", onClick: () => { ui.editingListId = null; render(); } }, "取消"),
                        el(
                            "button",
                            {
                                class: "qqb-btn primary",
                                onClick: async () => {
                                    try {
                                        await api.saveList({
                                            listId: ui.editingListId,
                                            name: ui.editingListName,
                                            members: ui.editingListMembers,
                                        });
                                        ui.editingListId = null;
                                        await reloadState();
                                        setNotice("ok", "名单修改已保存。");
                                    } catch (err) {
                                        setNotice("err", err?.message || String(err));
                                    }
                                },
                            },
                            "保存修改"
                        )
                    )
                ),
                el(
                    "div",
                    { class: "qqb-grid-2" },
                    el(
                        "div",
                        { class: "qqb-card" },
                        el(
                            "div",
                            { class: "qqb-card-header" },
                            el("span", {}, `当前成员（${ui.editingListMembers.length}）`),
                            el(
                                "button",
                                {
                                    class: "qqb-btn sm danger",
                                    disabled: ui.editingListRemoveKeys.size === 0,
                                    onClick: () => {
                                        ui.editingListMembers = ui.editingListMembers.filter(
                                            (m) => !ui.editingListRemoveKeys.has(contactKey(m))
                                        );
                                        ui.editingListRemoveKeys.clear();
                                        render();
                                    },
                                },
                                `移出勾选（${ui.editingListRemoveKeys.size}）`
                            )
                        ),
                        memberListEl
                    ),
                    el(
                        "div",
                        { class: "qqb-card" },
                        el("div", { class: "qqb-card-header" }, el("span", {}, "从通讯录添加"), addBtn),
                        editFilterBar,
                        editGroupModeHost,
                        editSearchInput,
                        addTreeHost
                    )
                )
            );
        }

        if (!lists.length) {
            return el(
                "div",
                { class: "qqb-card" },
                el("div", { class: "qqb-empty" }, "暂无已保存名单。你可以在「群发消息」中勾选后点「保存为新名单」，或在「防风控与导入」从原软件一键导入。")
            );
        }

        const tasks = ui.state?.tasks || [];
        return el(
            "div",
            { class: "qqb-card" },
            ...lists.map((lst) => {
                const linkedCount = tasks.filter((t) => t.listId === lst.id).length;
                return el(
                    "div",
                    { class: "qqb-list-item" },
                    el(
                        "div",
                        {},
                        el("div", { style: "font-weight:600" }, lst.name + " · ID " + lst.id),
                        el("div", { class: "qqb-muted" }, `共 ${(lst.members || []).length} 个对象${linkedCount ? ` · 关联 ${linkedCount} 个定时任务` : ""}`)
                    ),
                    el(
                        "div",
                        { class: "qqb-row" },
                        el(
                            "button",
                            {
                                class: "qqb-btn sm",
                                onClick: () => {
                                    ui.editingListId = lst.id;
                                    ui.editingListName = lst.name;
                                    ui.editingListMembers = (lst.members || []).map((m) => ({ ...m }));
                                    ui.editingListRemoveKeys = new Set();
                                    ui.editingListAddKeys = new Set();
                                    ui.editingListSearch = "";
                                    ui.editingListKindFilter = "all";
                                    render();
                                },
                            },
                            "查看 / 编辑"
                        ),
                        el(
                            "button",
                            {
                                class: "qqb-btn sm danger",
                                onClick: () => {
                                    ui.modal = {
                                        title: `删除名单「${lst.name}」`,
                                        bodyEl: el(
                                            "div",
                                            {},
                                            linkedCount
                                                ? `确定删除整份名单吗？将一并删除关联的 ${linkedCount} 个定时任务（不影响 QQ 实际好友/群）。`
                                                : "确定删除整份名单吗？（仅删除插件本地记录，不影响 QQ 实际好友/群）"
                                        ),
                                        actions: [
                                            el("button", { class: "qqb-btn", onClick: () => { ui.modal = null; render(); } }, "取消"),
                                            el(
                                                "button",
                                                {
                                                    class: "qqb-btn danger",
                                                    onClick: async () => {
                                                        await api.removeList({ listId: lst.id, deleteTasks: true });
                                                        ui.modal = null;
                                                        await reloadState();
                                                        setNotice("ok", `已删除名单「${lst.name}」。`);
                                                    },
                                                },
                                                "确认删除"
                                            ),
                                        ],
                                    };
                                    render();
                                },
                            },
                            "删除"
                        )
                    )
                );
            })
        );
    }

    // --- Tab 3: Scheduled Tasks ---
    function openTaskForm(existing = null) {
        const lists = ui.state?.lists || [];
        if (!lists.length) {
            setNotice("err", "请先保存至少一份收件名单，再创建定时任务。");
            return;
        }
        ui.taskForm = existing
            ? {
                  taskId: existing.id,
                  listId: String(existing.listId),
                  mode: existing.endClock ? "window" : "fixed",
                  clock: existing.clock,
                  endClock: existing.endClock || "10:00",
                  days: new Set(existing.days || []),
                  parts: existing.messages.map(m => typeof m === "string" ? m : { ...m }),
                  merge: Boolean(existing.merge),
                  enabled: existing.enabled,
              }
            : {
                  taskId: null,
                  listId: String(lists[0].id),
                  mode: "window",
                  clock: "09:00",
                  endClock: "10:00",
                  days: new Set([0, 1, 2, 3, 4]),
                  parts: [""],
                  merge: false,
                  enabled: true,
              };
        render();
    }

    function renderTasksTab() {
        const tasks = ui.state?.tasks || [];
        const lists = ui.state?.lists || [];

        if (ui.taskForm) {
            const f = ui.taskForm;
            return el(
                "div",
                { class: "qqb-card" },
                el("div", { class: "qqb-card-header" }, el("span", {}, f.taskId ? "编辑定时任务" : "新增定时任务")),
                el(
                    "div",
                    { class: "qqb-row" },
                    el("span", { style: "min-width:72px" }, "收件名单："),
                    el(
                        "select",
                        {
                            class: "qqb-select",
                            style: "max-width:300px",
                            value: f.listId,
                            onChange: (e) => {
                                f.listId = e.target.value;
                            },
                        },
                        ...lists.map((l) =>
                            el("option", { value: String(l.id), selected: String(l.id) === f.listId }, `${l.name}（${(l.members || []).length}）`)
                        )
                    )
                ),
                el(
                    "div",
                    { class: "qqb-row" },
                    el("span", { style: "min-width:72px" }, "触发方式："),
                    el(
                        "label",
                        { class: "qqb-row", style: "cursor:pointer" },
                        el("input", {
                            type: "radio",
                            name: "qqb-tmode",
                            checked: f.mode === "fixed",
                            onChange: () => {
                                f.mode = "fixed";
                                render();
                            },
                        }),
                        "固定时间"
                    ),
                    el(
                        "label",
                        { class: "qqb-row", style: "cursor:pointer;margin-left:10px" },
                        el("input", {
                            type: "radio",
                            name: "qqb-tmode",
                            checked: f.mode === "window",
                            onChange: () => {
                                f.mode = "window";
                                render();
                            },
                        }),
                        "时间段内随机一次（推荐，避免每天卡整点）"
                    )
                ),
                el(
                    "div",
                    { class: "qqb-row" },
                    el("span", { style: "min-width:72px" }, f.mode === "window" ? "时间区间：" : "发送时间："),
                    el("input", {
                        class: "qqb-input",
                        style: "width:105px",
                        placeholder: "09:00",
                        value: f.clock,
                        onInput: (e) => {
                            f.clock = e.target.value;
                        },
                    }),
                    f.mode === "window" ? el("span", {}, "至") : null,
                    f.mode === "window"
                        ? el("input", {
                              class: "qqb-input",
                              style: "width:105px",
                              placeholder: "10:00",
                              value: f.endClock,
                              onInput: (e) => {
                                  f.endClock = e.target.value;
                              },
                          })
                        : null,
                    el("span", { class: "qqb-muted" }, "24小时制 HH:MM（结束早于开始表示跨午夜）")
                ),
                el(
                    "div",
                    { class: "qqb-row" },
                    el("span", { style: "min-width:72px" }, "重复星期："),
                    el(
                        "div",
                        { class: "qqb-days" },
                        ...DAY_LABELS.map((label, idx) =>
                            el(
                                "span",
                                {
                                    class: `qqb-day-chip${f.days.has(idx) ? " selected" : ""}`,
                                    onClick: () => {
                                        if (f.days.has(idx)) f.days.delete(idx);
                                        else f.days.add(idx);
                                        render();
                                    },
                                },
                                label
                            )
                        )
                    )
                ),
                messageEditor(f),
                el(
                    "div",
                    { class: "qqb-row", style: "justify-content:flex-end" },
                    el("button", { class: "qqb-btn", onClick: () => { ui.taskForm = null; render(); } }, "取消"),
                    el(
                        "button",
                        {
                            class: "qqb-btn primary",
                            onClick: async () => {
                                try {
                                    await api.saveTask({
                                        taskId: f.taskId,
                                        listId: Number(f.listId),
                                        clock: f.clock.trim(),
                                        endClock: f.mode === "window" ? f.endClock.trim() : null,
                                        days: Array.from(f.days),
                                        parts: orderedParts(f),
                                        merge: f.merge,
                                        expectedAccount: ui.state.auth.uin,
                                        enabled: f.enabled,
                                    });
                                    ui.taskForm = null;
                                    await reloadState();
                                    setNotice("ok", f.enabled ? "定时任务已保存，QQ 开启时会自动执行。" : "定时任务已保存，启用后才会执行。");
                                } catch (err) {
                                    setNotice("err", err?.message || String(err));
                                }
                            },
                        },
                        "保存任务"
                    )
                )
            );
        }

        return el(
            "div",
            { class: "qqb-card" },
            el(
                "div",
                { class: "qqb-card-header" },
                el("span", {}, `定时任务（共 ${tasks.length} 个，关闭本设置页仍会在 QQ 主进程后台持续运行）`),
                el("button", { class: "qqb-btn primary sm", onClick: () => openTaskForm(null) }, "+ 新增定时任务")
            ),
            tasks.length
                ? tasks.map((t) =>
                      el(
                          "div",
                          { class: "qqb-list-item" },
                          el(
                              "div",
                              { style: "flex:1;min-width:0" },
                              el(
                                  "div",
                                  { class: "qqb-row" },
                                  el("span", { class: `qqb-pill ${t.enabled ? "ok" : ""}` }, t.enabled ? "已启用" : "已暂停"),
                                  el("strong", {}, t.endClock ? `${t.clock} ~ ${t.endClock} 随机一次` : `固定 ${t.clock}`),
                                  el("span", {}, `→ ${t.listName}（${t.memberCount}人）`)
                              ),
                              el(
                                  "div",
                                  { class: "qqb-muted", style: "margin-top:4px" },
                                  `重复：${(t.days || []).map((d) => DAY_LABELS[d]).join("、")}${t.nextTriggerDisplay ? ` · 本日计划触发：${t.nextTriggerDisplay}` : ""}`
                              ),
                              el(
                                  "div",
                                  { class: "qqb-muted", style: "margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" },
                                  `${t.merge ? "合并卡片" : "内容"}（${(t.messages || []).length}条）：${label(t.messages?.[0] || "").slice(0, 80)}`
                              )
                          ),
                          el(
                              "div",
                              { class: "qqb-row" },
                              el(
                                  "button",
                                  {
                                      class: "qqb-btn sm",
                                      onClick: async () => {
                                          await api.toggleTask({ taskId: t.id });
                                          await reloadState();
                                      },
                                  },
                                  t.enabled ? "暂停" : "启用"
                              ),
                              el("button", { class: "qqb-btn sm", onClick: () => openTaskForm(t) }, "编辑"),
                              el(
                                  "button",
                                  {
                                      class: "qqb-btn sm danger",
                                      onClick: async () => {
                                          await api.deleteTask({ taskId: t.id });
                                          await reloadState();
                                          setNotice("ok", "已删除定时任务。");
                                      },
                                  },
                                  "删除"
                              )
                          )
                      )
                  )
                : el("div", { class: "qqb-empty" }, "暂无定时任务。")
        );
    }

    // --- Tab 4: History ---
    async function openRunDetailsModal(runId) {
        const run = await api.getRunDetails({ runId });
        if (!run) return;
        const rows = (run.items || []).map((i) =>
            el(
                "tr",
                {},
                el("td", {}, `${i.name} (${i.peer})`),
                el("td", {}, `第 ${i.seq + 1} 条`, el("div", { class: "qqb-muted" }, run.merge ? "合并 " + run.messages.length + " 条" : label(run.messages[i.seq]).slice(0, 60))),
                el(
                    "td",
                    {},
                    el(
                        "span",
                        {
                            class: `qqb-pill ${
                                i.state === "已受理" ? "ok" : i.state === "失败" ? "fail" : i.state === "结果未知" ? "warn" : ""
                            }`,
                        },
                        i.state
                    )
                ),
                el("td", { class: "qqb-muted" }, i.detail || "-")
            )
        );
        ui.modal = {
            title: `批次 #${run.id} · ${run.title}（${run.created}）`,
            bodyEl: el(
                "table",
                { class: "qqb-table" },
                el("thead", {}, el("tr", {}, el("th", {}, "对象"), el("th", {}, "条次"), el("th", {}, "状态"), el("th", {}, "详情"))),
                el("tbody", {}, ...rows)
            ),
            actions: [el("button", { class: "qqb-btn primary", onClick: () => { ui.modal = null; render(); } }, "关闭")],
        };
        render();
    }

    function renderHistoryTab() {
        const history = ui.state?.history || [];
        return el(
            "div",
            { class: "qqb-card" },
            el(
                "div",
                { class: "qqb-card-header" },
                el("span", {}, `发送记录（最近 ${history.length} 批）`),
                el(
                    "button",
                    {
                        class: "qqb-btn sm",
                        disabled: !history.length,
                        onClick: async () => {
                            await api.clearHistory();
                            await reloadState();
                            setNotice("ok", "已清理已完成的历史记录。");
                        },
                    },
                    "清空已完成记录"
                )
            ),
            history.length
                ? el(
                      "table",
                      { class: "qqb-table" },
                      el(
                          "thead",
                          {},
                          el("tr", {}, el("th", {}, "批次"), el("th", {}, "时间"), el("th", {}, "进度与结果"), el("th", {}, "操作"))
                      ),
                      el(
                          "tbody",
                          {},
                          ...history.map((h) =>
                              el(
                                  "tr",
                                  {},
                                  el("td", {}, el("div", { style: "font-weight:600" }, `#${h.id} ${h.title}`), el("div", { class: "qqb-muted" }, h.messagesPreview)),
                                  el("td", { class: "qqb-muted" }, h.created),
                                  el(
                                      "td",
                                      {},
                                      el(
                                          "div",
                                          { class: "qqb-row" },
                                          el("span", { class: "qqb-pill ok" }, `受理 ${h.accepted}/${h.total}`),
                                          h.failed ? el("span", { class: "qqb-pill fail" }, `失败 ${h.failed}`) : null,
                                          h.uncertain ? el("span", { class: "qqb-pill warn" }, `未知 ${h.uncertain}`) : null,
                                          h.skipped ? el("span", { class: "qqb-pill" }, `跳过 ${h.skipped}`) : null,
                                          h.pending ? el("span", { class: "qqb-pill warn" }, `待发 ${h.pending}`) : null
                                      )
                                  ),
                                  el(
                                      "td",
                                      {},
                                      el(
                                          "div",
                                          { class: "qqb-row" },
                                          el("button", { class: "qqb-btn sm", onClick: () => openRunDetailsModal(h.id) }, "查看明细"),
                                          h.pending
                                              ? el(
                                                    "button",
                                                    {
                                                        class: "qqb-btn sm danger",
                                                        onClick: async () => {
                                                            await api.stopRun({ runId: h.id });
                                                            await reloadState();
                                                        },
                                                    },
                                                    "停止"
                                                )
                                              : null
                                      )
                                  )
                              )
                          )
                      )
                  )
                : el("div", { class: "qqb-empty" }, "暂无发送记录。")
        );
    }

    // --- Tab 5: Safety Pacing & Legacy Import (supports decimal seconds!) ---
    function renderSettingsTab() {
        const s = ui.state;
        const cfg = s?.settings || { minDelaySec: 3, maxDelaySec: 7, stopOnUncertain: true };
        const minInput = el("input", {
            class: "qqb-input",
            type: "number",
            step: "any",
            min: "0",
            max: "120",
            style: "width:90px",
            value: String(cfg.minDelaySec),
        });
        const maxInput = el("input", {
            class: "qqb-input",
            type: "number",
            step: "any",
            min: "0",
            max: "300",
            style: "width:90px",
            value: String(cfg.maxDelaySec),
        });
        const stopCheckbox = el("input", {
            type: "checkbox",
            checked: cfg.stopOnUncertain,
        });

        return el(
            "div",
            { class: "qqb-card" },
            el("div", { class: "qqb-card-header" }, el("span", {}, "防风控安全间隔设置")),
            el(
                "div",
                { class: "qqb-row" },
                el("span", {}, "每两条消息之间随机停顿："),
                minInput,
                el("span", {}, "秒 至"),
                maxInput,
                el("span", {}, "秒（支持小数，如 0.5 ~ 2.5；人多时推荐 3 ~ 8 秒）")
            ),
            el(
                "label",
                { class: "qqb-row", style: "cursor:pointer" },
                stopCheckbox,
                "某条消息出现「结果未知」（超时/断连）时自动停止本批次，防止重复轰炸"
            ),
            el(
                "div",
                { class: "qqb-row" },
                el(
                    "button",
                    {
                        class: "qqb-btn primary",
                        onClick: async () => {
                            try {
                                const saved = await api.updateSettings({
                                    minDelaySec: minInput.value,
                                    maxDelaySec: maxInput.value,
                                    stopOnUncertain: stopCheckbox.checked,
                                });
                                await reloadState();
                                setNotice("ok", `安全间隔已保存：${saved.minDelaySec} ~ ${saved.maxDelaySec} 秒/条。`);
                            } catch (err) {
                                setNotice("err", err?.message || String(err));
                            }
                        },
                    },
                    "保存设置"
                )
            ),
            el("hr", { style: "border:none;border-top:1px solid var(--qqb-border);margin:6px 0" }),
            el("div", { class: "qqb-card-header" }, el("span", {}, "从原「QQ群发助手.exe」迁移数据")),
            el("div", { class: "qqb-muted" }, `检测路径：${s?.legacyDbPath || "%LOCALAPPDATA%\\QQBroadcast\\dispatch.sqlite3"}（严格只读导入，绝不修改原软件数据）`),
            el(
                "div",
                { class: "qqb-row" },
                el(
                    "button",
                    {
                        class: "qqb-btn",
                        disabled: !s?.auth?.uin,
                        onClick: handleImportLegacy,
                    },
                    "一键导入当前账号的名单与定时任务"
                )
            )
        );
    }

    // --- Main render ---
    function render() {
        const restore = rememberScroll(root);
        root.innerHTML = "";
        const s = ui.state;
        const auth = s?.auth || {};
        const contacts = s?.contacts || [];
        const friendCnt = contacts.filter((c) => c.kind === "friend").length;
        const groupCnt = contacts.filter((c) => c.kind === "group").length;

        root.appendChild(
            el(
                "div",
                { class: "qqb-header" },
                el(
                    "div",
                    { class: "qqb-account-badge" },
                    el("span", { class: `qqb-dot${auth.uin ? " online" : ""}` }),
                    el(
                        "div",
                        {},
                        el(
                            "div",
                            { class: "qqb-title" },
                            auth.uin ? `当前账号：${auth.uin}${auth.nickName ? `（${auth.nickName}）` : ""}` : "等待识别当前登录 QQ 号..."
                        ),
                        el(
                            "div",
                            { class: "qqb-subtitle" },
                            contacts.length
                                ? `已同步 ${friendCnt} 位好友 / ${groupCnt} 个群聊${s.contactsUpdatedAt ? ` · 更新于 ${s.contactsUpdatedAt}` : ""}`
                                : "复用当前已登录 QQ 会话，无需重新扫码或踢下线"
                        )
                    )
                ),
                el(
                    "div",
                    { class: "qqb-actions" },
                    el(
                        "button",
                        {
                            class: "qqb-btn primary",
                            disabled: ui.loadingContacts,
                            onClick: handleRefreshContacts,
                        },
                        ui.loadingContacts ? "正在同步..." : "刷新通讯录"
                    ),
                    el(
                        "button",
                        {
                            class: "qqb-btn",
                            disabled: !auth.uin,
                            onClick: handleImportLegacy,
                        },
                        "从原软件导入"
                    )
                )
            )
        );

        if (ui.notice) {
            root.appendChild(
                el(
                    "div",
                    { class: `qqb-banner ${ui.notice.type}` },
                    el("span", {}, ui.notice.text),
                    el("button", { class: "qqb-btn sm", onClick: () => setNotice(null, "") }, "×")
                )
            );
        }

        const tabs = [
            ["compose", "群发消息"],
            ["greetings", "专属祝福"],
            ["lists", `收件名单 (${(s?.lists || []).length})`],
            ["tasks", `定时任务 (${(s?.tasks || []).length})`],
            ["history", `发送记录 (${(s?.history || []).length})`],
            ["settings", "防风控与导入"],
        ];

        root.appendChild(
            el(
                "div",
                { class: "qqb-tabs" },
                ...tabs.map(([id, label]) =>
                    el(
                        "button",
                        {
                            class: `qqb-tab${ui.tab === id ? " active" : ""}`,
                            onClick: () => {
                                ui.tab = id;
                                render();
                            },
                        },
                        label
                    )
                )
            )
        );

        if (greetings && (ui.tab !== "greetings" || greetings.account !== auth.uin)) {
            greetings.leave();
            greetings = null;
        }
        if (ui.tab === "greetings") {
            if (!auth.uin) root.appendChild(el("div", { class: "qqb-empty" }, "请登录 QQ 并刷新通讯录。"));
            else if (greetings) root.appendChild(greetings.host);
            else {
                const loading = el("div", { class: "qqb-muted" }, "正在打开专属祝福…");
                root.appendChild(loading);
                import("local:///" + pluginPath + "/src/renderer/greetings.js").then(({ greetingPanel }) => {
                    if (!root.contains(loading) || ui.tab !== "greetings" || ui.state.auth.uin !== auth.uin) return;
                    greetings = greetingPanel({
                        api, el, state: () => ui.state, contactKey, groupContactsByCategory,
                        renderContactTree, rememberScroll, createImeSearchInput,
                    });
                    loading.replaceWith(greetings.host);
                }).catch(err => { loading.textContent = "无法打开专属祝福：" + err.message; });
            }
        }
        else if (ui.tab === "compose") root.appendChild(renderComposeTab());
        else if (ui.tab === "lists") root.appendChild(renderListsTab());
        else if (ui.tab === "tasks") root.appendChild(renderTasksTab());
        else if (ui.tab === "history") root.appendChild(renderHistoryTab());
        else if (ui.tab === "settings") root.appendChild(renderSettingsTab());

        if (ui.modal) {
            root.appendChild(
                el(
                    "div",
                    {
                        class: "qqb-modal-mask",
                        onClick: (e) => {
                            if (e.target.classList.contains("qqb-modal-mask")) {
                                ui.modal = null;
                                render();
                            }
                        },
                    },
                    el(
                        "div",
                        { class: "qqb-modal" },
                        el("div", { class: "qqb-title" }, ui.modal.title),
                        ui.modal.bodyEl,
                        el("div", { class: "qqb-row", style: "justify-content:flex-end" }, ...ui.modal.actions)
                    )
                )
            );
        }
        restore();
    }

    await reloadState();
};
