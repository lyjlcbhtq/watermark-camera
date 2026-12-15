const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { chromium, webkit } = require('playwright');

let server, browser, origin;
const root = path.resolve(__dirname, '..');
before(async () => {
  server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://localhost');
      const relative = url.pathname.replace(/^\/watermark-camera\//, '');
      const file = path.resolve(root, relative === '' ? 'index.html' : relative);
      if (!file.startsWith(root + path.sep)) { res.writeHead(404).end(); return; }
      const body = await fs.readFile(file);
      const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' }[path.extname(file)];
      res.writeHead(200, { 'Content-Type': type || 'application/octet-stream', 'Cache-Control': 'no-store' });
      res.end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}/watermark-camera/`;
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
});
after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)); });

async function setup(t, options = {}, engine = browser) {
  const context = await engine.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.addInitScript(options => {
    const prefs = 'watermark-camera-settings:/watermark-camera/';
    if (options.initialQuality && !localStorage.getItem(prefs)) {
      localStorage.setItem(prefs, JSON.stringify({ quality: options.initialQuality }));
    }
    window.mediaRequests = [];
    window.mediaStreams = [];
    window.pendingCamera = [];
    window.pendingMic = [];
    window.cameraBehavior = options.camera || 'normal';
    window.micBehavior = options.mic || 'normal';
    window.geoRequests = [];
    if (window.MediaRecorder) {
      const startRecorder = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (...args) {
        const state = { chunks: 0 };
        window.nativeRecordingState = state;
        this.addEventListener('dataavailable', event => {
          if (event.data.size) state.chunks++;
        });
        return startRecorder.apply(this, args);
      };
    }
    if (options.initiallyHidden) Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (success, error) => {
      if (options.geo === 'defer') window.geoRequests.push({ success, error });
      else error({ code: 1 });
    };
    const original = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.mediaRequests.push(constraints);
      const behavior = constraints.video ? window.cameraBehavior : window.micBehavior;
      if (behavior === 'deny') throw new DOMException('Denied', 'NotAllowedError');
      if (behavior === 'defer') {
        await new Promise(resolve => (constraints.video ? window.pendingCamera : window.pendingMic).push(resolve));
      }
      let stream;
      if (constraints.video && options.portraitCamera) {
        const canvas = document.createElement('canvas');
        canvas.width = 720; canvas.height = 1280;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#345e98'; ctx.fillRect(0, 0, canvas.width, canvas.height);
        stream = canvas.captureStream(24);
        window.syntheticCameraCanvas = canvas;
      } else stream = await original(constraints);
      window.mediaStreams.push(stream);
      return stream;
    };
  }, options);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught page errors'));
  await page.goto(origin);
  if (options.mode !== 'default') await page.locator('[data-mode="photo"]').click();
  return { context, page };
}
async function ready(page) {
  await page.waitForFunction(() => {
    const video = document.querySelector('#camera-preview');
    return video.srcObject?.getVideoTracks()[0]?.readyState === 'live' && video.readyState >= 2 && document.querySelector('#loading-overlay').classList.contains('hidden');
  });
}
async function hide(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
async function show(page) {
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
}
async function allStopped(page) {
  await page.waitForFunction(() => window.mediaStreams.every(stream => stream.getTracks().every(track => track.readyState === 'ended')));
}
async function encodedClipReady(page) {
  // Native encoders may return an empty clip if stopped before their first frame.
  await page.waitForFunction(() => window.nativeRecordingState?.chunks > 0);
}

async function waitForStoredCount(page, expected) {
  // waitForFunction treats a returned Promise as truthy; poll resolved IDB data.
  const deadline = Date.now() + 10000;
  while (true) {
    const count = await page.evaluate(async () => (await MediaStore.list()).length);
    if (count === expected) return;
    assert.ok(Date.now() < deadline, `expected ${expected} stored works, got ${count}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

test('the app opens in video mode without microphone access until recording begins', async t => {
  const { page } = await setup(t, { mode: 'default' });
  await ready(page);
  assert.equal(await page.locator('[data-mode="video"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.locator('#shutter-btn').getAttribute('aria-label'), '开始录像');
  assert.equal(await page.evaluate(() => window.mediaRequests.some(request => request.audio)), false);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.equal(await page.locator('#shutter-btn').getAttribute('aria-label'), '停止录像');
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await allStopped(page);
});

test('photo preview uses video only; capturing suspends camera, closing resumes', async t => {
  const { page } = await setup(t);
  await ready(page);
  const settings = await page.evaluate(() => {
    const stream = document.querySelector('#camera-preview').srcObject;
    return { audio: stream.getAudioTracks().length, fps: stream.getVideoTracks()[0].getSettings().frameRate, requests: window.mediaRequests.length };
  });
  assert.equal(settings.audio, 0);
  assert.ok(settings.fps <= 24);
  assert.equal(settings.requests, 1);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  await allStopped(page);
  const dimensions = await page.locator('#preview-modal img').evaluate(img => ({ width: img.naturalWidth, height: img.naturalHeight }));
  assert.ok(dimensions.width > 0 && dimensions.height > 0);
  await page.click('#preview-close');
  await ready(page);
  assert.equal(await page.evaluate(() => window.mediaRequests.length), 2);
});

test('background/pagehide releases tracks; foreground/pageshow recovers once', async t => {
  const { page } = await setup(t);
  await ready(page);
  await hide(page);
  await allStopped(page);
  await show(page);
  await ready(page);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
  await allStopped(page);
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
  await ready(page);
  assert.equal(await page.evaluate(() => window.mediaRequests.length), 3);
});

test('denied camera offers a working retry, without microphone permission', async t => {
  const { page } = await setup(t, { camera: 'deny' });
  await page.waitForSelector('#camera-retry:visible');
  assert.match(await page.locator('.loading-text').textContent(), /权限/);
  await page.evaluate(() => { window.cameraBehavior = 'normal'; });
  await page.click('#camera-retry');
  await ready(page);
  assert.ok(await page.evaluate(() => window.mediaRequests.every(request => request.audio === false)));
});

test('late permission response after backgrounding is discarded and stopped', async t => {
  const { page } = await setup(t, { camera: 'defer' });
  await page.waitForFunction(() => window.pendingCamera.length === 1);
  await hide(page);
  await page.evaluate(() => window.pendingCamera.shift()());
  await page.waitForFunction(() => window.mediaStreams.length === 1);
  await allStopped(page);
  assert.equal(await page.locator('#camera-preview').evaluate(video => video.srcObject), null);
  await page.evaluate(() => { window.cameraBehavior = 'normal'; });
  await show(page);
  await ready(page);
});

test('startup timeout recovers; stale stream cannot replace the new camera', async t => {
  const { page } = await setup(t, { camera: 'defer' });
  await page.waitForSelector('#camera-retry:visible', { timeout: 20000 });
  assert.match(await page.locator('.loading-text').textContent(), /超时/);
  await page.evaluate(() => { window.cameraBehavior = 'normal'; });
  await page.click('#camera-retry');
  await ready(page);
  const activeId = await page.locator('#camera-preview').evaluate(video => video.srcObject.id);
  await page.evaluate(() => window.pendingCamera.shift()());
  await page.waitForFunction(() => window.mediaStreams.length === 2 && window.mediaStreams[1].getTracks().every(track => track.readyState === 'ended'));
  assert.equal(await page.locator('#camera-preview').evaluate(video => video.srcObject.id), activeId);
});

test('recording captures a playable clip and stops microphone, including on background', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent === '00:01');
  await hide(page);
  await page.waitForSelector('#preview-modal.show video');
  await allStopped(page);
  await show(page);
  assert.equal(await page.locator('#camera-preview').evaluate(video => video.srcObject), null);
  await page.locator('#preview-modal video').evaluate(async video => {
    await video.play();
    video.pause();
  });
  assert.ok(await page.locator('#preview-modal video').evaluate(video => video.videoWidth > 0));
  await page.click('#preview-close');
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent === '00:01');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await allStopped(page);
});

test('microphone rejection allows silent recording', async t => {
  const { page } = await setup(t, { mic: 'deny' });
  await ready(page);
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent === '00:01');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await allStopped(page);
});

test('pending microphone permission cannot start recording after backgrounding', async t => {
  const { page } = await setup(t, { mic: 'defer' });
  await ready(page);
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.pendingMic.length === 1);
  await hide(page);
  await page.evaluate(() => window.pendingMic.shift()());
  await page.waitForFunction(() => window.mediaStreams.length === 2);
  await allStopped(page);
  assert.equal(await page.locator('#shutter-btn').evaluate(btn => btn.classList.contains('recording')), false);
});

test('app shell, manifest and icons load offline under a GitHub Pages subpath', async t => {
  const { context, page } = await setup(t);
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  const keys = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const name = `watermark-camera-shell-${encodeURIComponent(registration.scope)}-v17`;
    return (await (await caches.open(name)).keys()).map(request => request.url);
  });
  const expectedShell = ['index.html', 'media-store.js', 'video-thumbnails.js', 'manifest.json', 'icon.svg',
    'camera.css', 'capture-engine.js', 'lens-controls.js', 'recording-recovery.js', 'review-frame.js',
    'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png',
    'location-service.js', 'evidence.js', 'evidence-worker.js', 'verify.html', 'verify.js',
    'vendor/noble-hashes/sha2.js', 'vendor/noble-hashes/_md.js',
    'vendor/noble-hashes/_u64.js', 'vendor/noble-hashes/utils.js'];
  assert.deepEqual(keys.sort(), expectedShell.map(file => origin + file).sort());
  await context.setOffline(true);
  await page.reload();
  await page.waitForSelector('#shutter-btn');
  await ready(page);
  assert.equal(await page.evaluate(async () => (await fetch('manifest.json')).status), 200);
  assert.equal(await page.evaluate(async () => (await fetch('icons/apple-touch-icon.png')).status), 200);
  const offlineHash = await page.evaluate(() => Evidence.hashBlob(new Blob(['offline'])));
  assert.equal(offlineHash, createHash('sha256').update('offline').digest('hex'));
  await page.goto(origin + 'index.html?from=homescreen');
  await page.waitForSelector('#shutter-btn');
});

test('WebKit renders the retry UI and can reopen the installed app shell offline', { skip: !process.env.TEST_WEBKIT && 'Set TEST_WEBKIT=1 after installing WebKit system dependencies' }, async t => {
  const safariEngine = await webkit.launch();
  t.after(() => safariEngine.close());
  const { context, page } = await setup(t, { camera: 'deny' }, safariEngine);
  await page.waitForSelector('#camera-retry:visible');
  await page.evaluate(async () => { await navigator.serviceWorker.ready; });
  await page.waitForFunction(() => navigator.serviceWorker.controller !== null);
  await context.setOffline(true);
  await page.reload();
  await page.waitForSelector('#camera-retry:visible');
  assert.match(await page.title(), /水印相机/);
});

test('gallery suspends camera and restores it only when the gallery is closed', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.click('#btn-gallery');
  await allStopped(page);
  await hide(page);
  await show(page);
  assert.equal(await page.locator('#camera-preview').evaluate(video => video.srcObject), null);
  await page.locator('#gallery-panel-overlay').click({ position: { x: 10, y: 10 } });
  await ready(page);
});

test('camera interruption exposes retry and releases the interrupted stream', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(() => document.querySelector('#camera-preview').srcObject.getVideoTracks()[0].dispatchEvent(new Event('ended')));
  await allStopped(page);
  await page.waitForSelector('#camera-retry:visible');
  await page.click('#camera-retry');
  await ready(page);
});

test('recorder construction failure releases microphone and allows another attempt', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(() => {
    window.RealRecorder = window.MediaRecorder;
    window.MediaRecorder = class extends window.RealRecorder {
      constructor() { throw new Error('Simulated encoder failure'); }
    };
  });
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.mediaStreams.length === 2 && window.mediaStreams[1].getTracks().every(track => track.readyState === 'ended'));
  assert.equal(await page.locator('#shutter-btn').evaluate(btn => btn.classList.contains('recording')), false);
  await page.evaluate(() => { window.MediaRecorder = window.RealRecorder; });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent === '00:01');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await allStopped(page);
});

test('captured photos survive reload; preview and thumbnail URLs are released', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(() => {
    window.createdURLs = []; window.revokedURLs = [];
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => { const url = create(blob); window.createdURLs.push(url); return url; };
    URL.revokeObjectURL = url => { window.revokedURLs.push(url); return revoke(url); };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 1);
  await page.click('#preview-close');
  await page.click('#btn-gallery');
  await page.waitForSelector('.gallery-item img');
  await page.locator('#gallery-panel-overlay').click({ position: { x: 10, y: 10 } });
  assert.equal(await page.evaluate(() => window.createdURLs.every(url => window.revokedURLs.includes(url))), true);
  await page.reload();
  await ready(page);
  await page.click('#btn-gallery');
  await page.waitForSelector('.gallery-item');
  await page.click('.gallery-item');
  await page.waitForSelector('#preview-modal.show img');
  await page.waitForFunction(() => document.querySelector('#preview-modal img')?.naturalWidth > 0);
});

test('in-flight photo save cannot be deleted through the gallery; camera is off while saving', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(() => {
    const real = MediaStore;
    window.MediaStore = { ...real, put: async record => {
      await new Promise(resolve => { window.finishSave = resolve; });
      return real.put(record);
    } };
  });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => typeof window.finishSave === 'function');
  await allStopped(page);
  await page.click('#btn-gallery');
  assert.equal(await page.locator('#gallery-panel').evaluate(panel => panel.classList.contains('show')), false);
  await page.evaluate(() => window.finishSave());
  await page.waitForSelector('#preview-modal.show img');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: '删除此作品' }).click();
  await waitForStoredCount(page, 0);
  await page.reload();
  await page.click('#btn-gallery');
  await page.waitForSelector('.gallery-empty');
  assert.equal(await page.locator('.gallery-item').count(), 0);
});

test('storage failure keeps a usable photo and warns it has not been persisted', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(() => {
    window.MediaStore = { ...MediaStore, put: async () => { throw new DOMException('Full', 'QuotaExceededError'); } };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  assert.match(await page.locator('.preview-save-hint').textContent(), /尚未存入本机/);
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 0);
  await page.click('#preview-close');
  await page.click('#btn-gallery');
  await page.waitForSelector('.gallery-item');
  await page.click('.gallery-item');
  await page.waitForSelector('#preview-modal.show img');
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载原文件', exact: true }).click();
  assert.match((await download).suggestedFilename(), /\.jpg$/);
});

test('closing a slow preview prevents a late database result reopening it', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  await page.click('#preview-close');
  await page.click('#btn-gallery');
  await page.waitForSelector('.gallery-item');
  await page.evaluate(() => {
    const real = MediaStore;
    window.MediaStore = { ...real, get: async id => {
      await new Promise(resolve => { window.finishRead = resolve; });
      const result = await real.get(id); window.readCompleted = true; return result;
    } };
  });
  await page.click('.gallery-item');
  await page.waitForFunction(() => typeof window.finishRead === 'function');
  await page.click('#preview-close');
  await page.evaluate(() => window.finishRead());
  await page.waitForFunction(() => window.readCompleted);
  assert.equal(await page.locator('#preview-modal').evaluate(modal => modal.classList.contains('show')), false);
  assert.equal(await page.locator('#preview-media-container img').count(), 0);
});

test('failed system sharing is attempted once, with an explicit download option', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  await page.evaluate(() => {
    window.shareCalls = 0;
    navigator.canShare = () => true;
    navigator.share = async () => { window.shareCalls++; throw new DOMException('Cannot share', 'NotAllowedError'); };
  });
  await page.getByRole('button', { name: '分享', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('分享未完成'));
  assert.equal(await page.evaluate(() => window.shareCalls), 1);
  assert.equal(await page.getByRole('button', { name: '下载原文件', exact: true }).isEnabled(), true);
});

test('location resumes after interruption, treats place names as text, and discards stale addresses on failure', async t => {
  const { page } = await setup(t, { geo: 'defer' });
  await ready(page);
  const place = '<img src=x onerror="window.poiInjected=true">';
  await page.route('**/api/reverse-geocode?**', route => route.fulfill({
    contentType: 'application/json', body: JSON.stringify({ status: '1', regeocode: {
      formatted_address: '新位置', addressComponent: { city: '新城市', district: '新区' },
      pois: [{ name: place, distance: '100' }],
    } }),
  }));
  await hide(page);
  await show(page);
  await page.waitForFunction(() => window.geoRequests.length === 2);
  await page.evaluate(() => window.geoRequests[0].success({ timestamp: Date.now(), coords: { latitude: 10, longitude: 10, accuracy: 15 } }));
  await page.evaluate(() => window.geoRequests[1].success({ timestamp: Date.now(), coords: { latitude: 30, longitude: 120, accuracy: 15 } }));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算：新位置'));
  assert.equal(await page.locator('.poi-item span').first().textContent(), place);
  assert.equal(await page.locator('#poi-list img').count(), 0);
  assert.equal(await page.evaluate(() => window.poiInjected), undefined);
  await page.click('#btn-settings');
  await page.click('#btn-refresh-location');
  await page.waitForFunction(() => window.geoRequests.length === 3);
  await page.evaluate(() => window.geoRequests[2].error({ code: 3 }));
  assert.equal(await page.locator('#wm-location-tl').textContent(), '定位暂不可用');
  assert.equal(await page.locator('#location-status-hint').textContent(), '定位暂不可用');
});

test('watermark preferences survive reload and long text fits inside the captured canvas', async t => {
  const { page } = await setup(t);
  await ready(page);
  const address = '北京市朝阳区长地址测试'.repeat(5).slice(0, 60);
  const custom = '这是需要完整保留的自定义文字'.repeat(3).slice(0, 40);
  await page.click('#btn-settings');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', address);
  await page.click('#toggle-custom');
  await page.fill('#custom-text-input', custom);
  await page.click('[data-size="xl"]');
  await page.click('[data-pos="br"]');
  await page.reload();
  await ready(page);
  await page.locator('[data-mode="photo"]').click();
  assert.equal(await page.locator('#manual-addr-input').inputValue(), address);
  assert.equal(await page.locator('#custom-text-input').inputValue(), custom);
  assert.equal(await page.locator('[data-size="xl"]').evaluate(button => button.classList.contains('active')), true);
  await page.evaluate(() => {
    window.drawnText = [];
    const original = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function(text, x, y, ...rest) {
      window.drawnText.push({ text, x, y, textWidth: this.measureText(text).width, width: this.canvas.width, height: this.canvas.height, fontSize: Number(this.font.match(/[\d.]+(?=px)/)[0]) });
      return original.call(this, text, x, y, ...rest);
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const lines = await page.evaluate(() => window.drawnText);
  assert.ok(lines.map(line => line.text).join('').includes(address));
  assert.ok(lines.map(line => line.text).join('').includes(custom));
  assert.ok(lines.every(line => line.x - line.textWidth >= 0 && line.x <= line.width && line.y >= 0 && line.y + line.fontSize <= line.height));
});

test('preview controls fit on a narrow iPhone viewport', async t => {
  const { page } = await setup(t);
  await page.setViewportSize({ width: 320, height: 568 });
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const buttons = page.locator('#preview-actions button');
  assert.equal(await buttons.count(), 6);
  assert.equal(await page.getByRole('button', { name: '查看细节' }).count(), 1);
  // Keep the primary action visible immediately. The optional actions can
  // scroll on a short phone without pushing the image or header off screen.
  await page.locator('#preview-actions .primary').evaluate(el => {
    if (el.getBoundingClientRect().bottom > innerHeight) throw new Error('primary action off screen');
  });
  for (const button of await buttons.all()) {
    await button.evaluate(el => el.scrollIntoView({block: 'center'}));
    const rect = await button.boundingBox();
    assert.ok(rect.x >= 0 && rect.x + rect.width <= 320 && rect.y >= 0 && rect.y + rect.height <= 568.5, JSON.stringify(rect));
    assert.ok(await button.evaluate(el => {
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width/2, r.top + r.height/2));
    }), 'the center of each action is reachable');
  }
});

test('small-screen recording fills the viewport while keeping mode buttons and timer separate', async t => {
  const { page } = await setup(t, { portraitCamera: true });
  await page.setViewportSize({ width: 320, height: 568 });
  await ready(page);
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#recording-timer.show');
  const layout = await page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    return { top: rect('#top-bar'), settings: rect('#btn-settings'), mode: rect('#mode-bar'), timer: rect('#recording-timer'),
      video: rect('#camera-preview'), bottom: rect('#bottom-bar') };
  });
  assert.ok(layout.mode.height <= 50, 'mode buttons stay on one line');
  assert.ok(layout.mode.left >= 0 && layout.mode.right <= 320);
  assert.ok(layout.timer.right <= layout.settings.left || layout.timer.left >= layout.settings.right ||
    layout.timer.bottom <= layout.settings.top || layout.timer.top >= layout.settings.bottom,
    'recording status stays clear of the settings control');
  assert.ok(layout.timer.bottom < layout.mode.top);
  assert.ok(Math.abs(layout.video.width - 320) < 1 || Math.abs(layout.video.height - 568) < 1, 'camera fits the whole viewport');
  assert.ok(layout.video.top >= -1 && layout.video.bottom <= 569, 'full frame is retained');
  assert.ok(layout.mode.bottom <= layout.bottom.top);
  assert.ok(layout.video.height >= 290, 'compact controls leave useful space for portrait framing');
  // Give the static synthetic camera a real frame interval before stopping its encoder.
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent !== '00:00');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
});

test('a page first opened in the background requests its first location on return', async t => {
  const { page } = await setup(t, { geo: 'defer', initiallyHidden: true });
  assert.equal(await page.evaluate(() => window.geoRequests.length), 0);
  await show(page);
  await ready(page);
  assert.equal(await page.evaluate(() => window.geoRequests.length), 1);
});

test('stalled photo encoding times out and late callbacks cannot replace a later shot', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.clock.install();
  await page.evaluate(() => {
    window.delayedEncodes = [];
    const original = HTMLCanvasElement.prototype.toBlob;
    window.holdEncoding = true;
    HTMLCanvasElement.prototype.toBlob = function(callback, ...args) {
      if (window.holdEncoding) window.delayedEncodes.push(callback);
      else original.call(this, callback, ...args);
    };
  });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.delayedEncodes.length === 2);
  await allStopped(page);
  await page.clock.fastForward(15001);
  await ready(page);
  await page.evaluate(() => {
    window.holdEncoding = false;
    window.delayedEncodes.forEach(callback => callback(new Blob(['late JPEG'], { type: 'image/jpeg' })));
  });
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 0);
  assert.equal(await page.locator('#preview-modal').evaluate(modal => modal.classList.contains('show')), false);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 1);
});

test('quality selection restarts the camera cleanly, persists, and controls photo resolution', async t => {
  const { page } = await setup(t, { initialQuality: 'eco' });
  await ready(page);
  await page.evaluate(() => { window.ecoTrack = document.querySelector('#camera-preview').srcObject.getVideoTracks()[0]; });
  await page.click('#btn-settings');
  await page.click('[data-quality="hd"]');
  await ready(page);
  assert.equal(await page.evaluate(() => window.ecoTrack.readyState), 'ended');
  assert.equal(await page.evaluate(() => window.mediaRequests.filter(request => request.video).at(-1).video.width.ideal), 1920);
  await page.click('[data-close-panel="watermark-panel"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  await page.waitForFunction(() => document.querySelector('#preview-modal img')?.naturalWidth > 0);
  const dimensions = await page.locator('#preview-modal img').evaluate(img => [img.naturalWidth, img.naturalHeight]);
  assert.ok(Math.max(...dimensions) <= 1920);
  assert.ok(Math.max(...dimensions) > 1280, 'fake camera supports 1080p output');
  await page.reload();
  await ready(page);
  assert.equal(await page.locator('[data-quality="hd"]').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => window.mediaRequests[0].video.width.ideal), 1920);
  await page.evaluate(() => { window.hdTrack = document.querySelector('#camera-preview').srcObject.getVideoTracks()[0]; });
  await page.click('#btn-settings');
  await page.click('[data-quality="eco"]');
  await ready(page);
  assert.equal(await page.evaluate(() => window.hdTrack.readyState), 'ended');
  assert.equal(await page.evaluate(() => window.mediaRequests.filter(request => request.video).at(-1).video.width.ideal), 1280);
});

test('watermark preview matches all four exported corners and avoids controls in both orientations', async t => {
  const { page } = await setup(t, { portraitCamera: true });
  await ready(page);
  await page.click('#btn-settings');
  await page.click('#toggle-time');
  await page.click('#toggle-date');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', '一致的水印位置');
  await page.evaluate(() => {
    window.previewText = []; window.photoText = [];
    const clear = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function(...args) {
      if (this.canvas.id === 'watermark-preview') window.previewText = [];
      return clear.apply(this, args);
    };
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function(text, x, y, ...args) {
      const line = { text, x, y, font: this.font, fontSize: Number(this.font.match(/[\d.]+(?=px)/)[0]), width: this.measureText(text).width, alignment: this.textAlign, color: this.fillStyle };
      if (this.canvas.id === 'watermark-preview') {
        const { e, f } = this.getTransform();
        window.inkOrigin = [-e, -f];
      }
      (this.canvas.id === 'watermark-preview' ? window.previewText : window.photoText).push(line);
      return fill.call(this, text, x, y, ...args);
    };
  });
  for (const [index, position] of ['tr', 'br', 'bl', 'tl'].entries()) {
    if (index) await page.click('#btn-settings');
    await page.click(`[data-pos="${position}"]`);
    await page.click('[data-close-panel="watermark-panel"]');
    await page.setViewportSize(index % 2 ? { width: 844, height: 390 } : { width: 390, height: 844 });
    await page.waitForFunction(() => {
      const video = document.querySelector('#camera-preview').getBoundingClientRect();
      return Math.abs(video.width - innerWidth) < 1 || Math.abs(video.height - innerHeight) < 1;
    });
    const layout = await page.evaluate(() => {
      const rect = id => { const r = document.getElementById(id).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
      const tile = document.querySelector('#watermark-preview');
      const video = document.querySelector('#camera-preview');
      return { video: rect('camera-preview'), watermark: rect('watermark-frame'), settings: rect('btn-settings'),
        controls: rect('bottom-bar'), mode: rect('mode-bar'), text: window.previewText, size: [video.videoWidth, video.videoHeight],
        tile: rect('watermark-preview'), pixels: [tile.width, tile.height], origin: window.inkOrigin };
    });
    for (const property of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(layout.video[property] - layout.watermark[property]) < 1);
    if (!(index % 2)) assert.ok(layout.mode.bottom <= layout.controls.y);
    assert.ok(layout.text.length > 0);
    const scale = layout.watermark.width / layout.size[0];
    const { tile, pixels, origin } = layout;
    assert.ok(pixels[0] * pixels[1] < layout.size[0] * layout.size[1] / 2, 'only the text area needs pixel storage');
    assert.ok(Math.abs(tile.x - layout.watermark.x - origin[0] * scale) < 0.5);
    assert.ok(Math.abs(tile.y - layout.watermark.y - origin[1] * scale) < 0.5);
    assert.ok(Math.abs(tile.width - pixels[0] * scale) < 0.5);
    assert.ok(Math.abs(tile.height - pixels[1] * scale) < 0.5);
    for (const line of layout.text) {
      const left = layout.watermark.x + (line.x - (line.alignment === 'right' ? line.width : 0)) * scale;
      const right = left + line.width * scale;
      const top = layout.watermark.y + line.y * scale;
      const bottom = top + line.fontSize * scale;
      assert.ok(left >= tile.x - 0.5 && right <= tile.right + 0.5 && top >= tile.y - 0.5 && bottom <= tile.bottom + 0.5);
      assert.ok(left >= 0 && right <= (index % 2 ? layout.controls.x : 390));
      assert.ok(top >= 0 && bottom < (index % 2 ? 390 : layout.mode.y));
      for (const control of [layout.settings, layout.mode, layout.controls]) {
        assert.ok(right <= control.x + 0.5 || left >= control.right - 0.5 ||
          bottom <= control.y + 0.5 || top >= control.bottom - 0.5, 'watermark avoids actual controls');
      }
    }
    await page.evaluate(() => { window.photoText = []; });
    await page.click('#shutter-btn');
    await page.waitForSelector('#preview-modal.show img');
    assert.deepEqual(await page.evaluate(() => window.photoText), layout.text);
    await page.waitForFunction(() => document.querySelector('#preview-modal img')?.naturalWidth > 0);
    assert.deepEqual(await page.locator('#preview-modal img').evaluate(img => [img.naturalWidth, img.naturalHeight]), layout.size);
    await page.click('#preview-close');
    await ready(page);
  }
});

test('recording retains its output dimensions through rotation and pauses playback in background', async t => {
  const { page } = await setup(t, { portraitCamera: true, initialQuality: 'eco' });
  await ready(page);
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.evaluate(() => {
    window.drawnFrames = [];
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      if (source instanceof HTMLVideoElement) window.drawnFrames.push({ output: [this.canvas.width, this.canvas.height], image: args });
      return draw.call(this, source, ...args);
    };
    const source = window.syntheticCameraCanvas;
    source.width = 1280; source.height = 720;
    const ctx = source.getContext('2d'); ctx.fillStyle = 'green'; ctx.fillRect(0, 0, source.width, source.height);
  });
  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForFunction(() => document.querySelector('#camera-preview').videoWidth === 1280 && window.drawnFrames.some(frame => frame.image[3] < frame.output[1]));
  const frame = await page.evaluate(() => window.drawnFrames.at(-1));
  assert.deepEqual(frame.output, [720, 1280]);
  assert.ok(Math.abs(frame.image[2] / frame.image[3] - 1280 / 720) < 0.01);
  await page.click('#btn-settings');
  assert.equal(await page.locator('[data-quality="hd"]').isDisabled(), true);
  assert.equal(await page.locator('[data-quality="eco"]').getAttribute('aria-pressed'), 'true');
  await page.click('[data-close-panel="watermark-panel"]');
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent !== '00:00');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await page.locator('#preview-modal video').evaluate(video => video.play());
  assert.equal(await page.locator('#preview-modal video').evaluate(video => video.paused), false);
  await hide(page);
  assert.equal(await page.locator('#preview-modal video').evaluate(video => video.paused), true);
});

test('recording uses media timestamps and preserves source frames despite callback jitter', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(() => {
    const video = document.querySelector('#camera-preview');
    video.requestVideoFrameCallback = callback => { window.nextVideoFrame = callback; return 1; };
    video.cancelVideoFrameCallback = () => { window.nextVideoFrame = null; };
    window.drawnVideoFrames = 0;
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      if (source instanceof HTMLVideoElement) window.drawnVideoFrames++;
      return draw.call(this, source, ...args);
    };
  });
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  const rendered = await page.evaluate(() => {
    const before = window.drawnVideoFrames;
    let now = 0;
    for (let frame = 0; frame < 24; frame++) {
      now += frame % 2 ? 50 : 1000 / 30;
      window.nextVideoFrame(now, { mediaTime: frame / 24 });
    }
    return window.drawnVideoFrames - before;
  });
  assert.equal(rendered, 24);
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent !== '00:00');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
});

test('album reads only the requested page and can retry a failed next-page read', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(async () => {
    for (let i = 0; i < 65; i++) await MediaStore.put({ id: `item-${String(i).padStart(2, '0')}`, type: 'photo', timestamp: i, blob: new Blob(['image'], { type: 'image/jpeg' }) });
    const original = MediaStore;
    window.pageReads = [];
    window.MediaStore = { ...original,
      list: () => { throw new Error('Full album reads are not allowed'); },
      listPage: async options => {
        window.pageReads.push(options);
        if (window.rejectPage) { window.rejectPage = false; throw new Error('Temporary storage failure'); }
        return original.listPage(options);
      },
    };
  });
  await page.click('#btn-gallery');
  await page.waitForFunction(() => document.querySelectorAll('.gallery-item').length === 30);
  await page.evaluate(() => { window.rejectPage = true; });
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await page.getByRole('button', { name: '重试加载', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.gallery-item').length === 60);
  await page.getByRole('button', { name: '加载更多', exact: true }).click();
  await page.waitForFunction(() => document.querySelectorAll('.gallery-item').length === 65);
  assert.equal(await page.getByRole('button', { name: '加载更多', exact: true }).count(), 0);
  assert.equal(await page.evaluate(() => new Set([...document.querySelectorAll('.gallery-item')].map(item => item.dataset.id)).size), 65);
  assert.ok(await page.evaluate(() => window.pageReads.every(options => options.limit === 30)));
});

test('vehicle inspection details survive reload and export a locally verifiable recording record', async t => {
  const { page } = await setup(t, { mode: 'default', geo: 'defer' });
  await ready(page);
  await page.evaluate(() => window.geoRequests[0].success({ timestamp: Date.now(), coords: { latitude: 30.25, longitude: 120.15, accuracy: 17 } }));
  await page.waitForFunction(() => document.querySelector('#location-summary').textContent.includes('17米'));
  await page.click('#btn-settings');
  await page.click('[data-stage="after"]');
  await page.fill('#vehicle-label', '浙A·TEST');
  await page.fill('#order-label', '1026');
  await page.click('[data-close-panel="watermark-panel"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.waitForFunction(() => document.querySelector('#timer-display').textContent === '00:01');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  const captured = await page.evaluate(async () => {
    const [item] = await MediaStore.list();
    const record = await MediaStore.get(item.id);
    return { id: record.id, type: record.type, evidence: record.evidence, bytes: [...new Uint8Array(await record.blob.arrayBuffer())] };
  });
  assert.equal(captured.type, 'video');
  assert.equal(captured.evidence.id, captured.id);
  assert.deepEqual(captured.evidence.inspection, { stage: 'after', vehicle: '浙A·TEST', order: '1026', source: 'user-entered-unverified' });
  assert.equal(captured.evidence.processing, 'canvas-burned-watermark');
  assert.equal(captured.evidence.timeSource, 'device-clock-unverified');
  assert.equal(captured.evidence.locationAtStart.accuracy, 17);
  assert.equal(captured.evidence.locationAtStart.authenticated, false);
  assert.equal(captured.evidence.clockShiftDetected, false);
  assert.ok(captured.evidence.elapsedMs >= 1000);
  assert.ok(captured.evidence.endedAtDeviceMs >= captured.evidence.startedAtDeviceMs);
  await page.reload();
  await ready(page);
  assert.equal(await page.locator('#vehicle-label').inputValue(), '', 'new page must not carry over another vehicle');
  assert.equal(await page.locator('#order-label').inputValue(), '', 'new page must not carry over another order');
  await page.click('#btn-gallery');
  await page.locator('.gallery-item').click();
  await page.waitForSelector('#preview-modal.show video');
  await page.getByRole('button', { name: '导出校验记录', exact: true }).click();
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载校验记录', exact: true }).click();
  const download = await downloading;
  const manifest = JSON.parse(await fs.readFile(await download.path(), 'utf8'));
  assert.equal(manifest.schema, 'watermark-camera-local-record');
  assert.equal(manifest.file.sha256, createHash('sha256').update(Buffer.from(captured.bytes)).digest('hex'));
  assert.equal(manifest.file.size, captured.bytes.length);
  assert.deepEqual(manifest.captureMetadata, captured.evidence);
  assert.equal(manifest.attestation.status, 'local-unattested');
});

test('a device clock jump during recording is retained without authenticating its time or location', async t => {
  const { page } = await setup(t, { mode: 'default' });
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.evaluate(() => {
    const originalNow = Date.now;
    Date.now = () => originalNow() + 60000;
  });
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  const evidence = await page.evaluate(async () => (await MediaStore.get((await MediaStore.list())[0].id)).evidence);
  assert.equal(evidence.clockShiftDetected, true);
  assert.equal(evidence.timeSource, 'device-clock-unverified');
  assert.equal(evidence.locationAtStart.authenticated, false);
  assert.equal(evidence.locationAtStart.lat, null);
  assert.ok(evidence.endedAtDeviceMs - evidence.startedAtDeviceMs - evidence.elapsedMs >= 59000);
});

async function useRetryableStorageFailure(page) {
  await page.evaluate(() => {
    const real = MediaStore;
    window.retrySaveMode = 'fail';
    window.retrySaveCalls = 0;
    window.retrySaveRecords = [];
    window.MediaStore = { ...real, put: async record => {
      window.retrySaveCalls++;
      if (!window.retrySaveRecords.some(item => item.id === record.id)) window.retrySaveRecords.push(record);
      if (window.retrySaveMode === 'fail') throw new DOMException('Full', 'QuotaExceededError');
      if (window.retrySaveMode === 'defer') await new Promise(resolve => { window.completeRetrySave = resolve; });
      return real.put(record);
    } };
  });
}

async function retrySaveSnapshot(page, storedId = null, index = 0) {
  return page.evaluate(async ({ storedId, index }) => {
    const record = storedId ? await MediaStore.get(storedId) : window.retrySaveRecords[index];
    const bytes = await record.blob.arrayBuffer();
    const hash = [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
      .map(byte => byte.toString(16).padStart(2, '0')).join('');
    return { id: record.id, type: record.type, timestamp: record.timestamp, evidence: record.evidence, hash, size: bytes.byteLength };
  }, { storedId, index });
}

test('retrying a failed save commits the same original once and survives reload', async t => {
  const { page } = await setup(t);
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const original = await retrySaveSnapshot(page);
  await page.evaluate(() => { window.retrySaveMode = 'defer'; });
  await page.getByRole('button', { name: '重试存入本机', exact: true }).click();
  await page.waitForFunction(() => typeof window.completeRetrySave === 'function');
  assert.equal(await page.getByRole('button', { name: '正在存入本机…', exact: true }).isDisabled(), true);
  assert.equal(await page.getByRole('button', { name: '删除此作品', exact: true }).isDisabled(), true);
  await page.evaluate(() => [...document.querySelectorAll('#preview-actions button')]
    .find(button => button.textContent.includes('正在存入本机')).click());
  assert.equal(await page.evaluate(() => window.retrySaveCalls), 2);
  await page.evaluate(() => window.completeRetrySave());
  await page.waitForFunction(() => document.querySelector('.preview-save-hint').textContent.includes('举证请保留原文件'));
  assert.equal(await page.getByRole('button', { name: '重试存入本机', exact: true }).count(), 0);
  assert.doesNotMatch(await page.locator('#gallery-status').textContent(), /尚未存入/);
  assert.deepEqual(await retrySaveSnapshot(page, original.id), original);
  await page.reload();
  await ready(page);
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 1);
  assert.deepEqual(await retrySaveSnapshot(page, original.id), original);
  await page.click('#btn-gallery');
  await page.locator('.gallery-item').click();
  await page.waitForFunction(() => document.querySelector('#preview-modal img')?.naturalWidth > 0);
  assert.equal(await page.getByRole('button', { name: '重试存入本机', exact: true }).count(), 0);
});

test('repeated save failures retain a playable and byte-identical downloadable original', async t => {
  const { page } = await setup(t, { mode: 'default' });
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForFunction(() => document.querySelector('#preview-modal video')?.readyState >= 2);
  const original = await retrySaveSnapshot(page);
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole('button', { name: '重试存入本机', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('仍未存入本机'));
    assert.equal(await page.getByRole('button', { name: '重试存入本机', exact: true }).isEnabled(), true);
  }
  assert.equal(await page.evaluate(() => window.retrySaveCalls), 3);
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 0);
  assert.match(await page.locator('.preview-save-hint').textContent(), /尚未存入本机/);
  await page.click('#preview-close');
  await page.click('#btn-gallery');
  await page.locator('.gallery-item').click();
  await page.waitForFunction(() => document.querySelector('#preview-modal video')?.readyState >= 2);
  const downloading = page.waitForEvent('download');
  await page.getByRole('button', { name: '下载原文件', exact: true }).click();
  const bytes = await fs.readFile(await (await downloading).path());
  assert.equal(createHash('sha256').update(bytes).digest('hex'), original.hash);
  assert.deepEqual(await retrySaveSnapshot(page), original);
});

test('a late save retry neither alters another pending preview nor reopens a closed one', async t => {
  const { page } = await setup(t);
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const first = await retrySaveSnapshot(page);
  await page.click('#preview-close');
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const second = await retrySaveSnapshot(page, null, 1);
  await page.click('#preview-close');
  await page.click('#btn-gallery');
  await page.locator(`.gallery-item[data-id="${first.id}"]`).click();
  await page.getByRole('button', { name: '重试存入本机', exact: true }).waitFor();
  await page.evaluate(() => { window.retrySaveMode = 'defer'; });
  await page.getByRole('button', { name: '重试存入本机', exact: true }).click();
  await page.waitForFunction(() => typeof window.completeRetrySave === 'function');
  await page.click('#preview-close');
  await page.locator(`.gallery-item[data-id="${first.id}"]`).click();
  assert.equal(await page.getByRole('button', { name: '正在存入本机…', exact: true }).isDisabled(), true);
  assert.equal(await page.evaluate(() => window.retrySaveCalls), 3, 'reopening observes the existing attempt');
  await page.click('#preview-close');
  await page.locator(`.gallery-item[data-id="${second.id}"]`).click();
  await page.getByRole('button', { name: '重试存入本机', exact: true }).waitFor();
  const secondURL = await page.locator('#preview-modal img').getAttribute('src');
  await page.evaluate(() => window.completeRetrySave());
  await waitForStoredCount(page, 1);
  assert.equal(await page.locator('#preview-modal img').getAttribute('src'), secondURL);
  assert.match(await page.locator('.preview-save-hint').textContent(), /尚未存入本机/);
  assert.equal(await page.getByRole('button', { name: '重试存入本机', exact: true }).isEnabled(), true);
  assert.deepEqual(await retrySaveSnapshot(page, first.id), first);
  assert.deepEqual(await retrySaveSnapshot(page, null, 1), second);
  await page.getByRole('button', { name: '重试存入本机', exact: true }).click();
  await page.waitForFunction(() => window.retrySaveCalls === 4);
  await page.click('#preview-close');
  await page.evaluate(() => window.completeRetrySave());
  await waitForStoredCount(page, 2);
  assert.equal(await page.locator('#preview-modal').evaluate(modal => modal.classList.contains('show')), false);
  assert.deepEqual(await retrySaveSnapshot(page, second.id), second);
});

test('a stale album read cannot hide a work after its retry commits', async t => {
  const { page } = await setup(t);
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const original = await retrySaveSnapshot(page);
  await page.evaluate(() => { window.retrySaveMode = 'defer'; });
  await page.getByRole('button', { name: '重试存入本机', exact: true }).click();
  await page.waitForFunction(() => typeof window.completeRetrySave === 'function');
  await page.click('#preview-close');
  await page.evaluate(() => {
    window.MediaStore = { ...MediaStore, listPage: () => new Promise(resolve => {
      window.completeStaleAlbum = () => resolve({ items: [], nextCursor: null });
    }) };
  });
  await page.click('#btn-gallery');
  await page.waitForFunction(() => typeof window.completeStaleAlbum === 'function');
  await page.evaluate(() => window.completeRetrySave());
  await waitForStoredCount(page, 1);
  await page.evaluate(() => window.completeStaleAlbum());
  await page.locator(`.gallery-item[data-id="${original.id}"]`).waitFor();
  assert.equal(await page.locator('.gallery-item').count(), 1);
  assert.doesNotMatch(await page.locator('#gallery-status').textContent(), /尚未存入/);
  assert.deepEqual(await retrySaveSnapshot(page, original.id), original);
});

test('recording interruptions stay visible after reopening, including manual stops with incomplete final data', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(async () => {
    const cases = [
      { id: 'interrupted', recording: { stopReason: 'manual', interrupted: true, audioInterrupted: true } },
      { id: 'audio', recording: { stopReason: 'manual', interrupted: false, audioInterrupted: true } },
      { id: 'duration', recording: { stopReason: 'duration-limit', interrupted: false } },
      { id: 'clean', recording: { stopReason: 'manual', interrupted: false, audioInterrupted: false } },
      { id: 'legacy' },
    ];
    for (const [index, item] of cases.entries()) await MediaStore.put({ id: item.id, type: 'video', timestamp: index,
      blob: new Blob(['fixture'], { type: 'video/webm' }), evidence: item.recording ? { recording: item.recording } : null });
  });
  await page.click('#btn-gallery');
  for (const [id, phrases] of [['interrupted', ['片段可能不完整', '录音曾中断']], ['audio', ['录音曾中断']],
    ['duration', ['时长上限']], ['clean', []], ['legacy', []]]) {
    await page.locator(`.gallery-item[data-id="${id}"]`).click();
    await page.getByRole('button', { name: '下载原文件', exact: true }).waitFor();
    if (phrases.length) {
      const text = await page.locator('.preview-recording-hint').textContent();
      for (const phrase of phrases) assert.ok(text.includes(phrase));
    } else assert.equal(await page.locator('.preview-recording-hint').count(), 0);
    await page.click('#preview-close');
  }
});

test('all pending recording actions and warnings remain scrollable on small portrait and landscape screens', async t => {
  const { context, page } = await setup(t, { mode: 'default' });
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.evaluate(() => {
    const original = MediaStore;
    window.MediaStore = { ...original, put: record => {
      record.evidence.recording.interrupted = true;
      record.evidence.recording.audioInterrupted = true;
      return original.put(record);
    } };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForFunction(() => document.querySelector('#preview-modal video')?.readyState >= 2);
  assert.equal(await page.locator('#preview-actions button').count(), 7);
  assert.equal(await page.getByRole('button', { name: '查看细节' }).count(), 1);
  assert.equal(await page.locator('.preview-recording-hint').count(), 1);
  const cdp = await context.newCDPSession(page);
  for (const viewport of [{ width: 320, height: 568 }, { width: 568, height: 320 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: viewport.width > viewport.height
      ? { top: 0, right: 44, bottom: 21, left: 44 } : { top: 59, right: 0, bottom: 34, left: 0 } });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const elements = page.locator('#preview-actions button, .preview-save-hint, .preview-recording-hint');
    const count = await elements.count();
    for (const index of [...Array(count).keys(), ...Array(count).keys()].map((index, pass) => pass < count ? index : count - index - 1)) {
      const result = await elements.nth(index).evaluate(element => {
        element.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        const rect = element.getBoundingClientRect();
        const box = document.querySelector('#preview-actions').getBoundingClientRect();
        return { label: element.textContent.trim(), accessible: rect.top >= box.top - 1 && rect.bottom <= box.bottom + 1 &&
          rect.left >= box.left - 1 && rect.right <= box.right + 1 && rect.top >= 0 && rect.bottom <= innerHeight + 1 };
      });
      assert.ok(result.accessible, `${viewport.width}x${viewport.height}: ${result.label} can be scrolled fully into view`);
    }
  }
});

test('an idle preview releases hardware after three minutes of inactivity and resumes without an accidental capture', async t => {
  const { page } = await setup(t, { mode: 'default' });
  await page.clock.install();
  await page.reload();
  await ready(page);
  await page.clock.fastForward(160000);
  await page.click('[data-mode="photo"]');
  await page.clock.fastForward(30000);
  assert.equal(await page.evaluate(() => window.mediaStreams[0].active), true, 'a recent tap resets idle time');
  await page.clock.fastForward(151500);
  await allStopped(page);
  assert.equal(await page.locator('#camera-retry').textContent(), '继续取景');
  await page.click('#camera-retry');
  await ready(page);
  await page.clock.fastForward(181500);
  await allStopped(page);
  await page.click('#shutter-btn');
  await ready(page);
  assert.equal(await page.evaluate(() => window.mediaStreams.length), 3);
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 0);
  assert.equal(await page.locator('#preview-modal.show').count(), 0);
});

test('fresh installs request HD 24 and all four quality presets persist without requesting the microphone', async t => {
  const { context, page } = await setup(t, { mode: 'default' });
  await ready(page);
  const cdp = await context.newCDPSession(page);
  for (const [width, height, top, bottom] of [[402,874,62,34], [320,568,0,0]]) {
    await page.setViewportSize({ width, height });
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top, bottom, left: 0, right: 0 } });
    const boxes = await page.evaluate(() => ['#quick-quality', '#quick-mic', '#btn-settings',
      '[data-mode="video"]', '#btn-gallery', '#shutter-btn', '#btn-switch-camera'].map(id => {
        const el = document.querySelector(id), r = el.getBoundingClientRect();
        const hit = el.contains(document.elementFromPoint(r.x + r.width/2, r.y + r.height/2));
        return { id, hit, ...r.toJSON() };
      }));
    for (const r of boxes) {
      assert.ok(r.hit && r.width >= 44 && r.height >= 44, JSON.stringify(r));
      assert.ok(r.left >= 0 && r.top >= top && r.right <= width && r.bottom <= height - bottom, JSON.stringify(r));
    }
  }
  const expected = [['hd',1920,24],['smooth',1920,30],['eco',1280,24],['low',1280,15]];
  for (const [quality, width, fps] of expected) {
    if (quality !== 'hd') {
      await page.click('#quick-quality');
      await page.click('[data-quality="' + quality + '"]');
      await page.click('[data-close-panel="watermark-panel"]');
      await ready(page);
    }
    assert.equal(await page.locator('[data-quality="' + quality + '"]').getAttribute('aria-pressed'), 'true');
    const camera = await page.evaluate(() => window.mediaRequests.at(-1));
    assert.equal(camera.video.width.ideal, width);
    assert.equal(camera.video.frameRate.max, fps);
    assert.equal(camera.audio, false);
  }
  await page.click('#quick-mic');
  await page.reload();
  await ready(page);
  assert.equal(await page.locator('#quick-mic').getAttribute('aria-pressed'), 'false');
  assert.equal(await page.locator('#quick-quality-name').innerText(), '省电');
  await page.click('#shutter-btn');
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(() => window.mediaRequests.some(r => r.audio)), false);
});

test('starting silently during a permission delay releases late audio and leaves the next recording preference alone', async t => {
  const { page } = await setup(t, { mode: 'default', mic: 'defer' });
  await ready(page);
  await page.click('#shutter-btn');
  await page.click('#skip-mic', { timeout: 5000 });
  await page.waitForSelector('#shutter-btn.recording');
  await page.evaluate(() => window.pendingMic.shift()());
  await page.waitForFunction(() => window.mediaStreams.some(s => s.getAudioTracks()[0]?.readyState === 'ended'));
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(async () => (await MediaStore.get((await MediaStore.list())[0].id))
    .evidence.recording.microphoneTrackPresent), false);
  await page.click('#preview-close');
  await ready(page);
  assert.equal(await page.locator('#quick-mic').getAttribute('aria-pressed'), 'true');
  assert.equal(await page.evaluate(() => window.mediaRequests.filter(r => r.audio).length), 1);
});

test('a pending permission or save cannot be covered by settings and the recording sheet always offers Stop', async t => {
  const { page } = await setup(t, { mode: 'default', mic: 'defer', initialQuality: 'low' });
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#skip-mic:visible');
  assert.ok(await page.locator('#btn-settings').isDisabled());
  await page.locator('#btn-settings').dispatchEvent('click');
  assert.equal(await page.locator('#watermark-panel.show').count(), 0);
  await page.click('#skip-mic');
  await page.waitForSelector('#shutter-btn.recording');
  await page.evaluate(() => window.pendingMic.shift()());
  await page.click('#btn-settings');
  await page.click('[data-jump="location-group"]');
  assert.ok(await page.locator('#btn-refresh-location').isEnabled());
  const stop = page.getByRole('button', { name: '停止录像', exact: true });
  for (const viewport of [{ width: 402, height: 874 }, { width: 756, height: 352 }, { width: 320, height: 568 }]) {
    await page.setViewportSize(viewport);
    assert.equal(await stop.getAttribute('id'), 'panel-stop', 'only one accessible Stop');
    assert.ok(await stop.isEnabled());
    assert.ok(await stop.evaluate(button => {
      const r = button.getBoundingClientRect();
      return r.top >= 0 && r.bottom <= innerHeight && r.width >= 44 && r.height >= 44 &&
        button.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }));
  }
  await encodedClipReady(page);
  await page.waitForFunction(() => document.querySelector('#panel-elapsed').textContent !== '00:00');
  await page.evaluate(() => {
    const store = MediaStore;
    window.MediaStore = { ...store, async put(record) {
      await new Promise(resolve => { window.resumeSave = resolve; });
      return store.put(record);
    } };
  });
  await stop.click();
  await page.waitForFunction(() => !!window.resumeSave);
  assert.equal(await page.locator('#watermark-panel.show').count(), 0);
  assert.ok(await page.locator('#btn-settings').isDisabled());
  assert.equal(await page.evaluate(() => document.activeElement.id), 'shutter-btn');
  await page.evaluate(() => window.resumeSave());
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'preview-close');
  await page.click('#preview-close');
  await ready(page);
  assert.ok(await page.locator('#btn-settings').isEnabled());
  assert.equal(await page.evaluate(() => document.activeElement.id), 'shutter-btn');
});

test('an interruption while reading settings moves focus to playback and leaves no hidden sheet', async t => {
  const { page } = await setup(t, { mode: 'default', initialQuality: 'low' });
  await ready(page);
  await page.click('#shutter-btn');
  await encodedClipReady(page);
  await page.click('#btn-settings');
  await page.waitForSelector('#panel-stop:visible');
  await page.evaluate(() => document.querySelector('#camera-preview').srcObject.getVideoTracks()[0]
    .dispatchEvent(new Event('ended')));
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.locator('#watermark-panel.show, #watermark-panel-overlay.show').count(), 0);
  assert.equal(await page.evaluate(() => document.activeElement.id), 'preview-close');
  await page.click('#preview-close');
  await ready(page);
  await page.click('#btn-settings');
  assert.ok(await page.locator('#panel-stop').isHidden());
  assert.ok(await page.locator('#watermark-panel .panel-title').isVisible());
});

test('system Photos route shares the exact original under a local filename and never confirms a cancelled save', async t => {
  const { page, context } = await setup(t);
  await ready(page);
  const cdp = await context.newCDPSession(page);
  await cdp.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' });
  await page.evaluate(() => {
    navigator.canShare = ({files}) => files.length === 1 && files[0] instanceof File;
    navigator.share = async ({files}) => {
      window.sharedFile = files[0];
      window.withGesture = navigator.userActivation.isActive;
      throw new DOMException('Cancelled', 'AbortError');
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const main = page.locator('#preview-actions .primary');
  assert.match(await main.innerText(), /存入相册/);
  await main.click();
  const result = await page.evaluate(async () => {
    const original = await MediaStore.get((await MediaStore.list())[0].id);
    const bytes = new Uint8Array(await original.blob.arrayBuffer());
    const copy = new Uint8Array(await window.sharedFile.arrayBuffer());
    return { same: bytes.length === copy.length && bytes.every((x, i) => x === copy[i]), name: window.sharedFile.name,
      mime: window.sharedFile.type, gesture: window.withGesture, message: document.querySelector('#toast').textContent };
  });
  assert.match(result.name, /^水印_\d{4}-\d\d-\d\d_\d\d-\d\d-\d\d-\d{3}_\+0800\.jpg$/);
  assert.equal(result.mime, 'image/jpeg');
  assert.ok(result.same && result.gesture);
  assert.doesNotMatch(result.message, /已存入相册|保存成功/);
  assert.ok(await main.isEnabled());
});

test('a pending delete blocks a concurrent retry even after closing and reopening the preview', async t => {
  const { page } = await setup(t, { mode: 'default' });
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.click('#shutter-btn');
  await encodedClipReady(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await page.evaluate(() => {
    window.confirm = () => true;
    window.RecordingRecovery = { ...RecordingRecovery, discard: async () =>
      new Promise(resolve => { window.confirmCleanup = () => resolve(true); }) };
    window.retrySaveMode = 'normal';
  });
  await page.click('#preview-actions .danger');
  await page.waitForFunction(() => !!window.confirmCleanup);
  assert.ok(await page.locator('#preview-actions .retry').isDisabled());
  await page.click('#preview-close');
  await page.click('#btn-gallery');
  await page.click('.gallery-item');
  assert.equal(await page.locator('#preview-modal.show').count(), 0);
  await page.evaluate(() => window.confirmCleanup());
  await page.waitForSelector('.gallery-item', { state: 'detached' });
  assert.equal(await page.evaluate(() => window.retrySaveCalls), 1);
  await waitForStoredCount(page, 0);
});

test('returning to a preview after an external deletion preserves a last downloadable copy', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  await hide(page);
  await page.evaluate(async () => MediaStore.remove((await MediaStore.list())[0].id));
  await show(page);
  await page.waitForFunction(() => document.querySelector('.preview-heading small').textContent.includes('仅本页副本'));
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#preview-actions .primary')]);
  assert.ok((await fs.stat(await download.path())).size > 200);
  await waitForStoredCount(page, 0);
});

test('a stuck system share cannot trap a pending original or settle a later share', async t => {
  const { page } = await setup(t);
  await ready(page);
  await useRetryableStorageFailure(page);
  await page.evaluate(() => {
    navigator.canShare = () => true;
    window.shares = [];
    navigator.share = () => new Promise((resolve, reject) => shares.push({ resolve, reject }));
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const original = await retrySaveSnapshot(page);
  const album = page.getByRole('button', { name: '存入相册', exact: true });
  const download = page.getByRole('button', { name: '下载原文件', exact: true });
  const restore = page.getByRole('button', { name: /恢复操作/ });
  await page.clock.install();
  await album.click();
  assert.equal(await restore.count(), 0);
  assert.ok(await download.isDisabled());
  await page.clock.fastForward(6200);
  assert.equal(await page.evaluate(() => shares.length), 1);
  await restore.click();
  assert.ok(await download.isEnabled());
  const [copy] = await Promise.all([page.waitForEvent('download'), download.click()]);
  assert.equal(createHash('sha256').update(await fs.readFile(await copy.path())).digest('hex'), original.hash);
  assert.equal(await page.evaluate(() => shares.length), 1);
  await album.click();
  await page.evaluate(() => shares[0].reject(new DOMException('Late error', 'AbortError')));
  assert.ok(await download.isDisabled());
  await page.evaluate(() => shares[1].resolve());
  assert.ok(await download.isEnabled());
  await page.clock.fastForward(7000);
  assert.equal(await restore.count(), 0);
  assert.equal(await page.evaluate(() => shares.length), 2);
  assert.match(await page.locator('#preview-actions .primary').innerText(), /下载原文件/);
  await page.evaluate(() => { window.retrySaveMode = 'ok'; });
  await page.getByRole('button', { name: '重试存入本机', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('#preview-actions .primary')?.textContent.includes('存入相册'));
  assert.match(await page.locator('.preview-save-hint').textContent(), /存储图像/);
  assert.deepEqual(await retrySaveSnapshot(page, original.id), original);
});

test('review flags short clips, slow draws and truncated playback without presenting canvas FPS as file FPS', async t => {
  const { page } = await setup(t);
  await ready(page);
  await page.evaluate(async () => {
    const examples = [
      ['tap', 470, 8, 62], ['slow', 10000, 70, 310],
      ['stall', 10000, 210, 1260], ['normal', 10000, 235, 120],
    ];
    for (const [id, elapsedMs, compositedFrames, maxCompositorGapMs] of examples) {
      await MediaStore.put({ id, type: 'video', timestamp: Date.now(), blob: new Blob(['fixture'], { type: 'video/mp4' }),
        evidence: { elapsedMs, recording: { stopReason: 'manual', targetFrameRate: 24, compositedFrames, maxCompositorGapMs } } });
    }
  });
  await page.click('#btn-gallery');
  const note = page.locator('.preview-recording-hint');
  for (const [id, phrase] of [['tap', /不足 1 秒/], ['slow', /画面更新较慢/], ['stall', /长时间停顿/]]) {
    await page.locator('.gallery-item[data-id="' + id + '"]').click();
    assert.match(await note.innerText(), phrase);
    assert.doesNotMatch(await note.innerText(), /fps|帧率|掉帧/i);
    await page.click('#preview-close');
  }
  await page.locator('.gallery-item[data-id="normal"]').click();
  const media = page.locator('#preview-media-container video');
  await media.waitFor();
  assert.equal(await note.count(), 0);
  const duration = value => media.evaluate((video, value) => {
    Object.defineProperty(video, 'duration', { value, configurable: true });
    video.dispatchEvent(new Event('durationchange'));
  }, value);
  await duration(Infinity);
  assert.equal(await note.count(), 0);
  await duration(3);
  assert.match(await note.innerText(), /请核对结尾/);
  await duration(12000);
  assert.match(await note.innerText(), /时长异常/);
  assert.equal(await page.evaluate(async () => (await MediaStore.get('normal')).durationSeconds), undefined);
  await duration(9.95);
  assert.equal(await note.count(), 0);
  await page.waitForFunction(async () => (await MediaStore.get('normal')).durationSeconds === 9.95);
  await media.evaluate(video => {
    Object.defineProperty(video, 'readyState', { value: 2, configurable: true });
    video.dispatchEvent(new Event('loadeddata'));
  });
  assert.match(await note.innerText(), /未读到视频画面/);
  assert.ok(await page.getByRole('button', { name: '下载原文件', exact: true }).isEnabled());
});
