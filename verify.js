(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  let controller = null;
  let generation = 0;

  function setStatus(message, state = '') {
    $('status').textContent = message;
    $('status').dataset.state = state;
  }

  // A provider such as iCloud may still be fetching the JSON file. Unlike
  // Blob.text(), FileReader can stop the read when the driver cancels it.
  async function readRecord(file, signal) {
    const reader = new FileReader();
    const abort = () => reader.abort();
    signal.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, 30000);
    try {
      const text = await new Promise((resolve, reject) => {
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(new Error('无法读取校验记录，请先下载到本机再选择。'));
        reader.onabort = () => reject(signal.aborted ? new DOMException('校验已取消', 'AbortError') :
          new Error('读取校验记录超时，请先下载到本机再重试。'));
        reader.readAsText(file);
      });
      try { return JSON.parse(text); }
      catch (_) { throw new Error('文件不是有效的 JSON 校验记录。'); }
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener('abort', abort);
    }
  }

  function clearDetails() {
    $('details').hidden = true;
    $('details').open = false;
    $('metadata').textContent = '';
  }

  function resetSelection() {
    // A result belongs to the exact pair selected when verification started.
    // Invalidate it immediately, including any asynchronous work arriving late.
    generation++;
    const pending = controller;
    controller = null;
    pending?.abort();
    $('file-fields').disabled = false;
    $('verify-button').disabled = false;
    $('cancel-button').hidden = true;
    $('verify-progress').hidden = true;
    $('verify-progress').value = 0;
    clearDetails();
    setStatus($('media-file').files[0] && $('record-file').files[0]
      ? '文件选择已改变，请重新核对。'
      : '请选择媒体文件和对应的 JSON 校验记录。');
  }

  for (const id of ['media-file', 'record-file']) $(id).addEventListener('change', resetSelection);

  function clearFiles() {
    $('verify-form').reset();
    resetSelection();
  }

  $('clear-button').addEventListener('click', clearFiles);
  $('cancel-button').addEventListener('click', () => {
    resetSelection();
    setStatus('已取消核对。');
    $('verify-button').focus();
  });
  $('verify-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (controller) return;
    const media = $('media-file').files[0];
    const recordFile = $('record-file').files[0];
    if (!media || !recordFile) { setStatus('请选择媒体文件和对应的 JSON 校验记录。', 'error'); return; }
    if (!window.Evidence) { setStatus('校验组件加载失败，请联网重新打开。', 'error'); return; }
    if (recordFile.size > Evidence.maxManifestBytes) { setStatus('校验记录超过 256 KiB，无法读取。', 'error'); return; }
    const token = ++generation;
    const current = new AbortController();
    controller = current;
    $('file-fields').disabled = true;
    $('verify-button').disabled = true;
    $('cancel-button').hidden = false;
    $('verify-progress').hidden = false;
    $('verify-progress').value = 0;
    clearDetails();
    setStatus('正在读取校验记录…');
    try {
      const data = await readRecord(recordFile, current.signal);
      if (token !== generation) return;
      const manifest = Evidence.validateManifest(data);
      setStatus('正在分块计算文件校验值…');
      const result = await Evidence.verifyFile(media, manifest, {
        signal: current.signal,
        onProgress: ({ progress }) => {
          if (token !== generation) return;
          $('verify-progress').value = progress;
          setStatus(`正在核对文件… ${Math.floor(progress * 100)}%`);
        },
      });
      if (token !== generation) return;
      $('metadata').textContent = JSON.stringify({ file: manifest.file, media: manifest.media ?? null,
        captureMetadata: manifest.captureMetadata ?? null, providedAttestation: manifest.attestation ?? null }, null, 2);
      $('details').hidden = false;
      if (result.matches) setStatus('文件与所选记录一致。时间、地点及来源仍未经认证。', 'match');
      else setStatus(result.reason === 'size'
        ? '文件大小不一致。请从“文件”中选择下载的原文件，转发或从相册导出可能改变文件。'
        : '文件校验值不一致。请确认选择了同一次拍摄的原文件和校验记录。', 'mismatch');
    } catch (error) {
      if (token === generation) setStatus(error.name === 'AbortError' ? '已取消核对。' : (error.message || '无法核对，请重试。'), error.name === 'AbortError' ? '' : 'error');
    } finally {
      if (token === generation) {
        controller = null;
        $('file-fields').disabled = false;
        $('verify-button').disabled = false;
        $('cancel-button').hidden = true;
        $('verify-progress').hidden = true;
      }
    }
  });
  window.addEventListener('pagehide', clearFiles);
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
})();
