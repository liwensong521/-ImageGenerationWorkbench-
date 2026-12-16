'use strict';
// Run with electron tests/verify-gallery-history-ui.cjs. No app data, providers or native export dialogs.
const { app, BrowserWindow, ipcMain, session } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
const reportDir = path.resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) || path.join(__dirname, '../test-results'));
fs.mkdirSync(reportDir, { recursive: true });
const profile = fs.mkdtempSync(path.join(reportDir, 'gallery-history-'));
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.disableHardwareAcceleration();

const provider = { id: 'p', name: '示例', baseUrl: 'https://example.invalid', enabled: true, hasKey: true };
const model = { id: 'm', name: '绘图', modelId: 'image', providerId: provider.id, kind: 'image', protocol: 'openai-images',
  enabled: true, maxImages: 2, sizes: ['1024x1024'], qualities: ['standard'] };
const snapshot = { providerId: provider.id, providerName: provider.name, baseUrl: provider.baseUrl, modelBindingId: 'm',
  modelId: 'image', kind: 'image', protocol: model.protocol, params: { size: '1536x1024', n: 4, quality: 'high' }, prompt: '山水' };
const state = {
  providers: [provider], models: [model], conversations: [{ id: 'c', title: '测试对话' }],
  tasks: [{ id: 't', conversationId: 'c', status: 'succeeded', snapshot }],
  messages: [{ id: 'reply', conversationId: 'c', taskId: 't', role: 'assistant' }],
  projects: ['a', 'b'].map(id => ({ id, name: id, conversationId: 'project-' + id })),
  assets: ['a', 'b', 'b2'].map(id => ({ id, fileName: id + '.png', projectId: id[0], kind: 'generated', favorite: id === 'b' })),
};
const network = [], exportsSeen = [], unexpected = [], checks = [];
async function run() {
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_, reply) => { network.push('blocked'); reply({ cancel: true }); });
  ipcMain.handle('workbench:invoke', (_, method, payload) => {
    if (method === 'state.get') return { ok: true, data: state };
    if (method === 'task.reuse') return { ok: true, data: { ...snapshot, conversationId: 'c' } };
    if (method === 'asset.exportMany') { exportsSeen.push(payload.ids); return { ok: true, data: { canceled: true } }; }
    unexpected.push(method);
    return { ok: false, error: 'Unexpected IPC' };
  });
  for (const [width, height] of [[1440, 960], [900, 680]]) {
    model.modelId = 'image';
    const win = new BrowserWindow({ width, height, show: false, webPreferences: {
      preload: path.resolve(__dirname, '../app/preload.cjs'), sandbox: true, nodeIntegration: false, contextIsolation: true, backgroundThrottling: false,
    } });
    const evaluate = code => win.webContents.executeJavaScript(code);
    const wait = async expression => {
      const deadline = Date.now() + 6000;
      while (!(await evaluate('Boolean(' + expression + ')'))) {
        if (Date.now() > deadline) throw new Error('Not ready: ' + expression);
        await new Promise(resolve => setTimeout(resolve, 30));
      }
    };
    const click = selector => evaluate(`(() => { const node=document.querySelector(${JSON.stringify(selector)}); if (!node?.getClientRects().length || node.disabled) throw Error('Button missing, hidden or disabled: '+${JSON.stringify(selector)}); node.click(); })()`);
    const scope = id => evaluate(`(() => { const node=$('gallery-project'); node.value='${id}'; node.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    const check = async (condition, label) => { assert.ok(await evaluate(condition), label); checks.push(width + ': ' + label); };
    await win.loadFile(path.resolve(__dirname, '../app/renderer/index.html'));
    await wait('data.tasks.length === 1');
    await click('[data-view=gallery]');
    await scope('a'); await click('#select-all-assets'); await scope('b');
    await check("$('export-selected-button').disabled && $('gallery-selection-count').innerText.includes('0')", 'project change drops hidden selection');
    await click('#select-all-assets'); await click('[data-view=favorites]');
    await check("$('gallery-selection-count').innerText.includes('1')", 'favorites excludes nonfavorites');
    await click('#export-selected-button');
    await click('[data-view=history]'); await click('#history-list [data-conversation=c]'); await click('[data-reuse-task=t]');
    await wait("$('send-label').textContent==='核对参数'");
    await check("['4 → 2','1536x1024 → 1024x1024','high → 默认'].every(diff=>$('configuration-notice').innerText.includes(diff))", 'all three differences visible');
    await evaluate("$('prompt').dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true,cancelable:true}))");
    await check("$('confirm-dialog').open && $('confirm-message').innerText.includes('4 → 2')", 'Enter opens review only');
    await click('#confirm-cancel'); await click('#send-button'); await click('#confirm-ok');
    await check("$('send-label').innerText==='开始生成' && !$('send-button').disabled && $('prompt').value==='山水'", 'confirm retains draft and requires separate send');
    model.modelId = 'replacement';
    await evaluate('refresh()');
    await check("$('send-label').innerText==='核对参数' && $('configuration-notice').innerText.includes('image → replacement')", 'configuration refresh invalidates approval');
    await click('#send-button');
    await check("$('confirm-dialog').open && $('confirm-ok').getBoundingClientRect().bottom<=innerHeight", 'review controls fit');
    await click('#confirm-cancel');
    win.destroy();
  }
  assert.deepEqual(exportsSeen, [['b'], ['b']]);
  assert.deepEqual(unexpected, []);
  assert.deepEqual(network, []);
  console.log(JSON.stringify({ electron: process.versions.electron, checks, exportsSeen, unexpected, network }));
}
app.on('window-all-closed', () => {});
app.whenReady().then(run).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
