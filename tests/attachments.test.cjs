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
