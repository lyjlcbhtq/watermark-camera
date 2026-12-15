const { test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');

// A fresh disk-backed profile is important here. Private WebKit sessions can
// reject IndexedDB Blob writes even when regular profiles support them.
const options = { skip: !process.env.TEST_WEBKIT && 'Set TEST_WEBKIT=1 after installing WebKit system dependencies' };
async function openCamera(t, engine = webkit) {
  const { createAppServer } = await import('../server.mjs');
  const server = createAppServer({ basePath: '/watermark-camera/', apiKey: '' });
  const context = await engine.launchPersistentContext('', { viewport: { width: 390, height: 844 } });
  t.after(async () => {
    try { await context.close(); }
    finally { await new Promise(resolve => server.close(resolve)); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'geolocation', { value: null });
    navigator.mediaDevices.getUserMedia = async ({ video }) => {
      if (!video) throw new DOMException('No microphone', 'NotAllowedError');
      const source = document.createElement('canvas');
      source.width = 360;
      source.height = 640;
      const ctx = source.getContext('2d');
      const stream = source.captureStream(24);
      window.cameraTrack = stream.getVideoTracks()[0];
      const start = performance.now();
      function paint() {
        if (!stream.active) return;
        ctx.fillStyle = Math.floor((performance.now() - start) / 350) % 2 ? '#c02020' : '#2020c0';
        ctx.fillRect(0, 0, source.width, source.height);
        setTimeout(paint, 60);
      }
      paint();
      return stream;
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught errors'));
  await page.goto(`http://127.0.0.1:${server.address().port}/watermark-camera/`);
  await page.waitForSelector('#loading-overlay.hidden', { state: 'attached' });
  return page;
}

async function reopen(page, type) {
  await page.reload();
  await page.click('#btn-gallery');
  await page.click('.gallery-item');
  await page.waitForSelector(`#preview-modal.show ${type}`);
}

test('WebKit saves a watermarked photo, releases the camera and reopens the original after reload', options, async t => {
  const page = await openCamera(t);
  await page.click('[data-mode="photo"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  assert.equal(await page.evaluate(() => window.cameraTrack.readyState), 'ended');
  await reopen(page, 'img');
  const result = await page.locator('#preview-modal img').evaluate(async img => {
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d');
    ctx.drawImage(img, 0, 0);
    // Neither synthetic source color contains green > 200. Text does.
    const pixels = ctx.getImageData(0, 0, 300, 180).data;
    const ink = pixels.filter((value, i) => i % 4 === 1 && value > 200).length;
    return { width: canvas.width, height: canvas.height, ink };
  });
  assert.deepEqual([result.width, result.height], [360, 640]);
  assert.ok(result.ink > 100, 'the saved JPEG contains a visible watermark');
});

test('WebKit can reopen and play an actual camera recording with changing frames', options, async t => {
  const page = await openCamera(t);
  // Linux WebKit builds may expose captureStream but omit MediaRecorder.
  // Check the unsupported state and transfer a real app-generated clip in
  // that case. Never simulate the encoded data or the WebKit decoder.
  const native = await page.evaluate(() => typeof MediaRecorder === 'function');
  if (!native) {
    await page.click('#shutter-btn');
    assert.match(await page.textContent('#toast'), /不支持录像/);
    t.diagnostic('MediaRecorder unavailable in this WebKit build. Encoding the test clip with Chromium.');
  }
  const recorder = native ? page : await openCamera(t, chromium);
  await recorder.click('#shutter-btn');
  await recorder.waitForSelector('#shutter-btn.recording');
  await recorder.waitForFunction(() => document.querySelector('#timer-display').textContent >= '00:02');
  await recorder.click('#shutter-btn');
  await recorder.waitForSelector('#preview-modal.show video');
  const clip = await recorder.evaluate(async () => {
    const [item] = await MediaStore.list();
    const { blob, evidence } = await MediaStore.get(item.id);
    return { id: item.id, timestamp: item.timestamp, evidence, mime: blob.type,
      bytes: Array.from(new Uint8Array(await blob.arrayBuffer())) };
  });
  assert.equal(clip.evidence.recording.interrupted, false);
  assert.ok(clip.bytes.length > 0);
  t.diagnostic(`Recorded ${clip.bytes.length} bytes as ${clip.mime}.`);
  if (!native) {
    await page.evaluate(({ bytes, mime, ...data }) => MediaStore.put({
      ...data, type: 'video', blob: new Blob([new Uint8Array(bytes)], { type: mime }),
    }), clip);
  }
  await reopen(page, 'video');
  await page.locator('#preview-modal video').evaluate(video => {
    video.muted = true;
    video.loop = true;
    const ctx = document.createElement('canvas').getContext('2d');
    window.seenColors = new Set();
    function sample() {
      if (video.readyState >= 2) {
        ctx.drawImage(video, 0, 0);
        const [r, , b] = ctx.getImageData(290, 145, 1, 1).data;
        const pixels = ctx.getImageData(0, 0, 240, 150).data;
        if (Math.abs(r - b) > 70 && pixels.some((value, i) => i % 4 === 1 && value > 200)) {
          window.seenColors.add(r > b ? 'red' : 'blue');
        }
      }
      if (window.seenColors.size < 2) requestAnimationFrame(sample);
    }
    requestAnimationFrame(sample);
    video.play().catch(error => { window.playbackError = String(error); });
  });
  await page.waitForFunction(() => window.seenColors.size === 2 || window.playbackError, null, { timeout: 10000 });
  assert.equal(await page.evaluate(() => window.playbackError), undefined);
  assert.deepEqual(await page.locator('#preview-modal video').evaluate(v => [v.videoWidth, v.videoHeight]), [360, 640]);
});
