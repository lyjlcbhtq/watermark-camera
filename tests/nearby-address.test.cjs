const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const origin = 'https://lyjlcbhtq.github.io/watermark-camera/';
let browser;
before(async () => {
  browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] });
});
after(async () => { await browser?.close(); });

const addressResponse = (address, pois = []) => ({ status: '1', regeocode: { formatted_address: address, addressComponent: {}, pois } });

async function setup(t, reply = () => addressResponse('浙江省杭州市西湖区测试路'), configured = false) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
  t.after(() => context.close());
  const requests = [];
  await context.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.origin === 'https://restapi.amap.com') {
      // Deliberately retain only safe request details: never log or assert a key value.
      const request = { path: url.pathname, location: url.searchParams.get('location'),
        radius: url.searchParams.get('radius'), extensions: url.searchParams.get('extensions'),
        output: url.searchParams.get('output'), hasKey: Boolean(url.searchParams.get('key')),
        usingTestOverride: url.searchParams.get('key') === 'x'.repeat(32) };
      requests.push(request);
      const data = await reply(requests.length, request);
      await route.fulfill({ status: 200, contentType: 'application/json', headers: { 'Access-Control-Allow-Origin': '*' }, body: JSON.stringify(data) });
      return;
    }
    if (url.origin !== new URL(origin).origin || !url.pathname.startsWith('/watermark-camera/')) {
      await route.abort();
      return;
    }
    const relative = url.pathname.slice('/watermark-camera/'.length) || 'index.html';
    const file = path.resolve(root, relative);
    if (!file.startsWith(root + path.sep)) { await route.fulfill({ status: 404, body: '' }); return; }
    try {
      const body = await fs.readFile(file);
      const contentType = { '.html': 'text/html', '.css': 'text/css', '.js': 'application/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png' }[path.extname(file)] || 'application/octet-stream';
      await route.fulfill({ status: 200, contentType, body });
    } catch { await route.fulfill({ status: 404, body: '' }); }
  });
  await context.addInitScript(configured => {
    if (configured && !localStorage.getItem('watermark-camera-map:/watermark-camera/')) {
      localStorage.setItem('watermark-camera-map:/watermark-camera/', 'x'.repeat(32));
    }
    window.testPosition = { latitude: 30.25, longitude: 120.15, accuracy: 12 };
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: undefined });
    const now = Date.now.bind(Date);
    Date.now = () => now() + (window.clockOffset || 0);
    window.locationCalls = 0;
    navigator.geolocation.getCurrentPosition = success => {
      window.locationCalls++;
      success({ timestamp: Date.now(), coords: { ...window.testPosition } });
    };
  }, configured);
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  t.after(() => assert.deepEqual(errors, [], 'no uncaught address errors'));
  await page.goto(origin);
  await cameraReady(page);
  return { context, page, requests };
}

async function cameraReady(page) {
  await page.waitForFunction(() => document.querySelector('#camera-preview').readyState >= 2 &&
    document.querySelector('#camera-preview').srcObject?.getVideoTracks()[0]?.readyState === 'live' &&
    document.querySelector('#loading-overlay').classList.contains('hidden'));
}

async function refresh(page) {
  const wasOpen = await page.locator('#watermark-panel').evaluate(panel => panel.classList.contains('show'));
  if (!wasOpen) await page.click('#btn-settings');
  await page.click('#location-summary');
  if (!wasOpen) await page.click('[data-close-panel="watermark-panel"]');
}

async function watermark(page) { return page.locator('#wm-location-tl').textContent(); }

test('Pages restores Chinese nearby addresses with converted coordinates, sorted distances and text-only names', async t => {
  const injected = '<img src=x onerror="window.nearbyInjected=true">';
  const { page, requests } = await setup(t, call => addressResponse('浙江省杭州市西湖区测试路8号', call === 1 ? [
    { name: '远处的书店', distance: '200' },
    { name: '距离缺失的地点' },
    { name: injected, distance: '25' },
    { name: '空距离地点', distance: '' },
    { name: '空白距离地点', distance: ' ' },
    { name: '布尔距离地点', distance: false },
    { name: '数组距离地点', distance: [] },
    null,
    { name: '', distance: '1' },
  ] : [...Array.from({ length: 21 }, (_, i) => ({ name: `较远地点${i}`, distance: String(100 + i) })),
    { name: '列表末尾的最近地点', distance: '5' }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('浙江省杭州市西湖区测试路8号'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].path, '/v3/geocode/regeo');
  assert.equal(requests[0].radius, '500');
  assert.equal(requests[0].extensions, 'all');
  assert.equal(requests[0].output, 'JSON');
  assert.equal(requests[0].hasKey, true);
  const [lng, lat] = requests[0].location.split(',').map(Number);
  assert.ok(lng > 120.15 && lng < 120.16, 'AMap receives converted GCJ-02 longitude');
  assert.ok(lat < 30.25 && lat > 30.24, 'AMap receives converted GCJ-02 latitude');
  const text = await watermark(page);
  assert.match(text, /地图估算：浙江省杭州市西湖区测试路8号/);
  assert.ok(text.includes(`附近：${injected}`));
  assert.match(text, /估计误差±12米/);
  assert.doesNotMatch(text, /WGS84|120\.15|30\.25/);
  await page.click('#btn-settings');
  assert.deepEqual(await page.locator('.poi-name').allTextContents(), [injected, '远处的书店', '距离缺失的地点', '空距离地点', '空白距离地点', '布尔距离地点', '数组距离地点']);
  assert.deepEqual(await page.locator('.poi-distance').allTextContents(), ['25米', '200米', '距离未知', '距离未知', '距离未知', '距离未知', '距离未知']);
  assert.equal(await page.locator('#poi-list img').count(), 0);
  assert.equal(await page.evaluate(() => window.nearbyInjected), undefined);
  await page.click('[data-close-panel="watermark-panel"]');
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('附近：列表末尾的最近地点'));
  await page.click('#btn-settings');
  assert.equal(await page.locator('.poi-name').count(), 20, 'limit is applied after selecting the nearest results');
  assert.equal(await page.locator('.poi-name').first().textContent(), '列表末尾的最近地点');
});

test('a selected nearby place appears in the photograph while original device coordinates remain in metadata', async t => {
  const { page } = await setup(t, () => addressResponse('浙江省杭州市西湖区测试路8号', [
    { name: '最近的公园', distance: '15' }, { name: '选定的停车场', distance: '80' },
  ]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('附近：最近的公园'));
  await page.click('#btn-settings');
  await page.getByRole('button', { name: /^选定的停车场\s*80米$/ }).click();
  assert.equal(await page.getByRole('button', { name: '手选附近地点', exact: true }).getAttribute('aria-pressed'), 'true');
  assert.match(await watermark(page), /选定地点（未核验）：选定的停车场/);
  await page.click('[data-close-panel="watermark-panel"]');
  await page.click('[data-mode="photo"]');
  await page.evaluate(() => {
    window.capturedText = [];
    const drawText = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...args) {
      window.capturedText.push(String(text));
      return drawText.call(this, text, ...args);
    };
  });
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const result = await page.evaluate(async () => {
    const [item] = await MediaStore.list();
    const record = await MediaStore.get(item.id);
    return { location: record.evidence.locationAtStart, text: window.capturedText.join('\n') };
  });
  assert.match(result.text, /选定的停车场/);
  assert.doesNotMatch(result.text, /WGS84|120\.15|30\.25/);
  assert.equal(result.location.lat, 30.25);
  assert.equal(result.location.lng, 120.15);
  assert.equal(result.location.coordinateSystem, 'WGS84');
  assert.equal(result.location.selectedPlace, '选定的停车场');
  assert.equal(result.location.address, '浙江省杭州市西湖区测试路8号');
  assert.deepEqual(result.location.nearbyPlace, { name: '最近的公园', distanceMeters: 15, source: 'map-nearby' });
  assert.equal(result.location.authenticated, false);
});

test('unselecting a place during an automatic GPS refresh wins over a matching response', async t => {
  const { page } = await setup(t, count => addressResponse('刷新位置' + count, [{ name: '停车楼', id: 'lot', distance: 9 }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('刷新位置1'));
  await page.click('#btn-settings');
  await page.click('#toggle-poi');
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => now() + 25000 });
    window.clockOffset = 25000;
    navigator.geolocation.getCurrentPosition = success => { window.nextFix = success; };
  });
  await page.waitForFunction(() => window.nextFix !== undefined);
  await page.click('#toggle-poi');
  await page.evaluate(() => window.nextFix({ timestamp: Date.now(), coords: { ...window.testPosition } }));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('刷新位置2'));
  assert.doesNotMatch(await watermark(page), /选定地点/);
  assert.equal(await page.getAttribute('#toggle-poi', 'aria-pressed'), 'false');
});

test('map errors and the address timeout clear the old address while camera capture stays usable', async t => {
  const { page } = await setup(t, call => call === 1 ? addressResponse('原来的中文地址', [{ name: '原地点', distance: '10' }]) : { status: '0' });
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('原来的中文地址'));
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('中文地址暂不可用'));
  assert.doesNotMatch(await watermark(page), /原来的中文地址|原地点/);
  assert.match(await watermark(page), /30\.25000, 120\.15000 \(WGS84\)/);
  assert.equal(await page.locator('#poi-section').isVisible(), false);
  await page.evaluate(() => {
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (new URL(url).origin !== 'https://restapi.amap.com') return nativeFetch(url, options);
      window.waitingAddress = true;
      return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => {
        window.addressAborted = true;
        reject(new DOMException('Stopped', 'AbortError'));
      }, { once: true }));
    };
  });
  await refresh(page);
  await page.waitForFunction(() => window.waitingAddress);
  assert.match(await watermark(page), /正在查询中文地址/);
  await cameraReady(page);
  await page.click('[data-mode="photo"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  assert.equal(await page.evaluate(() => window.addressAborted), true, 'preview stops the map lookup immediately');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('中文地址暂不可用'), null, { timeout: 8000 });
  assert.match(await watermark(page), /估计误差±12米/);
  assert.doesNotMatch(await watermark(page), /原来的中文地址|原地点/);
  assert.match(await watermark(page), /30\.25000, 120\.15000 \(WGS84\)/);
});

test('a late address response cannot replace a newer position even if the provider ignores cancellation', async t => {
  const { page } = await setup(t, () => addressResponse('初始地址'));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('初始地址'));
  await page.evaluate(() => {
    window.pendingAddresses = [];
    const nativeFetch = window.fetch.bind(window);
    window.fetch = (url, options) => {
      if (new URL(url).origin !== 'https://restapi.amap.com') return nativeFetch(url, options);
      return new Promise(resolve => window.pendingAddresses.push(address => resolve(new Response(JSON.stringify({ status: '1', regeocode: { formatted_address: address } }), { headers: { 'Content-Type': 'application/json' } }))));
    };
  });
  await refresh(page);
  await page.waitForFunction(() => window.pendingAddresses.length === 1);
  await page.evaluate(() => { window.testPosition.latitude = 30.3; window.testPosition.longitude = 120.2; });
  await refresh(page);
  await page.waitForFunction(() => window.pendingAddresses.length === 2);
  await page.evaluate(() => window.pendingAddresses[1]('新的中文地址'));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('新的中文地址'));
  await page.evaluate(() => window.pendingAddresses[0]('迟到的旧地址'));
  assert.match(await watermark(page), /新的中文地址/);
  assert.doesNotMatch(await watermark(page), /初始地址|迟到的旧地址|WGS84/);
  await cameraReady(page);
});

async function photoMetadata(page) {
  await page.click('[data-mode="photo"]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  return page.evaluate(async () => {
    const [item] = await MediaStore.list();
    return (await MediaStore.get(item.id)).evidence;
  });
}

test('turning off location stops map and GPS access across reloads and omits hidden settings from new evidence', async t => {
  const { page, requests } = await setup(t, () => addressResponse('初始地址', [{ name: '初始商店', distance: '30' }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('初始地址'));
  await page.click('#btn-settings');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', '不应导出的地址');
  await page.click('#toggle-custom');
  await page.fill('#custom-text-input', '不应导出的文字');
  await page.click('#toggle-custom');
  await page.click('#toggle-location');
  assert.equal(await page.locator('#poi-list button').count(), 0);
  await page.click('#btn-refresh-location');
  assert.equal(await page.evaluate(() => window.locationCalls), 1);
  await page.reload();
  await cameraReady(page);
  assert.equal(await page.evaluate(() => window.locationCalls), 0);
  assert.equal(requests.length, 1);
  await page.click('#btn-settings');
  assert.equal(await page.locator('#manual-addr-input').inputValue(), '不应导出的地址');
  assert.equal(await page.locator('#custom-text-input').inputValue(), '不应导出的文字');
  await page.click('[data-close-panel="watermark-panel"]');
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.lat, null);
  assert.equal(evidence.locationAtEnd.lng, null);
  assert.doesNotMatch(JSON.stringify(evidence), /初始地址|初始商店|不应导出/);
});

test('expired map and selected places disappear from the next photo and its evidence', async t => {
  const { page } = await setup(t, () => addressResponse('过期地址', [{ name: '过期地点', distance: '15' }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('过期地址'));
  await page.click('#btn-settings');
  await page.click('#toggle-poi');
  await page.evaluate(() => { window.clockOffset = 31000; });
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('位置已过期'));
  assert.doesNotMatch(await watermark(page), /过期地点|过期地址/);
  assert.equal(await page.locator('#poi-list button').count(), 0);
  await page.click('[data-close-panel="watermark-panel"]');
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.stale, true);
  assert.equal(evidence.locationAtStart.lat, null);
  assert.doesNotMatch(JSON.stringify(evidence), /过期地点|过期地址/);
});

test('coarse fixes and distant places are not automatically labeled as nearby', async t => {
  const { page } = await setup(t, count => addressResponse('测试地址' + count, [{ name: '候选商店', distance: count === 1 ? '400' : '9' }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('测试地址1'));
  assert.doesNotMatch(await watermark(page), /候选商店/);
  await page.evaluate(() => { window.testPosition.accuracy = 500; });
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('测试地址2'));
  assert.match(await watermark(page), /估计误差±500米/);
  assert.doesNotMatch(await watermark(page), /候选商店/);
  await page.click('#btn-settings');
  assert.equal(await page.locator('.poi-name').first().textContent(), '候选商店');
});

test('manual address and selected place are exclusive and selection survives only a matching refresh', async t => {
  const { page } = await setup(t, count => addressResponse('新的位置' + count, [
    { name: '便利店', distance: '7' }, ...(count < 3 ? [{ name: '停车场', distance: '90' }] : []),
  ]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('新的位置1'));
  await page.click('#btn-settings');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', '自填位置');
  await page.locator('.poi-item').last().click();
  assert.equal(await page.locator('#toggle-manual-addr').getAttribute('aria-pressed'), 'false');
  assert.match(await watermark(page), /选定地点（未核验）：停车场/);
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('选定地点（未核验）：停车场'));
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('新的位置3'));
  assert.doesNotMatch(await watermark(page), /停车场/);
  assert.equal(await page.locator('#toggle-poi').getAttribute('aria-pressed'), 'false');
  await page.click('#toggle-poi');
  await page.click('#toggle-manual-addr');
  assert.equal(await page.locator('#toggle-poi').getAttribute('aria-pressed'), 'false');
  assert.match(await watermark(page), /手填地址（未核验）：自填位置/);
});

test('same-name branches, long moves, coarse fixes and distant results cannot inherit a POI selection', async t => {
  const steps = [
    { id: 'branch-a', distance: 8 },
    { id: 'branch-a', distance: 9, retain: true },
    { id: 'branch-b', distance: 10 },
    { id: 'branch-b', distance: 450 },
    { id: 'branch-b', distance: 11 },
    { id: 'branch-b', distance: 12, accuracy: 500 },
    { distance: 13 },
    { distance: 14, latitude: 30.2501, retain: true },
    { distance: 15, latitude: 30.3 },
  ];
  const { page } = await setup(t, count => {
    const step = steps[count - 1];
    return addressResponse('测试路' + count, [{ name: '同名便利店', id: step.id, distance: step.distance }]);
  });
  await page.click('#btn-settings');
  for (const [i, step] of steps.entries()) {
    if (i) {
      if (await page.getAttribute('#toggle-poi', 'aria-pressed') === 'false') await page.click('#toggle-poi');
      await page.evaluate(({ accuracy = 12, latitude = 30.25 }) => {
        Object.assign(window.testPosition, { accuracy, latitude });
      }, step);
      await refresh(page);
    }
    await page.waitForFunction(m => document.querySelector('.poi-distance')?.textContent === m + '米', step.distance);
    const text = await watermark(page);
    if (step.retain) assert.match(text, /选定地点（未核验）：同名便利店/);
    else {
      assert.doesNotMatch(text, /选定地点/);
      assert.ok(text.includes('地图估算：测试路' + (i + 1)));
    }
  }
  await page.click('[data-close-panel="watermark-panel"]');
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.selectedPlace, null);
  assert.equal(evidence.locationAtStart.address, '测试路9');
});

test('duplicate names have independent selection and map IDs stay out of saved records', async t => {
  const { page } = await setup(t, () => addressResponse('测试地址', [
    { id: 'branch-1', name: '同名餐厅', distance: 10 }, { id: 'branch-2', name: '同名餐厅', distance: 20 },
  ]));
  await page.click('#btn-settings');
  await page.locator('.poi-item').nth(1).click();
  assert.deepEqual(await page.locator('.poi-item').evaluateAll(items => items.map(el => el.getAttribute('aria-pressed'))), ['false', 'true']);
  assert.match(await page.textContent('#location-summary'), /手选（未核验）.*同名餐厅/);
  assert.equal(await page.getAttribute('#location-summary', 'data-precise'), 'false');
  await page.click('[data-close-panel="watermark-panel"]');
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.selectedPlace, '同名餐厅');
  assert.doesNotMatch(JSON.stringify(evidence), /branch-/);
});

test('an existing manual address is preserved and clearly identified instead of displaying a precise map label', async t => {
  const { page } = await setup(t, () => addressResponse('地图地址', [{ name: '附近商店', distance: 10 }]));
  await page.click('#btn-settings');
  await page.click('#toggle-manual-addr');
  await page.fill('#manual-addr-input', '手填停车场');
  await page.reload();
  await cameraReady(page);
  await page.waitForSelector('.poi-item', { state: 'attached' });
  await page.click('#btn-settings');
  await page.click('#new-inspection');
  assert.match(await page.textContent('#location-summary'), /手填（未核验）.*手填停车场/);
  assert.doesNotMatch(await page.textContent('#location-summary'), /地图地址|附近商店/);
  assert.equal(await page.getAttribute('#location-summary', 'data-precise'), 'false');
  await page.click('[data-close-panel="watermark-panel"]');
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.manualAddress, '手填停车场');
});

test('returning a precise cached position does not imply a current vehicle location', async t => {
  const { page } = await setup(t);
  await page.evaluate(() => {
    navigator.geolocation.getCurrentPosition = success => success({
      timestamp: Date.now() - 18000, coords: { ...window.testPosition, accuracy: 3 },
    });
  });
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('上次定位'));
  assert.equal(await page.getAttribute('#location-summary', 'data-precise'), 'false');
  await page.evaluate(() => {
    const original = CanvasRenderingContext2D.prototype.fillText;
    window.photoLines = [];
    CanvasRenderingContext2D.prototype.fillText = function(line, ...args) {
      if (!this.canvas.id) window.photoLines.push(line);
      return original.call(this, line, ...args);
    };
  });
  const evidence = await photoMetadata(page);
  assert.ok(evidence.locationAtStart.ageMs >= 18000);
  assert.match(await page.evaluate(() => window.photoLines.join('')), /上次定位.*估计误差±3米/);
});

test('foreground permission revocation drops the last fix and address before the next photo', async t => {
  const { page, context, requests } = await setup(t, () => addressResponse('撤销前的位置', [{ name: '原地点', distance: 9 }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('撤销前的位置'));
  await context.grantPermissions(['camera', 'geolocation']);
  await page.waitForFunction(async () => (await navigator.permissions.query({ name: 'geolocation' })).state === 'granted');
  await context.grantPermissions(['camera'], { origin: new URL(origin).origin });
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('定位被拒绝'));
  assert.equal(await page.locator('.poi-item').count(), 0);
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.lat, null);
  assert.equal(evidence.locationAtStart.lng, null);
  assert.doesNotMatch(JSON.stringify(evidence), /撤销前的位置|原地点/);
  await page.click('#preview-close');
  await cameraReady(page);
  assert.equal(requests.length, 1);
  await context.grantPermissions(['camera', 'geolocation'], { origin: new URL(origin).origin });
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  assert.equal(requests.length, 2);
});

test('gallery and preview stop active GPS watches and only resume when returning to the camera', async t => {
  const { page, requests } = await setup(t);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  await page.evaluate(() => {
    window.watches = [];
    window.cleared = [];
    Object.defineProperty(navigator.geolocation, 'watchPosition', { configurable: true, value: success => window.watches.push(success) - 1 });
    navigator.geolocation.clearWatch = id => window.cleared.push(id);
  });
  await refresh(page);
  await page.click('#btn-gallery');
  assert.deepEqual(await page.evaluate(() => window.cleared), [0]);
  await page.click('[data-close-panel="gallery-panel"]');
  await cameraReady(page);
  await page.waitForFunction(() => window.watches.length === 2);
  await photoMetadata(page);
  assert.deepEqual(await page.evaluate(() => window.cleared), [0, 1]);
  await page.evaluate(() => {
    for (const hidden of [true, false]) {
      Object.defineProperty(document, 'hidden', { configurable: true, value: hidden });
      document.dispatchEvent(new Event('visibilitychange'));
    }
    for (const success of window.watches) success({ timestamp: Date.now(), coords: { ...window.testPosition } });
  });
  assert.equal(await page.evaluate(() => window.watches.length), 2);
  assert.equal(requests.length, 1);
  await page.click('#preview-close');
  await cameraReady(page);
  await page.waitForFunction(() => window.watches.length === 3);
  await page.evaluate(() => window.watches[2]({ timestamp: Date.now(), coords: { ...window.testPosition } }));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  assert.deepEqual(await page.evaluate(() => window.cleared), [0, 1, 2]);
  assert.equal(requests.length, 2);
});

test('automatic refresh preserves a valid label while waiting but never combines the old address with new coordinates', async t => {
  const { page } = await setup(t, () => addressResponse('上一次地址', [{ name: '上一次商店', distance: '8' }]));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('上一次地址'));
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => now() + 25000 });
    window.clockOffset = 25000;
    navigator.geolocation.getCurrentPosition = success => { window.nextFix = success; };
    window.fetch = () => new Promise(() => {});
    document.dispatchEvent(new Event('pointerdown'));
  });
  await page.waitForFunction(() => window.nextFix !== undefined);
  assert.match(await watermark(page), /上一次地址/);
  await page.evaluate(() => window.nextFix({ timestamp: Date.now(), coords: { ...window.testPosition, latitude: 30.3 } }));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('正在查询中文地址'));
  assert.doesNotMatch(await watermark(page), /上一次/);
  const evidence = await photoMetadata(page);
  assert.equal(evidence.locationAtStart.lat, 30.3);
  assert.equal(evidence.locationAtStart.address, null);
  assert.equal(evidence.locationAtStart.nearbyPlace, null);
  assert.doesNotMatch(JSON.stringify(evidence), /上一次/);
});

test('an address provider ignoring abort cannot leave a pending status or apply late data after timeout', async t => {
  const { page } = await setup(t, () => addressResponse('正常响应'));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('正常响应'));
  await page.evaluate(() => {
    const timer = window.setTimeout;
    window.setTimeout = (fn, delay, ...args) => timer(fn, delay === 5000 ? 50 : delay, ...args);
    window.fetch = () => new Promise(resolve => {
      window.lateAddress = () => resolve(new Response(JSON.stringify({
        status: '1', regeocode: { formatted_address: '超时地点' },
      })));
    });
  });
  await refresh(page);
  await page.waitForFunction(() => window.lateAddress && document.querySelector('#wm-location-tl').textContent.includes('中文地址暂不可用'));
  await page.evaluate(() => window.lateAddress());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => resolve())));
  assert.match(await watermark(page), /中文地址暂不可用/);
  assert.doesNotMatch(await watermark(page), /正常响应|超时地点/);
});

test('default Pages lookup needs no setup, coordinates-only choice persists and automatic lookup can be restored', async t => {
  const { page, requests } = await setup(t);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('测试路'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].hasKey, true);
  assert.equal(await page.evaluate(() => localStorage.getItem('watermark-camera-map:/watermark-camera/')), null);
  await page.click('#btn-settings');
  await page.click('[data-jump="location-group"]');
  await page.click('#map-state');
  await page.click('#map-remove');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('30.25000'));
  assert.match(await watermark(page), /30\.25000, 120\.15000 \(WGS84\).*\n估计误差±12米/);
  await page.reload();
  await cameraReady(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('30.25000'));
  assert.equal(requests.length, 1);
  await page.click('#btn-settings');
  await page.click('[data-jump="location-group"]');
  await page.click('#map-state');
  await page.click('#map-default');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('测试路'));
  assert.equal(requests.length, 2);
  await page.click('#toggle-location');
  assert.equal(await watermark(page), '');
  assert.equal(requests.length, 2);
});

test('local map configuration persists outside exported evidence and removing it clears address and stops lookups', async t => {
  const { page, requests } = await setup(t, undefined, false);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  const key = 'Q'.repeat(32);
  await page.click('#btn-settings');
  await page.click('[data-jump="location-group"]');
  await page.click('#map-state');
  await page.fill('#map-input','invalid');
  await page.click('#map-save');
  assert.equal(requests.length, 1);
  await page.fill('#map-input',key);
  await page.click('#map-save');
  assert.equal(await page.locator('#map-input').inputValue(),'');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  assert.equal(requests.length, 2);
  await page.reload();
  await cameraReady(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  assert.equal(requests.length, 3);
  await page.click('[data-mode=photo]');
  await page.click('#shutter-btn');
  await page.waitForSelector('#preview-modal.show img');
  const evidence = await page.evaluate(async () => {
    const first = (await MediaStore.list())[0];
    return JSON.stringify((await MediaStore.get(first.id)).evidence);
  });
  assert.ok(!evidence.includes(key));
  assert.ok(!JSON.stringify(await page.evaluate(() => localStorage.getItem('watermark-camera-settings:/watermark-camera/'))).includes(key));
  await page.click('#preview-close');
  await cameraReady(page);
  await page.click('#btn-settings');
  await page.click('[data-jump="location-group"]');
  await page.click('#map-state');
  await page.click('#map-remove');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('30.25000'));
  assert.doesNotMatch(await watermark(page), /测试路/);
  const baseline = requests.length;
  await page.reload();
  await cameraReady(page);
  assert.equal(requests.length, baseline);
  assert.equal(await page.evaluate(() => localStorage.getItem('watermark-camera-map:/watermark-camera/')), 'off');
});

test('a quota response pauses automatic map traffic while updating GPS, and explicit retry can restore the address', async t => {
  const { page, requests } = await setup(t, n => n === 1 ? { status: '0', infocode: '10003' } : addressResponse('恢复的中文地址'));
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('中文地址暂不可用'));
  assert.match(await watermark(page), /30\.25000, 120\.15000/);
  await page.evaluate(() => {
    const now = performance.now.bind(performance);
    Object.defineProperty(performance, 'now', { value: () => now() + 25000 });
    window.testPosition.latitude = 30.3;
    window.clockOffset = 25000;
    document.dispatchEvent(new Event('pointerdown'));
  });
  await page.waitForFunction(() => window.locationCalls > 1 && document.querySelector('#wm-location-tl').textContent.includes('30.30000'));
  assert.equal(requests.length, 1);
  await refresh(page);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('恢复的中文地址'));
  assert.equal(requests.length, 2);
  assert.doesNotMatch(await watermark(page), /30\.25000|WGS84/);
});

test('another tab can suspend online lookup and then all location sampling without an automatic restart', async t => {
  const { context, page, requests } = await setup(t);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  const second = await context.newPage();
  await second.goto(origin);
  await cameraReady(second);
  await second.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  await second.click('#btn-settings');
  await second.click('[data-jump="location-group"]');
  await second.click('#map-state');
  await second.click('#map-remove');
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('WGS84'));
  await refresh(page);
  assert.equal(requests.length, 2);
  await second.click('#toggle-location');
  await page.waitForFunction(() => document.querySelector('#toggle-location').getAttribute('aria-pressed') === 'false');
  assert.equal(await watermark(page), '');
  await page.click('#quick-mic');
  await page.reload();
  await cameraReady(page);
  assert.equal(await page.evaluate(() => window.locationCalls), 0);
  assert.equal(requests.length, 2);
});

test('an existing personal map setting takes priority over the default without appearing in evidence', async t => {
  const { page, requests } = await setup(t, undefined, true);
  await page.waitForFunction(() => document.querySelector('#wm-location-tl').textContent.includes('地图估算'));
  assert.equal(requests.length, 1);
  assert.equal(requests[0].usingTestOverride, true);
  assert.equal((await page.locator('#map-input').inputValue()), '');
  const evidence = await photoMetadata(page);
  assert.ok(!JSON.stringify(evidence).includes('x'.repeat(32)));
});
