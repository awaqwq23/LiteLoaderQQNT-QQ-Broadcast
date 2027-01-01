import { createRecorder } from "./recorder.js";

const statuses = { draft: "草稿", armed: "已排期", paused: "已暂停", stopped: "已停止", expired: "已截止", done: "已结束" };
const clock = tick => new Date(tick).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });

export function greetingPanel({ api, el, state, contactKey, groupContactsByCategory,
    renderContactTree, rememberScroll, createImeSearchInput }) {
    const host = el("div", { class: "qqg" });
    const account = state().auth.uin;
    let task, tasks = [], issues = [], current = "", filter = "", query = "", picking = false;
    let reviewing = false, busy = false, dirty = false, editTimer, revision = 0, saving = Promise.resolve(), seconds = 0;
    let player, audioUrl;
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
    const selected = () => task?.rows.find(r => r.peer === current);
    const call = (action, extra = {}) => api.greeting(action, { account, id: task?.id, revision: task?.revision, ...extra });

    function update(result) {
        tasks = result.tasks; task = result.task; issues = result.issues;
        if (!selected()) {
            current = task?.rows[0]?.peer || "";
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
        stopAudio();
        host.inert = true;
        say(["bulk", "folder"].includes(action) ? "正在逐份检查和转码，完成后显示导入报告…" : "正在处理…");
        try {
            if (action !== "reload") await flush();
            else { clearTimeout(editTimer); dirty = false; }
            const command = action === "review" ? "check" : ["reload", "saveDraft"].includes(action) ? "list" : action;
            const result = await call(command, extra);
            reviewing = action === "review" && result.issues.length === 0;
            if (task?.status !== result.task?.status) filter = query = "";
            if (task?.id !== result.task?.id) {
                current = ""; picking = false; filter = query = pickerQuery = pickerList = "";
                page = ""; scroll.clear(); rosterOpen.clear(); pickerOpen.clear();
            }
            const nextPeer = next && nextFriend(true);
            update(result);
            if (nextPeer) { current = nextPeer; reveal = true; }
            say(issues.length ? "请查看下方检查结果" : ({
                check: "录音、好友身份和图片检查通过。", arm: "排期已确认，请保持电脑唤醒、QQ 在线。",
                record: "录音已保存。", voice: "已返回录音工作台。", copy: "文案处理完成。", saveDraft: "草稿已保存。",
            }[action] || ""));
        } catch (err) { say(err.message); }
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
        if (busy || reviewing || picking || recorder.active || task?.status !== "draft" || !selected()) return;
        stopAudio();
        say("");
        recorder.start({ id: task.id, peer: current });
    }

    function shortcuts(e) {
        if (picking || reviewing || !host.isConnected || !host.getClientRects().length || !e.altKey || e.repeat || busy) return;
        const row = selected();
        if (!row || !["KeyR", "KeyP", "KeyN"].includes(e.code)) return;
        e.preventDefault();
        if (e.code === "KeyR") recorder.active ? recorder.stop() : startRecording();
        if (e.code === "KeyP" && !recorder.active && row.voice) preview(row);
        if (e.code === "KeyN" && !recorder.active) {
            const peer = nextFriend(false);
            if (peer) { stopAudio(); current = peer; reveal = true; draw(); }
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
        const done = button("保存名单", async () => {
            const old = new Map(task.rows.map(r => [r.peer, r]));
            task.rows = friends.filter(f => chosen.has(contactKey(f))).map(f => old.get(f.peer) || {
                peer: f.peer, name: f.name, text: "", state: "待发送", priority: false, merge: false,
            });
            picking = false;
            changed(); await perform("list");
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
            muted("仅添加好友，自动去重。已有名单中的群聊会被忽略。取消勾选会从本任务移除该人的内容。"),
            search, listId, area, line(done, button("取消", () => { picking = false; draw(); })));
    }

    function rosterGroups() {
        const contacts = new Map(state().contacts.filter(c => c.kind === "friend").map(c => [c.peer, c]));
        const rows = task.rows.filter(r => !filter || (filter === "missing" ? !r.voice : filter === "priority" ? r.priority
            : filter === "error" ? ["失败", "结果未知", "已截止", "已停止"].includes(r.state) : r.state === filter));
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

    function person(row, editing) {
        if (!row) return muted("点击「选择好友」建立名单，再逐个录制或按 QQ 号批量导入。");
        const card = el("div", { class: "qqb-card" },
            el("strong", {}, row.name + " · " + row.peer),
            muted(row.voice ? row.voice + " · " + row.duration + " 秒" : "还没有录音"));
        if (recorder.active) {
            card.append(line(el("strong", { class: "qqg-time" }, seconds + " / 58 秒"),
                button("停止并保存", () => recorder.stop(), "primary"), button("放弃", () => recorder.cancel())));
        } else {
            card.append(line(editing && button(row.voice ? "重录" : "开始录音", startRecording, "primary"),
                editing && button("导入录音", () => perform("voice", { peer: row.peer })),
                row.voice && button("试听", () => preview(row)), row.voice && button("停止试听", stopAudio)));
        }
        if (!editing) {
            card.append(muted([row.priority ? "优先" : "普通", row.merge ? "合并卡片" : "逐条", row.image, row.state, row.detail].filter(Boolean).join(" · ")),
                el("div", { style: "white-space:pre-wrap;overflow-wrap:anywhere" }, row.text));
            return card;
        }
        card.append(muted("Alt + R 开始或停止 · Alt + P 试听 · Alt + N 下一位。保存后自动跳到下一位缺录音的好友。"),
            line(check("优先发送", row.priority, v => { row.priority = v; changed(); draw(); }),
                check("合并为卡片", row.merge, v => { row.merge = v; changed(); draw(); })),
            el("textarea", { class: "qqb-textarea", style: "min-height:76px", value: row.text,
                placeholder: "这位好友的专属文字（选填）", onInput: e => { row.text = e.target.value; changed(); } }),
            line(button(row.image ? "更换图片" : "加图片", () => perform("image", { peer: row.peer })),
                row.image && button("移除图片", () => perform("removeImage", { peer: row.peer })), row.image || ""),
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
                nodes.push(el("button", { type: "button", class: "qqb-cat-header qqg-group",
                    "aria-expanded": open, onClick: () => {
                        if (open) rosterOpen.delete(group.key); else rosterOpen.add(group.key);
                        populate();
                    } },
                    el("span", { class: "qqb-cat-arrow" }, open ? "▾" : "▸"),
                    el("span", { class: "qqg-group-name", title: group.label }, group.label),
                    el("span", { class: "qqb-cat-count" }, (editing ? "已录 " : "已受理 ") + done + "/" + group.rows.length)));
                if (!open) continue;
                for (const r of group.rows) {
                    nodes.push(el("button", { type: "button", class: "qqg-person" + (current === r.peer ? " selected" : ""),
                        onClick: () => { stopAudio(); current = r.peer; draw(); } },
                        el("span", {}, (r.priority ? "★ " : "") + r.name, el("small", {}, r.peer)),
                        el("span", {}, editing ? (r.voice ? r.duration + " 秒" : "待录") : r.state)));
                }
            }
            const top = list.scrollTop;
            list.replaceChildren(...(nodes.length ? nodes : [muted("没有符合筛选条件的好友。")]));
            list.scrollTop = top;
        }
        const filters = el("select", { class: "qqb-select", onChange: e => { filter = e.target.value; populate(); } },
            ...[["", "全部"], ["priority", "优先"], ...(editing ? [["missing", "缺录音"]] :
                [["待发送", "待发送"], ["已受理", "已受理"], ["error", "失败 / 未知 / 未发"]])].map(([k, title]) => option(k, title, filter === k)));
        populate();
        return el("div", { class: "qqg-grid" },
            el("div", { class: "qqb-card" }, search, filters, list), person(selected(), editing));
    }

    function progress() {
        const rows = task.rows, settings = state().settings;
        const count = status => rows.filter(r => r.state === status).length;
        const waiting = count("待发送") + count("发送中");
        const remaining = rows.filter(r => r.state === "待发送").reduce((n, r) =>
            n + (r.merge ? 1 : 1 + Number(Boolean(r.image)) + Number(Boolean(r.text)) - r.next), 0);
        const seconds = Math.round(Math.max(0, remaining - 1) * (settings.minDelaySec + settings.maxDelaySec) / 2);
        const editing = task.status === "draft";
        const start = editing ? new Date(task.date + "T" + task.start) : new Date(task.from);
        const cutoff = editing ? new Date(task.date + "T" + task.end) : new Date(task.until);
        if (editing && task.end < task.start) cutoff.setDate(cutoff.getDate() + 1);
        const eta = Math.max(+start, Date.now(), task.nextAt || 0) + seconds * 1000;
        const ready = rows.filter(r => r.voice).length;
        return el("div", { class: "qqb-card" },
            el("strong", {}, editing ? "已备好录音 " + ready + " / " + rows.length + " · 缺 " + (rows.length - ready) + " 份"
                : "已受理 " + count("已受理") + " · 剩余 " + waiting + " · 失败 " + count("失败") + " · 结果未知 " + count("结果未知")
                    + " · 未发 " + (count("已截止") + count("已停止"))),
            el("progress", { max: Math.max(rows.length, 1), value: editing ? ready : rows.length - waiting, style: "width:100%;accent-color:var(--qqb-accent)" }),
            muted("优先 " + rows.filter(r => r.priority).length + " 人 · 剩余 " + remaining + " 条 · 仅间隔约 " + Math.ceil(seconds / 60) + " 分钟，另需上传和处理时间。"
                + ((task.status === "armed" || reviewing) && waiting ? "按平均间隔估算约 " + clock(eta) + " 完成。" : "")),
            waiting > 0 && eta >= cutoff && muted("按当前间隔可能超时，截止后停止新增发送。"));
    }

    function review() {
        const rows = [...task.rows].sort((a, b) => Number(b.priority) - Number(a.priority));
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
        const top = line(el("select", { class: "qqb-select", disabled: rec, style: "flex:1;min-width:160px",
            onChange: e => perform("list", { id: e.target.value }) },
            ...tasks.map(t => option(t.id, t.name + " · " + t.date + " · " + statuses[t.status], t.id === task?.id))),
            button("新建祝福", () => perform("create"), "primary", rec), button("重新载入", () => { if (!dirty || window.confirm("放弃尚未保存的更改并重新载入？")) perform("reload"); }, "", rec));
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
                line(button("选择好友", () => { picking = true; draw(); }, "primary"),
                    button("导入文件夹", () => perform("folder")), button("批量选录音", () => perform("bulk")),
                    button("导出文案表", () => perform("export")), button("导入文案表", () => perform("copy"))),
                muted("录音按 123456789_备注.mp3 或 123456789.wav 匹配名单，不覆盖已有录音。文案表含姓名和 QQ 号，仅保存在本机。")));
        } else {
            host.append(line(el("strong", {}, statuses[task.status] + " · " + task.date + " " + task.start + " 至 " + (task.end < task.start ? "次日 " : "") + task.end),
                task.status === "armed" && button("暂停", () => perform("pause")),
                task.status === "paused" && button("继续未发部分", () => perform("resume"), "primary"),
                ["armed", "paused"].includes(task.status) && task.rows.every(r => !r.next && r.state === "待发送") && button("撤回排期并编辑", () => perform("edit")),
                ["armed", "paused"].includes(task.status) && button("终止任务", () => perform("stop"), "danger")));
        }
        if (task.note) host.append(muted(task.note));
        if (issues.length) host.append(el("div", { class: "qqg-issues" }, issues.join("\n")));
        host.append(progress());
        if (editing) host.append(line(button("保存草稿", () => perform("saveDraft")),
            button("检查名单和录音", () => perform("check")), button("核对并排期", () => perform("review"), "primary")));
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

    const poll = setInterval(async () => {
        if (!host.isConnected) { stopAudio(); recorder.cancel(); return; }
        if (busy || !["armed", "paused"].includes(task?.status) || !host.getClientRects().length) return;
        const before = task;
        try {
            const updateInfo = await call("list");
            if (before === task && !busy && task.revision !== updateInfo.task?.revision) {
                const focused = host.querySelector(".qqg-grid input:focus");
                update(updateInfo); draw();
                if (focused) host.querySelector(".qqg-grid input")?.focus({ preventScroll: true });
            }
        } catch (err) { say(err.message); }
    }, 2000);
    window.addEventListener("keydown", shortcuts);
    const cleanup = () => { stopAudio(); flush().catch(() => {}); };
    window.addEventListener("pagehide", cleanup, { once: true });
    perform("list");
    return { host, account, leave() {
        clearInterval(poll);
        window.removeEventListener("keydown", shortcuts);
        window.removeEventListener("pagehide", cleanup);
        recorder.dispose(); cleanup();
    } };
}
