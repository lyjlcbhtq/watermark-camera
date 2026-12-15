// Best-effort recovery of a contiguous prefix the encoder actually delivered.
// Never inserts an album item, modifies an original or promises a playable file.
(function (root) {
  'use strict';

  const scope = new URL('./', location.href).pathname;
  const dbName = 'watermark-camera-recovery:' + scope;
  const MiB = 1024 * 1024;
  const maxClip = 64 * MiB, maxTotal = 96 * MiB, maxClips = 8;
  const lifetime = 24 * 60 * 60 * 1000;
  const writers = new Map();
  let database, opening;

  function available() {
    try { return !!(root.indexedDB?.open && root.navigator.locks?.request && root.IDBKeyRange && root.AbortController); }
    catch (_) { return false; }
  }
  function isSupported() {
    try { return available() && typeof root.navigator.storage?.estimate === 'function'; }
    catch (_) { return false; }
  }
  function validId(id) {
    return typeof id === 'string' && /^[a-zA-Z0-9:_-]{1,128}$/.test(id);
  }
  function container(type) {
    // A fragment may lack the optional codecs parameter or any type at all.
    const name = typeof type === 'string' && type.split(';')[0].trim().toLowerCase();
    return name === 'video/mp4' || name === 'video/webm' ? name : '';
  }
  async function hasRoom() {
    let timer;
    try {
      const info = await Promise.race([
        root.navigator.storage.estimate(),
        new Promise(resolve => { timer = setTimeout(resolve, 1000); }),
      ]);
      // Leave room for the actual album write and avoid competing near quota.
      return Number.isFinite(info?.quota) && Number.isFinite(info?.usage) &&
        info.usage >= 0 && info.quota - info.usage >= 192 * MiB;
    } catch (_) { return false; }
    finally { clearTimeout(timer); }
  }

  // The browser frees this exclusive lock on a crash. No guessed heartbeat
  // or timestamp can make another window's live recording safe to delete.
  function acquire(id) {
    return new Promise(resolve => {
      let expired = false;
      // A just-closed WebKit tab may retain its lock for another task. Give
      // it a brief handoff window, never stealing a live or suspended lock.
      const controller = new AbortController();
      const timer = setTimeout(() => {
        expired = true;
        controller.abort();
        resolve(null);
      }, 350);
      function unavailable() { clearTimeout(timer); resolve(null); }
      try {
        root.navigator.locks.request(dbName + ':' + id, { signal: controller.signal }, lock => {
          clearTimeout(timer);
          if (expired || !lock) return resolve(null);
          return new Promise(release => resolve(release));
        }).catch(unavailable);
      } catch (_) { unavailable(); }
    });
  }

  function open() {
    if (database) return Promise.resolve(database);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let expired = false;
      let request;
      const fail = () => { expired = true; clearTimeout(timer); reject(new Error('临时片段存储不可用')); };
      const timer = setTimeout(fail, 2500);
      try { request = root.indexedDB.open(dbName, 1); }
      catch (_) { fail(); return; }
      request.onerror = request.onblocked = fail;
      request.onupgradeneeded = () => {
        if (expired) { request.transaction.abort(); return; }
        request.result.createObjectStore('clips', { keyPath: 'id' });
        request.result.createObjectStore('parts');
      };
      request.onsuccess = () => {
        const db = request.result;
        if (expired) { db.close(); return; }
        clearTimeout(timer);
        database = db;
        db.onclose = db.onversionchange = () => {
          if (database === db) database = null;
          db.close();
        };
        resolve(db);
      };
    }).finally(() => { opening = null; });
    return opening;
  }

  async function transaction(mode, operation) {
    const db = await open();
    return new Promise((resolve, reject) => {
      let tx, result;
      const fail = () => { clearTimeout(timer); reject(new Error('临时片段操作未完成')); };
      const timer = setTimeout(() => {
        try { tx.abort(); } catch (_) { /* Already closed. */ }
        db.close();
        if (database === db) database = null;
        fail();
      }, 4000);
      try {
        tx = db.transaction(['clips', 'parts'], mode);
        tx.onabort = fail;
        tx.oncomplete = () => {
          clearTimeout(timer);
          try { resolve(result?.()); } catch (_) { fail(); }
        };
        result = operation(tx.objectStore('clips'), tx.objectStore('parts'), tx);
      } catch (_) {
        try { tx?.abort(); } catch (_) { /* Already closed. */ }
        if (!tx && database === db) { database = null; db.close(); }
        fail();
      }
    });
  }

  // Count, total capacity, metadata and the new part share one transaction,
  // even across tabs recording different videos. Never rewrite earlier parts.
  function write(id, timestamp, mimeType, offset, blob) {
    return transaction('readwrite', (clips, parts, tx) => {
      const all = clips.getAll();
      let saved = false;
      all.onsuccess = () => {
        try {
          const previous = all.result.find(row => row.id === id);
          if (previous ? previous.size !== offset : offset !== 0 || all.result.length >= maxClips) return;
          const total = all.result.reduce((bytes, row) => bytes + row.size, 0);
          if (!Number.isSafeInteger(total) || total + blob.size > maxTotal) return;
          const index = previous?.count ?? 0;
          parts.add(blob, [id, index]);
          clips.put({ id, timestamp, mimeType, size: offset + blob.size, count: index + 1 });
          saved = true;
        } catch (_) { tx.abort(); }
      };
      return () => saved;
    });
  }
  const range = id => IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  function erase(id) {
    return transaction('readwrite', (clips, parts) => {
      clips.delete(id);
      parts.delete(range(id));
      return () => true;
    });
  }
  function metadata() {
    return transaction('readonly', clips => {
      const request = clips.getAll();
      return () => request.result;
    });
  }

  async function discard(id) {
    if (!available() || !validId(id)) return false;
    const writer = writers.get(id);
    if (writer) {
      if (!writer.stopping) return false;
      // An original just committed. No late queued tail should recreate this id.
      writer.discarded = true;
      await writer.stopping;
    }
    const release = await acquire(id);
    if (!release) return false;
    try { return await erase(id); }
    catch (_) { return false; }
    finally { release(); }
  }

  const expired = row => Date.now() - row.timestamp >= lifetime;
  async function prune() {
    const old = (await metadata()).filter(row => expired(row) && !writers.has(row.id));
    await Promise.all(old.map(row => discard(row.id)));
  }

  const disabled = Object.freeze({ append: () => false, stop: async () => false });
  function begin(options) {
    const id = options?.id, timestamp = options?.timestamp;
    if (!isSupported() || !validId(id) || !Number.isSafeInteger(timestamp) ||
        timestamp < 0 || timestamp > 8640000000000000 || writers.has(id)) return disabled;
    const state = { stopping: null, discarded: false };
    writers.set(id, state);
    let pending = [], bytes = 0, received = 0, committed = 0;
    let timer, release, mimeType, capped = false, lastFlush = 0;
    const clear = () => { clearTimeout(timer); pending = []; bytes = 0; };
    let writes = (async () => {
      if (!await hasRoom()) return false;
      release = await acquire(id);
      return !!release;
    })();

    function flush() {
      if (!bytes) return;
      lastFlush = performance.now();
      const batch = pending;
      const offset = received - bytes;
      clear();
      writes = writes.then(async ok => {
        if (!ok || state.discarded) return false;
        if (!offset) await prune();
        if (state.discarded) return false;
        const blob = batch.length === 1 ? batch[0] : new Blob(batch, { type: mimeType });
        if (!await write(id, timestamp, mimeType, offset, blob)) return false;
        committed += blob.size;
        return true;
      }).catch(() => false);
      writes.then(ok => { if (!ok) { capped = true; clear(); } });
    }

    function append(blob, recorderType) {
      if (state.stopping || capped || !(blob instanceof Blob) || !blob.size) return false;
      mimeType ||= container(blob.type) || container(recorderType) || container(options.mimeType);
      if (!mimeType || received + blob.size > maxClip) {
        capped = true;
        flush();
        return false;
      }
      const before = received;
      received += blob.size;
      bytes += blob.size;
      pending.push(blob);
      // An MP4 encoder may first send just a tiny initialization header.
      // Checkpoint again when real payload likely arrives. Count from the
      // last write, not the next event: some encoders emit every 4-5 s.
      const afterHeader = mimeType === 'video/mp4' && before < 4096 && received >= 4096;
      const wait = 4000 - Math.max(0, performance.now() - lastFlush);
      if (!before || afterHeader || bytes >= 4 * MiB || wait <= 0) flush();
      else if (pending.length === 1) timer = setTimeout(flush, wait);
      return true;
    }

    function stop() {
      if (state.stopping) return state.stopping;
      flush();
      state.stopping = writes.then(() => committed > 0).finally(() => {
        clear();
        writers.delete(id);
        release?.();
      });
      return state.stopping;
    }
    return Object.freeze({ append, stop });
  }

  async function inspect(id, readParts) {
    if (!available() || !validId(id)) return null;
    const release = await acquire(id);
    if (!release) return null;
    try {
      const row = await transaction('readonly', clips => {
        const request = clips.get(id);
        return () => request.result;
      });
      if (!row) return null;
      // A crash between the original's commit and cleanup can leave both.
      if (expired(row) || await root.MediaStore.has(id)) {
        await erase(id);
        return null;
      }
      const { timestamp, mimeType, size, count } = row;
      if (!container(mimeType) || !Number.isSafeInteger(size) || size < 1 || size > maxClip) return null;
      if (!readParts) return { id, timestamp, mimeType, size };
      const parts = await transaction('readonly', (_, store) => {
        const request = store.getAll(range(id));
        return () => request.result;
      });
      if (parts.length !== count || parts.some(part => !(part instanceof Blob) || !part.size)) return null;
      const blob = new Blob(parts, { type: mimeType });
      return blob.size === size ? blob : null;
    } catch (_) { return null; }
    finally { release(); }
  }

  async function list() {
    if (!available()) return [];
    try {
      const rows = await metadata();
      const clips = await Promise.all(rows.map(row => inspect(row.id, false)));
      return clips.filter(Boolean).sort((a, b) => b.timestamp - a.timestamp);
    } catch (_) { return []; }
  }

  root.RecordingRecovery = Object.freeze({ isSupported, begin, list, read: id => inspect(id, true), discard });
})(window);
