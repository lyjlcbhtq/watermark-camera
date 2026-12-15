const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
let server, browser, origin;
before(async () => {
  server = http.createServer(async (req, res) => {
    try {
      const name = new URL(req.url, 'http://localhost').pathname;
      const file = path.resolve(root, '.' + (name === '/' ? '/index.html' : name));
      if (!file.startsWith(root + path.sep)) throw new Error('outside root');
      const body = await fs.readFile(file);
      const type = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }[path.extname(file)];
      res.writeHead(200, { 'Content-Type': type || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}/`;
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
});
after(async () => { await browser?.close(); await new Promise(resolve => server?.close(resolve)); });

async function setup(t) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  await context.addInitScript(() => {
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    navigator.geolocation.getCurrentPosition = (_, error) => error({ code: 1 });
    navigator.mediaDevices.getUserMedia = async options => {
      if (options.audio) throw new DOMException('No audio', 'NotAllowedError');
      const source = document.createElement('canvas');
      source.width = 720; source.height = 1280;
      const ctx = source.getContext('2d');
      ctx.fillStyle = '#80958b'; ctx.fillRect(0, 0, 720, 1280);
      ctx.fillStyle = '#f00000'; ctx.fillRect(0, 0, 720, 30);
      ctx.fillStyle = '#0000f0'; ctx.fillRect(0, 1250, 720, 30);
      ctx.fillStyle = '#00d000'; ctx.fillRect(0, 0, 30, 1280);
      ctx.fillStyle = '#e0e000'; ctx.fillRect(690, 0, 30, 1280);
      return source.captureStream(24);
    };
    const fillText = CanvasRenderingContext2D.prototype.fillText;
    const clearRect = CanvasRenderingContext2D.prototype.clearRect;
    const captureStream = HTMLCanvasElement.prototype.captureStream;
    window.visibleWatermarkLines = [];
    window.captureWatermarkLines = new Map();
    window.streamingCanvases = [];
    HTMLCanvasElement.prototype.captureStream = function(...args) {
      window.streamingCanvases.push(this);
      return captureStream.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.clearRect = function(...args) {
      if (this.canvas.id === 'watermark-preview') window.visibleWatermarkLines = [];
      return clearRect.apply(this, args);
    };
    CanvasRenderingContext2D.prototype.fillText = function(text, x, y, ...args) {
      const line = {
        text, x, y, width: this.measureText(text).width,
        fontSize: Number(this.font.match(/[\d.]+(?=px)/)[0]), align: this.textAlign,
      };
      if (this.canvas.id === 'watermark-preview') {
        // Text coordinates are relative to the full frame. Account for the
        // translation into the compact, absolutely positioned preview layer.
        window.inkTransform = this.getTransform();
        window.visibleWatermarkLines.push(line);
      }
      else {
        if (!window.captureWatermarkLines.has(this.canvas)) window.captureWatermarkLines.set(this.canvas, []);
        window.captureWatermarkLines.get(this.canvas).push(line);
      }
      return fillText.call(this, text, x, y, ...args);
    };
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.goto(origin);
  await page.waitForFunction(() => document.querySelector('#camera-preview').readyState >= 2 && document.querySelector('#loading-overlay').classList.contains('hidden'));
  return page;
}

async function changePreviewFraming(page) {
  await page.click('#btn-settings');
  await page.click('#btn-camera-fit');
  await page.click('[data-close-panel="watermark-panel"]');
}

async function watermarkLayout(page) {
  return page.evaluate(() => {
    const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
    const layer = document.querySelector('#watermark-preview');
    const tile = layer.getBoundingClientRect();
    const scale = tile.width / layer.width;
    const box = { left: tile.left + window.inkTransform.e * scale, top: tile.top + window.inkTransform.f * scale };
    return { video: rect('#camera-preview'), settings: rect('#btn-settings'),
      obstacles: ['#btn-settings', '#quick-quality', '#quick-mic', '#mode-bar', '#bottom-bar', '#recording-timer.show', '#lens-dock']
        .filter(selector => document.querySelector(selector)?.getClientRects().length)
        .map(selector => ({ selector, ...rect(selector) })),
      lines: window.visibleWatermarkLines.map(line => ({
        text: line.text, left: box.left + (line.x - (line.align === 'right' ? line.width : 0)) * scale,
        right: box.left + (line.x + (line.align === 'right' ? 0 : line.width)) * scale,
        top: box.top + line.y * scale, bottom: box.top + (line.y + line.fontSize) * scale,
      })) };
  });
}

function assertNoControlOverlap(layout) {
  for (const line of layout.lines) {
    for (const control of layout.obstacles) {
      assert.ok(line.right <= control.left + 0.5 || line.left >= control.right - 0.5 ||
        line.bottom <= control.top + 0.5 || line.top >= control.bottom - 0.5,
      `watermark line overlaps ${control.selector}: ${JSON.stringify(line)}`);
    }
  }
}

async function applySafeViewport(page, viewport, insets) {
  await page.evaluate(values => {
    for (const side of ['top', 'left', 'right']) document.documentElement.style.setProperty(`--camera-safe-${side}`, `${values[side] || 0}px`);
  }, insets);
  // Simulate an orientation/viewport change so cached canvas layout is recomputed.
  await page.setViewportSize({ width: viewport.width + 1, height: viewport.height });
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await page.setViewportSize(viewport);
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

test('short landscape toolbars stay inside safe areas and save notices stay clear of the actions', async t => {
  const page = await setup(t);
  const viewports = [
    { width: 568, height: 229, edge: 0, bottom: 0 },
    { width: 874, height: 291, edge: 62, bottom: 21 },
  ];
  for (const { width, height, edge, bottom } of viewports) {
    await page.evaluate(px => document.documentElement.style.setProperty('--home', px + 'px'), bottom);
    await applySafeViewport(page, { width, height }, { left: edge, right: edge });
    for (const button of await page.locator('#bottom-bar button').all()) {
      const box = await button.boundingBox();
      assert.ok(box.width >= 44 && box.height >= 44);
      assert.ok(box.y >= 0 && box.y + box.height <= height - bottom + 0.5);
      assert.ok(box.x >= edge && box.x + box.width <= width - edge + 0.5);
      await button.click({ trial: true });
    }
  }
  await page.evaluate(() => {
    navigator.canShare = () => true;
    navigator.share = async () => {};
  });
  await page.click('[data-mode="photo"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  for (const { width, height, edge, bottom } of viewports) {
    await page.evaluate(px => document.documentElement.style.setProperty('--home', px + 'px'), bottom);
    await applySafeViewport(page, { width, height }, { left: edge, right: edge });
    await page.locator('#preview-actions .primary').click();
    await page.waitForSelector('#toast.show');
    const notice = await page.locator('#toast').boundingBox();
    const actions = await page.locator('#preview-actions').boundingBox();
    assert.ok(notice.x >= edge && notice.x + notice.width <= actions.x);
    assert.ok(notice.y >= 0 && notice.y + notice.height <= height - bottom);
  }
});

test('home keeps common capture controls and settings retain framing, quality and location', async t => {
  const page = await setup(t);
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    assert.equal(await page.locator('#top-bar #btn-settings:visible').count(), 1);
    assert.equal(await page.locator('#top-bar #quick-quality:visible').count(), 1);
    assert.equal(await page.locator('#bottom-bar button:visible').count(), 3);
    assert.equal(await page.locator('#bottom-bar #btn-switch-camera').isVisible(), true);
    assert.equal(await page.locator('#btn-camera-fit').isVisible(), false);
    assert.equal(await page.locator('#location-summary').isVisible(), false);
    await page.click('#btn-settings');
    for (const selector of ['#btn-camera-fit', '#camera-quality', '#location-summary', '#quality-options', '#toggle-location']) {
      assert.equal(await page.locator(selector).isVisible(), true, `${selector} remains available in settings`);
    }
    await page.click('[data-close-panel="watermark-panel"]');
    assert.equal(await page.locator('#btn-settings').evaluate(button => document.activeElement === button), true);
    const controls = await page.locator('#top-bar button, #bottom-bar button, #mode-bar button').evaluateAll(elements => elements.map(element => {
      const b = element.getBoundingClientRect(); return { x: b.x, y: b.y, right: b.right, bottom: b.bottom };
    }));
    assert.ok(controls.every(b => b.x >= 0 && b.y >= 0 && b.right <= viewport.width && b.bottom <= viewport.height));
  }
  const oldStream = await page.locator('#camera-preview').evaluate(video => {
    window.previousViewTrack = video.srcObject.getVideoTracks()[0]; return video.srcObject.id;
  });
  await page.click('#btn-switch-camera');
  await page.waitForFunction(previous => document.querySelector('#camera-preview').srcObject?.id !== previous &&
    document.querySelector('#camera-preview').readyState >= 2, oldStream);
  assert.equal(await page.evaluate(() => window.previousViewTrack.readyState), 'ended');
});

test('camera uses the whole viewport; crop preview keeps watermark visible and preserves every captured edge', async t => {
  const page = await setup(t);
  for (const viewport of [{ width: 320, height: 568 }, { width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await page.waitForFunction(() => {
      const box = document.querySelector('#camera-preview').getBoundingClientRect();
      return Math.abs(box.height - innerHeight) < 1 || Math.abs(box.width - innerWidth) < 1;
    });
    const frame = await page.locator('#camera-preview').boundingBox();
    assert.ok(frame.x >= -1 && frame.y >= -1);
    assert.ok(Math.abs(frame.width - viewport.width) < 1 || Math.abs(frame.height - viewport.height) < 1);
    await changePreviewFraming(page);
    assert.equal(await page.locator('#btn-camera-fit').getAttribute('aria-pressed'), 'true');
    assert.match(await page.locator('#camera-view-hint').textContent(), /铺满预览.*裁.*原文件.*完整画面/);
    const layout = await page.evaluate(() => {
      const rect = selector => document.querySelector(selector).getBoundingClientRect().toJSON();
      const layer = document.querySelector('#watermark-preview');
      const tile = layer.getBoundingClientRect();
      const scale = tile.width / layer.width;
      const box = { left: tile.left + window.inkTransform.e * scale, top: tile.top + window.inkTransform.f * scale };
      return { video: rect('#camera-preview'), settings: rect('#btn-settings'), mode: rect('#mode-bar'), bottom: rect('#bottom-bar'),
        lines: window.visibleWatermarkLines.map(line => ({
          text: line.text, left: box.left + (line.x - (line.align === 'right' ? line.width : 0)) * scale,
          right: box.left + (line.x + (line.align === 'right' ? 0 : line.width)) * scale,
          top: box.top + line.y * scale, bottom: box.top + (line.y + line.fontSize) * scale,
        })) };
    });
    assert.ok(layout.video.left <= 1 && layout.video.top <= 1 && layout.video.right >= viewport.width - 1 && layout.video.bottom >= viewport.height - 1);
    assert.ok(layout.lines.length > 0);
    for (const line of layout.lines) {
      assert.ok(line.left >= 0 && line.right <= viewport.width + 1 && line.top >= 0 && line.bottom <= viewport.height, JSON.stringify(line));
      assert.ok(line.right <= layout.settings.left || line.left >= layout.settings.right ||
        line.bottom <= layout.settings.top || line.top >= layout.settings.bottom, 'watermark avoids settings');
      if (viewport.width > viewport.height) assert.ok(line.right < layout.bottom.left);
      else assert.ok(line.bottom < layout.mode.top);
    }
    const buttons = await page.locator('#top-bar button, #bottom-bar button').evaluateAll(elements => elements.map(element => {
      const box = element.getBoundingClientRect();
      return { left: box.left, top: box.top, right: box.right, bottom: box.bottom };
    }));
    assert.ok(buttons.every(box => box.left >= 0 && box.top >= 0 && box.right <= viewport.width && box.bottom <= viewport.height));
    if (process.env.FULLSCREEN_SCREENSHOTS) await page.screenshot({ path: `${process.env.FULLSCREEN_SCREENSHOTS}/fill-${viewport.width}x${viewport.height}.png` });
    await changePreviewFraming(page);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await changePreviewFraming(page);
  await page.click('[data-mode="photo"]');
  await page.click('#shutter-btn');
  await page.waitForFunction(() => document.querySelector('#preview-modal img')?.naturalWidth > 0);
  const exported = await page.locator('#preview-modal img').evaluate(img => {
    const canvas = document.createElement('canvas'); canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext('2d'); ctx.drawImage(img, 0, 0);
    const sample = (x, y) => [...ctx.getImageData(x, y, 1, 1).data].slice(0, 3);
    return { width: canvas.width, height: canvas.height, top: sample(360, 10), bottom: sample(360, 1270), left: sample(10, 640), right: sample(710, 640) };
  });
  assert.deepEqual([exported.width, exported.height], [720, 1280]);
  for (const [edge, expected] of Object.entries({ top: [240, 0, 0], bottom: [0, 0, 240], left: [0, 208, 0], right: [224, 224, 0] })) {
    assert.ok(exported[edge].every((value, index) => Math.abs(value - expected[index]) < 12), `${edge} preserved`);
  }
  assert.equal(await page.locator('#preview-fullscreen').isVisible(), false, 'video fullscreen is hidden for photos');
});

test('upper watermark and settings use the safe top edge in browser and notched layouts without control overlap', async t => {
  const page = await setup(t);
  await page.click('#btn-settings');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', '浙江省杭州市西湖区文三路九号停车场入口，请现场核对');
  await page.click('[data-close-panel="watermark-panel"]');
  const cases = [
    { width: 320, height: 568, top: 0, left: 0, right: 0 },
    { width: 390, height: 844, top: 0, left: 0, right: 0 },
    { width: 390, height: 844, top: 47, left: 0, right: 0 },
    { width: 390, height: 844, top: 59, left: 0, right: 0 },
    { width: 844, height: 390, top: 0, left: 44, right: 0 },
    { width: 844, height: 390, top: 0, left: 0, right: 44 },
  ];
  for (const scenario of cases) {
    const viewport = { width: scenario.width, height: scenario.height };
    await applySafeViewport(page, viewport, scenario);
    for (const fill of [false, true]) {
      if (fill) await changePreviewFraming(page);
      const layout = await watermarkLayout(page);
      assert.ok(Math.abs(layout.settings.top - Math.max(6, scenario.top)) < 1, 'settings hugs the safe top edge');
      assert.ok(layout.settings.left >= scenario.left && layout.settings.right <= scenario.width - scenario.right);
      assert.equal(layout.settings.width, 44, 'retain a usable touch target');
      assertNoControlOverlap(layout);
      for (const line of layout.lines) {
        assert.ok(line.top >= scenario.top - 1 && line.bottom <= scenario.height + 1, JSON.stringify(line));
        assert.ok(line.left >= scenario.left - 1 && line.right <= scenario.width - scenario.right + 1, JSON.stringify(line));
      }
      if (scenario.width < scenario.height) {
        const first = layout.lines[0];
        const imageTop = Math.max(0, layout.video.top);
        assert.ok(first.top >= layout.settings.bottom, 'the full row of controls stays clear of the watermark');
        assert.ok(first.top <= Math.max(layout.settings.bottom, imageTop) + 25, 'no unnecessary space below the controls');
      }
      if (process.env.TOP_SPACING_SCREENSHOTS) {
        await page.screenshot({ animations: 'disabled', path: `${process.env.TOP_SPACING_SCREENSHOTS}/${fill ? 'fill' : 'fit'}-${scenario.width}x${scenario.height}-safe${scenario.top}-${scenario.left}-${scenario.right}.png` });
      }
      if (fill) await changePreviewFraming(page);
    }
  }
});

test('the first recorded watermark matches the active preview with a notched top inset', async t => {
  const page = await setup(t);
  await applySafeViewport(page, { width: 390, height: 844 }, { top: 47, left: 0, right: 0 });
  await page.click('#btn-settings');
  await page.click('#toggle-time');
  await page.click('#toggle-date');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', '首帧位置一致的中文地址');
  await page.click('#btn-camera-fit');
  await page.click('[data-close-panel="watermark-panel"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#shutter-btn.recording');
  const frames = await page.evaluate(() => ({
    first: window.captureWatermarkLines.get(window.streamingCanvases.at(-1)),
    preview: window.visibleWatermarkLines,
  }));
  assert.ok(frames.first?.length > 0, 'actual output canvas received its initial watermark');
  assert.deepEqual(frames.first, frames.preview, 'recording startup reserves the same status area as active preview');
  const layout = await watermarkLayout(page);
  assertNoControlOverlap(layout);
  assert.ok(layout.lines.every(line => line.top >= 47));
});

async function openStoredVideo(page) {
  await page.evaluate(() => MediaStore.put({ id: 'fullscreen-fixture', type: 'video', timestamp: Date.now(), blob: new Blob(['video fixture'], { type: 'video/mp4' }) }));
  await page.reload();
  await page.click('#btn-gallery');
  await page.click('.gallery-item');
  await page.waitForSelector('#preview-modal.show video');
}

test('preview controls remain within the safe area on notched portrait and landscape screens', async t => {
  const page = await setup(t);
  await openStoredVideo(page);
  const cdp = await page.context().newCDPSession(page);
  const scenarios = [
    { width: 320, height: 568, top: 0, left: 0, right: 0, bottom: 0 },
    { width: 390, height: 844, top: 59, left: 0, right: 0, bottom: 34 },
    { width: 568, height: 320, top: 0, left: 44, right: 0, bottom: 21 },
    { width: 568, height: 320, top: 0, left: 0, right: 44, bottom: 21 },
    { width: 844, height: 390, top: 0, left: 44, right: 44, bottom: 21 },
  ];
  for (const scenario of scenarios) {
    const { width, height, ...insets } = scenario;
    await page.setViewportSize({ width, height });
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets });
    await page.evaluate(() => new Promise(requestAnimationFrame));
    const controls = page.locator('.preview-header button, #preview-actions button');
    for (let i = 0; i < await controls.count(); i++) {
      const result = await controls.nth(i).evaluate(element => {
        element.scrollIntoView({ block: 'center', inline: 'nearest' });
        return { label: element.getAttribute('aria-label') || element.textContent.trim(),
          ...element.getBoundingClientRect().toJSON() };
      });
      assert.ok(result.left >= insets.left - 1 && result.right <= width - insets.right + 1 &&
        result.top >= insets.top - 1 && result.bottom <= height - insets.bottom + 1,
      `${width}x${height}: ${result.label} is within the usable safe area: ${JSON.stringify(result)}`);
    }
    await page.evaluate(() => {
      document.querySelector('#preview-modal').requestFullscreen = async () => { throw new Error('Use in-page fullscreen'); };
      document.querySelector('#preview-modal video').webkitEnterFullscreen = undefined;
    });
    await page.click('#preview-fullscreen');
    const exit = await page.locator('#preview-fullscreen-exit').boundingBox();
    assert.ok(exit.x >= insets.left && exit.x + exit.width <= width - insets.right + 1 && exit.y >= insets.top);
    await page.click('#preview-fullscreen-exit');
  }
});

test('video fullscreen fills portrait and landscape when native APIs are unavailable, and Escape returns to actions', async t => {
  const page = await setup(t);
  await openStoredVideo(page);
  await page.evaluate(() => {
    document.querySelector('#preview-modal').requestFullscreen = async () => { throw new Error('Not supported in standalone mode'); };
    document.querySelector('#preview-modal video').webkitEnterFullscreen = undefined;
  });
  for (const viewport of [{ width: 320, height: 568 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await page.getByRole('button', { name: '全屏观看', exact: true }).click();
    const box = await page.locator('#preview-media-container').boundingBox();
    assert.deepEqual(box, { x: 0, y: 0, ...viewport });
    assert.equal(await page.locator('#preview-actions').isVisible(), false);
    assert.equal(await page.getByRole('button', { name: '退出全屏' }).isVisible(), true);
    assert.equal(await page.locator('#preview-modal video').evaluate(video => getComputedStyle(video).objectFit), 'contain');
    if (process.env.FULLSCREEN_SCREENSHOTS) await page.screenshot({ path: `${process.env.FULLSCREEN_SCREENSHOTS}/playback-${viewport.width}x${viewport.height}.png` });
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('#preview-modal').isVisible(), true);
    assert.equal(await page.locator('#preview-actions').isVisible(), true);
    assert.equal(await page.locator('#preview-fullscreen').evaluate(button => document.activeElement === button), true);
  }
});

test('iPhone video fullscreen uses the native user-gesture API and returning restores the preview', async t => {
  const page = await setup(t);
  await openStoredVideo(page);
  await page.evaluate(() => {
    window.nativeFullscreenCalls = 0;
    document.querySelector('#preview-modal video').webkitEnterFullscreen = function() { window.nativeFullscreenCalls++; };
    document.querySelector('#preview-modal').requestFullscreen = () => { throw new Error('Native video API should take priority'); };
  });
  await page.click('#preview-fullscreen');
  assert.equal(await page.evaluate(() => window.nativeFullscreenCalls), 1);
  await page.locator('#preview-modal video').evaluate(video => video.dispatchEvent(new Event('webkitendfullscreen')));
  assert.equal(await page.locator('#preview-actions').isVisible(), true);
  assert.equal(await page.locator('#preview-fullscreen').evaluate(button => document.activeElement === button), true);
});
