const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

let browser, server, origin;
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

async function openCamera(t, options = {}) {
  const page = await browser.newPage({
    viewport: { width: 320, height: 568 }, hasTouch: true, isMobile: true,
    serviceWorkers: 'block', reducedMotion: 'reduce',
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => {
    await page.close();
    assert.deepEqual(errors, [], 'no uncaught errors in the capture lifecycle');
  });
  await page.clock.install();
  await page.addInitScript(config => {
    localStorage.setItem('watermark-camera-settings:/watermark-camera/', JSON.stringify({
      quality: 'eco', recordAudio: false, showLocation: true,
    }));
    window.cameraPermission = config.camera || 'granted';
    window.locationDenied = !!config.locationDenied;
    window.cameraRequests = 0;
    window.locationRequests = 0;
    window.cameras = [];
    Object.defineProperty(navigator, 'geolocation', { value: {
      getCurrentPosition(success, failure) {
        locationRequests++;
        if (locationDenied) failure({ code: 1 });
        else success({ timestamp: Date.now(), coords: { latitude: 30, longitude: 120, accuracy: 8 } });
      },
    } });
    MediaDevices.prototype.getUserMedia = async ({ video }) => {
      if (!video) throw new Error('Unexpected microphone request');
      cameraRequests++;
      if (cameraPermission === 'denied') throw new DOMException('Denied', 'NotAllowedError');
      if (cameraPermission === 'pending') await new Promise(resolve => { window.approve = resolve; });
      // Exercise actual track lifecycle with a very small source, no real camera.
      const canvas = document.createElement('canvas');
      canvas.width = 90;
      canvas.height = 160;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(3);
      const track = stream.getVideoTracks()[0];
      const camera = { track, light: false };
      cameras.push(camera);
      const settings = track.getSettings.bind(track);
      Object.defineProperties(track, {
        getCapabilities: { value: () => ({ torch: true }) },
        getSettings: { value: () => ({ ...settings(), torch: camera.light }) },
        applyConstraints: { value: async request => { camera.light = request.advanced[0].torch; } },
      });
      function paint() {
        if (!stream.active) return;
        ctx.fillStyle = camera.light ? '#4589bd' : '#182431';
        ctx.fillRect(0, 0, 90, 160);
        setTimeout(paint, 300);
      }
      paint();
      return stream;
    };
    if (config.stalledStop) {
      window.MediaRecorder = class {
        static isTypeSupported(type) { return type === 'video/mp4'; }
        constructor(stream, options) {
          this.stream = stream;
          this.mimeType = options.mimeType;
          this.state = 'inactive';
          window.encoder = this;
        }
        start() { this.state = 'recording'; }
        stop() { this.state = 'inactive'; /* deliberately omit onstop */ }
      };
    }
  }, options);
  await page.route('**/api/reverse-geocode?**', route => route.fulfill({ json: {
    status: '1', regeocode: { formatted_address: '已更新地点' },
  } }));
  await page.goto(origin);
  return page;
}

async function ready(page) {
  await page.waitForFunction(() => !!document.querySelector('#loading-overlay.hidden') &&
    document.querySelector('#camera-preview').srcObject?.active &&
    document.querySelector('#camera-preview').readyState >= 2);
}

async function backgroundRoundTrip(page) {
  for (const hidden of [true, false]) {
    await page.evaluate(value => {
      Object.defineProperty(document, 'hidden', { configurable: true, value });
      document.dispatchEvent(new Event('visibilitychange'));
    }, hidden);
  }
}

test('GPS waits for camera permission and the first usable frame', async t => {
  const page = await openCamera(t, { camera: 'pending' });
  await page.waitForFunction(() => !!window.approve);
  await page.clock.fastForward(6000);
  assert.deepEqual(await page.evaluate(() => [cameraRequests, locationRequests]), [1, 0]);
  await page.evaluate(() => window.approve());
  await ready(page);
  assert.equal(await page.evaluate(() => locationRequests), 1);
});

test('a denied camera still allows opening a saved photo and only retries on explicit request', async t => {
  const page = await openCamera(t, { camera: 'denied' });
  await page.waitForSelector('#camera-retry:visible');
  assert.deepEqual(await page.evaluate(() => [cameraRequests, locationRequests]), [1, 0]);
  await page.evaluate(async () => {
    const canvas = document.createElement('canvas');
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg'));
    await MediaStore.put({ id: 'old', type: 'photo', blob, timestamp: Date.now() });
  });
  await page.tap('#btn-gallery');
  await page.tap('.gallery-item[data-id="old"]');
  await page.waitForFunction(() => document.querySelector('#preview-modal.show img')?.naturalWidth > 0);
  await page.tap('#preview-close');
  await page.tap('[data-close-panel="gallery-panel"]');
  assert.deepEqual(await page.evaluate(() => [cameraRequests, locationRequests]), [1, 0]);
  await backgroundRoundTrip(page);
  assert.deepEqual(await page.evaluate(() => [cameraRequests, locationRequests]), [1, 0]);
  await page.evaluate(() => { window.cameraPermission = 'granted'; });
  await page.tap('#camera-retry');
  await ready(page);
  assert.deepEqual(await page.evaluate(() => [cameraRequests, locationRequests]), [2, 1]);
});

test('a denied location is not retried after gallery or background until a manual refresh', async t => {
  const page = await openCamera(t, { locationDenied: true });
  await ready(page);
  assert.equal(await page.evaluate(() => locationRequests), 1);
  await page.tap('#btn-gallery');
  await page.tap('[data-close-panel="gallery-panel"]');
  await ready(page);
  assert.equal(await page.evaluate(() => locationRequests), 1);
  await backgroundRoundTrip(page);
  await ready(page);
  assert.equal(await page.evaluate(() => locationRequests), 1);
  await page.tap('#btn-settings');
  await page.tap('[data-jump="location-group"]');
  await page.evaluate(() => { window.locationDenied = false; });
  await page.tap('#btn-refresh-location');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('已更新地点'));
  assert.equal(await page.evaluate(() => locationRequests), 2);
});

test('three-minute idle pause survives a background round trip without lighting up or requesting GPS', async t => {
  const page = await openCamera(t);
  await ready(page);
  await page.tap('#light-control');
  assert.equal(await page.evaluate(() => cameras[0].light), true);
  await page.clock.fastForward(181500);
  assert.deepEqual(await page.evaluate(() => [cameras[0].track.readyState, cameras[0].light]), ['ended', false]);
  const before = await page.evaluate(() => [cameraRequests, locationRequests]);
  await backgroundRoundTrip(page);
  await page.clock.fastForward(1500);
  assert.deepEqual(await page.evaluate(() => [cameraRequests, locationRequests]), before);
  assert.equal(await page.locator('#camera-retry').textContent(), '继续取景');
  await page.tap('#camera-retry');
  await ready(page);
  assert.deepEqual(await page.evaluate(() => [cameras.length, cameras[1].light]), [2, false]);
  assert.equal(await page.locator('#shutter-btn.recording').count(), 0);
});

test('manual stop immediately releases the source and lamp even while awaiting a missing encoder stop event', async t => {
  const page = await openCamera(t, { stalledStop: true });
  await ready(page);
  await page.tap('#light-control');
  await page.tap('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.equal(await page.evaluate(() => cameras[0].light), true);
  await page.evaluate(() => window.encoder.ondataavailable({ data: new Blob(['saved piece'], { type: 'video/mp4' }) }));
  await page.tap('#shutter-btn');
  assert.equal(await page.locator('#shutter-btn').getAttribute('aria-busy'), 'true');
  assert.deepEqual(await page.evaluate(() => [encoder.state, cameras[0].track.readyState, cameras[0].light]),
    ['inactive', 'ended', false]);
  await page.clock.fastForward(5001);
  await page.waitForSelector('#preview-modal.show');
  assert.deepEqual(await page.evaluate(async () => {
    const [item] = await MediaStore.list();
    const record = await MediaStore.get(item.id);
    return [await record.blob.text(), record.evidence.recording.stopReason, record.evidence.recording.interrupted];
  }), ['saved piece', 'manual', true]);
});
