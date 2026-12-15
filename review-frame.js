(function () {
  'use strict';

  // One frozen, full-size canvas. Only the displayed size and offset change
  // when inspecting a detail. Export never reads from a scaled or cropped copy.
  let active = null;
  const levels = [1, 2, 4];

  function close() {
    const session = active;
    if (!session) return;
    active = null;
    session.release();
  }

  function element(parent, tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (tag === 'button') node.type = 'button';
    if (text) node.textContent = text;
    parent.appendChild(node);
    return node;
  }

  function timeLabel(seconds) {
    const tenths = Math.floor(seconds * 10);
    const pad = n => String(n).padStart(2, '0');
    return `${pad(Math.floor(tenths / 600))}:${pad(Math.floor(tenths / 10) % 60)}.${tenths % 10}`;
  }

  function open({ media, filename, download, notice } = {}) {
    if (active) return false;
    const video = media instanceof HTMLVideoElement;
    const fail = message => { notice?.(message); return false; };
    if (video ? media.readyState < 2 || media.seeking || media.error || !Number.isFinite(media.currentTime)
      : !(media instanceof HTMLImageElement) || !media.complete || !media.naturalWidth) {
      return fail(video ? '请先播放视频，等画面清晰后再查看' : '照片暂时无法放大，请稍后重试');
    }
    const width = video ? media.videoWidth : media.naturalWidth;
    const height = video ? media.videoHeight : media.naturalHeight;
    // Normal captures are at most 1920 px. Bound memory for legacy imports.
    if (!width || !height || Math.max(width, height) > 4096 || width * height > 4096 * 2160) {
      return fail('暂时无法放大这份作品，请下载原文件查看');
    }
    const canvas = document.createElement('canvas');
    try {
      if (video) media.pause();
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d', { alpha: false });
      if (!context || context.isContextLost?.()) throw new Error('No canvas');
      context.drawImage(media, 0, 0, width, height);
      if (context.isContextLost?.()) throw new Error('Canvas lost');
    } catch (_) {
      canvas.width = canvas.height = 0;
      return fail('画面暂时无法读取，请重试或下载原文件');
    }

    const time = video ? timeLabel(media.currentTime) : '';
    const label = video ? `视频定格 · ${time}` : '照片细节';
    const previous = document.activeElement;
    const app = document.getElementById('app');
    const dialog = element(document.body, 'div', 'frame-review');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('aria-modal', 'true');
    dialog.setAttribute('aria-label', label);
    const header = element(dialog, 'div', 'frame-header');
    const back = element(header, 'button', 'frame-close', '返回');
    back.setAttribute('aria-label', '返回作品预览');
    element(header, 'div', 'frame-title', label);
    const stage = element(dialog, 'div', 'frame-stage');
    stage.tabIndex = 0;
    stage.setAttribute('role', 'group');
    stage.setAttribute('aria-label', '放大后可拖动或使用方向键查看细节');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', label);
    canvas.style.cssText = 'position:absolute;left:0;top:0;pointer-events:none';
    stage.appendChild(canvas);
    const footer = element(dialog, 'div', 'frame-footer');
    const zoom = element(footer, 'div', 'frame-zoom');
    zoom.setAttribute('role', 'group');
    zoom.setAttribute('aria-label', '放大倍数');
    const buttons = levels.map(level => {
      const button = element(zoom, 'button', '', level + '×');
      button.dataset.zoom = level;
      button.setAttribute('aria-label', level + ' 倍');
      button.onclick = () => changeZoom(level);
      return button;
    });
    const save = video ? element(footer, 'button', 'frame-export', '准备截图…') : null;
    const hint = element(footer, 'p', 'frame-hint',
      video ? '放大可拖动，截图保留完整画面。' : '放大后拖动查看，原照片不变。');
    hint.setAttribute('role', 'status');

    let scale = 1, x = 0, y = 0, limitX = 0, limitY = 0;
    let frameWidth = 0, frameHeight = 0, drag = null;
    function pan(dx, dy) {
      x = Math.min(limitX, Math.max(-limitX, x + dx));
      y = Math.min(limitY, Math.max(-limitY, y + dy));
      canvas.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
    }
    function fit() {
      const w = stage.clientWidth, h = stage.clientHeight;
      if (!w || !h) return;
      // Keep the user's chosen detail centered across zoom and rotation.
      const ratio = Math.min(w / width, h / height);
      const fitWidth = width * ratio, fitHeight = height * ratio;
      const nextWidth = fitWidth * scale, nextHeight = fitHeight * scale;
      if (frameWidth) x *= nextWidth / frameWidth;
      if (frameHeight) y *= nextHeight / frameHeight;
      frameWidth = nextWidth;
      frameHeight = nextHeight;
      limitX = Math.max(0, (frameWidth - w) / 2);
      limitY = Math.max(0, (frameHeight - h) / 2);
      // Keep the layout box inside the stage even at 4×. Dragging updates only
      // the compositor transform and never resizes the pixel buffer.
      canvas.style.width = fitWidth + 'px';
      canvas.style.height = fitHeight + 'px';
      canvas.style.left = (w - fitWidth) / 2 + 'px';
      canvas.style.top = (h - fitHeight) / 2 + 'px';
      pan(0, 0);
    }
    function changeZoom(level) {
      scale = level;
      drag = null;
      buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(levels[i] === level)));
      stage.style.cursor = level > 1 ? 'grab' : 'default';
      fit();
    }
    stage.onpointerdown = event => {
      if (scale === 1 || drag || event.button !== 0) return;
      drag = { id: event.pointerId, x: event.clientX, y: event.clientY };
      try { stage.setPointerCapture(event.pointerId); } catch (_) { /* Implicit touch capture. */ }
    };
    stage.onpointermove = event => {
      if (!drag || drag.id !== event.pointerId) return;
      pan(event.clientX - drag.x, event.clientY - drag.y);
      drag.x = event.clientX;
      drag.y = event.clientY;
    };
    stage.onpointerup = stage.onpointercancel = stage.onlostpointercapture = event => {
      if (drag?.id === event.pointerId) drag = null;
    };
    function keydown(event) {
      // Keep the underlying camera's shortcuts and preview dialog inactive.
      event.stopPropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
      } else if (event.key === 'Tab') {
        const last = save && !save.disabled ? save : buttons[buttons.length - 1];
        if (!dialog.contains(document.activeElement) || document.activeElement === (event.shiftKey ? back : last)) {
          event.preventDefault();
          (event.shiftKey ? last : back).focus();
        }
      } else if (event.target === stage && scale > 1) {
        const delta = { ArrowLeft: [60, 0], ArrowRight: [-60, 0], ArrowUp: [0, 60], ArrowDown: [0, -60] }[event.key];
        if (Array.isArray(delta)) { event.preventDefault(); pan(...delta); }
      }
    }

    const observer = window.ResizeObserver ? new ResizeObserver(fit) : null;
    const isolate = app && !app.inert;
    let jpeg = null, timeout = null;
    const session = active = {
      release() {
        clearTimeout(timeout);
        document.removeEventListener('keydown', keydown, true);
        window.removeEventListener('resize', fit);
        window.removeEventListener('pagehide', close);
        observer?.disconnect();
        jpeg = null;
        canvas.width = canvas.height = 0;
        dialog.remove();
        if (isolate) app.inert = false;
        if (previous?.isConnected) previous.focus({ preventScroll: true });
      },
    };
    canvas.addEventListener('contextlost', () => {
      if (active !== session) return;
      close();
      notice?.('画面已失效，请重新查看');
    });
    back.onclick = close;
    document.addEventListener('keydown', keydown, true);
    window.addEventListener('resize', fit);
    window.addEventListener('pagehide', close);
    observer?.observe(stage);
    if (isolate) app.inert = true;
    back.focus({ preventScroll: true });
    changeZoom(1);
    if (save) {
      // Prepare while the driver inspects the frame. The actual download must
      // run synchronously in the next user gesture on iPhone.
      save.disabled = true;
      const name = String(filename || '视频').replace(/\.[^.]*$/, '').replace(/[\\/:*?"<>|]/g, '_');
      const finish = blob => {
        if (active !== session || timeout === null) return;
        clearTimeout(timeout);
        timeout = null;
        if (blob?.size && blob.type === 'image/jpeg' && typeof download === 'function') {
          jpeg = blob;
          save.textContent = '下载完整截图';
          save.disabled = false;
        } else {
          save.textContent = '截图不可用';
          hint.textContent = '截图生成失败，请返回重试。仍可放大查看。';
        }
      };
      timeout = setTimeout(() => finish(null), 10000);
      try { canvas.toBlob(finish, 'image/jpeg', 0.96); }
      catch (_) { finish(null); }
      save.onclick = () => {
        if (active !== session || !jpeg) return;
        let sent = false;
        try { sent = download(jpeg, `${name}_截图_${time.replace(':', '-')}.jpg`); }
        catch (_) { /* The original is still available from the preview. */ }
        hint.textContent = sent ? '已发起截图下载，请到“文件”中确认。' : '截图下载失败，请重试或另存原视频。';
      };
    }
    return true;
  }

  window.ReviewFrame = Object.freeze({ open, close, isOpen: () => !!active });
})();
