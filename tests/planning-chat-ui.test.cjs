'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function setup({ noModel = false, ready = false, backend, confirmAction } = {}) {
  const batch = { id: 'b', number: 1, functionBatchId: 'f', materialsRevision: 4, activeMaterialListId: 'list', materials: [
    { id: 'avatar', name: '人物', selected: false }, { id: 'frame', name: '头像框', selected: true },
  ] };
  const owner = { id: 'f', name: '功能', number: 1, draftVersionId: 'v', activeMaterialBatchId: 'b' };
  const project = { id: 'p', name: '工作台', conversationId: 'c', activeBatchId: 'b', activeFunctionBatchId: 'f', materialBatches: [batch], functionBatches: [owner] };
  const plan = { id: 'v', materialBatchId: 'b', functionBatchId: 'f', materialListId: 'list', projectId: 'p', materialsRevision: 4,
    version: 1, title: '画面', commonRequirements: '风格', expectedCount: 1, planningRevision: 'r1',
    items: [{ itemId: 'frame', number: 1, count: 1, name: '头像框', scene: '金色', size: '512x512', finalPrompt: '金色头像框' }],
    questions: ready ? [] : ['请确认框？'], planningQuestions: ready ? [] : [{ id: 'q3', number: 3, text: '请确认框？', itemIds: ['frame'], recommendation: { text: '保留 <b>金框</b>' } }] };
  const message = { id: 'a', taskId: 'saved-task', materialBatchId: 'b', functionBatchId: 'f', conversationId: 'c', role: 'assistant', content: '改动已处理',
    planningReceipt: { status: 'saved', canUndo: true, imageRequests: 0, versionId: 'v', ready, afterCount: 1, beforeCount: 2, pendingCount: ready ? 0 : 1 } };
  const data = backend ? backend.invoke('state.get') : { projects: [project], planVersions: [plan], messages: [message], tasks: [], assets: [], settings: {}, batchOutputs: [], batchRuns: [],
    providers: [{ id: 'provider', enabled: true }], models: noModel ? [] : [{ id: 'mock', name: '模拟', enabled: true, kind: 'chat', providerId: 'provider' },
      { id: 'img', name: '图片', kind: 'image', enabled: true, providerId: 'provider', sizes: ['512x512'] }] };
  const ui = { view: 'batch', acceptedTasks: new Map() }, nodes = new Map(), calls = [], notices = [];
  const $ = name => {
    if (!nodes.has(name)) nodes.set(name, { textContent: '', innerHTML: '', querySelector: () => null, querySelectorAll: () => [], close() {} });
    return nodes.get(name);
  };
  let seq = 0;
  const context = vm.createContext({ document: { activeElement: null, addEventListener() {} }, crypto: { randomUUID: () => 'request' + ++seq } });
  for (const file of ['batch-refinement.js', 'batch-workspace.js', 'batch.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer', file), 'utf8'), context);
  }
  const api = async (method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) });
    if (backend) return backend.invoke(method, calls.at(-1).payload);
    if (method === 'project.chat') return { id: 'new-task', localPlanning: true, status: 'succeeded', requestId: payload.requestId };
    if (method === 'project.chat.undo') { message.planningReceipt.status = 'undone'; return project; }
    if (method === 'batch.review') return { previewKey: 'review-' + payload.outputAuthorizationId, versionId: 'v', materialBatchId: 'b',
      requestCount: 1, items: [{ selected: true, name: '头像框', itemId: 'frame' }], modelLabel: '图片', outputDirectory: payload.outputDirectory };
    if (method === 'batch.start') return { id: 'run', status: 'running', requestId: payload.requestId, projectId: 'p', materialBatchId: 'b', functionBatchId: 'f' };
    throw Error('Unexpected IPC: ' + method);
  };
  const view = context.createBatchUI({ $, data, ui, api, showView() {}, toast: text => notices.push(text),
    escapeHtml: x => String(x ?? '').replaceAll('<', '&lt;').replaceAll('>', '&gt;'), safeAssetUrl: asset => asset?.url || '', formatTime: () => '',
    refresh: async () => {
      if (backend) Object.assign(data, backend.invoke('state.get'));
      view.reconcile(); view.render();
    }, confirmAction: confirmAction || (() => { throw Error('No second confirmation'); }) });
  return { view, batch, project, plan, data, message, calls, owner, notices, html: () => $('batch-content').innerHTML,
    type: value => view.input({ dataset: { batchField: 'chatPrompt' }, value }),
    click: (batchAction, fields) => view.click({ batchAction, ...fields }) };
}

test('answer is bound to the rendered question and can use a local recommendation with no chat model', async () => {
  const h = setup({ noModel: true }); await h.view.open('p');
  assert.match(h.html(), /<li value="3">请确认框？/);
  assert.match(h.html(), /保留 &lt;b&gt;金框&lt;\/b&gt;/);
  assert.match(h.html(), /剩余 1 题/);
  h.type('确认'); await h.click('send');
  assert.deepEqual(h.calls.map(c => c.method), ['project.chat']);
  const payload = h.calls[0].payload;
  assert.equal(payload.expectedPlanningRevision, 'r1'); assert.equal(payload.expectedListId, 'list');
  assert.equal(payload.expectedDraftId, 'v'); assert.equal(payload.expectedMaterialsRevision, 4);
  assert.equal(payload.materialBatchId, 'b'); assert.equal(payload.prompt, '确认');
  h.view.current().attachments = ['attached-image'];
  h.type('就按这个生成'); h.view.render(); await h.click('send');
  assert.deepEqual(h.calls.map(c => c.method), ['project.chat']);
});

test('a question-only update cannot apply a stale typed answer, and undo is scoped to the latest saved receipt', async () => {
  const h = setup(); await h.view.open('p');
  h.type('3 保留头像框'); h.plan.planningRevision = 'r2'; h.plan.planningQuestions[0].text = '图标需要分层吗？'; h.view.render();
  await h.click('send'); assert.equal(h.calls.length, 0); assert.equal(h.view.current().chatPrompt, '3 保留头像框');
  assert.match(h.notices.at(-1), /问题已变化/);
  await h.click('undo-planning', { taskId: 'old-task' }); assert.equal(h.calls.length, 0);
  await h.click('undo-planning', { taskId: 'saved-task' });
  assert.deepEqual(h.calls, [{ method: 'project.chat.undo', payload: { projectId: 'p', materialBatchId: 'b', taskId: 'saved-task' } }]);
  assert.match(h.html(), /已撤销/); assert.doesNotMatch(h.html(), /data-batch-action="undo-planning"/);
});

test('all deferred clears the current document rather than falling back to historical instructions', async () => {
  const h = setup(); await h.view.open('p');
  h.batch.materials[1].selected = false; h.batch.materialsRevision++;
  h.message.planningReceipt.afterCount = 0; h.owner.draftVersionId = null; h.view.render();
  await h.click('results-tab', { tab: 'document' });
  assert.match(h.html(), /本轮没有要制作的素材/);
  assert.doesNotMatch(h.html(), /data-batch-action="confirm"|data-batch-item="frame"/);
  h.type('就按这个生成'); await h.click('send'); assert.equal(h.calls.length, 0);
});

test('a rendered review is read-only until the exact direct phrase and cannot spend a stale directory grant', async () => {
  const h = setup({ ready: true }); await h.view.open('p');
  const d = h.view.current();
  Object.assign(d, { imageModel: 'img', documentModel: 'img', directory: 'first', authorizationId: 'A' });
  h.view.render(); await new Promise(resolve => setImmediate(resolve));
  assert.match(h.html(), /批量生成预览/); assert.match(h.html(), /新增 1 次图片请求/);
  assert.deepEqual(h.calls.map(c => c.method), ['batch.review']);
  h.type('就按这个生成');
  Object.assign(d, { directory: 'second', authorizationId: 'B' }); h.view.render();
  await new Promise(resolve => setImmediate(resolve)); await h.click('send');
  assert.equal(h.calls.filter(c => c.method === 'batch.start').length, 0);
  h.type('就按这个生成'); await h.click('send'); await h.click('send');
  const submitted = h.calls.filter(c => c.method === 'batch.start');
  assert.equal(submitted.length, 1); assert.equal(submitted[0].payload.previewKey, 'review-B');
  assert.deepEqual(submitted[0].payload.itemIds, ['frame']); assert.equal(submitted[0].payload.outputDirectory, 'second');
  assert.equal(h.calls.some(c => c.method === 'project.chat'), false);
});

test('renderer and service agree on a local confirmation, refreshed selection and one reviewed generation', async t => {
  const { setup: service, candidate, PNG } = require('./helpers/batch.cjs');
  let chat = 0, images = 0;
  const plan = candidate({ questions: [{ id: 'detail-q', text: '细节本轮先不做？', itemIds: ['detail'],
    recommendation: { text: '先只做封面', changes: [{ itemId: 'detail', selected: false }] } }] });
  const materials = plan.items.map(i => ({ id: i.itemId, name: i.name, group: i.group, description: i.scene, selected: true, sourceAssetIds: [] }));
  const backend = service(t, {
    chat: async () => { chat++; return { text: JSON.stringify({ reply: '请审阅', materials, plan }) }; },
    generate: async () => { images++; return { images: [{ bytes: PNG }] }; },
  });
  const p = backend.project();
  backend.invoke('project.chat', { projectId: p.id, modelBindingId: backend.chat.id, requestId: 'initial-plan', prompt: '生成图片指令文档' });
  await backend.idle();
  const h = setup({ backend }); await h.view.open(p.id);
  assert.match(h.html(), /细节本轮先不做/);
  h.type('确认'); await h.click('send'); await backend.idle();
  assert.equal(chat, 1); assert.equal(images, 0);
  const version = backend.invoke('plan.get', { projectId: p.id });
  assert.deepEqual(version.items.map(i => i.itemId), ['cover'], h.notices.join('/'));
  assert.match(h.html(), /data-batch-action="undo-planning"/);
  h.view.input({ dataset: { batchField: 'documentModel' }, value: backend.image.id });
  await h.click('pick-directory');
  for (let n = 0; n < 100 && h.view.current().planningPreview?.pending; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(h.view.current().visiblePlanPreviewKey, h.notices.join('/') + ' ' + (h.view.current().planningPreview?.error || ''));
  assert.equal(images, 0);
  h.type('就按这个生成'); await h.click('send'); await backend.idle();
  const started = h.calls.filter(c => c.method === 'batch.start');
  assert.equal(started.length, 1, h.notices.join('/'));
  assert.deepEqual(started[0].payload.itemIds, ['cover']);
  assert.equal(images, 1); assert.equal(chat, 1);
});

for (const history of [false, true]) test('confirmed image chat directly splits one series, synchronizes the list and prompts, preserves 61 images across restore, and never generates' + (history ? ' after a list history switch and a missing generation pointer' : ''), async t => {
  const { setup: service, candidate, PNG } = require('./helpers/batch.cjs');
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  const plan = candidate({ expectedCount: 62, items: Array.from({ length: 62 }, (_, i) => ({
    ...candidate().items[0], itemId: 'mat-' + i, number: i + 1, name: i === 7 ? '头像品质圆框系列' : '素材' + i, finalPrompt: i === 7 ? '金黄、淡金、深紫三种头像框，透明背景' : '独立图' + i,
  })) });
  const materials = plan.items.map(i => ({ id: i.itemId, name: i.name, group: i.group, description: i.scene, selected: true, sourceAssetIds: [] }));
  materials.push({ ...materials[0], id: 'deferred', name: '立绘', selected: false });
  const parts = ['金黄头像框', '淡金头像框', '深紫头像框'].map(name => ({ name, scene: '单个' + name, finalPrompt: '只绘制一个' + name + '，透明背景' }));
  const requests = [];
  let images = 0;
  const backend = service(t, {
    chat: async request => {
      requests.push(request);
      return { text: JSON.stringify(requests.length === 1 ? { reply: '初版', materials, plan } : { reply: '已整理', splitItems: parts }) };
    },
    generate: async () => { images++; return { images: [{ bytes: PNG }] }; },
  });
  backend.invoke('model.save', { ...backend.chat, vision: true });
  const [screen] = await backend.invoke('asset.import', { purpose: 'analysis' });
  materials[7].sourceAssetIds = [screen.id];
  const p = backend.project(), scope = { projectId: p.id, materialBatchId: p.activeBatchId };
  backend.invoke('project.chat', { ...scope, modelBindingId: backend.chat.id, requestId: 'plan', attachmentAssetIds: [screen.id], prompt: '生成图片指令文档' });
  await backend.idle();
  const draft = backend.invoke('plan.get', scope);
  const original = backend.invoke('plan.confirm', { ...scope, versionId: draft.id, modelBindingId: backend.image.id });
  const auth = await backend.invoke('batch.pickDirectory', {});
  const config = { ...scope, modelBindingId: backend.image.id, outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId };
  await backend.invoke('batch.start', { ...config, versionId: draft.id, mode: 'continuous', requestId: 'first-render' });
  await backend.idle();
  assert.equal(images, 62);
  const old = backend.invoke('batch.results', { ...scope, versionId: draft.id }).items;
  if (history) {
    // A confirmed document keeps its historical image model ID even after
    // that binding is deleted. There are no usable image models during chat.
    backend.invoke('model.delete', { id: backend.image.id });
    const current = backend.invoke('project.get', { id: p.id });
    // The real history picker unchecks generated rows. Simulate a compatible
    // alternate history entry in a migrated installation with no active handoff.
    const clone = { ...structuredClone(current.materialLists[0]), id: 'restored-list', number: 2, sourceTaskId: null };
    const batch = current.materialBatches.find(row => row.id === scope.materialBatchId);
    current.materialLists = batch.materialLists = [...current.materialLists, clone];
    current.generationVersionId = current.functionBatches[0].generationVersionId = null;
    backend.store().put('projects', current);
    const restored = backend.invoke('project.materials.selectVersion', { ...scope, materialListId: clone.id, revision: current.materialsRevision });
    assert.notEqual(restored.materialsRevision, original.materialsRevision);
    assert.notEqual(restored.activeMaterialListId, original.materialListId);
    assert.equal(restored.materials.filter(row => row.selected).length, 0);
  }
  const before = backend.invoke('project.get', { id: p.id });
  const activeList = before.activeMaterialListId;
  const untouchedLists = project => project.materialLists.filter(row => row.id !== activeList);
  const h = setup({ backend }); await h.view.open(p.id); await h.click('tab', { tab: 'run' });
  await h.click('result-detail', { itemId: 'mat-7' }); await h.click('refine-open', { itemId: 'mat-7' });
  assert.match(h.html(), /和 AI 讨论修改/);
  h.view.input({ dataset: { batchRefineField: 'prompt' }, value: history ? '拆成三个素材条目' : '那你能直接拆成三个素材条目吗' });
  await h.click('refine-send'); await backend.idle();
  Object.assign(h.data, backend.invoke('state.get')); h.view.reconcile(); h.view.render();
  const next = backend.invoke('plan.get', scope);
  assert.equal(next.items.length, 64, h.data.messages.at(-1).content + ' ' + h.notices.join('/'));
  assert.equal(requests.length, 2); assert.match(requests[1].messages[0].content, /splitItems/);
  assert.equal(next.confirmedModelBindingId, backend.image.id); assert.ok(next.confirmedAt);
  assert.equal(next.version, 1); assert.equal(next.materialListId, activeList);
  assert.deepEqual(backend.invoke('plan.list', scope).map(row => row.id), [next.id]);
  assert.equal(h.view.current().resultVersionId, next.id);
  assert.equal(h.view.current().runVersionId, next.id);
  assert.match(h.html(), /v1 · 64 项 · 已确认/);
  assert.doesNotMatch(h.html(), /v2 ·|v1 · 62 项 · 已确认/);
  assert.match(h.html(), /未新建版本/);
  assert.ok(h.html().includes('data-preview-asset="' + old[7].currentAssetId + '">查看拆分前的原图'));
  assert.match(h.html(), /62 → 64 项/); assert.match(h.html(), /已生成 61 项 · 未生成 3 项/);
  const children = next.items.slice(7, 10);
  assert.deepEqual(children.map(row => row.number), [8, 63, 64]);
  assert.deepEqual(next.items.filter(row => !children.includes(row)), original.items.filter(row => row.itemId !== 'mat-7'));
  assert.deepEqual(children.map(i => i.name), parts.map(row => row.name));
  for (const [i, item] of children.entries()) {
    assert.equal(item.finalPrompt, plan.commonRequirements + '\n\n' + parts[i].finalPrompt);
    assert.deepEqual(item.referenceAssetIds, []);
    assert.ok(h.html().includes(item.finalPrompt));
  }
  const fresh = backend.invoke('project.get', { id: p.id });
  assert.equal(fresh.activeMaterialListId, activeList);
  assert.deepEqual(fresh.materialLists.map(row => [row.id, row.number]), before.materialLists.map(row => [row.id, row.number]));
  assert.deepEqual(untouchedLists(fresh), untouchedLists(before));
  assert.deepEqual(fresh.materialLists.find(row => row.id === activeList).materials, fresh.materials);
  assert.equal(fresh.materials.length, 65); assert.equal(fresh.materials.at(-1).selected, false);
  assert.equal(fresh.materialsConfirmedRevision, fresh.materialsRevision);
  assert.deepEqual(fresh.materials.filter(m => m.selected).map(m => m.id), next.items.map(i => i.itemId));
  assert.equal(fresh.generationVersionId, next.id); assert.equal(fresh.confirmedVersionId, next.id);
  assert.equal(backend.invoke('batch.results', { ...scope, versionId: next.id }).items.filter(row => row.currentOutput).length, 61);
  if (history) {
    assert.match(h.html(), /返回设置」选择可用的图片模型/);
    await assert.rejects(backend.invoke('batch.prepare', { ...config, versionId: next.id }), /图片模型/);
    const replacement = backend.invoke('model.save', { providerId: backend.provider.id, kind: 'image', name: '新模型', modelId: 'new-image', sizes: ['1024x1024'] });
    assert.notEqual(replacement.id, backend.image.id);
    config.modelBindingId = replacement.id;
  }
  const preview = await backend.invoke('batch.prepare', { ...config, versionId: next.id });
  assert.equal(preview.requestCount, 3); assert.equal(preview.reusableCount, 61);
  assert.deepEqual(preview.items.filter(row => row.selected).map(row => row.itemId), children.map(row => row.itemId));
  const retry = h.calls.find(c => c.method === 'project.material.chat').payload;
  backend.invoke('project.material.chat', retry); await backend.idle();
  assert.equal(requests.length, 2); assert.deepEqual(backend.invoke('plan.list', scope).map(row => row.id), [next.id]);
  assert.equal(images, 62); assert.equal(backend.store().list('batchRuns').length, 1);
  assert.equal(h.calls.some(c => ['batch.start', 'plan.confirm'].includes(c.method)), false);
  const open = /data-batch-action="open-document"[^>]*data-version-id="([^"]+)"[^>]*>查看文档并继续讨论/.exec(h.html());
  assert.equal(open?.[1], next.id);
  await h.click('open-document', { versionId: open[1] });
  assert.equal(h.view.state.tab, 'plan'); assert.equal(h.view.state.versionId, next.id);
  assert.equal(h.view.current().sidebar, 'document');
  for (const part of parts) assert.ok(h.html().includes(part.name));
  assert.match(h.html(), /v1 · 已确认/);
  assert.ok(!h.html().includes('value="' + original.id + '"'));
  assert.ok(!h.html().includes('data-version-id="' + original.id + '"'));
  await h.click('results-tab', { tab: 'materials' });
  assert.match(h.html(), /当前素材清单 V1 · 64 项已选素材/);
  const historyMenu = /data-batch-field="materialListId"[^>]*>([^]*?)<\/select>/.exec(h.html());
  assert.equal(historyMenu?.[1].match(/<option /g)?.length, before.materialLists.length);
  for (const part of parts) assert.ok(h.html().includes(part.name));
  await h.click('tab', { tab: 'run' });
  h.view.input({ dataset: { batchField: 'resultVersionId' }, value: original.id });
  assert.equal(h.view.current().resultVersionId, next.id);
  assert.match(h.html(), /已生成 61 项 · 未生成 3 项/);
  assert.ok(h.html().includes('data-preview-asset="' + old[7].currentAssetId + '">看图'));
  const destination = path.join(backend.outputDirectory, 'split-save');
  await createBackup({ store: backend.store(), destination }); await restoreBackup({ store: backend.store(), source: destination });
  backend.reopen();
  assert.deepEqual(backend.invoke('plan.get', scope), next);
  assert.throws(() => backend.invoke('plan.get', { ...scope, versionId: original.id }), /已更新/);
  const snapshot = backend.store().get('planVersions', original.id);
  assert.equal(snapshot.supersededBy, next.id); assert.deepEqual(snapshot.items, original.items);
  assert.equal(snapshot.contentChecksum, backend.store().list('batchRuns')[0].planChecksum);
  const reopened = setup({ backend }); await reopened.view.open(p.id); await reopened.click('tab', { tab: 'run' });
  assert.match(reopened.html(), /v1 · 64 项 · 已确认/);
  assert.doesNotMatch(reopened.html(), /v2 ·|v1 · 62 项 · 已确认/);
  assert.ok(reopened.html().includes('data-preview-asset="' + old[7].currentAssetId + '">看图'));
  const restored = backend.invoke('batch.results', { ...scope, versionId: next.id }).items;
  for (const row of old.filter(row => row.itemId !== 'mat-7')) assert.equal(restored.find(v => v.itemId === row.itemId).currentOutputId, row.currentOutputId);
  assert.equal(restored.filter(row => !row.currentOutput).length, 3);
});

test('single-image chat: split ten and sync requires ten complete records, not a promise', async t => {
  const { setup: service, candidate, PNG } = require('./helpers/batch.cjs');
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  const plan = candidate(), prompt = '直接拆成10个素材条目，并同步当前素材清单和指令文档';
  Object.assign(plan.items[0], { name: '功法与武技图标内容系列', scene: '十个图标', finalPrompt: '十个功法和武技图标' });
  const materials = plan.items.map(i => ({ id: i.itemId, name: i.name, group: i.group, description: i.scene, selected: true, sourceAssetIds: [] }));
  const parts = Array.from({ length: 10 }, (_, i) => ({ name: '武技' + i, scene: '图标' + i, finalPrompt: '只绘制武技' + i + '，透明背景。' + '细节'.repeat(1650) }));
  const requests = [];
  const responses = [JSON.stringify({ reply: '初版', materials, plan }), '可以拆分', JSON.stringify({ reply: '可以拆分', splitItems: parts })];
  let images = 0;
  const backend = service(t, {
    chat: async request => { requests.push(request); return { text: responses.shift() }; },
    generate: async () => { images++; return { images: [{ bytes: PNG }] }; },
  });
  backend.invoke('model.save', { ...backend.chat, vision: true });
  const p = backend.project(), scope = { projectId: p.id, materialBatchId: p.activeBatchId };
  backend.invoke('project.chat', { ...scope, modelBindingId: backend.chat.id, requestId: 'plan', prompt: '生成图片指令文档' });
  await backend.idle();
  const original = backend.invoke('plan.confirm', { ...scope, versionId: backend.invoke('plan.get', scope).id, modelBindingId: backend.image.id });
  const auth = await backend.invoke('batch.pickDirectory', {});
  await backend.invoke('batch.start', { ...scope, versionId: original.id, mode: 'continuous', requestId: 'initial-render',
    modelBindingId: backend.image.id, outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId });
  await backend.idle();
  const h = setup({ backend }); await h.view.open(p.id); await h.click('tab', { tab: 'run' });
  await h.click('result-detail', { itemId: 'cover' }); await h.click('refine-open', { itemId: 'cover' });
  const before = backend.store().exportData().tables;
  const send = async () => {
    h.view.input({ dataset: { batchRefineField: 'prompt' }, value: prompt });
    await h.click('refine-send'); await backend.idle();
    Object.assign(h.data, backend.invoke('state.get')); h.view.reconcile(); h.view.render();
  };
  await send();
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages[0].content, /splitItems/);
  assert.match(requests[1].messages[1].content[0].text, /"splitCount":10/);
  assert.match(h.html(), /未拆分[^<]*10 条/);
  assert.doesNotMatch(h.html(), /最新建议指令|可以拆分/);
  for (const table of ['projects', 'planVersions', 'batchOutputs', 'batchRuns', 'assets']) assert.deepEqual(backend.store().list(table), before[table]);
  await send(); // A separate explicit click, not an automatic retry.
  assert.equal(requests.length, 3); assert.equal(images, 2);
  const next = backend.invoke('plan.get', scope), current = backend.invoke('project.get', { id: p.id });
  assert.equal(h.view.current().runPanel, 'split'); assert.match(h.html(), /2 → 11 项/);
  assert.match(h.html(), /已生成 1 项 · 未生成 10 项/);
  assert.deepEqual(backend.invoke('plan.list', scope).map(v => v.version), [1]);
  assert.deepEqual(current.materialLists.map(row => [row.id, row.number]), [[original.materialListId, 1]]);
  assert.deepEqual(current.materials.map(row => row.id), next.items.map(row => row.itemId));
  assert.deepEqual(current.materials.slice(0, 10).map(row => row.name), parts.map(row => row.name));
  assert.deepEqual(next.items.slice(0, 10).map(row => row.finalPrompt), parts.map(row => plan.commonRequirements + '\n\n' + row.finalPrompt));
  assert.deepEqual(next.items[10], original.items[1]);
  const destination = path.join(backend.outputDirectory, 'ten');
  await createBackup({ store: backend.store(), destination }); await restoreBackup({ store: backend.store(), source: destination });
  assert.deepEqual(backend.invoke('plan.list', scope), [next]);
});

test('two splits update the same v1, keep the original chat link live, and cannot reopen obsolete snapshots', async t => {
  const { setup: service, candidate, PNG } = require('./helpers/batch.cjs');
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  const plan = candidate();
  const materials = plan.items.map(i => ({ id: i.itemId, name: i.name, group: i.group, description: i.scene, selected: true, sourceAssetIds: [] }));
  let chats = 0, images = 0;
  const backend = service(t, {
    chat: async () => {
      chats++;
      const splitItems = ['甲', '乙'].map(tag => ({ name: tag + chats, scene: tag + chats, finalPrompt: '单独绘制' + tag + chats }));
      return { text: JSON.stringify(chats === 1 ? { reply: '初版', materials, plan } : { reply: '已整理', splitItems }) };
    },
    generate: async () => { images++; return { images: [{ bytes: PNG }] }; },
  });
  backend.invoke('model.save', { ...backend.chat, vision: true });
  const p = backend.project(), scope = { projectId: p.id, materialBatchId: p.activeBatchId };
  backend.invoke('project.chat', { ...scope, modelBindingId: backend.chat.id, requestId: 'plan', prompt: '生成图片指令文档' });
  await backend.idle();
  const original = backend.invoke('plan.confirm', { ...scope, versionId: backend.invoke('plan.get', scope).id, modelBindingId: backend.image.id });
  const auth = await backend.invoke('batch.pickDirectory', {});
  await backend.invoke('batch.start', { ...scope, versionId: original.id, mode: 'continuous', requestId: 'first-render',
    modelBindingId: backend.image.id, outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId });
  await backend.idle();
  const h = setup({ backend }); await h.view.open(p.id); await h.click('tab', { tab: 'run' });
  let current = original;
  for (const [index, item] of original.items.entries()) {
    const previous = current;
    await h.click('refine-open', { itemId: item.itemId });
    h.view.input({ dataset: { batchRefineField: 'prompt' }, value: '直接拆成两个素材条目' });
    await h.click('refine-send'); await backend.idle();
    Object.assign(h.data, backend.invoke('state.get')); h.view.reconcile(); h.view.render();
    current = backend.invoke('plan.get', scope);
    assert.equal(current.version, 1); assert.equal(current.materialListId, original.materialListId);
    assert.equal(current.items.length, 3 + index, h.data.messages.at(-1).content + h.notices.join('/'));
    assert.equal(h.view.current().resultVersionId, current.id);
    assert.equal(h.view.current().runPanel, 'split');
    assert.equal(backend.invoke('project.get', { id: p.id }).materialLists.length, 1);
    assert.deepEqual(backend.invoke('plan.list', scope).map(v => v.id), [current.id]);
    await h.click('open-document', { versionId: previous.id });
    assert.equal(h.view.state.tab, 'run');
    h.view.input({ dataset: { batchField: 'resultVersionId' }, value: previous.id });
    assert.equal(h.view.current().resultVersionId, current.id);
    const payload = h.calls.filter(c => c.method === 'project.material.chat').at(-1).payload;
    backend.invoke('project.material.chat', payload); await backend.idle();
    assert.equal(chats, index + 2); assert.equal(images, 2);
  }
  await h.click('open-document', { versionId: current.id });
  assert.match(h.html(), /v1 · 4 项 · 点击查看/);
  assert.ok(h.html().includes('data-version-id="' + current.id + '"'));
  assert.ok(!h.html().includes('data-version-id="' + original.id + '"'));
  assert.doesNotMatch(h.html(), /v2 ·|v3 ·/);
  const destination = path.join(backend.outputDirectory, 'twice');
  await createBackup({ store: backend.store(), destination }); await restoreBackup({ store: backend.store(), source: destination });
  backend.reopen();
  assert.deepEqual(backend.invoke('plan.list', scope), [current]);
});

// Recreate the persisted wire format of the older numbered split. The old
// document/list had separate identities and no in-place supersession link.
async function legacySplit(backend, scope, original, oldOutput) {
  const store = backend.store(), source = store.get('projects', scope.projectId);
  const request = backend.invoke('project.material.chat', { ...scope, itemId: oldOutput.itemId, outputId: oldOutput.currentOutputId,
    versionId: original.id, modelBindingId: backend.chat.id, requestId: 'legacy-three', prompt: '拆成三个素材条目' });
  await backend.idle();
  const task = store.get('tasks', request.id), message = store.get('messages', task.assistantMessageId);
  const second = store.get('planVersions', message.planVersionId), project = store.get('projects', scope.projectId);
  const batch = project.materialBatches.find(row => row.id === scope.materialBatchId);
  const list = { ...project.materialLists[0], id: 'legacy-three-list', number: 2, sourceTaskId: task.id, createdAt: second.confirmedAt };
  project.activeMaterialListId = batch.activeMaterialListId = list.id;
  project.materialLists = batch.materialLists = [...source.materialLists, list];
  second.materialListId = list.id; second.version = 2; delete second.supersedes;
  const split = task.snapshot.refinement.split;
  task.snapshot.refinement.split = { count: split.count, guard: split.guard };
  message.content = '三项已保存至 v2。'; message.materialSplit = { itemIds: message.materialSplit.itemIds };
  store.transaction(() => {
    store.put('projects', project); store.put('planVersions', original); store.put('planVersions', second);
    store.put('tasks', task); store.put('messages', message);
  });
  return { second, list, batch };
}

for (const alreadyDeleted of [false, true]) test('delete legacy split v2 then send a five-way split from the original v1 card' +
  (alreadyDeleted ? ' after reopening a previous deletion' : ' in the same window'), async t => {
  const { setup: service, candidate, PNG } = require('./helpers/batch.cjs');
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  const count = alreadyDeleted ? 62 : 2;
  const plan = candidate({ expectedCount: count, items: Array.from({ length: count }, (_, i) => ({
    ...candidate().items[0], itemId: 'mat-' + i, number: i + 1, name: i ? '素材' + i : '头像品质圆框系列',
    finalPrompt: i ? '独立图' + i : '透明底系列头像框',
  })) });
  const materials = plan.items.map(i => ({ id: i.itemId, name: i.name, group: i.group, description: i.scene, selected: true, sourceAssetIds: [] }));
  const parts = ['金黄', '淡金', '深紫', '青蓝', '朱红'].map(color => ({ name: color + '头像框', scene: color + '单框', finalPrompt: '只绘制一个' + color + '头像框' }));
  const requests = []; let images = 0;
  const backend = service(t, {
    chat: async request => {
      requests.push(request);
      return { text: JSON.stringify(requests.length === 1 ? { reply: '初版', materials, plan } :
        { reply: '已整理', splitItems: parts.slice(0, requests.length === 2 ? 3 : 5) }) };
    },
    generate: async () => { images++; return { images: [{ bytes: PNG }] }; },
  });
  backend.invoke('model.save', { ...backend.chat, vision: true });
  const p = backend.project(), scope = { projectId: p.id, materialBatchId: p.activeBatchId };
  backend.invoke('project.chat', { ...scope, requestId: 'plan', modelBindingId: backend.chat.id, prompt: '生成图片指令文档' });
  await backend.idle();
  const original = backend.invoke('plan.confirm', { ...scope, versionId: backend.invoke('plan.get', scope).id, modelBindingId: backend.image.id });
  const auth = await backend.invoke('batch.pickDirectory', {});
  await backend.invoke('batch.start', { ...scope, versionId: original.id, requestId: 'initial-run', mode: 'continuous',
    modelBindingId: backend.image.id, outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId });
  await backend.idle();
  const old = backend.invoke('batch.results', { ...scope, versionId: original.id }).items;
  const { second, list, batch } = await legacySplit(backend, scope, original, old[0]);
  const getProject = () => backend.invoke('project.get', { id: p.id });
  const h = setup({ backend, confirmAction: (title, message) => {
    assert.equal(title, '删除指令文档'); assert.match(message, /v2/); return true;
  } });
  await h.view.open(p.id);
  assert.equal(h.view.state.versionId, second.id);
  assert.match(h.html(), /data-batch-action="delete-document"/);
  await h.click('delete-document');
  assert.deepEqual(h.calls.filter(c => c.method === 'plan.delete').map(c => c.payload.versionId), [second.id]);
  assert.ok(backend.store().get('planVersions', second.id).deletedAt);
  const after = getProject();
  let view = h;
  if (alreadyDeleted) {
    // Before the fix, plan.delete changed only the document pointers. Reopen
    // that exact state: v1 is confirmed but the source series is absent from
    // the active list, which still contains v2's three child materials.
    const target = after.materialBatches.find(row => row.id === scope.materialBatchId);
    for (const key of ['materials', 'materialLists', 'activeMaterialListId', 'materialsRevision', 'materialsConfirmedRevision', 'expectedCount']) {
      after[key] = target[key] = batch[key];
    }
    backend.store().put('projects', after);
    backend.reopen();
    assert.equal(getProject().activeMaterialListId, list.id);
    assert.equal(getProject().materials.some(m => m.id === old[0].itemId), false);
    view = setup({ backend }); await view.view.open(p.id);
  } else {
    assert.equal(after.activeMaterialListId, original.materialListId);
  }
  await view.click('tab', { tab: 'run' });
  assert.equal(view.view.current().resultVersionId, original.id);
  assert.match(view.html(), /头像品质圆框系列/);
  await view.click('result-detail', { itemId: old[0].itemId });
  await view.click('refine-open', { itemId: old[0].itemId });
  view.view.input({ dataset: { batchRefineField: 'prompt' }, value: '直接拆成五个素材条目' });
  await view.click('refine-send'); await backend.idle();
  Object.assign(view.data, backend.invoke('state.get')); view.view.reconcile(); view.view.render();
  assert.equal(requests.length, 3, view.notices.join('/'));
  assert.equal(requests[2].messages.at(-1).content, '直接拆成五个素材条目');
  const current = backend.invoke('plan.get', scope), fresh = getProject();
  assert.equal(current.version, 1);
  assert.equal(current.materialListId, original.materialListId);
  assert.equal(current.items.length, count + 4, view.data.messages.at(-1).content);
  assert.deepEqual(current.items.slice(0, 5).map(i => i.name), parts.map(x => x.name));
  assert.equal(fresh.activeMaterialListId, original.materialListId);
  assert.deepEqual(fresh.materialLists.find(row => row.id === list.id), list);
  assert.deepEqual(fresh.materials.map(m => m.id), current.items.map(i => i.itemId));
  assert.deepEqual(backend.invoke('plan.list', scope).map(row => row.id), [current.id]);
  assert.equal(view.view.current().resultVersionId, current.id);
  assert.equal(view.view.current().runPanel, 'split');
  assert.ok(view.html().includes('v1 · ' + (count + 4) + ' 项 · 已确认'));
  assert.ok(view.html().includes('已生成 ' + (count - 1) + ' 项 · 未生成 5 项'));
  assert.doesNotMatch(view.html(), /v2 ·|当前清单缺少/);
  assert.equal(images, count);
  assert.equal(backend.store().list('batchRuns').length, 1);
  const destination = path.join(backend.outputDirectory, 'after-legacy-deletion');
  await createBackup({ store: backend.store(), destination }); await restoreBackup({ store: backend.store(), source: destination });
  backend.reopen();
  assert.deepEqual(backend.invoke('plan.list', scope), [current]);
  assert.deepEqual(getProject().materialLists.find(row => row.id === list.id), list);
  assert.ok(backend.store().get('planVersions', second.id).deletedAt);
});
