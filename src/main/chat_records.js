"use strict";
const { randomUUID } = require("node:crypto");

// Runs on demand in a QQ chat window. Never request additional history from the server.
function currentChat() {
    const app = (document.getElementById("app") || window.app)?.__vue_app__;
    const props = app?.config?.globalProperties;
    const roots = [props?.$store?.state, props?.$pinia?.state?.value].filter(Boolean);
    const accounts = new Set();
    for (const state of roots) {
        for (const auth of [state.common_Auth?.authData, state.common_Login?.authData, state.common_Auth,
            state.auth?.authData, state.user?.selfInfo]) {
            if (/^[1-9][0-9]{4,14}$/.test(auth?.uin)) accounts.add(String(auth.uin));
        }
    }
    const account = accounts.size > 1 ? "conflict" : [...accounts][0] || "";
    const messages = new Map();
    function add(value) {
        const record = value?.msgRecord || value?.msg?.msgRecord || value?.msg || value;
        if (!Array.isArray(record?.elements) || !record.msgId || !record.peerUid) return;
        const id = String(record.msgId), chatType = Number(record.chatType);
        if (!/^[1-9]\d*$/.test(id) || ![1, 2].includes(chatType)) return;
        const summary = record.elements.map(e => {
            if (!e) return "";
            if (e.textElement) return e.textElement.content;
            if (e.picElement) return "[图片]";
            if (e.fileElement) return "[文件] " + e.fileElement.fileName;
            if (e.pttElement) return "[语音]";
            if (e.videoElement) return "[视频]";
            if (e.multiForwardMsgElement) return "[聊天记录]";
            if (e.arkElement) return e.arkElement.bytesData?.includes?.("com.tencent.multimsg") ? "[聊天记录]" : "[卡片]";
            if (e.faceElement) return "[表情]";
            return "";
        }).join("").trim().slice(0, 160);

        messages.set(id, {
            msgId: id, senderShowName: String(record.sendMemberName || record.sendNickName || record.senderUin || "QQ 用户"),
            time: Number(record.msgTime) || 0, summary: summary || "[其他消息]", chatType,
            peerUid: String(record.peerUid), peerName: String(record.peerName || record.peerUin || record.peerUid),
        });
    }
    for (const state of roots) {
        const area = state.aio_chatMsgArea;
        const ref = area?.msgListRef;
        for (const raw of [ref?.curMsgs, ref?.value?.curMsgs, area?.curMsgs]) {
            const list = raw?.value ?? raw;
            if (Array.isArray(list) || list instanceof Map) {
                for (const item of list.values()) add(item);
            }
        }
    }
    for (const el of document.querySelectorAll(".ml-item[id], .ml-item .message, .ml-list .message, .ml-item .message-container")) {
        const instances = el.__VUE__;
        if (instances?.[Symbol.iterator]) for (const vm of instances) add(vm?.props);
        else add(instances?.props);
        let vm = el.__vueParentComponent || el.__vnode?.component;
        for (let i = 0; vm && i < 9; i++, vm = vm.parent) add(vm.props);
    }
    return { account, messages: [...messages.values()].sort((a, b) => a.time - b.time) };
}

// Only IDs and names selected from this window's snapshot may enter a task.
const snapshots = new WeakMap();
async function loadChats(sender, account, windows, verifyAccount) {
    const groups = new Map();
    let failed = 0, verified;
    for (const win of windows) {
        let snapshot;
        try { snapshot = await win.webContents.executeJavaScript("(" + currentChat.toString() + ")()"); }
        catch { failed++; continue; }
        if (!snapshot?.account && snapshot?.messages?.length && verifyAccount) {
            verified ??= await verifyAccount();
            if (verified === account) snapshot.account = account;
        }
        if (!snapshot || snapshot.account !== account) continue;
        for (const m of snapshot.messages) {
            const key = m.chatType + ":" + m.peerUid;
            if (!groups.has(key)) groups.set(key, {
                token: randomUUID(), account, title: (m.chatType === 2 ? "群聊 · " : "好友 · ") + m.peerName,
                srcContact: { chatType: m.chatType, peerUid: m.peerUid, guildId: "" }, rows: new Map(),
            });
            groups.get(key).rows.set(m.msgId, m);
        }
    }
    if (failed && failed === windows.length) throw new Error("QQ 会话读取失败，请重新打开目标聊天后刷新。");
    const chats = [...groups.values()].map(g => ({
        ...g, rows: [...g.rows.values()].sort((a, b) => a.time - b.time),
    }));
    snapshots.set(sender, chats.map(chat => ({
        ...chat, rows: chat.rows.map(({ msgId, senderShowName }) => ({ msgId, senderShowName })),
    })));
    return chats.map(({ token, title, rows }) => ({
        token, title, rows: rows.map(({ senderShowName, time, summary }) => ({ senderShowName, time, summary })),
    }));
}

function selection(sender, account, token, indices) {
    const chat = snapshots.get(sender)?.find(c => c.token === token && c.account === account);
    if (!chat || !Array.isArray(indices) || !indices.length || indices.some(i => !Number.isInteger(i) || !chat.rows[i])) {
        throw new Error("消息选择已失效，请重新选择聊天记录。");
    }
    const selected = new Set(indices);
    const msgInfos = chat.rows.filter((_, i) => selected.has(i)).map(({ msgId, senderShowName }) => ({ msgId, senderShowName }));
    return { type: "forward", title: chat.title, srcContact: chat.srcContact, msgInfos };
}

module.exports = { loadChats, selection };
