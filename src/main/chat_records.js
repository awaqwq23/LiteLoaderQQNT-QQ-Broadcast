"use strict";
const { randomUUID } = require("node:crypto");

// Runs on demand in a QQ chat window. Never request additional history from the server.
function currentChat() {
    const app = (document.getElementById("app") || window.app)?.__vue_app__;
    const props = app?.config?.globalProperties;
    const state = props?.$store?.state;
    const account = String(state?.common_Auth?.authData?.uin || props?.$pinia?.state?.value?.common_Auth?.authData?.uin || "");
    const messages = new Map();
    function add(record) {
        if (!record?.elements?.length || !record.msgId || !record.peerUid) return;
        const id = String(record.msgId);
        if (!/^[1-9]\d*$/.test(id) || ![1, 2].includes(record.chatType)) return;
        const summary = record.elements.map(e => {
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
        if (!summary) return;
        messages.set(id, {
            msgId: id, senderShowName: String(record.sendMemberName || record.sendNickName || record.senderUin || "QQ 用户"),
            time: Number(record.msgTime) || 0, summary, chatType: record.chatType,
            peerUid: String(record.peerUid), peerName: String(record.peerName || record.peerUin || record.peerUid),
        });
    }
    const list = state?.aio_chatMsgArea?.msgListRef?.curMsgs;
    if (Array.isArray(list)) {
        for (const m of list) add(m?.msgRecord || (m?.msg?.elements ? m.msg : m));
    }
    for (const el of document.querySelectorAll(".ml-item .message, .ml-list .message")) {
        for (const instance of el.__VUE__ || []) add(instance.props?.msgRecord);
        let vm = el.__vueParentComponent;
        for (let i = 0; vm && i < 6; i++, vm = vm.parent) add(vm.props?.msgRecord);
    }
    return { account, messages: [...messages.values()].sort((a, b) => a.time - b.time) };
}

// Only IDs and names selected from this window's snapshot may enter a task.
const snapshots = new WeakMap();
async function loadChats(sender, account, windows) {
    const groups = new Map();
    for (const win of windows) {
        let snapshot;
        try { snapshot = await win.webContents.executeJavaScript("(" + currentChat.toString() + ")()"); }
        catch { continue; }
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
