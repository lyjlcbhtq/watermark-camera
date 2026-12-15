(function () {
  'use strict';

  // A Pages project and another app on the same origin must not share an album.
  // ./ and ./index.html (including query strings) resolve to the same directory.
  const scope = new URL('./', location.href).pathname;
  const databaseName = `watermark-camera-media:${scope}`;
  const deadlineMs = 5000;
  let database = null;
  let opening = null;

  function storageError(message, name = 'InvalidStateError') {
    return new DOMException(message, name);
  }

  function validDuration(value) {
    return Number.isFinite(value) && value > 0 && value <= 24 * 60 * 60;
  }

  function validThumbnail(value) {
    return value instanceof Blob && value.size > 0 && value.size <= 128 * 1024 &&
      ['image/jpeg', 'image/png', 'image/webp'].includes(value.type);
  }

  function openDatabase() {
    if (database) return Promise.resolve(database);
    if (opening) return opening;
    const pending = new Promise((resolve, reject) => {
      let request;
      let settled = false;
      const fail = error => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      };
      const timer = setTimeout(() => fail(storageError('打开作品存储超时', 'TimeoutError')), deadlineMs);
      try {
        if (!window.indexedDB) throw storageError('浏览器不支持作品存储', 'NotSupportedError');
        request = indexedDB.open(databaseName, 2);
      } catch (error) {
        fail(error);
        return;
      }
      request.onupgradeneeded = () => {
        if (settled) { request.transaction.abort(); return; }
        const db = request.result;
        if (!db.objectStoreNames.contains('media')) db.createObjectStore('media', { keyPath: 'id' });
        const metadata = db.objectStoreNames.contains('metadata')
          ? request.transaction.objectStore('metadata')
          : db.createObjectStore('metadata', { keyPath: 'id' });
        // Adding an index backfills existing metadata without copying media blobs.
        if (!metadata.indexNames.contains('byTimestampId')) {
          metadata.createIndex('byTimestampId', ['timestamp', 'id']);
        }
      };
      request.onerror = () => fail(request.error || storageError('无法打开作品存储'));
      request.onblocked = () => fail(storageError('作品存储正在被其他窗口使用'));
      request.onsuccess = () => {
        const db = request.result;
        // An open request cannot be cancelled. Close a connection arriving late.
        if (settled) { db.close(); return; }
        settled = true;
        clearTimeout(timer);
        database = db;
        db.onversionchange = () => {
          db.close();
          if (database === db) database = null;
        };
        db.onclose = () => { if (database === db) database = null; };
        resolve(db);
      };
    });
    opening = pending;
    const clearOpening = () => { if (opening === pending) opening = null; };
    pending.then(clearOpening, clearOpening);
    return pending;
  }

  function retire(db) {
    if (database === db) database = null;
    try { db.close(); } catch (_) { /* The browser may have closed it already. */ }
  }

  function begin(db, stores, mode) {
    if (mode === 'readwrite' && stores.includes('media')) {
      // Ask for durable commits for originals. Avoid a forced disk flush for
      // regenerable covers, and keep older WebKit's two-argument API working.
      try { return db.transaction(stores, mode, { durability: 'strict' }); }
      catch (error) {
        if (error.name !== 'TypeError' && error.name !== 'NotSupportedError') throw error;
      }
    }
    return db.transaction(stores, mode);
  }

  async function transact(stores, mode, operation, timeoutMs = deadlineMs) {
    const db = await openDatabase();
    let transaction;
    try { transaction = begin(db, stores, mode); }
    catch (error) {
      // A connection can be invalidated during suspension, before onclose is
      // delivered. Only retry transaction creation, never replay a queued write.
      if (error.name !== 'InvalidStateError') throw error;
      retire(db);
      const reopened = await openDatabase();
      try { transaction = begin(reopened, stores, mode); }
      catch (retryError) { retire(reopened); throw retryError; }
    }
    return new Promise((resolve, reject) => {
      let result;
      let transactionError;
      let settled = false;
      const finish = (error, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(value);
      };
      let timer = setTimeout(() => {
        const error = storageError('作品存储操作超时', 'TimeoutError');
        retire(transaction.db);
        try { transaction.abort(); }
        catch (_) {
          // After resume the deadline can run ahead of an already committed
          // transaction's complete event. Give that event one bounded grace period.
          timer = setTimeout(() => finish(error), 1000);
          return;
        }
        finish(error);
      }, timeoutMs);
      try {
        transaction.onerror = event => { transactionError = event.target.error || transaction.error; };
        transaction.onabort = () => finish(transaction.error || transactionError || storageError('作品存储操作已取消', 'AbortError'));
        // A successful individual request is not proof that the transaction committed.
        transaction.oncomplete = () => {
          if (settled) return;
          try { finish(null, result?.()); }
          catch (error) { finish(error); }
        };
        result = operation(transaction);
      } catch (error) {
        try { transaction?.abort(); } catch (_) { /* Already finished. */ }
        finish(error);
      }
    });
  }

  async function put(record) {
    if (!record || typeof record.id !== 'string' || !record.id ||
        !['photo', 'video'].includes(record.type) || !Number.isFinite(record.timestamp) ||
        !(record.blob instanceof Blob) || !record.blob.size || (record.thumbnail != null && !(record.thumbnail instanceof Blob)) ||
        (record.durationSeconds !== undefined && !validDuration(record.durationSeconds))) {
      throw new TypeError('无效的作品记录');
    }
    const metadata = {
      id: record.id,
      type: record.type,
      timestamp: record.timestamp,
      size: record.blob.size,
    };
    if (record.thumbnail != null) metadata.thumbnail = record.thumbnail;
    if (record.durationSeconds !== undefined) metadata.durationSeconds = record.durationSeconds;
    // Snapshot the same identity/blob for both stores before opening the DB.
    // Capture details stay with the original and off paginated album reads.
    const media = { id: record.id, blob: record.blob };
    if (record.evidence !== undefined) media.evidence = record.evidence;
    // A 64 MiB clip on a busy device gets up to 21 s, small captures still
    // fail fast. A hung write must always return control to the pending album.
    const writeMs = Math.min(30000, deadlineMs + Math.floor(record.blob.size / (4 * 1024 * 1024)) * 1000);
    return transact(['media', 'metadata'], 'readwrite', transaction => {
      transaction.objectStore('media').put(media);
      transaction.objectStore('metadata').put(metadata);
      return () => metadata;
    }, writeMs);
  }

  async function updatePresentation(id, presentation) {
    if (typeof id !== 'string' || !id || !presentation || typeof presentation !== 'object' ||
        Array.isArray(presentation)) throw new TypeError('无效的作品封面信息');
    // Snapshot the permitted fields before opening the database. This operation
    // must never replace an original, its capture evidence, or its identity.
    const { thumbnail, durationSeconds } = presentation;
    if ((thumbnail === undefined && durationSeconds === undefined) ||
        (thumbnail !== undefined && !validThumbnail(thumbnail)) ||
        (durationSeconds !== undefined && !validDuration(durationSeconds))) {
      throw new TypeError('无效的作品封面信息');
    }
    return transact(['metadata'], 'readwrite', transaction => {
      const metadata = transaction.objectStore('metadata');
      const request = metadata.get(id);
      let updated = false;
      request.onsuccess = () => {
        // A delayed thumbnail must not recreate a work deleted in the meantime.
        if (!request.result) return;
        const next = { ...request.result };
        if (thumbnail !== undefined) next.thumbnail = thumbnail;
        if (durationSeconds !== undefined) next.durationSeconds = durationSeconds;
        try {
          metadata.put(next);
          updated = true;
        } catch (_) {
          // A synchronous storage failure must reject the transaction without an
          // uncaught event-handler error or changing the existing metadata.
          try { transaction.abort(); } catch (_) { /* Already inactive. */ }
        }
      };
      return () => updated;
    });
  }

  async function list() {
    return transact(['metadata'], 'readonly', transaction => {
      const request = transaction.objectStore('metadata').getAll();
      return () => request.result.sort((a, b) => b.timestamp - a.timestamp || a.id.localeCompare(b.id));
    });
  }

  async function listPage({ before = null, limit = 30 } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new RangeError('每页作品数量必须在 1 到 100 之间');
    }
    if (before !== null && (typeof before !== 'object' ||
        !Number.isFinite(before.timestamp) || typeof before.id !== 'string' || !before.id)) {
      throw new TypeError('无效的相册分页位置');
    }
    return transact(['metadata'], 'readonly', transaction => {
      const metadata = transaction.objectStore('metadata');
      const range = before ? IDBKeyRange.upperBound([before.timestamp, before.id], true) : null;
      const request = metadata.index('byTimestampId').openKeyCursor(range, 'prev');
      const items = [];
      let count = 0;
      let lastKey = null;
      let hasMore = false;
      request.onsuccess = () => {
        const cursor = request.result;
        if (!cursor) return;
        // Inspect one extra key without loading its thumbnail to detect the last page.
        if (count === limit) { hasMore = true; return; }
        const position = count++;
        lastKey = { timestamp: cursor.key[0], id: cursor.key[1] };
        const record = metadata.get(cursor.primaryKey);
        record.onsuccess = () => { items[position] = record.result; };
        cursor.continue();
      };
      return () => ({ items, nextCursor: hasMore ? lastKey : null });
    });
  }

  // Checking for a completed original must not load a full video into memory.
  async function has(id) {
    if (typeof id !== 'string' || !id) throw new TypeError('缺少作品编号');
    return transact(['media'], 'readonly', transaction => {
      const count = transaction.objectStore('media').count(id);
      return () => count.result > 0;
    });
  }

  async function get(id) {
    return transact(['media', 'metadata'], 'readonly', transaction => {
      const metadata = transaction.objectStore('metadata').get(id);
      const media = transaction.objectStore('media').get(id);
      return () => metadata.result && media.result
        ? { ...metadata.result, blob: media.result.blob,
          ...(media.result.evidence === undefined ? {} : { evidence: media.result.evidence }) }
        : undefined;
    });
  }

  async function remove(id) {
    return transact(['media', 'metadata'], 'readwrite', transaction => {
      transaction.objectStore('media').delete(id);
      transaction.objectStore('metadata').delete(id);
    });
  }

  window.MediaStore = Object.freeze({ put, updatePresentation, list, listPage, has, get, remove });
})();
