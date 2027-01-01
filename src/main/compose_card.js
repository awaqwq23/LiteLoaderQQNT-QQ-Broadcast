"use strict";
const { randomBytes } = require("node:crypto");
const files = require("./attachments");

// QQ's native merge references real message IDs. Never infer an ID from the latest message.
async function sendToSelf(bridge, uid, element, canSend, timeoutMs = 60000) {
    const tag = randomBytes(8).readBigUInt64BE() & 0x7fffffffffffffffn;
    const peer = { chatType: 1, peerUid: uid, guildId: String(tag) };
    const interceptor = globalThis.IpcInterceptor;
    if (!interceptor?.onIpcSendEvents) throw new Error("无法监听 QQ 消息回执。");
    let notify;
    const completed = new Promise(resolve => { notify = resolve; });
    let ackId = "";
    const pending = new Map();
    const unsubscribe = interceptor.onIpcSendEvents("nodeIKernelMsgListener/onMsgInfoListUpdate", (...args) => {
        const payload = args[2]?.payload ?? args[1]?.payload;
        const records = Array.isArray(payload) ? payload : payload?.msgList;
        if (!Array.isArray(records)) return;
        for (const record of records) {
            const id = String(record?.msgId || "");
            if (!/^[1-9]\d*$/.test(id) || record.peerUid !== uid || record.senderUid !== uid
                || ![0, 2].includes(record.sendStatus)) continue;
            if (String(record.guildId) === peer.guildId || id === ackId) notify(record);
            else if (!ackId) pending.set(id, record);
        }
    });
    let timer;
    try {
        if (!canSend()) throw new Error("已停止或登录账号已变更。");
        const ack = await bridge.invokeNt("nodeIKernelMsgService/sendMsg",
            [{ msgId: "0", peer, msgElements: [element], msgAttributeInfos: new Map() }, null],
            { timeoutMs });
        if (ack?.result !== 0) throw new Error(ack?.errMsg || "未收到 QQ 本人会话的受理回执。");
        ackId = String(ack.msgId || "");
        if (pending.has(ackId)) notify(pending.get(ackId));
        timer = setTimeout(() => notify(null), timeoutMs);
        const record = await completed;
        if (!record) throw new Error("本人会话回执超时，请检查本人聊天记录，勿重复提交。");
        if (record.sendStatus !== 2 || (ackId && ackId !== "0" && ackId !== String(record.msgId))) {
            throw new Error("本人会话上传失败或消息 ID 不一致。");
        }
        return String(record.msgId);
    } finally {
        clearTimeout(timer);
        unsubscribe();
    }
}

async function composeCard(bridge, run, canSend) {
    let { auth } = await bridge.probeMainWindowStore();
    if (!auth?.uin && bridge.sessionUid && await bridge.verifySessionAccount() === run.account) auth = bridge.getAuth();
    if (auth?.uin !== run.account || !auth.uid?.startsWith("u_")) throw new Error("无法核实当前 QQ 本人会话。");
    const active = () => canSend() && bridge.getAuth().uid === auth.uid;
    const msgInfos = [];
    for (const message of run.messages) {
        if (!active()) throw new Error("已停止或登录账号已变更。");
        try {
            const element = typeof message === "string" ? bridge.textElement(message) : await files.element(message, bridge);
            const msgId = await sendToSelf(bridge, auth.uid, element, active);
            if (msgInfos.some(m => m.msgId === msgId)) throw new Error("收到重复的消息 ID。");
            msgInfos.push({ msgId, senderShowName: auth.nickName || auth.uin });
        } catch (err) {
            throw new Error("第 " + (msgInfos.length + 1) + " 条准备失败。" + err.message);
        }
    }
    return { type: "forward", srcContact: { chatType: 1, peerUid: auth.uid, guildId: "" }, msgInfos };
}

module.exports = { composeCard, sendToSelf };
