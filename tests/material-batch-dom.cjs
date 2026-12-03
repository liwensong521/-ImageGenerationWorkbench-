'use strict';
// UI-only Chromium checks. Isolated BrowserWindow and IPC fixtures, no provider calls.
if (!process.versions.electron) {
  // Remove Chromium's profile only after the child process releases its file locks.
  const fs = require('node:fs'), path = require('node:path');
  const profile = fs.mkdtempSync(path.join(__dirname, '.material-ui-'));
  const env = { ...process.env, MATERIAL_BATCH_UI_PROFILE: profile };
  delete env.ELECTRON_RUN_AS_NODE;
  try {
    const child = require('node:child_process').spawnSync(require('electron'), ['--no-sandbox', __filename], { env, stdio: 'inherit', windowsHide: true, timeout: 30000 });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); }
} else if (process.type === 'renderer') {
  const { contextBridge, ipcRenderer } = require('electron');
  contextBridge.exposeInMainWorld('workbench', { invoke: (method, payload) => ipcRenderer.invoke('ui-test', method, payload), subscribe: () => () => {} });
} else {
  const { app, BrowserWindow, ipcMain, protocol } = require('electron');
  const fs = require('node:fs');
  const path = require('node:path');
  const assert = require('node:assert/strict');
  const profile = process.env.MATERIAL_BATCH_UI_PROFILE;
  if (!profile) throw Error('Run this UI check with Node so its parent can clean up Chromium after exit.');
  app.disableHardwareAcceleration();
  app.setPath('userData', profile);
  protocol.registerSchemesAsPrivileged([{ scheme: 'asset', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
  const materials = Array.from({ length: 40 }, (_, n) => ({ id: 'i' + n, name: ['头像边框', '技能宝石', '功法卡片'][n % 3] + n, description: '清晰轮廓，保留透明留白区域，匹配整套界面视觉。', group: n % 2 ? '界面素材' : '物品图标', selected: true }));
  const items = materials.map((m, n) => ({ itemId: m.id, name: m.name, number: n + 1, group: m.group, finalPrompt: 'A delicate jade game icon with gold borders, transparent background. '.repeat(10), scene: m.description, size: '1024x1024', count: 1, referenceAssetIds: [] }));
  const b1 = { id: 'b1', number: 1, name: '角色界面', materials, materialsRevision: 1, draftVersionId: 'v1', confirmedVersionId: 'v1', resultSelections: Object.fromEntries(items.slice(0, 20).map(i => [i.itemId, { type: 'generated', outputId: 'o' + i.itemId }])), outputChoices: {}, referenceAssetIds: [] };
  const b2 = { ...b1, id: 'b2', number: 2, name: '功法界面', materials: [], draftVersionId: null, confirmedVersionId: null, resultSelections: {} };
  const project = { ...b1, id: 'p', name: '仙侠游戏素材', conversationId: 'c', activeBatchId: 'b1', materialBatches: [b1, b2] };
  const now = new Date().toISOString();
  const state = { projects: [project], providers: [{ id: 'provider', name: '测试渠道', enabled: true }], models: [{ id: 'chat', providerId: 'provider', name: '视觉模型', enabled: true, kind: 'chat', vision: true }, { id: 'image', providerId: 'provider', name: '图片模型', enabled: true, kind: 'image', sizes: ['1024x1024'], qualities: ['hd'] }], conversations: [], tasks: [], documents: [], settings: {}, planVersions: [{ id: 'v1', projectId: 'p', materialBatchId: 'b1', version: 1, title: '角色界面素材图片指令', items, expectedCount: 40, commonRequirements: '保持金色与青玉统一风格', confirmedAt: now, confirmedModelBindingId: 'image' }], messages: Array.from({ length: 30 }, (_, n) => ({ id: 'msg' + n, conversationId: 'c', materialBatchId: 'b1', role: n % 2 ? 'assistant' : 'user', content: n % 2 ? '已整理当前素材需求。你可以在右侧选择需要的图片并生成指令。' : '先整理这一张截图里的界面元素，保持整体风格。' })), assets: items.slice(0, 20).map(i => ({ id: 'a' + i.itemId, url: 'asset://local/a' + i.itemId, createdAt: now })), batchOutputs: items.slice(0, 20).map(i => ({ id: 'o' + i.itemId, projectId: 'p', materialBatchId: 'b1', itemId: i.itemId, runId: 'r1', assetId: 'a' + i.itemId, generationStatus: 'succeeded', saveStatus: 'saved' })), batchRuns: [{ id: 'r1', projectId: 'p', materialBatchId: 'b1', status: 'completed', items, createdAt: now, modelBindingId: 'image' }] };
  state.assets.push({ id: 'candidate-image', url: 'asset://local/candidate-image' });
  state.batchOutputs.push({ ...state.batchOutputs[0], id: 'candidate-output', assetId: 'candidate-image', snapshot: { prompt: 'Updated gold frame', planVersion: 2 } });
  const calls = [];
  ipcMain.handle('ui-test', (_event, method, payload) => {
    calls.push({ method, payload });
    if (method === 'state.get') return { ok: true, data: state };
    if (method === 'project.update') return { ok: true, data: project };
    if (method === 'project.batch.select') { project.activeBatchId = payload.batchId; return { ok: true, data: project }; }
    if (method === 'project.materials.update') { assert.equal(payload.materialBatchId, 'b1'); b1.materials = b1.materials.map(m => ({ ...m, selected: payload.selectedIds.includes(m.id) })); b1.materialsRevision++; return { ok: true, data: { ...project, ...b1, id: 'p', name: project.name } }; }
    if (method === 'batch.output.choose') { b1.outputChoices[payload.outputId] = payload.action; if (payload.action === 'adopt') b1.resultSelections[payload.itemId] = { type: 'generated', outputId: payload.outputId }; return { ok: true, data: { projectId: 'p', materialBatchId: 'b1', items: [{ itemId: payload.itemId, currentOutputId: b1.resultSelections[payload.itemId].outputId, source: b1.resultSelections[payload.itemId], history: [{ id: payload.outputId, choice: payload.action }] }] } }; }
    if (method === 'asset.exportMany') return { ok: true, data: { saved: true } };
    throw Error('Unexpected UI IPC ' + method);
  });
  const watchdog = setTimeout(() => { console.error('UI DOM watchdog: Electron did not finish within 25s'); app.exit(1); }, 25000);
  app.whenReady().then(async () => {
    console.log('UI DOM Electron ready');
    protocol.handle('asset', () => new Response('<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><rect x="36" y="36" width="184" height="184" rx="42" fill="#b5ddcc" stroke="#b99650" stroke-width="12"/><path d="M128 60 180 128 128 196 76 128Z" fill="#5a9a90" stroke="#f2dfad" stroke-width="6"/></svg>', { headers: { 'content-type': 'image/svg+xml' } }));
    const win = new BrowserWindow({ width: 1360, height: 900, show: false, webPreferences: { preload: __filename, contextIsolation: true, sandbox: false, offscreen: true, backgroundThrottling: false } });
    const run = expression => win.webContents.executeJavaScript(expression, true);
    const paint = () => run('new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))');
    const click = selector => run(`document.querySelector(${JSON.stringify(selector)}).click()`);
    const checks = [];
    const check = async (expression, label) => { const result = await run(expression); assert.ok(result, label); checks.push(label); console.log('PASS ' + label); };
    const output = path.resolve('.superpowers/sdd/2026-12-03-material-batches');
    const screenshot = async name => { await paint(); fs.writeFileSync(path.join(output, name + '.png'), (await win.webContents.capturePage()).toPNG()); };
    const visible = selector => `(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return r.height > 0 && r.top >= 0 && r.bottom <= innerHeight && r.left >= 0 && r.right <= innerWidth; })()`;
    try {
      await win.loadFile(path.resolve('app/renderer/index.html'));
      await run('refresh()'); await check('document.getElementById("fatal-error").hidden', 'renderer starts through isolated test bridge'); await run('batchUI.open("p")');
      await click('[data-batch-action="results-tab"][data-tab="materials"]'); await paint();
      await check('!document.querySelector("#batch-messages .material-current-card") && document.querySelector(".chat-results .material-current-card")', 'material card is outside chat');
      await check('document.querySelector(".material-list").scrollHeight > document.querySelector(".material-list").clientHeight', 'long material list scrolls independently');
      await check(visible('[data-batch-action="send"]'), 'wide composer send remains visible');
      await check(visible('.materials-footer'), 'wide material footer remains visible');
      await check('document.querySelector(".sidebar").getBoundingClientRect().width === 64', 'batch workspace has accessible narrow navigation');
      await screenshot('task-2-ui-materials-wide');
      await run('document.querySelector(".material-list").scrollTop = 300; document.querySelector("[data-batch-material=i0]").click()');
      await check('document.querySelector(".material-list").scrollTop === 300', 'checkbox input preserves material list scroll');
      await click('[data-batch-action="save-materials"]'); await paint();
      assert.ok(calls.some(c => c.method === 'project.materials.update' && !c.payload.selectedIds.includes('i0')), 'DOM checkbox/save reaches scoped IPC'); checks.push('DOM checkbox/save reaches scoped IPC');
      await click('[data-batch-action="tab"][data-tab="run"]'); await paint();
      await check('document.querySelectorAll("[data-batch-select]:checked").length === 20 && !document.querySelector("[data-batch-select=i0]").checked', 'first result view selects only ungenerated items');
      await click('[data-batch-action="clear-selection"]');
      await run('document.querySelector("[data-batch-select=i0]").click()');
      await click('[data-batch-action="export-selected"]'); await paint();
      assert.deepEqual(calls.find(c => c.method === 'asset.exportMany').payload.ids, ['ai0']); checks.push('DOM selection exports only adopted image ID');
      await check(visible('.batch-selection-bar'), 'wide image actions remain visible');
      await check('document.querySelector(".batch-result-grid").children.length === 40', 'image workspace renders all current batch cards');
      await screenshot('task-2-ui-results-wide');
      await click('[data-batch-action="result-detail"][data-item-id="i0"]'); await paint();
      await click('[data-batch-action="compare"]'); await paint();
      await check('document.getElementById("batch-compare-dialog").open && document.querySelectorAll(".batch-compare-pair img").length === 2', 'DOM detail opens paired original/new comparison');
      await screenshot('task-2-ui-compare');
      await click('[data-batch-action="choose-output"][data-choice="keep"]'); await paint();
      assert.equal(calls.find(c => c.method === 'batch.output.choose').payload.outputId, 'candidate-output'); checks.push('DOM keep action targets exact candidate output');
      await click('[data-batch-action="close-compare"]');
      await click('.batch-output-history summary');
      await click('.batch-output-history [data-batch-action="choose-output"][data-output-id="candidate-output"]'); await paint();
      assert.equal(calls.filter(c => c.method === 'batch.output.choose').at(-1).payload.action, 'adopt');
      await check('document.querySelector(".batch-detail-image img").src.endsWith("candidate-image")', 'kept result can be adopted from visible image history');
      await click('.batch-output-history summary');
      await click('.batch-output-history [data-batch-action="choose-output"][data-output-id="oi0"]'); await paint();
      assert.equal(calls.filter(c => c.method === 'batch.output.choose').at(-1).payload.outputId, 'oi0');
      await check('document.querySelector(".batch-detail-image img").src.endsWith("ai0")', 'previously adopted image can be restored from history');
      await click('[data-batch-action="run-settings"]');
      await run('batchUI.current().runPanelOpen = false; batchUI.render()'); win.setContentSize(900, 680); await paint();
      await check('document.documentElement.scrollWidth <= innerWidth', '900px results have no horizontal overflow');
      await check(visible('.batch-selection-bar'), '900x680 image actions remain visible');
      await screenshot('task-2-ui-results-narrow');
      await click('[data-batch-action="toggle-run-panel"]'); await paint();
      await check(visible('[data-batch-field="imageModel"]'), 'narrow settings panel is reachable');
      await click('[data-batch-action="tab"][data-tab="plan"]'); await paint();
      await check(visible('[data-batch-action="send"]'), '900x680 composer send remains visible');
      await click('[data-batch-action="mobile-results"]'); await paint();
      await check(visible('.materials-footer'), 'narrow material panel has fixed actions');
      await check('document.documentElement.scrollWidth <= innerWidth', '900px materials have no horizontal overflow');
      await screenshot('task-2-ui-materials-narrow');
      await click('[data-batch-action="results-tab"][data-tab="document"]'); await paint();
      await check(visible('[data-batch-action="confirm"]'), 'long instruction document keeps handoff actions visible');
      await screenshot('task-2-ui-document-narrow');
      await click('[data-view="settings"]'); await paint();
      await check('document.querySelector(".sidebar").getBoundingClientRect().width > 64', 'other pages restore full navigation');
      console.log(JSON.stringify({ passed: checks.length, checks }, null, 2));
    } catch (error) { console.error(error); await screenshot('task-2-ui-failure'); process.exitCode = 1; }
    finally { clearTimeout(watchdog); win.destroy(); app.exit(process.exitCode || 0); }
  }).catch(error => { console.error(error); app.exit(1); });
}
