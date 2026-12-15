const { test } = require('node:test');
const assert = require('node:assert/strict');
require('../capture-engine.js');

const { profiles, constraints, outputSize, videoBitrate, mimeCandidates, createPacer } = globalThis.CaptureEngine;

test('each preset caps the camera and a relaxed retry keeps its lens, ideal size and silent preview', () => {
  for (const [key, long, short, fps] of [
    ['low', 1280, 720, 15], ['eco', 1280, 720, 24],
    ['hd', 1920, 1080, 24], ['smooth', 1920, 1080, 30],
  ]) {
    const profile = profiles[key];
    for (const front of [false, true]) {
      const initial = constraints(profile, front);
      assert.deepEqual(initial, {
        audio: false, video: {
          facingMode: front ? 'user' : 'environment',
          width: { ideal: long }, height: { ideal: short }, frameRate: { ideal: fps, max: fps },
        },
      });
      delete initial.video.frameRate.max;
      assert.deepEqual(constraints(profile, front, true), initial);
    }
  }
});

test('orientation, 4:3 and square cameras respect the video pixel budget without cropping or upscaling', () => {
  for (const profile of Object.values(profiles)) {
    for (const [width, height] of [[3840, 2160], [2160, 3840], [1920, 1440], [1440, 1920],
      [1920, 1920], [1281, 721], [960, 540], [321, 241]]) {
      const size = outputSize(profile, width, height);
      assert.ok(size.width <= width && size.height <= height);
      assert.ok(size.width * size.height <= profile.width * profile.height);
      assert.ok(Math.max(size.width, size.height) <= profile.width);
      assert.equal((size.width | size.height) % 2, 0);
      assert.ok(Math.abs(size.width / size.height / (width / height) - 1) < 0.01);
      assert.ok(videoBitrate(profile, size) <= profile.bitrate);
    }
    assert.deepEqual(outputSize(profile, 2160, 3840), { width: profile.height, height: profile.width });
    assert.equal(videoBitrate(profile, outputSize(profile, 2160, 3840)), profile.bitrate);
    assert.ok(videoBitrate(profile, { width: 360, height: 640 }) < profile.bitrate);
  }
  assert.deepEqual(outputSize(profiles.hd, 1920, 1920), { width: 1440, height: 1440 });
  assert.deepEqual(outputSize(profiles.hd, 1920, 1920, false), { width: 1920, height: 1920 });
});

test('codec preferences respect actual size, audio and a broken capability probe', () => {
  const all = { isTypeSupported: () => true };
  assert.equal(mimeCandidates({ width: 720, height: 1280 }, true, all)[0], 'video/mp4;codecs=avc1.42E01F,mp4a.40.2');
  assert.equal(mimeCandidates({ width: 1080, height: 1920 }, false, all)[0], 'video/mp4;codecs=avc1.42E028');
  assert.equal(mimeCandidates({ width: 1920, height: 1080 }, true, all, 60)[0], 'video/mp4;codecs=avc1.42E02A,mp4a.40.2');
  assert.equal(mimeCandidates({ width: 720, height: 1280 }, false, all, 60)[0], 'video/mp4;codecs=avc1.42E020');
  assert.equal(mimeCandidates({ width: 1080, height: 1920 }, false, all, 120)[0], 'video/mp4');
  assert.equal(mimeCandidates({ width: 1440, height: 1920 }, true, all)[0], 'video/mp4');
  const probe = { isTypeSupported(type) {
    if (type.includes('codecs')) throw new TypeError();
    return type === 'video/mp4';
  } };
  assert.deepEqual(mimeCandidates(profiles.hd, true, probe), ['video/mp4', null]);
  assert.deepEqual(mimeCandidates(profiles.hd, true, {}), [null]);
});

test('frame pacing matches the target over steady 15 to 120 Hz sources and never invents low-light frames', () => {
  for (const { fps } of Object.values(profiles)) {
    for (const hz of [10, 15, 20, 24, 25, 30, 50, 60, 90, 120]) {
      const pacer = createPacer(fps);
      let draws = 0;
      for (let n = 0; n < hz * 10; n++) {
        const accepted = pacer.accept(n * 1000 / hz, { mediaTime: n / hz, presentedFrames: n + 1 });
        if (accepted) draws++;
      }
      assert.equal(draws, Math.min(hz, fps) * 10, 'source ' + hz + ' Hz, target ' + fps + ' fps');
    }
  }
});

test('small camera jitter at the requested rate does not discard detail or inflate the target', () => {
  for (const fps of [15, 24, 30]) {
    const pacer = createPacer(fps);
    let draws = 0;
    for (let n = 0; n < 600; n++) {
      // A few milliseconds earlier than nominal should not cost a whole frame.
      const mediaTime = 1 + n / fps + (n % 2 ? -0.003 : 0.003);
      if (pacer.accept(50 + n * 1000 / fps, { mediaTime, presentedFrames: n + 1 })) draws++;
    }
    assert.equal(draws, 600);
  }
});

test('a delayed 30 Hz callback does not turn a 24 fps pan into 83/17 ms bursts', () => {
  const pacer = createPacer(24);
  const arrivals = [];
  for (let n = 0; n < 300; n++) {
    // Two callbacks per five camera frames arrive one display tick late.
    const late = n % 5 === 1 || n % 5 === 2;
    const now = (2 * n + Number(late)) * 1000 / 60;
    if (pacer.accept(now, { mediaTime: 2 + n / 30, presentedFrames: n + 1 })) arrivals.push(now);
  }
  assert.equal(arrivals.length, 240);
  const gaps = arrivals.slice(1).map((now, i) => now - arrivals[i]);
  assert.ok(Math.min(...gaps) >= 33 && Math.max(...gaps) <= 50.1);
});

for (const { delayedFrame, delayTicks, phase } of [
  { delayedFrame: 3, delayTicks: 3, phase: 0 },
  { delayedFrame: 1, delayTicks: 9, phase: 1 },
]) {
  test(`a single ${delayTicks * 1000 / 60} ms delay preserves subsequent 30 Hz camera cadence`, () => {
    const pacer = createPacer(24);
    let draws = 0, previous = -1;
    for (let n = 0; n < 300; n++) {
      // A ±1 ms variation lands on opposite sides of a display refresh.
      const jitter = (n + phase) % 2;
      const mediaTime = 2 + n / 30 + (jitter ? 0.001 : -0.001);
      const now = (2 * n + jitter + (n === delayedFrame ? delayTicks : 0)) * 1000 / 60;
      if (now <= previous) continue;
      previous = now;
      if (pacer.accept(now, { mediaTime, presentedFrames: n + 1 }) && n >= 60) draws++;
    }
    // Ignore missed callbacks during the delay and check the final eight seconds.
    assert.equal(draws, 8 * 24);
  });
}

test('switching camera rates and low light preserve cadence on 60 and 120 Hz displays', () => {
  for (const fps of [15, 24, 30]) {
    for (const display of [60, 120]) {
      const pacer = createPacer(fps);
      let elapsed = 0, presentedFrames = 0;
      for (const hz of [60, 24, 25, 15, 12, 30, 60]) {
        let draws = 0;
        for (let n = 0; n < hz * 5; n++) {
          const t = elapsed + n / hz;
          const now = 143.5 + Math.ceil(t * display - 1e-8) * 1000 / display;
          if (pacer.accept(now, { mediaTime: 900 + t, presentedFrames: ++presentedFrames })) draws++;
        }
        // A fractional slot can straddle the change of rate.
        assert.ok(Math.abs(draws - 5 * Math.min(fps, hz)) <= 1, `${hz} Hz to ${fps} fps at ${display} Hz`);
        elapsed += 5;
      }
    }
  }
});

test('unreliable media clocks never turn a 60 Hz callback stream into unrestricted draws', () => {
  const clocks = [
    () => 1, n => 3600 - n / 60, n => n / 20, n => n / 2,
    n => n % 3 === 1 ? undefined : n / 60,
  ];
  for (const fps of [15, 24, 30]) {
    for (const clock of clocks) {
      const pacer = createPacer(fps);
      let draws = 0;
      for (let n = 0; n < 600; n++) {
        if (pacer.accept(n * 1000 / 60, { mediaTime: clock(n), presentedFrames: n + 1 })) draws++;
      }
      assert.equal(draws, fps * 10);
    }
  }
});

test('a lagging camera clock does not thin out already sparse low-light frames', () => {
  const pacer = createPacer(24);
  for (let n = 0; n < 150; n++) {
    // A 15 Hz camera still increments its timestamp by only 1/60 second.
    const accepted = pacer.accept(999 + n * 1000 / 15, { mediaTime: 100 + n / 60, presentedFrames: n + 1 });
    if (n >= 15) assert.ok(accepted);
  }
});

test('a low-precision media clock is tolerated only with evidence of newly presented frames', () => {
  const pacer = createPacer(24);
  assert.ok(pacer.accept(50, { mediaTime: 0, presentedFrames: 1 }));
  assert.equal(pacer.accept(100, { mediaTime: 0, presentedFrames: 1 }), false);
  assert.ok(pacer.accept(150, { mediaTime: 0, presentedFrames: 2 }));
  assert.ok(pacer.accept(200, { mediaTime: 0, presentedFrames: 3 }));
  assert.equal(pacer.accept(205, { mediaTime: 0, presentedFrames: 4 }), false);
  pacer.reset();
  assert.ok(pacer.accept(250, { mediaTime: 0 }));
  assert.equal(pacer.accept(500, { mediaTime: 0 }), false);
});

test('animation fallback polls on demand, preserves a pending slot and skips unchanged images', () => {
  const pacer = createPacer(24);
  let reads = 0, frame = 3;
  const read = () => { reads++; return frame; };
  pacer.reset(frame);
  assert.equal(pacer.accept(0, null, read), false);
  frame++;
  assert.ok(pacer.accept(1, null, read));
  for (const t of [5, 10, 20, 30]) assert.equal(pacer.accept(t, null, read), false);
  assert.equal(reads, 2);
  assert.equal(pacer.accept(42, null, read), false);
  frame++;
  assert.ok(pacer.accept(43, null, read));
  assert.equal(pacer.accept(10000, null, read), false);
  frame++;
  assert.ok(pacer.accept(10001, null, read));
  frame++;
  assert.equal(pacer.accept(10002, null, read), false);
});

async function localApp(t) {
  const { createAppServer } = await import('../server.mjs');
  const server = createAppServer({ apiKey: '' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  return 'http://127.0.0.1:' + server.address().port + '/';
}

test('silent recording survives a throwing native callback API and retains selected rates across reload', async t => {
  const { chromium } = require('playwright');
  const origin = await localApp(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const key = 'watermark-camera-settings:/';
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({ quality: 'low', recordAudio: false, showLocation: false }));
    }
    window.requests = [];
    window.brokenCallbackCalls = 0;
    navigator.mediaDevices.getUserMedia = async constraints => {
      window.requests.push(constraints);
      if (constraints.audio) throw new Error('No microphone expected');
      const source = document.createElement('canvas');
      source.width = 360;
      source.height = 640;
      const ctx = source.getContext('2d');
      const stream = source.captureStream();
      const paint = () => {
        if (!stream.active) return;
        ctx.fillStyle = '#124366';
        ctx.fillRect(0, 0, 360, 640);
        ctx.fillStyle = '#fa8010';
        ctx.fillRect(Math.floor(performance.now() / 3) % 360, 320, 80, 60);
        setTimeout(paint, 33);
      };
      paint();
      return stream;
    };
    const start = MediaRecorder.prototype.start;
    MediaRecorder.prototype.start = function(...args) {
      this.addEventListener('dataavailable', e => { if (e.data.size) window.received = true; });
      return start.apply(this, args);
    };
  });
  const ready = () => page.waitForFunction(() => document.querySelector('#loading-overlay.hidden') &&
    document.querySelector('#camera-preview')?.readyState >= 2);
  await page.goto(origin);
  await ready();
  assert.equal(await page.evaluate(() => window.requests[0].video.frameRate.max), 15);
  await page.click('#btn-settings');
  await page.click('[data-quality="smooth"]');
  await ready();
  await page.reload();
  await ready();
  assert.equal(await page.evaluate(() => window.requests[0].video.frameRate.max), 30);
  await page.locator('#camera-preview').evaluate(video => {
    video.requestVideoFrameCallback = () => {
      window.brokenCallbackCalls++;
      throw new DOMException('No frame callback', 'NotSupportedError');
    };
  });
  await page.click('#shutter-btn');
  await page.waitForFunction(() => window.received);
  await page.click('#shutter-btn');
  await page.waitForFunction(() => document.querySelector('#preview-modal.show video')?.readyState >= 2);
  const evidence = await page.evaluate(async () => {
    const [item] = await MediaStore.list();
    return (await MediaStore.get(item.id)).evidence;
  });
  assert.equal(await page.evaluate(() => window.requests.length), 1);
  assert.equal(await page.evaluate(() => window.brokenCallbackCalls), 1);
  assert.equal(evidence.recording.usedFrameFallback, true);
  assert.equal(evidence.recording.stopReason, 'manual');
  assert.equal(evidence.recording.targetFrameRate, 30);
  assert.equal(evidence.recording.targetVideoBitsPerSecond, videoBitrate(profiles.smooth, evidence.outputSize));
  assert.deepEqual(evidence.outputSize, { width: 360, height: 640 });
  assert.ok(evidence.recording.compositedFrames > 2 && evidence.recording.maxCompositorGapMs > 0);
  assert.deepEqual(errors, []);
});

test('WebKit mock camera retains preset constraints across zoom, light and audio changes', {
  skip: !process.env.TEST_WEBKIT && 'Set TEST_WEBKIT=1 after installing WebKit system dependencies',
}, async t => {
  // Let Playwright's WebKit test device perform native getUserMedia and
  // applyConstraints negotiation. No JS stand-in for the capture APIs here.
  const { webkit } = require('playwright');
  const origin = await localApp(t);
  const context = await webkit.launchPersistentContext('', {
    viewport: { width: 390, height: 844 }, serviceWorkers: 'block',
  });
  t.after(() => context.close());
  await context.grantPermissions(['camera', 'microphone'], { origin });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    localStorage.setItem('watermark-camera-settings:/', JSON.stringify({ quality: 'low', showLocation: false }));
  });
  await page.goto(origin);
  for (const name of ['low', 'eco', 'smooth', 'hd']) {
    if (name !== 'low') {
      await page.click('#btn-settings');
      await page.click('[data-quality="' + name + '"]');
      await page.click('[data-close-panel="watermark-panel"]');
    }
    await page.waitForFunction(() => document.querySelector('#loading-overlay.hidden') &&
      document.querySelector('#camera-preview')?.readyState >= 2);
    const settings = () => page.locator('#camera-preview').evaluate(v => {
      const track = v.srcObject.getVideoTracks()[0];
      const { width, height, frameRate } = track.getSettings();
      return [width, height, frameRate, track.readyState, v.paused];
    });
    const profile = profiles[name];
    const expected = [profile.width, profile.height, profile.fps, 'live', false];
    assert.deepEqual(await settings(), expected);
    if (name === 'low' || name === 'hd') {
      await page.locator('#zoom-presets button').nth(1).click();
      await page.waitForFunction(() => document.querySelector('#camera-preview').srcObject
        .getVideoTracks()[0].getSettings().zoom === 2);
      await page.click('#light-control');
      await page.waitForFunction(() => document.querySelector('#camera-preview').srcObject
        .getVideoTracks()[0].getSettings().torch);
      const afterAudio = await page.locator('#camera-preview').evaluate(async v => {
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        try {
          const { torch, zoom, frameRate } = v.srcObject.getVideoTracks()[0].getSettings();
          return [torch, zoom, frameRate];
        } finally { mic.getTracks().forEach(track => track.stop()); }
      });
      assert.deepEqual(afterAudio, [true, 2, profile.fps]);
      await page.click('#light-control');
      await page.locator('#zoom-presets button').first().click();
      await page.waitForFunction(() => {
        const s = document.querySelector('#camera-preview').srcObject.getVideoTracks()[0].getSettings();
        return !s.torch && s.zoom === 1;
      });
      assert.deepEqual(await settings(), expected);
    }
  }
  assert.deepEqual(errors, []);
});
