'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/renderer/renderer.js'), 'utf8');
const html = fs.readFileSync(path.join(__dirname, '../app/renderer/index.html'), 'utf8');
const settle = () => new Promise(resolve => setImmediate(resolve));
const event = { preventDefault() {} };
const provider = { id: 'p', name: '供应商', enabled: true, hasKey: true };
const model = { id: 'm', providerId: 'p', name: '模型', modelId: 'remote', kind: 'chat', enabled: true, stream: true, sizes: [], maxImages: 1 };
const conversation = { id: 'c', title: '测试对话', createdAt: '2026-11-30T01:00:00Z' };
const initial = overrides => ({ providers: [provider], models: [model], conversations: [conversation], messages: [], tasks: [], assets: [], settings: {}, ...overrides });

class Element {
  constructor(id = '') { this.id = id; this.value = ''; this.textContent = ''; this.hidden = false; this.disabled = false; this.open = false; this.dataset = {}; this.listeners = {}; this.options = []; this.firstChild = { textContent: '' }; this.scrollHeight = 100; this.scrollTop = 0; this.clientHeight = 100; this.classList = { add() {}, remove() {}, toggle() {} }; }
  set innerHTML(value) { this.markup = value; if (this.id.endsWith('select') || ['image-size', 'image-count', 'image-quality'].includes(this.id)) { this.options = [...value.matchAll(/<option value="([^"]*)"([^>]*)>/g)].map(match => ({ value: match[1], selected: match[2].includes('selected') })); this.value = this.options.find(option => option.selected)?.value ?? this.options[0]?.value ?? ''; } }
  get innerHTML() { return this.markup || ''; }
  addEventListener(type, callback) { (this.listeners[type] ||= []).push(callback); }
  async dispatch(type, extra = {}) { for (const callback of this.listeners[type] || []) await callback({ target: this, currentTarget: this, preventDefault() {}, ...extra }); }
  querySelectorAll() { return []; }
  querySelector(selector) { if (selector === '[type="submit"]') return this.submitButton ||= new Element(); return null; }
  prepend(option) { this.options.unshift(option); }
  replaceChildren() { this.innerHTML = ''; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() {}
}

async function harness(options = {}) {
  const elements = new Map([...html.matchAll(/id="([^"]+)"/g)].map(match => [match[1], new Element(match[1])]));
  // Dynamic editor elements are browser DOM boundaries too.
  const get = id => { if (!elements.has(id)) elements.set(id, new Element(id)); return elements.get(id); };
  get('gallery-kind').value = 'generated';
  const calls = [];
  let state = options.state || initial();
  let formValues = {};
  const document = { getElementById: get, querySelectorAll() { return []; }, addEventListener() {}, createElement() { return new Element(); } };
  const context = vm.createContext({ document, window: { workbench: { invoke: async (method, payload) => { calls.push({ method, payload: JSON.parse(JSON.stringify(payload || {})) }); if (options.invoke) { const value = await options.invoke(method, payload, state); if (value !== undefined) return value; } if (method === 'state.get') return state; throw new Error(`Unexpected IPC ${method}`); }, subscribe(callback) { context.receive = callback; } }, location: { reload() {} } }, navigator: { clipboard: { async writeText() {} } }, crypto: { randomUUID: (() => { let id = 0; return () => `request-${++id}`; })() }, Intl, Map, Set, setTimeout() { return 1; }, clearTimeout() {}, FormData: class { get(name) { return formValues[name] ?? ''; } has(name) { return Boolean(formValues[name]); } }, console });
  vm.runInContext(source, context, { filename: 'renderer.js' });
  await settle();
  const renderer = vm.runInContext('({ data, ui, submitTask, renderAll, renderComposer, renderHistory, renderGallery, renderTask, modelEditor, reuseTask, handleClick, refresh, receiveEvent, finishConfirm })', context);
  return { ...renderer, context, get, calls, setState(value) { state = value; }, form(values) { formValues = values; }, run(code) { return vm.runInContext(code, context); }, async click(dataset) { const button = new Element(); button.dataset = dataset; await renderer.handleClick({ target: { closest: () => button } }); } };
}
function draft(h, prompt = '测试提示词') { h.ui.conversationId = 'c'; h.get('prompt').value = prompt; h.renderComposer(); }
function submitted(h) { return h.calls.filter(call => call.method === 'task.submit'); }
function accepted(payload, status = 'queued') { return { id: 't', requestId: payload.requestId, conversationId: payload.conversationId, status, snapshot: { providerName: '供应商', modelName: '模型', kind: payload.kind, prompt: payload.prompt, params: payload.params } }; }

// These tests catch conflating task acceptance with UI refresh and losing the
// idempotency key. Only IPC/DOM are fake; submit/render/event functions are real.
test('accepted task survives failed refresh, clears draft only after acceptance and blocks a second submit', async () => {
  let failRefresh = false;
  const h = await harness({ invoke(method, payload) { if (method === 'task.submit') { failRefresh = true; return accepted(payload); } if (method === 'state.get' && failRefresh) throw new Error('读取失败'); } });
  draft(h); await h.submitTask(event);
  assert.equal(h.get('prompt').value, '');
  assert.equal(h.data.tasks[0]?.id, 't');
  assert.match(h.get('toast').textContent, /已受理.*可能.*费.*勿.*重/);
  h.get('prompt').value = '另一个请求'; h.renderComposer();
  assert.equal(h.get('send-button').disabled, true);
  await h.submitTask(event); assert.equal(submitted(h).length, 1);
});

test('stale event refresh cannot erase accepted task or unlock composer', async () => {
  const h = await harness({ invoke(method, payload) { if (method === 'task.submit') return accepted(payload); } });
  draft(h); await h.submitTask(event); await h.refresh();
  h.get('prompt').value = '新的草稿'; h.renderComposer();
  assert.equal(h.data.tasks.some(task => task.id === 't'), true);
  assert.equal(h.get('send-button').disabled, true);
});

test('unknown submit keeps draft and requestId for same-payload retry; edit starts a new request', async () => {
  const h = await harness({ invoke(method) { if (method === 'task.submit') throw new Error('IPC disconnected'); } });
  draft(h); await h.submitTask(event); await h.submitTask(event);
  assert.equal(h.get('prompt').value, '测试提示词');
  assert.equal(submitted(h)[0].payload.requestId, submitted(h)[1].payload.requestId);
  assert.match(h.get('toast').textContent, /未确认|不明/);
  h.get('prompt').value = '修改提示词'; await h.get('prompt').dispatch('input'); await h.submitTask(event);
  assert.notEqual(submitted(h)[1].payload.requestId, submitted(h)[2].payload.requestId);
});

test('form rejection can be corrected and submission can retry', async () => {
  const h = await harness({ invoke(method, payload) { if (method === 'task.submit') return accepted(payload); } });
  draft(h, ''); await h.submitTask(event); assert.equal(submitted(h).length, 0);
  draft(h); await h.submitTask(event); assert.equal(submitted(h).length, 1);
});

test('history searches assistant/user body and task provider/model/prompt snapshot, escaping results', async () => {
  const h = await harness({ state: initial({ conversations: [{ ...conversation, title: '<img src=x onerror=1>' }], messages: [{ conversationId: 'c', role: 'user', content: '用户全文' }, { conversationId: 'c', role: 'assistant', content: '助手详细回复' }], tasks: [{ id: 't', conversationId: 'c', status: 'succeeded', snapshot: { providerName: 'ProviderUnique', modelName: 'ModelUnique', modelId: 'remote-id-unique', prompt: '快照全文' } }] }) });
  for (const query of ['用户全文', '助手详细回复', 'providerunique', 'ModelUnique', 'remote-id-unique', '快照全文']) {
    h.get('history-search').value = query; h.renderHistory();
    assert.match(h.get('history-list').innerHTML, /&lt;img src=x onerror=1&gt;/, query);
    assert.doesNotMatch(h.get('history-list').innerHTML, /<img/);
  }
  h.get('history-search').value = '没有命中'; h.renderHistory(); assert.match(h.get('history-list').innerHTML, /无匹配|没有匹配/);
  h.data.conversations = []; h.get('history-search').value = ''; h.renderHistory(); assert.match(h.get('history-list').innerHTML, /还没有对话/);
});

test('old image models never send quality, configured image models send only selected supported quality', async () => {
  const image = { ...model, kind: 'image', sizes: ['1024x1024'], maxImages: 2 };
  const h = await harness({ state: initial({ models: [image] }), invoke(method, payload) { if (method === 'task.submit') throw new Error('unknown'); } });
  h.ui.mode = 'image'; draft(h); h.get('image-quality').value = 'high'; await h.submitTask(event);
  assert.equal(Object.hasOwn(submitted(h)[0].payload.params, 'quality'), false);
  h.data.models[0].qualities = ['auto', 'high']; h.renderComposer(); h.get('image-quality').value = 'high'; await h.submitTask(event);
  assert.equal(submitted(h)[1].payload.params.quality, 'high');
  h.get('image-quality').value = ''; await h.submitTask(event);
  assert.equal(Object.hasOwn(submitted(h)[2].payload.params, 'quality'), false);
});

test('model editor persists qualities for image and streamUsage only for chat', async () => {
  const h = await harness({ invoke(method) { if (method === 'model.save') return {}; } });
  h.modelEditor('p');
  assert.match(h.get('editor-content').innerHTML, /streamUsage/);
  assert.match(h.get('editor-content').innerHTML, /qualities/);
  h.form({ name: 'Image', modelId: 'image-1', kind: 'image', qualities: 'auto, high', sizes: '1024x1024', maxImages: '2', enabled: true, streamUsage: true });
  await h.get('model-form').dispatch('submit');
  const image = h.calls.find(call => call.method === 'model.save').payload;
  assert.deepEqual(image.qualities, ['auto', 'high']); assert.equal(image.streamUsage, false);
  h.modelEditor('p'); h.form({ name: 'Chat', modelId: 'chat-1', kind: 'chat', stream: true, streamUsage: true, enabled: true });
  await h.get('model-form').dispatch('submit');
  const chat = h.calls.filter(call => call.method === 'model.save')[1].payload;
  assert.deepEqual(chat.qualities, []); assert.equal(chat.streamUsage, true);
});

test('task rendering includes cancellation, cancelled state and zero usage without invented cost', async () => {
  const h = await harness();
  const running = h.renderTask({ id: 't', status: 'running', snapshot: {} });
  assert.match(running, /data-cancel-task="t"/);
  const complete = h.renderTask({ id: 't', status: 'cancelled', usage: { prompt_tokens: 0, completion_tokens: 3, price: 99 }, snapshot: {} });
  assert.match(complete, /已取消/); assert.match(complete, /prompt_tokens[^<]*0/); assert.match(complete, /completion_tokens[^<]*3/); assert.doesNotMatch(complete, /price|99/);
  assert.match(h.renderTask({ id: 'old', status: 'succeeded', snapshot: {} }), /用量.*未提供/);
});

test('running cancellation warns about billing and persists cancelRequested until refresh', async () => {
  const task = { id: 't', conversationId: 'c', status: 'running', snapshot: {} };
  const h = await harness({ state: initial({ tasks: [task] }), invoke(method) { if (method === 'task.cancel') return { ...task, cancelRequested: true }; } });
  await h.click({ cancelTask: 't' });
  assert.equal(h.data.tasks[0].cancelRequested, true);
  assert.match(h.get('toast').textContent, /可能.*计费/);
});

test('reuse warns about deleted references and requires review before using remaining draft', async () => {
  const task = { id: 't', conversationId: 'c', status: 'succeeded', snapshot: { kind: 'chat' } };
  const h = await harness({ state: initial({ tasks: [task] }), invoke(method) { if (method === 'task.reuse') return { conversationId: 'c', kind: 'chat', modelBindingId: 'm', prompt: '原提示', referenceAssetIds: ['gone'], missingReferenceAssetIds: ['gone'] }; } });
  const pending = h.reuseTask('t'); await settle();
  assert.equal(h.get('confirm-dialog').open, true); assert.match(h.get('confirm-message').textContent, /参考图.*(删除|缺失)/);
  h.finishConfirm(true); await pending;
  assert.equal(h.get('prompt').value, '原提示'); assert.deepEqual([...h.ui.referenceAssetIds], []);
});

test('gallery searches prompt, manages imported references and selection export cancellation', async () => {
  const assets = [{ id: 'a', kind: 'generated', fileName: 'a.png', url: 'asset://local/a', snapshot: { prompt: '海边日落' } }, { id: 'r', kind: 'reference', fileName: 'reference.png', url: 'asset://local/r' }];
  const h = await harness({ state: initial({ assets }), invoke(method) { if (method === 'asset.exportMany') return { saved: false }; } });
  h.ui.view = 'gallery'; h.get('gallery-search').value = '海边'; h.renderGallery();
  assert.match(h.get('gallery-content').innerHTML, /data-select-asset="a"/); assert.match(h.get('gallery-content').innerHTML, /data-delete-asset="a"/);
  await h.click({ action: 'select-all-assets' }); await h.click({ action: 'export-selected-assets' });
  assert.deepEqual(h.calls.find(call => call.method === 'asset.exportMany').payload.ids, ['a']); assert.doesNotMatch(h.get('toast').textContent, /已导出|成功/);
  h.get('gallery-search').value = ''; h.get('gallery-kind').value = 'reference'; h.renderGallery(); assert.match(h.get('gallery-content').innerHTML, /reference.png/);
});

test('asset deletion confirms historical reference warning and removes deleted draft/selection id', async () => {
  const h = await harness({ state: initial({ assets: [{ id: 'r', kind: 'reference', fileName: 'reference.png' }] }), invoke(method) { if (method === 'asset.delete') return { deleted: true }; } });
  h.ui.referenceAssetIds = ['r'];
  await h.click({ selectAsset: 'r' });
  const pending = h.click({ deleteAsset: 'r' }); await settle();
  assert.equal(h.get('confirm-dialog').open, true); assert.match(h.get('confirm-message').textContent, /历史.*(引用|参考)/);
  h.setState(initial()); h.finishConfirm(true); await pending;
  assert.deepEqual([...h.ui.referenceAssetIds], []); assert.equal(h.ui.selectedAssetIds.has('r'), false);
});

test('cancelled single export, backup and restore never report success', async () => {
  for (const [dataset, method, result] of [[{ exportAsset: 'a' }, 'asset.export', { saved: false }], [{ action: 'backup' }, 'settings.backup', { saved: false }], [{ action: 'restore' }, 'settings.restore', { restored: false }]]) {
    const h = await harness({ invoke(name) { if (name === method) return result; } });
    await h.click(dataset); assert.equal(h.calls.some(call => call.method === method), true); assert.doesNotMatch(h.get('toast').textContent, /已导出|已备份|已恢复|成功/);
  }
});

test('restore clears old draft/selection/binding and refreshes all restored state', async () => {
  const next = initial({ conversations: [{ ...conversation, id: 'new' }], models: [{ ...model, id: 'new-model' }] });
  const h = await harness({ invoke(method) { if (method === 'settings.restore') { h.setState(next); return { restored: true, recoveryDirectory: 'recovery' }; } } });
  draft(h, '旧草稿'); h.ui.referenceAssetIds = ['r']; await h.click({ selectAsset: 'r' });
  await h.click({ action: 'restore' });
  assert.equal(h.get('prompt').value, ''); assert.equal(h.ui.conversationId, null); assert.equal(h.ui.modelId, ''); assert.equal(h.ui.selectedAssetIds.size, 0); assert.deepEqual([...h.ui.referenceAssetIds], []);
  assert.equal(h.data.conversations[0].id, 'new'); assert.match(h.get('toast').textContent, /已恢复|恢复完成/);
});

test('incomplete backup reports missing originals rather than a complete backup', async () => {
  const h = await harness({ invoke(method) { if (method === 'settings.backup') return { saved: true, directory: 'backup-dir', complete: false, missingAssets: ['one', 'two'] }; } });
  await h.click({ action: 'backup' });
  assert.match(h.get('backup-status').textContent, /不完整.*2|缺.*2/);
  assert.match(h.get('toast').textContent, /不完整.*2|缺.*2/);
});

test('same-conversation navigation after unknown submit preserves the idempotency key', async () => {
  const h = await harness({ invoke(method) { if (method === 'task.submit') throw new Error('IPC disconnected'); } });
  draft(h); await h.submitTask(event);
  await h.run('openConversation("c")'); await h.submitTask(event);
  assert.equal(submitted(h)[0].payload.requestId, submitted(h)[1].payload.requestId);
});

test('stale snapshot after unknown submit preserves the new conversation and requestId', async () => {
  const h = await harness({ state: initial({ conversations: [] }), invoke(method) { if (method === 'conversation.create') return conversation; if (method === 'task.submit') throw new Error('IPC disconnected'); } });
  h.get('prompt').value = '新对话草稿'; await h.submitTask(event); await h.refresh(); await h.submitTask(event);
  assert.equal(h.calls.filter(call => call.method === 'conversation.create').length, 1);
  assert.equal(submitted(h)[0].payload.requestId, submitted(h)[1].payload.requestId);
});

test('late running cancel response does not replace an already refreshed terminal task', async () => {
  const task = { id: 't', conversationId: 'c', status: 'running', snapshot: {} };
  let finish; const h = await harness({ state: initial({ tasks: [task] }), invoke(method) { if (method === 'task.cancel') return new Promise(resolve => { finish = resolve; }); } });
  const pending = h.click({ cancelTask: 't' }); await settle();
  h.setState(initial({ tasks: [{ ...task, status: 'uncertain' }] })); await h.refresh();
  finish({ ...task, cancelRequested: true }); await pending;
  assert.equal(h.data.tasks[0].status, 'uncertain');
});

test('maintenance state blocks mutations while allowing state refresh recovery', async () => {
  const h = await harness({ state: initial({ settings: { maintenance: 'backup' } }) });
  assert.equal(h.get('backup-button').disabled, true);
  await h.click({ action: 'backup' }); assert.equal(h.calls.some(call => call.method === 'settings.backup'), false);
  h.setState(initial()); await h.click({ action: 'refresh' });
  assert.equal(h.get('backup-button').disabled, false);
});

test('event refresh already in flight cannot unlock a newly accepted task and completed snapshots release it', async () => {
  let finish; let stateCalls = 0;
  const h = await harness({ invoke(method, payload) { if (method === 'task.submit') return accepted(payload); if (method === 'state.get' && ++stateCalls === 2) return new Promise(resolve => { finish = resolve; }); } });
  draft(h); h.receiveEvent({ type: 'state.changed' }); await settle();
  const pending = h.submitTask(event); await settle();
  finish(initial()); await pending;
  assert.equal(h.ui.acceptedTasks.size, 1);
  h.get('prompt').value = '下一条'; h.renderComposer(); assert.equal(h.get('send-button').disabled, true);
  const task = h.data.tasks.find(task => task.id === 't');
  h.setState(initial({ tasks: [{ ...task, status: 'succeeded' }] })); await h.refresh();
  assert.equal(h.ui.acceptedTasks.size, 0); assert.equal(h.get('send-button').disabled, false);
});

test('backup disables reentry while native dialog is pending', async () => {
  let finish; const h = await harness({ invoke(method) { if (method === 'settings.backup') return new Promise(resolve => { finish = resolve; }); } });
  const pending = h.click({ action: 'backup' }); await settle();
  assert.equal(h.get('backup-button').disabled, true); assert.equal(h.get('restore-button').disabled, true);
  await h.click({ action: 'restore' }); assert.equal(h.calls.filter(call => call.method === 'settings.restore').length, 0);
  finish({ saved: true }); await pending; assert.equal(h.get('backup-button').disabled, false);
});
