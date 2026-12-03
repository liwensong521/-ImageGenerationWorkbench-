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
  for (const file of ['batch-workspace.js', 'batch.js']) { const p = path.join(__dirname, '../app/renderer', file); if (fs.existsSync(p)) vm.runInContext(fs.readFileSync(p, 'utf8'), context); }
  const api = async (method, payload = {}) => {
    calls.push({ method, payload: copy(payload) });
    if (invoke) { const result = await invoke(method, payload, state); if (result !== undefined) return result; }
    if (method === 'project.batch.select') { const p = state.projects[0], b = p.materialBatches.find(b => b.id === payload.batchId); return { ...p, ...copy(b), id: p.id, name: p.name, activeBatchId: b.id }; }
    if (method === 'project.update') return state.projects[0];
    if (method === 'batch.pickDirectory') return { directory: 'chosen', authorizationId: 'grant' };
    if (method === 'batch.prepare') return { materialBatchId: payload.materialBatchId, versionId: payload.versionId, items: state.planVersions.find(v => v.id === payload.versionId).items.map(i => ({ ...i, selectedByDefault: payload.materialBatchId === 'b2', reusable: payload.materialBatchId === 'b1', currentOutputId: payload.materialBatchId === 'b1' ? 'old' : null })) };
    throw Error('Unexpected IPC ' + method);
  };
  const batch = context.createBatchUI({ $, data: state, ui, api, refresh: async () => { batch.reconcile(); batch.render(); }, showView: view => { ui.view = view; }, escapeHtml: esc, toast: text => notices.push(text), confirmAction: confirm, renderTask: () => '', safeAssetUrl: a => a?.missing ? '' : a?.url || '', formatTime: t => t || '' });
  return { batch, $, calls, notices, state, action: (action, extra = {}) => batch.click({ batchAction: action, ...extra }), input: (key, value) => batch.input({ dataset: { batchField: key }, value }), check: (key, id, checked) => batch.input({ dataset: { [key]: id }, checked }), markup: () => $('batch-content').innerHTML };
}

test('batch switch scopes messages, documents, execution and preserves per-batch drafts and manual checks', async () => {
  const h = harness(); await h.batch.open('p'); h.input('chatPrompt', 'V1 UNSENT'); h.check('batchSelect', 'i1', true);
  await h.action('select-batch', { batchId: 'b2' });
  assert.match(h.markup(), /SECOND BATCH ONLY/); assert.doesNotMatch(h.markup(), /FIRST BATCH ONLY/);
  assert.equal(h.batch.current().chatPrompt, ''); assert.equal(h.batch.current().selected.has('i1'), false);
  h.input('chatPrompt', 'V2 UNSENT'); await h.action('tab', { tab: 'run' });
  assert.match(h.markup(), /功法卡/); assert.doesNotMatch(h.markup(), /头像框/);
  assert.match(h.$('material-batch-tabs').innerHTML, /V1/); assert.match(h.$('material-batch-tabs').innerHTML, /V2/);
  await h.action('select-batch', { batchId: 'b1' }); assert.equal(h.batch.current().chatPrompt, 'V1 UNSENT'); assert.equal(h.batch.current().selected.has('i1'), true);
  assert.deepEqual(h.calls.filter(c => c.method === 'project.batch.select').map(c => c.payload), [{ projectId: 'p', batchId: 'b2' }, { projectId: 'p', batchId: 'b1' }]);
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
  assert.deepEqual(h.calls.find(c => c.method === 'batch.output.choose').payload, { projectId: 'p', materialBatchId: 'b1', itemId: 'i1', outputId: 'candidate', action: 'keep' });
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

test('edited selected prompts save a new confirmed revision before one explicit paid start', async () => {
  const h = harness(async (method, payload) => {
    if (method === 'plan.update') return { ...fixture().planVersions[0], id: 'edited', version: 3, confirmedAt: null, items: copy(payload.items) };
    if (method === 'plan.confirm') return { ...fixture().planVersions[0], id: 'edited', version: 3, items: [item('i1', '头像框')] };
    if (method === 'batch.start') return { id: 'edit-run', projectId: 'p', materialBatchId: 'b1', status: 'running', requestId: payload.requestId, items: [] };
  }); await h.batch.open('p'); h.check('batchSelect', 'i1', true); await h.action('edit-selected');
  assert.equal(h.calls.some(c => c.method === 'batch.start'), false); h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'thin gold frame' });
  await h.action('pick-directory'); await h.action('generate-edited');
  const update = h.calls.find(c => c.method === 'plan.update'); assert.equal(update.payload.items[0].finalPrompt, 'thin gold frame'); assert.equal(update.payload.materialBatchId, 'b1');
  const start = h.calls.find(c => c.method === 'batch.start'); assert.equal(start.payload.versionId, 'edited'); assert.deepEqual(start.payload.forceItemIds, ['i1']); assert.equal(h.state.planVersions.find(v => v.id === 'v1').items[0].finalPrompt, '头像框 prompt');
});

test('reuse is explicitly pinned to another batch adopted output and source changes require another click', async () => {
  const h = harness(async (method, payload) => method === 'project.material.reuse' ? { projectId: 'p', materialBatchId: 'b2', items: [{ itemId: 'i2', currentOutputId: payload.sourceOutputId, source: { type: 'reuse', outputId: payload.sourceOutputId }, candidates: [], history: [] }] } : undefined);
  await h.batch.open('p'); await h.action('select-batch', { batchId: 'b2' }); await h.action('tab', { tab: 'run' }); await h.action('result-detail', { itemId: 'i2' }); h.input('reuseOutputId', 'old'); await h.action('reuse-output', { itemId: 'i2' });
  assert.deepEqual(h.calls.find(c => c.method === 'project.material.reuse').payload, { projectId: 'p', materialBatchId: 'b2', itemId: 'i2', sourceOutputId: 'old' });
  const p = h.state.projects[0]; p.materialBatches[0].resultSelections.i1.outputId = 'candidate'; p.materialBatches[0].outputChoices.candidate = 'adopt'; h.batch.render();
  assert.equal(p.materialBatches[1].resultSelections.i2.outputId, 'old'); assert.match(h.markup(), /来源有新图/); assert.equal(h.calls.filter(c => c.method === 'project.material.reuse').length, 1);
  await h.action('update-reuse', { itemId: 'i2' }); assert.equal(h.calls.filter(c => c.method === 'project.material.reuse').at(-1).payload.sourceOutputId, 'candidate');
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
  const state = fixture(); state.planVersions[0].items.push(item('i3', '法术图标')); state.projects[0].materialBatches[0].resultSelections.i3 = { type: 'reuse', outputId: 'old' };
  const h = harness((method, payload) => {
    if (method === 'batch.redoSelected.prepare') return { projectId: 'p', materialBatchId: 'b1', canStart: true, newImageCount: 2, groups: [{ key: 'g1', provider: { name: '原供应商' }, model: { name: '原模型' }, quality: 'hd', itemIds: ['i1', 'i3'] }], items: [] };
    if (method === 'batch.redoSelected.start') throw Error('lost response');
  }, state);
  await h.batch.open('p'); h.check('batchSelect', 'i1', true); h.check('batchSelect', 'i3', true); await h.action('pick-directory');
  h.input('imageModel', 'different-current-model'); h.input('runVersionId', 'different-current-version');
  await h.action('redo-original-selected'); await h.action('redo-original-selected');
  const sent = h.calls.filter(c => c.method === 'batch.redoSelected.start'); assert.equal(sent.length, 2); assert.equal(sent[0].payload.requestId, sent[1].payload.requestId);
  assert.deepEqual(sent[0].payload.selections, [{ itemId: 'i1', currentOutputId: 'old' }, { itemId: 'i3', currentOutputId: 'old' }]);
  assert.equal(sent[0].payload.modelBindingId, undefined); assert.equal(sent[0].payload.versionId, undefined); assert.equal(sent[0].payload.outputAuthorizationId, 'grant'); assert.equal(sent[0].payload.materialBatchId, 'b1');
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


test('accepted edited generation preserves text entered while the submitted revision is saving', async () => {
  let accept, entered; const saving = new Promise(resolve => { entered = resolve; });
  const h = harness((method, payload, state) => {
    if (method === 'plan.update') return new Promise(resolve => { accept = () => resolve({ ...copy(state.planVersions[0]), id: 'edited', version: 3, confirmedAt: null, items: copy(payload.items) }); entered(); });
    if (method === 'plan.confirm') return { ...copy(state.planVersions.find(v => v.id === payload.versionId)), confirmedAt: 'now' };
    if (method === 'batch.start') return { id: 'edited-run', projectId: 'p', materialBatchId: 'b1', status: 'running', requestId: payload.requestId, items: [] };
  });
  await h.batch.open('p'); await h.action('tab', { tab: 'run' }); h.check('batchSelect', 'i1', true); await h.action('edit-selected'); await h.action('pick-directory');
  h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'submitted A' }); const pending = h.action('generate-edited'); await saving;
  h.batch.input({ dataset: { batchEditPrompt: 'i1' }, value: 'unsent B' }); accept(); await pending;
  assert.equal(h.calls.find(c => c.method === 'plan.update').payload.items[0].finalPrompt, 'submitted A');
  assert.equal(h.state.planVersions.find(v => v.id === 'edited').items[0].finalPrompt, 'submitted A');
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
