"use strict";

function randomDelayMs(minSec, maxSec) {
    const lo = Math.max(0, Number(minSec) || 0);
    const hi = Math.max(lo, Number(maxSec) || lo);
    if (hi <= 0) return 0;
    const sec = lo + Math.random() * (hi - lo);
    return Math.round(sec * 1000);
}

class BroadcastScheduler {
    constructor({ store, getActiveAccount, sendMessage, prepareCard, RejectedError, onStateChanged, tickMs = 15000 }) {
        this.store = store;
        this.getActiveAccount = getActiveAccount;
        this.sendMessage = sendMessage;
        this.prepareCard = prepareCard;
        this.RejectedError = RejectedError;
        this.onStateChanged = onStateChanged || (() => {});
        this.tickMs = tickMs;
        this._queue = []; // [{ account, runId }]
        this._running = false;
        this._stoppedRuns = new Set();
        this._sleepCancel = null;
        this._timer = null;
        this._activeRun = null; // { account, runId, waitingDelayMs }
    }

    start() {
        if (this._timer) return;
        this._timer = setInterval(() => {
            this.checkDueTasks().catch((err) => {
                console.error("[qq_broadcast] checkDueTasks error:", err?.message || err);
            });
        }, this.tickMs);
        // Also run an initial check shortly after startup
        setTimeout(() => {
            this.checkDueTasks().catch(() => {});
        }, 5000);
    }

    stop() {
        if (this._timer) {
            clearInterval(this._timer);
            this._timer = null;
        }
        if (this._sleepCancel) {
            this._sleepCancel();
            this._sleepCancel = null;
        }
    }

    getStatus() {
        return {
            running: this._running,
            activeRun: this._activeRun ? { ...this._activeRun } : null,
            queuedCount: this._queue.length,
        };
    }

    async checkDueTasks(now = new Date()) {
        const account = this.getActiveAccount();
        if (!account) return [];
        const created = this.store.collectDueRuns(account, now);
        for (const run of created) {
            this.scheduleRun(account, run.id);
        }
        if (created.length) {
            this.onStateChanged({ type: "due_triggered", account, runIds: created.map((r) => r.id) });
        }
        return created;
    }

    scheduleRun(account, runId) {
        const key = `${account}:${runId}`;
        if (this._stoppedRuns.has(key)) {
            this._stoppedRuns.delete(key);
        }
        if (!this._queue.some((q) => q.account === account && q.runId === runId)) {
            this._queue.push({ account, runId });
        }
        this._drain().catch((err) => {
            console.error("[qq_broadcast] drain error:", err?.message || err);
        });
    }

    stopRun(account, runId, reason = "用户手动停止该批次") {
        const key = `${account}:${runId}`;
        this._stoppedRuns.add(key);
        this._queue = this._queue.filter((q) => !(q.account === account && q.runId === Number(runId)));
        const skipped = this.store.skipPendingItems(account, runId, reason);
        if (this._activeRun && this._activeRun.account === account && this._activeRun.runId === Number(runId)) {
            if (this._sleepCancel) {
                this._sleepCancel();
                this._sleepCancel = null;
            }
        }
        this.onStateChanged({ type: "run_stopped", account, runId: Number(runId), skipped });
        return skipped;
    }

    _interruptibleSleep(ms) {
        if (ms <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            let done = false;
            const finish = () => {
                if (done) return;
                done = true;
                this._sleepCancel = null;
                resolve();
            };
            const timer = setTimeout(finish, ms);
            this._sleepCancel = () => {
                clearTimeout(timer);
                finish();
            };
        });
    }

    runWhenIdle(job) {
        return this._drain(job);
    }

    async _drain(job) {
        if (this._running) return;
        this._running = true;
        try {
            if (job) await job();
            while (this._queue.length > 0) {
                const { account, runId } = this._queue.shift();
                await this._deliverRun(account, runId);
            }
        } finally {
            this._running = false;
            const notify = !job || this._activeRun;
            this._activeRun = null;
            if (notify) this.onStateChanged({ type: "idle" });
        }
    }

    async _deliverRun(account, runId) {
        const key = `${account}:${runId}`;
        const run = this.store.getRun(account, runId);
        if (!run) return;

        this._activeRun = { account, runId };
        this.onStateChanged({ type: "run_started", account, runId });

        const canSend = () => !this._stoppedRuns.has(key) && String(this.getActiveAccount()) === String(account);
        let card;
        if (run.merge) {
            if (!run.items.some(i => i.state === "等待中")) return;
            try {
                if (!canSend()) throw new Error("当前账号已切换或批次已停止。");
                card = await this.prepareCard(run, canSend);
                if (card?.type !== "forward" || card.msgInfos?.length !== run.messages.length) {
                    throw new Error("缺少本人会话的完整回执。");
                }
            } catch (err) {
                this.store.skipPendingItems(account, runId, "未向收件人发送。" + err.message);
                this._stoppedRuns.delete(key);
                this.onStateChanged({ type: "run_finished", account, runId });
                return;
            }
        }

        let sentInThisRun = 0;

        while (true) {
            if (this._stoppedRuns.has(key)) {
                this.store.skipPendingItems(account, runId, "用户手动停止该批次");
                break;
            }

            const freshRun = this.store.getRun(account, runId);
            if (!freshRun) break;
            const nextItem = freshRun.items.find((i) => i.state === "等待中");
            if (!nextItem) break;

            // Verify active QQ account matches run account
            const activeAccount = this.getActiveAccount();
            if (!activeAccount || String(activeAccount) !== String(account)) {
                this.store.skipPendingItems(account, runId, "当前登录账号与任务账号不符或已离线");
                this.onStateChanged({ type: "run_updated", account, runId });
                break;
            }

            // Safe random pacing between consecutive sends (skip delay before first message)
            const settings = this.store.getSettings();
            if (sentInThisRun > 0) {
                const delayMs = randomDelayMs(settings.minDelaySec, settings.maxDelaySec);
                if (delayMs > 0) {
                    this._activeRun = { account, runId, waitingDelayMs: delayMs };
                    this.onStateChanged({ type: "pacing", account, runId, waitingDelayMs: delayMs });
                    await this._interruptibleSleep(delayMs);
                    if (this._stoppedRuns.has(key)) {
                        this.store.skipPendingItems(account, runId, "用户手动停止该批次");
                        break;
                    }
                }
            }

            this._activeRun = { account, runId, waitingDelayMs: 0 };
            this.store.updateItem(account, runId, nextItem.id, "发送中", "");
            this.onStateChanged({ type: "run_updated", account, runId, itemId: nextItem.id });

            const message = card || freshRun.messages[nextItem.seq] || "";
            let state;
            let detail;
            try {
                detail = await this.sendMessage(nextItem.kind, nextItem.peer, message, nextItem.uid, canSend);
                state = "已受理";
            } catch (err) {
                if (this.RejectedError && err instanceof this.RejectedError) {
                    state = "失败";
                    detail = err.message || "发送被拒绝";
                } else {
                    state = "结果未知";
                    detail = err?.message || "发送结果未知";
                }
            }

            sentInThisRun++;
            this.store.updateItem(account, runId, nextItem.id, state, detail);
            this.onStateChanged({ type: "run_updated", account, runId, itemId: nextItem.id });

            if (state === "结果未知" && settings.stopOnUncertain) {
                this.store.skipPendingItems(account, runId, "前一条消息结果未知，本批次已自动停止以防重复发送");
                this.onStateChanged({ type: "run_updated", account, runId });
                break;
            }
        }

        this._stoppedRuns.delete(key);
        this.onStateChanged({ type: "run_finished", account, runId });
    }
}

module.exports = {
    BroadcastScheduler,
    randomDelayMs,
};
