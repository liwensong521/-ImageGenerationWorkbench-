'use strict';
// Run on Windows with a stock Electron binary: electron scripts/check-window-close.cjs
const { app, BrowserWindow, dialog, Tray } = require('electron');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { once } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const root = path.resolve(__dirname, '..');
const results = path.join(root, 'test-results');
fs.mkdirSync(results, { recursive: true });
const output = fs.mkdtempSync(path.join(results, 'window-close-'));
const profile = path.join(output, 'isolated');
fs.mkdirSync(profile);
app.setPath('userData', profile);
app.setPath('sessionData', profile);
const checks = [], native = [];
const check = (ok, label) => { assert.ok(ok, label); checks.push(label); };
const record = () => fs.writeFileSync(path.join(output, 'checks.json'), JSON.stringify({
  electron: process.versions.electron, platform: process.platform, checks, native,
}, null, 2));
function fail(error) { record(); console.error(output, error, checks); app.exit(1); }
const timeout = setTimeout(() => fail('Timed out'), 45000);
let tray, menu, service, release;
const setMenu = Tray.prototype.setContextMenu;
Tray.prototype.setContextMenu = function (m) {
  const result = setMenu.call(this, m);
  tray = this; menu = m; return result;
};
dialog.showErrorBox = (title, message) => fail(title + ': ' + message);
dialog.showMessageBox = async (_, options) => { native.push(options.message); return { response: 0 }; };
// Exercise pending-operation detection without opening Explorer or calling a provider.
const core = require('../core/service.cjs');
const createService = core.createService;
core.createService = options => {
  options.native.openDataDirectory = () => new Promise(resolve => { release = resolve; });
  service = createService({ ...options, adapter: {} });
  return service;
};
async function run(w) {
  const wc = w.webContents;
  const js = code => wc.executeJavaScript(code);
  const by = id => 'document.getElementById("window-close-' + id + '")';
  const open = by('dialog') + '.open';
  const key = keyCode => {
    wc.sendInputEvent({ type: 'keyDown', keyCode });
    if (keyCode === 'Enter') wc.sendInputEvent({ type: 'char', keyCode: '\r' });
    wc.sendInputEvent({ type: 'keyUp', keyCode });
  };
  async function wait(condition, label) {
    for (let i = 0; i < 75; i++) {
      if (await condition()) { check(true, label); return; }
      await delay(40);
    }
    throw Error(label + ': ' + JSON.stringify(native));
  }
  const prompt = kind => wait(() => js(open + ' && ' + by('dialog') + '.dataset.kind === "' + kind + '"'), kind);
  const closed = () => wait(() => js('!' + open), 'dismissed');
  async function click(id) {
    const { x, y } = await js('(()=>{const r=' + by(id) + '.getBoundingClientRect();return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)}})()');
    for (const type of ['mouseMove', 'mouseDown', 'mouseUp']) wc.sendInputEvent({ type, x, y, button: 'left', clickCount: 1 });
  }
  async function capture(name) {
    await delay(180);
    check(await js('(()=>{const d=' + by('dialog') + ',r=d.getBoundingClientRect();return d.matches(":modal") && d.scrollWidth<=d.clientWidth && d.scrollHeight<=d.clientHeight && Math.abs(r.left+r.right-innerWidth)<2 && Math.abs(r.top+r.bottom-innerHeight)<2})()'), name + ' centered, no overflow');
    fs.writeFileSync(path.join(output, name + '.png'), (await wc.capturePage()).toPNG());
  }
  await delay(300);
  const prefs = wc.getLastWebPreferences();
  check(prefs.sandbox && prefs.contextIsolation && prefs.webSecurity && !prefs.nodeIntegration, 'default security');
  check(app.getPath('userData') === profile && await js("workbench.invoke('state.get').then(s=>!s.tasks.length&&!s.providers.length&&!s.projects.length)"), 'empty isolated profile');
  check(await js("Object.keys(workbench).sort().join(',')==='invoke,subscribe'"), 'unchanged bridge');
  w.focus(); wc.focus();
  w.close(); await prompt('choose');
  const loaded = once(wc, 'did-finish-load');
  wc.reload(); await loaded; await delay(300);
  await js("document.getElementById('prompt').focus();document.getElementById('prompt').value='测试草稿'");
  w.close(); await prompt('choose');
  check(await js('document.activeElement===' + by('hide')), 'default is hide after reload');
  await capture('choose');
  await js(by('exit') + '.click()'); await delay(80);
  check(await js(open), 'synthetic exit ignored');
  key('Escape'); await closed();
  check(await js("document.activeElement.id==='prompt'"), 'Esc returns draft focus');
  await js("document.getElementById('editor-dialog').showModal()");
  w.close(); await prompt('choose'); await click('cross'); await closed();
  check(await js("document.getElementById('editor-dialog').open"), 'editor remains open underneath');
  await js("document.getElementById('editor-dialog').close()");
  w.setSize(900, 680); await delay(200);
  w.close(); await prompt('choose'); await capture('compact');
  check(await js('document.activeElement===' + by('hide')), 'hide focused in compact view');
  key('Enter'); await wait(() => !w.isVisible(), 'Enter hides to tray');
  check(tray && !tray.isDestroyed(), 'real tray exists');
  tray.emit('click'); await wait(() => w.isVisible(), 'tray restores');
  check(BrowserWindow.getAllWindows().length === 1 && await js("document.getElementById('prompt').value==='测试草稿'"), 'same window retains draft');
  const pending = service.invoke('settings.openDataDirectory');
  w.close(); await prompt('choose'); await click('exit'); await prompt('busy');
  check(await js('document.activeElement===' + by('cancel') + ' && ' + by('detail') + '.innerText.includes("计费")'), 'busy defaults to cancel and warns about fees');
  await capture('busy');
  key('Enter'); await closed();
  check(service.hasPendingWork(), 'cancel retains pending operation');
  release(); await pending;
  w.close(); await prompt('choose'); await click('hide');
  await wait(() => !w.isVisible(), 'trusted click hides');
  menu.items.at(-1).click(); await prompt('exit'); await capture('tray-exit');
  await click('cancel'); await closed();
  check(w.isVisible() && !native.length, 'no fallback on normal path');
  check(await js("workbench.invoke('state.get').then(s=>!s.tasks.length)"), 'no task or retry');
  await js(by('dialog') + '.id = "offscreen-test"');
  w.close(); await wait(() => native.length === 1, 'missing UI falls back once');
  check(w.isVisible() && native[0] === '关闭绘境？', 'fallback cancel keeps original window');
  await js("document.getElementById('offscreen-test').id = 'window-close-dialog'");
  w.close(); await prompt('choose');
  app.once('will-quit', () => {
    clearTimeout(timeout);
    check(tray.isDestroyed() && native.length === 1, 'trusted exit removes tray');
    record(); console.log('PASS', checks.length, output);
  });
  await click('exit');
}
app.once('browser-window-created', (_, w) => w.webContents.once('did-finish-load', () => run(w).catch(fail)));
require('../app/main.cjs');
