'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const copy = value => JSON.parse(JSON.stringify(value));
const item = (id, name) => ({ itemId: id, name, number: 1, group: '界面', scene: name, finalPrompt: name + ' prompt', size: '1024x1024', count: 1, referenceAssetIds: [] });
function fixture() {
  const batches = ['b1', 'b2'].map((id, n) => ({ id, number: n + 1, name: n ? '功法界面' : '角色界面', materials: [{ id: 'i' + (n + 1), name: n ? '功法卡' : '头像框', description: '独立透明素材', group: '界面', selected: true }], materialsRevision: 1, draftVersionId: 'v' + (n + 1), confirmedVersionId: 'v' + (n + 1), referenceAssetIds: [], resultSelections: {}, outputChoices: {} }));
  batches[0].resultSelections.i1 = { outputId: 'old', type: 'generated' }; batches[0].outputChoices.old = 'adopt';
  const project = { id: 'p', name: '素材项目', conversationId: 'c', materialBatches: batches, activeBatchId: 'b1', ...copy(batches[0]) }; project.id = 'p'; project.name = '素材项目';
  return { projects: [project], planVersions: batches.map((b, n) => ({ id: b.draftVersionId, projectId: 'p', materialBatchId: b.id, version: n + 1, title: b.name + '指令', expectedCount: 1, commonRequirements: '统一风格', confirmedAt: 'now', confirmedModelBindingId: 'image', items: [item('i' + (n + 1), b.materials[0].name)], questions: [] })),
    batchRuns: [{ id: 'r1', projectId: 'p', materialBatchId: 'b1', planVersionId: 'v1', planVersion: 1, modelBindingId: 'image', status: 'completed', items: [item('i1', '头像框')] }],
    batchOutputs: [{ id: 'old', projectId: 'p', materialBatchId: 'b1', runId: 'r1', itemId: 'i1', assetId: 'a1', generationStatus: 'succeeded', saveStatus: 'saved' }, { id: 'candidate', projectId: 'p', materialBatchId: 'b1', runId: 'r1', itemId: 'i1', assetId: 'a2', generationStatus: 'succeeded', saveStatus: 'saved' }],
    messages: [{ conversationId: 'c', materialBatchId: 'b1', role: 'user', content: 'FIRST BATCH ONLY' }, { conversationId: 'c', materialBatchId: 'b2', role: 'user', content: 'SECOND BATCH ONLY' }], tasks: [], assets: [{ id: 'a1', url: 'asset://local/a1' }, { id: 'a2', url: 'asset://local/a2' }], documents: [], providers: [{ id: 'provider', enabled: true, name: '供应商' }], models: [{ id: 'vision', kind: 'chat', vision: true, enabled: true, providerId: 'provider', name: '视觉' }, { id: 'image', kind: 'image', sizes: ['1024x1024'], qualities: ['hd'], enabled: true, providerId: 'provider', name: '图片' }], settings: {} };
}
function harness(invoke, state = fixture(), confirm = async () => true) {
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, scrollTop: 0, open: false, showModal() { this.open = true; }, close() { this.open = false; }, querySelector: () => null, querySelectorAll: () => [], focus() {} }); return nodes.get(id); };
  const calls = [], notices = [], ui = { view: 'batch', acceptedTasks: new Map() }; let seq = 0;
  const context = vm.createContext({ document: { activeElement: null, addEventListener() {} }, crypto: { randomUUID: () => 'request-' + ++seq }, console });
  for (const file of ['batch-refinement.js', 'batch-workspace.js', 'batch.js']) { const p = path.join(__dirname, '../app/renderer', file); if (fs.existsSync(p)) vm.runInContext(fs.readFileSync(p, 'utf8'), context); }
  const api = async (method, payload = {}) => {
    calls.push({ method, payload: copy(payload) });
    if (invoke) { const result = await invoke(method, payload, state); if (result !== undefined) return result; }
    if (method === 'project.functionBatch.select') { const p = state.projects[0], f = p.functionBatches.find(f => f.id === payload.functionBatchId); return { ...p, activeFunctionBatchId: f.id, activeBatchId: f.activeMaterialBatchId }; }
    if (method === 'project.batch.select') { const p = state.projects[0], b = p.materialBatches.find(b => b.id === payload.batchId); const functions = p.functionBatches?.map(f => f.id === b.functionBatchId ? { ...f, activeMaterialBatchId: b.id } : f); return { ...p, ...copy(b), id: p.id, name: p.name, activeBatchId: b.id, ...(functions ? { functionBatches: functions, activeFunctionBatchId: b.functionBatchId } : {}) }; }
    if (method === 'project.update') return state.projects[0];
    if (method === 'batch.pickDirectory') return { directory: 'chosen', authorizationId: 'grant' };
    if (method === 'batch.review') {
      const task = state.tasks.find(t => t.id === payload.refinementTaskId);
      const suggestion = state.messages.find(m => m.taskId === task?.id && m.role === 'assistant')?.refinement;
      return { versionId: payload.versionId, materialBatchId: payload.materialBatchId, requestCount: payload.itemIds.length,
        modelLabel: '图片', outputDirectory: payload.outputDirectory, previewKey: 'displayed-review',
        items: state.planVersions.find(v => v.id === payload.versionId).items.map(i => ({ ...i,
          selected: payload.itemIds.includes(i.itemId), finalPrompt: payload.manualPrompts?.find(row => row.itemId === i.itemId)?.finalPrompt ?? (suggestion?.itemId === i.itemId ? suggestion.finalPrompt : i.finalPrompt) })) };
    }
    if (method === 'batch.prepare') return { materialBatchId: payload.materialBatchId, versionId: payload.versionId, items: state.planVersions.find(v => v.id === payload.versionId).items.map(i => ({ ...i, selectedByDefault: payload.materialBatchId === 'b2', reusable: payload.materialBatchId === 'b1', currentOutputId: payload.materialBatchId === 'b1' ? 'old' : null })) };
    throw Error('Unexpected IPC ' + method);
  };
  const batch = context.createBatchUI({ $, data: state, ui, api, refresh: async () => { batch.reconcile(); batch.render(); }, showView: view => { ui.view = view; }, escapeHtml: esc, toast: text => notices.push(text), confirmAction: confirm, renderTask: () => '', safeAssetUrl: a => a?.missing ? '' : a?.url || '', formatTime: t => t || '' });
  return { batch, $, calls, notices, state, action: (action, extra = {}) => batch.click({ batchAction: action, ...extra }), input: (key, value) => batch.input({ dataset: { batchField: key }, value }), check: (key, id, checked) => batch.input({ dataset: { [key]: id }, checked }), markup: () => $('batch-content').innerHTML };
}

function groupedFixture() {
  const state = fixture(), p = state.projects[0];
  p.functionBatches = [{ id: 'f1', number: 1, name: '批次 1', activeMaterialBatchId: 'b1' }, { id: 'f2', number: 2, name: '批次 2', activeMaterialBatchId: 'b3' }];
  p.activeFunctionBatchId = 'f1';
  p.materialBatches.forEach(b => { b.functionBatchId = 'f1'; });
  p.materialBatches.push({ ...copy(p.materialBatches[0]), id: 'b3', number: 1, name: 'V1', functionBatchId: 'f2', materials: [], draftVersionId: null, confirmedVersionId: null });
  state.messages.push({ conversationId: 'c', functionBatchId: 'f2', materialBatchId: 'b3', role: 'user', content: 'OTHER FUNCTION ONLY' });
  return state;
}

test('material picker is shown only in current materials, not document or generation views', async () => {
  const h = harness(); await h.batch.open('p');
  await h.action('results-tab', { tab: 'document' });
  assert.doesNotMatch(h.markup(), /data-batch-field="materialBatchId"|data-batch-action="delete-material-list"/);
  await h.action('results-tab', { tab: 'materials' });
  assert.match(h.markup(), /data-batch-field="materialBatchId"/);
  await h.action('tab', { tab: 'run' });
  assert.doesNotMatch(h.markup(), /data-batch-field="materialBatchId"|data-batch-action="delete-material-list"/);
});

test('document delete cancels safely, falls back and clears the final version without losing images', async () => {
  const state = fixture();
  state.planVersions.push({ ...copy(state.planVersions[0]), id: 'v3', version: 3, confirmedAt: null });
  state.projects[0].materialBatches[0].draftVersionId = 'v3';
  let approve = false;
  const h = harness((method, payload, data) => {
    if (method !== 'plan.delete') return;
    const p = copy(data.projects[0]), b = p.materialBatches.find(b => b.id === payload.materialBatchId);
    const remaining = data.planVersions.filter(v => v.materialBatchId === b.id && v.id !== payload.versionId && !v.deletedAt).sort((a, b) => b.version - a.version);
    b.draftVersionId = remaining[0]?.id || null; b.confirmedVersionId = remaining.find(v => v.confirmedAt)?.id || null;
    return p;
  }, state, async () => approve);
  await h.batch.open('p'); await h.action('results-tab', { tab: 'document' });
  assert.match(h.markup(), /data-batch-action="delete-document"/);
  await h.action('delete-document'); assert.equal(h.calls.some(c => c.method === 'plan.delete'), false);
  approve = true; await h.action('delete-document');
  assert.deepEqual(h.calls.find(c => c.method === 'plan.delete').payload, { projectId: 'p', materialBatchId: 'b1', versionId: 'v3', confirm: true });
  assert.equal(h.batch.state.versionId, 'v1'); assert.doesNotMatch(h.markup(), /value="v3"/);
  assert.match(h.markup(), /data-batch-action="delete-document"/);
  h.batch.current().prepared = { versionId: 'v1' };
  await h.action('delete-document');
  assert.equal(h.batch.current().runVersionId, ''); assert.equal(h.batch.current().prepared, null); assert.equal(h.batch.current().resultVersionId, '');
  assert.doesNotMatch(h.markup(), /data-batch-action="delete-document"|data-batch-field="versionId"/);
  assert.equal(state.batchOutputs.length, 2);
  await h.action('open-document', { versionId: 'v1' });
  assert.notEqual(h.batch.state.versionId, 'v1');
  await h.action('select-batch', { batchId: 'b2' });
  assert.match(h.markup(), /value="v2"/);
});

test('function navigation lists conversations while material picker switches lists within the same chat', async () => {
  const h = harness(undefined, groupedFixture()); await h.batch.open('p'); await h.action('results-tab', { tab: 'materials' });
  assert.match(h.$('material-batch-tabs').innerHTML, /功能批次/);
  assert.match(h.$('material-batch-tabs').innerHTML, /data-function-batch-id="f2"/);
  assert.match(h.markup(), /data-batch-field="materialBatchId"/);
  assert.match(h.markup(), /FIRST BATCH ONLY/); assert.match(h.markup(), /SECOND BATCH ONLY/); assert.doesNotMatch(h.markup(), /OTHER FUNCTION ONLY/);
  h.input('chatPrompt', '同一对话草稿'); h.batch.current().attachments = ['a1'];
  await h.action('select-batch', { batchId: 'b2' });
  assert.equal(h.batch.current().chatPrompt, '同一对话草稿'); assert.deepEqual([...h.batch.current().attachments], ['a1']);
  assert.match(h.markup(), /FIRST BATCH ONLY/); assert.match(h.markup(), /SECOND BATCH ONLY/);
  assert.equal(h.batch.current().materialSelected.has('i1'), false);
  await h.action('select-function-batch', { functionBatchId: 'f2' });
  assert.equal(h.batch.current().chatPrompt, ''); assert.match(h.markup(), /OTHER FUNCTION ONLY/); assert.doesNotMatch(h.markup(), /FIRST BATCH ONLY/);
  await h.action('select-function-batch', { functionBatchId: 'f1' });
  assert.equal(h.batch.current().chatPrompt, '同一对话草稿');
});

test('pending shared chat cannot be resent by switching lists while another function remains usable', async () => {
  let accept;
  const h = harness((method, payload) => {
    if (method !== 'project.chat') return;
    if (payload.materialBatchId === 'b1') return new Promise(resolve => { accept = resolve; });
    return { id: 'other-chat', projectId: 'p', materialBatchId: 'b3', functionBatchId: 'f2', requestId: payload.requestId, status: 'succeeded' };
  }, groupedFixture());
  await h.batch.open('p'); h.input('chatPrompt', '同一条共享草稿');
  const pending = h.action('send');
  await h.action('select-batch', { batchId: 'b2' });
  assert.equal(h.batch.current().chatPrompt, '同一条共享草稿');
  assert.match(h.markup(), /data-batch-action="send"[^>]*disabled/);
  await h.action('send'); assert.equal(h.calls.filter(c => c.method === 'project.chat').length, 1);
  await h.action('select-function-batch', { functionBatchId: 'f2' }); h.input('chatPrompt', '独立功能可以发送');
  await h.action('send'); assert.equal(h.calls.filter(c => c.method === 'project.chat').length, 2);
  await h.action('select-function-batch', { functionBatchId: 'f1' });
  accept({ id: 'first-chat', projectId: 'p', materialBatchId: 'b1', functionBatchId: 'f1', requestId: h.calls.find(c => c.method === 'project.chat').payload.requestId, status: 'succeeded' });
  await pending;
  assert.equal(h.batch.state.batchId, 'b2'); assert.equal(h.batch.current().chatPrompt, '');
  assert.equal(h.batch.current().busy, false);
});

test('unknown shared chat retry keeps original request and target list after switching', async () => {
  const h = harness(method => { if (method === 'project.chat') throw Error('lost response'); }, groupedFixture());
  await h.batch.open('p'); h.input('chatPrompt', '同一个未确认请求');
  await h.action('send'); await h.action('select-batch', { batchId: 'b2' }); await h.action('send');
  const sent = h.calls.filter(c => c.method === 'project.chat');
  assert.equal(sent.length, 2); assert.deepEqual(sent[1].payload, sent[0].payload);
  assert.equal(sent[1].payload.materialBatchId, 'b1');
  h.input('chatPrompt', '修改后新意图'); await h.action('send');
  const next = h.calls.filter(c => c.method === 'project.chat').at(-1).payload;
  assert.notEqual(next.requestId, sent[0].payload.requestId); assert.equal(next.materialBatchId, 'b2');
});

test('material deletion requires confirmation, removes only its draft and follows the remaining list', async () => {
  let approve = false;
  const h = harness((method, payload, state) => {
    if (method !== 'project.batch.delete') return;
    const p = copy(state.projects[0]); p.materialBatches = p.materialBatches.map(b => b.id === payload.batchId ? { ...b, deleted: true, deletedAt: "now" } : b); p.activeBatchId = 'b2'; return p;
  }, groupedFixture(), async () => approve);
  await h.batch.open('p'); h.input('chatPrompt', '保留对话草稿'); await h.action('results-tab', { tab: 'materials' });
  assert.match(h.markup(), /data-batch-action="delete-material-list"/);
  await h.action('delete-material-list'); assert.equal(h.calls.some(c => c.method === 'project.batch.delete'), false);
  approve = true; await h.action('delete-material-list');
  assert.deepEqual(h.calls.find(c => c.method === 'project.batch.delete').payload, { projectId: 'p', batchId: 'b1', confirm: true });
  assert.equal(h.batch.state.batchId, 'b2'); assert.equal(h.batch.state.drafts.has('p:b1'), false);
  assert.equal(h.batch.current().chatPrompt, '保留对话草稿');
  assert.match(h.markup(), /FIRST BATCH ONLY/);
});

test('new function batch starts an empty chat and delete affects only that function', async () => {
  const h = harness((method, payload, state) => {
    const p = copy(state.projects[0]);
    if (method === 'project.functionBatch.create') { p.activeFunctionBatchId = 'f2'; p.activeBatchId = 'b3'; return p; }
    if (method === 'project.functionBatch.delete') { p.functionBatches = p.functionBatches.map(f => f.id === payload.functionBatchId ? { ...f, deleted: true } : f); p.materialBatches = p.materialBatches.map(b => b.functionBatchId === payload.functionBatchId ? { ...b, deleted: true } : b); p.activeFunctionBatchId = 'f1'; p.activeBatchId = 'b1'; return p; }
  }, groupedFixture());
  await h.batch.open('p'); h.input('chatPrompt', '原批次草稿');
  await h.action('new-function-batch'); assert.equal(h.batch.state.batchId, 'b3'); assert.equal(h.batch.current().chatPrompt, '');
  await h.action('delete-function-batch'); assert.equal(h.batch.state.batchId, 'b1'); assert.equal(h.batch.current().chatPrompt, '原批次草稿');
  assert.deepEqual(h.calls.find(c => c.method === 'project.functionBatch.delete').payload, { projectId: 'p', functionBatchId: 'f2', confirm: true });
});

test('batch switch scopes messages, documents, execution and preserves per-batch drafts and manual checks', async () => {
  const h = harness(); await h.batch.open('p'); h.input('chatPrompt', 'V1 UNSENT'); h.check('batchSelect', 'i1', true);
  await h.action('select-batch', { batchId: 'b2' });
  assert.match(h.markup(), /SECOND BATCH ONLY/); assert.doesNotMatch(h.markup(), /FIRST BATCH ONLY/);
  assert.equal(h.batch.current().chatPrompt, ''); assert.equal(h.batch.current().selected.has('i1'), false);
  h.input('chatPrompt', 'V2 UNSENT'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /功法卡/); assert.doesNotMatch(h.markup(), /头像框/);
  assert.match(h.$('material-batch-tabs').innerHTML, /批次 1/); assert.match(h.$('material-batch-tabs').innerHTML, /批次 2/);
  await h.action('select-batch', { batchId: 'b1' }); assert.equal(h.batch.current().chatPrompt, 'V1 UNSENT'); assert.equal(h.batch.current().selected.has('i1'), true);
  assert.deepEqual(h.calls.filter(c => c.method === 'project.batch.select').map(c => c.payload), [{ projectId: 'p', batchId: 'b2' }, { projectId: 'p', batchId: 'b1' }]);
});

test('another function activity does not disable retry in this conversation', async () => {
  const state = groupedFixture();
  state.tasks.push({ id: 'failed', conversationId: 'c', projectId: 'p', materialBatchId: 'b1', purpose: 'planning-chat', status: 'failed', snapshot: { kind: 'chat', modelBindingId: 'vision' } }, { id: 'other-running', conversationId: 'c', projectId: 'p', materialBatchId: 'b3', purpose: 'planning-chat', status: 'running' });
  state.messages.push({ taskId: 'failed', conversationId: 'c', materialBatchId: 'b1', role: 'user', content: '重新分析' }, { taskId: 'failed', conversationId: 'c', materialBatchId: 'b1', role: 'assistant', content: '' });
  const h = harness(undefined, state); await h.batch.open('p');
  assert.match(h.markup(), /data-batch-action="retry-chat"[^>]*>/);
  assert.doesNotMatch(h.markup(), /data-batch-action="retry-chat"[^>]*disabled/);
  await h.action('retry-chat', { taskId: 'failed' }); assert.equal(h.batch.current().retry.taskId, 'failed');
});

test('material picker ignores duplicate select events and document cards keep material selection unchanged', async () => {
  const h = harness(undefined, groupedFixture()); await h.batch.open('p');
  const first = h.input('materialBatchId', 'b2'), second = h.input('materialBatchId', 'b2');
  await Promise.all([first, second]);
  assert.equal(h.calls.filter(c => c.method === 'project.batch.select').length, 1);
  assert.equal(h.batch.state.batchId, 'b2');
  await h.action('open-document', { versionId: 'v1' });
  assert.equal(h.batch.state.batchId, 'b2'); assert.equal(h.batch.state.versionId, 'v1');
  h.state.projects[0].materialBatches.find(b => b.id === 'b2').deleted = true;
  await h.action('open-document', { versionId: 'v2' }); assert.equal(h.batch.state.versionId, 'v2');
  assert.equal(h.calls.filter(c => c.method === 'project.batch.select').length, 1);
});

test('materials and large instruction editors are siblings of chat with search and persistent choices', async () => {
  const h = harness(); await h.batch.open('p'); await h.action('results-tab', { tab: 'materials' });
  const chat = h.markup().split('<aside class="chat-results"')[0]; assert.doesNotMatch(chat, /material-current-card|data-item-field=/);
  assert.match(h.markup(), /data-batch-field="materialSearch"/); assert.match(h.markup(), /data-batch-action="expand-results"/);
  h.input('materialSearch', '不存在'); assert.doesNotMatch(h.markup(), /data-batch-material="i1"/);
  h.input('materialSearch', ''); h.check('batchMaterial', 'i1', false); await h.action('results-tab', { tab: 'document' }); await h.action('results-tab', { tab: 'materials' });
  assert.equal(h.batch.current().materialSelected.size, 0); assert.match(h.markup(), /data-batch-material="i1"(?![^>]*checked)/);
});

test('screenshot submit defaults to new batch, explicit current and retry preserve intended batch', async () => {
  const h = harness(async method => { if (method === 'project.chat') throw Error('lost response'); }); await h.batch.open('p'); h.batch.current().attachments = ['a1']; h.input('chatPrompt', '分析');
  await h.action('send'); await h.action('send');
  const sent = h.calls.filter(c => c.method === 'project.chat'); assert.equal(sent[0].payload.attachmentMode, 'new'); assert.equal(sent[0].payload.materialBatchId, 'b1'); assert.equal(sent[0].payload.requestId, sent[1].payload.requestId);
  h.input('attachmentMode', 'current'); await h.action('send'); const next = h.calls.at(-1).payload; assert.equal(next.attachmentMode, 'current'); assert.notEqual(next.requestId, sent[0].payload.requestId);
});

test('manual image selection survives tab and model configuration changes and repeated prepare', async () => {
  const h = harness(); await h.batch.open('p'); await h.action('prepare'); assert.equal(h.batch.current().selected.size, 0);
  h.check('batchSelect', 'i1', true); await h.action('tab', { tab: 'run' }); h.input('quality', 'hd'); await h.action('prepare');
  assert.deepEqual([...h.batch.current().selected], ['i1']); h.input('imageModel', 'image'); await h.action('prepare'); assert.deepEqual([...h.batch.current().selected], ['i1']);
  h.check('batchSelect', 'i1', false); h.input('quality', 'hd'); await h.action('prepare'); assert.equal(h.batch.current().selected.size, 0);
  assert.ok(h.calls.filter(c => c.method === 'batch.prepare').every(c => c.payload.materialBatchId === 'b1' && c.payload.versionId === 'v1'));
});

test('result grid uses adopted asset, excludes candidates from export and reports missing images', async () => {
  const h = harness(async method => method === 'asset.exportMany' ? { saved: true } : undefined); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /class="batch-result-grid"/); assert.match(h.markup(), /src="asset:\/\/local\/a1"/); assert.match(h.markup(), /待比较/);
  await h.action('export-batch'); assert.deepEqual(h.calls.find(c => c.method === 'asset.exportMany').payload, { ids: ['a1'] });
  h.state.assets[0].missing = true; await h.action('export-batch'); assert.equal(h.calls.filter(c => c.method === 'asset.exportMany').length, 1); assert.match(h.notices.at(-1), /头像框.*缺|缺.*头像框/);
});

test('compare uses exact output IDs and keep leaves adopted output unchanged', async () => {
  const h = harness(async (method, payload) => {
    if (method === 'batch.output.choose') return { projectId: 'p', materialBatchId: 'b1', items: [{ itemId: 'i1', currentOutputId: payload.action === 'adopt' ? 'candidate' : 'old', source: { outputId: payload.action === 'adopt' ? 'candidate' : 'old', type: 'generated' }, history: [{ id: 'candidate', choice: payload.action }], candidates: [] }] };
  }); await h.batch.open('p'); await h.action('compare', { itemId: 'i1' });
  assert.equal(h.$('batch-compare-dialog').open, true); assert.match(h.$('batch-compare-content').innerHTML, /asset:\/\/local\/a1/); assert.match(h.$('batch-compare-content').innerHTML, /asset:\/\/local\/a2/);
  await h.action('choose-output', { itemId: 'i1', outputId: 'candidate', choice: 'keep' });
  assert.deepEqual(h.calls.find(c => c.method === 'batch.output.choose').payload, { projectId: 'p', materialBatchId: 'b1', versionId: 'v1', itemId: 'i1', outputId: 'candidate', action: 'keep' });
  assert.equal(h.state.projects[0].materialBatches[0].resultSelections.i1.outputId, 'old');
});

test('explicit multi redo uses batch.start force IDs and respects native grant and fee confirmation', async () => {
  let approve = false;
  const h = harness(async (method, payload) => method === 'batch.start' ? { id: 'new-run', projectId: 'p', materialBatchId: 'b1', status: 'running', requestId: payload.requestId, items: [] } : undefined, fixture(), async () => approve);
  await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('redo-selected'); assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
  await h.action('pick-directory'); await h.action('redo-selected'); assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
  approve = true; await h.action('redo-selected'); await h.action('redo-selected');
  const calls = h.calls.filter(c => c.method === 'batch.start'); assert.equal(calls.length, 1); assert.deepEqual(calls[0].payload.itemIds, ['i1']); assert.deepEqual(calls[0].payload.forceItemIds, ['i1']); assert.equal(calls[0].payload.materialBatchId, 'b1'); assert.equal(calls[0].payload.outputAuthorizationId, 'grant');
});

test('manual edits review the effective prompt and start once without creating a document or list', async () => {
  const state = fixture();
  state.projects[0].materialBatches[0].instructionOverrides = [{ versionId: 'v1', itemId: 'i1', finalPrompt: 'current frame', sourceTaskId: 'previous' }];
  let approve = false;
  const h = harness(async (method, payload) => {
    if (method === 'batch.start') return { id: 'edit-run', projectId: 'p', materialBatchId: 'b1', status: 'running', requestId: payload.requestId, items: [] };
  }, state, async () => approve);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); h.check('batchSelect', 'i1', true); await h.action('edit-selected');
  assert.match(h.markup(), /current frame/); assert.match(h.markup(), /不新建版本/);
  h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'thin gold frame' });
  await h.action('pick-directory'); await h.action('generate-edited');
  assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
  approve = true; await h.action('generate-edited');
  assert.equal(h.calls.some(c => ['plan.update', 'plan.confirm'].includes(c.method)), false);
  const starts = h.calls.filter(c => c.method === 'batch.start'); assert.equal(starts.length, 1);
  const start = starts[0].payload, review = h.calls.find(c => c.method === 'batch.review').payload;
  assert.deepEqual(review.manualPrompts, [{ itemId: 'i1', basePrompt: 'current frame', finalPrompt: 'thin gold frame' }]);
  assert.deepEqual(start, { ...review, previewKey: 'displayed-review', requestId: start.requestId });
  assert.equal(start.versionId, 'v1'); assert.equal(start.materialBatchId, 'b1'); assert.deepEqual(start.forceItemIds, ['i1']);
  assert.equal(h.state.planVersions.find(v => v.id === 'v1').items[0].finalPrompt, '头像框 prompt');
});

for (const versioned of [false, true]) test('reuse is explicitly pinned to another batch adopted output and source changes require another click' + (versioned ? ' with version selections' : ''), async () => {
  const h = harness(async (method, payload) => method === 'project.material.reuse' ? { projectId: 'p', materialBatchId: 'b2', items: [{ itemId: 'i2', currentOutputId: payload.sourceOutputId, source: { type: 'reuse', outputId: payload.sourceOutputId }, candidates: [], history: [] }] } : undefined);
  await h.batch.open('p'); await h.action('select-batch', { batchId: 'b2' }); await h.action('tab', { tab: 'run' }); await h.action('result-detail', { itemId: 'i2' }); h.input('reuseOutputId', 'old'); await h.action('reuse-output', { itemId: 'i2' });
  assert.deepEqual(h.calls.find(c => c.method === 'project.material.reuse').payload, { projectId: 'p', materialBatchId: 'b2', versionId: 'v2', itemId: 'i2', sourceOutputId: 'old' });
  const p = h.state.projects[0];
  if (versioned) p.materialBatches[0].versionResultSelections = { v1: { i1: { type: 'generated', outputId: 'candidate' } } };
  else p.materialBatches[0].resultSelections.i1.outputId = 'candidate';
  p.materialBatches[0].outputChoices.candidate = 'adopt'; h.batch.render();
  assert.equal(p.materialBatches[1].resultSelections.i2.outputId, 'old'); assert.match(h.markup(), /来源有新图/); assert.equal(h.calls.filter(c => c.method === 'project.material.reuse').length, 1);
  await h.action('update-reuse', { itemId: 'i2' }); assert.equal(h.calls.filter(c => c.method === 'project.material.reuse').at(-1).payload.sourceOutputId, 'candidate');
});


test('deleted source keeps its pinned image but is unavailable for new reuse or updates', async () => {
  const state = independentFixture(), p = state.projects[0];
  p.functionBatches[0].generationVersionId = 'v2'; p.functionBatches[0].confirmedVersionId = 'v2';
  p.materialBatches[1].resultSelections.i2 = { type: 'reuse', outputId: 'old', targetPlanVersionId: 'v2' };
  p.materialBatches[0].resultSelections.i1.outputId = 'candidate'; p.materialBatches[0].deleted = true;
  p.activeBatchId = 'b2'; p.functionBatches[0].activeMaterialBatchId = 'b2';
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('result-detail', { itemId: 'i2' });
  assert.match(h.markup(), /asset:\/\/local\/a1/);
  assert.doesNotMatch(h.markup(), /来源有新图/);
  assert.doesNotMatch(h.markup(), /option value="candidate"/);
  await h.action('update-reuse', { itemId: 'i2' });
  assert.equal(h.calls.some(c => c.method === 'project.material.reuse'), false);
});

test('late material save updates only its original batch draft and leaves current batch selection alone', async () => {
  let accept;
  const h = harness((method) => method === 'project.materials.update' ? new Promise(resolve => { accept = resolve; }) : undefined);
  await h.batch.open('p'); h.check('batchMaterial', 'i1', false); const original = h.batch.current();
  const save = h.action('save-materials'); await h.action('select-batch', { batchId: 'b2' });
  const response = copy(h.state.projects[0]); response.materialBatches[0].materials[0].selected = false; response.materialBatches[0].materialsRevision = 2;
  accept(response); await save;
  assert.equal(original.materialSelected.size, 0); assert.equal(original.seenMaterialsRevision, 2);
  assert.deepEqual([...h.batch.current().materialSelected], ['i2']); assert.equal(h.batch.state.batchId, 'b2');
});

test('new screenshot acceptance follows its new batch and keeps old draft and selection isolated', async () => {
  const h = harness((method, payload, state) => {
    if (method !== 'project.chat') return;
    const p = state.projects[0], b = { ...copy(p.materialBatches[1]), id: 'b3', number: 3, name: '新截图', draftVersionId: null, confirmedVersionId: null, materials: [] };
    p.materialBatches.push(b); p.activeBatchId = b.id;
    return { id: 'new-chat', materialBatchId: b.id, projectId: 'p', conversationId: 'c', requestId: payload.requestId, status: 'running', purpose: 'planning-chat' };
  });
  await h.batch.open('p'); const old = h.batch.current(); old.attachments = ['a1']; h.input('chatPrompt', '新截图'); h.check('batchSelect', 'i1', true);
  await h.action('send'); assert.equal(h.batch.state.batchId, 'b3'); assert.equal(old.chatPrompt, ''); assert.equal(old.selected.has('i1'), true);
  assert.equal(h.batch.current().selected.size, 0); assert.equal(h.batch.current().runVersionId, '');
});

test('late accepted new screenshot does not navigate away from a batch explicitly chosen while waiting', async () => {
  let accept; const h = harness(method => method === 'project.chat' ? new Promise(resolve => { accept = resolve; }) : undefined);
  await h.batch.open('p'); const old = h.batch.current(); old.attachments = ['a1']; h.input('chatPrompt', '新截图');
  const pending = h.action('send'); await h.action('select-batch', { batchId: 'b2' }); h.input('chatPrompt', '保持 V2 草稿');
  accept({ id: 'new-chat', materialBatchId: 'b3', projectId: 'p', requestId: h.calls.find(c => c.method === 'project.chat').payload.requestId, status: 'running' }); await pending;
  assert.equal(h.batch.state.batchId, 'b2'); assert.equal(h.batch.current().chatPrompt, '保持 V2 草稿'); assert.equal(old.chatPrompt, '');
});

test('new screenshot follow waits for a different target after source acceptance', async () => {
  const h = harness((method, payload) => method === 'project.chat' ? { id: 'new-chat', materialBatchId: 'b1', projectId: 'p', requestId: payload.requestId, status: 'running', purpose: 'planning-chat' } : undefined);
  await h.batch.open('p'); h.batch.current().attachments = ['a1']; h.input('chatPrompt', '新截图'); await h.action('send');
  assert.equal(h.batch.state.batchId, 'b1');
  const task = h.state.tasks.find(t => t.id === 'new-chat');
  h.state.projects[0].materialBatches.push({ ...copy(h.state.projects[0].materialBatches[0]), id: 'b3', number: 3, draftVersionId: null, confirmedVersionId: null, materials: [] });
  h.batch.reconcile(); assert.equal(h.batch.state.batchId, 'b1');
  task.materialBatchId = 'b3'; h.batch.reconcile(); h.batch.render();
  assert.equal(h.batch.state.batchId, 'b3');
});

test('manual list change cancels follow after source acceptance and before target arrives', async () => {
  const h = harness((method, payload) => method === 'project.chat' ? { id: 'new-chat', materialBatchId: 'b1', projectId: 'p', requestId: payload.requestId, status: 'running', purpose: 'planning-chat' } : undefined);
  await h.batch.open('p'); h.batch.current().attachments = ['a1']; h.input('chatPrompt', '新截图'); await h.action('send');
  await h.action('select-batch', { batchId: 'b2' });
  h.state.projects[0].materialBatches.push({ ...copy(h.state.projects[0].materialBatches[0]), id: 'b3', number: 3, materials: [] });
  h.state.tasks.find(t => t.id === 'new-chat').materialBatchId = 'b3'; h.batch.reconcile(); h.batch.render();
  assert.equal(h.batch.state.batchId, 'b2');
});

function scopedDocFixture() {
  const state = fixture(), b = state.projects[0].materialBatches[0], v = state.planVersions[0];
  b.activeMaterialListId = 'l1';
  Object.assign(v, { materialListId: 'l1', contentChecksum: 'checksum', materialsRevision: 1 });
  return state;
}

test('generation targets current list, not the function-wide selected document or an older list reply', async () => {
  const state = groupedFixture(), p = state.projects[0], b = p.materialBatches[0];
  p.functionBatches[0].draftVersionId = 'v2'; b.activeMaterialListId = 'l1';
  const v = state.planVersions[0]; v.materialListId = 'older';
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('results-tab', { tab: 'materials' });
  assert.match(h.markup(), /生成图片指令/); assert.doesNotMatch(h.markup(), /整份重写|更新当前指令/);
  v.materialListId = 'l1'; h.batch.render();
  assert.match(h.markup(), /更新当前指令/); assert.match(h.markup(), /整份重写（先预览）/);
  assert.match(h.markup(), /指令修订 1/); assert.doesNotMatch(h.markup(), /指令修订 2/);
  await h.action('new-document'); assert.equal(h.calls.some(c => c.method === 'plan.create'), false);
  v.supersededBy = 'other'; h.batch.render(); assert.doesNotMatch(h.markup(), /更新当前指令/);
});

test('local no-op is not tracked as a task and rewrite always asks before starting after reopening', async () => {
  const state = scopedDocFixture(); let approved = false;
  const h = harness((method, payload) => {
    if (method === 'plan.generate') return payload.freshDocument
      ? { id: 'rewrite', status: 'succeeded', materialBatchId: 'b1', projectId: 'p', requestId: payload.requestId }
      : { id: 'v1', unchanged: true, versionId: 'v1', notice: '指令已是最新，未发送模型请求。' };
  }, state, async (title, body) => { assert.match(title, /预览/); assert.match(body, /可能产生费用/); return approved; });
  await h.batch.open('p'); await h.action('generate-new'); assert.equal(h.calls.length, 0);
  await h.action('generate'); assert.equal(state.tasks.length, 0); assert.match(h.notices.at(-1), /未发送模型请求/);
  approved = true; await h.action('generate-new');
  assert.deepEqual(h.calls.map(c => [c.method, Boolean(c.payload.freshDocument)]), [['plan.generate', false], ['plan.generate', true]]);
  assert.equal(state.tasks[0].id, 'rewrite');
});

function rewriteFixture() {
  const state = scopedDocFixture();
  state.projects[0].materialBatches[0].candidate = {
    taskId: 'rewrite', plan: { items: [item('i1', '新头像框')] },
    rewritePreview: { versionId: 'v1', materialListId: 'l1', contentChecksum: 'checksum', materialsRevision: 1,
      changes: [{ itemId: 'i1', name: '头像框', before: '<原文>', after: '新指令 & 描述' }] }
  };
  state.messages.push({ taskId: 'rewrite', conversationId: 'c', materialBatchId: 'b1', role: 'assistant', content: '预览' });
  return state;
}

test('rewrite shows escaped before/after, applies the displayed task once, and never starts an image or model request', async () => {
  const state = rewriteFixture();
  const h = harness(method => method === 'plan.apply' ? { ...copy(state.planVersions[0]), id: 'new-snapshot' } : undefined, state);
  await h.batch.open('p'); assert.match(h.markup(), /整份重写预览.*&lt;原文&gt;.*新指令 &amp; 描述/);
  assert.match(h.markup(), /data-batch-action="apply-rewrite" data-task-id="rewrite"/);
  await h.action('apply'); await h.action('apply-rewrite', { taskId: 'wrong' }); assert.equal(h.calls.length, 0);
  await h.action('apply-rewrite', { taskId: 'rewrite' }); await h.action('apply-rewrite', { taskId: 'rewrite' });
  assert.deepEqual(h.calls, [{ method: 'plan.apply', payload: { projectId: 'p', materialBatchId: 'b1', recover: true, taskId: 'rewrite' } }]);
  assert.doesNotMatch(h.markup(), /data-batch-action="apply-rewrite"/);
  assert.equal(h.batch.state.versionId, 'new-snapshot');
});

test('stale previews and dirty document edits cannot be overwritten by apply or generation', async () => {
  for (const kind of ['dirty', 'checksum', 'list', 'revision']) {
    const state = rewriteFixture(), v = state.planVersions[0], b = state.projects[0].materialBatches[0];
    v.confirmedAt = null;
    if (kind === 'checksum') v.contentChecksum = 'other';
    if (kind === 'list') b.activeMaterialListId = 'new-list';
    if (kind === 'revision') b.materialsRevision++;
    const h = harness(undefined, state); await h.batch.open('p'); await h.action('results-tab', { tab: 'document' });
    if (kind === 'dirty') {
      h.input('commonRequirements', '手改保留'); h.batch.render();
      await h.action('generate'); await h.action('generate-new');
      assert.equal(h.batch.current().documents.get('v1').commonRequirements, '手改保留');
    }
    assert.match(h.markup(), /data-batch-action="apply-rewrite"[^>]*disabled/);
    await h.action('apply-rewrite', { taskId: 'rewrite' }); assert.equal(h.calls.length, 0);
  }
});

test('document-only upload defaults to new and follows that scope; retry supplements the allocated scope', async () => {
  const state = groupedFixture(); state.documents.push({ id: 'doc', fileName: '需求.md', format: 'md' });
  const h = harness((method, payload) => {
    if (method !== 'project.chat') return;
    return { id: 'doc-' + payload.requestId, projectId: 'p', conversationId: 'c', materialBatchId: 'b2', requestedMaterialBatchId: payload.materialBatchId,
      requestId: payload.requestId, purpose: 'planning-chat', status: 'failed', snapshot: { kind: 'chat', modelBindingId: 'vision' } };
  }, state);
  await h.batch.open('p'); h.batch.current().documentIds = ['doc']; h.batch.render();
  assert.match(h.markup(), /data-batch-field="attachmentMode"><option value="new" selected>新素材（默认，新建清单）/);
  await h.action('send'); assert.equal(h.batch.state.batchId, 'b2');
  const taskId = state.tasks[0].id;
  state.messages.push({ taskId, conversationId: 'c', materialBatchId: 'b2', role: 'user', documentIds: ['doc'], content: '重新分析' });
  await h.action('retry-chat', { taskId }); await h.action('retry-send');
  h.batch.current().documentIds = ['doc']; h.input('attachmentMode', 'current'); await h.action('send');
  assert.deepEqual(h.calls.filter(c => c.method === 'project.chat').map(c => [c.payload.materialBatchId, c.payload.attachmentMode, c.payload.documentIds]),
    [['b1', 'new', ['doc']], ['b2', 'current', ['doc']], ['b2', 'current', ['doc']]]);
});

test('only explicit fresh-document generation marks the request as fresh', async () => {
  const h = harness((method, payload) => method === 'plan.generate' ? { id: 'plan-' + payload.requestId, projectId: 'p', materialBatchId: 'b1', requestId: payload.requestId, status: 'completed' } : undefined);
  await h.batch.open('p'); await h.action('generate'); await h.action('generate-new');
  const sent = h.calls.filter(c => c.method === 'plan.generate');
  assert.equal(sent.length, 2); assert.equal(Object.hasOwn(sent[0].payload, 'freshDocument'), false); assert.equal(sent[1].payload.freshDocument, true);
});

test('same-id server update refreshes clean document cache', async () => {
  const state = fixture(), v = state.planVersions[0]; Object.assign(v, { confirmedAt: null, contentChecksum: 'before', updatedAt: 'before' });
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('results-tab', { tab: 'document' });
  Object.assign(v, { contentChecksum: 'after', updatedAt: 'after', commonRequirements: '服务器更新', items: [item('i1', '新内容')] }); h.batch.render();
  assert.match(h.markup(), /服务器更新/); assert.equal(h.batch.current().documents.get('v1').items[0].name, '新内容');
});

test('same-id server update preserves dirty edits and requires confirmation before save', async () => {
  const state = fixture(), v = state.planVersions[0]; Object.assign(v, { confirmedAt: null, contentChecksum: 'before', updatedAt: 'before' });
  let approve = false, confirmations = 0;
  const h = harness((method, payload) => method === 'plan.update' ? { ...copy(v), ...copy(payload), id: 'saved', version: 3 } : undefined, state, async () => { confirmations++; return approve; });
  await h.batch.open('p'); await h.action('results-tab', { tab: 'document' }); h.input('commonRequirements', '我的本地修改');
  Object.assign(v, { contentChecksum: 'after', updatedAt: 'after', commonRequirements: '服务器更新' }); h.batch.render();
  assert.match(h.markup(), /我的本地修改/); assert.match(h.markup(), /助手已更新此草稿/);
  h.input('commonRequirements', '我的本地修改'); assert.match(h.$('batch-dirty').textContent, /助手已更新此草稿/); await h.action('save-document');
  assert.equal(confirmations, 1); assert.equal(h.calls.some(c => c.method === 'plan.update'), false);
  assert.equal(h.batch.current().documents.get('v1').commonRequirements, '我的本地修改');
  approve = true; await h.action('save-document'); assert.equal(confirmations, 2); assert.equal(h.calls.filter(c => c.method === 'plan.update').length, 1);
});

test('edited multi generation cannot bypass unresolved uncertainty or failed save', async () => {
  for (const changes of [{ generationStatus: 'uncertain' }, { saveStatus: 'failed' }]) {
    const state = fixture(); Object.assign(state.batchOutputs[1], changes);
    const h = harness(undefined, state); await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('edit-selected'); await h.action('pick-directory'); await h.action('generate-edited');
    assert.equal(h.calls.some(c => ['plan.update', 'batch.start'].includes(c.method)), false); assert.match(h.notices.at(-1), /核对|补存/);
  }
});

test('late output adoption stays attached to its original batch after navigation', async () => {
  let accept; const h = harness(method => method === 'batch.output.choose' ? new Promise(resolve => { accept = resolve; }) : undefined);
  await h.batch.open('p'); const pending = h.action('choose-output', { itemId: 'i1', outputId: 'candidate', choice: 'adopt' });
  await h.action('select-batch', { batchId: 'b2' });
  accept({ projectId: 'p', materialBatchId: 'b1', items: [{ itemId: 'i1', currentOutputId: 'candidate', source: { outputId: 'candidate', type: 'generated' }, history: [{ id: 'candidate', choice: 'adopt' }] }] }); await pending;
  assert.equal(h.state.projects[0].materialBatches[0].resultSelections.i1.outputId, 'candidate'); assert.deepEqual(h.state.projects[0].materialBatches[1].resultSelections, {}); assert.equal(h.batch.state.batchId, 'b2');
});




test('original multi redo sends adopted output IDs, ignores current model/version and reuses unknown request IDs', async () => {
  const state = fixture(); state.planVersions[0].items.push(item('i3', '法术图标')); state.projects[0].materialBatches[0].resultSelections.i3 = { type: 'reuse', outputId: 'old', targetPlanVersionId: 'v1' };
  const h = harness((method, payload) => {
    if (method === 'batch.redoSelected.prepare') return { projectId: 'p', materialBatchId: 'b1', canStart: true, newImageCount: 2, groups: [{ key: 'g1', provider: { name: '原供应商' }, model: { name: '原模型' }, quality: 'hd', itemIds: ['i1', 'i3'] }], items: [] };
    if (method === 'batch.redoSelected.start') throw Error('lost response');
  }, state);
  await h.batch.open('p'); h.check('batchSelect', 'i1', true); h.check('batchSelect', 'i3', true); await h.action('pick-directory');
  h.input('imageModel', 'different-current-model'); h.input('runVersionId', 'different-current-version');
  await h.action('redo-original-selected'); await h.action('redo-original-selected');
  const sent = h.calls.filter(c => c.method === 'batch.redoSelected.start'); assert.equal(sent.length, 2); assert.equal(sent[0].payload.requestId, sent[1].payload.requestId);
  assert.deepEqual(sent[0].payload.selections, [{ itemId: 'i1', currentOutputId: 'old' }, { itemId: 'i3', currentOutputId: 'old' }]);
  assert.equal(sent[0].payload.modelBindingId, undefined); assert.equal(sent[0].payload.versionId, 'v1'); assert.equal(sent[0].payload.outputAuthorizationId, 'grant'); assert.equal(sent[0].payload.materialBatchId, 'b1');
});

test('mixed original configurations show groups, send nothing and require an explicit group selection', async () => {
  const state = fixture(); state.planVersions[0].items.push(item('i3', '法术图标')); state.projects[0].materialBatches[0].resultSelections.i3 = { type: 'generated', outputId: 'old' };
  const h = harness(method => method === 'batch.redoSelected.prepare' ? { projectId: 'p', materialBatchId: 'b1', canStart: false, groups: [{ key: 'g1', provider: { name: '甲' }, model: { name: '模型甲' }, itemIds: ['i1'] }, { key: 'g2', provider: { name: '乙' }, model: { name: '模型乙' }, itemIds: ['i3'] }], items: [] } : undefined, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); h.check('batchSelect', 'i1', true); h.check('batchSelect', 'i3', true); await h.action('pick-directory'); await h.action('redo-original-selected');
  assert.equal(h.calls.some(c => c.method === 'batch.redoSelected.start'), false); assert.match(h.markup(), /模型甲/); assert.match(h.markup(), /模型乙/);
  await h.action('select-original-group', { groupKey: 'g2' }); assert.deepEqual([...h.batch.current().selected], ['i3']); assert.equal(h.calls.some(c => c.method === 'batch.redoSelected.start'), false);
});

test('original redo requires current files, native directory, fee approval and resolved task state', async () => {
  let allowed = false;
  const h = harness(method => method === 'batch.redoSelected.prepare' ? { projectId: 'p', materialBatchId: 'b1', canStart: true, newImageCount: 1, groups: [{ key: 'g1', provider: {}, model: {}, itemIds: ['i1'] }] } : undefined, fixture(), async () => allowed);
  await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('redo-original-selected'); assert.equal(h.calls.some(c => c.method === 'batch.redoSelected.prepare'), false);
  await h.action('pick-directory'); await h.action('redo-original-selected'); assert.equal(h.calls.some(c => c.method === 'batch.redoSelected.start'), false);
  allowed = true; h.state.batchOutputs[1].generationStatus = 'uncertain'; await h.action('redo-original-selected'); assert.equal(h.calls.some(c => c.method === 'batch.redoSelected.start'), false); assert.match(h.notices.at(-1), /核对/);
});


test('original request details retain per-item source revision in mixed-revision redo runs', async () => {
  const state = fixture(); state.batchRuns[0].planVersion = 99; state.batchRuns[0].items[0].source = { planVersion: 2, planVersionId: 'v-source' };
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('result-detail', { itemId: 'i1' });
  assert.match(h.markup(), /当前图片的请求快照[\s\S]*?指令修订 2/); assert.doesNotMatch(h.markup(), /当前图片的请求快照[\s\S]*?指令修订 99/);
});

test('accepted original redo plus failed refresh blocks repeat payment and preserves native grant', async () => {
  const h = harness((method, payload) => {
    if (method === 'batch.redoSelected.prepare') return { projectId: 'p', materialBatchId: 'b1', canStart: true, newImageCount: 1, groups: [{ key: 'g', provider: {}, model: {}, itemIds: ['i1'] }] };
    if (method === 'batch.redoSelected.start') return { id: 'accepted-original', requestId: payload.requestId, projectId: 'p', materialBatchId: 'b1', status: 'paused', items: [] };
  });
  await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('pick-directory');
  h.batch.render = () => { throw Error('refresh view failed'); };
  await h.action('redo-original-selected'); await h.action('redo-original-selected');
  assert.equal(h.calls.filter(c => c.method === 'batch.redoSelected.start').length, 1);
  assert.equal(h.batch.current().runGrants.get('accepted-original').authorizationId, 'grant');
});


test('reference import finishing after a batch switch saves only the originating batch', async () => {
  let accept; const h = harness(method => method === 'asset.import' ? new Promise(resolve => { accept = resolve; }) : undefined);
  await h.batch.open('p'); const original = h.batch.current(); const pending = h.action('import-reference'); await h.action('select-batch', { batchId: 'b2' });
  accept([{ id: 'reference' }]); await pending;
  const saved = h.calls.find(c => c.method === 'project.update' && c.payload.referenceAssetIds);
  assert.equal(saved.payload.materialBatchId, 'b1'); assert.deepEqual(saved.payload.referenceAssetIds, ['reference']); assert.equal(h.batch.current().references.length, 0); assert.equal(original.summaryDirty, false);
});

test('late planning summary save does not submit a plan under the newly opened batch draft', async () => {
  let accept; const h = harness(method => method === 'project.update' ? new Promise(resolve => { accept = resolve; }) : undefined);
  await h.batch.open('p'); h.input('summary', 'V1 summary'); const pending = h.action('generate'); await h.action('select-batch', { batchId: 'b2' });
  accept(h.state.projects[0]); await pending;
  assert.equal(h.calls.some(c => c.method === 'plan.generate'), false); assert.equal(h.batch.current().requests.size, 0);
});


test('relocate failed save retains original run grant when native dialog finishes after batch navigation', async () => {
  let accept; const state = fixture(); state.batchOutputs[0].saveStatus = 'failed'; state.batchRuns.push({ id: 'r2', projectId: 'p', materialBatchId: 'b2', status: 'completed', items: [] });
  const h = harness(method => method === 'batch.pickDirectory' ? new Promise(resolve => { accept = resolve; }) : method === 'batch.retrySave' ? { ...state.batchOutputs[0], saveStatus: 'saved' } : undefined, state);
  await h.batch.open('p'); const original = h.batch.current(); const pending = h.action('relocate-save', { outputId: 'old' }); await h.action('select-batch', { batchId: 'b2' });
  accept({ directory: 'relocated', authorizationId: 'original-grant' }); await pending;
  assert.equal(original.runGrants.get('r1')?.authorizationId, 'original-grant'); assert.equal(h.batch.current().runGrants.size, 0);
  const retry = h.calls.find(c => c.method === 'batch.retrySave'); assert.equal(retry.payload.outputAuthorizationId, 'original-grant'); assert.equal(retry.payload.outputId, 'old'); assert.equal(h.calls.some(c => c.method === 'batch.start' || c.method === 'batch.redo'), false);
});


test('result workspace preserves project gallery entry and unsent chat when returning', async () => {
  const h = harness(); await h.batch.open('p'); h.input('chatPrompt', '保留未发送内容'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /data-batch-action="gallery"/); await h.action('gallery'); await h.batch.open('p');
  assert.equal(h.batch.current().chatPrompt, '保留未发送内容');
});


test('first result view selects only ungenerated confirmed items and never restores a manual deselection', async () => {
  const h = harness(); await h.batch.open('p'); await h.action('tab', { tab: 'run' }); assert.equal(h.batch.current().selected.size, 0);
  await h.action('select-batch', { batchId: 'b2' }); await h.action('tab', { tab: 'run' }); assert.deepEqual([...h.batch.current().selected], ['i2']);
  h.check('batchSelect', 'i2', false); h.batch.render(); await h.action('tab', { tab: 'plan' }); await h.action('tab', { tab: 'run' }); assert.equal(h.batch.current().selected.size, 0);
  await h.action('select-batch', { batchId: 'b1' }); await h.action('select-batch', { batchId: 'b2' }); assert.equal(h.batch.current().selected.size, 0);
});


test('changed manual input during fee confirmation cannot spend on a stale review', async () => {
  const h = harness(undefined, fixture(), async () => {
    h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'later B' }); return true;
  });
  await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('edit-selected'); await h.action('pick-directory');
  h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'reviewed A' }); await h.action('generate-edited');
  assert.equal(h.calls.filter(c => c.method === 'batch.review').length, 1);
  assert.equal(h.calls.some(c => ['plan.update', 'plan.confirm', 'batch.start'].includes(c.method)), false);
  assert.equal(h.batch.current().edit.items[0].finalPrompt, 'later B');
});

test('accepted edited generation preserves text entered while the submitted run is saving', async () => {
  let accept, entered; const saving = new Promise(resolve => { entered = resolve; });
  const h = harness((method, payload) => {
    if (method === 'batch.start') return new Promise(resolve => {
      accept = () => resolve({ id: 'edited-run', projectId: 'p', materialBatchId: 'b1', status: 'running', requestId: payload.requestId, items: [] }); entered();
    });
  });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); h.check('batchSelect', 'i1', true); await h.action('edit-selected'); await h.action('pick-directory');
  h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'submitted A' }); const pending = h.action('generate-edited'); await saving;
  h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'unsent B' }); accept(); await pending;
  assert.equal(h.calls.find(c => c.method === 'batch.start').payload.manualPrompts[0].finalPrompt, 'submitted A');
  assert.equal(h.batch.current().edit?.items[0].basePrompt, 'submitted A');
  assert.equal(h.batch.current().edit?.items[0].finalPrompt, 'unsent B'); assert.match(h.markup(), />unsent B<\/textarea>/);
  assert.equal(h.calls.filter(c => c.method === 'batch.start').length, 1);
});

for (const resolution of ['skip', 'link', 'retry']) for (const action of ['redo-selected', 'redo-original-selected']) test('resolved uncertain ' + resolution + ' allows ' + action + ' without losing its audit history', async () => {
  const state = fixture(); Object.assign(state.batchOutputs[1], { generationStatus: 'uncertain', resolution: { action: resolution, at: 'now' } });
  state.batchRuns[0].items[0].status = resolution === 'skip' ? 'skipped' : 'succeeded';
  const h = harness((method, payload) => {
    if (method === 'batch.redoSelected.prepare') return { projectId: 'p', materialBatchId: 'b1', canStart: true, newImageCount: 1, groups: [{ provider: {}, model: {} }] };
    if (['batch.start', 'batch.redoSelected.start'].includes(method)) return { id: 'after-resolution', projectId: 'p', materialBatchId: 'b1', status: 'running', requestId: payload.requestId, items: [] };
  }, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); h.check('batchSelect', 'i1', true); await h.action('pick-directory');
  assert.doesNotMatch(h.markup().split('<aside class="batch-run-side">')[0], /待人工核对/);
  await h.action(action); assert.equal(h.calls.filter(c => c.method === (action === 'redo-selected' ? 'batch.start' : 'batch.redoSelected.start')).length, 1);
  assert.equal(h.state.batchOutputs[1].generationStatus, 'uncertain'); assert.equal(h.state.batchOutputs[1].resolution.action, resolution);
});

test('unresolved earlier uncertain still blocks both generation paths even after a later successful output', async () => {
  const state = fixture(); state.batchOutputs.unshift({ ...copy(state.batchOutputs[1]), id: 'unresolved', generationStatus: 'uncertain' });
  const h = harness(undefined, state); await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('pick-directory');
  await h.action('redo-selected'); await h.action('redo-original-selected');
  assert.equal(h.calls.some(c => ['batch.prepare', 'batch.start', 'batch.redoSelected.prepare', 'batch.redoSelected.start'].includes(c.method)), false); assert.match(h.notices.at(-1), /核对/);
});

test('explicit batch navigation permanently invalidates a pending screenshot follow intent across later refreshes', async () => {
  let accept; const h = harness(method => method === 'project.chat' ? new Promise(resolve => { accept = resolve; }) : undefined);
  await h.batch.open('p'); h.batch.current().attachments = ['a1']; h.input('chatPrompt', 'create V3'); const pending = h.action('send');
  await h.action('select-batch', { batchId: 'b2' });
  h.state.projects[0].materialBatches.push({ ...copy(h.state.projects[0].materialBatches[1]), id: 'b3', number: 3 });
  accept({ id: 'new-chat', projectId: 'p', materialBatchId: 'b3', requestId: h.calls.find(c => c.method === 'project.chat').payload.requestId, status: 'running' }); await pending;
  assert.equal(h.batch.state.batchId, 'b2'); await h.action('select-batch', { batchId: 'b1' });
  h.batch.reconcile(); h.batch.render(); h.batch.reconcile(); assert.equal(h.batch.state.batchId, 'b1');
  assert.equal(h.calls.filter(c => c.method === 'project.chat').length, 1);
});

test('new confirmed item IDs default selected after earlier manual deselections and repeated prepare preserves both choices', async () => {
  const h = harness(); await h.batch.open('p'); await h.action('select-batch', { batchId: 'b2' }); await h.action('tab', { tab: 'run' });
  h.check('batchSelect', 'i2', false);
  h.state.planVersions[1].items.push(item('i3', '新增素材')); h.state.projects[0].materialBatches[1].materials.push({ id: 'i3', name: '新增素材', selected: true });
  h.batch.render(); assert.deepEqual([...h.batch.current().selected], ['i3']);
  await h.action('prepare'); h.input('quality', 'hd'); await h.action('prepare'); assert.deepEqual([...h.batch.current().selected], ['i3']);
  h.check('batchSelect', 'i3', false); h.state.planVersions[1].items.push(item('i4', '再次新增')); await h.action('prepare');
  assert.deepEqual([...h.batch.current().selected], ['i4']);
});

test('kept candidates and previously adopted outputs remain visible and explicitly adoptable from result history', async () => {
  const h = harness((method, payload, state) => {
    if (method === 'batch.output.choose') {
      const previous = state.projects[0].materialBatches[0].resultSelections.i1.outputId;
      const outputId = payload.action === 'adopt' ? payload.outputId : previous;
      return { projectId: 'p', materialBatchId: 'b1', items: [{ itemId: 'i1', currentOutputId: outputId, source: { type: 'generated', outputId }, history: [{ id: payload.outputId, choice: payload.action }] }] };
    }
  });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('choose-output', { itemId: 'i1', outputId: 'candidate', choice: 'keep' });
  await h.action('result-detail', { itemId: 'i1' });
  assert.match(h.markup(), /历史图片/); assert.match(h.markup(), /data-batch-action="choose-output"[^>]*data-output-id="candidate"[^>]*data-choice="adopt"/);
  await h.action('choose-output', { itemId: 'i1', outputId: 'candidate', choice: 'adopt' });
  assert.equal(h.state.projects[0].materialBatches[0].resultSelections.i1.outputId, 'candidate');
  assert.match(h.markup(), /data-batch-action="choose-output"[^>]*data-output-id="old"[^>]*data-choice="adopt"/);
  await h.action('choose-output', { itemId: 'i1', outputId: 'old', choice: 'adopt' });
  assert.equal(h.state.projects[0].materialBatches[0].resultSelections.i1.outputId, 'old');
  assert.deepEqual(h.calls.filter(c => c.method === 'batch.output.choose').map(c => [c.payload.outputId, c.payload.action]), [['candidate', 'keep'], ['candidate', 'adopt'], ['old', 'adopt']]);
});

test('history adoption refuses missing, failed, cross-item and cross-batch outputs before IPC', async () => {
  const state = fixture(); state.assets[1].missing = true;
  state.batchOutputs.push({ ...copy(state.batchOutputs[0]), id: 'other-batch', materialBatchId: 'b2' }, { ...copy(state.batchOutputs[0]), id: 'other-item', itemId: 'i9' }, { ...copy(state.batchOutputs[0]), id: 'failed', generationStatus: 'failed' });
  const h = harness(undefined, state); await h.batch.open('p');
  for (const outputId of ['candidate', 'other-batch', 'other-item', 'failed']) await h.action('choose-output', { itemId: 'i1', outputId, choice: 'adopt' });
  assert.equal(h.calls.some(c => c.method === 'batch.output.choose'), false);
});

test('whole batch export ignores excluded unproduced materials but still reports genuine missing work', async () => {
  const state = fixture(); state.projects[0].materialBatches[0].materials.push({ id: 'excluded', name: '不制作', selected: false });
  const h = harness(method => method === 'asset.exportMany' ? { saved: true } : undefined, state); await h.batch.open('p');
  await h.action('export-batch'); assert.deepEqual(h.calls.find(c => c.method === 'asset.exportMany')?.payload, { ids: ['a1'] });
  state.projects[0].materialBatches[0].materials.push({ id: 'missing', name: '仍需制作', selected: true });
  await h.action('export-batch'); assert.equal(h.calls.filter(c => c.method === 'asset.exportMany').length, 1); assert.match(h.notices.at(-1), /仍需制作/); assert.doesNotMatch(h.notices.at(-1), /不制作/);
});


test('select ungenerated includes materials without instructions and explains missing work', async () => {
  const state = fixture(); state.projects[0].materialBatches[0].materials.push({ id: 'missing', name: '未写指令的按钮', selected: true });
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  await h.action('select-new'); assert.deepEqual([...h.batch.current().selected], ['missing']);
  assert.match(h.notices.at(-1), /1.*指令/); await h.action('pick-directory'); await h.action('redo-selected');
  assert.equal(h.calls.some(c => c.method === 'batch.start' || c.method === 'batch.prepare'), false);
  assert.match(h.notices.at(-1), /未写指令的按钮/);
});

test('select all follows visible results while deselect all also clears hidden selections', async () => {
  const state = fixture(); state.projects[0].materialBatches[0].materials.push({ id: 'missing', name: '新按钮', selected: true });
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /data-batch-action="select-all"/); assert.match(h.markup(), /全部取消/);
  await h.action('select-all'); assert.equal(h.batch.current().selected.size, 2);
  h.input('resultSearch', '新按钮'); await h.action('clear-selection'); await h.action('select-all');
  assert.deepEqual([...h.batch.current().selected], ['missing']); assert.match(h.markup(), /全选当前结果/);
  h.input('resultSearch', '头像框'); await h.action('clear-selection'); h.input('resultSearch', '');
  assert.equal(h.batch.current().selected.size, 0); assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
});

function refineReply(state, payload, id = 'refine-task', finalPrompt = '更简洁的头像框') {
  const refinement = { itemId: payload.itemId, outputId: payload.outputId, versionId: payload.versionId, finalPrompt };
  const task = { id, projectId: 'p', conversationId: 'c', materialBatchId: 'b1', purpose: 'material-refine', itemId: payload.itemId, requestId: payload.requestId, status: 'succeeded', snapshot: { kind: 'chat', refinement } };
  state.messages.push({ id: id+'-u', taskId: id, conversationId: 'c', materialBatchId: 'b1', refinementItemId: payload.itemId, role: 'user', content: payload.prompt }, { id: id+'-a', taskId: id, conversationId: 'c', materialBatchId: 'b1', refinementItemId: payload.itemId, role: 'assistant', content: '已减少装饰', refinement });
  return task;
}

test('confirmed document and material detail show persisted overrides while history keeps the frozen prompt', async () => {
  const state = fixture(), prompt = '当前版本的持久化修改指令';
  state.projects[0].materialBatches[0].instructionOverrides = [{ versionId: 'v1', itemId: 'i1', finalPrompt: prompt, sourceTaskId: 'refine-task', updatedAt: '2026-12-11T00:00:00.000Z' }];
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('results-tab', { tab: 'document' });
  assert.match(h.markup(), new RegExp(prompt));
  assert.equal(h.state.planVersions.find(v => v.id === 'v1').items[0].finalPrompt, '头像框 prompt');
  await h.action('tab', { tab: 'run' }); await h.action('result-detail', { itemId: 'i1' });
  assert.match(h.markup(), new RegExp(prompt));
  assert.match(h.markup(), /头像框 prompt/);
  assert.equal(h.state.batchRuns[0].items[0].finalPrompt, '头像框 prompt');
});

test('cross-batch document view uses overrides from the viewed version batch', async () => {
  const state = groupedFixture(), v1Prompt = 'V1 批次自己的持久化修改';
  state.projects[0].materialBatches.find(batch => batch.id === 'b1').instructionOverrides = [{ versionId: 'v1', itemId: 'i1', finalPrompt: v1Prompt, sourceTaskId: 'refine-v1', updatedAt: '2026-12-11T00:00:00.000Z' }];
  state.projects[0].materialBatches.find(batch => batch.id === 'b2').instructionOverrides = [{ versionId: 'v2', itemId: 'i2', finalPrompt: 'V2 批次自己的持久化修改', sourceTaskId: 'refine-v2', updatedAt: '2026-12-11T00:00:00.000Z' }];
  const h = harness(undefined, state); await h.batch.open('p'); h.input('materialBatchId', 'b2');
  await h.action('open-document', { versionId: 'v1' });
  assert.equal(h.batch.state.batchId, 'b2'); assert.equal(h.batch.state.versionId, 'v1');
  assert.match(h.markup(), new RegExp(v1Prompt));
  assert.doesNotMatch(h.markup(), /V2 批次自己的持久化修改/);
  assert.equal(h.state.planVersions.find(version => version.id === 'v1').items[0].finalPrompt, '头像框 prompt');
});

test('request banner follows only the matching project task through each terminal state, without resending', async () => {
  for (const [status, expected] of [['succeeded', /已完成|已回复/], ['failed', /失败|未完成/], ['uncertain', /核对.*费用.*勿.*重/], ['cancelled', /取消/]]) {
    const h = harness((method, payload) => method === 'project.chat' ? {
      id: 'chat-task', requestId: payload.requestId, projectId: 'p', conversationId: 'c', materialBatchId: 'b1', status: 'queued',
    } : undefined, groupedFixture());
    await h.batch.open('p'); await h.action('select-batch', { batchId: 'b2' }); await h.action('select-batch', { batchId: 'b1' });
    h.input('chatPrompt', '整理素材'); await h.action('send');
    const banner = () => h.$('batch-notice').textContent;
    const task = h.state.tasks[0];
    task.status = 'running';
    h.state.tasks.push({ ...task, id: 'other', requestId: 'unrelated', status: 'succeeded' });
    h.batch.reconcile(); h.batch.render();
    assert.match(banner(), /正在整理/);
    task.status = status; h.batch.reconcile(); h.batch.render();
    assert.match(banner(), expected, status);
    assert.doesNotMatch(banner(), /正在整理/);
    assert.equal(h.calls.filter(c => c.method === 'project.chat').length, 1);
  }
});

test('request banner for single-image replies yields to a local confirmation even on later refreshes', async () => {
  const h = harness((method, payload, state) => {
    if (method === 'project.material.chat') return refineReply(state, payload);
    if (method === 'project.material.refinement.apply') {
      state.messages.at(-1).refinement.confirmedAt = 'today';
      state.projects[0].materialBatches[0].instructionOverrides = [{ ...payload, sourceTaskId: payload.taskId, finalPrompt: payload.expectedFinalPrompt }];
      return state.planVersions[0];
    }
  });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: '调整边框' }); await h.action('refine-send');
  const banner = () => h.$('batch-notice').textContent;
  assert.match(banner(), /已完成|已回复/);
  assert.doesNotMatch(banner(), /正在整理|已同步|已保存/);
  await h.action('refine-confirm', { taskId: 'refine-task' });
  assert.match(banner(), /已同步.*未生图/);
  const receipt = banner(); h.batch.reconcile(); h.batch.render();
  assert.equal(banner(), receipt);
  assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
});

test('request banner ignores a late recovery after a newer local save', async () => {
  const h = harness(method => { if (method === 'project.chat') throw Error('lost response'); });
  await h.batch.open('p'); h.input('chatPrompt', '讨论一下'); await h.action('send');
  const original = h.calls.find(c => c.method === 'project.chat').payload;
  await h.action('save-summary');
  assert.match(h.$('batch-notice').textContent, /已保存/);
  h.state.tasks.push({ id: 'late', conversationId: 'c', projectId: 'p', materialBatchId: 'b1', requestId: original.requestId, status: 'failed' });
  h.batch.reconcile(); h.batch.render();
  assert.match(h.$('batch-notice').textContent, /已保存/);
});

test('image discussion carries the selected source and does not alter instructions or generate automatically', async () => {
  const h = harness((method, payload, state) => method === 'project.material.chat' ? refineReply(state, payload) : undefined);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('result-detail', { itemId: 'i1' });
  assert.match(h.markup(), /和 AI 讨论修改/); await h.action('refine-open', { itemId: 'i1' });
  assert.ok(h.markup().includes('asset://local/a1')); assert.match(h.markup(), /头像框 prompt/);
  h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: '装饰少一点' }); await h.action('refine-send');
  const sent = h.calls.find(c => c.method === 'project.material.chat').payload;
  assert.deepEqual({ ...sent, requestId: undefined }, { projectId: 'p', materialBatchId: 'b1', itemId: 'i1', outputId: 'old', versionId: 'v1', modelBindingId: 'vision', prompt: '装饰少一点', requestId: undefined });
  assert.match(h.markup(), /更简洁的头像框/); assert.equal(h.state.planVersions[0].items[0].finalPrompt, '头像框 prompt');
  assert.equal(h.calls.some(c => ['plan.update','project.material.refinement.apply','batch.start'].includes(c.method)), false);
  await h.action('tab', { tab: 'plan' }); assert.doesNotMatch(h.markup(), /装饰少一点|已减少装饰/);
});

test('local confirmation revives only an acknowledged suggestion and refreshes a single-image preview without selecting a batch', async () => {
  const state = fixture(), list = state.projects[0].materialBatches[0], v = state.planVersions[0];
  list.activeMaterialListId = v.materialListId = 'bound-list'; list.materials[0].selected = false;
  const proposal = { itemId: 'i1', outputId: 'old', versionId: v.id, prompt: '把边框改成橙色' };
  state.tasks.push(refineReply(state, proposal));
  for (const [index, prompt] of ['确认', '确认新指令'].entries()) {
    const ack = refineReply(state, { ...proposal, prompt }, 'ack-' + index);
    ack.snapshot.prompt = prompt; delete state.messages.at(-1).refinement; state.tasks.push(ack);
  }
  let resolve;
  const h = harness((method, payload, data) => {
    if (method !== 'project.material.refinement.apply') return;
    return new Promise(done => { resolve = () => {
      const message = data.messages.find(m => m.taskId === payload.taskId && m.role === 'assistant');
      message.refinement.confirmedAt = 'today';
      list.instructionOverrides = [{ versionId: v.id, itemId: 'i1', sourceTaskId: payload.taskId, finalPrompt: payload.expectedFinalPrompt }];
      list.materials[0].description = payload.expectedFinalPrompt; list.materialsRevision++;
      Object.assign(message.refinement, { confirmedRevision: list.materialsRevision, confirmedListId: list.activeMaterialListId });
      done(v); // IPC returns the immutable plan, not the live instruction override.
    }; });
  }, state);
  const type = value => h.batch.input({ dataset: { batchRefineField: 'prompt' }, value });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  await h.action('pick-directory'); await new Promise(setImmediate);
  assert.match(h.markup(), /清单没有勾选项/);
  assert.match(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  // A removed discussion model need not be paid merely to confirm existing text.
  state.models.find(m => m.id === 'vision').enabled = false;
  type('确认新指令'); const first = h.action('refine-send');
  await h.action('refine-confirm', { taskId: 'refine-task' });
  assert.equal(typeof resolve, 'function'); resolve(); await first; await new Promise(setImmediate);
  assert.deepEqual(h.calls.find(c => c.method === 'project.material.refinement.apply').payload, {
    projectId:'p', materialBatchId:'b1', taskId:'refine-task', itemId:'i1', versionId:'v1',
    outputId:'old', expectedFinalPrompt:'更简洁的头像框'
  });
  assert.match(h.markup(), /已确认并保存/);
  assert.doesNotMatch(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  const review = h.calls.find(c => c.method === 'batch.review').payload;
  assert.deepEqual(review.itemIds, ['i1']); assert.deepEqual(review.forceItemIds, ['i1']);
  assert.equal(review.refinementTaskId, 'refine-task'); assert.equal(list.materials[0].selected, false);
  type('就按这版'); await h.action('refine-send');
  assert.equal(h.calls.filter(c => c.method === 'project.material.refinement.apply').length, 1);
  assert.equal(h.calls.some(c => ['project.material.chat', 'batch.start'].includes(c.method)), false);
  assert.doesNotMatch(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  await h.action('tab', { tab: 'doc' });
  assert.match(h.markup(), /更简洁的头像框/);
  await h.action('tab', { tab: 'materials' });
  assert.match(h.markup(), /单图指令已同步/);
  list.materialsRevision++; h.batch.render();
  assert.doesNotMatch(h.markup(), /单图指令已同步/);
});

test('a failed single-image preflight can be rechecked without starting a paid task', async () => {
  const state = fixture();
  state.tasks.push(refineReply(state, { itemId: 'i1', outputId: 'old', versionId: 'v1', prompt: '调整边框' }));
  let attempts = 0;
  const h = harness(method => {
    if (method === 'batch.review' && ++attempts === 1) throw Error('预览暂不可用');
  }, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  await h.action('pick-directory'); await new Promise(setImmediate);
  assert.match(h.markup(), /重新核对预览/);
  assert.match(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  await h.action('refine-review'); await new Promise(setImmediate);
  assert.equal(attempts, 2);
  assert.doesNotMatch(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  assert.equal(h.calls.some(c => ['project.material.chat', 'batch.start'].includes(c.method)), false);
});

test('confirmation needs a matching proposal, respects unsaved edits, and ignores questions or further edits', async () => {
  const state = fixture();
  const h = harness((method, payload, data) => method === 'project.material.chat' ? refineReply(data, payload, 'turn-' + data.tasks.length) : undefined, state);
  const type = value => h.batch.input({ dataset: { batchRefineField: 'prompt' }, value });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  type('确认'); await h.action('refine-send');
  assert.equal(h.calls.some(c => c.method === 'project.material.chat'), false);
  type('确认新指令？'); await h.action('refine-send');
  type('确认，再把边框改细一点'); await h.action('refine-send');
  assert.equal(h.calls.filter(c => c.method === 'project.material.chat').length, 2);
  type('确认');
  await h.action('refine-confirm', { taskId: 'turn-0' });
  h.batch.current().materialsDirty = true; await h.action('refine-send');
  h.batch.current().materialsDirty = false;
  h.batch.current().documents.set('v1', { dirty: true }); await h.action('refine-send');
  h.batch.current().documents.delete('v1');
  state.tasks.push(refineReply(state, { itemId: 'i1', outputId: 'old', versionId: 'v1', prompt: '改成蓝色' }, 'new-proposal'));
  await h.action('refine-send');
  assert.equal(h.calls.some(c => ['project.material.refinement.apply','batch.start'].includes(c.method)), false);
  assert.equal(h.calls.filter(c => c.method === 'project.material.chat').length, 2);
});

test('refinement generation requires confirmation and targets just the discussed image in the same version', async () => {
  let approve = false;
  const h = harness((method, payload, state) => {
    if (method === 'project.material.chat') return refineReply(state, payload);
    if (method === 'batch.prepare') return { versionId: payload.versionId, items: state.planVersions.find(v => v.id === payload.versionId).items.map(item => item.itemId === payload.itemIds[0] ? { ...copy(item), finalPrompt: '更简洁的头像框' } : copy(item)) };
    if (method === 'batch.start') return { id:'refine-run', projectId:'p', materialBatchId:'b1', status:'running', requestId:payload.requestId, refinementTaskId:payload.refinementTaskId, planVersionId:payload.versionId, items:[] };
  }, fixture(), async () => approve);
  await h.batch.open('p'); await h.action('tab', {tab:'run'}); await h.action('refine-open', {itemId:'i1'});
  h.batch.input({dataset:{batchRefineField:'prompt'},value:'装饰少一点'}); await h.action('refine-send'); await h.action('pick-directory');
  await new Promise(setImmediate);
  await h.action('refine-generate'); assert.equal(h.calls.some(c=>c.method==='batch.start'),false);
  approve=true; await h.action('refine-generate');
  assert.equal(h.calls.some(c=>['project.material.refinement.apply','plan.confirm'].includes(c.method)),false);
  const prepared = h.calls.find(c=>c.method==='batch.review').payload;
  assert.equal(prepared.versionId,'v1'); assert.equal(prepared.refinementTaskId,'refine-task');
  const started=h.calls.find(c=>c.method==='batch.start').payload;
  assert.equal(started.previewKey,'displayed-review');
  assert.deepEqual(started.itemIds,['i1']); assert.deepEqual(started.forceItemIds,['i1']);
  assert.equal(started.versionId,'v1'); assert.equal(started.refinementTaskId,'refine-task');
  assert.equal(h.state.planVersions.length,2);
  assert.equal(h.state.projects[0].materialBatches[0].resultSelections.i1.outputId,'old');
});

test('refinement chat authorizes only the shown single-image review without extra model or dialog', async () => {
  let dialogs = 0;
  const h = harness((method, payload, state) => {
    if (method === 'project.material.chat') return refineReply(state, payload);
    if (method === 'batch.start') return { id: 'chat-single-run', projectId: 'p', materialBatchId: 'b1', requestId: payload.requestId,
      refinementTaskId: payload.refinementTaskId, planVersionId: payload.versionId, status: 'running', items: [] };
  }, fixture(), async () => { dialogs++; return false; });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  const type = value => h.batch.input({ dataset: { batchRefineField: 'prompt' }, value });
  type('减少装饰'); await h.action('refine-send');
  type('就按这个生成'); await h.action('refine-send');
  assert.equal(h.calls.filter(c => c.method === 'batch.start').length, 0);
  await h.action('pick-directory');
  await new Promise(setImmediate);
  assert.match(h.markup(), /新增 1 次图片请求/);
  await h.action('refine-send'); // The old typed approval predates the review.
  assert.equal(h.calls.filter(c => c.method === 'batch.start').length, 0);
  type('就按这个生成'); await h.action('refine-send');
  const starts = h.calls.filter(c => c.method === 'batch.start');
  assert.equal(starts.length, 1); assert.deepEqual(starts[0].payload.itemIds, ['i1']);
  assert.equal(h.calls.filter(c => c.method === 'project.material.chat').length, 1); assert.equal(dialogs, 0);
});

test('accepted refinement generation is recovered from persisted runs after a lost receipt and restart', async () => {
  const state = fixture();
  const h = harness((method, payload, data) => {
    if (method === 'project.material.chat') return refineReply(data, payload);
    if (method === 'batch.prepare') return { versionId: payload.versionId, items: data.planVersions.find(v => v.id === payload.versionId).items.map(item => item.itemId === payload.itemIds[0] ? { ...copy(item), finalPrompt: '更简洁的头像框' } : copy(item)) };
    if (method === 'batch.start') {
      data.batchRuns.push({ id: 'accepted-refine-run', projectId: payload.projectId, materialBatchId: payload.materialBatchId, planVersionId: payload.versionId, refinementTaskId: payload.refinementTaskId, status: 'completed', requestId: payload.requestId, items: [{ ...copy(data.planVersions.find(v => v.id === payload.versionId).items[0]), finalPrompt: '更简洁的头像框' }] });
      throw Error('lost IPC receipt');
    }
  }, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: '减少装饰' }); await h.action('refine-send'); await h.action('pick-directory'); await new Promise(setImmediate); await h.action('refine-generate');
  assert.equal(h.calls.filter(c => c.method === 'batch.start').length, 1);
  // A fresh renderer has no session request map. Only persisted records remain.
  const restarted = harness(undefined, copy(h.state));
  await restarted.batch.open('p'); await restarted.action('tab', { tab: 'run' }); restarted.input('resultVersionId', 'v1'); await restarted.action('refine-open', { itemId: 'i1' });
  assert.equal(restarted.batch.current().requests.size, 0);
  assert.match(restarted.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  assert.match(restarted.markup(), /本版已提交/);
  await restarted.action('pick-directory'); await restarted.action('refine-generate');
  assert.equal(restarted.calls.some(c => ['project.material.refinement.apply', 'plan.confirm', 'batch.prepare', 'batch.start'].includes(c.method)), false);
  assert.equal(restarted.state.batchRuns.filter(r => r.planVersionId === 'v1' && r.refinementTaskId === 'refine-task').length, 1);
});

test('legacy applied refinement runs remain recognized after restart', async () => {
  const state = fixture(), task = refineReply(state, { itemId: 'i1', outputId: 'old', versionId: 'v1', prompt: '减少装饰' });
  state.tasks.push(task);
  state.planVersions.push({ ...copy(state.planVersions[0]), id: 'refined-v2', version: 2, sourceTaskId: task.id,
    items: [{ ...copy(state.planVersions[0].items[0]), finalPrompt: '更简洁的头像框' }] });
  state.batchRuns.push({ ...copy(state.batchRuns[0]), id: 'legacy-refine-run', planVersionId: 'refined-v2',
    items: [{ ...copy(state.batchRuns[0].items[0]), finalPrompt: '更简洁的头像框' }] });

  const h = harness(undefined, copy(state));
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  assert.match(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  assert.match(h.markup(), /本版已提交/);
});

test('refinement discussion uses the current draft while original-image context remains unchanged', async () => {
  const state = fixture();
  state.planVersions.push({ ...copy(state.planVersions[0]), id: 'new-draft', confirmedAt: null, items: [{ ...state.planVersions[0].items[0], finalPrompt: '后续草稿指令' }] });
  state.projects[0].materialBatches[0].draftVersionId = 'new-draft';
  const h = harness((method, payload, data) => method === 'project.material.chat' ? refineReply(data, payload) : undefined, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  assert.match(h.markup(), /头像框 prompt/);
  h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: '减少装饰' }); await h.action('refine-send');
  const sent = h.calls.find(c => c.method === 'project.material.chat').payload;
  assert.equal(sent.versionId, 'new-draft'); assert.equal(sent.outputId, 'old');
});

test('unrelated persisted generation never consumes another material refinement suggestion', async () => {
  const state = fixture(), task = refineReply(state, { itemId: 'i1', outputId: 'old', versionId: 'v1', prompt: '修改', requestId: 'chat-request' });
  state.tasks.push(task);
  state.planVersions.push({ ...copy(state.planVersions[0]), id: 'refined', sourceTaskId: task.id });
  state.batchRuns.push({ ...copy(state.batchRuns[0]), id: 'wrong-list', materialBatchId: 'b2', planVersionId: 'refined' }, { ...copy(state.batchRuns[0]), id: 'wrong-item', planVersionId: 'refined', items: [item('i9', '另一素材')] });
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  await h.action('pick-directory');
  await new Promise(setImmediate);
  assert.doesNotMatch(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
});

test('refinement transport retry is idempotent and delayed reply preserves newer input and navigation', async () => {
  let resolve, first=true;
  const h=harness((method,payload,state)=>{
    if(method!=='project.material.chat')return;
    if(first){first=false;throw Error('lost reply');}
    return new Promise(done=>{resolve=()=>done(refineReply(state,payload));});
  });
  await h.batch.open('p'); await h.action('tab',{tab:'run'}); await h.action('refine-open',{itemId:'i1'});
  h.batch.input({dataset:{batchRefineField:'prompt'},value:'装饰少一点'}); await h.action('refine-send');
  const pending=h.action('refine-send'); h.batch.input({dataset:{batchRefineField:'prompt'},value:'边框再细一点'});
  await h.action('select-batch',{batchId:'b2'}); resolve(); await pending;
  assert.equal(h.batch.state.batchId,'b2'); const calls=h.calls.filter(c=>c.method==='project.material.chat'); assert.deepEqual(calls[1].payload,calls[0].payload);
  await h.action('select-batch',{batchId:'b1'}); await h.action('refine-open',{itemId:'i1'});
  assert.match(h.markup(),/边框再细一点/);
});


test('latest incomplete refinement cannot regenerate with an older suggestion and non-vision models cannot send', async () => {
  let count = 0;
  const h = harness((method, payload, state) => {
    if (method === 'project.material.chat') return refineReply(state, payload, 'turn-' + ++count, count === 1 ? '新提示词' : '');
  });
  h.state.models.push({ id:'text-only', kind:'chat',enabled:true,providerId:'provider',name:'纯文字' });
  await h.batch.open('p'); await h.action('tab',{tab:'run'}); await h.action('refine-open',{itemId:'i1'});
  h.batch.input({dataset:{batchRefineField:'modelId'},value:'text-only'}); h.batch.input({dataset:{batchRefineField:'prompt'},value:'修改'});
  await h.action('refine-send'); assert.equal(h.calls.some(c=>c.method==='project.material.chat'),false);
  h.batch.input({dataset:{batchRefineField:'modelId'},value:'vision'}); await h.action('refine-send');
  h.batch.input({dataset:{batchRefineField:'prompt'},value:'再调整'}); await h.action('refine-send');
  assert.match(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
  assert.doesNotMatch(h.markup(), /最新建议指令/); await h.action('refine-generate');
  assert.equal(h.calls.some(c=>c.method==='project.material.refinement.apply'),false);
});

test('refinement recovered acceptance clears only its original draft and never sends again', async () => {
  const h = harness((method,payload,state)=>{
    if(method!=='project.material.chat')return;
    state.tasks.push(refineReply(state,payload)); throw Error('transport lost after acceptance');
  });
  await h.batch.open('p'); await h.action('tab',{tab:'run'}); await h.action('refine-open',{itemId:'i1'});
  h.batch.input({dataset:{batchRefineField:'prompt'},value:'修改'}); await h.action('refine-send');
  h.batch.reconcile(); h.batch.render(); await h.action('refine-send');
  assert.equal(h.calls.filter(c=>c.method==='project.material.chat').length,1);
  assert.match(h.markup(), /placeholder="例如：装饰少一点，边框再细一点"><\/textarea>/);
});

test('changing adopted source disables a previous refinement candidate and keeps per-item drafts separate', async () => {
  const state=fixture(); state.planVersions[0].items.push(item('i3','其他素材'));
  state.projects[0].materialBatches[0].resultSelections.i3={outputId:'other',type:'generated'};
  state.batchOutputs.push({...copy(state.batchOutputs[0]),id:'other',itemId:'i3'});
  const h=harness((method,payload,state)=>method==='project.material.chat'?refineReply(state,payload):undefined,state);
  await h.batch.open('p'); await h.action('tab',{tab:'run'}); await h.action('refine-open',{itemId:'i1'});
  h.batch.input({dataset:{batchRefineField:'prompt'},value:'修改'}); await h.action('refine-send');
  h.batch.input({dataset:{batchRefineField:'prompt'},value:'留下草稿'}); await h.action('refine-open',{itemId:'i3'});
  assert.doesNotMatch(h.markup(), /留下草稿|已减少装饰/);
  await h.action('refine-open',{itemId:'i1'}); assert.match(h.markup(), /留下草稿/);
  h.batch.input({dataset:{batchRefineField:'prompt'},value:''}); state.projects[0].materialBatches[0].resultSelections.i1.outputId='candidate'; h.batch.render();
  assert.match(h.markup(), /data-batch-action="refine-generate"[^>]*disabled/);
});

test('reopening with a cleared handoff shows the remaining adopted image and keeps the run paused', async () => {
  const state = independentFixture(), p = state.projects[0], owner = p.functionBatches[0];
  p.lastTab = 'run';
  Object.assign(owner, { draftVersionId: 'v1', generationVersionId: null });
  state.planVersions[1].deletedAt = '2026-12-10T12:00:00Z';
  p.materialBatches[0].versionResultSelections = { v1: { i1: { type: 'generated', outputId: 'old' } } };
  state.batchRuns[0].status = 'paused';
  state.batchOutputs.push({ ...state.batchOutputs[0], id: 'pending-check', generationStatus: 'uncertain', assetId: null });
  const h = harness(undefined, state);
  await h.batch.open('p');
  assert.equal(h.batch.current().resultVersionId, 'v1');
  assert.match(h.markup(), /value="v1" selected>v1/);
  assert.match(h.markup(), /已生成 1 项 · 未生成 0 项/);
  assert.match(h.markup(), /<img src="asset:\/\/local\/a1" alt="头像框"/);
  assert.match(h.markup(), /待人工核对/);
  assert.equal(h.batch.current().selected.size, 0);
  assert.equal(h.batch.current().runVersionId, '');
  assert.equal(owner.generationVersionId, null);
  assert.equal(state.batchRuns[0].status, 'paused');
  assert.deepEqual(h.calls, []);
});

test('refresh restores the confirmed result revision and preserves later manual browsing', async () => {
  const state = independentFixture(), owner = state.projects[0].functionBatches[0];
  owner.generationVersionId = null;
  const versions = state.planVersions;
  state.planVersions = [];
  state.projects[0].lastTab = 'run';
  const h = harness(undefined, state); await h.batch.open('p');
  assert.equal(h.batch.current().resultVersionId, '');
  state.planVersions = versions; h.batch.render();
  assert.equal(h.batch.current().resultVersionId, 'v1');
  assert.match(h.markup(), /已生成 1 项 · 未生成 0 项/);
  h.input('resultVersionId', 'v2'); h.batch.render();
  assert.equal(h.batch.current().resultVersionId, 'v2');
  assert.match(h.markup(), /已生成 0 项 · 未生成 1 项/);
  assert.equal(owner.generationVersionId, null);
  assert.deepEqual(h.calls, []);
});

test('result revision browsing keeps per-version selections and execution handoff independent', async () => {
  const h = harness(undefined, independentFixture()); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /data-batch-field="resultVersionId"/);
  await h.action('clear-selection');
  h.input('resultVersionId', 'v2');
  assert.match(h.markup(), /功法卡/); assert.doesNotMatch(h.markup(), /alt="头像框"/);
  assert.equal(h.batch.current().selected.has('i2'), true);
  await h.action('clear-selection');
  h.input('resultVersionId', 'v1');
  assert.equal(h.batch.current().selected.size, 0);
  assert.equal(h.batch.current().runVersionId, 'v1'); assert.equal(h.batch.state.versionId, 'v2');
  h.batch.current().busy = true; h.input('resultVersionId', 'v2');
  assert.equal(h.batch.current().resultVersionId, 'v2'); assert.equal(h.batch.current().runVersionId, 'v1');
  assert.equal(h.batch.current().selected.size, 0);
});

test('same item results and old pointers never leak across instruction revisions', async () => {
  const state = independentFixture(), old = state.planVersions[0], next = state.planVersions[1];
  next.items = [{ ...copy(old.items[0]), name: '修订二头像框' }]; next.materialBatchId = 'b1'; next.materialSnapshot = copy(old.materialSnapshot);
  state.batchOutputs.push({ ...copy(state.batchOutputs[0]), id: 'v2-output', assetId: 'a2', planVersionId: 'v2' });
  const source = state.projects[0].materialBatches[0]; source.versionResultSelections = { v2: { i1: { type: 'generated', outputId: 'v2-output' } } };
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  h.input('resultVersionId', 'v2'); await h.action('result-detail', { itemId: 'i1' });
  assert.match(h.markup(), /修订二头像框/); assert.match(h.markup(), /历史图片 · 1 张/);
  assert.match(h.markup(), /已生成 1 项/);
  h.input('resultVersionId', 'v1'); await h.action('result-detail', { itemId: 'i1' });
  assert.match(h.markup(), /历史图片 · 2 张/);
  delete source.versionResultSelections.v2;
  h.input('resultVersionId', 'v2');
  assert.match(h.markup(), /未生成 1 项/);
});

test('switching result revision while prepare waits discards stale preview and paid start', async () => {
  let release;
  const h = harness(method => method === 'batch.prepare' ? new Promise(resolve => { release = resolve; }) : undefined, independentFixture());
  await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  const d = h.batch.current(); d.directory = 'retained'; d.authorizationId = 'grant'; await h.action('select-all');
  const pending = h.action('redo-selected');
  for (let n = 0; n < 5 && !release; n++) await Promise.resolve();
  assert.equal(typeof release, 'function');
  h.input('resultVersionId', 'v2'); release({ items: [{ itemId: 'i1', selectedByDefault: true }] }); await pending;
  assert.equal(d.resultVersionId, 'v2'); assert.equal(d.prepared, null);
  assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
});

test('historical confirmed revision generates from its deleted source snapshot and keeps handoff', async () => {
  const state = independentFixture(), p = state.projects[0], f = p.functionBatches[0];
  Object.assign(f, { confirmedVersionId: 'v2', generationVersionId: 'v2', activeMaterialBatchId: 'b2' });
  p.activeBatchId = 'b2'; p.materialBatches[0].deleted = true;
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  assert.equal(h.batch.current().resultVersionId, 'v2');
  h.input('resultVersionId', 'v1'); const d = h.batch.current(); d.directory = 'retained'; d.authorizationId = 'grant';
  await h.action('select-all'); await h.action('redo-selected');
  const sent = h.calls.find(c => c.method === 'batch.start').payload;
  assert.equal(sent.versionId, 'v1'); assert.equal(sent.versionMode, 'selected'); assert.equal(sent.materialBatchId, 'b1');
  assert.deepEqual(sent.itemIds, ['i1']); assert.equal(f.generationVersionId, 'v2'); assert.equal(d.runVersionId, 'v2');
  assert.equal(h.batch.state.batchId, 'b2');
  d.runId = 'r1'; state.batchRuns[0].status = 'running'; h.batch.render();
  h.input('resultVersionId', 'v2'); await h.action('pause');
  assert.equal(h.calls.find(c => c.method === 'batch.pause').payload.runId, 'r1'); assert.equal(d.resultVersionId, 'v2');
});

test('version map presence blocks legacy pointer fallback and output run identifies legacy version', async () => {
  const state = independentFixture(), source = state.projects[0].materialBatches[0];
  delete state.batchOutputs[0].planVersionId;
  source.versionResultSelections = { v1: {} };
  const h = harness(undefined, state); await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /未生成 1 项/);
  delete source.versionResultSelections.v1; h.batch.render();
  assert.match(h.markup(), /已生成 1 项/); assert.match(h.markup(), /asset:\/\/local\/a1/);
});

test('explicit confirmation response does not steal result browsing changed while waiting', async () => {
  let release;
  const h = harness((method, payload, state) => method === 'plan.confirm' ? new Promise(resolve => { release = () => resolve(state.planVersions.find(v => v.id === payload.versionId)); }) : undefined, independentFixture());
  await h.batch.open('p'); h.input('versionId', 'v2');
  const pending = h.action('confirm'); assert.equal(typeof release, 'function');
  h.input('resultVersionId', 'v2'); h.input('resultVersionId', 'v1'); release(); await pending;
  assert.equal(h.batch.current().resultVersionId, 'v1'); assert.equal(h.batch.current().runVersionId, 'v2');
  assert.equal(h.batch.state.versionId, 'v2'); assert.equal(h.calls.some(c => c.method === 'batch.start'), false);
});

function independentFixture() {
  const state = groupedFixture(), p = state.projects[0], f = p.functionBatches[0];

  Object.assign(f, { draftVersionId: 'v2', confirmedVersionId: 'v1', generationVersionId: 'v1' });
  for (const v of state.planVersions) { v.functionBatchId = 'f1'; v.materialSnapshot = copy(p.materialBatches.find(b => b.id === v.materialBatchId)); }
  return state;
}

test('function document edits and handed-off generation remain independent of material selection', async () => {
  const h = harness(undefined, independentFixture()); await h.batch.open('p');
  h.state.planVersions.push({ ...copy(h.state.planVersions[0]), id: 'draft', version: 3, confirmedAt: null });
  h.input('versionId', 'draft'); h.input('commonRequirements', '未保存文档修改');
  const d = h.batch.current(); d.directory = 'retained'; d.authorizationId = 'grant'; d.quality = 'hd';
  await h.action('tab', { tab: 'run' }); await h.action('clear-selection');
  await h.action('select-batch', { batchId: 'b2' });
  assert.equal(h.batch.state.versionId, 'draft'); assert.equal(h.batch.current().runVersionId, 'v1');
  assert.equal(h.batch.current().documents.get('draft').commonRequirements, '未保存文档修改');
  assert.equal(h.batch.current().directory, 'retained'); assert.equal(h.batch.current().quality, 'hd');
  assert.equal(h.batch.current().selected.size, 0);
  await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /头像框/); assert.doesNotMatch(h.markup(), /data-batch-field="runVersionId"/);
  await h.action('prepare');
  const payload = h.calls.find(c => c.method === 'batch.prepare').payload;
  assert.equal(payload.materialBatchId, 'b1'); assert.equal(payload.versionId, 'v1');
  await h.action('tab', { tab: 'plan' }); h.input('versionId', 'v2');
  assert.equal(h.batch.current().runVersionId, 'v1');
  await h.action('select-function-batch', { functionBatchId: 'f2' }); assert.equal(h.batch.current().runVersionId, '');
  await h.action('select-function-batch', { functionBatchId: 'f1' }); assert.equal(h.batch.current().runVersionId, 'v1');
});

test('documents stay accessible after their source list is deleted without changing current materials', async () => {
  const state = independentFixture(); state.projects[0].materialBatches[0].deleted = true; state.projects[0].activeBatchId = 'b2'; state.projects[0].functionBatches[0].activeMaterialBatchId = 'b2';
  state.messages.push({ role: 'assistant', content: '历史文档', conversationId: 'c', functionBatchId: 'f1', materialBatchId: 'b1', planVersionId: 'v1' });
  const h = harness(undefined, state); await h.batch.open('p');
  assert.match(h.markup(), /data-batch-action="open-document"[^>]*data-version-id="v1"/);
  await h.action('open-document', { versionId: 'v1' });
  assert.equal(h.batch.state.versionId, 'v1'); assert.equal(h.batch.state.batchId, 'b2');
  assert.match(h.markup(), /头像框/);
  await h.action('tab', { tab: 'run' }); assert.match(h.markup(), /头像框/);
});

test('explicit handoff changes only generation revision and keeps history across lists', async () => {
  const h = harness((method, payload, state) => {
    if (method === 'plan.confirm') { state.projects[0].functionBatches[0].generationVersionId = payload.versionId; return state.planVersions.find(v => v.id === payload.versionId); }
  }, independentFixture());
  await h.batch.open('p'); h.input('versionId', 'v2');
  assert.equal(h.batch.current().runVersionId, 'v1');
  await h.action('confirm');
  assert.equal(h.batch.current().runVersionId, 'v2');
  assert.equal(h.batch.state.batchId, 'b1');
  assert.match(h.markup(), /功法卡/); assert.match(h.markup(), /执行历史 · 1 次/);
  await h.action('select-batch', { batchId: 'b2' });
  assert.equal(h.batch.current().runVersionId, 'v2');
});


test('modern image discussion uses the sent revision despite a newer document and different current materials', async () => {
  const h = harness((method, payload, state) => method === 'project.material.chat' ? refineReply(state, payload) : undefined, independentFixture());
  await h.batch.open('p'); await h.input('materialBatchId', 'b2');
  await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: '保留当前批次指令，减少装饰' }); await h.action('refine-send');
  const sent = h.calls.find(c => c.method === 'project.material.chat').payload;
  assert.equal(sent.versionId, 'v1'); assert.equal(sent.materialBatchId, 'b1');
  assert.equal(h.batch.state.batchId, 'b2'); assert.equal(h.state.projects[0].functionBatches[0].draftVersionId, 'v2');
  assert.equal(h.calls.some(c => ['plan.confirm', 'batch.start'].includes(c.method)), false);
});

function pendingDocumentSave() {
  const state = independentFixture();
  for (const id of ['draft-a', 'draft-b']) state.planVersions.push({ ...copy(state.planVersions[0]), id, version: state.planVersions.length + 1, confirmedAt: null });
  let complete;
  const h = harness((method, payload) => {
    if (method === 'plan.update') return new Promise(resolve => { complete = () => resolve({ ...copy(state.planVersions.find(v => v.id === payload.versionId)), ...copy(payload), id: 'saved-a', version: 5 }); });
  }, state);
  return { h, complete: () => complete() };
}

test('saving a document does not steal a different document selection while pending', async () => {
  const { h, complete } = pendingDocumentSave(); await h.batch.open('p');
  h.input('versionId', 'draft-a'); h.input('commonRequirements', '保存 A');
  const saving = h.action('save-document');
  h.input('versionId', 'draft-b'); h.input('commonRequirements', '继续编辑 B');
  complete(); await saving;
  assert.equal(h.batch.state.versionId, 'draft-b'); assert.equal(h.batch.current().versionId, 'draft-b');
  assert.equal(h.batch.current().documents.get('draft-b').commonRequirements, '继续编辑 B');
  assert.equal(h.batch.current().documents.has('draft-a'), false);
  assert.equal(h.state.projects[0].functionBatches[0].draftVersionId, 'saved-a');
  assert.equal(h.batch.current().runVersionId, 'v1');
});

test('saving a document preserves edits made after the submitted content snapshot', async () => {
  const { h, complete } = pendingDocumentSave(); await h.batch.open('p');
  h.input('versionId', 'draft-a'); h.input('commonRequirements', '已提交 A');
  const saving = h.action('save-document');
  h.input('commonRequirements', '提交之后的新修改');
  h.batch.input({ dataset: { batchItem: 'i1', itemField: 'name' }, value: '稍后修改的名称' });
  complete(); await saving;
  assert.equal(h.batch.state.versionId, 'draft-a');
  const doc = h.batch.current().documents.get('draft-a');
  assert.equal(doc.commonRequirements, '提交之后的新修改'); assert.equal(doc.dirty, true);
  assert.equal(doc.items[0].name, '稍后修改的名称');
  const saved = h.state.planVersions.find(v => v.id === 'saved-a');
  assert.equal(saved.commonRequirements, '已提交 A'); assert.equal(saved.items[0].name, '头像框');
});

test('saving unchanged pending edits follows the new document version', async () => {
  const { h, complete } = pendingDocumentSave(); await h.batch.open('p');
  h.input('versionId', 'draft-a'); h.input('commonRequirements', '保存 A');
  const saving = h.action('save-document'); complete(); await saving;
  assert.equal(h.batch.state.versionId, 'saved-a'); assert.equal(h.batch.current().documents.has('draft-a'), false);
});

test('sending another document preserves configured image model and generation settings', async () => {
  const state = independentFixture(); state.models.push({ ...copy(state.models.find(m => m.id === 'image')), id: 'alternate-image' });
  const h = harness((method, payload) => method === 'plan.confirm' ? state.planVersions.find(v => v.id === payload.versionId) : undefined, state);
  await h.batch.open('p'); h.input('versionId', 'v2');
  Object.assign(h.batch.current(), { imageModel: 'alternate-image', quality: 'hd', batchSize: 7, directory: 'retained', authorizationId: 'retained-grant' });
  await h.action('confirm');
  const d = h.batch.current();
  assert.equal(d.runVersionId, 'v2'); assert.equal(d.imageModel, 'alternate-image'); assert.equal(d.quality, 'hd');
  assert.equal(d.batchSize, 7); assert.equal(d.directory, 'retained'); assert.equal(d.authorizationId, 'retained-grant');
});

for (const stage of ['dialog', 'batch.review']) {
  test('switching result version during refinement ' + stage + ' stops subsequent generation', async () => {
    let release;
    const state = independentFixture();
    const h = harness((method, payload, data) => {
      if (method === 'project.material.chat') return refineReply(data, payload);
      if (method === 'batch.review' && stage === 'batch.review') {
        return new Promise(resolve => { release = () => resolve({ versionId: payload.versionId, items: [], requestCount: 1, previewKey: 'old-preview' }); });
      }
      if (method === stage) return new Promise(resolve => { release = () => resolve(undefined); });
    }, state, async () => stage === 'dialog' ? new Promise(resolve => { release = () => resolve(true); }) : true);
    await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
    h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: '减少装饰' });
    await h.action('refine-send'); await h.action('pick-directory');
    await new Promise(setImmediate);
    const pending = h.action('refine-generate');
    for (let n = 0; n < 40 && !release; n++) await Promise.resolve();
    assert.equal(typeof release, 'function', 'reached deferred stage');
    h.input('resultVersionId', 'v2'); release(); await pending;
    assert.equal(h.batch.current().resultVersionId, 'v2');
    assert.equal(h.batch.current().prepared, null);
    const forbidden = 'batch.start';
    assert.equal(h.calls.some(c => c.method === forbidden), false);
  });
}

test('legacy output adoption evidence remains visible when another version owns the old pointer', async () => {
  const state = independentFixture(), b = state.projects[0].materialBatches.find(row => row.id === 'b1');
  b.resultSelections = {}; b.outputChoices = { old: 'adopt' };
  const h = harness(undefined, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /已生成 1 项 · 未生成 0 项/);
  assert.ok(h.markup().includes('asset://local/a1'));
});

test('result version changes isolate refinement suggestions even when both versions reuse the same image', async () => {
  const state = independentFixture(), p = state.projects[0], b = p.materialBatches.find(b => b.id === 'b1');
  state.planVersions[1] = { ...copy(state.planVersions[0]), id: 'v2', version: 2 };
  b.versionResultSelections = { v1: { i1: { type: 'generated', outputId: 'old' } }, v2: { i1: { type: 'reuse', outputId: 'old', targetPlanVersionId: 'v2' } } };
  const h = harness((method, payload, data) => method === 'project.material.chat' ? refineReply(data, payload) : undefined, state);
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); await h.action('refine-open', { itemId: 'i1' });
  h.batch.input({ dataset: { batchRefineField: 'prompt' }, value: 'VERSION_ONE_DISCUSSION' }); await h.action('refine-send');
  assert.match(h.markup(), /更简洁的头像框/);
  h.input('resultVersionId', 'v2'); await h.action('refine-open', { itemId: 'i1' });
  assert.doesNotMatch(h.markup(), /VERSION_ONE_DISCUSSION|更简洁的头像框/);
  await h.action('refine-generate');
  assert.equal(h.calls.some(c => c.method === 'project.material.refinement.apply'), false);
  h.input('resultVersionId', 'v1'); await h.action('refine-open', { itemId: 'i1' });
  assert.match(h.markup(), /更简洁的头像框/);
});


test('history selection uses scoped revision and local document creation makes no model request', async () => {
  const state = fixture(), b = state.projects[0].materialBatches[0];
  b.materialLists = [{ id: 'list1', number: 1, materials: copy(b.materials) }, { id: 'list2', number: 2, materials: copy(b.materials) }]; b.activeMaterialListId = 'list2';
  const h = harness((method, payload, data) => {
    if (method === 'project.materials.selectVersion') { const p = copy(data.projects[0]); p.materialBatches[0].activeMaterialListId = payload.materialListId; p.materialBatches[0].materialsRevision++; return p; }
    if (method === 'plan.create') return { ...copy(data.planVersions[0]), id: 'local', version: 3, confirmedAt: null, items: [{ ...copy(data.planVersions[0].items[0]), finalPrompt: '' }] };
  }, state);
  await h.batch.open('p'); await h.action('results-tab', { tab: 'materials' }); assert.match(h.markup(), /data-batch-field="materialListId"/);
  await h.input('materialListId', 'list1');
  assert.deepEqual(h.calls.find(c => c.method === 'project.materials.selectVersion').payload, { projectId: 'p', materialBatchId: 'b1', revision: 1, materialListId: 'list1' });
  await h.action('results-tab', { tab: 'document' }); assert.match(h.markup(), /data-batch-action="new-document"/);
  await h.action('new-document'); assert.equal(h.batch.state.versionId, 'local');
  assert.equal(h.calls.filter(c => c.method === 'plan.create').length, 1); assert.equal(h.calls.some(c => c.method === 'plan.generate'), false);
});
