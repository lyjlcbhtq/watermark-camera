const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { chromium, webkit } = require('playwright');

// Exercise an actual worker update, including installation failure. Route mocks
// do not intercept requests made by a service worker, so serve a disposable copy.
async function update(page) {
  return page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    const installed = new Promise(resolve => {
      registration.addEventListener('updatefound', () => {
        const worker = registration.installing;
        const check = () => {
          if (worker.state === 'installed' || worker.state === 'redundant') resolve(worker.state);
        };
        worker.addEventListener('statechange', check);
        check();
      }, { once: true });
    });
    await registration.update();
    return installed;
  });
}

test('a bad release keeps the old camera usable and a corrected one waits until the last window closes',
    { timeout: 30000 }, async t => {
  const { PUBLIC_FILES, createAppServer } = await import('../server.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'camera-upgrade-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const name of PUBLIC_FILES) {
    const target = path.join(root, name);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.resolve(__dirname, '..', name), target);
  }
  const css = path.join(root, 'camera.css');
  const sw = path.join(root, 'sw.js');
  const original = await fs.readFile(css, 'utf8');
  const worker = await fs.readFile(sw, 'utf8');
  const next = worker.replace(/CACHE_PREFIX \+ 'v(\d+)'/, (_, v) => "CACHE_PREFIX + 'v" + (Number(v) + 1) + "'");
  assert.notEqual(worker, next);
  const basePath = '/watermark-camera/';
  const server = createAppServer({ apiKey: '', basePath, root });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await (process.env.TEST_WEBKIT ? webkit : chromium).launch();
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.addInitScript(() => {
    Object.defineProperty(navigator, 'geolocation', { value: null });
    Object.defineProperty(navigator, 'mediaDevices', { value: null });
  });
  const page = await context.newPage();
  await page.goto(origin + basePath);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.evaluate(() => { window.originalController = navigator.serviceWorker.controller; });
  const readCSS = tab => tab.evaluate(async () => (await fetch('./camera.css')).text());
  const hint = page.locator('#update-ready');
  assert.equal(await hint.evaluate(el => el.hidden), true);

  // A static host rewrote a missing stylesheet to an HTML page but returned 200.
  await fs.writeFile(css, '<!doctype html><html>Missing resource</html>');
  await fs.writeFile(sw, next);
  assert.equal(await update(page), 'redundant');
  assert.equal(await hint.evaluate(el => el.hidden), true);
  assert.equal(await readCSS(page), original);

  // Only the delayed asset changes. The worker itself should not need another
  // deployment to recover from a temporary CDN error.
  const replacement = original + '\n:root { --offline-probe: updated; }';
  await fs.writeFile(css, replacement);
  assert.equal(await update(page), 'installed');
  await page.waitForFunction(() => !document.getElementById('update-ready').hidden);
  assert.equal(await page.evaluate(() => navigator.serviceWorker.controller === window.originalController), true);
  assert.equal(await readCSS(page), original);

  // Wait from outside the registration scope so the observer cannot hold the
  // old worker open. A new offline window must have the replacement stylesheet.
  const observer = await context.newPage();
  await observer.goto(origin);
  await page.close();
  await observer.waitForFunction(async scope => {
    const registration = await navigator.serviceWorker.getRegistration(scope);
    return !registration?.waiting && registration?.active?.state === 'activated' && (await caches.keys()).length === 1;
  }, basePath);
  await context.setOffline(true);
  const reopened = await context.newPage();
  const response = await reopened.goto(origin + basePath);
  assert.ok(response.fromServiceWorker());
  assert.equal(await readCSS(reopened), replacement);
  assert.equal(await reopened.locator('#update-ready').evaluate(el => el.hidden), true);
});
