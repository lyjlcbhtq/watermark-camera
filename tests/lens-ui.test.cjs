const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium, webkit } = require('playwright');

let server, browser, origin;
before(async () => {
  const { createAppServer } = await import('../server.mjs');
  server = createAppServer({ basePath: '/watermark-camera/', apiKey: '' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port + '/watermark-camera/';
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await new Promise(resolve => server.close(resolve));
});

async function ready(page) {
  await page.waitForFunction(() => {
    const video = document.querySelector('#camera-preview');
    return video.srcObject?.active && video.readyState >= 2 && !!document.querySelector('#loading-overlay.hidden');
  });
}

async function openCamera(t, engine = chromium) {
  const engineBrowser = engine === chromium ? browser : await engine.launch();
  const context = await engineBrowser.newContext({
    viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true, reducedMotion: 'reduce',
  });
  t.after(async () => {
    await context.close();
    if (engine !== chromium) await engineBrowser.close();
  });
  // Only the camera and its hardware settings are simulated. Pointer handling,
  // stream lifecycle, compositing, video encoding and playback are real.
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'geolocation', { value: null });
    window.cameras = [];
    // WebKit may replace the mediaDevices wrapper between lens switches.
    MediaDevices.prototype.getUserMedia = async ({ video }) => {
      if (!video) return new Promise((resolve, reject) => {
        window.denyMic = () => reject(new DOMException('No microphone', 'NotAllowedError'));
      });
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 640;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(24);
      const track = stream.getVideoTracks()[0];
      const settings = { torch: false, zoom: 1, exposureMode: 'continuous', exposureCompensation: 0,
        focusMode: 'continuous', pointsOfInterest: [] };
      const source = { settings, track, calls: [] };
      cameras.push(source);
      const capabilities = {
        torch: [false, true], zoom: { min: 1, max: 4, step: 0.25 },
        exposureCompensation: { min: -1, max: 1, step: 0.5 }, focusMode: ['continuous'],
      };
      const nativeSettings = track.getSettings.bind(track);
      Object.defineProperties(track, {
        getCapabilities: { value: () => video.facingMode === 'user' ? {} : capabilities },
        getSettings: { value: () => ({ ...nativeSettings(), ...settings }) },
        getConstraints: { value: () => video },
        applyConstraints: { value: async request => {
          source.calls.push(request);
          if (window.denyLight && request.advanced[0].torch) {
            throw new DOMException('Camera did not grant light control', 'NotAllowedError');
          }
          if (window.holdTorch && request.advanced[0].torch) {
            await new Promise(resolve => { window.confirmTorch = resolve; });
          }
          Object.assign(settings, request.advanced[0]);
        } },
      });
      let frame = 0;
      function paint() {
        if (!stream.active) return;
        ctx.fillStyle = settings.torch ? '#5487bd' : '#163859';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#ffc211';
        ctx.fillRect((frame++ * 8) % 360, 320, 32, 32);
        setTimeout(paint, 45);
      }
      paint();
      return stream;
    };
    if (window.MediaRecorder) {
      const start = MediaRecorder.prototype.start;
      MediaRecorder.prototype.start = function (...args) {
        this.addEventListener('dataavailable', event => { if (event.data.size) window.hasClip = true; });
        return start.apply(this, args);
      };
    }
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught lens or camera errors'));
  await page.goto(origin);
  await ready(page);
  return page;
}

async function checkLayout(page) {
  const issues = await page.evaluate(() => {
    const problems = [];
    const rects = [];
    for (const element of document.querySelectorAll(
      '#top-bar button, #lens-dock button, #mode-bar:not(.busy) button, #mode-bar.busy, #bottom-bar button, #recording-timer, #toast.show'
    )) {
      if (!element.getClientRects().length || getComputedStyle(element).visibility === 'hidden') continue;
      const name = element.id || element.textContent.trim();
      const rect = element.getBoundingClientRect();
      if (rect.left < -0.5 || rect.top < -0.5 || rect.right > innerWidth + 0.5 || rect.bottom > innerHeight + 0.5) {
        problems.push([name, 'outside viewport', rect.toJSON()]);
      }
      if (element.matches('button')) {
        if (rect.width < 44 || rect.height < 44) problems.push([name, 'small hit area', rect.toJSON()]);
        if (!element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))) {
          problems.push([name, 'covered hit area']);
        }
      }
      for (const other of rects) {
        if (Math.min(other.rect.right, rect.right) - Math.max(other.rect.left, rect.left) > 0.5 &&
            Math.min(other.rect.bottom, rect.bottom) - Math.max(other.rect.top, rect.top) > 0.5) {
          problems.push([name, other.name, 'overlap']);
        }
      }
      rects.push({ name, rect });
    }
    return problems;
  });
  assert.deepEqual(issues, [], 'all controls must remain visible, separate and tappable at ' + JSON.stringify(page.viewportSize()));
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' hardware controls fit both orientations and release the lamp on a switch to an unsupported camera', {
    skip: engine === webkit && !process.env.TEST_WEBKIT && 'Set TEST_WEBKIT=1 to exercise WebKit',
  }, async t => {
    const page = await openCamera(t, engine);
    assert.equal(await page.evaluate(() => cameras[0].calls.length), 0);
    await checkLayout(page);
    await page.tap('#light-control');
    assert.equal(await page.locator('#light-control').getAttribute('aria-pressed'), 'true');
    await page.getByRole('button', { name: '镜头变焦 2×' }).tap();
    await page.tap('#exposure-control');
    assert.equal(await page.locator('#zoom-presets').isVisible(), false);
    await checkLayout(page);
    await page.tap('#ev-up');
    assert.equal(await page.locator('#ev-reset').textContent(), '+0.5 EV');
    await page.tap('#ev-up');
    assert.equal(await page.locator('#ev-up').isDisabled(), true);
    await page.setViewportSize({ width: 568, height: 320 });
    await checkLayout(page);
    await page.tap('#ev-reset');
    await page.tap('#ev-down');
    assert.equal(await page.locator('#ev-reset').textContent(), '-0.5 EV');
    await page.tap('#exposure-control');
    await checkLayout(page);
    const before = await page.evaluate(() => cameras[0].settings);
    assert.equal(before.torch, true);
    assert.equal(before.zoom, 2);
    assert.equal(before.exposureCompensation, -0.5);
    // In this landscape viewport the vertical source occupies x=194..374.
    await page.touchscreen.tap(100, 160);
    assert.deepEqual(await page.evaluate(() => cameras[0].settings.pointsOfInterest), []);
    await page.touchscreen.tap(239, 120);
    await page.waitForSelector('#focus-indicator:visible', { timeout: 2500 });
    const [point] = await page.evaluate(() => cameras[0].settings.pointsOfInterest);
    assert.ok(Math.abs(point.x - 0.25) < 0.01 && Math.abs(point.y - 0.375) < 0.01, JSON.stringify(point));
    await page.tap('#btn-switch-camera');
    await ready(page);
    assert.deepEqual(await page.evaluate(() => [cameras[0].track.readyState, cameras[0].settings.torch]), ['ended', false]);
    assert.equal(await page.locator('#focus-indicator').isVisible(), false);
    assert.equal(await page.locator('#lens-dock').isVisible(), false);
    await page.touchscreen.tap(284, 160);
    assert.equal(await page.evaluate(() => cameras[1].calls.length), 0, 'a track with no capabilities never receives adjustments');
    await page.tap('#btn-switch-camera');
    await ready(page);
    assert.equal(await page.locator('#light-control').getAttribute('aria-pressed'), 'false');
    assert.equal(await page.locator('#zoom-presets [aria-pressed=true]').textContent(), '1×');
    await page.tap('#light-control');
    await page.tap('#btn-gallery');
    assert.deepEqual(await page.evaluate(() => [cameras[2].track.readyState, cameras[2].settings.torch]), ['ended', false]);
  });
}

test('a two-finger zoom submits one real device adjustment without also triggering tap focus', async t => {
  const page = await openCamera(t);
  const touch = await page.context().newCDPSession(page);
  const send = (type, xs) => touch.send('Input.dispatchTouchEvent', {
    type, touchPoints: xs.map((x, id) => ({ x, y: 256, id })),
  });
  await send('touchStart', [130, 190]);
  await send('touchMove', [120, 200]);
  await send('touchMove', [100, 220]);
  await send('touchEnd', []);
  await page.waitForFunction(() => cameras[0].settings.zoom === 2, null, { timeout: 3000 });
  assert.equal(await page.locator('#zoom-presets [aria-pressed=true]').textContent(), '2×');
  assert.deepEqual(await page.evaluate(() => cameras[0].calls.map(c => c.advanced[0])), [{ zoom: 2 }]);
  await checkLayout(page);
});

test('the full-screen crop preserves source-relative focus coordinates and lens controls avoid safe areas', async t => {
  const page = await openCamera(t);
  await page.setViewportSize({ width: 402, height: 874 });
  await page.evaluate(() => {
    const root = document.documentElement.style;
    root.setProperty('--camera-safe-top', '59px');
    root.setProperty('--home', '34px');
  });
  await page.tap('#exposure-control');
  await checkLayout(page);
  await page.tap('#quick-quality');
  await page.tap('#btn-camera-fit');
  await page.tap('[data-close-panel="watermark-panel"]');
  await page.setViewportSize({ width: 874, height: 402 });
  await page.evaluate(() => {
    const root = document.documentElement.style;
    root.setProperty('--camera-safe-top', '0px');
    root.setProperty('--camera-safe-left', '59px');
    root.setProperty('--camera-safe-right', '59px');
    root.setProperty('--home', '21px');
  });
  await page.waitForFunction(() => document.querySelector('#camera-preview').getBoundingClientRect().width >= innerWidth - 1);
  await checkLayout(page);
  await page.touchscreen.tap(219, 120);
  await page.waitForFunction(() => cameras[0].settings.pointsOfInterest.length === 1);
  const [point] = await page.evaluate(() => cameras[0].settings.pointsOfInterest);
  const expected = { x: 219 / 874, y: 0.5 + (120 - 201) / (874 * 640 / 360) };
  assert.ok(Math.abs(point.x - expected.x) < 0.01 && Math.abs(point.y - expected.y) < 0.01, JSON.stringify(point));
});

test('a rejected torch hides only that control, the warning stays clear of the remaining controls, and the photo shutter works', async t => {
  const page = await openCamera(t);
  await page.evaluate(() => { window.denyLight = true; });
  await page.tap('#light-control');
  await page.waitForSelector('#light-control', { state: 'hidden' });
  assert.match(await page.locator('#toast').textContent(), /补光灯/);
  assert.equal(await page.locator('#toast.show').count(), 1);
  await checkLayout(page);
  await page.setViewportSize({ width: 568, height: 320 });
  await checkLayout(page);
  await page.getByRole('button', { name: '镜头变焦 2×' }).tap();
  await page.tap('[data-mode="photo"]');
  await page.tap('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  assert.deepEqual(await page.evaluate(async () => [
    cameras[0].settings.zoom, cameras[0].settings.torch, cameras[0].track.readyState, (await MediaStore.list())[0].type,
  ]), [2, false, 'ended', 'photo']);
});

test('a slow lamp cannot block the shutter, only lighting remains adjustable while recording, and stop saves the clip', async t => {
  const page = await openCamera(t);
  await page.tap('#exposure-control');
  await page.tap('#ev-up');
  await page.evaluate(() => { window.holdTorch = true; });
  await page.tap('#light-control');
  await page.waitForFunction(() => typeof window.confirmTorch === 'function');
  assert.equal(await page.locator('#light-control').isDisabled(), true);
  await page.tap('#shutter-btn');
  await page.waitForFunction(() => typeof window.denyMic === 'function');
  assert.equal(await page.locator('#exposure-controls').isVisible(), false);
  assert.equal(await page.locator('#zoom-presets').isVisible(), false);
  await page.evaluate(() => { window.holdTorch = false; window.confirmTorch(); window.denyMic(); });
  await page.waitForSelector('#shutter-btn.recording');
  await page.waitForSelector('#light-control[aria-pressed=true]');
  assert.equal(await page.locator('#exposure-control').isVisible(), false);
  assert.equal(await page.locator('#zoom-presets').isVisible(), false);
  await checkLayout(page);
  await page.touchscreen.tap(160, 240);
  assert.deepEqual(await page.evaluate(() => cameras[0].settings.pointsOfInterest), []);
  await page.tap('#light-control');
  assert.equal(await page.evaluate(() => cameras[0].settings.torch), false);
  await page.setViewportSize({ width: 568, height: 320 });
  await checkLayout(page);
  await page.tap('#light-control');
  assert.equal(await page.evaluate(() => cameras[0].settings.torch), true);
  await page.waitForFunction(() => window.hasClip);
  await page.tap('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await page.waitForFunction(() => document.querySelector('#preview-modal video').readyState >= 2);
  assert.deepEqual(await page.evaluate(async () => {
    const list = await MediaStore.list();
    const video = await MediaStore.get(list[0].id);
    return [list.length, video.blob.size > 0, video.evidence.recording.stopReason,
      cameras[0].track.readyState, cameras[0].settings.torch];
  }), [1, true, 'manual', 'ended', false]);
});
