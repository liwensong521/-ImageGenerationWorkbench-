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
app.setPath('userData', path.join(temp, 'electron'));
const renderer = path.resolve(__dirname, '../app/renderer/index.html');
const checks = [], errors = [], calls = [], opened = [], revealed = [];
const hash = buffer => createHash('sha256').update(buffer).digest('hex');
const hashes = () => Object.fromEntries(['app/preload.cjs', 'app/desktop-update.cjs', 'app/renderer/index.html', 'app/renderer/desktop-update.js', 'app/renderer/desktop-update.css'].map(file => [file, hash(fs.readFileSync(path.resolve(__dirname, '..', file)))]));
const before = hashes();
let win, requests = 0, pickerCalls = 0;
async function run() {
  const marker = 'ImagineWorkbench-test-20261217-0844';
  fs.writeFileSync(path.join(temp, 'build-info.json'), JSON.stringify({ build: marker, timestamp: '2026-12-17T00:44:00.000Z' }));
  const folder = path.join(temp, 'ImagineWorkbench-builds');
  const label = version + '-test-20261217-1142';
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
  const notes = '新增本地更新包校验。\n<img src="https://example.invalid/untrusted"> 测试纯文本';
  const asset = name => ({ name, state: 'uploaded', size: bytes.length, browser_download_url: base + name });
  let resultVersion = newer, statusCode = 200, withDigest = true, withFiles = true;
  let pick = null, unblock;
  const update = createDesktopUpdate({
    packaged: true, resourcesPath: temp, getWindow: () => win,
    request: async options => {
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
    } },
    shell: { openExternal: async url => { opened.push(url); }, showItemInFolder: file => { revealed.push(file); } },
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
  win = new BrowserWindow({ width: 1440, height: 960, show: false, webPreferences: {
    preload: path.resolve(__dirname, '../app/preload.cjs'), contextIsolation: true,
    sandbox: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false,
  } });
  win.webContents.on('console-message', (event, level, message) => { if (level >= 3) errors.push(message); });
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
  const screenshot = async name => {
    await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
    fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
  };
  const fitting = '$("desktop-update").scrollWidth <= $("desktop-update").clientWidth+1 && $("main-content").scrollWidth <= $("main-content").clientWidth+1';
  await waitFor('$("data-directory").textContent === "隔离测试目录"');
  assert.deepEqual(calls, ['state.get']);
  await evaluate('document.querySelector("[data-view=settings]").click()');
  await waitFor('$("update-build").textContent.includes("ImagineWorkbench-test-")');
  assert.deepEqual(calls, ['state.get', 'update.info']);
  assert.equal(requests + pickerCalls + opened.length + revealed.length, 0);
  checks.push('No network, picker or shell action on startup/settings; only local build metadata');
  await check('$("update-version").textContent.includes(' + JSON.stringify(version) + ') && !$("backup-button").disabled && !$("restore-button").disabled', 'Version and build alongside working backup controls');
  await check(fitting, 'Desktop fits at 1440');
  await screenshot('desktop');
  await click('check', false);
  await waitFor('$("update-check").disabled && $("update-check").ariaBusy === "true"');
  await evaluate('$("update-check").click()');
  assert.equal(requests, 1);
  checks.push('Repeated check while busy is suppressed');
  unblock();
  await waitFor('!$("update-check").disabled');
  await check('!$("update-online").hidden && !$("update-package").hidden && !$("update-verify-online").hidden && !$("update-checksum").hidden', 'Newer release exposes verifiable Windows ZIP');
  await evaluate('$("update-notes").querySelector("summary").click()');
  assert.equal(await evaluate('$("update-notes-text").textContent'), notes);
  await check('!$("update-notes-text").childElementCount && $("update-notes").open', 'Untrusted notes are inert text');
  assert.deepEqual(opened, []);
  await screenshot('newer');
  await click('download'); await click('checksum'); await click('releases');
  assert.deepEqual(opened, [base + filename, base + filename + '.sha256', root]);
  checks.push('Only explicit actions open fixed project URLs in fake browser');
  pick = zip;
  await click('verify-online');
  await check('$("update-online-verified").dataset.tone === "ok"', 'GitHub ZIP digest and length match');
  statusCode = 404;
  await click('check');
  await check('$("update-online").hidden && $("update-package").hidden && $("update-status").dataset.tone === "error" && $("update-status").textContent.includes("本地发布目录") && !$("update-notes-text").textContent && !$("update-online-verified").textContent', '404 clears stale links, notes and successful verification and offers local check');
  win.setContentSize(900, 680);
  await waitFor('innerWidth === 900');
  pick = folder;
  await click('local');
  await check('$("update-local-status").dataset.tone === "ok" && !$("update-reveal").hidden && $("update-local-status").textContent.includes("1142")', 'Local picker selects most recent labeled release and compares SHA-256');
  assert.equal(revealed.length, 0);
  await check(fitting, 'Offline fallback fits at 900');
  await screenshot('narrow-offline');
  await click('reveal');
  assert.deepEqual(revealed, [zip]);
  checks.push('Reveal selects verified ZIP, does not open or run package');
  sidecar('a'.repeat(64));
  await click('reveal');
  await check('$("update-reveal").hidden && $("update-local-status").dataset.tone === "error"', 'Replaced sidecar invalidates reveal');
  await click('local');
  await check('$("update-reveal").hidden && $("update-local-status").textContent.includes("不一致")', 'Checksum mismatch cannot reveal a local package');
  pick = null;
  await click('local');
  await check('$("update-local-status").textContent.includes("取消")', 'Cancel folder selection clears old results');
  await evaluate('$("update-help").querySelector("summary").click()');
  await check('$("update-help").open && $("update-help").innerText.includes("退出应用") && $("update-help").innerText.includes("备份工作空间") && $("update-help").innerText.includes("完整解压")', 'Offline upgrade instructions identify backup, full quit, full extraction');
  pick = zip;
  const previousPicks = pickerCalls;
  await setExpected('abc'); await click('verify');
  assert.equal(pickerCalls, previousPicks);
  await check('$("update-verified").dataset.tone === "error"', 'Invalid checksum is rejected before prompting');
  await setExpected(''); await click('verify');
  await check('$("update-verified").textContent.includes("未比对") && !$("update-verified").dataset.tone', 'Calculation alone is not verification');
  await setExpected(digest); await click('verify');
  await check('$("update-verified").dataset.tone === "ok"', 'Manual digest matches');
  await setExpected('b'.repeat(64));
  await check('!$("update-verified").textContent', 'Editing the digest clears previous success');
  await click('verify');
  await check('$("update-verified").dataset.tone === "error"', 'Incorrect digest shows mismatch');
  await check(fitting, 'Long hashes and labels fit in narrow view');
  await screenshot('narrow-guide');
  statusCode = 200; resultVersion = version;
  await click('check');
  await check('$("update-status").textContent.includes("未发现更高正式版本") && $("update-package").hidden', 'Equal semver never claims identical build or offers replacing it');
  resultVersion = newer; withDigest = false;
  await click('check');
  await check('!$("update-package").hidden && !$("update-checksum").hidden && $("update-verify-online").hidden', 'Sidecar-only download has no automatic digest confirmation');
  withFiles = false;
  await click('check');
  await check('$("update-package").hidden && $("update-status").textContent.includes("未找到")', 'Missing package does not offer direct download');
  await evaluate('document.querySelector("[data-view=studio]").click();document.querySelector("[data-view=settings]").click()');
  assert.equal(requests, 5);
  assert.equal(opened.length, 3);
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
