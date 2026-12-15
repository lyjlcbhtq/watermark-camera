const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const { chromium, webkit } = require('playwright');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'evidence.js'), 'utf8');
const digest = data => createHash('sha256').update(data).digest('hex');
const fixture = (body = Buffer.from('original recording')) => ({
  schema: 'watermark-camera-local-record', schemaVersion: 1,
  file: { algorithm: 'SHA-256', sha256: digest(body), size: body.length, mimeType: 'video/mp4' },
  media: { id: 'record-1', type: 'video' }, captureMetadata: null,
});

function fakeRuntime(postMessage, { failConstruction = false } = {}) {
  const workers = [];
  class Worker {
    constructor(url, options) {
      if (failConstruction) throw new Error('Workers unavailable');
      this.url = String(url); this.options = options; this.terminations = 0;
      workers.push(this);
    }
    postMessage(data) { postMessage?.(this, data); }
    terminate() { this.terminations++; }
  }
  const context = { window: {}, document: { currentScript: { src: 'https://example.test/app/evidence.js' } },
    location: { href: 'https://example.test/app/verify.html' },
    Worker, Blob, URL, DOMException, setTimeout, clearTimeout };
  vm.runInNewContext(source, context);
  return { api: context.window.Evidence, workers };
}

function emitDigest(worker, data) {
  queueMicrotask(async () => {
    const sha256 = digest(Buffer.from(await data.blob.arrayBuffer()));
    worker.onmessage?.({ data: { kind: 'complete', sha256, size: data.blob.size } });
  });
}

test('cancel, deadline and worker failures always terminate their worker and reject once', async t => {
  await t.test('cancellation before starting avoids constructing a worker', async () => {
    const { api, workers } = fakeRuntime();
    const controller = new AbortController(); controller.abort();
    await assert.rejects(api.hashBlob(new Blob(['a']), { signal: controller.signal }), { name: 'AbortError' });
    assert.equal(workers.length, 0);
  });
  await t.test('cancellation during hashing clears worker handlers and ignores late replies', async () => {
    const { api, workers } = fakeRuntime();
    const controller = new AbortController();
    const result = api.hashBlob(new Blob(['a']), { signal: controller.signal });
    const staleReply = workers[0].onmessage;
    controller.abort();
    await assert.rejects(result, { name: 'AbortError' });
    staleReply({ data: { kind: 'complete', sha256: digest('a'), size: 1 } });
    assert.equal(workers[0].terminations, 1);
    assert.equal(workers[0].onmessage, null);
    assert.equal(workers[0].onerror, null);
  });
  await t.test('a stalled worker times out and is released', async () => {
    const { api, workers } = fakeRuntime();
    await assert.rejects(api.hashBlob(new Blob(['a']), { timeoutMs: 10 }), { name: 'TimeoutError' });
    assert.equal(workers[0].terminations, 1);
  });
  for (const [name, report, errorName] of [
    ['module load failure', w => w.onerror({ preventDefault() {} }), 'NotSupportedError'],
    ['message decode failure', w => w.onmessageerror(), 'DataError'],
    ['malformed result', w => w.onmessage({ data: { kind: 'complete', sha256: 'wrong', size: 1 } }), 'DataError'],
    ['digest is not a string', w => w.onmessage({ data: { kind: 'complete', sha256: [digest('a')], size: 1 } }), 'DataError'],
    ['reported hash failure', w => w.onmessage({ data: { kind: 'error' } }), 'DataError'],
  ]) {
    await t.test(name, async () => {
      const { api, workers } = fakeRuntime(w => queueMicrotask(() => report(w)));
      await assert.rejects(api.hashBlob(new Blob(['a'])), { name: errorName });
      assert.equal(workers[0].terminations, 1);
    });
  }
  await t.test('constructor failure rejects without a stuck promise', async () => {
    const { api } = fakeRuntime(null, { failConstruction: true });
    await assert.rejects(api.hashBlob(new Blob(['a'])), { name: 'NotSupportedError' });
  });
});

test('capture metadata is snapshotted before hashing and old records remain explicitly unattested', async () => {
  const { api, workers } = fakeRuntime(emitDigest);
  const metadata = { vehicle: 'test car', location: { accuracy: 18 } };
  const record = { id: '1', type: 'video', timestamp: 123, blob: new Blob(['original']), evidence: metadata };
  const pending = api.createManifest(record, { onProgress() { throw new Error('display failed'); } });
  metadata.location.accuracy = 999; metadata.vehicle = 'changed';
  const manifest = await pending;
  assert.equal(manifest.captureMetadata.vehicle, 'test car');
  assert.equal(manifest.captureMetadata.location.accuracy, 18);
  assert.equal(manifest.file.sha256, digest('original'));
  assert.equal(manifest.attestation.status, 'local-unattested');
  assert.equal(manifest.attestation.trustedTimestamp, null);
  assert.equal(manifest.attestation.thirdPartyReceipt, null);
  assert.match(manifest.attestation.limitation, /不能证明拍摄时间、地点、来源真实/);
  assert.equal(workers[0].url, 'https://example.test/app/evidence-worker.js');
  assert.equal(workers[0].terminations, 1);
  const legacy = await api.createManifest({ ...record, evidence: undefined });
  assert.equal(legacy.captureMetadata, null);
});

test('the whole exported manifest must fit the verifier limit, including its wrapper', async () => {
  const { api } = fakeRuntime(emitDigest);
  const record = { id: '1', type: 'video', timestamp: 123, blob: new Blob(['a']),
    evidence: { note: 'x'.repeat(api.maxManifestBytes - 20) } };
  await assert.rejects(api.createManifest(record), { name: 'DataError' });
  record.evidence.note = 'x'.repeat(api.maxManifestBytes - 4096);
  const exported = await api.createManifest(record);
  assert.equal(api.validateManifest(exported).file.sha256, digest('a'));
});

test('malformed records are rejected and altered files or metadata never gain authentication', async () => {
  const { api, workers } = fakeRuntime(emitDigest);
  const media = Buffer.from('original recording');
  for (const record of [null, [], {}, { ...fixture(media), schemaVersion: 99 },
    { ...fixture(media), file: { ...fixture(media).file, size: -1 } },
    { ...fixture(media), file: { ...fixture(media).file, sha256: 'not-a-hash' } },
    { ...fixture(media), file: { ...fixture(media).file, sha256: [digest(media)] } },
    { ...fixture(media), file: { ...fixture(media).file, algorithm: 'MD5' } }]) {
    await assert.rejects(api.verifyFile(new Blob([media]), record), { name: 'DataError' });
  }
  assert.equal(workers.length, 0);
  const shorter = await api.verifyFile(new Blob(['short']), fixture(media));
  assert.equal(shorter.reason, 'size');
  assert.equal(workers.length, 0);
  const changed = Buffer.from(media); changed[0] ^= 1;
  const mismatch = await api.verifyFile(new Blob([changed]), fixture(media));
  assert.equal(mismatch.matches, false);
  assert.equal(mismatch.reason, 'sha256');
  const forged = { ...fixture(media), attestation: { status: 'official', authenticated: true },
    captureMetadata: { time: '1900-01-01', location: 'a claimed location' } };
  const matching = await api.verifyFile(new Blob([media]), forged);
  assert.equal(matching.matches, true);
  assert.equal(matching.authenticated, false);
  assert.match(matching.limitation, /记录未被重写/);
});

let server, browser, origin;
before(async () => {
  server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, 'http://localhost');
      if (url.pathname === '/watermark-camera/harness.html') {
        response.writeHead(200, { 'Content-Type': 'text/html' });
        response.end('<!doctype html><meta charset="utf-8"><script src="./evidence.js"></script>');
        return;
      }
      const relative = decodeURIComponent(url.pathname).replace(/^\/watermark-camera\//, '');
      const file = path.resolve(root, relative);
      if (!file.startsWith(root + path.sep)) { response.writeHead(404).end(); return; }
      const body = await fsp.readFile(file);
      response.writeHead(200, { 'Content-Type': { '.js': 'application/javascript', '.html': 'text/html' }[path.extname(file)] || 'application/octet-stream' });
      response.end(body);
    } catch { response.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}/watermark-camera/`;
  browser = await (process.env.TEST_WEBKIT ? webkit : chromium).launch();
});
after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)); });

async function browserPage(t, verify = false) {
  const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.addInitScript(() => {
    const NativeWorker = window.Worker;
    window.hashWorkers = [];
    window.Worker = class extends NativeWorker {
      constructor(...args) { super(...args); this.terminations = 0; window.hashWorkers.push(this); }
      terminate() { this.terminations++; return super.terminate(); }
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(origin + (verify ? 'verify.html' : 'harness.html'));
  return page;
}

test('real browser Worker SHA-256 matches Node crypto for empty, exact-chunk and multi-chunk files', async t => {
  const page = await browserPage(t);
  for (const size of [0, 2 * 1024 * 1024, 5 * 1024 * 1024 + 17]) {
    const expectedBytes = Buffer.allocUnsafe(size);
    for (let i = 0; i < size; i++) expectedBytes[i] = i % 251;
    const result = await page.evaluate(async size => {
      const bytes = new Uint8Array(size);
      for (let i = 0; i < size; i++) bytes[i] = i % 251;
      const progress = [];
      const sha256 = await Evidence.hashBlob(new Blob([bytes]), { onProgress: value => progress.push(value.loaded) });
      return { sha256, progress, terminations: window.hashWorkers.at(-1).terminations };
    }, size);
    assert.equal(result.sha256, digest(expectedBytes));
    assert.equal(result.terminations, 1);
    assert.equal(result.progress.at(-1), size);
    for (let i = 1; i < result.progress.length; i++) {
      assert.ok(result.progress[i] >= result.progress[i - 1]);
      assert.ok(result.progress[i] - result.progress[i - 1] <= 2 * 1024 * 1024);
    }
  }
});

test('verify page rejects invalid JSON and displays matching user metadata as untrusted text without upload', async t => {
  const page = await browserPage(t, true);
  const network = [];
  page.on('request', request => network.push({ method: request.method(), url: request.url() }));
  const media = Buffer.from('original recording');
  await page.locator('#media-file').setInputFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: media });
  await page.locator('#record-file').setInputFiles({ name: 'record.json', mimeType: 'application/json', buffer: Buffer.from('{bad json') });
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'error');
  assert.match(await page.locator('#status').textContent(), /不是有效的 JSON/);
  assert.equal(await page.locator('#verify-button').isEnabled(), true);
  const malicious = '<img src=x onerror="window.metadataExecuted=true">';
  const record = { ...fixture(media), captureMetadata: { vehicle: malicious }, attestation: { status: 'official', authenticated: true } };
  await page.locator('#record-file').setInputFiles({ name: 'record.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(record)) });
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'match');
  assert.match(await page.locator('#status').textContent(), /时间、地点及来源仍未经认证/);
  assert.equal(JSON.parse(await page.locator('#metadata').textContent()).captureMetadata.vehicle, malicious);
  assert.equal(await page.locator('#metadata img').count(), 0);
  assert.equal(await page.evaluate(() => window.metadataExecuted), undefined);
  assert.equal(await page.locator('#cancel-button').isVisible(), false);
  assert.equal(await page.locator('#verify-progress').isVisible(), false);
  // WebKit reports local Blob reads as GETs. Only permit those and our static
  // worker dependencies, with no query string that could carry metadata.
  const scripts = new Set(['evidence-worker.js', 'vendor/noble-hashes/sha2.js', 'vendor/noble-hashes/utils.js',
    'vendor/noble-hashes/_md.js', 'vendor/noble-hashes/_u64.js'].map(name => origin + name));
  assert.ok(network.every(request => {
    const url = new URL(request.url);
    const localBlob = url.protocol === 'blob:' && url.origin === new URL(origin).origin;
    return request.method === 'GET' && (scripts.has(request.url) || localBlob);
  }), 'no media or location upload');
  const changed = Buffer.from(media); changed[0] ^= 1;
  await page.locator('#media-file').setInputFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: changed });
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'mismatch');
  assert.match(await page.locator('#status').textContent(), /不一致/);
});

test('changing or clearing either selected file clears the previous verification result and details', async t => {
  const page = await browserPage(t, true);
  const original = Buffer.from('original recording');
  const changed = Buffer.from(original); changed[0] ^= 1;
  const selectMedia = bytes => page.locator('#media-file').setInputFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: bytes });
  const selectRecord = bytes => page.locator('#record-file').setInputFiles({ name: 'record.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ ...fixture(bytes), captureMetadata: { vehicle: 'test vehicle' } })) });
  const assertReset = async () => {
    assert.equal(await page.locator('#status').getAttribute('data-state'), '');
    assert.equal(await page.locator('#details').isVisible(), false);
    assert.equal(await page.locator('#metadata').textContent(), '');
    assert.equal(await page.locator('#verify-button').isEnabled(), true);
  };
  await selectMedia(original);
  await selectRecord(original);
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'match');
  assert.equal(await page.locator('#details').isVisible(), true);
  await selectMedia(changed);
  await assertReset();
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'mismatch');
  await selectRecord(changed);
  await assertReset();
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'match');
  await page.locator('#record-file').setInputFiles([]);
  await assertReset();
  await selectRecord(changed);
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'match');
  await page.locator('#media-file').setInputFiles([]);
  await assertReset();
});

test('changing selection cancels the pending verification and late results cannot replace the new result', async t => {
  const page = await browserPage(t, true);
  // Control completion separately from cancellation to exercise stale asynchronous
  // results even when a platform operation cannot be interrupted immediately.
  await page.evaluate(() => {
    const original = window.Evidence;
    window.pendingVerifications = [];
    window.Evidence = { ...original, verifyFile: (_blob, _record, options) => new Promise(resolve => {
      window.pendingVerifications.push({ resolve, signal: options.signal, progress: options.onProgress });
    }) };
  });
  const bytes = Buffer.from('original recording');
  await page.locator('#media-file').setInputFiles({ name: 'old.mp4', mimeType: 'video/mp4', buffer: bytes });
  await page.locator('#record-file').setInputFiles({ name: 'old.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture(bytes))) });
  await page.click('#verify-button');
  await page.waitForFunction(() => window.pendingVerifications.length === 1);
  await page.locator('#media-file').setInputFiles({ name: 'new.mp4', mimeType: 'video/mp4', buffer: Buffer.from('different file') });
  assert.equal(await page.evaluate(() => window.pendingVerifications[0].signal.aborted), true);
  assert.equal(await page.locator('#status').getAttribute('data-state'), '');
  assert.equal(await page.locator('#details').isVisible(), false);
  await page.click('#verify-button');
  await page.waitForFunction(() => window.pendingVerifications.length === 2);
  await page.evaluate(() => window.pendingVerifications[1].resolve({ matches: false }));
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'mismatch');
  const currentMessage = await page.locator('#status').textContent();
  await page.evaluate(async () => {
    window.pendingVerifications[0].progress({ progress: 1 });
    window.pendingVerifications[0].resolve({ matches: true });
    await Promise.resolve();
  });
  assert.equal(await page.locator('#status').getAttribute('data-state'), 'mismatch');
  assert.equal(await page.locator('#status').textContent(), currentMessage);
  assert.equal(await page.locator('#verify-button').isEnabled(), true);
});

test('a stalled file-provider read can be cancelled or timed out, then retried without reselecting', async t => {
  const page = await browserPage(t, true);
  const media = Buffer.from('original recording');
  await page.locator('#media-file').setInputFiles({ name: 'clip.mp4', mimeType: 'video/mp4', buffer: media });
  await page.locator('#record-file').setInputFiles({ name: 'record.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture(media))) });
  await page.evaluate(() => {
    const nativeReader = window.FileReader;
    const nativeTimeout = window.setTimeout.bind(window);
    window.abortCount = 0;
    window.setTimeout = (callback, delay, ...args) => {
      if (delay === 30000) window.expireRead = callback;
      return nativeTimeout(callback, delay, ...args);
    };
    window.FileReader = class {
      readAsText() {}
      abort() { window.abortCount++; this.onabort(); }
    };
    window.restoreReader = () => { window.FileReader = nativeReader; window.setTimeout = nativeTimeout; };
  });
  await page.click('#verify-button');
  await page.click('#cancel-button');
  assert.match(await page.locator('#status').textContent(), /已取消/);
  assert.equal(await page.locator('#file-fields').isEnabled(), true);
  await page.click('#verify-button');
  await page.evaluate(() => window.expireRead());
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'error');
  assert.match(await page.locator('#status').textContent(), /读取校验记录超时/);
  assert.equal(await page.evaluate(() => window.abortCount), 2);
  assert.equal(await page.evaluate(() => window.hashWorkers.length), 0);
  await page.evaluate(() => window.restoreReader());
  await page.click('#verify-button');
  await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'match');
});

test('private record details stay collapsed until requested and are cleared on exit or manual reset', async t => {
  const page = await browserPage(t, true);
  await page.setViewportSize({ width: 320, height: 568 });
  const media = Buffer.from('original recording');
  const record = { ...fixture(media), captureMetadata: { vehicle: 'private vehicle' } };
  for (const reset of ['manual', 'pagehide']) {
    await page.locator('#media-file').setInputFiles({ name: 'long filename '.repeat(10) + '.mp4', mimeType: 'video/mp4', buffer: media });
    await page.locator('#record-file').setInputFiles({ name: 'record.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(record)) });
    await page.click('#verify-button');
    await page.waitForFunction(() => document.querySelector('#status').dataset.state === 'match');
    assert.equal(await page.locator('#metadata').isVisible(), false);
    await page.click('#details summary');
    assert.equal(await page.locator('#metadata').isVisible(), true);
    assert.match(await page.locator('#metadata').textContent(), /private vehicle/);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (reset === 'manual') await page.click('#clear-button');
    else await page.evaluate(() => dispatchEvent(new Event('pagehide')));
    assert.equal(await page.locator('#metadata').textContent(), '');
    assert.equal(await page.locator('#details').isVisible(), false);
    assert.equal(await page.locator('#status').getAttribute('data-state'), '');
    assert.deepEqual(await page.locator('input').evaluateAll(inputs => inputs.map(input => input.files.length)), [0, 0]);
  }
});
