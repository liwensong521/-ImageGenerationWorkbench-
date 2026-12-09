'use strict';
// Isolated real-renderer probe. All credentials and upstream results are synthetic.
// Run: electron scripts/verify-provider-editor-ui.cjs --output=<directory>
const { app, BrowserWindow, ipcMain, session } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { createStore } = require('../core/store.cjs');
const { createService } = require('../core/service.cjs');
const output = path.resolve(process.argv.find(a => a.startsWith('--output='))?.slice(9) || path.join(__dirname, '../test-results/provider-editor-ui'));
fs.mkdirSync(output, { recursive: true });
const temporary = fs.mkdtempSync(path.join(output, '.isolated-'));
app.setPath('userData', path.join(temporary, 'electron'));
app.disableHardwareAcceleration();
let window, store, service, rejectSave = false;
const checks = [], errors = [], calls = [];
const renderer = path.resolve(__dirname, '../app/renderer/index.html');
async function run() {
  store = createStore({ directory: path.join(temporary, 'data') });
  const keys = new Map();
  service = createService({ store, vault: { available: () => true, has: id => keys.has(id), get: id => keys.get(id), set: (id, key) => keys.set(id, key), delete: id => keys.delete(id) }, adapter: {
    testConnection: async () => ({ message: 'Synthetic catalog', models: [{ modelId: 'chat-test', name: 'Text model', kind: 'chat', protocol: 'openai-chat' }, { modelId: 'unknown-test', name: 'Unknown model' }, { modelId: 'native-image', name: 'Native image', kind: 'image', protocol: 'gemini' }] }),
  } });
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => { errors.push(`unexpected network ${details.url}`); callback({ cancel: true }); });
  ipcMain.handle('workbench:invoke', async (event, method, payload) => {
    assert.equal(event.senderFrame.url, pathToFileURL(renderer).href);
    calls.push(method);
    try {
      if (rejectSave && method === 'provider.saveBundle') throw Object.assign(Error('模拟保存失败，草稿保留'), { safe: true });
      return { ok: true, data: await service.invoke(method, payload) };
    } catch (error) { return { ok: false, error: error.safe ? error.message : '验证失败', ...(error.code ? { code: error.code } : {}) }; }
  });
  window = new BrowserWindow({ width: 1400, height: 960, show: false, webPreferences: { preload: path.resolve(__dirname, '../app/preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false, webSecurity: true, backgroundThrottling: false } });
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  window.webContents.on('render-process-gone', (_event, detail) => errors.push(detail.reason));
  await window.loadFile(renderer);
  const evaluate = code => window.webContents.executeJavaScript(code);
  const waitFor = async (code, label) => { const deadline = Date.now() + 12000; while (Date.now() < deadline) { if (await evaluate(code)) return; await new Promise(r => setTimeout(r, 40)); } throw Error(`Timed out: ${label}`); };
  const click = selector => evaluate(`(() => {const e=document.querySelector(${JSON.stringify(selector)}); if(!e || e.disabled) throw Error('Missing or disabled '+${JSON.stringify(selector)}); e.click();})()`);
  const input = (selector, value) => evaluate(`(() => { const e=document.querySelector(${JSON.stringify(selector)}); if(!e) throw Error('Missing '+${JSON.stringify(selector)}); if(e.type==='checkbox') e.checked=${JSON.stringify(value)}; else e.value=${JSON.stringify(value)}; e.dispatchEvent(new Event(e.tagName==='SELECT'?'change':'input',{bubbles:true})); })()`);
  const check = async (code, label) => { assert.ok(await evaluate(code), label); checks.push(label); };
  const screenshot = async name => { await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))'); fs.writeFileSync(path.join(output, `${name}.png`), (await window.webContents.capturePage(undefined, { stayHidden: true })).toPNG()); };
  await waitFor('data.protocols.length === 5', 'protocols ready');
  await click('[data-view="providers"]'); await click('[data-action="add-provider"]');
  await input('[data-provider-field="name"]', 'UI synthetic provider');
  await input('[data-provider-field="baseUrl"]', 'https://provider.example/v1');
  await input('[data-provider-field="apiKey"]', 'synthetic-only-test-key');
  await click('[data-provider-action="fetch"]'); await waitFor('providerUI.current().rows.length===3 && !providerUI.current().fetching', 'catalog');
  assert.equal(store.list('providers').length, 0); checks.push('fetch leaves provider and models unpersisted');
  await input('[data-provider-field="search"]', 'Unknown'); await click('[data-provider-action="select-visible"]');
  await check('providerUI.current().rows.filter(r=>r.selected).length===1', 'batch selection applies only to visible search results');
  await click('#provider-save'); await waitFor('!document.getElementById("provider-error").hidden', 'unknown model error');
  assert.equal(store.list('providers').length, 0);
  await click('[data-provider-action="configure"]'); await input('[data-model-field="kind"]', 'chat');
  await check('providerUI.current().rows.find(r=>r.selected).model.kind==="chat"', 'unknown capability must be configured in place');
  await input('[data-provider-field="search"]', '');
  await screenshot('desktop-drafts');
  rejectSave = true; await click('#provider-save'); await waitFor('!providerUI.current().saving', 'failed save');
  await check('document.querySelector("[data-provider-field=apiKey]").value === "synthetic-only-test-key" && providerUI.current().rows.filter(r=>r.selected).length===1', 'failed save retains key and selected model');
  rejectSave = false; await click('#provider-save'); await waitFor('!document.getElementById("editor-dialog").open', 'saved bundle');
  assert.equal(store.list('providers').length, 1); assert.equal(store.list('models').length, 1); checks.push('one bundle creates provider plus configured selected model');
  const providerId = store.list('providers')[0].id;
  await click(`[data-edit-provider="${providerId}"]`); await input('[data-provider-field="baseUrl"]', 'https://changed.example/v1');
  await click('#provider-save'); await waitFor('document.getElementById("confirm-dialog").open', 'origin save confirmation');
  await check('document.getElementById("confirm-message").textContent.includes("https://changed.example")', 'saving changed origin displays exact credential target');
  await click('#confirm-cancel'); await waitFor('!providerUI.current().saving', 'cancel origin save');
  assert.equal(store.get('providers', providerId).baseUrl, 'https://provider.example/v1');
  await click('#provider-save'); await waitFor('document.getElementById("confirm-dialog").open', 'confirm retry'); await click('#confirm-ok');
  await waitFor('!document.getElementById("editor-dialog").open', 'origin saved'); assert.equal(store.get('providers', providerId).baseUrl, 'https://changed.example/v1');
  await click(`[data-edit-provider="${providerId}"]`); await click('[data-provider-action="manual"]');
  await input('[data-model-field="name"]', 'Gemini picture'); await input('[data-model-field="modelId"]', 'native-image');
  await input('[data-model-field="protocol"]', 'gemini'); await input('[data-model-field="kind"]', 'image');
  await check('document.querySelector("[data-model-field=sizes]").value === "1:1" && document.querySelector("[data-model-field=qualities]").value === "1K, 2K, 4K"', 'native image form uses ratio and resolution');
  window.setContentSize(620, 850); await waitFor('innerWidth===620', 'narrow viewport');
  await check('document.getElementById("editor-dialog").scrollWidth<=document.getElementById("editor-dialog").clientWidth+1', 'narrow provider dialog has no horizontal overflow');
  await evaluate('document.getElementById("provider-model-config").scrollIntoView({block:"center"})');
  await screenshot('narrow-native-image');
  await click('#provider-save'); await waitFor('!document.getElementById("editor-dialog").open', 'native model saved');
  const image = store.list('models').find(m => m.modelId === 'native-image'); assert.equal(image.protocol, 'gemini'); assert.equal(image.maxImages, 1);
  await click(`[data-edit-provider="${providerId}"]`); await click('[data-provider-action="remove"]'); await waitFor('document.getElementById("confirm-dialog").open', 'explicit remove'); await click('#confirm-ok');
  await waitFor('providerUI.current().removedModelIds.length===1', 'removal staged'); await click('#editor-dialog [data-action="close-editor"]');
  assert.equal(store.list('models').length, 2); checks.push('cancel discards staged existing model removal');
  await click(`[data-edit-model="${image.id}"]`);
  await check('document.getElementById("model-protocol").value==="gemini" && document.getElementById("model-sizes").value==="1:1"', 'standalone model editor preserves native image protocol');
  assert.deepEqual(errors, []);
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: true, checks, errors, calls, sandbox: window.webContents.getLastWebPreferences().sandbox }, null, 2));
  console.log(`Provider editor Electron PASS (${checks.length} checks): ${output}`);
}
async function finish(code) { service?.close(); if (service) await service.whenIdle(); if (window && !window.isDestroyed()) window.destroy(); store?.close(); app.exit(code); }
app.whenReady().then(run).then(() => finish(0), async error => { fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: false, checks, errors, failure: error.stack }, null, 2)); console.error(error.stack); await finish(1); });
