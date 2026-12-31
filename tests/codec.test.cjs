'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { exportAudio } = require('../qq_voice/src/codec');
const { createVoiceService } = require('../qq_voice/src/audio');
const files = require('../src/main/attachments');

function wav(seconds) {
  const samples = Math.round(seconds * 24000);
  const buffer = Buffer.alloc(44 + samples * 2);
  buffer.write('RIFF'); buffer.writeUInt32LE(buffer.length - 8, 4); buffer.write('WAVEfmt ', 8);
  buffer.writeUInt32LE(16, 16); buffer.writeUInt16LE(1, 20); buffer.writeUInt16LE(1, 22);
  buffer.writeUInt32LE(24000, 24); buffer.writeUInt32LE(48000, 28);
  buffer.writeUInt16LE(2, 32); buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36); buffer.writeUInt32LE(samples * 2, 40);
  for (let index = 0; index < samples; index++) buffer.writeInt16LE(Math.round(8000 * Math.sin(index * 2 * Math.PI * 440 / 24000)), 44 + index * 2);
  return buffer;
}

test('local WAV → QQ SILK → supported exports, duration guard and remote rejection', async () => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'qq-codec-test-'));
  try {
    const source = path.join(directory, '源 音频.wav');
    globalThis.__qqVoiceV1 = createVoiceService(directory);
    await fs.writeFile(source, wav(0.4));
    const choice = await files.describe(source, 'voice');
    const sent = await files.element(choice);
    assert.equal(sent.elementType, 4);
    const { filePath: silk, duration, waveAmplitudes: waveform } = sent.pttElement;
    const result = { duration, waveform };
    assert.equal((await files.element(choice)).pttElement.filePath, silk);
    assert.equal(result.duration, 1);
    assert.equal(result.waveform.length, 64);
    assert.ok(result.waveform.some(value => value > 0));
    assert.ok((await fs.readFile(silk)).subarray(0, 10).toString().includes('#!SILK_V3'));
    for (const extension of ['.wav', '.mp3', '.m4a', '.mp4', '.silk']) {
      const output = path.join(directory, `export${extension}`);
      await exportAudio(silk, output);
      assert.ok((await fs.stat(output)).size > 100);
    }
    const ordinaryExport = path.join(directory, 'ordinary.m4a');
    await exportAudio(source, ordinaryExport);
    assert.ok((await fs.stat(ordinaryExport)).size > 100);
    const long = path.join(directory, 'long.wav');
    await fs.writeFile(long, wav(60.1));
    await assert.rejects(globalThis.__qqVoiceV1.prepare(long), /60 秒/);
    await assert.rejects(exportAudio('https://example.com/a.wav', silk), /本机/);
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
