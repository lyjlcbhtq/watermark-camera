const { test } = require('node:test');
const assert = require('node:assert/strict');
require('../lens-controls.js');

function camera(capabilities = {}, settings = {}) {
  const spec = {
    width: { ideal: 1920 }, height: { ideal: 1080 },
    facingMode: 'environment', frameRate: { ideal: 24, max: 24 },
    advanced: [{ resizeMode: 'none' }],
  };
  const caps = {
    torch: true, zoom: { min: 1, max: 4, step: 0.25 },
    exposureMode: ['manual', 'continuous'], exposureCompensation: { min: -2, max: 2, step: 0.25 },
    focusMode: ['continuous'], ...capabilities,
  };
  const actual = { torch: false, zoom: 1, exposureCompensation: 0, focusMode: 'continuous',
    exposureMode: 'continuous', pointsOfInterest: [], ...settings };
  const calls = [];
  const track = Object.assign(new EventTarget(), {
    kind: 'video', readyState: 'live',
    getCapabilities: () => structuredClone(caps),
    getSettings: () => structuredClone(actual),
    getConstraints: () => structuredClone(spec),
    async applyConstraints(request) {
      calls.push(request);
      Object.assign(actual, request.advanced[0]);
    },
  });
  return { track, calls, actual, spec };
}

function create() {
  const states = [], notices = [];
  const lens = LensControls.create({ onChange: state => states.push(state), onNotice: text => notices.push(text) });
  assert.equal(states.length, 0, 'must be safe to construct before the UI is assigned');
  return { lens, states, notices };
}

const empty = { torch: null, zoom: null, exposure: null, focus: false, busy: false };

test('unsupported, disabled, ended and restricted tracks require no camera reconfiguration or listeners', async () => {
  const { lens, states, notices } = create();
  const { track, calls } = camera();
  let listeners = 0;
  const blocked = () => { throw new Error('Blocked by host'); };
  for (const config of [{ readyState: 'ended' }, { kind: 'audio' }, { getSettings: blocked }, { getCapabilities: blocked },
    { getCapabilities: () => ({}) }, { getConstraints: blocked }, { applyConstraints: undefined }]) {
    lens.attach({ ...track, addEventListener: () => listeners++, ...config });
    assert.deepEqual(states.at(-1), empty);
    assert.equal(await lens.toggleTorch(), false);
    assert.equal(await lens.focusAt(0.2, 0.3), false);
  }
  assert.equal(listeners, 0);
  assert.equal(calls.length, 0);
  assert.equal(notices.length, 0);
});

test('fixed torch, nonsense motor ranges, manual focus/exposure and missing readbacks stay hidden', () => {
  const { lens } = create();
  for (const torch of [[true], [false], false]) {
    const { track } = camera({ torch, zoom: { min: 1, max: 1 } }, { exposureMode: 'manual', focusMode: 'manual' });
    lens.attach(track);
    assert.deepEqual(lens.state(), empty);
  }
  for (const zoom of [{ min: 100, max: 400 }, { min: -1, max: 8 }, { min: 1, max: 2, step: -1 },
    { min: 1, max: Infinity }, { min: '1', max: 3 }]) {
    const { track } = camera({ zoom }, { zoom: zoom.min, torch: undefined, exposureCompensation: null, pointsOfInterest: undefined });
    lens.attach(track);
    assert.deepEqual(lens.state(), empty);
  }
});

test('controls only change the selected lens feature and preserve capture rate, size, focus and lighting across updates', async () => {
  const { lens, states, notices } = create();
  const { track, calls, spec, actual } = camera({ torch: [false, true] });
  lens.attach(track);
  assert.equal(calls.length, 0, 'no automatic lighting or zoom on startup');
  assert.deepEqual(lens.state().zoom.presets, [1, 2]);
  assert.deepEqual(lens.state().torch, { on: false });
  assert.equal(await lens.toggleTorch(), true);
  assert.deepEqual(lens.state().torch, { on: true });
  // Some engines now return only the last applied image group.
  track.getConstraints = () => ({ advanced: [calls.at(-1).advanced[0]] });
  assert.equal(await lens.setZoom(1.9), true);
  assert.equal(await lens.focusAt(0.1, 0.95), true);
  assert.equal(await lens.setExposure(-0.55), true);
  assert.equal(lens.state().zoom.value, 2);
  assert.equal(lens.state().exposure.value, -0.5);
  assert.deepEqual(calls.at(-1).advanced[0], {
    torch: true, zoom: 2, focusMode: 'continuous', pointsOfInterest: [{ x: 0.1, y: 0.95 }], exposureCompensation: -0.5,
  });
  for (const request of calls) {
    assert.deepEqual({ ...request, advanced: request.advanced.slice(1) }, spec);
  }
  assert.equal(await lens.toggleTorch(), true);
  assert.equal(actual.torch, false);
  assert.equal(lens.state().busy, false);
  assert.ok(states.some(state => state.busy));
  assert.deepEqual(notices, []);
  lens.detach();
  assert.equal(calls.length, 5, 'already switched off');
  assert.deepEqual(lens.state(), empty);
});

test('real lens range limits and step apply without inventing 2× or resending the current value', async () => {
  const { lens } = create();
  const { track, calls } = camera({ zoom: { min: 1, max: 1.55, step: 0.1 } });
  lens.attach(track);
  const snapshot = lens.state();
  assert.deepEqual(snapshot.zoom.presets, [1, 1.5]);
  snapshot.zoom.presets[1] = 99;
  assert.deepEqual(lens.state().zoom.presets, [1, 1.5]);
  assert.equal(await lens.setZoom(2), true);
  assert.equal(await lens.setZoom(1.54), true);
  assert.equal(await lens.setZoom(NaN), false);
  assert.equal(await lens.focusAt(Infinity, 0), false);
  assert.equal(await lens.focusAt(0.5, -0.1), false);
  assert.equal(await lens.setExposure(99), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].advanced[0].zoom, 1.5);
  assert.equal(calls[1].advanced[0].exposureCompensation, 2);
});

test('legacy independent image constraints are retried once only on an explicit mixed-constraints rejection', async () => {
  const { lens } = create();
  const { track, calls } = camera();
  const apply = track.applyConstraints;
  let failed = 0;
  track.applyConstraints = async request => {
    if (request.frameRate) {
      failed++;
      throw new DOMException('Mixing ImageCapture and non-ImageCapture constraints is not currently supported', 'OverconstrainedError');
    }
    return apply(request);
  };
  lens.attach(track);
  assert.equal(await lens.setZoom(2), true);
  assert.equal(await lens.setExposure(0.5), true);
  assert.equal(failed, 1);
  assert.deepEqual(calls.at(-1), { advanced: [{ zoom: 2, exposureCompensation: 0.5 }] });
});

test('a rejected or silently ignored request disables that control only and does not report success', async () => {
  const { lens, notices } = create();
  const { track, actual } = camera();
  const apply = track.applyConstraints;
  let failures = 0;
  track.applyConstraints = async request => {
    if (request.advanced[0].zoom) {
      failures++;
      throw new DOMException('Declined', 'NotAllowedError');
    }
    if (!request.advanced[0].pointsOfInterest) return apply(request);
  };
  lens.attach(track);
  assert.equal(await lens.setZoom(2), false);
  assert.equal(await lens.setZoom(2), false);
  assert.equal(failures, 1);
  assert.equal(lens.state().zoom, null);
  assert.equal(await lens.focusAt(0.5, 0.5), false);
  assert.equal(lens.state().focus, false);
  assert.equal(await lens.setExposure(0.5), true);
  assert.equal(actual.exposureCompensation, 0.5);
  assert.equal(notices.length, 2);
});

test('a stale torch report gets a bounded grace period, an unconfirmed light is switched off', async () => {
  const { lens, notices } = create();
  const { track, calls, actual } = camera();
  const getSettings = track.getSettings;
  lens.attach(track);
  let stale = true;
  track.getSettings = () => {
    if (stale && actual.torch) { stale = false; return { ...actual, torch: false }; }
    return getSettings();
  };
  assert.equal(await lens.toggleTorch(), true);
  assert.equal(notices.length, 0);
  assert.equal(await lens.toggleTorch(), true);
  track.getSettings = () => ({ ...actual, torch: false });
  assert.equal(await lens.toggleTorch(), false);
  assert.equal(actual.torch, false);
  assert.equal(calls.at(-1).advanced[0].torch, false);
  assert.match(notices[0], /补光灯/);
  assert.equal(lens.state().torch, null);
});

test('system torch cutoff is not undone by an unrelated zoom, focus or exposure request', async () => {
  const { lens } = create();
  const { track, actual, calls } = camera();
  lens.attach(track);
  assert.equal(await lens.toggleTorch(), true);
  actual.torch = false;
  assert.equal(await lens.setZoom(2), true);
  assert.equal(await lens.focusAt(0.25, 0.75), true);
  assert.equal(await lens.setExposure(0.5), true);
  assert.equal(actual.torch, false);
  assert.equal(lens.state().torch.on, false);
  assert.equal(calls.filter(request => request.advanced[0].torch === true).length, 1);
});

test('mic handoff, hidden preview and throwing UI callbacks do not block lens release', async t => {
  globalThis.document = { hidden: false };
  t.after(() => { delete globalThis.document; });
  const { track, actual, calls } = camera();
  const lens = LensControls.create({ onChange() { throw new Error('UI removed'); } });
  lens.attach(track);
  track.muted = true;
  assert.equal(await lens.toggleTorch(), false);
  track.muted = false;
  track.enabled = false;
  assert.equal(await lens.toggleTorch(), false);
  track.enabled = true;
  document.hidden = true;
  assert.equal(await lens.toggleTorch(), false);
  assert.equal(calls.length, 0);
  document.hidden = false;
  assert.equal(await lens.toggleTorch(), true);
  document.hidden = true;
  lens.detach();
  assert.equal(actual.torch, false);
  assert.deepEqual(lens.state(), empty);
});

test('a late lens request cannot overwrite a replacement camera or relight a released track', async () => {
  const { lens, notices } = create();
  const first = camera(), second = camera({}, { zoom: 1.5 });
  let finish;
  const apply = first.track.applyConstraints;
  first.track.applyConstraints = request => request.advanced[0].torch
    ? new Promise(resolve => { finish = () => resolve(apply(request)); }) : apply(request);
  lens.attach(first.track);
  const pending = lens.toggleTorch();
  assert.equal(lens.state().busy, true);
  assert.equal(await lens.setExposure(1), false);
  lens.attach(second.track);
  assert.equal(await pending, false);
  finish();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(first.actual.torch, false);
  assert.equal(second.calls.length, 0);
  assert.equal(lens.state().zoom.value, 1.5);
  first.track.dispatchEvent(new Event('ended'));
  assert.equal(lens.state().zoom.value, 1.5);
  second.track.dispatchEvent(new Event('ended'));
  assert.deepEqual(lens.state(), empty);
  assert.deepEqual(notices, []);
});

test('a hung driver releases busy state without queuing competing controls', async () => {
  const { lens, notices } = create();
  const { track } = camera();
  let calls = 0;
  track.applyConstraints = () => { calls++; return new Promise(() => {}); };
  lens.attach(track);
  assert.equal(await lens.setZoom(2), false);
  assert.deepEqual(lens.state(), empty);
  assert.equal(await lens.setExposure(1), false);
  assert.equal(calls, 1);
  assert.equal(notices.length, 1);
});

test('tap coordinates honor letterboxing, cropped previews, mirroring and unavailable frames', () => {
  const { lens } = create();
  const rect = { left: 0, top: 100, width: 400, height: 400 };
  const video = { videoWidth: 720, videoHeight: 1440, getBoundingClientRect: () => rect };
  assert.equal(lens.framePoint(99, 300, video), null);
  assert.deepEqual(lens.framePoint(150, 200, video), { x: 0.25, y: 0.25 });
  assert.deepEqual(lens.framePoint(150, 200, video, true), { x: 0.75, y: 0.25 });
  Object.assign(rect, { left: -20, top: 0, width: 440, height: 880 });
  assert.deepEqual(lens.framePoint(90, 220, video), { x: 0.25, y: 0.25 });
  video.videoWidth = 2880;
  assert.equal(lens.framePoint(200, 100, video), null);
  assert.deepEqual(lens.framePoint(200, 440, video), { x: 0.5, y: 0.5 });
  video.videoWidth = 0;
  assert.equal(lens.framePoint(0, 0, video), null);
});
