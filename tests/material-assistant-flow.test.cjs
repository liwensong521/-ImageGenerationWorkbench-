'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');

function renderer(f) {
  const data = f.invoke('state.get'), calls = [], nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', scrollTop: 0, close() {}, querySelector: () => null, querySelectorAll: () => [] });
    return nodes.get(id);
  };
  const context = vm.createContext({ document: { activeElement: null, addEventListener() {} }, crypto: require('node:crypto'), console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch-workspace.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch.js'), 'utf8'), context);
  let batch;
  const refresh = async () => { Object.assign(data, f.invoke('state.get')); batch.reconcile(); batch.render(); };
  batch = context.createBatchUI({ $, data, ui: { view: 'batch', acceptedTasks: new Map() }, refresh,
    api: async (method, payload) => { calls.push({ method, payload }); return f.invoke(method, payload); },
    showView() {}, toast() {}, confirmAction: async () => true, renderTask: () => '', formatTime: value => value || '',
    safeAssetUrl: asset => asset?.url || '', escapeHtml: value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
  });
  return { batch, data, calls, refresh, markup: () => $('batch-content').innerHTML,
    input: (key, value) => batch.input({ dataset: { batchField: key }, value }),
    action: (batchAction, extra = {}) => batch.click({ batchAction, ...extra }) };
}

test('real material assistant persists screenshot direct plan, mixed edits, explicit handoff and frozen batch snapshot', async t => {
  let response, imageCalls = 0;
  const chatCalls = [];
  const f = setup(t, {
    chat: async input => { chatCalls.push(input); return { text: JSON.stringify(response) }; },
    generate: async () => { imageCalls++; return { images: [{ bytes: PNG }] }; },
  });
  f.invoke('model.save', { ...f.chat, vision: true });
  const p = f.project(), h = renderer(f);
  await h.batch.open(p.id);
  await h.action('import-attachments'); const assetId = h.batch.current().attachments[0];
  response = { reply: '已识别并整理重绘指令。', materials: candidate().items.map(i => ({ id: i.itemId, name: i.name, group: i.group, description: i.scene, sourceAssetIds: [assetId] })), plan: candidate() };
  h.input('chatPrompt', '根据这张截图直接生成图片提示词'); await h.action('send'); await f.idle(); await h.refresh();
  let state = f.invoke('state.get'), current = state.projects.find(row => row.id === p.id);
  assert.equal(chatCalls.length, 1); assert.equal(state.planVersions.length, 1); assert.ok(current.draftVersionId);
  assert.equal(current.materialsConfirmedRevision, null);
  assert.deepEqual(state.messages.find(m => m.role === 'user').assetIds, [assetId]);
  assert.ok(state.messages.find(m => m.role === 'assistant').planVersionId);
  assert.match(h.markup(), /class="chat-results"/);
  assert.match(h.markup(), /class="material-document-panel"/);
  assert.doesNotMatch(h.markup(), /confirm-materials|class="material-current-card"/);
  assert.equal(imageCalls, 0);

  const revisedPlan = candidate({ title: '紫色晶石', commonRequirements: '紫金游戏风格，透明背景', expectedCount: 1,
    items: [{ ...candidate().items[1], itemId: 'detail', number: 1, name: '晶石', scene: '紫色晶石', finalPrompt: '紫色晶石，重新设计棱面' }] });
  response = { reply: '已移除封面并修改晶石，重绘指令已整理。', materials: [{ id: 'detail', name: '晶石', group: '介绍', description: '紫色晶石', sourceAssetIds: [assetId] }], plan: revisedPlan };
  h.input('chatPrompt', '封面不要，细节改为紫色晶石，整理成重绘指令'); await h.action('send'); await f.idle(); await h.refresh();
  state = f.invoke('state.get'); current = state.projects.find(row => row.id === p.id);
  const v2 = state.planVersions.find(v => v.id === current.draftVersionId);
  assert.equal(chatCalls.length, 2); assert.equal(state.planVersions.length, 2); assert.equal(current.materials.length, 1);
  assert.match(v2.items[0].finalPrompt, /紫色晶石/); assert.equal(v2.materialsRevision, current.materialsRevision);
  await h.action('results-tab', { tab: 'materials' });
  assert.equal((h.markup().match(/class="material-row"/g) || []).length, 1);
  assert.match(h.markup(), /class="chat-results"/);
  await h.action('results-tab', { tab: 'document' });
  h.input('imageModel', f.image.id);
  const beforeHandoff = h.calls.length;
  await h.action('confirm');
  assert.deepEqual(h.calls.slice(beforeHandoff).map(c => c.method), ['plan.confirm']);
  assert.equal(h.batch.state.tab, 'run'); assert.equal(h.batch.current().runVersionId, v2.id);
  assert.equal(imageCalls, 0); assert.equal(f.invoke('state.get').batchRuns.length, 0);

  await h.action('pick-directory'); await h.action('prepare');
  const prepared = h.batch.current().prepared; assert.ok(prepared);
  const authorization = { outputDirectory: h.batch.current().directory, outputAuthorizationId: h.batch.current().authorizationId };
  const later = f.invoke('plan.update', { projectId: p.id, versionId: v2.id, commonRequirements: '后来改成红色' });
  await h.refresh();
  assert.equal(h.batch.current().runVersionId, v2.id); assert.equal(h.batch.current().prepared, prepared);
  assert.notEqual(later.id, v2.id); assert.equal(imageCalls, 0);
  // Starting is a distinct explicit action and freezes the handed-off version, not the later draft.
  const run = await f.invoke('batch.start', { projectId: p.id, versionId: v2.id, modelBindingId: f.image.id, batchSize: 4, mode: 'batch', ...authorization, requestId: 'flow-explicit-start' });
  await f.idle();
  const settled = f.invoke('state.get').batchRuns.find(r => r.id === run.id);
  assert.equal(settled.planVersionId, v2.id); assert.equal(imageCalls, 1);
  const imageTask = f.invoke('state.get').tasks.find(task => task.purpose === 'batch');
  assert.match(imageTask.snapshot.prompt, /紫色晶石/); assert.doesNotMatch(imageTask.snapshot.prompt, /后来改成红色/);
});

for (const action of ['save-summary', 'import-reference']) test(`real history count survives ${action} from a draft opened before the material reply and remains backupable`, async t => {
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  let chatCalls = 0;
  const f = setup(t, { chat: async () => {
    chatCalls++;
    return { text: JSON.stringify({ reply: '已列出晶石', materials: [{ id: 'gem', name: '晶石', description: '透明独立素材', group: '图标', selected: true }] }) };
  }, generate: async () => { throw Error('This flow must never generate images'); } });
  const p = f.invoke('project.create', {}), h = renderer(f); await h.batch.open(p.id);
  assert.equal(h.batch.current().expectedCount, '');
  h.input('chatPrompt', '列出一个晶石'); await h.action('send'); await f.idle(); await h.refresh();
  const before = f.invoke('state.get').projects.find(row => row.id === p.id);
  assert.equal(before.expectedCount, 1); assert.equal(before.materials.filter(m => m.selected !== false).length, 1);
  if (action === 'save-summary') h.input('summary', '共享需求改为透明背景');
  await h.action(action);
  const destination = path.join(f.outputDirectory, action + '-history-backup');
  await createBackup({ store: f.store(), destination });
  await restoreBackup({ store: f.store(), source: destination });
  f.reopen();
  const after = f.invoke('state.get').projects.find(row => row.id === p.id);
  assert.equal(after.expectedCount, 1); assert.equal(after.materialBatches[0].expectedCount, 1);
  assert.equal(after.materialsRevision, before.materialsRevision); assert.equal(after.activeMaterialListId, before.activeMaterialListId);
  assert.deepEqual(after.materials, before.materials); assert.equal(chatCalls, 1);
  if (action === 'save-summary') assert.equal(after.summary, '共享需求改为透明背景');
  else assert.equal(after.referenceAssetIds.length, 1);
});

test('history UI uses real service for two replies, old list, local document, deletion and restart', async t => {
  let chatCalls = 0;
  const f = setup(t, { chat: async () => {
    chatCalls++;
    return { text: JSON.stringify({ reply: '清单 ' + chatCalls, materials: [{ id: 'gem', name: chatCalls === 1 ? '蓝色晶石' : '紫色晶石', description: '透明独立素材', group: '图标', selected: true }] }) };
  }, generate: async () => { throw Error('This flow must never generate images'); } });
  const p = f.project(), batchId = p.activeBatchId, h = renderer(f); await h.batch.open(p.id);
  h.input('chatPrompt', '列出素材'); await h.action('send'); await f.idle(); await h.refresh();
  h.input('chatPrompt', '晶石改成紫色'); await h.action('send'); await f.idle(); await h.refresh();
  const before = f.invoke('state.get').projects.find(row => row.id === p.id), lists = before.materialBatches.find(b => b.id === batchId).materialLists;
  assert.equal(lists.length, 2); await h.input('materialListId', lists[0].id);
  assert.equal(h.data.projects.find(row => row.id === p.id).materials[0].name, '蓝色晶石');
  await h.action('results-tab', { tab: 'document' }); await h.action('new-document');
  const localId = h.batch.state.versionId, local = h.data.planVersions.find(v => v.id === localId);
  assert.ok(local); assert.equal(local.materialListId, lists[0].id); assert.equal(local.items[0].finalPrompt, ''); assert.equal(chatCalls, 2);
  h.input('commonRequirements', '统一透明背景');
  h.batch.input({ dataset: { batchItem: 'gem', itemField: 'finalPrompt' }, value: '蓝色晶石，透明背景' });
  await h.action('save-document'); const savedId = h.batch.state.versionId; assert.notEqual(savedId, localId);
  await h.action('delete-document'); assert.equal(h.data.planVersions.find(v => v.id === savedId).deletedAt != null, true);
  assert.equal(h.batch.current().documents.has(savedId), false);
  await h.action('delete-batch'); assert.notEqual(h.batch.state.batchId, batchId);
  f.reopen(); const restarted = renderer(f); await restarted.batch.open(p.id);
  const persisted = f.invoke('state.get'), root = persisted.projects.find(row => row.id === p.id), removed = root.materialBatches.find(b => b.id === batchId);
  assert.ok(removed.deletedAt); assert.equal(removed.materialLists.length, 2); assert.ok(persisted.planVersions.find(v => v.id === savedId).deletedAt);
  assert.equal(root.materialBatches.filter(b => !b.deletedAt).length, 1); assert.equal(chatCalls, 2); assert.equal(persisted.batchRuns.length, 0);
  assert.doesNotMatch(restarted.markup(), /蓝色晶石/);
});
