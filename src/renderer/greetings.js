import { createRecorder } from "./recorder.js";

const statuses = { draft: "草稿", armed: "已排期", paused: "已暂停", stopped: "已停止", expired: "已截止", done: "已结束" };
const clock = tick => new Date(tick).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function greetingPanel({ api, el, state, contactKey, groupContactsByCategory,
    renderContactTree, rememberScroll, createImeSearchInput }) {
    const host = el("div", { class: "qqg" });
    const account = state().auth.uin;
    let task, tasks = [], issues = [], current = "", filter = "", query = "", picking = false;
    let reviewing = false, busy = false, dirty = false, editTimer, revision = 0, saving = Promise.resolve(), seconds = 0;
    let player, audioUrl, lastRecorded, trialNotice = "";
    const pickerOpen = new Set(), rosterOpen = new Set();
    const scroll = new Map();
    let page = "", reveal = false, pickerQuery = "", pickerList = "";
    const status = el("div", { class: "qqb-muted", role: "status", style: "white-space:pre-wrap;overflow-wrap:anywhere" });
    const say = message => { status.textContent = message; };
    const button = (text, onClick, style = "", disabled = false) => el("button", {
        class: "qqb-btn " + style, type: "button", onClick, disabled,
    }, text);
    const line = (...children) => el("div", { class: "qqb-row" }, ...children);
    const muted = text => el("div", { class: "qqb-muted" }, text);
    const check = (name, checked, onChange) => el("label", { class: "qqb-row", style: "cursor:pointer" },
        el("input", { type: "checkbox", checked, onChange: e => onChange(e.target.checked) }), name);
    const option = (value, label, selected) => el("option", { value, selected }, label);
    const statusLabel = t => t.immediate && t.status === "armed" ? "执行中" : statuses[t.status];
    const selected = () => task?.rows.find(r => r.peer === current);
    const call = (action, extra = {}) => api.greeting(action, { account, id: task?.id, revision: task?.revision, ...extra });

    function info(title, paragraphs) {
        return el("button", { type: "button", class: "qqg-info", title, "aria-label": title, onClick: () => {
            const box = el("dialog", { class: "qqg-help", "aria-label": title },
                el("strong", {}, title), ...paragraphs.map(text => el("p", {}, text)),
                button("知道了", () => box.close(), "primary"));
            box.addEventListener("close", () => box.remove(), { once: true });
            host.append(box);
            box.showModal();
        } }, "i");
    }

    function menu(e, title, items) {
        e.preventDefault();
        e.stopPropagation();
        if (busy || recorder.active || host.querySelector("dialog[open]")) return;
        const box = el("dialog", { class: "qqg-menu", "aria-label": title },
            el("strong", {}, title), items.filter(Boolean).map(([label, run, style]) =>
                button(label, () => { box.close(); run(); }, style)));
        box.addEventListener("click", event => {
            if (event.target === box) box.close();
        });
        box.addEventListener("close", () => box.remove(), { once: true });
        const rect = e.currentTarget.getBoundingClientRect();
        host.append(box);
        box.showModal();
        const x = e.clientX || rect.left, y = e.clientY || rect.bottom;
        box.style.left = Math.max(4, Math.min(x, innerWidth - box.offsetWidth - 6)) + "px";
        box.style.top = Math.max(4, Math.min(y, innerHeight - box.offsetHeight - 6)) + "px";
    }

    function friendMenu(event, row) {
        menu(event, row.name + " · " + row.peer, [
            row.voice && row.state === "待发送" && ["立即试发", () => perform("one", { peer: row.peer })],
            row.image && row.state === "待发送" && ["移除图片", () => perform("removeImage", { peer: row.peer })],
            ["移除此人", () => removeRows([row]), "danger"],
        ]);
    }

    function removeRows(rows) {
        const remove = new Set(rows.map(r => r.peer));
        perform("members", { peers: task.rows.filter(r => !remove.has(r.peer)).map(r => r.peer) });
    }

    function update(result) {
        // Find the nearest survivor in the previous QQ group order, before replacing the rows.
        let neighbor;
        if (current && task?.id === result.task?.id && !result.task.rows.some(r => r.peer === current)) {
            const keep = new Set(result.task.rows.map(r => r.peer));
            const order = rosterGroups().flatMap(group => group.rows);
            const index = order.findIndex(r => r.peer === current);
            neighbor = order.slice(index + 1).find(r => keep.has(r.peer))
                || order.slice(0, index).reverse().find(r => keep.has(r.peer));
        }
        tasks = result.tasks; task = result.task; issues = result.issues;
        if (!selected()) {
            current = neighbor?.peer || task?.rows[0]?.peer || "";
            reveal = Boolean(current);
        }
    }

    // Save only writable fields. Each completed save supplies the revision for the next one.
    function flush() {
        clearTimeout(editTimer);
        saving = saving.catch(() => {}).then(async () => {
            if (!dirty || !task) return;
            const stamp = revision;
            const { name, date, start, end } = task;
            const rows = task.rows.map(({ peer, text, priority, merge }) => ({ peer, text, priority, merge }));
            const saved = await call("save", { name, date, start, end, rows });
            task.revision = saved.task.revision;
            tasks = saved.tasks;
            if (stamp === revision) {
                dirty = false;
                say("草稿已保存");
            }
        });
        return saving;
    }

    function changed() {
        dirty = true;
        revision++;
        say("正在保存…");
        clearTimeout(editTimer);
        editTimer = setTimeout(() => flush().catch(err => say(err.message)), 450);
    }

    function stopAudio() {
        player?.pause();
        if (audioUrl) URL.revokeObjectURL(audioUrl);
        player = audioUrl = null;
    }

    async function perform(action, extra = {}, next = false) {
        if (busy || (recorder.active && action !== "record")) return;
        busy = true;
        trialNotice = "";
        stopAudio();
        host.inert = true;
        say(["bulk", "folder"].includes(action) ? "正在逐份检查和转码，完成后显示导入报告…" : "正在处理…");
        if (action === "one") {
            const target = host.querySelector(".qqg-trial");
            if (target) target.textContent = "确认后连续试发，等待 QQ 回执…";
        }
        try {
            if (action !== "reload") await flush();
            else { clearTimeout(editTimer); dirty = false; }
            const command = action === "review" ? "check" : action === "reload" ? "list" : action;
            const result = await call(command, extra);
            reviewing = action === "review" && result.issues.length === 0;
            if (task?.status !== result.task?.status) filter = query = "";
            if (task?.id !== result.task?.id) {
                lastRecorded = ""; current = ""; picking = false; filter = query = pickerQuery = pickerList = "";
                page = ""; scroll.clear(); rosterOpen.clear(); pickerOpen.clear();
            }
            if (action === "members") { picking = false; lastRecorded = ""; }
            const nextPeer = next && nextFriend(true);
            if (action === "record") lastRecorded = extra.peer;
            update(result);
            if (nextPeer) { current = nextPeer; reveal = true; }
            const sent = action === "one" && task.rows.find(r => r.peer === extra.peer);
            if (sent) {
                trialNotice = sent.name + " (" + sent.peer + ") · " + (issues[0] || "试发已提交给 QQ，仍可重复试发，正式进度未变。");
                say(trialNotice);
                issues = [];
            } else say(issues.length ? issues[0] : ({
                pace: "已保存本任务的好友间隔。", check: "录音、好友身份和图片检查通过。", arm: "排期已确认，请保持电脑唤醒、QQ 在线。",
                now: "已开始执行待发名单，请保持 QQ 在线。", members: "名单已保存。",
                record: "录音已保存。", voice: "已返回录音工作台。", copy: "文案处理完成。", saveDraft: "草稿已保存。",
            }[action] || ""));
        } catch (err) {
            if (action === "one") trialNotice = err.message;
            say(err.message);
        }
        finally { busy = false; host.inert = false; draw(); }
    }

    async function preview(row) {
        stopAudio();
        say("正在读取录音…");
        try {
            const bytes = await call("preview", { peer: row.peer });
            if (row !== selected() || recorder.active || !host.isConnected) return;
            const data = Uint8Array.from(atob(bytes), c => c.charCodeAt(0));
            audioUrl = URL.createObjectURL(new Blob([data], { type: "audio/wav" }));
            player = new Audio(audioUrl);
            player.onended = () => { stopAudio(); say("试听结束"); };
            await player.play();
            say("正在试听 " + row.name);
        } catch (err) { stopAudio(); say(err.message); }
    }

    const recorder = createRecorder({
        onState(active, secs) {
            seconds = secs;
            if (active && !host.isConnected) { recorder.cancel(); return; }
            if (active && secs && host.querySelector(".qqg-time")) {
                host.querySelector(".qqg-time").textContent = secs + " / 58 秒";
            } else draw();
        },
        async onData(context, bytes) {
            if (context.id !== task.id || context.peer !== current) throw new Error("好友已切换。");
            await perform("record", { ...context, bytes }, true);
        },
        onError: say,
    });

    function startRecording() {
        if (busy || reviewing || picking || recorder.active || task?.status !== "draft" || selected()?.state !== "待发送") return;
        stopAudio();
        say("");
        recorder.start({ id: task.id, peer: current });
    }

    function shortcuts(e) {
        if (picking || reviewing || host.querySelector("dialog[open]") || !host.isConnected || !host.getClientRects().length || !e.altKey || e.repeat || busy) return;
        const row = selected();
        if (!row || !["KeyR", "KeyP", "KeyN"].includes(e.code)) return;
        e.preventDefault();
        if (e.code === "KeyR") recorder.active ? recorder.stop() : startRecording();
        if (e.code === "KeyP" && !recorder.active && row.voice) preview(row);
        if (e.code === "KeyN" && !recorder.active) {
            const peer = nextFriend(false);
            if (peer) { stopAudio(); lastRecorded = ""; current = peer; reveal = true; draw(); }
        }
    }

    function friendPicker() {
        const friends = state().contacts.filter(c => c.kind === "friend");
        const chosen = new Set(task.rows.map(r => contactKey({ kind: "friend", peer: r.peer })));
        const search = createImeSearchInput({
            placeholder: "搜索分组、备注、昵称或 QQ 号", value: pickerQuery,
            onQueryChange: value => { pickerQuery = value; list(); },
        });
        const listId = el("select", { class: "qqb-select", onChange: e => { pickerList = e.target.value; list(); } },
            option("", "全部好友", !pickerList), ...state().lists.map(l => option(l.id, l.name, String(l.id) === pickerList)));
        const area = el("div");
        const done = button("保存名单", () => {
            const peers = friends.filter(f => chosen.has(contactKey(f))).map(f => f.peer);
            perform("members", { peers });
        }, "primary");
        function count() { done.textContent = "保存名单（" + chosen.size + " 人）"; }
        function list() {
            const members = state().lists.find(l => String(l.id) === listId.value)?.members;
            const allowed = members && new Set(members.map(contactKey));
            const contacts = allowed ? friends.filter(f => allowed.has(contactKey(f))) : friends;
            const restore = rememberScroll(area);
            const tree = renderContactTree(contacts, chosen, pickerQuery, "friend", pickerOpen,
                () => tree.syncSelectionState ? count() : list(), list);
            // Older versions of the broadcast tree only have per-category checkboxes.
            function selectMatches(enabled) {
                for (const group of groupContactsByCategory(contacts, pickerQuery, "friend")) {
                    for (const friend of group.rows) {
                        if (enabled) chosen.add(contactKey(friend)); else chosen.delete(contactKey(friend));
                    }
                }
                list();
            }
            area.replaceChildren(tree);
            if (!tree.syncSelectionState) area.prepend(line(button("全选筛选结果", () => selectMatches(true)),
                button("取消筛选结果", () => selectMatches(false))));
            count();
            restore();
        }
        list();
        return el("div", { class: "qqb-card" }, el("strong", {}, "选择好友"),
            muted("勾选个人或整组加入，取消勾选即可移除。只更改当前祝福，不会改动 QQ 通讯录。"),
            search, listId, area, line(done, button("取消", () => { picking = false; draw(); })));
    }

    function rosterGroups() {
        const contacts = new Map(state().contacts.filter(c => c.kind === "friend").map(c => [c.peer, c]));
        const rows = task.rows.filter(r => !filter || (filter === "missing" ? !r.voice : filter === "priority" ? r.priority
            : filter === "error" ? ["失败", "结果未知", "未完成", "已截止", "已停止"].includes(r.state) : r.state === filter));
        return groupContactsByCategory(rows.map(r => {
            const c = contacts.get(r.peer);
            return { ...r, kind: "friend", category: c?.category, nickname: c?.nickname, remark: c?.remark };
        }), query, "friend");
    }

    function nextFriend(missingOnly) {
        const rows = rosterGroups().flatMap(group => group.rows);
        const i = rows.findIndex(r => r.peer === current);
        const following = i < 0 ? rows : [...rows.slice(i + 1), ...rows.slice(0, i)];
        return following.find(r => !missingOnly || !r.voice)?.peer;
    }

    function deliveryStatus(row) {
        if (!row.merge && row.next && ["待发送", "发送中"].includes(row.state)) {
            return "已提交 " + row.next + "/" + [row.text, row.image, row.voice].filter(Boolean).length;
        }
        return row.state;
    }

    function person(row, draft) {
        if (!row) return muted("点击「选择好友」建立名单，再逐个录制或按 QQ 号批量导入。");
        const editing = draft && row.state === "待发送";
        const last = draft && lastRecorded !== row.peer && task.rows.find(r => r.peer === lastRecorded && r.state === "待发送");
        const card = el("div", { class: "qqb-card" },
            el("strong", { title: draft ? "右键查看更多操作" : "", onContextmenu: draft && !recorder.active ? e => friendMenu(e, row) : null }, row.name + " · " + row.peer),
            muted(row.voice ? row.voice + " · " + row.duration + " 秒" : "还没有录音"));
        if (recorder.active) {
            card.append(line(el("strong", { class: "qqg-time" }, seconds + " / 58 秒"),
                button("停止并保存", () => recorder.stop(), "primary"), button("放弃", () => recorder.cancel())));
        } else {
            card.append(line(editing && button(row.voice ? "重录" : "开始录音", startRecording, "primary"),
                editing && button("导入录音", () => perform("voice", { peer: row.peer })),
                row.voice && button("试听", () => preview(row)), row.voice && button("停止试听", stopAudio),
                editing && button("立即试发", () => perform("one", { peer: row.peer }), "primary", !row.voice),
                last && button("试发刚录好的祝福给 " + last.name + " (" + last.peer + ")", () => perform("one", { peer: last.peer }))));
        }
        if (draft && (editing || last)) {
            card.append(el("div", { class: "qqb-muted qqg-trial", role: "status" },
                trialNotice || "试发会真实发给好友，不计入正式进度。"));
        }
        if (!editing) {
            if (draft) card.append(muted("此人已有正式发送记录，后续执行将跳过。请在 QQ 会话中核实结果。"));
            card.append(muted([row.priority ? "优先" : "普通", row.merge ? "合并卡片" : "逐条", row.image, deliveryStatus(row), row.detail].filter(Boolean).join(" · ")),
                el("div", { style: "white-space:pre-wrap;overflow-wrap:anywhere" }, row.text));
            return card;
        }
        card.append(muted("Alt + R 开始或停止 · Alt + P 试听 · Alt + N 下一位。保存后自动跳到下一位缺录音的好友。"),
            line(check("优先发送", row.priority, v => { row.priority = v; changed(); draw(); }),
                check("合并为卡片", row.merge, v => { row.merge = v; changed(); draw(); })),
            el("textarea", { class: "qqb-textarea", style: "min-height:76px", value: row.text,
                placeholder: "这位好友的专属文字（选填）", onInput: e => { row.text = e.target.value; changed(); } }),
            line(button(row.image ? "更换图片" : "加图片", () => perform("image", { peer: row.peer })),
                row.image || ""),
            muted(row.merge ? "合并至少两条内容。素材会先发给自己并保留记录。" : "依次发送文字、图片、语音，空项自动跳过。"));
        return card;
    }

    function roster(editing) {
        const list = el("div", { class: "qqg-list" });
        const search = createImeSearchInput({
            placeholder: "搜索分组、姓名或 QQ 号", value: query,
            onQueryChange: value => { query = value; populate(); },
        });
        function populate() {
            const sections = rosterGroups();
            const nodes = [];
            for (const group of sections) {
                if (reveal && group.rows.some(r => r.peer === current)) rosterOpen.add(group.key);
                const open = Boolean(query.trim()) || rosterOpen.has(group.key);
                const done = group.rows.filter(r => editing ? r.voice : r.state === "已受理").length;
                const header = el("button", { type: "button", class: "qqb-cat-header qqg-group",
                    "aria-expanded": open, onClick: () => {
                        if (open) rosterOpen.delete(group.key); else rosterOpen.add(group.key);
                        populate();
                    } },
                    el("span", { class: "qqb-cat-arrow" }, open ? "▾" : "▸"),
                    el("span", { class: "qqg-group-name", title: group.label }, group.label),
                    el("span", { class: "qqb-cat-count" }, (editing ? "已录 " : "已受理 ") + done + "/" + group.rows.length));
                if (editing) header.addEventListener("contextmenu", event => menu(event, group.label, [
                    [filter || query.trim() ? "移除匹配" : "移除整组", () => removeRows(group.rows), "danger"],
                ]));
                nodes.push(header);
                if (!open) continue;
                for (const r of group.rows) {
                    nodes.push(el("button", { type: "button", class: "qqg-person" + (current === r.peer ? " selected" : ""),
                        onContextmenu: editing ? event => friendMenu(event, r) : null,
                        onClick: () => { stopAudio(); lastRecorded = ""; trialNotice = ""; current = r.peer; draw(); } },
                        el("span", {}, (r.priority ? "★ " : "") + r.name, el("small", {}, r.peer)),
                        el("span", {}, editing && r.state === "待发送" ? (r.voice ? r.duration + " 秒" : "待录") : deliveryStatus(r))));
                }
            }
            const top = list.scrollTop;
            list.replaceChildren(...(nodes.length ? nodes : [muted("没有符合筛选条件的好友。")]));
            list.scrollTop = top;
        }
        const filters = el("select", { class: "qqb-select", onChange: e => { filter = e.target.value; populate(); } },
            ...[["", "全部"], ["priority", "优先"], ...(editing ? [["missing", "缺录音"]] : []),
                ["待发送", "待发送"], ["已受理", "已受理"], ["error", "失败 / 未知 / 未发"]].map(([k, title]) => option(k, title, filter === k)));
        populate();
        return el("div", { class: "qqg-grid" },
            el("div", { class: "qqb-card" },
                editing && button("＋ 添加好友或分组", () => { stopAudio(); picking = true; draw(); }),
                search, filters, list, editing && muted("右键好友或分组可移除，右键好友还可试发或移除图片。")), person(selected(), editing));
    }

    function editPace() {
        const field = (label, value) => el("input", { class: "qqb-input", type: "number", min: 1, max: 300,
            step: "any", value, "aria-label": label, style: "width:90px" });
        const min = field("最短间隔", task.pace.min), max = field("最长间隔", task.pace.max);
        const error = el("div", { role: "alert", style: "color:var(--qqb-danger)" });
        const box = el("dialog", { class: "qqg-help", "aria-label": "发送速度" },
            el("strong", {}, "发送速度 · 仅本次祝福"),
            el("p", {}, "每位好友的文字、图片、语音依次提交，收到 QQ 回执后就发下一条。换人时才等待，立即试发不计间隔。"),
            line("好友间隔", min, "至", max, "秒"),
            el("p", {}, "可设 1～300 秒，填相同数值可固定间隔。建议先用 3～8 秒，缩短间隔可能增加发送受限的风险。"),
            error, line(button("取消", () => box.close()), button("恢复 3～8 秒", () => {
                min.value = 3; max.value = 8; error.textContent = "";
            }), button("保存间隔", () => {
                const a = min.valueAsNumber, b = max.valueAsNumber;
                if (!(a >= 1 && a <= b && b <= 300)) {
                    error.textContent = "请填写 1 至 300 秒，最长间隔不能小于最短间隔。";
                    return;
                }
                box.close();
                perform("pace", { min: a, max: b });
            }, "primary")));
        box.addEventListener("close", () => box.remove(), { once: true });
        host.append(box);
        box.showModal();
    }

    function countdown() {
        const node = host.querySelector(".qqg-countdown");
        if (!node) return;
        const now = Date.now();
        const wait = Math.ceil((Math.max(task.from, task.nextAt || 0) - now) / 1000);
        node.textContent = now < task.from ? "等待排期开始" : wait > 0 ? "下一位还需等待 " + wait + " 秒" : "等待队列或 QQ 回执";
    }

    function progress() {
        const rows = task.immediate ? task.rows.filter(r => r.voice) : task.rows;
        const count = status => rows.filter(r => r.state === status).length;
        const pending = rows.filter(r => ["待发送", "发送中"].includes(r.state));
        const waiting = pending.length;
        const remaining = pending.reduce((n, r) =>
            n + (r.merge ? 1 : 1 + Number(Boolean(r.image)) + Number(Boolean(r.text)) - r.next), 0);
        const pace = task.pace;
        const mean = pace ? (pace.min + pace.max) / 2 : 0;
        const times = rows.filter(r => r.acceptedAt >= task.runStart).map(r => r.acceptedAt).sort((a, b) => a - b).slice(-11);
        const actual = times.length > 1 ? (times.at(-1) - times[0]) / 1000 / (times.length - 1) : 0;
        const editing = task.status === "draft";
        const start = editing ? new Date(task.date + "T" + task.start) : new Date(task.from);
        const cutoff = editing ? new Date(task.date + "T" + task.end) : task.until;
        if (editing && task.end < task.start) cutoff.setDate(cutoff.getDate() + 1);
        const seconds = Math.max(0, waiting - 1) * (editing ? mean : actual || mean);
        const duration = seconds < 60 ? Math.round(seconds) + " 秒" : Math.ceil(seconds / 60) + " 分钟";
        const eta = Math.max(+start, Date.now(), task.nextAt || 0) + seconds * 1000;
        const ready = rows.filter(r => r.voice).length;
        return el("div", { class: "qqb-card" },
            el("strong", {}, editing ? "已备好录音 " + ready + " / " + rows.length + " · 缺 " + (rows.length - ready) + " 份"
                    + " · 可立即执行 " + rows.filter(r => r.voice && r.state === "待发送").length + " 人"
                    + (count("已受理") ? " · 已受理 " + count("已受理") : "")
                : "已受理 " + count("已受理") + " · 剩余 " + waiting + " · 失败 " + count("失败") + " · 结果未知 " + count("结果未知")
                    + " · 未发 " + (count("已截止") + count("已停止") + count("未完成"))),
            el("progress", { max: Math.max(rows.length, 1), value: editing ? ready : rows.length - waiting, style: "width:100%;accent-color:var(--qqb-accent)" }),
            pace ? line((editing || task.status === "paused") && !reviewing && button("发送速度", editPace, "sm",
                recorder.active || count("发送中") > 0),
                muted("好友间隔 " + pace.min + "～" + pace.max + " 秒 · 同一好友连续发送"),
                task.status === "armed" && waiting > 0 && el("strong", { class: "qqg-countdown" }))
                : muted("请完全退出并重开 QQ，加载新版祝福发送队列。"),
            muted("优先 " + rows.filter(r => r.priority).length + " 人 · 剩余 " + remaining + " 条"
                + (!editing && actual ? " · 近期受理 " + (60 / actual).toFixed(1) + " 人/分钟" : "")
                + (pace && waiting && (editing || task.status === "armed") && Number.isFinite(eta)
                    ? " · " + (editing || !actual ? "间隔共约 " + duration + "，未计上传和处理时间" : "按近期速度估算") + "，约 " + clock(eta) + " 完成" : "")),
            pace && waiting > 0 && eta >= cutoff && muted("按当前速度可能超时，截止后停止新增发送。"));
    }

    function review() {
        const rows = task.rows.filter(r => r.state === "待发送").sort((a, b) => Number(b.priority) - Number(a.priority));
        const range = task.date + " " + task.start + " 至 " + (task.end < task.start ? "次日 " : "") + task.end;
        return el("div", { class: "qqb-card" },
            el("strong", {}, task.name + " · " + range),
            muted("发送账号 " + account + " · " + rows.length + " 人。点击任意一行可返回编辑和试听。"),
            el("div", { class: "qqg-list", style: "max-height:42vh" }, rows.map((r, i) =>
                button((i + 1) + ". " + (r.priority ? "★ " : "") + r.name + " (" + r.peer + ") · "
                    + [r.voice + " " + r.duration + " 秒", r.image, r.text, r.merge && "合并卡片"].filter(Boolean).join(" · "),
                    () => { reviewing = false; current = r.peer; reveal = true; filter = query = ""; draw(); }, "qqg-review"))),
            line(button("返回编辑", () => { reviewing = false; draw(); }),
                button("确认名单与时段", () => perform("arm"), "primary")));
    }

    function draw() {
        if (page) scroll.set(page, rememberScroll(host));
        page = picking ? "picker" : reviewing ? "review" : "roster";
        renderPage();
        countdown();
        scroll.get(page)?.();
        if (reveal && page === "roster") {
            reveal = false;
            const active = host.querySelector(".qqg-person.selected");
            if (active) {
                const list = active.parentElement;
                const bottom = active.offsetTop + active.offsetHeight;
                if (active.offsetTop < list.scrollTop) list.scrollTop = active.offsetTop;
                else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight;
            }
        }
    }

    function renderPage() {
        const rec = recorder.active;
        const draft = task?.status === "draft";
        const early = task?.status === "armed" && Date.now() < task.from;
        const changing = rec || picking || reviewing;
        const more = event => menu(event, task?.name || "祝福任务", [
            ["重新载入", () => { if (!dirty || window.confirm("放弃尚未保存的更改并重新载入？")) perform("reload"); }],
            task && !changing && task.status !== "armed" && ["删除祝福", () => perform("delete"), "danger"],
        ]);
        const top = line(el("select", { class: "qqb-select", disabled: rec, style: "flex:1;min-width:160px", onContextmenu: more,
            onChange: e => perform("list", { id: e.target.value }) },
            ...tasks.map(t => option(t.id, t.name + " · " + (t.immediate ? "立即执行" : t.date) + " · " + statusLabel(t), t.id === task?.id))),
            button("新建祝福", () => perform("create"), "primary", rec),
            draft && button("保存草稿", () => perform("saveDraft"), "", changing),
            (draft || early) && button("立即执行", () => perform("now"), "primary", changing || !task.rows.some(r => r.state === "待发送")),
            el("button", { class: "qqb-btn", type: "button", title: "更多任务操作", "aria-label": "更多任务操作",
                onClick: more, onContextmenu: more, disabled: changing }, "⋯"));
        host.replaceChildren(top, status);
        if (!state().voiceReady) host.append(muted("请先启用 QQ 语音助手，再完全重启 QQ。"));
        if (!task) { host.append(muted("新建一次性任务，选择好友，给每人录制不同的语音。草稿不会自动发送。")); return; }
        if (picking) { host.append(friendPicker()); return; }
        if (reviewing) { host.append(progress(), review()); return; }
        const editing = task.status === "draft";
        if (editing) {
            function input(key, type, label) {
                return el("label", {}, label, el("input", { class: "qqb-input", value: task[key], type,
                    onInput: e => { task[key] = e.target.value; changed(); } }));
            }
            host.append(el("div", { class: "qqb-card" },
                el("div", { class: "qqg-dates" }, input("name", "text", "任务名"), input("date", "date", "发送日期"),
                    input("start", "time", "开始"), input("end", "time", "截止")),
                muted("本机时间，只执行一次。截止早于开始表示次日截止。请在发送期间保持 QQ 在线、电脑唤醒。"),
                line(button("选择好友", () => { stopAudio(); picking = true; draw(); }, "primary"),
                    button("导入文件夹", () => perform("folder")), button("批量选录音", () => perform("bulk")),
                    info("如何批量导入录音", [
                        "先选择好友。用 QQ 号命名录音，例如 123456789_小明.mp3 或 123456789.wav，每人一份，最长 60 秒。",
                        "「导入文件夹」只读取所选目录的第一层。「批量选录音」可多选单个文件。常用格式包括 MP3、WAV、M4A、FLAC 和 MP4。",
                        "按 QQ 号匹配，同一 QQ 号有多个文件、名单外或已有录音的条目会跳过。单独更换请使用该好友的「导入录音」。",
                    ]),
                    button("导出文案表", () => perform("export")), button("导入文案表", () => perform("copy")),
                    info("如何导入和导出文案表", [
                        "先导出当前待发好友的 JSON 文案表。表中含姓名与 QQ 号，请妥善保管。",
                        "保留 version、greetings 和每人的 peer（QQ 号字符串）。填写 text（专属文字），priority 控制优先发送，merge 控制合并卡片，开关填写 true 或 false。",
                        "另存为 UTF-8 JSON 后导入。按 peer 更新待发好友，可以只保留部分行。重复或无效号码会取消整次导入。文案表不含录音和图片，导入后不会自动发送。",
                    ])),
                muted("录音按 123456789_备注.mp3 或 123456789.wav 匹配名单，不覆盖已有录音。文案表含姓名和 QQ 号，仅保存在本机。")));
        } else {
            host.append(line(el("strong", {}, statusLabel(task) + " · " + (task.immediate ? "立即执行" : task.date + " " + task.start + " 至 " + (task.end < task.start ? "次日 " : "") + task.end)),
                task.status === "armed" && button("暂停", () => perform("pause")),
                task.status === "armed" && muted("暂停后可删除任务。"),
                task.status === "paused" && button("继续未发部分", () => perform("resume"), "primary"),
                ["armed", "paused"].includes(task.status) && task.rows.every(r => r.early || (!r.next && r.state === "待发送")) && button("撤回排期并编辑", () => perform("edit")),
                ["armed", "paused"].includes(task.status) && button("终止任务", () => perform("stop"), "danger")));
        }
        if (task.note) host.append(muted(task.note));
        const failed = task.rows.find(r => ["失败", "结果未知", "未完成"].includes(r.state));
        if (failed) host.append(muted(failed.name + " · " + failed.state + " · " + failed.detail + "。可筛选「失败 / 未知 / 未发」逐人核实。"));
        if (issues.length) host.append(el("div", { class: "qqg-issues" }, issues.join("\n")));
        host.append(progress());
        if (editing) host.append(line(button("检查名单和录音", () => perform("check")), button("核对并排期", () => perform("review"), "primary", !task.rows.some(r => r.state === "待发送"))));
        if (task.rows.length) host.append(roster(editing));
        if (rec) {
            // Leave only the recording controls interactive without collapsing the settings page.
            const controls = host.querySelector(".qqg-time").parentElement;
            for (let node = controls; node !== host; node = node.parentElement) {
                for (const sibling of node.parentElement.children) {
                    if (sibling !== node && sibling !== status) sibling.inert = true;
                }
            }
        }
    }

    async function refreshProgress() {
        if (!host.isConnected) { stopAudio(); recorder.cancel(); return; }
        if (busy || host.querySelector("dialog[open]") || !["armed", "paused"].includes(task?.status) || !host.getClientRects().length) return;
        const before = task;
        try {
            const updateInfo = await call("list");
            // Several receipts may arrive while an earlier snapshot is in flight. Only advance revisions.
            if (before.id === task?.id && !busy && !dirty && !host.querySelector("dialog[open]")
                && ["armed", "paused"].includes(task.status) && (!updateInfo.task || updateInfo.task.revision > task.revision)) {
                const focused = host.querySelector(".qqg-grid input:focus");
                update(updateInfo);
                if (task && task.status !== before.status) say(task.note || statusLabel(task));
                draw();
                if (focused) host.querySelector(".qqg-grid input")?.focus({ preventScroll: true });
            }
        } catch (err) { say(err.message); }
    }
    const unsubscribe = api.onGreetingChanged?.(({ id, revision }) => {
        if (task?.id === id && revision > task.revision) refreshProgress();
    });
    const poll = setInterval(refreshProgress, unsubscribe ? 5000 : 2000);
    const timer = setInterval(countdown, 500);
    window.addEventListener("keydown", shortcuts);
    const cleanup = () => { stopAudio(); flush().catch(() => {}); };
    window.addEventListener("pagehide", cleanup, { once: true });
    perform("list");
    return { host, account, leave() {
        clearInterval(poll);
        clearInterval(timer);
        unsubscribe?.();
        window.removeEventListener("keydown", shortcuts);
        window.removeEventListener("pagehide", cleanup);
        recorder.dispose(); cleanup();
    } };
}
