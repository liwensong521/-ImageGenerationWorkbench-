'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');

// Exercise shipped menus and action handlers together, stopping every request
// at a fake IPC boundary. A lost reply also tests transport idempotency.
async function workspace() {
  const context = vm.createContext({ crypto: require('node:crypto'), document: { addEventListener() {}, activeElement: null } });
  for (const file of ['provider-editor', 'batch-refinement', 'batch-workspace', 'batch']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer', file + '.js'), 'utf8'), context);
  }
  const model = { id: 'm', providerId: 'p', name: '模型', modelId: 'chat-a', kind: 'chat', enabled: true, vision: true,
    protocol: 'openai-chat', reasoningEfforts: ['low', 'high'], reasoningEffort: 'high' };
  const scope = { projectId: 'one', materialBatchId: 'list', functionBatchId: 'function' };
  const list = { id: 'list', functionBatchId: 'function', number: 1, materials: [{ id: 'icon', name: '图标', selected: true }],
    resultSelections: { icon: { type: 'generated', outputId: 'out' } } };
  const owner = { id: 'function', name: '角色', activeMaterialBatchId: 'list', draftVersionId: 'doc', confirmedVersionId: 'doc', generationVersionId: 'doc' };
  const project = { id: 'one', name: '素材', conversationId: 'c', activeBatchId: 'list', materialBatches: [list], functionBatches: [owner] };
  const item = { itemId: 'icon', number: 1, name: '图标', size: '1024x1024', count: 1, finalPrompt: '图标', referenceAssetIds: [] };
  const data = {
    settings: {}, projects: [project, { id: 'two', name: '另一项目', conversationId: 'c2' }],
    providers: [{ id: 'p', name: '测试', enabled: true }],
    protocols: [{ id: 'openai-chat', reasoningProfiles: [{ models: ['chat-a'], levels: ['low', 'medium', 'high'] }] }],
    models: [model, { ...model, id: 'other', modelId: 'chat-b', reasoningEfforts: [], reasoningEffort: '' }],
    tasks: [], messages: [], assets: [{ id: 'asset', url: 'asset://local/asset' }],
    planVersions: [{ id: 'doc', ...scope, title: '指令', version: 1, items: [item], expectedCount: 1, questions: [], confirmedAt: 'now' }],
    batchRuns: [{ id: 'run', ...scope, planVersionId: 'doc', items: [item], status: 'completed' }],
    batchOutputs: [{ id: 'out', ...scope, planVersionId: 'doc', runId: 'run', itemId: 'icon', assetId: 'asset', generationStatus: 'succeeded' }]
  };
  const nodes = new Map(), calls = [];
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { scrollTop: 0, querySelector: () => null, querySelectorAll: () => [] });
    return nodes.get(id);
  };
  const batch = context.createBatchUI({
    $, data, ui: { view: 'batch', acceptedTasks: new Map() }, showView() {}, toast() {}, formatTime: () => '',
    safeAssetUrl: a => a?.url || '', renderTask: () => '', escapeHtml: s => String(s ?? ''),
    refresh: async () => batch.render(), confirmAction: async () => true,
    api: async (method, payload) => {
      if (method === 'project.update') return project;
      calls.push({ method, ...JSON.parse(JSON.stringify(payload)) });
      throw Error('mock: lost IPC');
    }
  });
  await batch.open('one');
  const click = (batchAction, rest) => batch.click({ batchAction, ...rest });
  const input = (field, value, key = 'batchField') => batch.input({ dataset: { [key]: field }, value });
  return { batch, model, data, calls, click, input, scope, html: () => $('batch-content').innerHTML };
}

test('project menu filters protocol levels and isolates project/model choices without writing drafts', async () => {
  const h = await workspace();
  assert.match(h.html(), /data-batch-field="chatModel".*data-batch-field="chatEffort".*data-batch-action="send"/s);
  assert.match(h.html(), /value="inherit" selected>使用模型设置 · 高/);
  assert.match(h.html(), /value="low">低/);
  assert.doesNotMatch(h.html(), /value="medium"/);
  h.input('chatPrompt', '保留这个草稿'); h.input('chatEffort', 'low');
  await h.batch.open('two'); assert.equal(h.batch.current().chatEffort, 'inherit');
  await h.batch.open('one'); assert.match(h.html(), /value="low" selected/);
  h.input('chatModel', 'other'); assert.doesNotMatch(h.html(), /data-batch-field="chatEffort"/);
  h.input('chatModel', 'm'); assert.equal(h.batch.current().chatEffort, 'inherit');
  assert.equal(h.batch.current().chatPrompt, '保留这个草稿');
  h.model.reasoningEfforts = []; delete h.model.reasoningEffort; h.batch.render();
  assert.match(h.html(), /data-batch-field="chatEffort"[^>]*disabled/);
  delete h.model.reasoningEfforts; h.batch.render(); assert.match(h.html(), /value="medium"/);
  assert.deepEqual(h.calls, []);
});

test('project chat sends a single optional override and unchanged transport retries reuse their request', async () => {
  const h = await workspace();
  h.input('chatPrompt', '保留这一批的风格'); await h.click('send');
  assert.equal(Object.hasOwn(h.calls[0], 'reasoningEffort'), false);
  h.input('chatEffort', 'low'); await h.click('send'); await h.click('send');
  assert.deepEqual(h.calls[1], h.calls[2]); assert.notEqual(h.calls[1].requestId, h.calls[0].requestId);
  h.input('chatEffort', ''); await h.click('send');
  assert.deepEqual(h.calls.map(c => c.reasoningEffort), [undefined, 'low', 'low', '']);
  assert.ok(h.calls.every(c => c.method === 'project.chat' && c.modelBindingId === 'm' && !('reasoningEfforts' in c)));
  assert.equal(h.model.reasoningEffort, 'high');
});

test('document planning shares the text model and level; single-item discussion has a separate draft', async () => {
  const h = await workspace();
  h.input('chatEffort', 'low'); await h.click('tab', { tab: 'materials' });
  assert.match(h.html(), /data-batch-field="chatEffort".*value="low" selected/s);
  await h.click('generate'); await h.click('tab', { tab: 'run' }); await h.click('refine-open', { itemId: 'icon' });
  assert.match(h.html(), /data-batch-refine-field="reasoningEffort"/);
  h.input('reasoningEffort', 'high', 'batchRefineField'); h.input('prompt', '再简洁些', 'batchRefineField');
  await h.click('refine-send');
  assert.deepEqual(h.calls.map(c => [c.method, c.reasoningEffort]), [['plan.generate', 'low'], ['project.material.chat', 'high']]);
  assert.equal(h.batch.current().chatEffort, 'low');
});

test('edit and resend restores the historical level, refuses retired levels and keeps the main draft', async () => {
  const h = await workspace();
  const task = { id: 'old', ...h.scope, conversationId: 'c', status: 'failed', purpose: 'planning-chat',
    snapshot: { kind: 'chat', modelBindingId: 'm', reasoningEffort: 'low' } };
  h.data.tasks.push(task);
  for (const role of ['user', 'assistant']) h.data.messages.push({ ...h.scope, conversationId: 'c', taskId: 'old', role, content: '之前的讨论' });
  h.input('chatEffort', 'high'); await h.click('retry-chat', { taskId: 'old' });
  assert.match(h.html(), /data-batch-retry-field="reasoningEffort"/);
  await h.click('retry-send'); await h.click('retry-send'); assert.deepEqual(h.calls[0], h.calls[1]);
  assert.equal(h.calls[0].reasoningEffort, 'low');
  h.model.reasoningEfforts = ['high']; h.batch.render(); assert.match(h.html(), /请重选档位/);
  await h.click('retry-send'); assert.equal(h.calls.length, 2);
  h.input('reasoningEffort', '', 'batchRetryField'); await h.click('retry-send');
  assert.equal(h.calls[2].reasoningEffort, ''); assert.notEqual(h.calls[0].requestId, h.calls[2].requestId);
  assert.equal(h.batch.current().chatEffort, 'high');
});
