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
  contains(node) { return node === this; }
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
  const invoke = async (method, payload) => {
    calls.push({ method, payload: JSON.parse(JSON.stringify(payload || {})) });
    if (options.invoke) { const value = await options.invoke(method, payload, state); if (value !== undefined) return value; }
    if (method === 'state.get') return state;
    throw new Error(`Unexpected IPC ${method}`);
  };
  const context = vm.createContext({ document, window: { workbench: { invoke: async (method, payload, resultOptions) => {
    const value = await invoke(method, payload);
    return resultOptions?.envelope === true ? { ok: true, data: value } : value;
  }, subscribe(callback) { context.receive = callback; } }, location: { reload() {} } }, navigator: { clipboard: { async writeText() {} } }, crypto: { randomUUID: (() => { let id = 0; return () => `request-${++id}`; })() }, Intl, Map, Set, setTimeout() { return 1; }, clearTimeout() {}, FormData: class { get(name) { return formValues[name] ?? ''; } getAll(name) { return formValues[name] ?? []; } has(name) { return Boolean(formValues[name]); } }, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch-refinement.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch-workspace.js'), 'utf8'), context);
  if (fs.existsSync(path.join(__dirname, '../app/renderer/batch.js'))) vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/provider-editor.js'), 'utf8'), context);
  vm.runInContext(source, context, { filename: 'renderer.js' });
  await settle();
  const renderer = vm.runInContext('({ batch: typeof batchUI === "undefined" ? undefined : batchUI, data, ui, submitTask, renderAll, renderComposer, renderHistory, renderGallery, renderTask, modelEditor, reuseTask, handleClick, refresh, receiveEvent, finishConfirm })', context);
  return { ...renderer, context, get, calls, setState(value) { state = value; }, form(values) { formValues = values; }, run(code) { return vm.runInContext(code, context); }, async click(dataset) { const button = new Element(); button.dataset = dataset; await renderer.handleClick({ target: { closest: () => button } }); } };
}
function draft(h, prompt = '测试提示词') { h.ui.conversationId = 'c'; h.get('prompt').value = prompt; h.renderComposer(); }
function submitted(h) { return h.calls.filter(call => call.method === 'task.submit'); }
function accepted(payload, status = 'queued') { return { id: 't', requestId: payload.requestId, conversationId: payload.conversationId, status, snapshot: { providerName: '供应商', modelName: '模型', kind: payload.kind, prompt: payload.prompt, params: payload.params } }; }

const projectFixture = overrides => ({ id: 'pr', name: '系列项目', conversationId: 'pc', summary: '统一风格', expectedCount: 1, materials: [{ id: 'i1', name: '第一张', description: '主体画面', selected: true, sourceAssetIds: [] }], materialsRevision: 1, materialsConfirmedRevision: 1, referenceAssetIds: [], draftVersionId: 'v1', confirmedVersionId: null, archived: false, lastTab: 'plan', candidate: null, createdAt: '2026-11-30T01:00:00Z', ...overrides });
const versionFixture = overrides => ({ id: 'v1', projectId: 'pr', version: 1, title: '图片指令文档', commonRequirements: '统一风格', expectedCount: 1, items: [{ itemId: 'i1', number: 1, name: '第一张', group: '主题', scene: '主体画面', finalPrompt: '统一风格\n主体画面', size: '1024x1024', count: 1, referenceAssetIds: [] }], questions: [], validationErrors: [], confirmedAt: null, ...overrides });
const batchState = overrides => initial({ models: [model, { ...model, id: 'im', kind: 'image', sizes: ['1024x1024'], qualities: ['hd'], referenceImages: true }], projects: [projectFixture()], planVersions: [versionFixture()], batchRuns: [], batchOutputs: [], ...overrides });
const batchAction = (h, action, extra = {}) => h.batch.click({ batchAction: action, ...extra });

// Model the relevant browser boundary: replacing content destroys its scroller,
// and setting scrollTop clamps to layout height. Other tests keep the minimal DOM.
function batchScrollDOM(h) {
  let mounted = null, height = 1200;
  const content = h.get('batch-content'), originalGet = h.context.document.getElementById;
  h.context.document.getElementById = id => id === 'batch-messages' ? mounted : originalGet(id);
  content.querySelector = selector => selector === '#batch-messages' ? mounted : null;
  Object.defineProperty(content, 'innerHTML', {
    get() { return this.markup || ''; },
    set(value) {
      this.markup = value; mounted = null;
      if (!value.includes('id="batch-messages"')) return;
      mounted = new Element('batch-messages'); mounted.clientHeight = 200; mounted.scrollHeight = height;
      let top = 0;
      Object.defineProperty(mounted, 'scrollTop', { get: () => top, set(value) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); } });
    },
  });
  return { current: () => mounted, height(value) { height = value; } };
}

// These behaviors would break if refresh replaced draft state or request identity,
// if received AI text mutated versions, or if uncertain used ordinary resume.
test('renderer recreates a coded rejection from plain IPC data without relying on bridged Error properties', async () => {
  const h = await harness();
  h.context.window.workbench.invoke = async (method, payload, resultOptions) => {
    assert.equal(method, 'project.chat'); assert.equal(resultOptions?.envelope, true);
    return { ok: false, error: '单次上下文超过预算。', code: 'PROJECT_CONTEXT_LIMIT' };
  };
  await assert.rejects(h.run("api('project.chat', {projectId:'pr'})"), error => error.code === 'PROJECT_CONTEXT_LIMIT' && /预算/.test(error.message));
  h.context.window.workbench.invoke = async () => { throw Error('IPC disconnected'); };
  await assert.rejects(h.run("api('project.chat', {projectId:'pr'})"), error => error.code === undefined && /IPC disconnected/.test(error.message));
});

test('batch navigation creates a project with stable request identity and source snapshot intent', async () => {
  const h = await harness({ state: batchState(), invoke(method) { if (method === 'project.create') return projectFixture(); } });
  await h.click({ view: 'batch' });
  assert.equal(h.get('batch-view').hidden, false);
  await h.batch.create('c'); await h.batch.create('c');
  const calls = h.calls.filter(call => call.method === 'project.create');
  assert.equal(calls[0].payload.sourceConversationId, 'c'); assert.equal(calls[0].payload.requestId, calls[1].payload.requestId);
  assert.equal(h.batch.state.projectId, 'pr');
});

test('document artifact escapes model text and opens its exact generated version without manual apply', async () => {
  const v = versionFixture({ id: 'v2', version: 2, title: '<img src=x onerror=1>' });
  const h = await harness({ state: batchState({ planVersions: [versionFixture(), v], messages: [{ conversationId: 'pc', role: 'assistant', content: '<script>raw</script>', planVersionId: 'v2' }] }) });
  await h.batch.open('pr');
  assert.match(h.get('batch-content').innerHTML, /&lt;script&gt;raw/); assert.doesNotMatch(h.get('batch-content').innerHTML, /<script>|<img src=x/);
  await batchAction(h, 'open-document', { versionId: 'v2' });
  assert.equal(h.batch.state.versionId, 'v2'); assert.match(h.get('batch-content').innerHTML, /&lt;img src=x onerror=1&gt;/);
  assert.equal(h.calls.some(call => call.method === 'plan.apply'), false);
});

test('selected confirmed version is read-only but exports that exact version', async () => {
  const h = await harness({ state: batchState({ planVersions: [versionFixture({ confirmedAt: '2026-11-30', confirmedModelBindingId: 'im' }), versionFixture({ id: 'v2', version: 2 })], projects: [projectFixture({ draftVersionId: 'v2', confirmedVersionId: 'v1' })] }), invoke(method) { if (method === 'plan.exportMarkdown') return { canceled: true }; } });
  await h.batch.open('pr'); h.batch.state.tab = 'doc'; h.batch.state.versionId = 'v1'; h.batch.render();
  assert.match(h.get('batch-content').innerHTML, /已确认.*只读/s);
  await batchAction(h, 'save-document'); assert.equal(h.calls.some(call => call.method === 'plan.update'), false);
  await batchAction(h, 'export'); assert.equal(h.calls.find(call => call.method === 'plan.exportMarkdown').payload.versionId, 'v1');
});

test('batch drafts survive refresh and tab switches while new versions never overwrite the base', async () => {
  const h = await harness({ state: batchState(), invoke(method) { if (method === 'plan.update') return versionFixture({ id: 'v2', version: 2 }); } });
  await h.batch.open('pr'); h.batch.state.tab = 'doc'; h.batch.render();
  h.batch.input({ dataset: { batchField: 'commonRequirements' }, value: '未保存的新要求' });
  await h.refresh(); await batchAction(h, 'tab', { tab: 'plan' }); await batchAction(h, 'tab', { tab: 'doc' });
  assert.match(h.get('batch-content').innerHTML, /未保存的新要求/);
  await batchAction(h, 'save-document');
  const call = h.calls.find(call => call.method === 'plan.update'); assert.equal(call.payload.versionId, 'v1'); assert.equal(call.payload.commonRequirements, '未保存的新要求');
});

test('plan request unknown outcome retains requestId; acceptance plus refresh failure blocks reissue', async () => {
  let accept = false; let failRefresh = false;
  const h = await harness({ state: batchState(), invoke(method, payload) { if (method === 'plan.generate') { if (!accept) throw new Error('断开'); failRefresh = true; return { id: 'pt', conversationId: 'pc', status: 'queued', requestId: payload.requestId }; } if (method === 'state.get' && failRefresh) throw new Error('刷新失败'); } });
  await h.batch.open('pr'); h.batch.input({ dataset: { batchField: 'chatModel' }, value: 'm' });
  await batchAction(h, 'generate'); await batchAction(h, 'generate'); accept = true; await batchAction(h, 'generate'); await batchAction(h, 'generate');
  const calls = h.calls.filter(call => call.method === 'plan.generate'); assert.equal(calls.length, 3); assert.equal(new Set(calls.map(call => call.payload.requestId)).size, 1);
  assert.match(h.get('batch-notice').textContent, /已受理.*勿.*重/);
});

test('running batch locks document changes while allowing ordinary project chat', async () => {
  const h = await harness({ state: batchState({ batchRuns: [{ id: 'run', projectId: 'pr', status: 'running', items: [] }] }), invoke(method, payload) { if (method === 'project.chat') return { id: 'chat', status: 'queued', conversationId: 'pc', requestId: payload.requestId }; } });
  await h.batch.open('pr'); h.batch.input({ dataset: { batchField: 'chatModel' }, value: 'm' }); h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '继续聊需求' });
  await batchAction(h, 'send'); await batchAction(h, 'apply'); await batchAction(h, 'confirm'); await batchAction(h, 'delete-project');
  assert.equal(h.calls.some(call => call.method === 'project.chat'), true);
  assert.equal(h.calls.some(call => ['plan.apply', 'plan.confirm', 'project.delete'].includes(call.method)), false);
});

test('start is blocked without confirmed version, prepared selection and native directory authorization', async () => {
  const h = await harness({ state: batchState() }); await h.batch.open('pr'); h.batch.state.tab = 'run'; h.batch.render();
  await batchAction(h, 'start'); assert.equal(h.calls.some(call => call.method === 'batch.start'), false);
  assert.match(h.get('batch-content').innerHTML, /确认版本|先确认/);
});

test('prepare applies selectedByDefault and preserves explicit reuse/redo selection in start intent', async () => {
  const h = await harness({ state: batchState({ projects: [projectFixture({ confirmedVersionId: 'v1' })], planVersions: [versionFixture({ confirmedAt: '2026-11-30', confirmedModelBindingId: 'im' })] }), invoke(method) { if (method === 'batch.prepare') return { items: [{ itemId: 'i1', reusable: true, sourceAssetId: 'a', selectedByDefault: false }] }; if (method === 'batch.pickDirectory') return { directory: 'chosen', authorizationId: 'token' }; } });
  await h.batch.open('pr'); await batchAction(h, 'prepare');
  assert.equal(h.batch.current().selected.has('i1'), false);
  h.batch.input({ dataset: { batchSelect: 'i1' }, checked: true });
  assert.deepEqual([...h.batch.current().selected], ['i1']); assert.equal(h.batch.current().force.has('i1'), false);
  h.batch.input({ dataset: { batchForce: 'i1' }, checked: true });
  assert.equal(h.batch.current().force.has('i1'), true);
  await batchAction(h, 'pick-directory'); assert.equal(h.batch.current().authorizationId, 'token');
});

test('uncertain cannot resume and all resolutions carry explicit warning and correct payload', async () => {
  const run = { id: 'run', projectId: 'pr', planVersionId: 'v1', status: 'paused', items: [{ itemId: 'i1', generationStatus: 'uncertain' }] };
  const h = await harness({ state: batchState({ batchRuns: [run], assets: [{ id: 'a', kind: 'generated', url: 'asset://local/a' }] }), invoke(method) { if (method === 'batch.resolveUncertain') return run; } });
  await h.batch.open('pr'); h.batch.state.tab = 'run'; h.batch.render();
  assert.match(h.get('batch-content').innerHTML, /上游仍可能生成或计费/);
  await batchAction(h, 'resume'); assert.equal(h.calls.some(call => call.method === 'batch.resume'), false);
  for (const action of ['retry', 'skip', 'link']) {
    h.batch.input({ dataset: { batchLink: 'i1' }, value: 'a' });
    const pending = batchAction(h, 'resolve', { itemId: 'i1', resolution: action }); await settle();
    assert.match(h.get('confirm-message').textContent, /核对|重复计费/); h.finishConfirm(true); await pending;
  }
  const calls = h.calls.filter(call => call.method === 'batch.resolveUncertain');
  assert.deepEqual(calls.map(call => call.payload.action), ['retry', 'skip', 'link']); assert.equal(calls[2].payload.assetId, 'a');
});

test('failed save only invokes retrySave and displays generated-but-not-saved state', async () => {
  const h = await harness({ state: batchState({ batchRuns: [{ id: 'run', projectId: 'pr', status: 'paused', items: [{ itemId: 'i1' }] }], batchOutputs: [{ id: 'out', runId: 'run', itemId: 'i1', generationStatus: 'succeeded', saveStatus: 'failed', saveError: '磁盘满', assetId: 'a' }] }), invoke(method) { if (method === 'batch.retrySave') return {}; } });
  await h.batch.open('pr'); h.batch.state.tab = 'run'; h.batch.render();
  assert.match(h.get('batch-content').innerHTML, /已生成，保存待处理/);
  await batchAction(h, 'retry-save', { outputId: 'out' });
  assert.equal(h.calls.filter(call => call.method === 'batch.retrySave').length, 1); assert.equal(h.calls.some(call => ['task.submit', 'batch.start', 'batch.redo'].includes(call.method)), false);
});

test('project gallery filters linked assets and returns to project without discarding drafts', async () => {
  const h = await harness({ state: batchState({ assets: [{ id: 'a', projectId: 'pr', kind: 'generated', url: 'asset://local/a' }, { id: 'b', kind: 'generated', url: 'asset://local/b' }] }) });
  await h.batch.open('pr'); h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '保留草稿' });
  await batchAction(h, 'gallery'); assert.equal(h.ui.view, 'gallery'); assert.match(h.get('gallery-content').innerHTML, /data-preview-asset="a"/); assert.doesNotMatch(h.get('gallery-content').innerHTML, /data-preview-asset="b"/);
  await h.click({ batchProject: 'pr' }); assert.equal(h.batch.current().chatPrompt, '保留草稿');
});

test('project conversation deletion is disabled and points to project deletion', async () => {
  const h = await harness({ state: batchState({ conversations: [{ id: 'pc', projectId: 'pr', title: '项目对话' }] }) });
  const pending = h.click({ deleteConversation: 'pc' }); await settle(); if (h.get('confirm-dialog').open) h.finishConfirm(true); await pending;
  assert.equal(h.calls.some(call => call.method === 'conversation.delete'), false); assert.match(h.get('toast').textContent, /删除/);
});


test('accepted batch start keeps a stable intent through refresh failure and disables implicit resubmission', async () => {
  let fail = false;
  const h = await harness({ state: batchState({ projects: [projectFixture({ confirmedVersionId: 'v1' })], planVersions: [versionFixture({ confirmedAt: '2026-11-30', confirmedModelBindingId: 'im' })] }), invoke(method, payload) { if (method === 'batch.prepare') return { items: [{ itemId: 'i1', reusable: false, selectedByDefault: true }] }; if (method === 'batch.pickDirectory') return { directory: 'chosen', authorizationId: 'token' }; if (method === 'batch.start') { fail = true; return { id: 'run', requestId: payload.requestId, projectId: 'pr', status: 'running', items: [] }; } if (method === 'state.get' && fail) throw new Error('刷新失败'); } });
  await h.batch.open('pr'); await batchAction(h, 'prepare'); await batchAction(h, 'pick-directory');
  const pending = batchAction(h, 'start'); await settle(); assert.match(h.get('confirm-message').textContent, /v1.*1.*chosen/); h.finishConfirm(true); await pending;
  await batchAction(h, 'start'); assert.equal(h.calls.filter(c => c.method === 'batch.start').length, 1); assert.match(h.get('batch-notice').textContent, /已受理.*勿.*重/);
});

test('batch task history does not expose ordinary reuse that could bypass run uncertainty resolution', async () => {
  const h = await harness({ state: batchState() });
  const rendered = h.renderTask({ id: 'bt', projectId: 'pr', purpose: 'batch', itemId: 'i1', planVersionId: 'v1', status: 'uncertain', snapshot: { kind: 'image' } });
  assert.match(rendered, /系列项目/); assert.match(rendered, /v1/); assert.doesNotMatch(rendered, /data-reuse-task/);
});

test('archived projects keep document read-only and never expose malformed raw candidate data', async () => {
  const h = await harness({ state: batchState({ projects: [projectFixture({ archived: true, candidate: { rawReply: 'broken JSON', plan: null, errors: [{ itemIndex: 0, field: 'scene', message: '缺字段' }] } })] }) });
  await h.batch.open('pr');
  assert.match(h.get('batch-content').innerHTML, /data-item-field="scene" readonly/);
  assert.doesNotMatch(h.get('batch-content').innerHTML, /broken JSON|缺字段/);
  h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '不应发送' });
  await batchAction(h, 'send'); await batchAction(h, 'apply');
  assert.equal(h.calls.some(c => ['plan.apply', 'project.chat'].includes(c.method)), false);
});

test('typing a chat message enables send without replacing focused composer markup', async () => {
  const h = await harness({ state: batchState() }); await h.batch.open('pr');
  const send = new Element(); send.disabled = true;
  h.get('batch-content').querySelectorAll = selector => selector.includes('="send"') ? [send] : [];
  const before = h.get('batch-content').innerHTML;
  h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '继续讨论' });
  assert.equal(send.disabled, false); assert.equal(h.get('batch-content').innerHTML, before);
  assert.equal(h.batch.current().chatPrompt, '继续讨论');
});

test('editing a document disables confirmation immediately while preserving the edit', async () => {
  const h = await harness({ state: batchState() }); await h.batch.open('pr'); h.batch.state.tab = 'doc'; h.batch.render();
  const confirm = new Element(); confirm.disabled = false;
  h.get('batch-content').querySelectorAll = selector => selector.includes('="confirm"') ? [confirm] : [];
  h.batch.input({ dataset: { batchItem: 'i1', itemField: 'scene' }, value: '未保存画面' });
  assert.equal(confirm.disabled, true); assert.match(h.get('batch-dirty').textContent, /未保存/);
});

test('batch refresh displays completed reply and document artifact without discarding an unsent message', async () => {
  const h = await harness({ state: batchState() }); await h.batch.open('pr');
  h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '未发送消息' });
  h.setState(batchState({ projects: [projectFixture({ draftVersionId: 'v2' })], planVersions: [versionFixture(), versionFixture({ id: 'v2', version: 2 })], messages: [{ conversationId: 'pc', role: 'assistant', content: '新回复', planVersionId: 'v2' }] })); await h.refresh();
  assert.match(h.get('batch-content').innerHTML, /新回复/); assert.match(h.get('batch-content').innerHTML, /未发送消息/);
  assert.equal(h.batch.state.versionId, 'v2'); assert.equal(h.batch.current().sidebar, 'document');
});

test('run selector displays the chosen historical run and pending entries can be explicitly skipped', async () => {
  const h = await harness({ state: batchState({ batchRuns: [
    { id: 'new', projectId: 'pr', status: 'completed', createdAt: '2026-11-30', items: [] },
    { id: 'old', projectId: 'pr', status: 'paused', createdAt: '2026-11-29', items: [{ itemId: 'pending', name: '历史待发送条目', status: 'pending' }] },
  ] }) });
  await h.batch.open('pr'); h.batch.state.tab = 'run'; h.batch.render();
  h.batch.input({ dataset: { batchField: 'runId' }, value: 'old' });
  assert.match(h.get('batch-content').innerHTML, /历史待发送条目/);
  assert.match(h.get('batch-content').innerHTML, /data-batch-action="skip"/);
});

test('save retry that remains failed never reports a completed save', async () => {
  const h = await harness({ state: batchState({ batchRuns: [{ id: 'run', projectId: 'pr', status: 'paused', items: [{ itemId: 'i1' }] }] }), invoke(method) { if (method === 'batch.retrySave') return { id: 'out', runId: 'run', itemId: 'i1', generationStatus: 'succeeded', saveStatus: 'failed', saveError: '磁盘仍满' }; } });
  await h.batch.open('pr'); await batchAction(h, 'retry-save', { outputId: 'out' });
  assert.match(h.get('batch-notice').textContent, /磁盘仍满/);
  assert.doesNotMatch(h.get('batch-notice').textContent, /保存操作已完成/);
});

test('accepted uncertain resolution is retained when refresh fails and cannot be implicitly resubmitted', async () => {
  let failed = false; const run = { id: 'run', projectId: 'pr', status: 'paused', items: [{ itemId: 'i1', status: 'uncertain' }] };
  const h = await harness({ state: batchState({ batchRuns: [run] }), invoke(method) { if (method === 'batch.resolveUncertain') { failed = true; return { ...run, status: 'running', items: [{ itemId: 'i1', status: 'queued' }] }; } if (method === 'state.get' && failed) throw new Error('刷新失败'); } });
  await h.batch.open('pr');
  const pending = batchAction(h, 'resolve', { itemId: 'i1', resolution: 'retry' }); await settle(); h.finishConfirm(true); await pending;
  assert.equal(h.data.batchRuns[0].status, 'running');
  const again = batchAction(h, 'resolve', { itemId: 'i1', resolution: 'retry' }); await settle(); if (h.get('confirm-dialog').open) h.finishConfirm(true); await again;
  assert.equal(h.calls.filter(c => c.method === 'batch.resolveUncertain').length, 1);
});

test('choosing a directory for a new run never relocates a selected historical run', async () => {
  const h = await harness({ state: batchState({ batchRuns: [{ id: 'old', projectId: 'pr', status: 'completed', items: [] }] }), invoke(method) { if (method === 'batch.pickDirectory') return { directory: 'new-root', authorizationId: 'new-grant' }; } });
  await h.batch.open('pr'); await batchAction(h, 'pick-directory');
  assert.deepEqual(h.calls.find(c => c.method === 'batch.pickDirectory').payload, {});
});

test('resume uses only the selected runs grant, never a new-run configuration directory', async () => {
  const run = { id: 'old', projectId: 'pr', status: 'paused', outputNeedsSelection: false, items: [] };
  const h = await harness({ state: batchState({ batchRuns: [run] }), invoke(method) { if (method === 'batch.pickDirectory') return { directory: 'new-root', authorizationId: 'new-grant' }; if (method === 'batch.resume') return run; } });
  await h.batch.open('pr'); await batchAction(h, 'pick-directory'); await batchAction(h, 'resume');
  assert.deepEqual(h.calls.find(c => c.method === 'batch.resume').payload, { runId: 'old' });
});

test('saving an edited draft leaves the historical version text unchanged when reopened', async () => {
  const h = await harness({ state: batchState(), invoke(method, payload) { if (method === 'plan.update') return versionFixture({ id: 'v2', version: 2, commonRequirements: payload.commonRequirements }); } });
  await h.batch.open('pr'); h.batch.state.tab = 'doc'; h.batch.render();
  h.batch.input({ dataset: { batchField: 'commonRequirements' }, value: '新版本专属要求' }); await batchAction(h, 'save-document');
  h.batch.input({ dataset: { batchField: 'versionId' }, value: 'v1' });
  assert.doesNotMatch(h.get('batch-content').innerHTML.split('<section class="material-document-panel"')[1], /新版本专属要求/);
  assert.match(h.get('batch-content').innerHTML, /统一风格/);
});

test('stale snapshot cannot overwrite an accepted existing run before a newer terminal snapshot arrives', async () => {
  const run = { id: 'run', projectId: 'pr', status: 'paused', updatedAt: '2026-11-30T10:00:00Z', items: [] };
  const h = await harness({ state: batchState({ batchRuns: [run] }), invoke(method) { if (method === 'batch.resume') return { ...run, status: 'running', updatedAt: '2026-11-30T10:00:01Z' }; } });
  await h.batch.open('pr'); await batchAction(h, 'resume');
  assert.equal(h.data.batchRuns[0].status, 'running');
  h.setState(batchState({ batchRuns: [{ ...run, status: 'completed', updatedAt: '2026-11-30T10:00:02Z' }] })); await h.refresh();
  assert.equal(h.data.batchRuns[0].status, 'completed');
});

test('changed plan context after unknown response starts a distinct intent while unchanged context retries safely', async () => {
  const h = await harness({ state: batchState(), invoke(method, payload) { if (method === 'plan.generate') throw new Error('断开'); if (method === 'project.update') return projectFixture({ summary: payload.summary }); } });
  await h.batch.open('pr'); await batchAction(h, 'generate'); await batchAction(h, 'generate');
  h.batch.input({ dataset: { batchField: 'summary' }, value: '更改后的明确要求' }); await batchAction(h, 'generate');
  const calls = h.calls.filter(c => c.method === 'plan.generate');
  assert.equal(calls[0].payload.requestId, calls[1].payload.requestId);
  assert.notEqual(calls[1].payload.requestId, calls[2].payload.requestId);
});

function confirmedPlanningProject(f) {
  const { candidate } = require('./helpers/batch.cjs');
  const project = f.project();
  f.store().put('projects', { ...project, materials: candidate().items.map(item => ({ id: item.itemId, name: item.name, description: item.scene, sourceAssetIds: [], selected: true })), materialsRevision: 1, materialsConfirmedRevision: 1 });
  return project;
}

test('lost accepted plan response is recovered by requestId and unchanged retries create one real core task', async t => {
  const { setup, candidate } = require('./helpers/batch.cjs');
  let chatCalls = 0, drop = true;
  const f = setup(t, { chat: async () => { chatCalls++; return { text: JSON.stringify(candidate()) }; } });
  const project = confirmedPlanningProject(f);
  const h = await harness({ state: f.invoke('state.get'), invoke: async (method, payload) => {
    const result = await f.invoke(method, payload);
    if (method === 'plan.generate' && drop) { drop = false; throw Error('lost IPC response after acceptance'); }
    return result;
  } });
  await h.batch.open(project.id); await batchAction(h, 'generate');
  assert.match(h.get('batch-notice').textContent, /未确认/);
  await f.idle(); await h.refresh();
  await batchAction(h, 'generate'); await batchAction(h, 'generate'); await f.idle();
  assert.equal(chatCalls, 1);
  assert.equal(f.invoke('state.get').tasks.length, 1);
  assert.equal(new Set(h.calls.filter(c => c.method === 'plan.generate').map(c => c.payload.requestId)).size, 1);
  assert.equal(h.batch.current().requests.get('plan').accepted, f.invoke('state.get').tasks[0].id);
  assert.doesNotMatch(h.get('batch-notice').textContent, /未确认/);
});

test('changed summary rechecks the current plan locally; only an explicitly confirmed rewrite spends another request', async t => {
  const { setup, candidate } = require('./helpers/batch.cjs');
  let chatCalls = 0;
  const f = setup(t, { chat: async () => { chatCalls++; return { text: JSON.stringify(candidate()) }; } });
  const project = confirmedPlanningProject(f);
  const h = await harness({ state: f.invoke('state.get'), invoke: (method, payload) => f.invoke(method, payload) });
  await h.batch.open(project.id); await batchAction(h, 'generate'); await f.idle(); await h.refresh();
  await batchAction(h, 'generate'); assert.equal(chatCalls, 1);
  await batchAction(h, 'results-tab', { tab: 'materials' });
  assert.match(h.get('batch-content').innerHTML, /data-batch-action="generate-new"/);
  const cancel = batchAction(h, 'generate-new'); await settle();
  assert.match(h.get('confirm-message').textContent, /新增.*请求.*费用/); h.finishConfirm(false); await cancel;
  assert.equal(chatCalls, 1);
  const retry = batchAction(h, 'generate-new'); await settle(); h.finishConfirm(true); await retry;
  await f.idle(); await h.refresh(); assert.equal(chatCalls, 2);
  assert.match(h.get('batch-content').innerHTML, /整份重写预览/);
  const original = f.invoke('plan.list', { projectId: project.id });
  h.batch.input({ dataset: { batchField: 'summary' }, value: '改为另一组明确需求' });
  await batchAction(h, 'generate'); await f.idle(); assert.equal(chatCalls, 2);
  assert.equal(f.invoke('project.get', { id: project.id }).summary, '改为另一组明确需求');
  assert.match(h.get('batch-notice').textContent, /未发送模型请求/);
  assert.equal(f.invoke('state.get').tasks.length, 2);
  assert.deepEqual(f.invoke('plan.list', { projectId: project.id }), original);
  const ids = h.calls.filter(c => c.method === 'plan.generate').map(c => c.payload.requestId);
  assert.equal(new Set(ids).size, 3);
});

test('recovering a lost project chat response never resends its retained draft', async t => {
  const { setup } = require('./helpers/batch.cjs');
  const f = setup(t), project = f.project(); let drop = true;
  const h = await harness({ state: f.invoke('state.get'), invoke: async (method, payload) => {
    const result = await f.invoke(method, payload);
    if (method === 'project.chat' && drop) { drop = false; throw Error('lost chat acceptance'); }
    return result;
  } });
  await h.batch.open(project.id); h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '保留的需求' });
  await batchAction(h, 'send'); await f.idle(); await h.refresh();
  await batchAction(h, 'send'); await f.idle();
  assert.equal(f.invoke('state.get').tasks.length, 1);
  h.batch.input({ dataset: { batchField: 'chatPrompt' }, value: '明确的新需求' });
  await batchAction(h, 'send'); await f.idle(); assert.equal(f.invoke('state.get').tasks.length, 2);
});

test('ordinary discussion changes the request ID but only a changed material triggers a paid update', async t => {
  const { setup, candidate } = require('./helpers/batch.cjs');
  let reply;
  const f = setup(t, { chat: async () => ({ text: JSON.stringify(reply) }) });
  const projectId = f.project().id;
  const discuss = async (requestId, prompt) => {
    f.invoke('project.chat', { projectId, modelBindingId: f.chat.id, requestId, prompt }); await f.idle();
  };
  const rows = candidate().items.map(({ itemId: id, name, group, scene: description }) => ({ id, name, group, description, selected: true, sourceAssetIds: [] }));
  reply = { reply: '清单', materials: rows }; await discuss('inventory', '生成素材清单');
  const h = await harness({ state: f.invoke('state.get'), invoke: (method, payload) => f.invoke(method, payload) });
  const intents = () => h.calls.filter(c => c.method === 'plan.generate').map(c => c.payload.requestId);
  const plans = () => f.invoke('state.get').tasks.filter(task => task.purpose === 'plan');
  reply = candidate(); await h.batch.open(projectId); await batchAction(h, 'generate'); await f.idle(); await h.refresh();
  const original = f.invoke('plan.list', { projectId })[0];
  await batchAction(h, 'generate'); assert.equal(intents().length, 1); // Plan output is not a new intent.
  reply = { reply: '先讨论，不改清单。' }; await discuss('new-discussion', '新需求：加上花纹'); await h.refresh();
  await batchAction(h, 'generate'); await f.idle();
  assert.equal(new Set(intents()).size, 2); assert.equal(plans().length, 1);
  assert.match(h.get('batch-notice').textContent, /未发送模型请求/);
  reply = { reply: '已修改封面', materials: [{ ...rows[0], description: '白色桌面上的花纹' }, rows[1]] };
  await discuss('edit-row', '生成素材清单'); await h.refresh();
  assert.equal(f.invoke('project.get', { id: projectId }).materials[0].description, '白色桌面上的花纹');
  reply = candidate({ expectedCount: 1, items: [{ ...candidate().items[0], finalPrompt: '带花纹的封面' }] });
  await batchAction(h, 'generate'); await f.idle(); await h.refresh();
  assert.equal(new Set(intents()).size, 3); assert.equal(plans().length, 2, h.get('batch-notice').textContent);
  const update = plans().find(task => task.requestId === intents()[2]);
  assert.deepEqual(update.snapshot.planContext.targetItemIds, ['cover']);
  const live = f.invoke('plan.list', { projectId }); assert.equal(live.length, 1); assert.equal(live[0].version, 1);
  assert.match(live[0].items[0].finalPrompt, /带花纹的封面/); assert.deepEqual(live[0].items[1], original.items[1]);
});

test('real core running task is shown as generating before output settlement', async t => {
  const { setup, PNG } = require('./helpers/batch.cjs');
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const f = setup(t, { generate: async () => { entered.resolve(); await release.promise; return { images: [{ bytes: PNG }] }; } });
  try {
    const input = await f.ready(1);
    const run = await f.invoke('batch.start', { ...input, requestId: 'renderer-running' });
    await entered.promise;
    const snapshot = f.invoke('state.get');
    assert.equal(snapshot.tasks[0].status, 'running');
    assert.equal(snapshot.batchOutputs[0].generationStatus, 'queued');
    const h = await harness({ state: snapshot }); await h.batch.open(run.projectId);
    h.batch.state.tab = 'run'; h.batch.render();
    assert.match(h.get('batch-content').innerHTML, /生成中 · 等待保存/);
    release.resolve(); await f.idle(); h.setState(f.invoke('state.get')); await h.refresh();
    assert.match(h.get('batch-content').innerHTML, /已生成 · 已保存/);
  } finally { release.resolve(); await f.idle(); }
});

test('run display follows only the current attempt task and preserves output resolution and save failure', async () => {
  const item = { itemId: 'i1', attemptId: 'new-attempt', taskId: 'new-task', outputId: 'new-output', status: 'queued' };
  const run = { id: 'run', projectId: 'pr', status: 'paused', items: [item] };
  const current = { id: 'new-output', runId: 'run', itemId: 'i1', attemptId: 'new-attempt', taskId: 'new-task', generationStatus: 'queued', saveStatus: 'pending' };
  const old = { ...current, id: 'old-output', attemptId: 'old-attempt', taskId: 'old-task', generationStatus: 'uncertain', resolution: 'skip' };
  const h = await harness({ state: batchState({ batchRuns: [run], batchOutputs: [current, old], tasks: [{ id: 'old-task', status: 'running' }, { id: 'new-task', status: 'queued' }] }) });
  await h.batch.open('pr'); h.batch.state.tab = 'run'; h.batch.render();
  assert.match(h.get('batch-content').innerHTML, /等待生成 · 等待保存/);
  assert.doesNotMatch(h.get('batch-content').innerHTML, /生成中|上游仍可能生成或计费/);
  h.data.tasks[1].status = 'running'; h.batch.render(); assert.match(h.get('batch-content').innerHTML, /生成中 · 等待保存/);
  h.data.tasks[1].status = 'uncertain'; h.batch.render(); assert.match(h.get('batch-content').innerHTML, /待核对：上游仍可能生成或计费/);
  current.generationStatus = 'uncertain'; current.resolution = 'skip'; h.batch.render();
  assert.doesNotMatch(h.get('batch-content').innerHTML, /data-batch-action="resolve"/);
  current.generationStatus = 'succeeded'; current.saveStatus = 'failed'; h.batch.render();
  assert.match(h.get('batch-content').innerHTML, /已生成 · 已生成，保存待处理/);
  h.data.batchRuns[0].items[0] = { itemId: 'i1', attemptId: 'next-attempt', taskId: null, outputId: null, status: 'pending' };
  h.batch.render(); assert.match(h.get('batch-content').innerHTML, /等待生成 · 等待保存/);
  assert.doesNotMatch(h.get('batch-content').innerHTML, /保存待处理|data-batch-action="resolve"/);
});

test('project stream follows its own scroller only at bottom and never moves a history reader or studio', async () => {
  const h = await harness({ state: batchState() }), dom = batchScrollDOM(h);
  await h.batch.open('pr');
  const messages = dom.current(), studio = h.get('message-scroll');
  studio.scrollTop = 17;
  const response = new Element(); response.dataset.taskResponse = 'stream-task';
  response.closest = selector => selector.includes('#batch-messages') ? dom.current() : null;
  response.parentElement = new Element();
  Object.defineProperty(response, 'textContent', { set() { dom.current().scrollHeight += 500; } });
  h.context.document.querySelectorAll = selector => selector === '[data-task-response]' ? [response] : [];
  messages.scrollTop = messages.scrollHeight;
  h.receiveEvent({ type: 'task.delta', taskId: 'stream-task', text: 'new streamed text' });
  assert.equal(messages.scrollTop, messages.scrollHeight - messages.clientHeight);
  assert.equal(studio.scrollTop, 17);
  messages.scrollTop = 200;
  h.receiveEvent({ type: 'task.delta', taskId: 'stream-task', text: 'more streamed text' });
  assert.equal(messages.scrollTop, 200);
  assert.equal(studio.scrollTop, 17);
});

test('project message re-render starts at bottom, preserves history reading and follows bottom across refresh', async () => {
  const h = await harness({ state: batchState() }), dom = batchScrollDOM(h);
  await h.batch.open('pr');
  assert.equal(dom.current().scrollTop, 1000, 'initial project entry shows latest messages');
  dom.current().scrollTop = 200; const before = dom.current();
  await h.refresh();
  assert.notEqual(dom.current(), before, 'content replacement creates a fresh DOM scroller');
  assert.equal(dom.current().scrollTop, 200, 'history position survives normal refresh');
  await batchAction(h, 'tab', { tab: 'run' }); await batchAction(h, 'tab', { tab: 'plan' });
  assert.equal(dom.current().scrollTop, 200, 'tab round-trip retains history position');
  dom.current().scrollTop = dom.current().scrollHeight; dom.height(1700); await h.refresh();
  assert.equal(dom.current().scrollTop, 1500, 'new snapshot follows bottom if already following');
});

test('message scroll positions remain separate when switching projects', async () => {
  const h = await harness({ state: batchState({ projects: [projectFixture(), projectFixture({ id: 'pr2', conversationId: 'pc2' })] }) }), dom = batchScrollDOM(h);
  await h.batch.open('pr'); dom.current().scrollTop = 200;
  await h.batch.open('pr2'); assert.equal(dom.current().scrollTop, 1000);
  dom.current().scrollTop = 300;
  await h.batch.open('pr'); assert.equal(dom.current().scrollTop, 200);
  await h.batch.open('pr2'); assert.equal(dom.current().scrollTop, 300);
});

test('changing image model clears incompatible quality before displaying the new configuration', async () => {
  const h = await harness({ state: batchState() }); await h.batch.open('pr');
  h.batch.input({ dataset: { batchField: 'quality' }, value: 'hd' });
  h.batch.input({ dataset: { batchField: 'imageModel' }, value: 'another-model' });
  assert.equal(h.batch.current().quality, '');
});

test('same source after new messages creates a new snapshot intent while unchanged source is idempotent', async () => {
  const h = await harness({ state: batchState(), invoke(method) { if (method === 'project.create') return projectFixture(); } });
  await h.batch.create('c'); h.data.messages.push({ conversationId: 'c', role: 'user', content: '新增需求' }); await h.batch.create('c');
  const calls = h.calls.filter(c => c.method === 'project.create'); assert.notEqual(calls[0].payload.requestId, calls[1].payload.requestId);
});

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

test('history uses the current project name for existing records while preserving ordinary and orphan titles', async () => {
  const h = await harness({ state: batchState({
    projects: [projectFixture({ name: '最强祖师' })],
    conversations: [conversation, { ...conversation, id: 'pc', title: '新创作项目', projectId: 'pr' }, { ...conversation, id: 'orphan', title: '保留的对话', projectId: 'missing' }],
  }) });
  h.renderHistory();
  const markup = h.get('history-list').innerHTML;
  assert.match(markup, /<h2>最强祖师<\/h2>/);
  assert.doesNotMatch(markup, /新创作项目/);
  assert.match(markup, /<h2>测试对话<\/h2>/);
  assert.match(markup, /<h2>保留的对话<\/h2>/);
  assert.match(markup, /data-batch-project="pr"/);
});

test('history searches current project names and follows subsequent rename snapshots', async () => {
  const state = batchState({ projects: [projectFixture({ name: '最强祖师' })], conversations: [{ ...conversation, id: 'pc', title: '新创作项目', projectId: 'pr' }] });
  const h = await harness({ state });
  h.ui.view = 'history'; h.get('history-search').value = '最强祖师'; h.renderHistory();
  assert.match(h.get('history-list').innerHTML, /data-conversation="pc"/);
  h.setState({ ...state, projects: [projectFixture({ name: '祖师续篇' })] });
  await h.refresh();
  assert.match(h.get('history-list').innerHTML, /没有匹配/);
  h.get('history-search').value = '祖师续篇'; h.renderHistory();
  assert.match(h.get('history-list').innerHTML, /<h2>祖师续篇<\/h2>/);
});

test('history escapes project names used as card titles', async () => {
  const h = await harness({ state: batchState({ projects: [projectFixture({ name: '<img src=x onerror=1>' })], conversations: [{ ...conversation, id: 'pc', title: '新创作项目' }] }) });
  h.renderHistory();
  assert.match(h.get('history-list').innerHTML, /<h2>&lt;img src=x onerror=1&gt;<\/h2>/);
  assert.doesNotMatch(h.get('history-list').innerHTML, /<img/);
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

test('model editor persists vision and streamUsage only for chat, and image qualities', async () => {
  const h = await harness({ invoke(method) { if (method === 'model.save') return {}; } });
  h.modelEditor('p');
  assert.match(h.get('editor-content').innerHTML, /streamUsage/);
  assert.match(h.get('editor-content').innerHTML, /qualities/);
  assert.match(h.get('editor-content').innerHTML, /name="vision"/);
  h.form({ name: 'Image', modelId: 'image-1', kind: 'image', qualities: 'auto, high', sizes: '1024x1024', maxImages: '2', enabled: true, streamUsage: true, vision: true });
  await h.get('model-form').dispatch('submit');
  const image = h.calls.find(call => call.method === 'model.save').payload;
  assert.deepEqual(image.qualities, ['auto', 'high']); assert.equal(image.streamUsage, false); assert.equal(image.vision, false);
  h.modelEditor('p'); h.form({ name: 'Chat', modelId: 'chat-1', kind: 'chat', stream: true, streamUsage: true, vision: true, enabled: true });
  await h.get('model-form').dispatch('submit');
  const chat = h.calls.filter(call => call.method === 'model.save')[1].payload;
  assert.deepEqual(chat.qualities, []); assert.equal(chat.streamUsage, true); assert.equal(chat.vision, true);
  h.data.models[0].vision = true; h.modelEditor('p', 'm');
  assert.match(h.get('editor-content').innerHTML, /name="vision"[^>]*checked/);
});

test('standalone model effort follows protocol metadata, persists explicit levels, and displays the frozen request setting', async () => {
  const protocols = [{ id: 'openai-chat', label: 'Chat', kinds: ['chat'], reasoningProfiles: [
    { models: ['chat-reasoning'], levels: ['medium', 'high'] },
    { models: ['chat-plain'], levels: [] },
  ], manualReasoningLevels: ['low', 'medium', 'high', 'xhigh'] }];
  const saved = { ...model, protocol: 'openai-chat', modelId: 'chat-reasoning', reasoningEffort: 'high' };
  const h = await harness({ state: initial({ protocols, models: [saved] }), invoke(method) { if (method === 'model.save') return {}; } });
  await h.click({ view: 'providers' });
  assert.match(h.get('provider-list').innerHTML, /思考程度：高/);
  await h.click({ editModel: saved.id });
  assert.match(h.get('editor-content').innerHTML, /name="reasoningEffort"/);
  const select = h.get('model-reasoning-select');
  assert.equal(select.disabled, false);
  assert.equal(select.value, 'high');
  assert.deepEqual(select.options.map(o => o.value), ['', 'medium', 'high']);
  h.form({ ...saved, reasoningEfforts: ['medium', 'high'], reasoningEffort: 'medium' });
  await h.get('model-form').dispatch('submit');
  const call = h.calls.find(c => c.method === 'model.save');
  assert.equal(call.payload.reasoningEffort, 'medium');
  assert.equal(call.payload.id, saved.id);
  const history = h.renderTask({ id: 'past', status: 'succeeded', snapshot: { kind: 'chat', reasoningEffort: 'low' } });
  assert.match(history, /思考程度[^<]*低/);
  assert.doesNotMatch(history, /思考程度[^<]*高/);
  assert.equal(submitted(h).length, 0);
});

test('standalone model effort resets on ID changes, allows explicit default and never leaks to images', async () => {
  const protocols = [
    { id: 'openai-chat', kinds: ['chat'], reasoningProfiles: [{ models: ['plain'], levels: [] }], manualReasoningLevels: ['low', 'medium', 'high'] },
    { id: 'gemini', kinds: ['chat', 'image'], reasoningProfiles: [{ models: ['native'], levels: ['low', 'high'] }] },
  ];
  const saved = { ...model, protocol: 'openai-chat', modelId: 'custom', reasoningEffort: 'high' };
  const make = () => harness({ state: initial({ protocols, models: [saved] }), invoke(method) { if (method === 'model.save') return {}; } });
  const h = await make();
  h.modelEditor('p', 'm');
  const id = h.get('model-id'), kind = h.get('model-kind'), protocol = h.get('model-protocol'), select = h.get('model-reasoning-select');
  protocol.value = 'openai-chat'; kind.value = 'chat';
  assert.match(h.get('model-reasoning-help').textContent, /供应商文档/);
  assert.equal(select.value, 'high');
  id.value = 'plain'; await id.dispatch('input');
  assert.ok(h.get('model-reasoning-option').hidden && select.disabled);
  id.value = 'models/native'; await id.dispatch('input');
  assert.equal(select.value, '');
  protocol.value = 'gemini'; await protocol.dispatch('change');
  assert.deepEqual(select.options.map(o => o.value), ['', 'low', 'high']);
  select.value = 'high'; kind.value = 'image'; await kind.dispatch('change');
  assert.ok(h.get('model-reasoning-option').hidden && select.disabled);
  h.form({ ...saved, kind: 'image', modelId: id.value, protocol: 'gemini', sizes: '1:1', qualities: '1K' });
  await h.get('model-form').dispatch('submit');
  assert.equal(Object.hasOwn(h.calls.find(c => c.method === 'model.save').payload, 'reasoningEffort'), false);
  assert.equal(Object.hasOwn(h.calls.find(c => c.method === 'model.save').payload, 'reasoningEfforts'), false);
  const reset = await make();
  reset.modelEditor('p', 'm');
  reset.form({ ...saved, reasoningEfforts: ['medium', 'high'], reasoningEffort: '' });
  await reset.get('model-form').dispatch('submit');
  assert.equal(reset.calls.find(c => c.method === 'model.save').payload.reasoningEffort, '');
});

const effortProtocol = { id: 'openai-chat', label: 'Chat', kinds: ['chat'], reasoningProfiles: [
  { models: ['remote', 'another'], levels: ['low', 'medium', 'high'] },
  { models: ['plain'], levels: [] },
] };
const effortModel = { ...model, protocol: effortProtocol.id, reasoningEfforts: ['low', 'high'], reasoningEffort: 'high' };
const effortState = overrides => initial({ protocols: [effortProtocol], models: [effortModel], ...overrides });

test('standalone model editor limits the default to checked levels and permits disabling all choices', async () => {
  const h = await harness({ state: effortState(), invoke(method) { if (method === 'model.save') return {}; } });
  await h.click({ view: 'providers' });
  assert.match(h.get('provider-list').innerHTML, /默认思考程度：高 · 可选：低、高/);
  h.modelEditor('p', 'm');
  const choices = h.get('model-reasoning-choices'), select = h.get('model-reasoning-select');
  assert.equal((choices.innerHTML.match(/name="reasoningEfforts"/g) || []).length, 3);
  assert.equal((choices.innerHTML.match(/\bchecked\b/g) || []).length, 2);
  assert.equal(select.value, 'high');
  assert.deepEqual(select.options.map(option => option.value), ['', 'low', 'high']);
  h.form({ ...effortModel, reasoningEfforts: ['low', 'medium'] });
  await choices.dispatch('change');
  assert.deepEqual(select.options.map(option => option.value), ['', 'low', 'medium']);
  assert.equal(select.value, '');
  await h.get('model-form').dispatch('submit');
  const saved = h.calls.find(call => call.method === 'model.save').payload;
  assert.deepEqual(saved.reasoningEfforts, ['low', 'medium']);
  assert.equal(saved.reasoningEffort, '');
  const reset = await harness({ state: effortState(), invoke(method) { if (method === 'model.save') return {}; } });
  reset.modelEditor('p', 'm');
  reset.form({ ...effortModel, reasoningEfforts: [] });
  await reset.get('model-reasoning-choices').dispatch('change');
  assert.equal(reset.get('model-reasoning-select').value, '');
  await reset.get('model-form').dispatch('submit');
  const cleared = reset.calls.find(call => call.method === 'model.save').payload;
  assert.deepEqual(cleared.reasoningEfforts, []);
  assert.equal(cleared.reasoningEffort, '');
});

test('studio chat uses one enabled effort, preserving retry identity and distinguishing supplier default from inheritance', async () => {
  const h = await harness({ state: effortState(), invoke(method) { if (method === 'task.submit') throw new Error('unknown'); } });
  draft(h);
  const select = h.get('reasoning-select');
  assert.equal(h.get('reasoning-control').hidden, false);
  assert.deepEqual(select.options.map(option => option.value), ['inherit', '', 'low', 'high']);
  await h.submitTask(event);
  select.value = 'low'; await select.dispatch('change');
  await h.refresh();
  assert.equal(select.value, 'low');
  await h.submitTask(event); await h.submitTask(event);
  select.value = ''; await select.dispatch('change');
  await h.submitTask(event);
  const [inherit, low, retry, supplier] = submitted(h).map(c => c.payload);
  assert.equal(Object.hasOwn(inherit, 'reasoningEffort'), false);
  assert.equal(low.reasoningEffort, 'low');
  assert.equal(supplier.reasoningEffort, '');
  assert.notEqual(inherit.requestId, low.requestId);
  assert.deepEqual(retry, low);
  assert.notEqual(supplier.requestId, low.requestId);
  assert.deepEqual(low.params, {});
  assert.equal(h.data.models[0].reasoningEffort, 'high');
  assert.equal(h.calls.some(call => call.method === 'model.save'), false);
});

test('studio scope clears incompatible effort on binding, endpoint, conversation and capabilities changes; no image parameter', async () => {
  const h = await harness({ state: effortState({ models: [{ ...effortModel }, { ...effortModel, id: 'b' },
    { ...model, id: 'plain', modelId: 'plain' }, { ...model, id: 'image', kind: 'image' }], providers: [{ ...provider }] }),
    invoke(method) { if (method === 'task.submit') throw new Error('unknown'); } });
  const select = h.get('reasoning-select');
  const choose = () => { select.value = 'low'; return select.dispatch('change'); };
  const switchModel = async id => { h.get('model-select').value = id; await h.get('model-select').dispatch('change'); };
  await choose(); await switchModel('b');
  assert.equal(select.value, 'inherit');
  await choose(); h.data.providers[0].baseUrl = 'https://changed.invalid'; h.renderComposer();
  assert.equal(select.value, 'inherit');
  await choose(); await h.run('newConversation()');
  assert.equal(select.value, 'inherit');
  await choose(); h.data.models[1].reasoningEfforts = ['high']; h.renderComposer();
  assert.equal(select.value, 'inherit');
  h.data.models[1].reasoningEfforts = []; h.renderComposer();
  assert.ok(select.disabled && !h.get('reasoning-control').hidden);
  await switchModel('plain'); assert.ok(h.get('reasoning-control').hidden);
  await switchModel('m'); await choose(); await h.run("setMode('image')");
  assert.ok(h.get('reasoning-control').hidden);
  draft(h); await h.submitTask(event);
  assert.equal(Object.hasOwn(submitted(h)[0].payload, 'reasoningEffort'), false);
});

test('studio parameter reuse restores the frozen effort or supplier default without silently crossing targets', async () => {
  for (const [patch, expected] of [[{ reasoningEffort: 'low' }, 'low'], [{}, ''], [{ reasoningEffort: 'medium' }, 'inherit'],
    [{ baseUrl: 'https://old.invalid', reasoningEffort: 'low' }, 'inherit'],
    [{ modelId: 'another', reasoningEffort: 'low' }, 'inherit']]) {
    const snapshot = { kind: 'chat', providerId: 'p', modelBindingId: 'm', modelId: 'remote', prompt: '历史', ...patch };
    const h = await harness({ state: effortState({ tasks: [{ id: 't', conversationId: 'c', status: 'succeeded', snapshot }] }),
      invoke(method) { if (method === 'task.reuse') return snapshot; } });
    await h.reuseTask('t');
    assert.equal(h.get('reasoning-select').value, expected);
    assert.equal(submitted(h).length, 0);
  }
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

async function imageReuseHarness(overrides = {}, previous = {}) {
  const image = { ...model, kind: 'image', protocol: 'openai-images', maxImages: 4, sizes: ['1024x1024', '1536x1024'], qualities: ['high'], ...overrides };
  const snapshot = { kind: 'image', providerId: 'p', providerName: '供应商', baseUrl: 'https://provider.invalid', modelBindingId: 'm',
    modelId: 'remote', protocol: 'openai-images', prompt: '山水', params: { n: 4, size: '1536x1024', quality: 'high' }, ...previous };
  const state = initial({ providers: [{ ...provider, baseUrl: 'https://provider.invalid' }], models: [image],
    tasks: [{ id: 'old', status: 'succeeded', conversationId: 'c', snapshot }] });
  const h = await harness({ state, invoke(method, payload) {
    if (method === 'task.reuse') return snapshot;
    if (method === 'task.submit') return accepted(payload);
  } });
  await h.click({ reuseTask: 'old' });
  return h;
}

test('history image reuse preserves exact parameters and sends only on an explicit generation click', async () => {
  const h = await imageReuseHarness();
  assert.equal(h.get('send-label').textContent, '开始生成');
  assert.equal(h.get('configuration-notice').hidden, true);
  assert.equal(submitted(h).length, 0);
  await h.submitTask(event);
  assert.deepEqual(submitted(h)[0].payload.params, { n: 4, size: '1536x1024', quality: 'high' });
});

test('history image reuse shows changed count, size and quality; review, cancellation and approval never submit', async () => {
  const h = await imageReuseHarness({ maxImages: 2, sizes: ['1024x1024'], qualities: ['standard'] });
  const notice = h.get('configuration-notice');
  assert.equal(notice.hidden, false);
  for (const diff of ['4 → 2', '1536x1024 → 1024x1024', 'high → 默认']) assert.ok(notice.firstChild.textContent.includes(diff), diff);
  assert.equal(h.get('send-label').textContent, '核对参数');
  for (const result of [false, true]) {
    const pending = h.submitTask(event); await settle();
    assert.ok(h.get('confirm-dialog').open);
    assert.match(h.get('confirm-message').textContent, /4 → 2[\s\S]*1536x1024 → 1024x1024[\s\S]*high → 默认/);
    h.finishConfirm(result); await pending;
    assert.equal(submitted(h).length, 0);
    assert.equal(h.get('prompt').value, '山水');
    assert.equal(h.get('send-label').textContent, result ? '开始生成' : '核对参数');
  }
  await h.submitTask(event);
  assert.deepEqual(submitted(h)[0].payload.params, { n: 2, size: '1024x1024' });
});

test('history image reuse catches target drift, rejects stale approval and checks changed controls again', async () => {
  const h = await imageReuseHarness({ modelId: 'new-model', protocol: 'gemini' }, { baseUrl: 'https://old.invalid/private' });
  const notice = h.get('configuration-notice');
  assert.match(notice.firstChild.textContent, /remote → new-model/);
  assert.match(notice.firstChild.textContent, /openai-images → gemini/);
  assert.match(notice.firstChild.textContent, /地址/);
  assert.doesNotMatch(notice.firstChild.textContent, /private/);
  const first = h.submitTask(event); await settle();
  assert.ok(h.get('confirm-dialog').open);
  h.data.models[0].modelId = 'model-after-refresh'; h.renderComposer();
  h.finishConfirm(true); await first;
  assert.equal(h.get('send-label').textContent, '核对参数');
  const second = h.submitTask(event); await settle();
  assert.match(h.get('confirm-message').textContent, /model-after-refresh/);
  h.finishConfirm(true); await second;
  assert.equal(h.get('send-label').textContent, '开始生成');
  h.get('image-count').value = '1'; await h.get('image-count').dispatch('change');
  assert.equal(h.get('send-label').textContent, '核对参数');
  h.get('image-count').value = '4'; await h.get('image-count').dispatch('change');
  assert.equal(h.get('send-label').textContent, '核对参数');
  assert.equal(submitted(h).length, 0);
});

test('history image reuse with a missing provider requires manual model choice then review', async () => {
  const h = await imageReuseHarness({}, { providerId: 'removed', providerName: '旧供应商', configurationMissing: true });
  assert.equal(h.get('send-button').disabled, true);
  assert.equal(h.get('model-select').value, '');
  h.get('model-select').value = 'm'; await h.get('model-select').dispatch('change');
  assert.match(h.get('configuration-notice').firstChild.textContent, /旧供应商 → 供应商/);
  assert.equal(h.get('send-label').textContent, '核对参数');
  assert.equal(submitted(h).length, 0);
});

test('gallery never exports hidden project, favorite, search, type or missing rows, even after a stale selection', async () => {
  const assets = ['a', 'b', 'b2', 'b3', 'br'].map(id => ({ id, kind: id === 'br' ? 'reference' : 'generated',
    fileName: id + '.png', projectId: id[0], favorite: id !== 'b2', missing: id === 'b3' }));
  const h = await harness({ state: initial({ assets, projects: ['a', 'b'].map(id => projectFixture({ id })) }),
    invoke(method) { if (method === 'asset.exportMany') return { saved: true }; } });
  const scope = async id => { h.get('gallery-project').value = id; await h.get('gallery-project').dispatch('change'); };
  await h.click({ view: 'gallery' });
  await scope('a'); await h.click({ action: 'select-all-assets' });
  await scope('b');
  assert.equal(h.get('gallery-selection-count').textContent, '已选 0 张');
  assert.equal(h.get('export-selected-button').disabled, true);
  await h.click({ action: 'select-all-assets' });
  assert.equal(h.get('gallery-selection-count').textContent, '已选 2 张');
  await h.click({ view: 'favorites' });
  assert.equal(h.get('gallery-selection-count').textContent, '已选 1 张');
  for (const id of ['a', 'b2', 'b3', 'br']) h.ui.selectedAssetIds.add(id);
  await h.click({ action: 'export-selected-assets' });
  assert.deepEqual(h.calls.find(c => c.method === 'asset.exportMany').payload.ids, ['b']);
  h.get('gallery-search').value = 'no result'; await h.get('gallery-search').dispatch('input');
  h.get('gallery-search').value = ''; await h.get('gallery-search').dispatch('input');
  assert.equal(h.get('gallery-selection-count').textContent, '已选 0 张');
  await h.click({ action: 'select-all-assets' });
  h.get('gallery-kind').value = 'reference'; await h.get('gallery-kind').dispatch('change');
  assert.equal(h.get('export-selected-button').disabled, true);
  await h.click({ action: 'select-all-assets' }); await h.click({ action: 'select-all-assets' });
  assert.equal(h.get('gallery-selection-count').textContent, '已选 0 张');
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


// Refresh runs batch reconciliation before its acceptedTasks merge. A deletion must survive both layers.
test('confirmed project deletion survives failed refresh and stale renderer accepted-task reconciliation', async () => {
  const original=batchState({conversations:[{id:'pc',projectId:'pr',title:'项目'}],tasks:[{id:'old',projectId:'pr',conversationId:'pc',status:'succeeded'}]}); let failed=false;
  const h=await harness({state:original,invoke(method,payload){if(method==='project.delete'){assert.deepEqual(JSON.parse(JSON.stringify(payload)),{id:'pr',confirm:true}); failed=true; return {deleted:true,id:'pr'};} if(method==='state.get'&&failed)throw Error('refresh lost');}});
  await h.batch.open('pr'); h.ui.acceptedTasks.set('old',original.tasks[0]); h.batch.state.pending.set('projects:pr',{table:'projects',row:original.projects[0]});
  const deleting=batchAction(h,'delete-project'); await settle(); assert.match(h.get('confirm-message').textContent,/永久.*对话/); h.finishConfirm(true); await deleting;
  assert.equal(h.data.projects.length,0); assert.equal(h.data.tasks.length,0); assert.equal(h.batch.state.projectId,null); assert.match(h.get('batch-notice').textContent,/已永久删除.*刷新失败/);
  failed=false; h.ui.acceptedTasks.set('old',original.tasks[0]); await h.refresh(); assert.equal(h.data.projects.length,0); assert.equal(h.data.tasks.length,0); assert.equal(h.ui.acceptedTasks.size,0); assert.equal(h.data.conversations.length,0);
});
