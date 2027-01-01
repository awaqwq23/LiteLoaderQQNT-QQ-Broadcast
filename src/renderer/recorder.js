const MIME_TYPE = "audio/webm;codecs=opus";

export function createRecorder({ onState, onData, onError }) {
    let current = null;

    function release(session) {
        clearInterval(session.timer);
        clearTimeout(session.limit);
        session.stream?.getTracks().forEach(track => track.stop());
    }

    function finish(session) {
        release(session);
        if (current !== session) return;
        current = null;
        onState(false, session.seconds);
        session.resolve?.();
    }

    function cancel() {
        const session = current;
        if (!session) return;
        session.cancelled = true;
        release(session);
        if (session.recorder?.state === "recording") session.recorder.stop();
        finish(session);
    }

    async function start(context) {
        if (current) return false;
        if (!globalThis.navigator?.mediaDevices?.getUserMedia ||
            !globalThis.MediaRecorder?.isTypeSupported(MIME_TYPE)) {
            onError("当前 QQ 环境不支持麦克风录音，请更新 QQ 和插件后重试。");
            return false;
        }
        const session = { context: structuredClone(context), seconds: 0, chunks: [], cancelled: false };
        session.done = new Promise(resolve => { session.resolve = resolve; });
        current = session;
        onState(true, 0);
        try {
            session.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (session.cancelled) {
                release(session);
                return false;
            }
            const recorder = new MediaRecorder(session.stream, { mimeType: MIME_TYPE });
            session.recorder = recorder;
            recorder.ondataavailable = event => {
                if (!session.cancelled && event.data.size) session.chunks.push(event.data);
            };
            recorder.onerror = () => {
                if (session.cancelled) return;
                session.cancelled = true;
                onError("录音失败，请检查麦克风连接和系统麦克风权限后重试。");
                if (recorder.state === "recording") recorder.stop();
                finish(session);
            };
            recorder.onstop = async () => {
                release(session);
                if (session.cancelled) return;
                try {
                    const bytes = new Uint8Array(await new Blob(session.chunks, { type: MIME_TYPE }).arrayBuffer());
                    if (!session.cancelled) await onData(session.context, bytes);
                } catch {
                    if (!session.cancelled) onError("录音保存失败，请重新录制。");
                } finally {
                    finish(session);
                }
            };
            recorder.start();
            session.started = Date.now();
            session.timer = setInterval(() => {
                session.seconds = Math.floor((Date.now() - session.started) / 1000);
                onState(true, session.seconds);
            }, 1000);
            session.limit = setTimeout(stop, 58000);
            return true;
        } catch (error) {
            if (!session.cancelled) {
                const denied = error.name === "NotAllowedError" || error.name === "SecurityError";
                onError(denied
                    ? "无法使用麦克风，请在 Windows 隐私设置中允许桌面应用访问麦克风，并允许 QQ 的录音权限后重试。"
                    : "无法启动录音，请连接可用的麦克风，关闭占用麦克风的应用后重试。");
                finish(session);
            }
            return false;
        }
    }

    function stop() {
        const session = current;
        if (!session) return Promise.resolve();
        if (!session.recorder) cancel();
        else if (session.recorder.state === "recording") {
            clearInterval(session.timer);
            clearTimeout(session.limit);
            session.seconds = Math.floor((Date.now() - session.started) / 1000);
            session.recorder.stop();
        }
        return session.done;
    }

    globalThis.addEventListener?.("pagehide", cancel);
    return { start, stop, cancel, dispose() { cancel(); globalThis.removeEventListener?.("pagehide", cancel); }, get active() { return current !== null; } };
}
