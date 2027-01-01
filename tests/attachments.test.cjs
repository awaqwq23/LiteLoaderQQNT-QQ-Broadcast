"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs/promises");
const os = require("node:os");
const { BroadcastStore, pyWeekday } = require("../src/main/store");
const { BroadcastScheduler } = require("../src/main/scheduler");
const files = require("../src/main/attachments");

test("file grants, draft import, scheduled delivery and changed attachments", async t => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qq-file-test-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const sender = {}, account = "10001";
    const storePath = path.join(dir, "store.json");
    const store = new BroadcastStore(storePath);
    const friend = { kind: "friend", peer: "12345", uid: "u_example" };
    const group = { kind: "group", peer: "23456" };
    const list = store.saveList(account, "test", [friend, group]);
    const file = path.join(dir, "通知.txt");
    await fs.writeFile(file, "test");
    const json = path.join(dir, "draft.json");
    const now = new Date(2026, 1, 5, 10, 15);
    const schedule = { clock: "10:15", days: [pyWeekday(now)] };
    await fs.writeFile(json, JSON.stringify({ version: 1, listId: list.id, schedule,
        text: "通知", attachments: [{ type: "file", path: file }] }));
    const draft = await files.readDraft(json, account, [list], []);
    assert.deepEqual(draft.keys, ["friend:12345", "group:23456"]);
    const choice = files.grant(sender, account, draft.attachments[0]);
    await assert.rejects(files.collect({}, account, [], [choice]), /失效/);
    await assert.rejects(files.collect(sender, account, [], [{ ...choice, type: "voice" }]), /语音助手/);
    const messages = await files.collect(sender, account, [draft.text], [{ ...choice, path: json }]);
    assert.equal(messages[1].path, file);
    store.saveTask(account, { ...draft.schedule, listId: list.id, messages });
    const restored = new BroadcastStore(storePath);
    restored.updateSettings({ minDelaySec: 0, maxDelaySec: 0 });
    const [run] = restored.collectDueRuns(account, now);
    const captured = [];
    const scheduler = new BroadcastScheduler({
        store: restored, getActiveAccount: () => account,
        sendMessage: async (kind, peer, m) => {
            captured.push([kind, peer, typeof m === "string" ? m : (await files.element(m)).elementType]);
            return "simulated";
        },
    });
    await scheduler._deliverRun(account, run.id);
    assert.deepEqual(captured, [["friend", "12345", "通知"], ["friend", "12345", 3],
        ["group", "23456", "通知"], ["group", "23456", 3]]);
    assert.equal(restored.getHistory(account)[0].accepted, 4);
    await fs.writeFile(file, "changed");
    await assert.rejects(files.element(messages[1]), /已变更/);
});

test("picture payload and native forwarding use the selected account, source and order", async t => {
    const records = require("../src/main/chat_records");
    const vm = require("node:vm");
    const account = "10001", sender = {};
    const windowFor = uin => ({ webContents: { executeJavaScript: script => {
        const curMsgs = ["12", "11"].map(msgId => ({ msgId, chatType: 2, peerUid: "23456", msgTime: Number(msgId),
            sendNickName: "Test " + msgId, elements: [{ textElement: { content: "private preview" } }] }));
        const state = { common_Auth: { authData: { uin } }, aio_chatMsgArea: { msgListRef: { curMsgs } } };
        const app = { __vue_app__: { config: { globalProperties: { $store: { state } } } } };
        return vm.runInNewContext(script, { document: { getElementById: () => app, querySelectorAll: () => [] } });
    } } });
    assert.deepEqual(await records.loadChats(sender, account, [windowFor("20002")]), []);
    const [chat] = await records.loadChats(sender, account, [windowFor(account)]);
    assert.throws(() => records.selection(sender, "20002", chat.token, [0]), /失效/);
    const card = records.selection(sender, account, chat.token, [1, 0]);
    const grant = files.grant(sender, account, card);
    const [approved] = await files.collect(sender, account, [], [{ ...grant, msgInfos: [] }]);
    assert.deepEqual(approved.msgInfos.map(m => m.msgId), ["11", "12"]);
    assert.ok(!JSON.stringify(approved).includes("private preview"));

    const Module = require("node:module");
    const load = Module._load;
    let bridge;
    try {
        Module._load = function (name, ...args) { return name === "electron" ? {} : load.call(this, name, ...args); };
        const { NtBridge } = require("../src/main/nt_bridge");
        bridge = new NtBridge();
    } finally { Module._load = load; }
    // This QQ build can expose session identity to the main process without a renderer auth store.
    bridge.sessionUid = "u_self";
    bridge.auth = { uid: "u_self", uin: account };
    bridge.getChatWindows = () => [windowFor("")];
    bridge.fetchUserDetailMap = async () => new Map([["u_self", { uid: "u_self", uin: account }]]);
    const verify = () => bridge.verifySessionAccount();
    assert.equal((await records.loadChats({}, account, bridge.getChatWindows(), verify)).length, 1);
    bridge.fetchUserDetailMap = async () => {
        bridge.sessionUid = "u_another";
        return new Map([["u_self", { uid: "u_self", uin: account }]]);
    };
    assert.equal(await verify(), "");
    assert.deepEqual(await records.loadChats({}, account, bridge.getChatWindows(), verify), []);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qq-picture-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const input = path.join(dir, "image.gif");
    await fs.writeFile(input, Buffer.from("R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==", "base64"));
    const calls = [];
    bridge.invokeNt = async (cmd, [payload]) => {
        if (cmd.endsWith("/copyFileWithDelExifInfo")) return { newPath: payload.sourcePath, md5: "abc" };
        if (cmd === "getImageSizeFromPath") return { width: 1, height: 1 };
        if (cmd === "getFileType") return { ext: "gif" };
        calls.push({ cmd, payload });
        return { result: 0 };
    };
    const image = await files.describe(input, "image");
    const store = new BroadcastStore(path.join(dir, "test.json"));
    const run = store.enqueue(account, "delivery", [{ peer: "12345", kind: "friend" }], [image, approved]);
    assert.equal(run.items.length, 2);
    const pic = await files.element(run.messages[0], bridge);
    assert.equal(pic.elementType, 2);
    assert.equal(pic.picElement.picType, 2000);
    assert.equal((await files.element({ ...image, type: "file" })).elementType, 3);
    await bridge.sendElement("friend", "12345", run.messages[1], "u_test");
    assert.equal(calls[0].cmd, "nodeIKernelMsgService/multiForwardMsgWithComment");
    assert.equal(calls[0].payload.srcContact.peerUid, "23456");
    assert.equal(calls[0].payload.dstContact.peerUid, "u_test");
    await bridge.sendElement("group", "34567", records.selection(sender, account, chat.token, [0]));
    assert.equal(calls[1].cmd, "nodeIKernelMsgService/forwardMsgWithComment");
    assert.deepEqual(calls[1].payload.msgIds, ["11"]);
    assert.equal(calls[1].payload.dstContacts[0].peerUid, "34567");
    bridge.invokeNt = async cmd => { calls.push({ cmd }); return { result: 1 }; };
    await assert.rejects(bridge.sendElement("group", "34567", card), /错误码/);
    assert.equal(calls.length, 3);
});

test("one ordered self upload per merged run, never fan out missing or unrelated receipts", async t => {
    const { composeCard, sendToSelf } = require("../src/main/compose_card");
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "qq-merge-"));
    t.after(() => {
        delete globalThis.IpcInterceptor;
        delete globalThis.__qqVoiceV1;
        return fs.rm(dir, { recursive: true, force: true });
    });
    const sender = {}, account = "12345", uid = "u_self";
    const input = path.join(dir, "test.dat");
    await fs.writeFile(input, "sample");
    const json = path.join(dir, "draft.json");
    await fs.writeFile(json, JSON.stringify({ version: 1, merge: true, parts: [
        "头", { type: "image", path: input }, "尾", { type: "voice", path: input }, { type: "file", path: input },
    ] }));
    globalThis.__qqVoiceV1 = { prepare: async () => ({ elementType: 4 }) };
    const draft = await files.readDraft(json, account, [], []);
    const grants = draft.attachments.map(f => files.grant(sender, account, f));
    const parts = draft.order.map(i => typeof i === "string" ? i : grants[i]);
    const messages = await files.collectParts(sender, account, parts);
    const storePath = path.join(dir, "store.json");
    const store = new BroadcastStore(storePath);
    const members = [{ kind: "friend", peer: "12456" }, { kind: "group", peer: "23456" }];
    const list = store.saveList(account, "test", members);
    const now = new Date(2027, 0, 3, 12, 30);
    store.saveTask(account, { listId: list.id, merge: draft.merge, messages, days: [pyWeekday(now)], clock: "12:30" });
    const restored = new BroadcastStore(storePath);
    restored.updateSettings({ minDelaySec: 0, maxDelaySec: 0 });
    const [run] = restored.collectDueRuns(account, now);
    assert.equal(run.items.length, 2);
    const uploaded = [], sent = [];
    let listener;
    globalThis.IpcInterceptor = {
        onIpcSendEvents(event, fn) {
            assert.equal(event, "nodeIKernelMsgListener/onMsgInfoListUpdate");
            listener = fn;
            return () => { listener = null; };
        },
    };
    const auth = { uin: account, uid, nickName: "Test" };
    const bridge = {
        probeMainWindowStore: async () => ({ auth }), getAuth: () => auth,
        textElement: content => ({ elementType: 1, content }),
        preparePicture: async () => ({ elementType: 2 }),
        async invokeNt(cmd, [{ peer, msgElements }]) {
            assert.equal(cmd, "nodeIKernelMsgService/sendMsg");
            assert.equal(peer.peerUid, uid);
            uploaded.push(msgElements[0].content || msgElements[0].elementType);
            const record = { ...peer, senderUid: uid, sendStatus: 2, msgId: String(uploaded.length) };
            listener(null, null, { payload: { msgList: [
                { ...record, guildId: "another", msgId: "99" }, record,
            ] } });
            return { result: 0 };
        },
    };
    const scheduler = new BroadcastScheduler({
        store: restored, getActiveAccount: () => account,
        prepareCard: (r, canSend) => composeCard(bridge, r, canSend),
        sendMessage: async (kind, peer, m) => { sent.push(m.msgInfos.map(row => row.msgId)); return "mock"; },
    });
    await scheduler._deliverRun(account, run.id);
    assert.deepEqual(uploaded, ["头", 2, "尾", 4, 3]);
    assert.deepEqual(sent, Array(2).fill(["1", "2", "3", "4", "5"]));
    assert.equal(listener, null);
    bridge.invokeNt = async () => ({ result: 0 });
    await assert.rejects(sendToSelf(bridge, uid, {}, () => true, 5), /超时/);
    assert.equal(listener, null);
    bridge.invokeNt = async () => ({ result: 1 });
    const failed = restored.enqueue(account, "failure", members, messages, null, true);
    await scheduler._deliverRun(account, failed.id);
    assert.ok(failed.items.every(i => i.state === "已跳过"));
    assert.equal(sent.length, 2);
    assert.equal(listener, null);
});
