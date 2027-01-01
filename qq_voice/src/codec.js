'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { execFile } = require('node:child_process');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');
const RATE = 24000;

// WASM runs in a worker because its asynchronous API still performs CPU work.
if (!isMainThread && workerData?.qqVoiceCodec) {
  (async () => {
    const silk = require('silk-wasm');
    const input = await fs.readFile(workerData.input);
    if (workerData.limit && silk.isSilk(input) && silk.getDuration(input) > 60000) {
      throw new Error('语音不能超过 60 秒，请先剪辑后重试');
    }
    const result = await silk[workerData.operation](input, RATE);
    await fs.writeFile(workerData.output, result.data);
    parentPort.postMessage({ ok: true });
  })().catch(error => parentPort.postMessage({ error: error.message }));
}

function wasm(operation, input, output, limit = false) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(__filename, { workerData: { qqVoiceCodec: true, operation, input, output, limit } });
    worker.once('message', message => message.error ? reject(new Error(message.error)) : resolve());
    worker.once('error', reject);
    worker.once('exit', code => { if (code) reject(new Error('语音编解码进程异常退出')); });
  });
}

async function localFile(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input) || input.startsWith('\\\\') || input.startsWith('//') || input.includes('\0')) {
    throw new Error('请选择本机上的音频文件，不支持网址或网络路径');
  }
  const absolute = path.resolve(input);
  // Reject NTFS alternate streams as well as URI-like paths.
  if (absolute.slice(path.parse(absolute).root.length).includes(':')) throw new Error('不支持此文件路径');
  if (!(await fs.stat(absolute)).isFile()) throw new Error('请选择有效的音频文件');
  return absolute;
}

function ffmpeg(args) {
  return new Promise((resolve, reject) => {
    execFile(process.env.QQ_VOICE_FFMPEG || path.join(__dirname, '../bin/ffmpeg.exe'),
      ['-hide_banner', '-loglevel', 'error', '-nostdin', ...args],
      { windowsHide: true, timeout: 120000, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => error ? reject(new Error(error.code === 'ENOENT'
        ? '找不到音频转换工具 ffmpeg.exe' : `音频转换失败：${String(stderr || error.message).trim().slice(0, 500)}`)) : resolve());
  });
}

async function isSilk(input) {
  const file = await fs.open(input, 'r');
  try {
    const header = Buffer.alloc(10);
    await file.read(header, 0, header.length, 0);
    return header.toString('ascii').includes('#!SILK_V3');
  } finally { await file.close(); }
}

function localInput(input) {
  // Only demux media files. Playlists and external resources are not accepted.
  return ['-protocol_whitelist', 'file', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,mp3,wav,flac,ogg,amr,aac,asf,matroska,webm,avi,ape,aiff,ac3', '-i', input];
}

async function toPcm(input, output, limit) {
  if (await isSilk(input)) return wasm('decode', input, output, limit);
  await ffmpeg([...localInput(input), '-map', '0:a:0', '-vn',
    ...(limit ? ['-t', '60.04'] : []), '-ar', String(RATE), '-ac', '1', '-f', 's16le', '-y', output]);
}

async function temporary(action) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-voice-'));
  try { return await action(directory); }
  catch (error) {
    if (/60 秒|请选择|不支持|音频|语音|ffmpeg/.test(error.message)) throw error;
    throw new Error(`音频处理失败：${error.message}`);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
}

async function encodeVoice(inputPath, outputSilkPath) {
  return temporary(async directory => {
    const input = await localFile(inputPath);
    const pcmPath = path.join(directory, 'voice.pcm');
    await toPcm(input, pcmPath, true);
    const pcm = await fs.readFile(pcmPath);
    const seconds = pcm.length / (RATE * 2);
    if (seconds > 60) throw new Error('语音不能超过 60 秒，请先剪辑后重试');
    if (!pcm.length) throw new Error('音频为空或没有可用的声音');
    const waveform = Array.from({ length: 64 }, (_, index) => {
      const start = Math.floor(index * pcm.length / 128);
      const end = Math.floor((index + 1) * pcm.length / 128);
      let sum = 0;
      for (let sample = start; sample < end; sample++) sum += (pcm.readInt16LE(sample * 2) / 32768) ** 2;
      return Math.min(100, Math.round(Math.sqrt(sum / Math.max(1, end - start)) * 100));
    });
    await wasm('encode', pcmPath, outputSilkPath);
    return { duration: Math.max(1, Math.ceil(seconds)), waveform };
  });
}

async function exportAudio(inputPath, outputPath) {
  return temporary(async directory => {
    const input = await localFile(inputPath);
    const extension = path.extname(outputPath).toLowerCase();
    const formats = { '.mp4': ['aac', 'mp4'], '.m4a': ['aac', 'ipod'], '.mp3': ['libmp3lame', 'mp3'], '.wav': ['pcm_s16le', 'wav'] };
    if (extension !== '.silk' && !formats[extension]) throw new Error('不支持此导出格式');
    const pcm = path.join(directory, 'voice.pcm');
    if (extension === '.silk') {
      if (await isSilk(input)) return fs.copyFile(input, outputPath);
      await toPcm(input, pcm, false);
      return wasm('encode', pcm, outputPath);
    }
    const silkInput = await isSilk(input);
    if (silkInput) await wasm('decode', input, pcm);
    const [codec, format] = formats[extension];
    await ffmpeg([...(silkInput
      ? ['-f', 's16le', '-ar', String(RATE), '-ac', '1', '-i', pcm]
      : localInput(input)),
      '-map', '0:a:0', '-vn', '-c:a', codec, '-f', format, '-y', outputPath]);
  });
}

module.exports = { encodeVoice, exportAudio };
