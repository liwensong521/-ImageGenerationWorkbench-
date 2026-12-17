'use strict';

// node tests/verify-appearance-ui.cjs [path/to/electron.exe]
// Separate Electron processes, same disposable profile and real renderer/preload.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const assert = require('node:assert/strict');
const { DEFAULT, KEY } = require('../app/renderer/appearance.js');
const renderer = path.resolve(__dirname, '../app/renderer');
const profileKey = 'localStorage.getItem(' + JSON.stringify(KEY) + ')';
const custom = '#674CB8';

function launch() {
  const exe = process.argv[2] ? path.resolve(process.argv[2]) : require('electron');
  const root = path.resolve(__dirname, '../test-results');
  fs.mkdirSync(root, { recursive: true });
  const output = fs.mkdtempSync(path.join(root, 'accent-'));
  console.log('Output:', output);
  const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  const hashes = () => Object.fromEntries(fs.readdirSync(renderer).map(n => [n, hash(path.join(renderer, n))]));
  const before = hashes(), runs = [];
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const { spawnSync } = require('node:child_process');
  for (const phase of ['save', 'restart', 'reset']) {
    const p = spawnSync(exe, [__filename, '--output=' + output, '--phase=' + phase], { env, encoding: 'utf8', timeout: 45000 });
    runs.push({ phase, exit: p.status, error: p.error?.message, stdout: p.stdout, stderr: p.stderr });
    const after = hashes();
    fs.writeFileSync(path.join(output, 'meta.json'), JSON.stringify({ before, after, runs }, null, 2));
    console.log(phase, p.status, p.stdout, p.stderr);
    assert.equal(p.status, 0);
    assert.deepEqual(after, before);
  }
}

const { app, BrowserWindow, ipcMain, session } = process.versions.electron ? require('electron') : {};
const arg = key => process.argv.find(s => s.startsWith('--' + key + '=')).slice(key.length + 3);
let output, phase;
const checks = [], calls = [], errors = [];
const report = error => {
  const data = { phase, checks, calls, errors, error: error?.stack, electron: process.versions.electron };
  fs.writeFileSync(path.join(output, phase + '.json'), JSON.stringify(data, null, 2));
  if (error) console.error(error.stack, errors);
  else console.log(phase, 'PASS', checks.length);
  if (error) app.exit(1);
  else app.quit();
};

async function verify() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, cb) => {
    errors.push('network'); cb({ cancel: true });
  });
  ipcMain.handle('workbench:invoke', async (_, method) => {
    calls.push(method);
    if (method === 'state.get') return { ok: true, data: { settings: { dataDirectory: '隔离测试目录' } } };
    if (method === 'update.info') return { ok: true, data: { version: '0.2.0' } };
    errors.push(method);
    return { ok: false, error: 'Unexpected IPC' };
  });
  const narrow = phase === 'restart';
  const win = new BrowserWindow({ width: narrow ? 900 : 1440, height: narrow ? 680 : 960,
    useContentSize: true, show: false, webPreferences: {
      preload: path.resolve(__dirname, '../app/preload.cjs'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webSecurity: true, backgroundThrottling: false,
    } });
  win.webContents.on('console-message', event => { if (event.level === 'error') errors.push(event.message); });
  win.webContents.on('render-process-gone', (_, info) => errors.push(info.reason));
  const js = code => win.webContents.executeJavaScript(code);
  const wait = (ms = 220) => new Promise(resolve => setTimeout(resolve, ms));
  // Hidden windows may suspend CSS transitions until the next capture.
  const settle = async () => {
    await js('document.getAnimations().filter(a => a instanceof CSSTransition).forEach(a => a.finish())');
    win.webContents.invalidate();
    await win.webContents.capturePage();
    await wait();
  };
  const snap = async name => {
    await settle();
    const img = await win.webContents.capturePage();
    assert.ok(!img.isEmpty());
    fs.writeFileSync(path.join(output, name + '.png'), img.toPNG());
  };
  const check = async (label, code) => {
    assert.ok(await js(code), label + ': ' + code);
    checks.push(label);
    console.log(label);
  };
  const nav = page => js('document.querySelector(".nav-item[data-view=' + page + ']").click()');
  const click = id => js('$("' + id + '").click()');
  const input = (id, value) => js('(() => { const el = $(' + JSON.stringify(id) + '); el.value=' +
    JSON.stringify(value) + '; el.dispatchEvent(new Event("input", { bubbles: true })); })()');
  // Focus the hidden test page without taking over the user's active window.
  const driver = win.webContents.debugger;
  const key = async code => {
    if (!driver.isAttached()) {
      driver.attach();
      await driver.sendCommand('Emulation.setFocusEmulationEnabled', { enabled: true });
    }
    const windowsVirtualKeyCode = { ArrowRight: 39, Escape: 27, Enter: 13 }[code];
    for (const type of ['rawKeyDown', 'keyUp']) {
      await driver.sendCommand('Input.dispatchKeyEvent', { type, key: code, code, windowsVirtualKeyCode });
    }
    await wait(60);
  };
  const load = async () => {
    await win.loadFile(path.join(renderer, 'index.html'));
    await wait();
    await check('isolated renderer loaded', 'typeof window.require === "undefined" && $("data-directory").textContent === "隔离测试目录"');
  };
  await load();
  const original = 'getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toUpperCase() === "' + DEFAULT + '" && !document.documentElement.hasAttribute("data-custom-accent")';
  const applied = 'getComputedStyle(document.documentElement).getPropertyValue("--accent").trim().toUpperCase() === "' + custom + '"';
  const stored = profileKey + ' === "' + custom + '"';
  if (narrow) await check('saved before opening settings in new process', stored + ' && ' + applied);
  else await check('original CSS before settings', original + ' && ' + profileKey + ' === null');
  await nav('settings');
  await wait();
  await check('visible, no clipping ' + (narrow ? 900 : 1440), '["main-content","settings-view","accent-presets","accent-status"].every(id => $(id).scrollWidth <= $(id).clientWidth+1) && $("accent-save").getBoundingClientRect().bottom < innerHeight');
  await check('seven presets', 'document.querySelectorAll("#accent-presets input").length === 7');
  const semantics = () => js(`(() => {
    const host = document.createElement('div');
    document.body.append(host);
    const styles = ['danger','notice','status success','status error','status unknown','task-error','model-kind pending'].map(name => {
      const node = document.createElement('span');
      node.className = name;
      host.append(node);
      const s = getComputedStyle(node);
      return [s.color,s.backgroundColor];
    });
    host.remove();
    return [getComputedStyle(document.querySelector('.brand rect')).fill, ...styles];
  })()`);
  if (phase === 'save') {
    await snap('default');
    const before = await semantics();
    await js('document.querySelector("#accent-presets input:checked").focus()');
    await key('ArrowRight');
    await check('arrow selects second preset; focus visible', 'document.activeElement === document.querySelector("#accent-presets label:nth-child(2) input:checked") && document.activeElement.matches(":focus-visible")');
    await check('preview has no storage writes', profileKey + ' === null && !$("accent-save").disabled');
    await key('Escape');
    driver.detach();
    await check('Escape cancels preview', original);
    for (const value of ['#ffffff', '#000000']) {
      await input('accent-picker', value);
      await wait();
      await check('native input event ' + value, '$("accent-hex").value === "' + value.toUpperCase() + '" && !$("accent-save").disabled');
      await check('different sidebar and light-surface colors', 'getComputedStyle($("accent-save")).backgroundColor !== getComputedStyle($("new-work-button")).backgroundColor');
      await check('navigation indicator matches icon', 'getComputedStyle(document.querySelector(".nav-item.active")).boxShadow.includes(getComputedStyle(document.querySelector(".nav-item.active svg")).color)');
      assert.deepEqual(await semantics(), before);
      checks.push('semantic colors and logo preserved: ' + value);
    }
    await input('accent-hex', '#123ABC;display:none');
    await check('invalid/injection rejected', '$("accent-hex").getAttribute("aria-invalid") === "true" && $("accent-save").disabled && ' + profileKey + ' === null');
    await click('accent-cancel');
    await check('cancel restores normalized input', original + ' && $("accent-hex").value === "' + DEFAULT + '"');
    await input('accent-hex', '2c64ab');
    await nav('studio');
    await check('leaving discards unsaved preview', original + ' && ' + profileKey + ' === null');
    await nav('settings');
    await js('document.querySelector("#accent-presets label:nth-child(5)").click()');
    await snap('appearance');
    await check('preset preview', applied + ' && ' + profileKey + ' === null');
    await click('accent-save');
    await check('explicit save persists', stored + ' && $("accent-save").disabled');
    for (const page of ['studio','batch','gallery','favorites','history','providers']) {
      await nav(page);
      await wait();
      await check('shared primary ' + page, 'Array.from(document.querySelectorAll("main .button.primary")).some(b => b.getClientRects().length && getComputedStyle(b).backgroundColor === "rgb(103, 76, 184)")');
      if (page === 'studio') {
        await js('$("prompt").focus()');
        await check('composer focus border', 'getComputedStyle(document.querySelector(".composer")).borderColor === "rgb(103, 76, 184)"');
        await snap('studio');
      }
      if (page === 'gallery') {
        await click('gallery-layout');
        await settle();
        await check('selected gallery control', '$("gallery-layout").getAttribute("aria-pressed") === "true" && getComputedStyle($("gallery-layout")).backgroundColor === "rgb(244, 242, 250)"');
      }
    }
  } else if (narrow) {
    await snap('appearance-narrow');
    await check('picker and saved preset agree', '$("accent-hex").value === "' + custom + '" && document.querySelector("#accent-presets input:checked").value === "' + custom + '"');
    await input('accent-hex', '1c638a');
    await js('$("accent-hex").focus()');
    await key('Enter');
    driver.detach();
    await check('keyboard saves custom hex', profileKey + ' === "#1C638A" && $("accent-hex").value === "#1C638A"');
    await click('accent-reset');
    await check('reset remains a preview until saved', original + ' && ' + profileKey + ' === "#1C638A"');
    await click('accent-save');
    await check('reset clears preference', original + ' && ' + profileKey + ' === null');
  } else {
    await js('localStorage.setItem(' + JSON.stringify(KEY) + ', "url(invalid)");');
    await load();
    await check('invalid stored value ignored', original);
    await nav('settings');
    await js('Storage.prototype.setItem = () => { throw Error("fixture denied"); }; void 0');
    await input('accent-hex', custom);
    await click('accent-save');
    await check('failed writes do not claim success', '$("accent-status").textContent.includes("无法保存") && !$("accent-cancel").disabled');
    await click('accent-cancel');
    await check('failed write rollback', original);
  }
  assert.deepEqual(errors, []);
  assert.ok(calls.every(method => method === 'state.get' || method === 'update.info'));
  checks.push('no errors, network, generation or unintended IPC');
}
if (process.versions.electron) {
  output = arg('output');
  phase = arg('phase');
  const profile = path.join(output, 'profile');
  fs.mkdirSync(profile, { recursive: true });
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.whenReady().then(verify).then(() => report(), report);
} else {
  launch();
}
