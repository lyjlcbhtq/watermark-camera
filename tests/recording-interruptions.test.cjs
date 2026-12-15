const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');

let browser, server, origin;
before(async () => {
  const { createAppServer } = await import('../server.mjs');
  server = createAppServer({ apiKey: '' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port + '/';
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
});
after(async () => {
  await browser?.close();
  if (server) await new Promise(resolve => server.close(resolve));
});

async function recording(t, holdFinal = false) {
  const page = await browser.newPage({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  await page.clock.install();
  await page.addInitScript(hold => {
    localStorage.setItem('watermark-camera-settings:/', JSON.stringify({
      quality: 'eco', showLocation: false, recordAudio: true,
    }));
    // Keep real camera, microphone and canvas tracks, but decide exactly when
    // the encoder returns its last bytes. These tests check storage, not decoding.
    const get = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = constraints => get(constraints.video
      ? { video: { width: 160, height: 120, frameRate: 6 } } : constraints);
    window.MediaRecorder = class {
      static isTypeSupported(type) { return type === 'video/mp4'; }
      constructor(stream, options) {
        this.stream = stream;
        this.mimeType = options.mimeType;
        this.state = 'inactive';
        window.encoder = this;
      }
      start() { this.state = 'recording'; }
      send(bytes, mib = 0) {
        const data = new Blob([bytes], { type: this.mimeType });
        // Exercise the size boundary without allocating multi-megabyte clips.
        if (mib) Object.defineProperty(data, 'size', { value: mib * 1024 * 1024 });
        this.ondataavailable?.({ data });
      }
      finish() { this.send('tail'); this.onstop?.(); }
      stop() {
        this.state = 'inactive';
        if (!hold) this.finish();
      }
    };
  }, holdFinal);
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#loading-overlay.hidden') &&
    document.querySelector('#camera-preview').readyState >= 2);
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  return page;
}

async function visibility(page, hidden) {
  await page.evaluate(value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value });
    document.dispatchEvent(new Event('visibilitychange'));
  }, hidden);
}

async function saved(page) {
  await page.waitForSelector('#preview-modal.show', { timeout: 5000 });
  const result = await page.evaluate(async () => {
    const items = await MediaStore.list();
    const record = await MediaStore.get(items[0].id);
    return { count: items.length, bytes: await record.blob.text(), ...record.evidence.recording };
  });
  assert.equal(result.count, 1);
  return result;
}

test('a short clip can receive its only data after returning from a long interruption', async t => {
  const page = await recording(t, true);
  await visibility(page, true);
  await page.clock.fastForward(5500);
  await visibility(page, false);
  await page.clock.fastForward(500);
  await page.evaluate(() => encoder.finish());
  const record = await saved(page);
  assert.equal(record.bytes, 'tail');
  assert.equal(record.stopReason, 'background');
});

test('leaving near the foreground stop deadline preserves a delayed tail after returning', async t => {
  const page = await recording(t, true);
  await page.evaluate(() => {
    encoder.send('prefix');
    document.querySelector('#shutter-btn').click();
  });
  await page.clock.fastForward(4500);
  await visibility(page, true);
  await page.clock.fastForward(4000);
  await visibility(page, false);
  await page.clock.fastForward(500);
  await page.evaluate(() => encoder.finish());
  const record = await saved(page);
  assert.equal(record.bytes, 'prefixtail');
  assert.equal(record.stopReason, 'manual');
  assert.equal(record.interrupted, false);
});

test('a stop exception after the encoder becomes inactive still allows queued data to arrive', async t => {
  const page = await recording(t);
  await page.evaluate(() => {
    encoder.stop = function () {
      this.state = 'inactive';
      throw new DOMException('Already inactive', 'InvalidStateError');
    };
    document.querySelector('#shutter-btn').click();
  });
  await page.clock.fastForward(200);
  await page.evaluate(() => encoder.finish());
  const record = await saved(page);
  assert.equal(record.bytes, 'tail');
  assert.equal(record.interrupted, true);
});

for (const resume of [true, false]) {
  test('a missing final event releases the encoder and saves its prefix ' +
    (resume ? 'shortly after returning' : 'even while still hidden'), async t => {
    const page = await recording(t, true);
    await page.evaluate(() => encoder.send('prefix'));
    await visibility(page, true);
    await page.clock.fastForward(5500);
    // The final data can arrive while hidden, without a matching stop event.
    await page.evaluate(() => encoder.send('late'));
    if (resume) await visibility(page, false);
    await page.clock.fastForward(resume ? 2600 : 11000);
    const record = await saved(page);
    assert.equal(record.bytes, 'prefixlate');
    assert.equal(record.interrupted, true);
    assert.equal(await page.evaluate(() => encoder.stream.getTracks().every(track => track.readyState === 'ended')), true);
  });
}

for (const immediate of [true, false]) {
  test('microphone loss without an ended event is detected ' +
    (immediate ? 'on immediate stop' : 'during capture'), async t => {
    const page = await recording(t);
    await page.evaluate(stopNow => {
      // Explicit stop() changes readyState without dispatching ended.
      encoder.stream.getAudioTracks()[0].stop();
      if (stopNow) document.querySelector('#shutter-btn').click();
    }, immediate);
    if (!immediate) {
      await page.clock.fastForward(1300);
      assert.match(await page.textContent('#recording-audio-status'), /中断/);
      await page.click('#shutter-btn');
    }
    const record = await saved(page);
    assert.equal(record.audioInterrupted, true);
    assert.equal(record.stopReason, 'manual');
    assert.match(await page.textContent('.preview-recording-hint'), /录音.*中断/);
  });
}

for (const transient of [true, false]) {
  test((transient ? 'a brief' : 'a persistent') + ' canvas output mute is detected independently of the camera', async t => {
    const page = await recording(t);
    await page.evaluate(recover => {
      encoder.send('prefix');
      const track = encoder.stream.getVideoTracks()[0];
      Object.defineProperty(track, 'muted', { value: true, configurable: true });
      track.dispatchEvent(new Event('mute'));
      if (recover) {
        delete track.muted;
        track.dispatchEvent(new Event('unmute'));
      }
    }, transient);
    await page.clock.fastForward(1200);
    if (transient) {
      assert.equal(await page.locator('#shutter-btn.recording').count(), 1);
      await page.click('#shutter-btn');
    } else {
      await page.clock.fastForward(5000);
    }
    const record = await saved(page);
    assert.equal(record.outputMuted, true);
    assert.equal(record.stopReason, transient ? 'manual' : 'render-error');
    assert.equal(record.bytes, 'prefixtail');
  });
}

for (const state of ['paused', 'inactive']) {
  test('a silently ' + state + ' recorder cannot leave the timer running over a live preview', async t => {
    const page = await recording(t);
    await page.evaluate(value => {
      encoder.send('prefix');
      encoder.state = value;
    }, state);
    await page.clock.fastForward(1300);
    assert.equal(await page.locator('#shutter-btn.recording').count(), 0);
    if (state === 'inactive') await page.evaluate(() => encoder.finish());
    const record = await saved(page);
    assert.equal(record.stopReason, 'encoder-error');
    assert.equal(record.interrupted, true);
    assert.equal(record.bytes, 'prefixtail');
  });
}

test('a final chunk crossing the extension boundary cannot resume an unexpectedly inactive encoder', async t => {
  const page = await recording(t);
  await page.evaluate(() => encoder.send('prefix', 48));
  await page.click('#extend-once');
  await page.evaluate(() => {
    encoder.state = 'inactive';
    encoder.send('tail', 9);
    encoder.onstop?.();
  });
  const record = await saved(page);
  assert.equal(record.bytes, 'prefixtail');
  assert.equal(record.stopReason, 'encoder-error');
  assert.equal(record.interrupted, true);
  assert.equal(await page.locator('#shutter-btn.recording').count(), 0);
});

test('a camera that stops silently just before a manual stop still gets a warning', async t => {
  const page = await recording(t);
  await page.evaluate(() => {
    document.querySelector('#camera-preview').srcObject.getVideoTracks()[0].stop();
    document.querySelector('#shutter-btn').click();
  });
  const record = await saved(page);
  assert.equal(record.interrupted, true);
  assert.equal(record.stopReason, 'camera-interrupted');
  assert.match(await page.textContent('.preview-recording-hint'), /相机中断/);
});

test('losing the canvas track just before tapping stop leaves a persistent warning', async t => {
  const page = await recording(t);
  await page.evaluate(() => {
    encoder.stream.getVideoTracks()[0].stop();
    document.querySelector('#shutter-btn').click();
  });
  const record = await saved(page);
  assert.equal(record.stopReason, 'render-error');
  assert.equal(record.interrupted, true);
  assert.match(await page.textContent('.preview-recording-hint'), /中断/);
});

test('a delayed first packet is visible but does not force a stop, and the status clears on data', async t => {
  const page = await recording(t);
  await page.clock.fastForward(8600);
  assert.match(await page.textContent('#capture-status'), /等待录像数据/);
  assert.equal(await page.evaluate(() => encoder.state), 'recording');
  await page.evaluate(() => encoder.send('late'));
  await page.clock.fastForward(1300);
  assert.doesNotMatch(await page.textContent('#capture-status'), /等待录像数据/);
  await page.click('#shutter-btn');
  assert.equal((await saved(page)).bytes, 'latetail');
});
