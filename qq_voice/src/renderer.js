const api = window.qq_voice;
const css = [
    ".qvoice{font:14px/1.6 system-ui,sans-serif;color:var(--text_primary,inherit);padding:18px;display:grid;gap:14px;text-align:left}",
    ".qvoice h2,.qvoice p{margin:0}.qvoice h2{font-size:17px}.qvoice p{opacity:.8}",
    ".qvoice section{padding:16px;border-radius:14px;background:var(--bg_white,rgba(128,128,128,.08));display:grid;gap:10px}",
    ".qvoice .row{display:flex;align-items:center;gap:8px;flex-wrap:wrap}",
    ".qvoice :is(select,button,input){background:transparent;color:inherit;border:1px solid #8886;padding:7px 10px;border-radius:7px;font:inherit;min-width:0}",
    ".qvoice input{flex:1}.qvoice button{cursor:pointer}.qvoice button:hover{border-color:#118779}",
    ".qvoice button.primary{color:white;background:#087568;border-color:transparent}.qvoice button:disabled{opacity:.52;cursor:default}",
    ".qvoice option{color:CanvasText;background:Canvas}.qvoice output{white-space:pre-wrap;overflow-wrap:anywhere}",
    ".qvoice-dialog{color:var(--text_primary,CanvasText);background:var(--bg_bottom_standard,Canvas);border:0;border-radius:16px;padding:0;max-height:90vh;width:min(520px,92vw);margin:auto}",
    ".qvoice-dialog::backdrop{background:#0005}.qvoice-dialog .qvoice{gap:10px}",
].join("\n");

function node(tag, text, className) {
    const element = document.createElement(tag);
    if (text) element.textContent = text;
    if (className) element.className = className;
    return element;
}

function select(options) {
    const el = node("select");
    for (const [value, title] of options) el.add(new Option(title, value));
    return el;
}

function panel(view, request, close) {
    const root = node("div", "", "qvoice");
    const output = node("output");
    output.setAttribute("aria-live", "polite");
    const head = node("div", "", "row");
    const title = node("h2", request ? "将这条语音另存为" : "QQ 语音助手");
    title.style.flex = "1";
    head.append(title);
    if (close) {
        const done = node("button", "关闭");
        done.onclick = close;
        head.append(done);
    }
    root.append(node("style", css), head);
    function action(name, fn, primary = false) {
        const button = node("button", name, primary ? "primary" : "");
        button.onclick = async () => {
            button.disabled = true;
            output.textContent = "正在处理…";
            try { output.textContent = await fn() || "已取消"; }
            catch (err) { output.textContent = err.message; }
            finally { button.disabled = false; }
        };
        return button;
    }

    if (!request) {
        const send = node("section");
        const filter = node("div", "", "row");
        const kind = select([["all", "全部"], ["friend", "好友"], ["group", "群聊"]]);
        const search = node("input");
        search.placeholder = "搜索昵称、备注或号码";
        const targets = node("select");
        targets.setAttribute("aria-label", "选择收件人");
        targets.style.width = "100%";
        let contacts = [], account;
        function fill() {
            targets.replaceChildren(new Option("请选择一个收件人", ""));
            contacts.forEach((c, i) => {
                if (kind.value !== "all" && c.kind !== kind.value) return;
                const text = (c.kind === "group" ? "群聊 · " : "好友 · ") + c.name + " (" + c.peer + ")";
                if (text.toLowerCase().includes(search.value.trim().toLowerCase())) targets.add(new Option(text, String(i)));
            });
        }
        async function load(refresh) {
            const result = await api.contacts(refresh);
            ({ account, contacts } = result);
            fill();
            return "账号 " + account + " · 已加载 " + contacts.length + " 个联系人和群聊";
        }
        kind.onchange = search.oninput = fill;
        filter.append(kind, search, action("刷新通讯录", () => load(true)));
        send.append(node("h2", "发送语音"), filter, targets,
            node("p", "支持 MP3、WAV、M4A、MP4、FLAC 等。单条最长 60 秒，发送前可核对对象与时长。"),
            action("选音频并确认发送", async () => {
                if (!targets.value) throw new Error("请先选择好友或群聊。");
                const { kind, peer } = contacts[Number(targets.value)];
                return api.send({ kind, peer, account });
            }, true));
        root.append(send);
        fill();
        load(false).then(text => { output.textContent = text; }).catch(err => { output.textContent = err.message; });
    }
    const save = node("section");
    const row = node("div", "", "row");
    const format = select([["mp4", "MP4 · 仅音频"], ["m4a", "M4A"], ["mp3", "MP3"], ["wav", "WAV"], ["silk", "SILK"]]);
    row.append(format, action(request ? "选择保存位置" : "选择本地语音并导出", async () => {
        const file = await api.export({ ...request, format: format.value });
        return file && "已保存到 " + file;
    }, true));
    if (!request) {
        save.append(node("h2", "导出聊天语音"),
            node("p", "先在聊天里播放，再按住 Shift 右键点击语音气泡。也可以从对应账号的 nt_qq / nt_data / Ptt 文件夹选择 .amr 文件。"),
            node("p", "在聊天窗口按 Ctrl + Alt + V 可打开本面板。"));
    } else if (!request.filePath && !request.md5) {
        save.append(node("p", "尚未读到缓存位置。请先播放语音再试，或手动选择缓存文件。"));
    }
    save.append(row);
    root.append(save, output);
    view.replaceChildren(root);
}

function popup(request) {
    if (document.querySelector(".qvoice-dialog")) return;
    const dialog = node("dialog", "", "qvoice-dialog");
    document.body.append(dialog);
    dialog.onclose = () => dialog.remove();
    panel(dialog, request, () => dialog.close());
    dialog.showModal();
}

function voiceRequest(target) {
    const row = target.closest(".ml-item[id]");
    const state = document.getElementById("app")?.__vue_app__?.config?.globalProperties?.$store?.state;
    const records = state?.aio_chatMsgArea?.msgListRef?.curMsgs;
    const item = records?.find?.(m => String(m.id ?? m.msgId) === row?.id);
    const candidates = [item, item?.msgRecord, item?.msg];
    for (const el of [target, target.closest(".message"), row]) {
        for (const instance of el?.__VUE__ || []) {
            candidates.push(instance.props?.msgRecord, instance.props?.element, instance.props);
        }
        let instance = el?.__vueParentComponent;
        for (let i = 0; instance && i < 8; i++, instance = instance.parent) {
            candidates.push(instance.props?.msgRecord, instance.props?.element, instance.props);
        }
    }
    for (const record of candidates) {
        const ptt = record?.pttElement || record?.elements?.find?.(e => e.pttElement)?.pttElement;
        if (ptt?.filePath || ptt?.md5HexStr) return {
            filePath: ptt.filePath, md5: ptt.md5HexStr, account: String(state?.common_Auth?.authData?.uin || ""),
        };
    }
}

document.addEventListener("contextmenu", event => {
    if (!event.shiftKey) return;
    const target = event.target.closest?.(".ptt-element");
    if (!target) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    popup({ fromChat: true, ...voiceRequest(target) });
}, true);

document.addEventListener("keydown", event => {
    if (event.ctrlKey && event.altKey && event.code === "KeyV" && document.querySelector(".chat-input-area")) {
        event.preventDefault();
        event.stopImmediatePropagation();
        popup();
    }
}, true);

export const onSettingWindowCreated = view => panel(view);
