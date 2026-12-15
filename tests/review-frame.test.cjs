const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

let browser, clip;
before(async () => {
  browser = await chromium.launch();
  const page = await browser.newPage();
  // Use an actual encoded, seekable local video in both browser engines.
  clip = await page.evaluate(async () => {
    const surface = document.createElement('canvas');
    surface.width = 480;
    surface.height = 270;
    const ctx = surface.getContext('2d');
    const stream = surface.captureStream(24);
    const mimeType = ['video/mp4;codecs=avc1.42E01F', 'video/mp4', 'video/webm']
      .find(type => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(stream, { mimeType });
    const chunks = [];
    recorder.ondataavailable = e => chunks.push(e.data);
    const stopped = new Promise(resolve => { recorder.onstop = resolve; });
    recorder.start();
    for (let i = 0; i < 18; i++) {
      ctx.fillStyle = '#152030';
      ctx.fillRect(0, 0, 480, 270);
      ctx.fillStyle = '#f01010';
      ctx.fillRect(0, 0, 28, 28);
      ctx.fillStyle = '#20e030';
      ctx.fillRect(452, 242, 28, 28);
      ctx.fillStyle = 'white';
      ctx.font = '20px sans-serif';
      ctx.fillText('接车前 · 本机水印', 48, 32);
      ctx.fillRect(30 + i * 18, 140, 36, 36);
      await new Promise(resolve => setTimeout(resolve, 55));
    }
    recorder.stop();
    await stopped;
    stream.getTracks().forEach(track => track.stop());
    return {
      type: recorder.mimeType.split(';')[0],
      bytes: Array.from(new Uint8Array(await new Blob(chunks).arrayBuffer())),
    };
  });
  await page.close();
  assert.ok(clip.bytes.length > 1000);
});
after(async () => browser?.close());

async function setup(t, engine = browser) {
  const page = await engine.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.setContent(`<!doctype html><div id="app"><button id="open">查看细节</button><video muted playsinline></video><img></div>`);
  await page.addStyleTag({ path: path.resolve(__dirname, '../camera.css') });
  await page.addScriptTag({ path: path.resolve(__dirname, '../review-frame.js') });
  await page.evaluate(() => {
    window.notifications = [];
    window.downloads = [];
    window.shortcuts = [];
    document.addEventListener('keydown', e => window.shortcuts.push(e.key));
    window.video = document.querySelector('video');
    window.photo = document.querySelector('img');
    window.options = {
      media: video, filename: '接车前.mp4', notice: text => notifications.push(text),
      download: (blob, name) => { downloads.push({ blob, name }); return true; },
    };
    document.querySelector('#open').onclick = () => ReviewFrame.open(window.options);
  });
  return page;
}

async function loadClip(page) {
  await page.evaluate(async ({ bytes, type }) => {
    video.src = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
    await video.play();
    video.pause();
    const seek = new Promise(resolve => { video.onseeked = resolve; });
    video.currentTime = 0.35;
    await seek;
  }, clip);
}

async function checkVideo(t, engine) {
  const page = await setup(t, engine);
  await loadClip(page);
  await page.focus('#open');
  await page.click('#open');
  await page.waitForSelector('.frame-export:enabled');
  assert.match(await page.textContent('.frame-title'), /视频定格.*00:00\.3/);
  assert.equal(await page.evaluate(() => document.activeElement.className), 'frame-close');
  await page.keyboard.press('Shift+Tab');
  assert.equal(await page.evaluate(() => document.activeElement.className), 'frame-export');
  await page.keyboard.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.className), 'frame-close');
  await page.click('[data-zoom="4"]');
  await page.click('.frame-export');
  const result = await page.evaluate(async () => {
    const { name, blob } = downloads[0];
    const img = new Image();
    img.src = URL.createObjectURL(blob);
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const context = canvas.getContext('2d');
    context.drawImage(img, 0, 0);
    URL.revokeObjectURL(img.src);
    window.oldCanvas = document.querySelector('.frame-stage canvas');
    const red = context.getImageData(12, 12, 1, 1).data[0];
    const green = context.getImageData(468, 258, 1, 1).data[1];
    const ink = context.getImageData(48, 0, 300, 40).data.some((v, i) => !(i % 4) && v > 200);
    return { name, type: blob.type, size: [img.naturalWidth, img.naturalHeight], red, green, ink };
  });
  assert.match(result.name, /^接车前_截图_00-00\.3\.jpg$/);
  assert.equal(result.type, 'image/jpeg');
  assert.deepEqual(result.size, [480, 270]);
  assert.ok(result.red > 180 && result.green > 180 && result.ink, 'full edges and burned-in text remain visible');
  await page.keyboard.press('Escape');
  assert.deepEqual(await page.evaluate(() => [
    document.activeElement.id, ReviewFrame.isOpen(), video.paused, Math.round(video.currentTime * 100),
    oldCanvas.width, oldCanvas.height, shortcuts, document.querySelector('#app').inert,
  ]), ['open', false, true, 35, 0, 0, [], false]);
}

test('a frozen video exports the full JPEG at 4× and restores the paused playhead without triggering camera shortcuts',
  async t => checkVideo(t, browser));

test('WebKit can freeze a local recording and export its original dimensions', { skip: !process.env.TEST_WEBKIT }, async t => {
  const engine = await webkit.launch();
  t.after(() => engine.close());
  await checkVideo(t, engine);
});

test('the album can export a frame from legacy video without replacing the original or creating a new capture', async t => {
  const { createAppServer } = await import('../server.mjs');
  const server = createAppServer({ basePath: '/watermark-camera/', apiKey: '' });
  const page = await browser.newPage({ viewport: { width: 320, height: 568 } });
  t.after(async () => {
    await page.close();
    await new Promise(resolve => server.close(resolve));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'geolocation', { value: null });
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException('Denied', 'NotAllowedError'); };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/watermark-camera/`);
  await page.evaluate(async ({ bytes, type }) => MediaStore.put({
    id: 'legacy', timestamp: Date.now(), type: 'video', blob: new Blob([new Uint8Array(bytes)], { type }),
  }), clip);
  await page.click('#btn-gallery');
  await page.click('.gallery-item[data-id="legacy"]');
  const preview = page.locator('#preview-modal video');
  await preview.evaluate(async media => { media.muted = true; await media.play(); media.pause(); });
  await page.getByRole('button', { name: '查看细节' }).click();
  await page.click('[data-zoom="4"]');
  const downloading = page.waitForEvent('download');
  await page.click('.frame-export');
  assert.match((await downloading).suggestedFilename(), /截图_\d+-\d+\.\d\.jpg$/);
  await page.keyboard.press('Escape');
  assert.equal(await preview.isVisible(), true);
  const stored = await page.evaluate(async () => {
    const record = await MediaStore.get('legacy');
    return { count: (await MediaStore.list()).length, bytes: Array.from(new Uint8Array(await record.blob.arrayBuffer())) };
  });
  assert.deepEqual(stored, { count: 1, bytes: clip.bytes });
});

test('photo zoom and pan stop at the image edges and recenter on rotation and reset', async t => {
  const page = await setup(t);
  await page.evaluate(async () => {
    const source = document.createElement('canvas');
    source.width = 480;
    source.height = 640;
    photo.src = source.toDataURL();
    await photo.decode();
    options.media = photo;
  });
  await page.click('#open');
  assert.equal(await page.locator('.frame-export').count(), 0);
  await page.click('[data-zoom="4"]');
  const bounds = () => page.evaluate(() => {
    const box = selector => document.querySelector(selector).getBoundingClientRect();
    const stage = box('.frame-stage'), frame = box('.frame-stage canvas');
    return [frame.left - stage.left, frame.top - stage.top, stage.right - frame.right, stage.bottom - frame.bottom];
  });
  const start = await bounds();
  assert.ok(start.every(n => n < -100));
  await page.mouse.move(130, 210);
  await page.mouse.down();
  await page.mouse.move(1300, 1700, { steps: 6 });
  await page.mouse.up();
  const moved = await bounds();
  assert.ok(Math.abs(moved[0]) < 1 && Math.abs(moved[1]) < 1);
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForFunction(() => document.querySelector('.frame-stage canvas').getBoundingClientRect().height < 1400);
  const rotated = await bounds();
  // A tall photo may still be narrower than the landscape stage at 4×.
  assert.ok((rotated[0] <= 1 && rotated[2] <= 1) || Math.abs(rotated[0] - rotated[2]) < 1);
  assert.ok(rotated[1] < 1 && rotated[3] < rotated[1], 'image stays within bounds near the chosen detail');
  await page.click('[data-zoom="1"]');
  const reset = await bounds();
  assert.ok(reset.every(n => n >= -1));
  assert.ok(Math.abs(reset[0] - reset[2]) < 1 && Math.abs(reset[1] - reset[3]) < 1);
  await page.click('.frame-close');
  assert.equal(await page.locator('.frame-review').count(), 0);
});

test('unavailable media, excessive canvas sizes and allocation failures leave the preview usable', async t => {
  const page = await setup(t);
  const result = await page.evaluate(() => {
    const attempts = [ReviewFrame.open(options)];
    const image = new Image();
    options.media = image;
    Object.defineProperties(image, {
      naturalWidth: { value: 4096 }, naturalHeight: { value: 4096, configurable: true },
    });
    attempts.push(ReviewFrame.open(options));
    Object.defineProperty(image, 'naturalHeight', { value: 1024 });
    HTMLCanvasElement.prototype.getContext = () => null;
    attempts.push(ReviewFrame.open(options));
    return [attempts, notifications.length, ReviewFrame.isOpen(), document.querySelector('#app').inert];
  });
  assert.deepEqual(result, [[false, false, false], 3, false, false]);
});

test('late or failed screenshot encoding cannot replace a new frame or trigger a download', async t => {
  const page = await setup(t);
  await loadClip(page);
  await page.evaluate(() => {
    window.finish = [];
    HTMLCanvasElement.prototype.toBlob = cb => finish.push(cb);
  });
  await page.click('#open');
  await page.click('.frame-close');
  await page.click('#open');
  await page.evaluate(() => finish[0](new Blob(['late'], { type: 'image/jpeg' })));
  assert.equal(await page.locator('.frame-export').isDisabled(), true);
  await page.evaluate(() => finish[1](null));
  assert.match(await page.textContent('.frame-hint'), /失败/);
  await page.click('[data-zoom="2"]');
  assert.equal(await page.locator('[data-zoom="2"]').getAttribute('aria-pressed'), 'true');
  await page.evaluate(() => document.querySelector('.frame-stage canvas').dispatchEvent(new Event('contextlost')));
  assert.deepEqual(await page.evaluate(() => [ReviewFrame.isOpen(), downloads.length, notifications.length]), [false, 0, 1]);
});

test('a stalled encoder or failed download never reports success, and leaving the page releases the canvas', async t => {
  const page = await setup(t);
  await loadClip(page);
  await page.evaluate(() => {
    const toBlob = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function() { HTMLCanvasElement.prototype.toBlob = toBlob; };
    const timer = window.setTimeout;
    window.setTimeout = (cb, ms, ...args) => {
      if (ms !== 10000) return timer(cb, ms, ...args);
      window.setTimeout = timer;
      return timer(cb, 20, ...args);
    };
    options.download = () => false;
  });
  await page.click('#open');
  await page.waitForFunction(() => document.querySelector('.frame-hint').textContent.includes('生成失败'));
  assert.equal(await page.locator('.frame-export').isDisabled(), true);
  await page.click('.frame-close');
  await page.click('#open');
  await page.click('.frame-export');
  assert.match(await page.textContent('.frame-hint'), /下载失败/);
  const state = await page.evaluate(() => {
    const canvas = document.querySelector('.frame-stage canvas');
    window.dispatchEvent(new Event('pagehide'));
    return [canvas.width, canvas.height, ReviewFrame.isOpen(), document.querySelector('#app').inert];
  });
  assert.deepEqual(state, [0, 0, false, false]);
});
