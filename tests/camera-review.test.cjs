const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

let browser, server, origin;
const root = path.resolve(__dirname, '..');
before(async () => {
  server = http.createServer(async (req, res) => {
    try {
      const pathname = new URL(req.url, 'http://localhost').pathname;
      const file = path.resolve(root, '.' + (pathname === '/' ? '/index.html' : pathname));
      if (!file.startsWith(root + path.sep)) { res.writeHead(404).end(); return; }
      const body = await fs.readFile(file);
      const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }[path.extname(file)];
      res.writeHead(200, { 'Content-Type': type || 'application/octet-stream' });
      res.end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
});
after(async () => {
  await browser?.close();
  await new Promise(resolve => server?.close(resolve));
});

async function recordingPage(t, init) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (success, error) => error({ code: 1 });
    const nativeStart = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function(...args) {
      const state = { chunks: 0 };
      window.nativeRecordingState = state;
      this.addEventListener('dataavailable', event => {
        if (event.data.size) state.chunks++;
      });
      return nativeStart.apply(this, args);
    };
  });
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught recording errors'));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden') &&
    document.querySelector('#camera-preview').readyState >= 2);
  await page.click('[data-mode="video"]');
  return page;
}

// Stopping before the native encoder has produced a frame may yield a valid empty
// result. Tests expecting a saved clip wait for data, not a guessed delay.
async function encodedClip(page) {
  await page.waitForFunction(() => window.nativeRecordingState?.chunks > 0);
}

test('unsupported codec construction and start fall back to browser defaults without stale callbacks', async t => {
  const page = await recordingPage(t, () => {
    window.codecAttempts = [];
    window.codecRecorders = [];
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type.startsWith('video/mp4'); }
      constructor(stream, options) {
        window.codecAttempts.push(options.mimeType || 'default');
        if (options.mimeType?.includes('codecs=')) throw new DOMException('Codec unavailable', 'NotSupportedError');
        this.stream = stream;
        this.mimeType = options.mimeType || 'video/webm';
        this.state = 'inactive';
        window.codecRecorders.push(this);
      }
      start() {
        this.state = 'recording';
        if (this.mimeType === 'video/mp4') {
          window.failedCodecCallbacks = { data: this.ondataavailable, stop: this.onstop, error: this.onerror };
          throw new TypeError('Codec rejected at startup');
        }
      }
      stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob(['complete clip'], { type: this.mimeType }) });
        this.onstop?.();
      }
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.deepEqual(await page.evaluate(() => window.codecAttempts), [
    'video/mp4;codecs=avc1.42E028,mp4a.40.2', 'video/mp4', 'default',
  ]);
  assert.equal(await page.evaluate(() => window.codecRecorders[1].stream.getTracks().every(track => track.readyState === 'live')), true);
  await page.evaluate(() => {
    window.failedCodecCallbacks.data({ data: new Blob(['stale clip'], { type: 'video/mp4' }) });
    window.failedCodecCallbacks.stop();
    window.failedCodecCallbacks.error();
  });
  assert.equal(await page.locator('#shutter-btn').evaluate(button => button.classList.contains('recording')), true);
  assert.equal(await page.locator('#preview-modal').evaluate(modal => modal.classList.contains('show')), false);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(() => window.codecRecorders[1].stream.getTracks().every(track => track.readyState === 'ended')), true);
  const stored = await page.evaluate(async () => {
    const items = await MediaStore.list();
    const record = await MediaStore.get(items[0].id);
    return { type: record.blob.type, text: await record.blob.text() };
  });
  assert.deepEqual(stored, { type: 'video/webm', text: 'complete clip' });
});

test('failure of every recording format releases the microphone and allows a later retry', async t => {
  const page = await recordingPage(t, () => {
    const NativeRecorder = window.MediaRecorder;
    window.rejectFormats = true;
    window.recordingAudioTracks = [];
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      const media = await getMedia(constraints);
      window.recordingAudioTracks.push(...media.getAudioTracks());
      return media;
    };
    window.MediaRecorder = class {
      static isTypeSupported(type) { return NativeRecorder.isTypeSupported(type); }
      constructor(stream, options) {
        if (window.rejectFormats) throw new DOMException('Unavailable', 'NotSupportedError');
        return new NativeRecorder(stream, options);
      }
    };
  });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.recordingAudioTracks.length > 0 &&
    window.recordingAudioTracks.every(track => track.readyState === 'ended'));
  assert.equal(await page.locator('#shutter-btn').evaluate(button => button.classList.contains('recording')), false);
  assert.match(await page.locator('#toast').textContent(), /录像启动失败/);
  await page.evaluate(() => { window.rejectFormats = false; });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClip(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
});

test('silent capture remains labelled and microphone interruptions stay visible through recording', async t => {
  const page = await recordingPage(t, () => {
    window.denyRecordingMic = true;
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (constraints.audio && window.denyRecordingMic) throw new DOMException('Denied', 'NotAllowedError');
      const media = await getMedia(constraints);
      if (constraints.audio) window.recordingAudioTrack = media.getAudioTracks()[0];
      return media;
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.equal(await page.locator('#recording-audio-status').textContent(), '无声');
  await encodedClip(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await page.click('#preview-close');
  await page.waitForFunction(() => document.querySelector('#camera-preview').readyState >= 2 &&
    document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.evaluate(() => { window.denyRecordingMic = false; });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.equal(await page.locator('#recording-audio-status').textContent(), '麦克风开');
  await page.evaluate(() => {
    Object.defineProperty(window.recordingAudioTrack, 'muted', { configurable: true, value: true });
    window.recordingAudioTrack.dispatchEvent(new Event('mute'));
  });
  assert.equal(await page.locator('#recording-audio-status').textContent(), '音频中断');
  assert.equal(await page.locator('#shutter-btn').evaluate(button => button.classList.contains('recording')), true);
  await page.evaluate(() => {
    Object.defineProperty(window.recordingAudioTrack, 'muted', { configurable: true, value: false });
    window.recordingAudioTrack.dispatchEvent(new Event('unmute'));
  });
  assert.equal(await page.locator('#recording-audio-status').textContent(), '麦克风开');
  await encodedClip(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await page.waitForFunction(() => document.querySelector('#toast').textContent.includes('期间声音曾中断'));
  assert.equal(await page.locator('#recording-audio-status').textContent(), '');
});

test('an empty native clip reports failure, releases tracks, and permits the next recording', async t => {
  const page = await recordingPage(t, () => {
    window.emptyClipRecorders = [];
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type === 'video/mp4'; }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options.mimeType;
        this.state = 'inactive';
        this.empty = window.emptyClipRecorders.length === 0;
        window.emptyClipRecorders.push(this);
      }
      start() { this.state = 'recording'; }
      stop() {
        this.state = 'inactive';
        this.ondataavailable?.({ data: new Blob(this.empty ? [] : ['next clip'], { type: this.mimeType }) });
        this.onstop?.();
      }
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.click('#shutter-btn');
  await page.waitForFunction(() => document.querySelector('#toast').textContent === '录制未完成，请重试');
  assert.equal(await page.locator('#preview-modal').evaluate(modal => modal.classList.contains('show')), false);
  assert.equal(await page.evaluate(async () => (await MediaStore.list()).length), 0);
  assert.equal(await page.evaluate(() => window.emptyClipRecorders[0].stream.getTracks().every(track => track.readyState === 'ended')), true);
  await page.waitForFunction(() => document.querySelector('#camera-preview').readyState >= 2 &&
    document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(async () => {
    const records = await MediaStore.list();
    return records.length === 1 && await (await MediaStore.get(records[0].id)).blob.text() === 'next clip';
  }), true);
});

test('late wake locks are released and cannot attach to a newer recording', async t => {
  const page = await recordingPage(t, () => {
    window.pendingWakeLocks = [];
    window.fakeWakeLocks = [];
    Object.defineProperty(navigator, 'wakeLock', { configurable: true, value: {
      request(type) {
        if (type !== 'screen') throw new TypeError('Unexpected lock type');
        return new Promise(resolve => window.pendingWakeLocks.push(resolve));
      },
    } });
    window.resolveWakeLock = index => {
      const lock = { released: false, release() { this.released = true; return Promise.resolve(); } };
      window.fakeWakeLocks[index] = lock;
      window.pendingWakeLocks[index](lock);
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClip(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  await page.click('#preview-close');
  await page.waitForFunction(() => document.querySelector('#camera-preview').readyState >= 2 &&
    document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.evaluate(() => { window.resolveWakeLock(0); window.resolveWakeLock(1); });
  assert.equal(await page.evaluate(() => window.fakeWakeLocks[0].released), true);
  assert.equal(await page.evaluate(() => window.fakeWakeLocks[1].released), false);
  await encodedClip(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(() => window.fakeWakeLocks[1].released), true);
});

test('a recorder that never finishes cannot block capture forever or corrupt the next recording', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (success, error) => error({ code: 1 });
    window.recorders = [];
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type === 'video/mp4'; }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options.mimeType;
        this.state = 'inactive';
        window.recorders.push(this);
      }
      start() { this.state = 'recording'; }
      // Simulate a native encoder that accepts stop but never emits its final event.
      stop() { this.state = 'inactive'; }
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await page.evaluate(() => {
    window.oldRecorderCallbacks = { data: window.recorders[0].ondataavailable, stop: window.recorders[0].onstop };
  });
  await page.click('#shutter-btn');
  // Recovery must release the microphone and generated video track even when
  // the browser encoder fails to send onstop (seen after native interruptions).
  await page.waitForFunction(() => window.recorders[0].stream.getTracks().every(track => track.readyState === 'ended'), null, { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden') &&
    document.querySelector('#camera-preview').readyState >= 2 &&
    document.querySelector('#camera-preview').srcObject?.getVideoTracks()[0]?.readyState === 'live');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.equal(await page.evaluate(() => window.recorders.length), 2);
  // A late completion belongs to the abandoned session, never the current one.
  await page.evaluate(() => {
    window.oldRecorderCallbacks.data({ data: new Blob(['old recording'], { type: 'video/mp4' }) });
    window.oldRecorderCallbacks.stop();
  });
  assert.equal(await page.locator('#shutter-btn').evaluate(el => el.classList.contains('recording')), true);
  assert.equal(await page.locator('#preview-modal').evaluate(el => el.classList.contains('show')), false);
  assert.equal(await page.evaluate(() => window.recorders[1].stream.getTracks().every(track => track.readyState === 'live')), true);
  assert.deepEqual(errors, []);
});

test('a transient camera mute can recover; a persistent mute releases the camera and exposes retry', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (success, error) => error({ code: 1 });
  });
  const page = await context.newPage();
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.evaluate(() => {
    window.originalTrack = document.querySelector('#camera-preview').srcObject.getVideoTracks()[0];
    Object.defineProperty(window.originalTrack, 'muted', { configurable: true, value: true });
    window.originalTrack.dispatchEvent(new Event('mute'));
    Object.defineProperty(window.originalTrack, 'muted', { configurable: true, value: false });
    window.originalTrack.dispatchEvent(new Event('unmute'));
  });
  assert.equal(await page.evaluate(() => window.originalTrack.readyState), 'live');
  assert.equal(await page.locator('#camera-preview').evaluate(video => video.srcObject.getVideoTracks()[0] === window.originalTrack), true);
  await page.evaluate(() => {
    Object.defineProperty(window.originalTrack, 'muted', { configurable: true, value: true });
    window.originalTrack.dispatchEvent(new Event('mute'));
  });
  await page.waitForSelector('#camera-retry:visible');
  assert.equal(await page.evaluate(() => window.originalTrack.readyState), 'ended');
  await page.click('#camera-retry');
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden'));
});

async function limitedRecordingPage(t) {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (success, error) => error({ code: 1 });
    // Keep the time/byte-boundary fixtures on the original 720p profile.
    localStorage.setItem('watermark-camera-settings:/', JSON.stringify({ quality: 'eco' }));
    window.limitRecorders = [];
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type === 'video/mp4'; }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options.mimeType;
        this.state = 'inactive';
        this.stopCalls = 0;
        window.limitRecorders.push(this);
      }
      start() { this.state = 'recording'; }
      emit(value) {
        this.ondataavailable?.({ data: new Blob([typeof value === 'number' ? new Uint8Array(value) : value], { type: this.mimeType }) });
      }
      stop() {
        this.stopCalls++;
        this.state = 'inactive';
        this.emit('final encoded data');
        this.onstop?.();
      }
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught recording errors'));
  await page.clock.install();
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  return page;
}

async function savedLimitRecording(page) {
  await page.waitForSelector('#preview-modal.show video');
  return page.evaluate(async () => {
    const list = await MediaStore.list();
    const record = await MediaStore.get(list[0].id);
    const recorder = window.limitRecorders[window.limitRecorders.length - 1];
    return { count: list.length, bytes: record.blob.size, tail: await record.blob.slice(-18).text(),
      details: record.evidence.recording, stopCalls: recorder.stopCalls, state: recorder.state,
      tracksEnded: recorder.stream.getTracks().every(track => track.readyState === 'ended') };
  });
}

test('recording stops at three minutes when no periodic data event arrives and preserves final data', async t => {
  const page = await limitedRecordingPage(t);
  await page.clock.fastForward(3 * 60 * 1000);
  const saved = await savedLimitRecording(page);
  assert.equal(saved.details.stopReason, 'data-delay');
  assert.equal(saved.tail, 'final encoded data');
  assert.equal(saved.count, 1);
  assert.equal(saved.stopCalls, 1);
  assert.equal(saved.state, 'inactive');
  assert.equal(saved.tracksEnded, true);
  assert.match(await page.locator('.preview-recording-hint').textContent(), /控制本段大小.*提前结束/);
});

test('empty encoder events do not postpone the no-data safety deadline', async t => {
  const page = await limitedRecordingPage(t);
  for (let minute = 0; minute < 2; minute++) {
    await page.clock.fastForward(60 * 1000);
    await page.evaluate(() => window.limitRecorders[0].emit(''));
  }
  await page.clock.fastForward(60 * 1000);
  const saved = await savedLimitRecording(page);
  assert.equal(saved.details.stopReason, 'data-delay');
  assert.equal(saved.bytes, 18);
  assert.equal(saved.stopCalls, 1);
});

test('regular encoder data permits recording past three minutes and saves once at five minutes', async t => {
  const page = await limitedRecordingPage(t);
  for (let minute = 1; minute <= 4; minute++) {
    await page.clock.fastForward(60 * 1000);
    assert.equal(await page.evaluate(() => window.limitRecorders[0].state), 'recording');
    await page.evaluate(() => window.limitRecorders[0].emit('chunk'));
  }
  await page.clock.fastForward(60 * 1000);
  const saved = await savedLimitRecording(page);
  assert.equal(saved.details.stopReason, 'duration-limit');
  assert.equal(saved.details.durationLimitMs, 5 * 60 * 1000);
  assert.equal(saved.bytes, 4 * 5 + 18);
  assert.equal(saved.tail, 'final encoded data');
  assert.equal(saved.count, 1);
  assert.equal(saved.stopCalls, 1);
  assert.equal(saved.tracksEnded, true);
  assert.match(await page.locator('.preview-recording-hint').textContent(), /时长上限.*自动结束/);
});

test('stalled delivery near the capacity limit ends early without discarding the final chunk', async t => {
  const page = await limitedRecordingPage(t);
  await page.evaluate(() => window.limitRecorders[0].emit(60 * 1024 * 1024));
  await page.clock.fastForward(10 * 1000);
  assert.equal(await page.evaluate(() => window.limitRecorders[0].state), 'recording');
  await page.clock.fastForward(10 * 1000);
  const saved = await savedLimitRecording(page);
  assert.equal(saved.details.stopReason, 'data-delay');
  assert.equal(saved.bytes, 60 * 1024 * 1024 + 18);
  assert.equal(saved.tail, 'final encoded data');
  assert.equal(saved.stopCalls, 1);
  assert.equal(saved.tracksEnded, true);
});

test('the byte limit stops once and keeps the oversized chunk plus final encoder output', async t => {
  const page = await limitedRecordingPage(t);
  await page.evaluate(() => window.limitRecorders[0].emit(64 * 1024 * 1024 + 100));
  const saved = await savedLimitRecording(page);
  assert.equal(saved.details.stopReason, 'size-limit');
  assert.equal(saved.bytes, 64 * 1024 * 1024 + 118);
  assert.equal(saved.tail, 'final encoded data');
  assert.equal(saved.count, 1);
  assert.equal(saved.stopCalls, 1);
  assert.equal(saved.tracksEnded, true);
  assert.match(await page.locator('.preview-recording-hint').textContent(), /容量/);
});

test('old recording deadlines and callbacks cannot stop a later recording', async t => {
  const page = await limitedRecordingPage(t);
  await page.evaluate(() => {
    const recorder = window.limitRecorders[0];
    window.oldLimitCallbacks = { data: recorder.ondataavailable, stop: recorder.onstop, error: recorder.onerror };
  });
  await page.clock.fastForward(2 * 60 * 1000);
  await page.click('#shutter-btn');
  assert.equal((await savedLimitRecording(page)).details.stopReason, 'manual');
  await page.click('#preview-close');
  await page.waitForFunction(() => document.querySelector('#camera-preview').readyState >= 2 &&
    document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  for (let minute = 0; minute < 4; minute++) {
    await page.clock.fastForward(60 * 1000);
    await page.evaluate(() => {
      window.oldLimitCallbacks.data({ data: new Blob(['stale data']) });
      window.oldLimitCallbacks.stop();
      window.oldLimitCallbacks.error();
      window.limitRecorders[1].emit('current');
    });
    assert.equal(await page.evaluate(() => window.limitRecorders[1].state), 'recording');
  }
  await page.click('#shutter-btn');
  const saved = await savedLimitRecording(page);
  assert.equal(saved.count, 2);
  assert.equal(saved.details.stopReason, 'manual');
  assert.equal(saved.bytes, 4 * 7 + 18);
  assert.equal(saved.stopCalls, 1);
  assert.equal(saved.tracksEnded, true);
});

test('an initial recording frame failure clears the timer and microphone without leaving the shutter busy', async t => {
  const context = await browser.newContext();
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (success, error) => error({ code: 1 });
    window.activeRecordingTimers = new Set();
    window.audioTracks = [];
    const interval = window.setInterval.bind(window);
    const clear = window.clearInterval.bind(window);
    window.setInterval = (callback, delay, ...args) => {
      const id = interval(callback, delay, ...args);
      if (window.inspectRecordingTimers) window.activeRecordingTimers.add(id);
      return id;
    };
    window.clearInterval = id => {
      window.activeRecordingTimers.delete(id);
      clear(id);
    };
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async options => {
      const stream = await getMedia(options);
      window.audioTracks.push(...stream.getAudioTracks());
      return stream;
    };
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    let videoDraws = 0;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      if (source instanceof HTMLVideoElement && ++videoDraws === 2) {
        window.injectedFrameFailure = true;
        throw new DOMException('Interrupted video frame', 'InvalidStateError');
      }
      return draw.call(this, source, ...args);
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden'));
  await page.evaluate(() => { window.inspectRecordingTimers = true; });
  await page.click('[data-mode="video"]');
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.injectedFrameFailure &&
    window.audioTracks.every(track => track.readyState === 'ended') &&
    !document.querySelector('#shutter-btn').classList.contains('recording'));
  assert.equal(await page.evaluate(() => window.activeRecordingTimers.size), 0);
  assert.equal(await page.locator('#recording-timer').evaluate(el => el.classList.contains('show')), false);
  assert.deepEqual(errors, []);
});

test('granting microphone access during a short camera mute starts once the same camera recovers', async t => {
  const page = await recordingPage(t, () => {
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      const media = await getMedia(constraints);
      if (constraints.audio) {
        window.grantedMic = media.getAudioTracks()[0];
        const camera = document.querySelector('#camera-preview').srcObject.getVideoTracks()[0];
        Object.defineProperty(camera, 'muted', { configurable: true, value: true });
        camera.dispatchEvent(new Event('mute'));
        window.resumeMutedCamera = () => {
          delete camera.muted;
          camera.dispatchEvent(new Event('unmute'));
        };
      }
      return media;
    };
  });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.resumeMutedCamera !== undefined);
  const state = await page.evaluate(() => {
    const before = [window.grantedMic.readyState, !!document.querySelector('#shutter-btn.recording')];
    window.resumeMutedCamera();
    return before;
  });
  assert.deepEqual(state, ['live', false], 'keep the granted microphone without recording muted frames');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClip(page);
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show video');
  assert.equal(await page.evaluate(() => window.grantedMic.readyState), 'ended');
  assert.equal(await page.evaluate(async () => {
    const [item] = await MediaStore.list();
    return (await MediaStore.get(item.id)).evidence.recording.microphoneTrackPresent;
  }), true);
});

test('a failed thumbnail canvas still leaves a decodable full-size photo in the album', async t => {
  const page = await recordingPage(t);
  await page.click('[data-mode="photo"]');
  const sourceSize = await page.locator('#camera-preview').evaluate(video => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function(...args) {
      if (Math.max(this.width, this.height) === 240) {
        window.thumbnailFailed = true;
        return null;
      }
      return getContext.apply(this, args);
    };
    return [video.videoWidth, video.videoHeight];
  });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.thumbnailFailed);
  await page.waitForSelector('#preview-modal.show img', { timeout: 5000 });
  const photo = await page.evaluate(async () => {
    const items = await MediaStore.list();
    const { blob, type } = await MediaStore.get(items[0].id);
    const image = await createImageBitmap(blob);
    const dimensions = [image.width, image.height];
    image.close();
    return { count: items.length, type, dimensions };
  });
  assert.deepEqual(photo, { count: 1, type: 'photo', dimensions: sourceSize });
});

test('frame pacing keeps 24 draws per second across 24/25/30/60 Hz, clock resets and jumps', async t => {
  const page = await recordingPage(t);
  await page.evaluate(() => {
    const video = document.querySelector('#camera-preview');
    video.requestVideoFrameCallback = callback => { window.nextFrame = callback; return 1; };
    video.cancelVideoFrameCallback = () => { window.nextFrame = null; };
    window.videoDraws = 0;
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function(source, ...args) {
      if (source === video) window.videoDraws++;
      return draw.call(this, source, ...args);
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  const draws = await page.evaluate(() => {
    let now = performance.now(), presentedFrames = 0;
    return [24, 25, 30, 60, 60].map((hz, index) => {
      const before = window.videoDraws;
      // Reset the media clock between segments, then jump 30s for the final one.
      for (let n = 0; n < hz; n++) {
        const mediaTime = (index === 4 ? 30 : 0) + n / hz;
        now += 1000 / hz;
        window.nextFrame(now, { mediaTime, presentedFrames: ++presentedFrames });
      }
      return window.videoDraws - before;
    });
  });
  assert.deepEqual(draws, [24, 24, 24, 24, 24]);
  await page.click('#shutter-btn');
});

test('an overconstrained camera gets one relaxed request without changing lens or retrying a denial', async t => {
  const page = await recordingPage(t, () => {
    window.requests = [];
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.requests.push(structuredClone(constraints));
      if (window.requests.length === 1) {
        const error = new DOMException('24 fps cap unavailable', 'OverconstrainedError');
        Object.defineProperty(error, 'constraint', { value: 'frameRate' });
        throw error;
      }
      if (window.denyCamera) throw new DOMException('Not allowed', 'NotAllowedError');
      return getMedia(constraints);
    };
  });
  const requests = await page.evaluate(() => window.requests);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].video.frameRate.max, 24);
  assert.equal(requests[1].video.frameRate?.max, undefined);
  assert.deepEqual(requests[1].video.facingMode, requests[0].video.facingMode);
  assert.equal(requests[1].audio, false);
  await page.evaluate(() => { window.denyCamera = true; });
  await page.click('#btn-switch-camera');
  await page.waitForSelector('#camera-retry:visible');
  assert.equal(await page.evaluate(() => window.requests.length), 3);
});

async function latestVideo(page) {
  await page.waitForSelector('#preview-modal.show video', { timeout: 12000 });
  return page.evaluate(async () => {
    const items = await MediaStore.list();
    const record = await MediaStore.get(items[0].id);
    return { count: items.length, size: record.blob.size, ...record.evidence.recording };
  });
}

test('a paused source recovers once, then persistent video loss stops an otherwise live audio recording', async t => {
  const page = await recordingPage(t);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClip(page);
  const camera = page.locator('#camera-preview');
  await camera.evaluate(video => video.pause());
  await page.waitForFunction(() => !document.querySelector('#camera-preview').paused, null, { timeout: 5500 });
  await page.waitForFunction(() => !document.querySelector('#capture-status').textContent.includes('恢复'));
  assert.equal(await page.locator('#shutter-btn.recording').count(), 1);
  await camera.evaluate(video => {
    video.play = async () => { throw new Error('permanent interruption'); };
    video.pause();
  });
  const record = await latestVideo(page);
  assert.equal(record.count, 1);
  assert.ok(record.size > 0);
  assert.equal(record.stopReason, 'frame-stalled');
  assert.equal(record.interrupted, true);
  assert.equal(record.microphoneTrackPresent, true);
  assert.equal(record.frameRecoveryAttempted, true);
  assert.match(await page.locator('.preview-recording-hint').textContent(), /停止更新/);
});

test('silent termination of the composite video track preserves received chunks and reports interruption', async t => {
  const page = await recordingPage(t, () => {
    const capture = HTMLCanvasElement.prototype.captureStream;
    HTMLCanvasElement.prototype.captureStream = function(...args) {
      const stream = capture.apply(this, args);
      window.outputTrack = stream.getVideoTracks()[0];
      return stream;
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  await encodedClip(page);
  await page.evaluate(() => window.outputTrack.stop());
  const record = await latestVideo(page);
  assert.equal(record.count, 1);
  assert.ok(record.size > 0);
  assert.equal(record.stopReason, 'render-error');
  assert.equal(record.interrupted, true);
  assert.match(await page.locator('.preview-recording-hint').textContent(), /画面处理中断/);
});

test('cancelling mic preparation releases late audio and a persistent silent mode skips permission entirely', async t => {
  const page = await recordingPage(t, () => {
    window.micRequests = 0;
    const getMedia = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (!constraints.audio) return getMedia(constraints);
      window.micRequests++;
      const mic = await getMedia(constraints);
      window.lateTrack = mic.getAudioTracks()[0];
      return new Promise(resolve => { window.grantLater = () => resolve(mic); });
    };
  });
  await page.setViewportSize({ width: 320, height: 568 });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.grantLater !== undefined);
  assert.equal(await page.locator('#shutter-btn').getAttribute('aria-label'), '取消准备录像');
  await page.click('#shutter-btn');
  await page.evaluate(() => window.grantLater());
  await page.waitForFunction(() => window.lateTrack.readyState === 'ended');
  assert.equal(await page.evaluate(() => !!window.nativeRecordingState), false);
  await page.click('#btn-settings');
  for (const id of ['stamp-group', 'job-group', 'location-group', 'capture-group']) {
    await page.click('[data-jump="' + id + '"]');
    assert.equal(await page.evaluate(() => document.activeElement.id), id);
    assert.ok(await page.locator('#' + id).evaluate(el =>
      el.getBoundingClientRect().top >= document.querySelector('[data-jump]').getBoundingClientRect().bottom - 1));
  }
  await page.click('#toggle-audio');
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#loading-overlay').classList.contains('hidden'));
  assert.equal(await page.locator('#toggle-audio').getAttribute('aria-pressed'), 'false');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording', { timeout: 4000 });
  assert.equal(await page.evaluate(() => window.micRequests), 0);
  assert.equal(await page.locator('#recording-audio-status').textContent(), '无声');
  await encodedClip(page);
  await page.click('#shutter-btn');
  const record = await latestVideo(page);
  assert.equal(record.microphoneTrackPresent, false);
  assert.equal(record.stopReason, 'manual');
  assert.ok(record.size > 0);
});

test('composite capture uses canvas changes and retains compatibility with an explicit-rate-only implementation', async t => {
  const page = await recordingPage(t, () => {
    window.captureArguments = [];
    const capture = HTMLCanvasElement.prototype.captureStream;
    HTMLCanvasElement.prototype.captureStream = function(...args) {
      window.captureArguments.push(args);
      if (!args.length) throw new TypeError('frame rate required');
      return capture.apply(this, args);
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  assert.deepEqual(await page.evaluate(() => window.captureArguments), [[], [24]]);
  await encodedClip(page);
  await page.click('#shutter-btn');
  const record = await latestVideo(page);
  assert.equal(record.stopReason, 'manual');
  assert.equal(record.interrupted, false);
  assert.ok(record.size > 0);
});
