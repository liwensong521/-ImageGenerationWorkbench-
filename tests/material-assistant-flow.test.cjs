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
    if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', scrollTop: 0, querySelector: () => null, querySelectorAll: () => [] });
    return nodes.get(id);
  };
  const context = vm.createContext({ document: { activeElement: null, addEventListener() {} }, crypto: require('node:crypto'), console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch-refinement.js'), 'utf8'), context);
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
  h.input('documentModel', f.image.id);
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

test('new screenshot follows V2 and answering its questions refreshes the same draft in the real renderer', async t => {
  let response;
  const requests = [];
  const f = setup(t, { chat: async input => { requests.push(input); return { text: JSON.stringify(response) }; } });
  f.invoke('model.save', { ...f.chat, vision: true });
  const p = f.project(), h = renderer(f);
  const materials = sourceAssetIds => candidate().items.map(row => ({ id: row.itemId, name: row.name, group: row.group, sourceAssetIds }));
  await h.batch.open(p.id);
  response = { reply: '第一份草稿。', materials: materials([]), plan: candidate({ title: '第一份文档', questions: ['旧截图的背景？'] }) };
  h.input('chatPrompt', '生成图片指令文档'); await h.action('send'); await f.idle(); await h.refresh();
  const first = f.invoke('plan.get', { projectId: p.id });
  await h.action('import-attachments'); const assetId = h.batch.current().attachments[0];
  h.input('attachmentMode', 'new');
  response = { reply: '新截图的第二份草稿。', materials: materials([assetId]), plan: candidate({ title: '新截图文档', commonRequirements: '蓝色游戏风格', questions: ['新截图是否使用透明背景？'] }) };
  h.input('chatPrompt', '根据新截图生成图片指令文档'); await h.action('send'); await f.idle(); await h.refresh();
  const second = f.invoke('plan.get', { projectId: p.id });
  assert.notEqual(second.id, first.id); assert.equal(second.version, 2);
  assert.equal(h.batch.state.batchId, second.materialBatchId);
  assert.equal(h.batch.state.versionId, second.id);
  assert.equal(requests[1].messages.some(message => message.content.includes('旧截图的背景？')), false);
  assert.match(h.markup(), /新截图是否使用透明背景/);
  response = { reply: '已按确认结果更新当前草稿。', plan: candidate({ title: '新截图文档', commonRequirements: '透明背景，金色描边', questions: [] }) };
  h.input('chatPrompt', '确认了这些问题，透明背景，金色描边，重新生成'); await h.action('send'); await f.idle(); await h.refresh();
  const updated = f.invoke('plan.get', { projectId: p.id });
  assert.equal(updated.id, second.id); assert.equal(updated.version, 2);
  assert.equal(f.invoke('plan.list', { projectId: p.id }).length, 2);
  assert.equal(h.batch.state.batchId, second.materialBatchId); assert.equal(h.batch.state.versionId, second.id);
  assert.deepEqual(updated.questions, []); assert.match(h.markup(), /透明背景，金色描边/);
  assert.doesNotMatch(h.markup(), /蓝色游戏风格/);
  assert.deepEqual(f.invoke('plan.get', { projectId: p.id, versionId: first.id }), first);
});
