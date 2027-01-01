"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { Greetings, planImport, timeWindow } = require("../src/main/greetings");
const { BroadcastScheduler } = require("../src/main/scheduler");
const { describe } = require("../src/main/attachments");

test("one-time personal greetings preserve recipient bindings, recover conservatively and respect the deadline", async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qq-greetings-"));
    t.after(async () => { delete globalThis.__qqVoiceV1; await fs.rm(directory, { recursive: true, force: true }); });
    globalThis.__qqVoiceV1 = { prepare: async () => {} };
    const range = { date: "2028-05-16", start: "23:50", end: "00:10" };
    const { from, until } = timeWindow(range);
    assert.equal(until - from, 1200000);
    assert.throws(() => timeWindow({ ...range, end: range.start }));
    const contacts = ["10001", "10002", "10003", "10004"].map(peer => ({ peer, uid: "u_" + peer, name: "同名", kind: "friend" }));
    const account = "88888", sent = [];
    let now = from - 500, live = account;
    const store = { getContacts: () => ({ contacts }), getSettings: () => ({ minDelaySec: 0, maxDelaySec: 0, stopOnUncertain: true }) };
    const scheduler = new BroadcastScheduler({ store, getActiveAccount: () => account,
        sendMessage: async (kind, peer, part, uid, active) => {
            assert.equal(kind, "friend");
            assert.equal(uid, "u_" + peer);
            assert.ok(active());
            sent.push([peer, typeof part === "string" ? part : path.basename(part.path)]);
            if (sent.length === 1) g.change(task, "pause"); // While the first receipt is in flight.
            return "mock";
        } });
    const config = { directory, store, scheduler, account: () => account, liveAccount: async () => live, now: () => now };
    let g = new Greetings(config);
    const task = g.create(account);
    assert.deepEqual(task.pace, { min: 3, max: 8 });
    g.setPace(task, { min: 2, max: 2 });
    g.edit(task, { ...range, rows: contacts.map((c, i) => ({ ...c, text: i === 1 ? "优先" : "", priority: i === 1 })) });
    assert.equal((await g.arm(task, () => true)).length, 4);
    const plan = planImport(["10001_一.wav", "10002.wav", "10002_另一版.mp3", "99999.aac", "未知.webm"], task.rows);
    assert.equal(plan.matches.length, 1);
    assert.equal(plan.issues.length, 3);
    for (const row of task.rows) {
        const input = path.join(directory, row.peer + ".amr");
        await fs.writeFile(input, "mock");
        row.voice = await describe(input, "voice");
    }
    await g.arm(task, async () => false);
    assert.equal(task.status, "draft");
    assert.deepEqual(await g.arm(task, async () => true), []);
    await g.tick();
    now = from; live = "99999";
    await g.tick();
    assert.equal(sent.length, 0);
    live = account;
    await g.tick();
    assert.equal(task.status, "paused");
    await g.tick();
    assert.deepEqual(sent, [["10002", "优先"]]);
    g.change(task, "resume");
    g = new Greetings(config);
    await g.tick();
    assert.deepEqual(sent[1], ["10002", "10002.amr"]);
    const resumed = g.book(account)[0];
    assert.equal(resumed.nextAt, now + 2000);
    resumed.rows[0].state = "发送中";
    g.save(resumed);
    g = new Greetings(config);
    now += 2000;
    await g.tick();
    assert.equal(g.book(account)[0].rows[0].state, "结果未知");
    assert.deepEqual(sent[2], ["10003", "10003.amr"]);
    now = until;
    await g.tick();
    assert.equal(g.book(account)[0].rows[3].state, "已截止");
    now += 86400000;
    await g.tick();
    assert.equal(sent.length, 3);
    assert.equal(g.book("11111").length, 0);
});

test("repeatable trial leaves formal recipients intact and immediate runs leave unrecorded friends in the draft", async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qq-greetings-one-"));
    t.after(async () => { delete globalThis.__qqVoiceV1; await fs.rm(directory, { recursive: true, force: true }); });
    globalThis.__qqVoiceV1 = { prepare: async () => {} };
    const range = { date: "2028-05-16", start: "09:00", end: "10:00" };
    let now = timeWindow(range).from - 3600000;
    const account = "88888", sent = [];
    const contacts = ["10001", "10002"].map(peer => ({ peer, uid: "u_" + peer, name: "模拟好友", kind: "friend" }));
    const store = { getContacts: () => ({ contacts }), getSettings: () => ({ minDelaySec: 0, maxDelaySec: 0, stopOnUncertain: true }) };
    const scheduler = new BroadcastScheduler({ store, getActiveAccount: () => account,
        sendMessage: async (kind, peer, part, uid, active) => {
            assert.ok(active());
            sent.push([peer, path.basename(part.path)]);
            return "mock";
        } });
    const updates = [];
    const manager = new Greetings({ directory, store, scheduler, account: () => account, liveAccount: async () => account,
        now: () => now, onChange: (id, revision) => updates.push([id, revision]) });
    const task = manager.create(account);
    assert.throws(() => manager.setPace(task, { min: 4, max: 2 }));
    manager.setPace(task, { min: 2, max: 2 });
    const input = { ...range, rows: contacts };
    manager.edit(task, input);
    const recording = path.join(directory, "10001.amr");
    await fs.writeFile(recording, "mock");
    task.rows[0].voice = await describe(recording, "voice");

    await manager.sendOne(task, "10001", async () => false);
    assert.deepEqual(sent, []);
    assert.equal(task.status, "draft");
    assert.equal(task.rows[0].state, "待发送");
    const original = JSON.stringify(task);
    await manager.sendOne(task, "10001", async () => true);
    await manager.sendOne(task, "10001", async () => true);
    assert.deepEqual(sent, [["10001", "10001.amr"], ["10001", "10001.amr"]]);
    assert.equal(JSON.stringify(task), original);
    sent.length = 0;
    await manager.arm(task, rows => {
        assert.deepEqual(rows.map(r => r.peer), ["10001"]);
        return true;
    }, true);
    await manager.tick();
    assert.equal(task.status, "draft");
    assert.equal(task.rows[0].state, "已受理");
    assert.equal(task.rows[1].state, "待发送");
    assert.deepEqual(sent, [["10001", "10001.amr"]]);

    const remaining = path.join(directory, "10002.amr");
    await fs.writeFile(remaining, "mock");
    task.rows[1].voice = await describe(remaining, "voice");
    manager.edit(task, { ...input, rows: [] });
    manager.edit(task, input);
    assert.equal(task.rows[0].state, "已受理");
    assert.equal(task.rows[1].voice.path, remaining);
    await manager.arm(task, async () => true, true);
    now += 1000;
    await manager.tick();
    assert.equal(sent.length, 1, "formal delivery still observes the previous recipient's interval");
    now += 1000;
    await manager.tick();
    assert.deepEqual(sent, [["10001", "10001.amr"], ["10002", "10002.amr"]]);
    assert.ok(task.rows.every(row => row.state === "已受理"));
    assert.equal(task.status, "done");
    assert.deepEqual(updates.at(-1), [task.id, task.revision]);
    const other = manager.create(account);
    manager.edit(other, { ...range, rows: [contacts[0]] });
    other.rows[0].voice = task.rows[0].voice;
    const gate = manager.nextAt;
    await manager.sendOne(other, "10001", () => true);
    assert.equal(sent.length, 3);
    assert.equal(manager.nextAt, gate);
    assert.equal(other.rows[0].state, "待发送");
});

test("greetings wait for each receipt but only pace different friends", async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), "qq-greetings-pace-"));
    t.after(async () => { delete globalThis.__qqVoiceV1; await fs.rm(directory, { recursive: true, force: true }); });
    globalThis.__qqVoiceV1 = { prepare: async () => {} };
    const account = "88888", calls = [];
    const contacts = ["10001", "10002"].map(peer => ({ peer, uid: "u_" + peer, kind: "friend" }));
    const store = { getContacts: () => ({ contacts }), getSettings: () => ({ minDelaySec: 80, maxDelaySec: 90 }) };
    let now = Date.now();
    const scheduler = new BroadcastScheduler({ store, getActiveAccount: () => account,
        sendMessage: async (_, peer, part) => {
            calls.push([peer, part.type || "text", now]);
            await Promise.resolve();
            now += 100;
            return "mock";
        } });
    const g = new Greetings({ directory, store, scheduler, account: () => account, liveAccount: async () => account, now: () => now });
    const task = g.create(account);
    g.edit(task, { ...task, rows: contacts.map(c => ({ ...c, text: "祝福" })) });
    g.setPace(task, { min: 2.5, max: 2.5 });
    const recording = path.join(directory, "voice.amr");
    await fs.writeFile(recording, "mock");
    for (const row of task.rows) row.voice = await describe(recording, "voice");
    const start = now;
    await g.arm(task, () => true, true);
    await g.tick();
    assert.deepEqual(calls, [["10001", "text", start], ["10001", "voice", start + 100]]);
    assert.equal(task.nextAt, start + 2700);
    now += 2499;
    await g.tick();
    assert.equal(calls.length, 2);
    now++;
    await g.tick();
    assert.deepEqual(calls.slice(2), [["10002", "text", start + 2700], ["10002", "voice", start + 2800]]);
    assert.equal(task.status, "done");
});
