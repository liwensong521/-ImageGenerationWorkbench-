'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

// Run the shipped renderers, not the prototype. The IPC stub never dispatches
// a generation request, and records every method so unexpected work fails.
function workspace(groupPreview, onBatch) {
  const materials = ['frame', 'mark'].map(id => ({ id, name: id, selected: true }));
  const list = {
    id: 'list', number: 8, functionBatchId: 'function', activeMaterialListId: 'reply',
    materials, materialsRevision: 2, materialLists: [{ id: 'reply', number: 6, materials }],
    resultSelections: { frame: { type: 'generated', outputId: 'out' } }
  };
  const owner = { id: 'function', name: '图标', activeMaterialBatchId: list.id,
    draftVersionId: 'document', confirmedVersionId: 'document', generationVersionId: 'document' };
  const project = { id: 'project', name: '图标策划', conversationId: 'chat',
    materialBatches: [list], activeBatchId: list.id, activeFunctionBatchId: owner.id, functionBatches: [owner] };
  const scope = { projectId: project.id, materialBatchId: list.id, functionBatchId: owner.id };
  const items = materials.map((m, index) => ({ itemId: m.id, name: m.name, number: index + 1,
    group: '图标', size: '1024x1024', count: 1, scene: m.name, finalPrompt: '当前-' + m.id, referenceAssetIds: [] }));
  const version = { id: 'document', ...scope, materialListId: 'reply', version: 4,
    title: '图标指令', expectedCount: 2, items, questions: [], commonRequirements: '透明背景',
    confirmedAt: 'now', confirmedModelBindingId: 'image' };
  const run = { id: 'run', ...scope, planVersionId: version.id, planVersion: 4,
    items: [{ ...items[0], finalPrompt: '原请求快照' }], status: 'completed', outputDirectory: 'fixture-output' };
  const data = {
    projects: [project], planVersions: [version], batchRuns: [run], messages: [], tasks: [], documents: [],
    settings: {}, assets: [{ id: 'asset', url: 'asset://local/asset' }],
    batchOutputs: [{ id: 'out', ...scope, planVersionId: version.id, runId: run.id,
      itemId: 'frame', assetId: 'asset', generationStatus: 'succeeded', saveStatus: 'failed' }],
    providers: [{ id: 'provider', enabled: true, name: '测试' }],
    models: ['chat', 'image'].map(kind => ({ id: kind, kind, name: kind, enabled: true, vision: true,
      providerId: 'provider', sizes: ['1024x1024'] }))
  };
  const nodes = new Map(), calls = [];
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { scrollTop: 0, querySelector: () => null, querySelectorAll: () => [] });
    return nodes.get(id);
  };
  const context = vm.createContext({ crypto: require('node:crypto'), document: { addEventListener() {}, activeElement: null } });
  for (const name of ['batch-refinement.js', 'batch-workspace.js', 'batch.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer', name), 'utf8'), context);
  }
  const batch = context.createBatchUI({
    $, data, ui: { view: 'batch', acceptedTasks: new Map() }, showView() {}, toast() {}, formatTime: () => '',
    safeAssetUrl: a => a?.url || '', renderTask: () => '',
    escapeHtml: value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;'),
    refresh: async () => batch.render(), confirmAction: async () => true,
    api: async (method, payload) => {
      calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) });
      if (method === 'project.update') return project;
      if (method === 'batch.redoSelected.prepare' && groupPreview) return groupPreview;
      if (method.startsWith('batch.') && onBatch) return onBatch(method, payload);
      if (method === 'project.archive') return { ...project, archived: true };
      if (method === 'asset.exportMany') return { saved: true };
      if (method === 'project.material.reuse') return {
        projectId: payload.projectId, materialBatchId: payload.materialBatchId,
        items: [{ itemId: payload.itemId, currentOutputId: payload.sourceOutputId, source: { type: 'reuse' } }]
      };
      throw Error('Unexpected IPC: ' + method);
    }
  });
  const click = (batchAction, rest) => batch.click({ batchAction, ...rest });
  const input = (batchField, value) => batch.input({ dataset: { batchField }, value });
  return { batch, $, data, calls, click, input, tab: tab => click('tab', { tab }), html: () => $('batch-content').innerHTML };
}

test('R2 stage routing keeps the four independent IDs, preserves the composer and never submits a job', async () => {
  const h = workspace(); await h.batch.open('project');
  const header = h.$('batch-project-state').innerHTML;
  for (const key of ['function', 'list', 'reply', 'document']) assert.ok(header.includes('data-' + key + '-id="' + key + '"'));
  assert.match(header, /清单 V8 · 回复 6/); assert.match(header, /指令 v4 · 已确认/);
  h.input('chatPrompt', '还在编辑');
  for (const [page, marker] of [['materials', 'material-stage'], ['doc', 'document-jump'], ['run', 'batch-result-grid'],
    ['history', 'batch-history-page'], ['plan', '还在编辑']]) {
    await h.tab(page); assert.ok(h.html().includes(marker), page);
    const nav = h.$('batch-tabs').innerHTML;
    assert.equal(nav.match(/aria-selected="true"/g).length, 1);
    assert.ok(nav.match(/<button[^>]*aria-selected="true"[^>]*>/)[0].includes('data-tab="' + page + '"'));
  }
  assert.deepEqual(h.calls.map(c => c.method), Array(5).fill('project.update'));
  assert.deepEqual(h.calls.map(c => c.payload.lastTab), ['plan', 'plan', 'run', 'run', 'plan']);
});

test('R2 export selects usable results, then history exposes the exact request and no-charge save recovery', async () => {
  const h = workspace(); await h.batch.open('project'); await h.tab('run');
  assert.deepEqual([...h.batch.current().selected], ['mark']);
  await h.click('select-existing'); await h.click('export-selected');
  assert.deepEqual(h.calls.at(-1), { method: 'asset.exportMany', payload: { ids: ['asset'] } });
  await h.tab('history');
  for (const text of ['原请求快照', 'fixture-output', 'retry-save', 'relocate-save', 'data-run-document-id="document"']) {
    assert.ok(h.html().includes(text), text);
  }
  assert.ok(h.calls.every(c => ['project.update', 'asset.exportMany'].includes(c.method)));
});

test('R2 explicit generation reference uses current list, and archive is confirmed from the project list', async () => {
  const h = workspace(); await h.batch.open('project'); await h.click('results-tab', { tab: 'summary' });
  assert.match(h.html(), /共享生成参考图/); assert.deepEqual(h.calls, []);
  h.input('referenceToAdd', 'asset'); await h.click('add-reference');
  assert.equal(h.calls[0].payload.materialBatchId, 'list');
  assert.deepEqual(h.calls[0].payload.referenceAssetIds, ['asset']);
  await h.click('list'); h.input('projectSearch', 'no match'); assert.match(h.html(), /没有匹配的项目/);
  h.input('projectSearch', '图标'); assert.match(h.html(), /data-batch-action="archive"/);
  await h.click('archive', { projectId: 'project' });
  assert.deepEqual(h.calls.at(-1), { method: 'project.archive', payload: { id: 'project' } });
  await h.click('list-archived'); assert.match(h.html(), /图标策划/);
});

test('R2 original request groups with equal display labels show the actual members, and choosing never submits', async () => {
  const groups = ['frame', 'mark'].map((id, index) => ({
    key: 'group-' + index, provider: { id: 'provider-' + index, name: '同名渠道', baseUrl: 'https://example.invalid' },
    model: { id: 'model-' + index, name: '同名模型' }, quality: 'hd', itemIds: [id]
  }));
  const h = workspace({ projectId: 'project', materialBatchId: 'list', canStart: false, groups });
  const data = h.data;
  data.planVersions[0].items[0].name = '圆框<金色>';
  data.planVersions[0].items[1].name = '徽记';
  data.batchOutputs[0].saveStatus = 'saved';
  data.assets.push({ id: 'second', url: 'asset://local/second' });
  data.batchOutputs.push({ ...data.batchOutputs[0], id: 'next', itemId: 'mark', assetId: 'second' });
  data.projects[0].materialBatches[0].resultSelections.mark = { type: 'generated', outputId: 'next' };
  await h.batch.open('project'); await h.tab('run');
  Object.assign(h.batch.current(), { directory: 'mock', authorizationId: 'fixture' });
  await h.click('select-all'); await h.click('redo-original-selected');
  const cards = h.html().match(/<article class="batch-original-group">[\s\S]*?<\/article>/g);
  assert.equal(cards.length, 2);
  assert.match(cards[0], /第 1 组[\s\S]*#1 圆框&lt;金色&gt;/);
  assert.match(cards[1], /第 2 组[\s\S]*#2 徽记/);
  assert.doesNotMatch(cards.join(''), /example\.invalid|<金色>/);
  await h.click('select-original-group', { groupKey: 'group-1' });
  assert.deepEqual([...h.batch.current().selected], ['mark']);
  assert.deepEqual(h.calls.map(c => c.method), ['project.update', 'batch.redoSelected.prepare']);
});

function revisedSourceFixture() {
  const h = workspace(), { data } = h;
  const project = data.projects[0], target = project.materialBatches[0];
  const item = { ...data.planVersions[0].items[0] };
  const first = { ...data.planVersions[0], id: 'v1-A', materialBatchId: 'source',
    materialListId: 'source-reply', items: [item], version: 1 };
  const next = { ...first, id: 'v1-B', supersedes: first.id };
  first.supersededBy = next.id;
  data.planVersions.push(first, next);
  const old = data.batchOutputs[0];
  Object.assign(old, { materialBatchId: 'source', planVersionId: first.id, saveStatus: 'saved', snapshot: { size: item.size } });
  data.assets.push({ id: 'candidate-image', url: 'asset://local/candidate-image' });
  const candidate = { ...old, id: 'candidate', planVersionId: next.id, assetId: 'candidate-image' };
  data.batchOutputs.push(candidate);
  const selection = outputId => ({ type: 'generated', outputId });
  const source = { id: 'source', number: 1, functionBatchId: 'function', materials: target.materials,
    versionResultSelections: { 'v1-A': { frame: selection(old.id) }, 'v1-B': { frame: selection(candidate.id) } } };
  project.materialBatches.push(source);
  target.versionResultSelections = { document: { frame: { type: 'reuse', outputId: old.id, targetPlanVersionId: 'document', targetSize: item.size } } };
  return { h, next, candidate, source, target };
}

test('a newer adoption on the same logical source is offered, but only the explicit click updates reuse', async () => {
  const { h, target } = revisedSourceFixture();
  await h.batch.open('project'); await h.tab('run'); await h.click('result-detail', { itemId: 'frame' });
  assert.match(h.html(), /来源有新图/); assert.match(h.html(), /data-batch-action="update-reuse"/);
  assert.equal(target.versionResultSelections.document.frame.outputId, 'out');
  assert.equal(h.calls.length, 1);
  await h.click('update-reuse', { itemId: 'frame' });
  assert.deepEqual(h.calls[1], { method: 'project.material.reuse', payload: {
    projectId: 'project', materialBatchId: 'list', versionId: 'document', itemId: 'frame', sourceOutputId: 'candidate'
  } });
  assert.equal(target.versionResultSelections.document.frame.outputId, 'candidate');
});

test('a matching ordinal alone, a broken source chain, an invalid asset or a kept candidate cannot offer a reuse update', async () => {
  for (const alter of [
    ({ next }) => { next.materialBatchId = 'different-list'; },
    ({ next }) => { next.materialListId = 'different-reply'; },
    ({ next }) => { next.supersedes = 'other'; },
    ({ next }) => { next.deletedAt = 'now'; },
    ({ candidate }) => { candidate.snapshot = { size: '256x512' }; },
    ({ candidate }) => { candidate.assetId = 'missing'; },
    ({ source }) => { source.versionResultSelections['v1-B'].frame.outputId = 'out'; }
  ]) {
    const fixture = revisedSourceFixture(), { h, target } = fixture; alter(fixture);
    await h.batch.open('project'); await h.tab('run'); await h.click('result-detail', { itemId: 'frame' });
    assert.doesNotMatch(h.html(), /来源有新图|data-batch-action="update-reuse"/);
    await h.click('update-reuse', { itemId: 'frame' });
    assert.equal(target.versionResultSelections.document.frame.outputId, 'out');
    assert.deepEqual(h.calls.map(c => c.method), ['project.update']);
  }
});

// Frozen run data is separate from the currently checked items and settings.
async function pausedWorkspace(options = {}) {
  const h = workspace(null, (method, payload) => {
    if (method === 'batch.pickDirectory') return { directory: 'original-root', authorizationId: 'run-token' };
    if (method === 'batch.prepare') return { items: [] };
    if (method === 'batch.start') return { ...run, id: 'new', requestId: payload.requestId, status: 'running' };
    if (method === 'batch.resume') {
      const active = h.data.batchRuns.find(r => r.id === payload.runId);
      const next = active.items.filter(i => i.status === 'pending').slice(0, active.batchSize);
      for (const item of next) Object.assign(item, { status: 'succeeded', saveStatus: 'saved' });
      return { ...active, status: active.items.some(i => i.status === 'pending') ? 'paused' : 'completed' };
    }
    throw Error('Unexpected IPC: ' + method);
  });
  const run = h.data.batchRuns[0], doc = h.data.planVersions[0];
  const rows = Array.from({ length: 10 }, (_, i) => ({ ...doc.items[1], itemId: 'split-' + i, name: '职业' + i }));
  doc.items = rows; doc.expectedCount = rows.length;
  Object.assign(run, {
    id: 'original', status: 'paused', pauseReason: 'batch-complete', mode: 'batch', batchSize: 4,
    items: rows.map((row, i) => ({ ...row, status: i < 4 ? 'succeeded' : 'pending', saveStatus: i < 4 ? 'saved' : 'pending' })),
    ...options
  });
  await h.batch.open('project'); await h.tab('run');
  const d = h.batch.current();
  Object.assign(d, { directory: 'other-root', authorizationId: 'not-for-this-run', batchSize: 9 });
  d.requests.set('start', { table: 'batchRuns', requestId: 'first-request', accepted: run.id, finished: false });
  return { ...h, run, doc, d, resume: (pendingCount = '6', runId = run.id) => h.click('resume-next', { runId, pendingCount }),
    methods: () => h.calls.filter(c => c.method.startsWith('batch.')) };
}

test('R2 grid continues 4+4+2 on the exact paused run, not the selected history or current configuration', async () => {
  const h = await pausedWorkspace();
  h.data.batchRuns.push({ ...h.run, id: 'other', planVersionId: 'different-physical-doc' });
  h.input('runId', 'other');
  assert.match(h.html(), /data-batch-action="resume-next" data-run-id="original" data-pending-count="6"[^>]*>继续下一批 · 4 项/);
  assert.doesNotMatch(h.html(), /data-batch-action="redo-selected"/);
  await h.click('redo-selected');
  assert.match(h.d.notice, /执行历史.*未新建/);
  assert.deepEqual(h.methods(), []);
  await h.resume();
  assert.match(h.html(), /继续下一批 · 2 项/);
  await h.resume(); // Stale event from the first pause.
  assert.equal(h.methods().length, 1);
  await h.resume('2');
  assert.doesNotMatch(h.html(), /继续下一批/);
  assert.deepEqual(h.methods(), Array(2).fill({ method: 'batch.resume', payload: { runId: 'original' } }));
});

test('R2 restart requires the original run folder grant and a separate continuation click', async () => {
  const h = await pausedWorkspace({ outputNeedsSelection: true });
  h.d.requests.clear();
  assert.match(h.html(), /data-batch-action="pick-run-directory" data-run-id="original"/);
  assert.doesNotMatch(h.html(), /data-batch-action="resume-next"/);
  await h.resume();
  await h.click('redo-selected');
  assert.deepEqual(h.methods(), []);
  await h.click('pick-run-directory', { runId: 'original', pendingCount: '6', resumeSource: 'grid' });
  assert.deepEqual(h.methods(), [{ method: 'batch.pickDirectory', payload: { runId: 'original' } }]);
  assert.match(h.html(), /继续下一批 · 4 项/);
  await h.resume();
  assert.deepEqual(h.methods().at(-1), { method: 'batch.resume', payload: {
    runId: 'original', outputDirectory: 'original-root', outputAuthorizationId: 'run-token'
  } });
});

test('R2 ambiguous paused records require explicit history choice; no newest-run fallback', async () => {
  const h = await pausedWorkspace();
  h.data.batchRuns.push({ ...h.run, id: 'second' });
  h.batch.render();
  assert.match(h.html(), /有多条暂停记录/);
  assert.doesNotMatch(h.html(), /data-batch-action="resume-next"/);
  await h.resume(); await h.tab('history'); await h.click('resume');
  assert.deepEqual(h.methods(), []);
  assert.match(h.html(), /选择执行记录/);
  h.input('runId', 'second'); await h.click('resume');
  assert.deepEqual(h.methods(), [{ method: 'batch.resume', payload: { runId: 'second' } }]);
});

test('R2 stale, failed, uncertain, unsaved and unrelated paused work never grants or resumes via the grid', async () => {
  for (const alter of [
    h => { h.run.items[0].status = 'failed'; },
    h => { h.run.items[0].status = 'uncertain'; },
    h => { h.run.items[0].saveStatus = 'failed'; },
    h => { h.run.items[0].saveStatus = 'pending'; },
    h => { h.run.materialBatchId = 'other-list'; },
    h => { h.run.planVersionId = 'other-doc'; },
    h => { h.run.functionBatchId = 'other-function'; },
    h => { h.run.projectId = 'other-project'; },
    h => { h.run.pauseReason = 'interrupted'; }
  ]) {
    const h = await pausedWorkspace();
    alter(h); h.batch.render();
    assert.doesNotMatch(h.html(), /data-batch-action="resume-next"/);
    await h.resume(); assert.deepEqual(h.methods(), []);
  }
});

test('R2 separately confirmed nonoverlapping rows may start a new job despite a paused session request', async () => {
  const h = await pausedWorkspace();
  h.doc.items.push({ ...h.doc.items[0], itemId: 'extra' });
  await h.click('clear-selection');
  h.batch.input({ dataset: { batchSelect: 'extra' }, checked: true });
  assert.match(h.html(), /新建生成任务/);
  await h.click('redo-selected');
  assert.deepEqual(h.methods().map(c => c.method), ['batch.prepare', 'batch.start']);
  assert.deepEqual(h.methods().at(-1).payload.itemIds, ['extra']);
});
