const { before, after, test } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

let browser, server, origin;
before(async () => {
  const { createAppServer } = await import('../server.mjs');
  server = createAppServer({ apiKey: '' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port + '/';
  browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function recording(t, { audio = true, denied = false, save = 'normal', stop = 'sync' } = {}) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.clock.install();
  await page.addInitScript(options => {
    localStorage.setItem('watermark-camera-settings:/', JSON.stringify({
      quality: 'eco', showLocation: false, recordAudio: options.audio,
    }));
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.cameras = [];
    window.mics = [];
    window.micRequests = 0;
    navigator.mediaDevices.getUserMedia = async constraints => {
      if (constraints.audio) {
        window.micRequests++;
        if (options.denied) throw new DOMException('Denied', 'NotAllowedError');
      }
      const stream = await get(constraints);
      window.cameras.push(...stream.getVideoTracks());
      window.mics.push(...stream.getAudioTracks());
      return stream;
    };
    window.recorders = [];
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type === 'video/mp4'; }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options.mimeType;
        this.state = 'inactive';
        this.sequence = window.recorders.push(this);
        this.stops = 0;
      }
      start() {
        this.state = 'recording';
        this.saved = { stop: this.onstop, data: this.ondataavailable, error: this.onerror };
      }
      emit(label, mib = 0) {
        // Only the encoder's byte counter sees a large packet. Wrapping this
        // Blob in the final file still preserves its tiny, distinguishable bytes.
        const data = new Blob([this.sequence + ':' + label + '|'], { type: this.mimeType });
        if (mib) Object.defineProperty(data, 'size', { value: mib * 1024 * 1024 });
        this.ondataavailable?.({ data });
      }
      stop() {
        this.stops++;
        this.state = 'inactive';
        const finish = () => { this.emit('tail'); this.onstop?.(); };
        if (window.stopPolicy === 'async') setTimeout(finish, 10);
        else if (window.stopPolicy === 'sync') finish();
      }
    };
    window.stopPolicy = options.stop;
    // Simulate a freshly presented image before each 1 s watchdog tick,
    // including when the clock jumps several minutes in a duration test.
    const schedule = window.setInterval.bind(window);
    window.setInterval = (fn, ms, ...args) => {
      if (ms !== 1000) return schedule(fn, ms, ...args);
      return schedule(() => {
        if (window.frameTick && !window.stalled) {
          const now = performance.now();
          window.frameTick(now, { mediaTime: now / 1000 });
        }
        fn(...args);
      }, ms);
    };
  }, { audio, denied, stop });
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay.hidden') &&
    document.querySelector('#camera-preview').readyState >= 2);
  await page.evaluate(policy => {
    const camera = document.querySelector('#camera-preview');
    camera.requestVideoFrameCallback = callback => { window.frameTick = callback; return 1; };
    camera.cancelVideoFrameCallback = () => { window.frameTick = null; };
    const store = window.MediaStore;
    window.writeCount = 0;
    window.MediaStore = { ...store, async put(record) {
      if (++window.writeCount === 1) {
        if (policy === 'hold') await new Promise(resolve => { window.releaseSave = resolve; });
        if (policy === 'reject') throw new DOMException('Full', 'QuotaExceededError');
      }
      const result = await store.put(record);
      window.lastCommittedId = record.id;
      return result;
    } };
  }, save);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  return page;
}

async function emit(page, label, mib, index = 0) {
  await page.evaluate(([n, label, size]) => window.recorders[n].emit(label, size), [index, label, mib]);
}

async function transientMute(page, kind) {
  await page.evaluate(kind => {
    const track = kind === 'video' ? window.cameras[0] : window.mics[0];
    Object.defineProperty(track, 'muted', { value: true, configurable: true });
    track.dispatchEvent(new Event('mute'));
    delete track.muted;
    track.dispatchEvent(new Event('unmute'));
  }, kind);
}

async function selectExtension(page) {
  assert.equal(await page.isVisible('#extend-once'), false);
  await emit(page, 'first', 48);
  await page.click('#extend-once');
  assert.equal(await page.getAttribute('#extend-once', 'aria-pressed'), 'true');
}

async function album(page) {
  return page.evaluate(async () => {
    const list = await MediaStore.list();
    return Promise.all(list.map(async item => {
      const r = await MediaStore.get(item.id);
      return { id: item.id, bytes: await r.blob.text(), evidence: r.evidence };
    }));
  });
}

async function waitForSecond(page) {
  await page.waitForFunction(() => window.recorders[1]?.state === 'recording' &&
    document.querySelector('#shutter-btn.recording'), null, { timeout: 7000 });
}

async function stopped(page, count = 1) {
  await page.waitForSelector('#preview-modal.show');
  await page.waitForFunction(() => window.mics.every(t => t.readyState === 'ended'));
  assert.deepEqual(await page.evaluate(() => window.recorders.map(r => [r.state, r.stops])),
    Array.from({ length: count }, () => ['inactive', 1]));
  assert.equal(await page.isVisible('#extend-once'), false);
}

test('one optional extension waits for commit, reuses live inputs and gives the second clip its own file and record', async t => {
  const page = await recording(t, { save: 'hold' });
  await selectExtension(page);
  await emit(page, 'near', 7);
  assert.equal(await page.evaluate(() => window.recorders[0].state), 'recording');
  await emit(page, 'boundary', 1);
  await page.waitForFunction(() => window.releaseSave !== undefined);
  assert.deepEqual(await album(page), []);
  assert.equal(await page.evaluate(() => window.recorders.length), 1);
  await page.evaluate(() => window.releaseSave());
  await waitForSecond(page);
  const [first] = await album(page);
  assert.equal(first.bytes, '1:first|1:near|1:boundary|1:tail|');
  assert.equal(first.evidence.recording.stopReason, 'segment-boundary');
  const active = await page.evaluate(() => {
    const [a, b] = window.recorders;
    a.saved.data({ data: new Blob(['stale data']) });
    a.saved.stop();
    a.saved.error();
    return [window.cameras.length, window.micRequests, window.cameras[0].readyState,
      window.mics[0].readyState, b.stream.getAudioTracks()[0] === window.mics[0],
      a.stream.getVideoTracks()[0] !== b.stream.getVideoTracks()[0], b.state];
  });
  assert.deepEqual(active, [1, 1, 'live', 'live', true, true, 'recording']);
  await emit(page, 'second', 48, 1);
  assert.equal(await page.isVisible('#extend-once'), false);
  await emit(page, 'limit', 16, 1);
  await stopped(page, 2);
  const records = await album(page);
  assert.equal(records.length, 2);
  assert.deepEqual(records.find(item => item.id === first.id), first);
  const second = records.find(item => item.id !== first.id);
  assert.equal(second.bytes, '2:second|2:limit|2:tail|');
  assert.equal(second.evidence.recording.stopReason, 'size-limit');
  assert.equal(second.evidence.continuation.previousId, first.id);
  assert.ok(Number.isFinite(second.evidence.continuation.gapMs) && second.evidence.continuation.gapMs >= 0);
  const note = await page.innerText('.preview-recording-hint');
  assert.match(note, second.evidence.continuation.gapMs < 100 ? /续录等待不到 0\.1 秒/ : /续录等待约/);
  assert.doesNotMatch(note, /等待约 0\.0 秒/);
});

test('a large encoder burst crosses the hard size limit once, without requesting a mic for silent clips', async t => {
  const page = await recording(t, { audio: false, stop: 'async' });
  await selectExtension(page);
  await emit(page, 'burst', 18);
  await waitForSecond(page);
  await page.click('#shutter-btn');
  await stopped(page, 2);
  const records = await album(page);
  assert.equal(records.length, 2);
  assert.equal(records.find(r => !r.evidence.continuation).evidence.recording.stopReason, 'size-limit');
  assert.equal(await page.evaluate(() => window.micRequests), 0);
});

test('the time offer appears in the last 30 seconds and extends at five minutes with ordinary small chunks', async t => {
  const page = await recording(t, { audio: false });
  for (const seconds of [90, 90, 88]) {
    await page.clock.fastForward(seconds * 1000);
    await emit(page, 'chunk');
  }
  assert.equal(await page.isVisible('#extend-once'), false);
  await page.clock.fastForward(2500);
  await page.click('#extend-once');
  await page.clock.fastForward(30000);
  await waitForSecond(page);
  await page.click('#shutter-btn');
  await stopped(page, 2);
  assert.equal((await album(page)).find(r => !r.evidence.continuation).evidence.recording.stopReason, 'duration-limit');
});

test('the choice is off by default and a second tap withdraws it before either capacity boundary', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await page.click('#extend-once');
  assert.equal(await page.getAttribute('#extend-once', 'aria-pressed'), 'false');
  await emit(page, 'next', 8);
  assert.equal(await page.evaluate(() => window.recorders[0].state), 'recording');
  await emit(page, 'end', 8);
  await stopped(page);
  assert.equal((await album(page))[0].evidence.recording.stopReason, 'size-limit');
});

for (const action of ['cancel', 'background', 'timeout', 'lost-mic', 'camera-mute']) {
  test('an extension cancelled during a pending write stays cancelled after commit: ' + action, async t => {
    const page = await recording(t, { save: 'hold' });
    await selectExtension(page);
    await emit(page, 'boundary', 8);
    await page.waitForFunction(() => window.releaseSave !== undefined);
    if (action === 'cancel') await page.click('#shutter-btn');
    if (action === 'timeout') await page.clock.fastForward(4100);
    if (action === 'lost-mic') await page.evaluate(() => window.mics[0].stop());
    if (action === 'camera-mute') await transientMute(page, 'video');
    if (action === 'background') await page.evaluate(() => {
      for (const hidden of [true, false]) {
        Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
        document.dispatchEvent(new Event('visibilitychange'));
      }
    });
    if (action === 'cancel' || action === 'timeout') {
      assert.deepEqual(await page.evaluate(() => [
        window.cameras[0].readyState, window.mics[0].readyState, Boolean(window.lastCommittedId),
      ]), ['ended', 'ended', false]);
    }
    await page.evaluate(() => window.releaseSave());
    await stopped(page);
    const records = await album(page);
    assert.equal(records.length, 1);
    assert.equal(records[0].bytes, '1:first|1:boundary|1:tail|');
  });
}

test('a failed commit remains recoverable and retrying it cannot restart a camera recording', async t => {
  const page = await recording(t, { save: 'reject' });
  await selectExtension(page);
  await emit(page, 'boundary', 8);
  await stopped(page);
  assert.deepEqual(await album(page), []);
  await page.click('#preview-actions .retry');
  await page.waitForSelector('#preview-actions .retry', { state: 'detached' });
  assert.equal((await album(page))[0].bytes, '1:first|1:boundary|1:tail|');
  assert.equal(await page.evaluate(() => window.recorders.length), 1);
});

test('a manual stop still wins after opting in, even when the encoder immediately dispatches stop', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await page.click('#shutter-btn');
  await stopped(page);
  assert.equal((await album(page))[0].evidence.recording.stopReason, 'manual');
});

test('microphone denial is distinct from choosing silent recording and cannot opt into more clips', async t => {
  const page = await recording(t, { denied: true });
  await emit(page, 'first', 48);
  assert.equal(await page.isVisible('#extend-once'), false);
  await emit(page, 'last', 16);
  await stopped(page);
  assert.equal(await page.evaluate(() => window.micRequests), 1);
});

test('a muted and restored audio track invalidates extension even when live again at the boundary', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await transientMute(page, 'audio');
  await emit(page, 'last', 16);
  await stopped(page);
  assert.equal((await album(page))[0].evidence.recording.audioInterrupted, true);
});

test('a brief camera mute between watchdog ticks cancels extension after the camera resumes', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await transientMute(page, 'video');
  await emit(page, 'near', 8);
  assert.equal(await page.isVisible('#extend-once'), false);
  assert.equal(await page.evaluate(() => window.recorders[0].state), 'recording');
  await emit(page, 'last', 8);
  await stopped(page);
  const [first] = await album(page);
  assert.equal(first.evidence.recording.cameraMuted, true);
  assert.equal(first.evidence.recording.stopReason, 'size-limit');
});

test('an encoder stop timeout never launches another clip and still saves the received prefix', async t => {
  const page = await recording(t, { stop: 'missing' });
  await selectExtension(page);
  await emit(page, 'boundary', 8);
  await page.clock.fastForward(5100);
  await stopped(page);
  const [saved] = await album(page);
  assert.equal(saved.bytes, '1:first|1:boundary|');
  assert.equal(saved.evidence.recording.interrupted, true);
  assert.match(await page.innerText('#preview-actions .preview-recording-hint'), /不完整|中断/);
});

test('a delayed encoder stops at the data deadline without treating it as a normal boundary', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await page.clock.fastForward(55000);
  await stopped(page);
  assert.equal((await album(page))[0].evidence.recording.stopReason, 'data-delay');
});

test('a frame recovery attempt disables the next clip even if the camera stays live', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await page.evaluate(() => { window.stalled = true; });
  await page.clock.fastForward(2300);
  await emit(page, 'last', 16);
  await stopped(page);
  assert.equal((await album(page))[0].evidence.recording.frameRecoveryAttempted, true);
});

test('a device clock jump at the boundary is flagged and cancels the requested extension', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await page.clock.setSystemTime(new Date(await page.evaluate(() => Date.now() + 60000)));
  await emit(page, 'boundary', 16);
  await stopped(page);
  assert.equal((await album(page))[0].evidence.clockShiftDetected, true);
});

test('failure to create the next encoder leaves the first file intact and releases the microphone', async t => {
  const page = await recording(t);
  await selectExtension(page);
  await page.evaluate(() => {
    window.MediaRecorder = class extends window.MediaRecorder {
      constructor() {
        window.attemptedSecond = true;
        throw new DOMException('No working encoder', 'NotSupportedError');
      }
    };
  });
  await emit(page, 'boundary', 8);
  await stopped(page);
  assert.equal(await page.evaluate(() => window.attemptedSecond), true);
  const records = await album(page);
  assert.equal(records.length, 1);
  assert.equal(records[0].bytes, '1:first|1:boundary|1:tail|');
});

test('a new warning about low storage prevents extension and still allows saving the active clip', async t => {
  const page = await recording(t);
  await emit(page, 'first', 48);
  await page.evaluate(() => {
    Object.defineProperty(navigator.storage, 'estimate', {
      value: async () => ({ quota: 128 * 1024 * 1024, usage: 100 * 1024 * 1024 }),
    });
  });
  await page.click('#extend-once');
  await page.waitForFunction(() => document.querySelector('#gallery-status').hasAttribute('data-warning'));
  await emit(page, 'last', 16);
  await stopped(page);
  assert.equal((await album(page))[0].bytes, '1:first|1:last|1:tail|');
});

test('storage is rechecked after the first write, when only 30 MiB remains for a second clip', async t => {
  const page = await recording(t);
  await page.evaluate(() => {
    window.estimatedAfterWrite = false;
    Object.defineProperty(navigator.storage, 'estimate', {
      value: async () => {
        const remaining = window.lastCommittedId ? 30 : 100;
        if (window.lastCommittedId) window.estimatedAfterWrite = true;
        return { quota: 128 * 1024 * 1024, usage: (128 - remaining) * 1024 * 1024 };
      },
    });
  });
  await selectExtension(page);
  await emit(page, 'boundary', 8);
  await stopped(page);
  assert.equal(await page.evaluate(() => window.estimatedAfterWrite), true);
  const [first] = await album(page);
  assert.equal(first.bytes, '1:first|1:boundary|1:tail|');
  assert.equal(first.evidence.recording.stopReason, 'segment-boundary');
});
