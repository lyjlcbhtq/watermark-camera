// Opt-in, real-time Chromium soak. No phone, physical camera or location required.
// node tests/soak.cjs [clip count] [seconds per clip] [hd|eco|smooth|low]
const { chromium, devices } = require('playwright');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const count = Number(process.argv[2] || 32);
const seconds = Number(process.argv[3] || 12);
const quality = process.argv[4] || 'hd';
assert(Number.isInteger(count) && count >= 1 && count <= 100);
assert(seconds >= 1 && seconds <= 45);
assert(['hd', 'smooth', 'eco', 'low'].includes(quality));

function syntheticInputs(quality) {
  localStorage.setItem('watermark-camera-settings:/watermark-camera/', JSON.stringify({
    quality, recordAudio: true, showLocation: false, showCustom: true, customText: '车况记录 · 测试',
  }));
  const tracks = new Set();
  window.liveInputs = () => Array.from(tracks).filter(t => t.readyState === 'live').map(t => t.kind);
  const native = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    if (constraints.audio) {
      const audio = await native(constraints);
      for (const track of audio.getTracks()) tracks.add(track);
      return audio;
    }
    const canvas = document.createElement('canvas');
    canvas.width = constraints.video.height.ideal;
    canvas.height = constraints.video.width.ideal;
    const ctx = canvas.getContext('2d', { alpha: false });
    const fps = constraints.video.frameRate.ideal;
    ctx.scale(canvas.width / 1080, canvas.height / 1920);
    let frame = 0;
    const draw = () => {
      const t = frame++ / fps;
      ctx.fillStyle = '#192638';
      ctx.fillRect(0, 0, 1080, 1920);
      ctx.fillStyle = '#556477';
      ctx.fillRect(0, 520, 1080, 880);
      ctx.save();
      ctx.translate(190 * Math.sin(t * 1.7), 60 * Math.sin(t));
      ctx.fillStyle = '#192638';
      ctx.fillRect(280, 700, 520, 160);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 85px sans-serif';
      ctx.fillText('TEST ' + frame, 320, 813);
      ctx.fillStyle = '#88929d';
      ctx.rotate(-0.1);
      for (let i = 1; i < 6; i++) ctx.fillRect(230, 1100 + 19 * i, 370, i);
      ctx.restore();
    };
    draw();
    const stream = canvas.captureStream(fps);
    const timer = setInterval(draw, 1000 / fps);
    const track = stream.getVideoTracks()[0];
    tracks.add(track);
    const stop = track.stop.bind(track);
    track.stop = () => { clearInterval(timer); stop(); };
    return stream;
  };
}

async function run() {
  const { createAppServer } = await import('../server.mjs');
  const server = createAppServer({ basePath: '/watermark-camera/', apiKey: '' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  let browser;
  try {
    browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
    const page = await browser.newPage({ ...devices['iPhone 17'], serviceWorkers: 'block' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(syntheticInputs, quality);
    await page.goto('http://127.0.0.1:' + server.address().port + '/watermark-camera/');
    const hashes = new Map();
    const visibility = hidden => page.evaluate(value => {
      Object.defineProperty(document, 'hidden', { value, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
    const start = Date.now();
    console.log('Chromium', browser.version(), quality, 'synthetic camera with microphone');
    for (let index = 1; index <= count; index++) {
      await page.waitForFunction(() => document.querySelector('#loading-overlay.hidden') &&
        document.querySelector('#camera-preview').readyState >= 2);
      await page.tap('#shutter-btn');
      await page.waitForSelector('#shutter-btn.recording', { timeout: 5000 });
      await page.waitForTimeout(seconds * 1000);
      const background = index % 5 === 0;
      const stop = Date.now();
      if (background) {
        await visibility(true);
        await page.waitForTimeout(350);
        await visibility(false);
      } else await page.tap('#shutter-btn');
      await page.waitForSelector('#preview-modal.show video', { timeout: 12000 });
      const savedMs = Date.now() - stop;
      const info = await page.evaluate(async () => {
        const [latest] = await MediaStore.list();
        const record = await MediaStore.get(latest.id);
        const { elapsedMs, recording } = record.evidence;
        return { id: latest.id, bytes: record.blob.size, elapsedMs,
          frames: recording.compositedFrames, gapMs: recording.maxCompositorGapMs,
          reason: recording.stopReason, audio: recording.microphoneTrackPresent, live: liveInputs() };
      });
      assert.equal(info.reason, background ? 'background' : 'manual');
      assert.equal(info.audio, true);
      assert.deepEqual(info.live, []);
      assert(!hashes.has(info.id));
      await page.waitForFunction(() => document.querySelector('#preview-modal video')?.videoWidth > 0);
      const [file] = await Promise.all([
        page.waitForEvent('download'), page.getByRole('button', { name: '下载原文件', exact: true }).tap(),
      ]);
      const data = await fs.readFile(await file.path());
      assert.equal(data.length, info.bytes);
      hashes.set(info.id, createHash('sha256').update(data).digest('hex'));
      if (process.env.SOAK_DIR) {
        // The caller supplies a dedicated directory. Never replace existing clips.
        await fs.writeFile(path.join(process.env.SOAK_DIR, index + path.extname(file.suggestedFilename())), data, { flag: 'wx' });
      }
      await file.delete();
      console.log(JSON.stringify({ index, savedMs, ...info }));
      await page.tap('#preview-close');
    }
    await page.reload();
    await page.waitForSelector('#loading-overlay.hidden', { state: 'attached' });
    await page.tap('#btn-gallery');
    const saved = await page.evaluate(async () => {
      const records = [];
      for (const item of await MediaStore.list()) {
        const { blob } = await MediaStore.get(item.id);
        const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
        records.push([item.id, Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, '0')).join('')]);
      }
      return records;
    });
    assert.deepEqual(new Map(saved), hashes);
    assert.deepEqual(errors, []);
    console.log('PASS', count, 'downloads match the reopened album, elapsed seconds', (Date.now() - start) / 1000);
  } finally {
    await browser?.close();
    server.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
