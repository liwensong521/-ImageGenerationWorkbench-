'use strict';
// Run with Electron. Exercise real isolated renderer, preload and update handlers.
// All GitHub, file pickers, shell actions and application state are synthetic.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { createDesktopUpdate } = require('../app/desktop-update.cjs');
const { version } = require('../package.json');
const output = path.resolve(process.argv.find(a => a.startsWith('--output='))?.slice(9) || path.join(__dirname, '../test-results/desktop-update-ui'));
fs.mkdirSync(output, { recursive: true });
const temp = fs.mkdtempSync(path.join(output, '.isolated-'));
const profile = path.join(temp, 'electron');
fs.mkdirSync(profile);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const renderer = path.resolve(__dirname, '../app/renderer/index.html');
const checks = [], errors = [], calls = [], opened = [], revealed = [], downloaded = [];
const proxyState = { proxy: '' };
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const hashes = () => Object.fromEntries(['app/preload.cjs', 'app/desktop-update.cjs', 'app/update-network.cjs', 'app/renderer/index.html', 'app/renderer/desktop-update.js', 'app/renderer/desktop-update.css'].map(file => [file, hash(fs.readFileSync(path.resolve(__dirname, '..', file)))]));
const before = hashes();
let win, requests = 0, pickerCalls = 0, checksumRequests = 0;
async function run() {
  const marker = 'ImagineWorkbench-win-x64-20261217-0844';
  fs.writeFileSync(path.join(temp, 'build-info.json'), JSON.stringify({ build: marker, timestamp: '2026-12-17T00:44:00.000Z' }));
  const folder = path.join(temp, 'ImagineWorkbench-builds');
  const label = version + '-win-x64-20261217-1142';
  const zip = path.join(folder, label, 'ImagineWorkbench.zip');
  const bytes = Buffer.from('PK\x03\x04test-fixture');
  const digest = hash(bytes);
  const sidecar = value => fs.writeFileSync(zip + '.sha256', value + '  ImagineWorkbench.zip\r\n');
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  fs.mkdirSync(path.join(folder, version + '-older-20261217-0844'));
  fs.writeFileSync(zip, bytes);
  sidecar(digest);
  const root = 'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases';
  const newer = version.split('.').map((part, i) => i === 2 ? Number(part) + 1 : part).join('.');
  const filename = 'ImagineWorkbench-' + newer + '-win-x64.zip';
  const base = root + '/download/v' + newer + '/';
  const untrustedNotes = '<img src="https://example.invalid/untrusted"> 测试纯文本';
  const progress = { received: 78.5 * 1048576, total: 128.25 * 1048576 };
  let notes = '支持通过 HTTP 代理检查和下载更新，下载完成后自动校验更新包。';
  let packageSize = progress.total;
  const asset = name => ({ name, state: 'uploaded', size: name === filename ? packageSize : digest.length, browser_download_url: base + name });
  let resultVersion = newer, statusCode = 200, withDigest = true, withFiles = true;
  let pick = null, unblock;
  const update = createDesktopUpdate({
    packaged: true, resourcesPath: temp, getWindow: () => win,
    request: async options => {
      assert.equal(options.proxy, proxyState.proxy || undefined);
      if (options.url.endsWith('.sha256')) {
        assert.equal(options.url, base + filename + '.sha256');
        checksumRequests++;
        return { statusCode: 200, body: Buffer.from(digest) };
      }
      assert.equal(options.url, 'https://api.github.com/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest');
      requests++;
      if (requests === 1) await new Promise(resolve => { unblock = resolve; });
      return { statusCode, body: Buffer.from(JSON.stringify({
        html_url: root + '/tag/v' + resultVersion, tag_name: 'v' + resultVersion, draft: false, prerelease: false,
        published_at: '2026-12-17T03:42:00.000Z', body: notes, assets: withFiles ? [
          { ...asset(filename), digest: withDigest ? 'sha256:' + digest : null }, asset(filename + '.sha256'),
        ] : [],
      })) };
    },
    dialog: { async showOpenDialog(parent, options) {
      pickerCalls++;
      assert.equal(parent, win);
      assert.ok(options.properties.includes('dontAddToRecent'));
      if (pick) assert.ok(options.properties.includes(pick === zip ? 'openFile' : 'openDirectory'));
      return pick ? { canceled: false, filePaths: [pick] } : { canceled: true, filePaths: [] };
    }, async showSaveDialog(parent, options) {
      assert.equal(parent, win);
      assert.equal(options.filters[0].extensions[0], 'zip');
      assert.equal(options.defaultPath, filename);
      return { canceled: false, filePath: path.join(temp, filename) };
    } },
    shell: { openExternal: async url => { opened.push(url); }, showItemInFolder: file => { revealed.push(file); } },
    store: {
      getSetting: (_id, fallback) => proxyState.proxy ? { ...proxyState } : fallback,
      setSetting: (id, value) => { assert.equal(id, 'desktopUpdate'); proxyState.proxy = value.proxy; },
    },
    downloadFile: async options => {
      downloaded.push(options);
      assert.equal(options.url, base + filename);
      assert.equal(options.proxy, proxyState.proxy);
      assert.equal(options.expectedBytes, progress.total);
      assert.equal(options.expectedSha256, digest);
      // Keep the first transfer in flight until the renderer cancels it.
      // Model the second transfer without allocating a full release archive.
      if (downloaded.length === 1) {
        options.onProgress(progress);
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }));
      }
      options.onProgress({ received: progress.total, total: progress.total });
      options.onCommit();
      return { bytes: progress.total, sha256: digest };
    },
  });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) => { errors.push('Unexpected network'); cb({ cancel: true }); });
  ipcMain.handle('workbench:invoke', async (event, method, payload) => {
    assert.equal(event.senderFrame.url, pathToFileURL(renderer).href);
    calls.push(method);
    if (method === 'state.get') return { ok: true, data: { settings: { dataDirectory: '隔离测试目录' } } };
    if (!method.startsWith('update.')) { errors.push(method); return { ok: false, error: 'Unexpected request' }; }
    try { return { ok: true, data: await update(method, payload) }; }
    catch (error) { return { ok: false, error: error.safe ? error.message : '更新失败' }; }
  });
  win = new BrowserWindow({ width: 1440, height: 960, useContentSize: true, show: false, webPreferences: {
    preload: path.resolve(__dirname, '../app/preload.cjs'), contextIsolation: true,
    sandbox: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false,
  } });
  win.webContents.on('console-message', ({ level, message }) => { if (level === 'error') errors.push(message); });
  win.webContents.on('render-process-gone', (_event, detail) => errors.push(detail.reason));
  await win.loadFile(renderer);
  const evaluate = code => win.webContents.executeJavaScript(code);
  const waitFor = async code => {
    const deadline = Date.now() + 10000;
    do {
      if (await evaluate(code)) return;
      await new Promise(resolve => setTimeout(resolve, 35));
    } while (Date.now() < deadline);
    throw Error('Timed out: ' + code);
  };
  const check = async (code, label) => { assert.ok(await evaluate(code), label); checks.push(label); };
  const click = async (id, wait = true) => {
    await evaluate(`(() => { const el = $(${JSON.stringify('update-' + id)}); if (el.disabled || !el.getClientRects().length) throw Error('Not available: ' + el.id); el.focus({preventScroll:true}); el.click(); })()`);
    if (wait) await waitFor('!$("update-check").disabled');
  };
  const setExpected = text => evaluate(`(() => { const input = $('update-expected'); input.value = ${JSON.stringify(text)}; input.dispatchEvent(new Event('input', {bubbles:true})); })()`);
  const resize = async (width, height) => {
    win.setContentSize(width, height);
    await waitFor(`Math.abs(innerWidth - ${width}) <= 1 && Math.abs(innerHeight - ${height}) <= 1`);
  };
  const screenshot = async (name, width) => {
    // Match the viewport to the actual card height, including expanded details.
    await evaluate('document.fonts.ready.then(() => true)');
    const height = await evaluate('Math.ceil($("desktop-update").getBoundingClientRect().height) + 26');
    await resize(width, height);
    await evaluate('$("desktop-update").scrollIntoView({block:"center", behavior:"instant"})');
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    await check(fitting + ' && $("desktop-update").getBoundingClientRect().top >= 0 && $("desktop-update").getBoundingClientRect().bottom <= innerHeight', name + ': entire update card visible at ' + width);
    fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
  };
  const fitting = '$("desktop-update").scrollWidth <= $("desktop-update").clientWidth+1 && $("main-content").scrollWidth <= $("main-content").clientWidth+1';
  await waitFor('$("data-directory").textContent === "隔离测试目录"');
  assert.deepEqual(calls, ['state.get']);
  await evaluate('document.querySelector("[data-view=settings]").click()');
  await waitFor('$("update-build").textContent.includes(' + JSON.stringify(marker) + ')');
  await waitFor('$("update-proxy-status").textContent && !$("update-proxy-input").value');
  assert.deepEqual(calls, ['state.get', 'update.info', 'update.proxy.get']);
  assert.equal(requests + pickerCalls + opened.length + revealed.length, 0);
  checks.push('No network, picker or shell action on startup/settings; only local build metadata');
  await check('$("update-version").textContent.includes(' + JSON.stringify(version) + ') && !$("backup-button").disabled && !$("restore-button").disabled', 'Version and build alongside working backup controls');
  await screenshot('desktop', 1440);
  await evaluate('$("update-proxy-input").value = "http://127.0.0.1:7890"; $("update-proxy-input").dispatchEvent(new Event("input", {bubbles:true}))');
  await click('proxy-save');
  assert.equal(proxyState.proxy, 'http://127.0.0.1:7890');
  await check('$("update-proxy-status").dataset.tone === "ok" && $("update-proxy-input").value === "http://127.0.0.1:7890"', 'HTTP proxy setting saves with clear status');
  await click('check', false);
  await waitFor('$("update-check").disabled && $("update-check").ariaBusy === "true"');
  const requestDeadline = Date.now() + 10000;
  while (requests !== 1 && Date.now() < requestDeadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(requests, 1, 'the first release check reached the main process');
  await evaluate('$("update-check").click()');
  assert.equal(requests, 1);
  checks.push('Repeated check while busy is suppressed');
  unblock();
  await waitFor('!$("update-check").disabled');
  await check('!$("update-online").hidden && !$("update-package").hidden && !$("update-verify-online").hidden && !$("update-checksum").hidden', 'Newer release exposes verifiable Windows ZIP');
  await screenshot('newer', 1440);
  assert.deepEqual(opened, []);
  await click('download', false);
  await waitFor('$("update-download-bar").value === ' + progress.received + ' && $("update-download-bar").max === ' + progress.total);
  await check('!$("update-download-progress").hidden && !$("update-download-cancel").disabled && $("update-download").disabled && $("update-check").disabled && $("update-proxy-save").disabled', 'Preload delivers partial progress while cancel remains available');
  await screenshot('download-progress', 1440);
  await resize(900, 680);
  await check(fitting, 'Download controls fit at 900 × 680');
  await screenshot('narrow-download-progress', 900);
  await click('download-cancel');
  assert.equal(downloaded.length, 1);
  assert.equal(downloaded[0].signal.aborted, true);
  assert.equal(calls.at(-1), 'update.cancel');
  await check('$("update-download-cancel").hidden && !$("update-download").disabled && !$("update-proxy-save").disabled && !$("update-online-verified").dataset.tone', 'Cancel aborts the transfer and restores controls without claiming success');
  await click('download');
  assert.equal(downloaded.length, 2);
  assert.equal(downloaded[1].signal.aborted, false);
  assert.equal(calls.at(-1), 'update.download');
  await check('$("update-online-verified").dataset.tone === "ok" && $("update-download-label").textContent.includes(' + JSON.stringify(filename) + ') && $("update-download-bar").position === 1', 'Retry reports verified completion and saved filename');
  await click('checksum'); await click('releases');
  assert.equal(checksumRequests, 1);
  assert.equal(await evaluate('$("update-expected").value'), digest);
  assert.deepEqual(opened, [root]);
  checks.push('Only explicit actions open fixed project URLs in fake browser');
  // Keep the untrusted release and the tiny on-disk verification fixture separate from the preview.
  notes = untrustedNotes;
  packageSize = bytes.length;
  await click('check');
  await evaluate('$("update-notes").querySelector("summary").click()');
  assert.equal(await evaluate('$("update-notes-text").textContent'), untrustedNotes);
  await check('!$("update-notes-text").childElementCount && $("update-notes").open', 'Untrusted notes are inert text');
  pick = zip;
  await click('verify-online');
  await check('$("update-online-verified").dataset.tone === "ok"', 'GitHub ZIP digest and length match');
  statusCode = 404;
  await click('check');
  await check('$("update-online").hidden && $("update-package").hidden && $("update-status").dataset.tone === "error" && !$("update-local").disabled && !$("update-notes-text").textContent && !$("update-online-verified").textContent', '404 clears stale links, notes and successful verification and offers local check');
  await resize(900, 680);
  pick = folder;
  await click('local');
  await check('$("update-local-status").dataset.tone === "ok" && !$("update-reveal").hidden && $("update-local-status").textContent.includes("1142")', 'Local picker selects most recent labeled release and compares SHA-256');
  assert.equal(revealed.length, 0);
  await check(fitting, 'Offline fallback fits at 900');
  await screenshot('narrow-offline', 900);
  await click('reveal');
  assert.deepEqual(revealed, [zip]);
  checks.push('Reveal selects verified ZIP, does not open or run package');
  sidecar('a'.repeat(64));
  await click('reveal');
  await check('$("update-reveal").hidden && $("update-local-status").dataset.tone === "error"', 'Replaced sidecar invalidates reveal');
  await click('local');
  await check('$("update-reveal").hidden && $("update-local-status").dataset.tone === "error"', 'Checksum mismatch cannot reveal a local package');
  pick = null;
  await click('local');
  await check('$("update-reveal").hidden && !$("update-local-status").dataset.tone', 'Cancel folder selection clears old results');
  await evaluate('$("update-help").querySelector("summary").click()');
  await check('$("update-help").open && ["退出", "备份", "解压"].every(term => $("update-help").innerText.includes(term))', 'Offline upgrade instructions identify backup, full quit, full extraction');
  pick = zip;
  const previousPicks = pickerCalls;
  await setExpected('abc'); await click('verify');
  assert.equal(pickerCalls, previousPicks);
  await check('$("update-verified").dataset.tone === "error"', 'Invalid checksum is rejected before prompting');
  await setExpected(''); await click('verify');
  await check('$("update-verified").textContent.includes(' + JSON.stringify(digest) + ') && !$("update-verified").dataset.tone', 'Calculation alone is not verification');
  await setExpected(digest); await click('verify');
  await check('$("update-verified").dataset.tone === "ok"', 'Manual digest matches');
  await setExpected('b'.repeat(64));
  await check('!$("update-verified").textContent', 'Editing the digest clears previous success');
  await click('verify');
  await check('$("update-verified").dataset.tone === "error"', 'Incorrect digest shows mismatch');
  await check(fitting, 'Long hashes and labels fit in narrow view');
  await screenshot('narrow-guide', 900);
  statusCode = 200; resultVersion = version;
  await click('check');
  await check('!$("update-online").hidden && $("update-status").dataset.tone !== "error" && $("update-package").hidden', 'Equal semver does not offer replacing the current package');
  resultVersion = newer; withDigest = false;
  await click('check');
  await check('!$("update-package").hidden && !$("update-checksum").hidden && $("update-verify-online").hidden', 'Sidecar-only download has no automatic digest confirmation');
  withFiles = false;
  await click('check');
  await check('!$("update-online").hidden && $("update-package").hidden', 'Missing package does not offer direct download');
  await evaluate('document.querySelector("[data-view=studio]").click();document.querySelector("[data-view=settings]").click()');
  assert.equal(requests, 6);
  assert.equal(opened.length, 1);
  assert.equal(revealed.length, 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(hashes(), before);
  checks.push('Revisiting settings triggers no recheck; source files unchanged; no unexpected requests or rendering errors');
}
function finish(failure) {
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({
    passed: !failure, checks, calls, requests, pickerCalls, errors, sourceHashes: before, electron: process.versions.electron,
    sandbox: win?.webContents.getLastWebPreferences().sandbox, failure: failure?.stack,
  }, null, 2));
  if (failure) console.error(failure.stack);
  else console.log('Desktop Update Electron PASS (' + checks.length + ' checks): ' + output);
  if (win && !win.isDestroyed()) win.destroy();
  app.exit(failure ? 1 : 0);
}
app.whenReady().then(run).then(() => finish(), finish);
