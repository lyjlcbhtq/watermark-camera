const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, webkit } = require('playwright');

const script = fs.readFileSync(path.join(__dirname, '../recording-recovery.js'));
const album = fs.readFileSync(path.join(__dirname, '../media-store.js'));
let server, browser, origin;
before(async () => {
  server = http.createServer((req, res) => {
    if (req.url.endsWith('.js')) {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(req.url.endsWith('/media-store.js') ? album : script);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html' }).end(`<script>
      window.openRecovery = () => new Promise((resolve, reject) => {
        const request = indexedDB.open('watermark-camera-recovery:' + new URL('./', location.href).pathname);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      window.start = (id, timestamp = Date.now()) => {
        window.writer = RecordingRecovery.begin({ id, timestamp, mimeType: 'video/mp4' });
        return timestamp;
      };
      window.writePart = text => writer.append(new Blob([text]));
      window.saved = [];
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (row, ...args) {
        if (this.name === 'clips') this.transaction.addEventListener('complete', () => saved.push(row));
        return put.call(this, row, ...args);
      };
    </script><script src="./media-store.js"></script><script src="./recording-recovery.js"></script>`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = 'http://127.0.0.1:' + server.address().port + '/driver/';
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await new Promise(resolve => server?.close(resolve));
});

async function fixture(t, engine = chromium) {
  const context = engine === chromium ? await browser.newContext() : await engine.launchPersistentContext('');
  t.after(() => context.close());
  const errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  t.after(() => assert.deepEqual(errors, [], 'no unhandled errors in the recovery path'));
  const page = await context.newPage();
  await page.goto(origin);
  assert.equal(await page.evaluate(() => RecordingRecovery.isSupported()), true);
  return { context, page };
}

const firstCommit = page => page.waitForFunction(() => saved.length > 0, null, { timeout: 8000 });

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' keeps only committed fragments when a live owner closes, without mixing apps on the origin', {
    skip: engine === webkit && !process.env.TEST_WEBKIT && 'Set TEST_WEBKIT=1 to exercise persistent WebKit',
  }, async t => {
    const { page, context } = await fixture(t, engine);
    const time = await page.evaluate(() => {
      const timestamp = start('owned');
      writePart('committed');
      return timestamp;
    });
    await firstCommit(page);
    const second = await context.newPage();
    await second.goto(origin + 'index.html?other=1');
    assert.deepEqual(await second.evaluate(async () => {
      const r = RecordingRecovery;
      start('owned');
      writePart('another window');
      return [await r.list(), await r.read('owned'), await r.discard('owned'), await writer.stop()];
    }), [[], null, false, false]);
    await page.evaluate(() => writePart('uncommitted'));
    await page.close(); // No stop() and no final encoder event.
    const result = await second.evaluate(async () => {
      const list = await RecordingRecovery.list();
      const blob = await RecordingRecovery.read('owned');
      return [list, await blob?.text(), blob?.type];
    });
    assert.deepEqual(result, [[{ id: 'owned', timestamp: time, size: 9, mimeType: 'video/mp4' }], 'committed', 'video/mp4']);
    await second.goto(origin + 'another-camera/');
    assert.deepEqual(await second.evaluate(() => RecordingRecovery.list()), []);
    await second.goto(origin);
    assert.equal(await second.evaluate(() => RecordingRecovery.discard('owned')), true);
    assert.deepEqual(await second.evaluate(() => RecordingRecovery.list()), []);
  });
}

test('first part commits promptly, subsequent parts coalesce, and closing flushes one contiguous prefix', async t => {
  const { page } = await fixture(t);
  await page.evaluate(() => {
    start('batch');
    writer.append(new Blob(['1'], { type: 'video/webm;codecs=vp8' }));
  });
  await firstCommit(page);
  await page.clock.install();
  await page.evaluate(() => {
    writePart('2');
    writePart('3');
    writePart('4');
  });
  await page.clock.fastForward(2200);
  assert.equal(await page.evaluate(() => saved.length), 1);
  await page.clock.fastForward(2000);
  await page.waitForFunction(() => saved.length >= 2);
  const result = await page.evaluate(async () => {
    writePart('5');
    const ok = await writer.stop();
    const after = writePart('6');
    const blob = await RecordingRecovery.read('batch');
    return [ok, after, await blob.text(), blob.type, saved.map(row => [row.count, row.size]), Object.keys(saved[0]).sort()];
  });
  assert.deepEqual(result, [true, false, '12345', 'video/webm', [[1, 1], [2, 4], [3, 5]],
    ['count', 'id', 'mimeType', 'size', 'timestamp']]);
});

test('an original commit can cancel a pending final flush, and crash leftovers are never reinserted', async t => {
  const { page } = await fixture(t);
  await page.evaluate(() => { start('finished'); writePart('start'); });
  await firstCommit(page);
  assert.deepEqual(await page.evaluate(async () => {
    writePart('tail');
    const stopping = writer.stop();
    const gone = await RecordingRecovery.discard('finished');
    await stopping;
    start('stale');
    writePart('crash just after album commit');
    await writer.stop();
    await MediaStore.put({ id: 'stale', timestamp: Date.now(), type: 'video', blob: new Blob(['original']) });
    // A scan cannot deserialize a large original to determine whether it exists.
    const get = IDBObjectStore.prototype.get;
    IDBObjectStore.prototype.get = function(...args) {
      if (this.name === 'media') throw new Error('unexpected media read');
      return get.apply(this, args);
    };
    const hidden = await RecordingRecovery.list();
    IDBObjectStore.prototype.get = get;
    const intact = await (await MediaStore.get('stale')).blob.text();
    await MediaStore.remove('stale'); // The user subsequently deleted the full original.
    return [gone, hidden, intact, await RecordingRecovery.read('finished'), await RecordingRecovery.read('stale')];
  }), [true, [], 'original', null, null]);
});

test('a failed transaction preserves the previous prefix, never appending after a hole', async t => {
  const { page } = await fixture(t);
  await page.evaluate(() => { start('fail'); writePart('one'); });
  await firstCommit(page);
  assert.deepEqual(await page.evaluate(async () => {
    const add = IDBObjectStore.prototype.add;
    IDBObjectStore.prototype.add = function (...args) {
      if (this.name === 'parts') throw new DOMException('No quota', 'QuotaExceededError');
      return add.apply(this, args);
    };
    writer.append(new Blob([new Uint8Array(4 * 1024 * 1024)]));
    writePart('three');
    await writer.stop();
    IDBObjectStore.prototype.add = add;
    const previous = await RecordingRecovery.read('fail');
    return [saved.length, await previous.text(), await RecordingRecovery.discard('fail')];
  }), [1, 'one', true]);
});

test('expired drafts are removed after the owner releases the lock, even during another recording', async t => {
  const { page, context } = await fixture(t);
  await page.evaluate(() => { start('expired', Date.now() - 86400001); writePart('old'); });
  await firstCommit(page);
  const other = await context.newPage();
  await other.goto(origin);
  await other.evaluate(async () => {
    start('active');
    writePart('other');
    await writer.stop();
  });
  assert.deepEqual(await page.evaluate(() => saved.map(row => row.id)), ['expired']);
  assert.equal(await other.evaluate(() => RecordingRecovery.discard('expired')), false);
  await page.evaluate(() => writer.stop());
  assert.deepEqual(await other.evaluate(async () => (await RecordingRecovery.list()).map(row => row.id)), ['active']);
  assert.equal(await other.evaluate(async () => {
    const db = await openRecovery();
    const store = db.transaction('parts').objectStore('parts');
    const request = store.count();
    return new Promise(resolve => {
      request.onsuccess = () => { db.close(); resolve(request.result); };
    });
  }), 1);
});

test('missing storage, unavailable estimates, denied locks and low quota do not block camera work', async t => {
  const { page } = await fixture(t);
  const results = await page.evaluate(async () => {
    const r = RecordingRecovery;
    async function run() {
      start('fallback');
      writePart('example');
      return writer.stop();
    }
    const room = navigator.storage.estimate.bind(navigator.storage);
    const open = indexedDB.open.bind(indexedDB);
    let opens = 0;
    indexedDB.open = (...args) => { opens++; return open(...args); };
    navigator.storage.estimate = async () => ({ quota: 225 * 1024 * 1024, usage: 40 * 1024 * 1024 });
    const low = await run();
    navigator.storage.estimate = async () => ({});
    const unknown = await run();
    navigator.storage.estimate = () => { throw Error('storage blocked'); };
    const denied = await run();
    navigator.storage.estimate = room;
    navigator.locks.request = async () => { throw Error('locks blocked'); };
    const blocked = await run();
    Object.defineProperty(window, 'indexedDB', { get: () => { throw new DOMException('Private mode', 'SecurityError'); } });
    return [low, unknown, denied, blocked, r.isSupported(), await run(), await r.list(), opens];
  });
  assert.deepEqual(results, [false, false, false, false, false, false, [], 0]);
});

test('age, count and size limits never evict an unexpired earlier recording', async t => {
  const { page } = await fixture(t);
  assert.deepEqual(await page.evaluate(async () => {
    const results = [];
    for (let i = 0; i < 9; i++) {
      start('clip-' + i, Date.now() - 10000 + i);
      writePart('k');
      results.push(await writer.stop());
    }
    const clips = await RecordingRecovery.list();
    await RecordingRecovery.discard('clip-1');
    start('oversize');
    const tooBig = writer.append(new Blob([new Uint8Array(64 * 1024 * 1024 + 1)]));
    await writer.stop();
    return [results, clips.map(row => row.id), tooBig, await RecordingRecovery.read('oversize')];
  }), [[true, true, true, true, true, true, true, true, false],
    ['clip-7', 'clip-6', 'clip-5', 'clip-4', 'clip-3', 'clip-2', 'clip-1', 'clip-0'], false, null]);
});

test('a stalled lock request times out, and delayed grants cannot resurrect discarded work', async t => {
  const { page } = await fixture(t);
  const result = await page.evaluate(async () => {
    const lock = navigator.locks.request.bind(navigator.locks);
    let resume;
    navigator.locks.request = (name, options, callback) => new Promise(resolve => {
      resume = () => resolve(callback({ name }));
    });
    start('late');
    writePart('late');
    const ok = await writer.stop();
    navigator.locks.request = lock;
    resume();
    return [ok, await RecordingRecovery.discard('late'), await RecordingRecovery.read('late')];
  });
  assert.deepEqual(result, [false, true, null]);
});

test('a failed explicit delete returns false and retains the complete previous data for retry', async t => {
  const { page } = await fixture(t);
  const result = await page.evaluate(async () => {
    start('remove');
    writePart('saved');
    await writer.stop();
    const remove = IDBObjectStore.prototype.delete;
    IDBObjectStore.prototype.delete = function (...args) {
      if (this.name === 'parts') throw Error('write blocked');
      return remove.apply(this, args);
    };
    const ok = await RecordingRecovery.discard('remove');
    IDBObjectStore.prototype.delete = remove;
    const blob = await RecordingRecovery.read('remove');
    return [ok, await blob.text(), await RecordingRecovery.discard('remove')];
  });
  assert.deepEqual(result, [false, 'saved', true]);
});

test('a real native recorder fragment survives owner loss byte-for-byte without creating an album work', async t => {
  const { page, context } = await fixture(t);
  await page.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 240;
    const ctx = canvas.getContext('2d');
    const recorder = new MediaRecorder(canvas.captureStream(10), { mimeType: 'video/webm;codecs=vp8' });
    const writer = RecordingRecovery.begin({ id: 'native', timestamp: Date.now(), mimeType: '' });
    recorder.ondataavailable = event => {
      if (!event.data.size) return;
      window.originalFragment ||= event.data;
      writer.append(event.data, recorder.mimeType);
    };
    let position = 0;
    setInterval(() => {
      ctx.fillStyle = '#345';
      ctx.fillRect(0, 0, 320, 240);
      ctx.fillStyle = '#f83';
      ctx.fillRect(position++ % 280, 80, 40, 40);
    }, 65);
    recorder.start(250);
  });
  await firstCommit(page);
  const expected = await page.evaluate(async () => Array.from(new Uint8Array(
    await crypto.subtle.digest('SHA-256', await originalFragment.arrayBuffer()))));
  await page.close();
  const next = await context.newPage();
  await next.goto(origin);
  const recovered = await next.evaluate(async () => {
    const blob = await RecordingRecovery.read('native');
    return {
      type: blob?.type, album: await MediaStore.list(),
      digest: blob && Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))),
    };
  });
  assert.deepEqual(recovered, { type: 'video/webm', album: [], digest: expected });
});

test('a stalled open cannot strand the writer or let a late callback clear a later capture', async t => {
  const { page } = await fixture(t);
  const result = await page.evaluate(async () => {
    const native = indexedDB.open.bind(indexedDB);
    const stalled = {};
    indexedDB.open = () => stalled;
    const timeout = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => timeout(fn, delay === 2500 ? 50 : delay, ...args);
    start('stalled');
    writePart('unfinished');
    const first = await writer.stop();
    indexedDB.open = native;
    start('next');
    writePart('fresh');
    const second = await writer.stop();
    let closed = false;
    stalled.result = { close: () => { closed = true; } };
    stalled.onsuccess();
    return [first, second, closed, (await RecordingRecovery.list()).map(item => item.id)];
  });
  assert.deepEqual(result, [false, true, true, ['next']]);
});

test('a transient album lookup failure hides the fragment without deleting it', async t => {
  const { page } = await fixture(t);
  assert.deepEqual(await page.evaluate(async () => {
    start('deferred');
    writePart('retained');
    await writer.stop();
    const album = MediaStore;
    window.MediaStore = { has: async () => { throw Error('album not ready'); } };
    const pending = await RecordingRecovery.list();
    window.MediaStore = album;
    return [pending, await (await RecordingRecovery.read('deferred')).text()];
  }), [[], 'retained']);
});

test('MP4 initialization headers and slow encoder output do not impose another four-second wait', async t => {
  const { page } = await fixture(t);
  await page.clock.install();
  await page.evaluate(() => {
    start('slow');
    writer.append(new Blob([new Uint8Array(752)]));
  });
  await firstCommit(page);
  await page.evaluate(() => writer.append(new Blob([new Uint8Array(7000)])));
  await page.waitForFunction(() => saved.length === 2, null, { timeout: 2000 });
  await page.clock.fastForward(5500);
  await page.evaluate(() => writePart('slow'));
  await page.waitForFunction(() => saved.length === 3, null, { timeout: 2000 });
  assert.deepEqual(await page.evaluate(() => saved.map(row => row.size)), [752, 7752, 7756]);
  await page.evaluate(() => writer.stop());
});

test('camera owner loss exposes a separate, downloadable fragment and confirmed removal leaves no album item', async t => {
  const { createAppServer } = await import('../server.mjs');
  const app = createAppServer({ basePath: '/camera/', apiKey: '' });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  const url = 'http://127.0.0.1:' + app.address().port + '/camera/';
  const context = await browser.newContext({ viewport: { width: 320, height: 568 } });
  const errors = [];
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
  t.after(async () => {
    await context.close();
    await new Promise(resolve => app.close(resolve));
    assert.deepEqual(errors, []);
  });
  await context.addInitScript(() => {
    if (location.protocol !== 'http:') return;
    Object.defineProperty(navigator, 'geolocation', { value: null });
    navigator.mediaDevices.getUserMedia = async ({ video }) => {
      if (!video) throw new DOMException('Denied', 'NotAllowedError');
      const canvas = document.createElement('canvas');
      canvas.width = 240;
      canvas.height = 320;
      const ctx = canvas.getContext('2d');
      const stream = canvas.captureStream(12);
      setInterval(() => {
        ctx.fillStyle = '#345'; ctx.fillRect(0, 0, 240, 320);
        ctx.fillStyle = '#f81'; ctx.fillRect(Date.now() % 190, 160, 45, 45);
      }, 65);
      return stream;
    };
    // Use the native fast-start WebM encoder to keep this integration test short.
    window.encoded = [];
    window.MediaRecorder = class extends MediaRecorder {
      static isTypeSupported(type) { return type.startsWith('video/webm') && super.isTypeSupported(type); }
      start() {
        this.addEventListener('dataavailable', event => encoded.push(event.data));
        super.start(250);
      }
    };
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (row, ...args) {
      if (this.name === 'clips') this.transaction.addEventListener('complete', () => { window.prefix = row.size; });
      return put.call(this, row, ...args);
    };
    // Simulate losing the owner before the usual background save can run.
    for (const event of ['pagehide', 'visibilitychange']) {
      window.addEventListener(event, e => { if (window.interrupted) e.stopImmediatePropagation(); }, true);
    }
  });
  const owner = await context.newPage();
  await owner.goto(url);
  await owner.waitForSelector('#loading-overlay.hidden', { state: 'attached' });
  await owner.click('#shutter-btn');
  await owner.waitForFunction(() => window.prefix > 0, null, { timeout: 10000 });
  const expected = await owner.evaluate(async () => {
    window.interrupted = true;
    return Array.from(new Uint8Array(await new Blob(encoded).slice(0, prefix).arrayBuffer()));
  });
  await owner.close();
  const gallery = await context.newPage();
  await gallery.goto(url);
  await gallery.click('#btn-gallery');
  const recovery = gallery.locator('#recovery-section');
  await recovery.getByRole('button', { name: '准备下载' }).click();
  assert.equal(await gallery.locator('.gallery-item').count(), 0);
  const downloading = gallery.waitForEvent('download');
  await recovery.getByRole('button', { name: '下载片段' }).click();
  const file = await downloading;
  assert.match(file.suggestedFilename(), /未完成.*\.webm$/);
  assert.deepEqual(fs.readFileSync(await file.path()), Buffer.from(expected));
  gallery.once('dialog', dialog => dialog.accept());
  await recovery.getByRole('button', { name: /删除临时片段/ }).click();
  await recovery.waitFor({ state: 'hidden' });
  assert.deepEqual(await gallery.evaluate(() => RecordingRecovery.list()), []);
  assert.deepEqual(await gallery.evaluate(() => MediaStore.list()), []);
});
