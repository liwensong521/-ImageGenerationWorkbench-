'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/renderer/batch.js'), 'utf8');
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const project = overrides => ({ id: 'p1', name: '截图策划', conversationId: 'c1', materials: [{ id: 'mat1', name: '主按钮', description: '保留空白文字区', group: '按钮', selected: true, sourceAssetIds: ['a1'] }], materialsRevision: 1, materialsConfirmedRevision: 1, referenceAssetIds: [], ...overrides });
const version = overrides => ({ id: 'v1', projectId: 'p1', version: 1, title: '按钮文档', expectedCount: 1, commonRequirements: '统一风格', items: [{ itemId: 'i1', name: '主按钮', number: 1, scene: '金色按钮', finalPrompt: 'gold button', size: '1024x1024', count: 1, referenceAssetIds: [] }], questions: [], ...overrides });
function harness(overrides = {}, invoke = async () => { throw Error('Unexpected IPC'); }, controls = {}) {
  const data = { projects: [project()], planVersions: [], batchRuns: [], batchOutputs: [], messages: [], tasks: [], assets: [{ id: 'a1', fileName: '截图.png', url: 'asset://local/a1' }], providers: [{ id: 'provider', name: '渠道', enabled: true }], models: [{ id: 'text', kind: 'chat', enabled: true, providerId: 'provider', name: '文字模型' }, { id: 'vision', kind: 'chat', enabled: true, vision: true, providerId: 'provider', name: '视觉模型' }, { id: 'image', kind: 'image', enabled: true, providerId: 'provider', name: '图片模型', sizes: ['1024x1024'] }], settings: {}, ...overrides };
  const nodes = new Map();
  const $ = id => { if (!nodes.has(id)) nodes.set(id, { innerHTML: '', textContent: '', hidden: false, scrollTop: 0, open: false, showModal() { this.open = true; }, close() { this.open = false; }, querySelector: () => null, querySelectorAll: () => [], focus() {} }); return nodes.get(id); };
  const ui = { view: 'batch', acceptedTasks: new Map() }, calls = [], notices = [];
  let sequence = 0;
  const listeners = {};
  const context = vm.createContext({ document: { activeElement: null, addEventListener: (name, callback) => { listeners[name] = callback; } }, crypto: { randomUUID: () => `request-${++sequence}` }, console });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch-refinement.js'), 'utf8'), context);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../app/renderer/batch-workspace.js'), 'utf8'), context);
  vm.runInContext(source, context);
  const batch = context.createBatchUI({ $, data, ui, api: async (method, payload = {}) => { calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) }); return invoke(method, payload, data); }, refresh: async () => { if (controls.refresh) await controls.refresh(data); batch.reconcile(); batch.render(); }, showView: view => { ui.view = view; }, escapeHtml, toast: text => notices.push(text), confirmAction: async (...args) => controls.confirm ? controls.confirm(...args) : true, renderTask: () => 'TECHNICAL_TASK', safeAssetUrl: a => a?.missing ? '' : a?.url || '', formatTime: t => t || '' });
  return { batch, data, ui, calls, notices, $, key: event => listeners.keydown?.(event), action: (action, extra = {}) => batch.click({ batchAction: action, ...extra }), input: (key, value) => batch.input({ dataset: { batchField: key }, value }), markup: () => $('batch-content').innerHTML };
}
test('material assistant shows one independent sidebar card and no confirmation gate', async () => {
  const h = harness({ projects: [project({ materialsConfirmedRevision: null, draftVersionId: 'v1' })], planVersions: [version({ materialsRevision: 1 })], messages: [{ conversationId: 'c1', role: 'assistant', content: '历史回复', planVersionId: 'v1' }] });
  await h.batch.open('p1'); await h.action('results-tab', { tab: 'materials' });
  assert.equal((h.markup().match(/class="material-current-card"/g) || []).length, 1);
  assert.match(h.$('batch-tabs').innerHTML, /素材助手/);
  assert.doesNotMatch(h.markup(), /confirm-materials/);
  assert.match(h.markup(), /class="chat-results"/);
  assert.ok(h.markup().indexOf('历史回复') < h.markup().indexOf('material-current-card'));
  assert.ok(h.markup().indexOf('material-current-card') > h.markup().indexOf('class="chat-composer"'));
  assert.doesNotMatch(h.markup().split('<aside class="chat-results"')[0], /material-current-card|data-item-field=/);
  assert.match(h.markup(), /统一风格/);
  assert.doesNotMatch(h.markup(), /data-batch-action="generate"[^>]*disabled/);
});

test('explicit handoff confirms the selected valid document and enters run without image dispatch', async () => {
  const h = harness({ projects: [project({ materialsConfirmedRevision: null, draftVersionId: 'v1' })], planVersions: [version({ materialsRevision: 1 })] }, async (method) => { assert.equal(method, 'plan.confirm'); return version({ materialsRevision: 1, confirmedAt: 'now', confirmedModelBindingId: 'image' }); });
  await h.batch.open('p1'); h.input('imageModel', 'image'); await h.action('confirm');
  assert.equal(h.batch.state.tab, 'run'); assert.equal(h.batch.current().runVersionId, 'v1');
  assert.deepEqual(h.calls.map(c => c.method), ['plan.confirm']);
  h.batch.current().prepared = { items: [{ itemId: 'i1' }] };
  h.data.planVersions.push(version({ id: 'v2', version: 2 })); h.data.projects[0].draftVersionId = 'v2'; h.batch.render();
  assert.equal(h.batch.current().runVersionId, 'v1'); assert.equal(h.batch.current().prepared.items[0].itemId, 'i1');
});

const recoveryData = (extra = {}) => ({
  projects: [project({ candidate: { taskId: 'historical', plan: null, rawReply: 'HIDDEN_RAW_REPLY', errors: [{ field: 'commonRequirements', message: '文本格式错误 <img src=x>' }], questions: ['背景 <script>用什么颜色？'] } })],
  tasks: [{ id: 'historical', projectId: 'p1', conversationId: 'c1', purpose: 'plan', status: 'succeeded', materialsRevision: 1 }],
  messages: [{ id: 'answer', role: 'assistant', conversationId: 'c1', taskId: 'historical', content: '图片指令文档尚需完善。' }], ...extra,
});

// If diagnostics remain hidden behind the empty-state/old-version branch, these regressions fail.
test('failed candidate diagnostics and recovery are visible in chat and document details even with an older version', async () => {
  for (const older of [false, true]) {
    const data = recoveryData();
    if (older) { data.projects[0].draftVersionId = 'v1'; data.planVersions = [version()]; }
    const h = harness(data); await h.batch.open('p1'); await h.action('results-tab', { tab: 'document' });
    const html = h.markup(), chat = html.split('<section class="material-document-panel"')[0], sidebar = html.split('<section class="material-document-panel"')[1];
    for (const region of [chat, sidebar]) {
      assert.match(region, /commonRequirements/); assert.match(region, /背景 &lt;script&gt;用什么颜色/);
      assert.match(region, /data-batch-action="recover-plan"/); assert.match(region, /恢复已有回复为草稿/);
      assert.match(region, /&lt;img src=x&gt;/); assert.doesNotMatch(region, /<script>|<img src=x>|HIDDEN_RAW_REPLY/);
    }
    if (older) assert.match(sidebar, /按钮文档/);
  }
});

test('recover-plan sends only local apply payload, opens draft and does not clear unresolved questions', async () => {
  const h = harness(recoveryData(), async (method, payload, data) => {
    assert.equal(method, 'plan.apply');
    const v = version({ id: 'restored', questions: ['背景 <script>用什么颜色？'], materialsRevision: 1 });
    data.planVersions.push(v); data.projects[0].draftVersionId = v.id;
    data.projects[0].candidate.appliedVersionId = v.id; data.projects[0].candidate.plan = v;
    return v;
  });
  await h.batch.open('p1'); await h.action('recover-plan', { taskId: 'historical' });
  assert.deepEqual(h.calls, [{ method: 'plan.apply', payload: { projectId: 'p1', recover: true, taskId: 'historical' } }]);
  assert.equal(h.batch.state.versionId, 'restored'); assert.equal(h.batch.current().sidebar, 'document');
  assert.match(h.markup(), /待确认问题/); assert.match(h.markup(), /背景 &lt;script&gt;用什么颜色/);
  assert.match(h.markup(), /聊天.*回答.*重新生成/); assert.doesNotMatch(h.markup(), /data-batch-action="recover-plan"|文本格式错误/);
  h.input('imageModel', 'image'); await h.action('confirm'); assert.equal(h.calls.length, 1);
});

test('recover-plan refuses dirty materials, stale task, archived and active projects before IPC', async () => {
  for (const condition of ['dirty', 'stale', 'archived', 'active', 'batch', 'failed', 'uncertain', 'cancelled']) {
    const data = recoveryData();
    if (condition === 'unconfirmed') data.projects[0].materialsConfirmedRevision = null;
    if (condition === 'archived') data.projects[0].archived = true;
    if (condition === 'active') data.tasks.push({ id: 'busy', projectId: 'p1', conversationId: 'c1', status: 'running' });
    if (condition === 'batch') data.batchRuns = [{ id: 'busy-run', projectId: 'p1', status: 'running' }];
    if (['failed', 'uncertain', 'cancelled'].includes(condition)) data.tasks[0].status = condition;
    const h = harness(data); await h.batch.open('p1');
    if (condition === 'dirty') h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: false });
    await h.action('results-tab', { tab: 'document' });
    if (['dirty', 'archived', 'active', 'batch'].includes(condition)) assert.match(h.markup(), /data-batch-action="recover-plan"[^>]*disabled/);
    await h.action('recover-plan', { taskId: condition === 'stale' ? 'old-task' : 'historical' });
    assert.equal(h.calls.length, 0, condition);
    if (condition === 'dirty') assert.match(h.notices.join(' '), /保存素材选择/);
  }
});

test('valid or previously applied candidate does not offer error recovery', async () => {
  for (const applied of [false, true]) {
    const data = recoveryData();
    if (applied) { data.projects[0].candidate.appliedVersionId = 'v1'; data.planVersions = [version()]; data.projects[0].draftVersionId = 'v1'; }
    else { data.projects[0].candidate.plan = version(); data.projects[0].candidate.errors = []; data.projects[0].candidate.questions = []; }
    const h = harness(data); await h.batch.open('p1'); await h.action('results-tab', { tab: 'document' });
    assert.doesNotMatch(h.markup(), /data-batch-action="recover-plan"|文本格式错误/);
  }
});

const task = payload => ({ id: 't1', projectId: payload.projectId, conversationId: 'c1', requestId: payload.requestId, status: 'queued' });
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

// Wrong IPC routing or clearing before acceptance loses an image-only draft.
test('analysis import uses remaining 12-image capacity and image-only chat sends vision binding and default prompt', async () => {
  const h = harness({}, async (method, payload) => method === 'asset.import' ? [{ id: 'a1', url: 'asset://local/a1' }, { id: 'a2', url: 'asset://local/a2' }] : task(payload));
  await h.batch.open('p1'); await h.action('import-attachments');
  assert.deepEqual(h.calls[0], { method: 'asset.import', payload: { purpose: 'analysis', limit: 12 } });
  assert.match(h.markup(), /data-preview-asset="a1"/); assert.match(h.markup(), /data-batch-action="remove-attachment"/);
  h.input('chatModel', 'vision'); await h.action('send');
  const sent = h.calls.find(c => c.method === 'project.chat');
  assert.deepEqual(sent.payload.attachmentAssetIds, ['a1', 'a2']); assert.equal(sent.payload.modelBindingId, 'vision'); assert.match(sent.payload.prompt, /分析.*截图|截图.*分析/);
  assert.equal(h.batch.current().chatPrompt, ''); assert.equal(h.batch.current().attachments.length, 0);
});

test('accepted screenshots remain visible from real service message assetIds after composer clears', async t => {
  const { setup } = require('./helpers/batch.cjs');
  const f = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '截图已分析。', materials: [] }) }) });
  f.invoke('model.save', { ...f.chat, vision: true });
  const p = f.project();
  const h = harness(f.invoke('state.get'), async (method, payload, data) => {
    const result = await f.invoke(method, payload);
    Object.assign(data, f.invoke('state.get'));
    return result;
  });
  await h.batch.open(p.id); await h.action('import-attachments');
  const assetId = h.batch.current().attachments[0]; assert.ok(assetId);
  await h.action('send'); await f.idle();
  assert.deepEqual([...h.batch.current().attachments], []);
  const message = f.invoke('state.get').messages.find(m => m.conversationId === p.conversationId && m.role === 'user');
  assert.deepEqual(message.assetIds, [assetId]); assert.equal(message.attachmentAssetIds, undefined);
  assert.match(h.markup(), new RegExp('<article class="message user">[\\s\\S]*?data-preview-asset="' + assetId + '"'));
  assert.doesNotMatch(h.markup(), /data-batch-action="remove-attachment"/);
});

test('attachment removal and remaining limit preserve selection and never introduce generation references', async () => {
  const h = harness({}, async () => [{ id: 'a2', url: 'asset://local/a2' }]); await h.batch.open('p1');
  h.batch.current().attachments = ['a1']; await h.action('import-attachments');
  assert.equal(h.calls[0].payload.limit, 11); await h.action('remove-attachment', { assetId: 'a1' });
  assert.deepEqual([...h.batch.current().attachments], ['a2']); assert.deepEqual([...h.batch.current().references], []);
});

test('unconfigured vision blocks image send with settings guidance while plain text works', async () => {
  const h = harness({}, async (method, payload) => task(payload)); await h.batch.open('p1');
  h.input('chatModel', 'text'); h.batch.current().attachments = ['a1']; h.input('chatPrompt', '分析'); await h.action('send');
  assert.equal(h.calls.length, 0); assert.match(h.notices.join(' '), /图片理解|视觉/);
  await h.action('remove-attachment', { assetId: 'a1' }); await h.action('send'); assert.equal(h.calls[0].method, 'project.chat');
});

test('uncertain chat retry retains prompt, attachments and request identity', async () => {
  const h = harness({}, async () => { throw Error('IPC disconnected'); }); await h.batch.open('p1'); h.input('chatModel', 'vision'); h.input('chatPrompt', '分析按钮'); h.batch.current().attachments = ['a1'];
  await h.action('send'); await h.action('send');
  assert.equal(h.calls[0].payload.requestId, h.calls[1].payload.requestId); assert.equal(h.batch.current().chatPrompt, '分析按钮'); assert.deepEqual([...h.batch.current().attachments], ['a1']);
});

test('definite context rejection keeps the answer editable and never reports unknown acceptance', async () => {
  const h = harness({ projects: [project({ draftVersionId: 'v1' })], planVersions: [version({ questions: ['职业技能是否暂不展开？'] })] }, async () => {
    throw Object.assign(new Error('当前文档与消息超过上下文预算，请缩小单次请求范围。'), { code: 'PROJECT_CONTEXT_LIMIT' });
  });
  await h.batch.open('p1'); h.input('chatModel', 'vision'); h.input('chatPrompt', '职业技能暂不展开。');
  h.batch.current().attachments = ['a1']; h.batch.current().documentIds = ['doc1'];
  await h.action('send');
  const notice = h.notices.at(-1);
  assert.match(notice, /未提交/); assert.match(notice, /未发送.*模型|未调用.*模型/);
  assert.doesNotMatch(notice, /提交结果未确认|重试会核对原请求/);
  assert.equal(h.batch.current().chatPrompt, '职业技能暂不展开。');
  assert.deepEqual([...h.batch.current().attachments], ['a1']); assert.deepEqual([...h.batch.current().documentIds], ['doc1']);
  assert.equal(h.batch.current().busy, false); assert.doesNotMatch(h.markup(), /data-batch-action="send"[^>]*disabled/);
  await h.action('send'); assert.equal(h.calls[0].payload.requestId, h.calls[1].payload.requestId);
  h.input('chatPrompt', '补充新的回答。'); assert.equal(h.batch.current().chatPrompt, '补充新的回答。');
});

test('acceptance after switching projects clears only original unchanged draft', async () => {
  const wait = deferred(); const h = harness({ projects: [project(), project({ id: 'p2', conversationId: 'c2' })] }, async (method, payload) => { await wait.promise; return task(payload); });
  await h.batch.open('p1'); h.input('chatPrompt', '第一项目'); const first = h.batch.current();
  const sending = h.action('send'); await h.batch.open('p2'); h.input('chatPrompt', '第二项目'); h.batch.current().attachments = ['a1']; wait.resolve(); await sending;
  assert.equal(first.chatPrompt, ''); assert.equal(h.batch.current().chatPrompt, '第二项目'); assert.deepEqual([...h.batch.current().attachments], ['a1']); assert.equal(h.batch.current().notice, '');
});

test('editing during pending acceptance retains the newer unsent text', async () => {
  const wait = deferred(); const h = harness({}, async (method, payload) => { await wait.promise; return task(payload); }); await h.batch.open('p1'); h.input('chatPrompt', '原消息'); const sending = h.action('send'); h.input('chatPrompt', '新的草稿'); wait.resolve(); await sending;
  assert.equal(h.batch.current().chatPrompt, '新的草稿');
});

test('chat saves dirty selection before submitting a natural mixed request', async t => {
  const { setup, candidate } = require('./helpers/batch.cjs');
  const f = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '继续讨论。' }) }) });
  const p = f.project();
  f.store().put('projects', { ...p, materials: candidate().items.map(item => ({ id: item.itemId, name: item.name, description: item.scene, selected: true, sourceAssetIds: [] })), materialsRevision: 1, materialsConfirmedRevision: null });
  const h = harness(f.invoke('state.get'), (method, payload) => f.invoke(method, payload));
  await h.batch.open(p.id); h.batch.input({ dataset: { batchMaterial: 'detail' }, checked: false });
  assert.doesNotMatch(h.markup(), /data-batch-action="generate"[^>]*disabled/);
  h.input('chatPrompt', '按钮不要，晶石改紫色，再整理成重绘指令'); await h.action('send'); await f.idle();
  assert.deepEqual(h.calls.map(c => c.method), ['project.materials.update', 'project.chat']);
  assert.deepEqual(h.calls[0].payload.selectedIds, ['cover']); assert.equal(h.calls[0].payload.confirm, undefined);
  assert.equal(f.invoke('state.get').tasks.length, 1); assert.equal(h.batch.current().chatPrompt, '');
});

test('negative requests and document-icon requests stay ordinary discussion with dirty materials', async () => {
  for (const prompt of ['我不想生成文档', '暂时不生成图片指令文档', '帮我生成一个文档图标']) {
    const h = harness({}, async (method, payload) => task(payload)); await h.batch.open('p1');
    h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: false });
    h.input('chatPrompt', prompt); await h.action('send');
    assert.equal(h.calls[0]?.method, 'project.materials.update', prompt); assert.equal(h.calls[1]?.method, 'project.chat', prompt); assert.equal(h.calls[1].payload.prompt, prompt);
  }
});

test('material selection saves revision and selected IDs before generation without confirmation', async () => {
  const h = harness({}, async (method, payload) => method === 'project.materials.update' ? project({ materialsConfirmedRevision: null }) : task(payload)); await h.batch.open('p1');
  h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: false }); await h.action('generate'); assert.equal(h.calls.length, 0);
  h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: true }); await h.action('generate');
  assert.deepEqual(h.calls[0], { method: 'project.materials.update', payload: { projectId: 'p1', revision: 1, selectedIds: ['mat1'] } });
  assert.equal(h.calls[1].method, 'plan.generate'); assert.equal(h.calls[1].payload.autoApply, true);
});

test('empty materials block generation but unconfirmed selected materials can generate', async () => {
  const empty = harness({ projects: [project({ materials: [], expectedCount: 4 })] }); await empty.batch.open('p1'); await empty.action('generate'); assert.equal(empty.calls.length, 0);
  assert.match(empty.markup(), /data-batch-action="generate"[^>]*disabled/);
  const selected = harness({ projects: [project({ materialsConfirmedRevision: null })] }, async (_, payload) => task(payload)); await selected.batch.open('p1'); await selected.action('generate');
  assert.equal(selected.calls[0].method, 'plan.generate');
});

test('new material revision refreshes the single current card and invalidates an old document', async () => {
  const h = harness({ projects: [project({ draftVersionId: 'v1' })], planVersions: [version({ materialsRevision: 1 })] }); await h.batch.open('p1');
  h.data.projects[0] = project({ draftVersionId: 'v1', materialsRevision: 2, materialsConfirmedRevision: null, materials: [{ id: 'mat2', name: '面板', selected: true }] }); h.batch.render();
  assert.equal((h.markup().match(/class="material-current-card"/g) || []).length, 1);
  assert.match(h.markup(), /面板/); assert.match(h.markup(), /素材已变化/); assert.deepEqual([...h.batch.current().materialSelected], ['mat2']);
  h.input('imageModel', 'image'); await h.action('confirm'); assert.equal(h.calls.length, 0);
});

test('new document opens in sidebar; task refresh preserves manually selected older version', async () => {
  const h = harness({ projects: [project({ draftVersionId: 'v1' })], planVersions: [version()] }); await h.batch.open('p1');
  h.data.planVersions.push(version({ id: 'v2', version: 2, title: '新文档' })); h.data.projects[0].draftVersionId = 'v2'; h.batch.render();
  assert.equal(h.batch.state.tab, 'plan'); assert.equal(h.batch.state.versionId, 'v2'); assert.match(h.markup(), /新文档/);
  h.input('versionId', 'v1'); h.batch.render(); assert.equal(h.batch.state.versionId, 'v1'); assert.match(h.markup(), /按钮文档/);
});

test('artifact opens its exact document version without exposing structured model response', async () => {
  const h = harness({ projects: [project({ draftVersionId: 'v1' })], planVersions: [version()], messages: [{ conversationId: 'c1', role: 'assistant', content: '{"reply":"文档已整理","materials":[]}', planVersionId: 'v1' }] }); await h.batch.open('p1');
  assert.match(h.markup(), /文档已整理/); assert.doesNotMatch(h.markup(), /&quot;reply&quot;|TECHNICAL_TASK/);
  await h.action('open-document', { versionId: 'v1' }); assert.equal(h.batch.state.versionId, 'v1'); assert.match(h.markup(), /按钮文档/);
});

test('legacy document without materials remains viewable and confirmable; revision mismatch cannot confirm', async () => {
  for (const stale of [false, true]) {
    const h = harness({ projects: [project({ materials: [], materialsRevision: 3, materialsConfirmedRevision: null, draftVersionId: 'v1', lastTab: 'doc' })], planVersions: [version(stale ? { materialsRevision: 2 } : {})] }, async () => version({ confirmedAt: 'now' }));
    await h.batch.open('p1'); h.input('imageModel', 'image'); assert.match(h.markup(), /按钮文档/); assert.equal(h.batch.state.tab, 'plan'); await h.action('confirm');
    assert.equal(h.calls.some(c => c.method === 'plan.confirm'), !stale);
  }
});

test('pending image import remains scoped to its original project after navigation', async () => {
  const wait = deferred(); const h = harness({ projects: [project(), project({ id: 'p2', conversationId: 'c2' })] }, async () => wait.promise);
  await h.batch.open('p1'); const first = h.batch.current(), picking = h.action('import-attachments');
  await h.batch.open('p2'); h.input('chatPrompt', '第二项目的草稿');
  wait.resolve([{ id: 'picked', url: 'asset://local/picked' }]); await picking;
  assert.deepEqual([...first.attachments], ['picked']); assert.deepEqual([...h.batch.current().attachments], []);
  assert.equal(h.batch.current().chatPrompt, '第二项目的草稿');
});

test('double-clicking send while acceptance is pending creates exactly one paid request', async () => {
  const wait = deferred(); const h = harness({}, async (method, payload) => { await wait.promise; return task(payload); });
  await h.batch.open('p1'); h.input('chatPrompt', '制作按钮'); const sending = h.action('send'); await h.action('send');
  assert.equal(h.calls.length, 1); assert.equal(h.batch.current().chatPrompt, '制作按钮');
  wait.resolve(); await sending; assert.equal(h.batch.current().chatPrompt, '');
  await h.action('send'); assert.equal(h.calls.length, 1);
});

test('snapshot recovery clears accepted image draft and cannot resend a lost response', async () => {
  const h = harness({}, async () => { throw Error('lost acceptance'); }); await h.batch.open('p1');
  h.batch.current().attachments = ['a1']; h.input('chatPrompt', '分析截图'); await h.action('send');
  assert.deepEqual([...h.batch.current().attachments], ['a1']);
  h.data.tasks.push({ ...task(h.calls[0].payload), status: 'succeeded' }); h.batch.reconcile(); h.batch.render();
  assert.equal(h.batch.current().chatPrompt, ''); assert.deepEqual([...h.batch.current().attachments], []);
  await h.action('send'); assert.equal(h.calls.length, 1);
});

test('uncertain completed chat displays a cost warning without leaking provider JSON', async () => {
  const h = harness({ tasks: [{ id: 'failed', conversationId: 'c1', status: 'uncertain' }], messages: [{ conversationId: 'c1', role: 'assistant', taskId: 'failed', content: '{"internal":"secret-detail"}' }] }); await h.batch.open('p1');
  assert.match(h.markup(), /结果待核对.*供应商记录与费用/); assert.doesNotMatch(h.markup(), /secret-detail|TECHNICAL_TASK/);
});

test('interrupted assistant replies expose escaped partial text only as an unfinished disclosure', async () => {
  for (const status of ['failed', 'uncertain', 'cancelled']) {
    const h = harness({ tasks: [{ id: 'partial', conversationId: 'c1', purpose: 'plan', status }], messages: [{ conversationId: 'c1', taskId: 'partial', role: 'assistant', content: '本次请求未完成。', rawReply: '{"title":"<img src=x onerror=alert(1)>","items":[' }] });
    await h.batch.open('p1');
    assert.match(h.markup(), /<details><summary>查看已收到的部分回复（未完成）<\/summary><pre>/);
    assert.match(h.markup(), /&lt;img src=x onerror=alert\(1\)&gt;/); assert.doesNotMatch(h.markup(), /<img src=x/);
    assert.doesNotMatch(h.markup(), /class="chat-artifact"/); assert.match(h.markup(), /本次请求未完成/);
  }
  for (const status of ['running', 'succeeded']) {
    const h = harness({ tasks: [{ id: 'partial', conversationId: 'c1', status }], messages: [{ conversationId: 'c1', taskId: 'partial', role: 'assistant', content: '正在整理。', rawReply: 'HIDDEN_RAW_REPLY' }] });
    await h.batch.open('p1'); assert.doesNotMatch(h.markup(), /HIDDEN_RAW_REPLY|查看已收到的部分回复/);
  }
});

test('document handoff is blocked by unsaved material selection without a confirmation gate', async () => {
  const h = harness({ projects: [project({ draftVersionId: 'v1', materialsConfirmedRevision: null })], planVersions: [version({ materialsRevision: 1 })] });
  await h.batch.open('p1'); h.input('imageModel', 'image'); h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: false }); await h.action('confirm');
  assert.equal(h.calls.length, 0); assert.match(h.markup(), /素材清单已变化/);
});

const documentMeta = (id = 'doc1', overrides = {}) => ({ id, fileName: '策划说明.docx', format: 'docx', bytes: 240, charCount: 42, createdAt: '2026-12-01T00:00:00.000Z', ...overrides });

// Losing the document payload or incorrectly requiring vision breaks document-only discussion.
test('document-only draft imports metadata and sends through a non-vision model', async () => {
  const h = harness({}, async (method, payload) => method === 'document.import' ? [documentMeta()] : task(payload));
  await h.batch.open('p1'); h.input('chatModel', 'text'); await h.action('import-documents');
  assert.deepEqual(h.calls[0], { method: 'document.import', payload: { limit: 6 } });
  assert.match(h.markup(), /data-batch-action="import-documents"/);
  assert.match(h.markup(), /策划说明.docx/); assert.match(h.markup(), /DOCX.*42/);
  assert.doesNotMatch(h.markup(), /data-batch-action="send"[^>]*disabled/);
  await h.action('send');
  const sent = h.calls.find(c => c.method === 'project.chat');
  assert.deepEqual(sent.payload.documentIds, ['doc1']); assert.deepEqual(sent.payload.attachmentAssetIds, []);
  assert.equal(sent.payload.modelBindingId, 'text'); assert.equal(sent.payload.prompt, '请阅读这些文档，分析需要制作的素材。');
  assert.deepEqual([...h.batch.current().documentIds], []);
});

test('document import deduplicates, limits to six, passes remaining capacity and removes only draft reference', async () => {
  const h = harness({}, async () => Array.from({ length: 8 }, (_, i) => documentMeta('doc' + i)));
  await h.batch.open('p1'); await h.action('import-documents');
  assert.equal(h.batch.current().documentIds?.length, 6); await h.action('import-documents'); assert.equal(h.calls.length, 1);
  await h.action('remove-document', { documentId: 'doc0' }); assert.equal(h.batch.current().documentIds.length, 5);
  await h.action('import-documents'); assert.equal(h.calls[1].payload.limit, 1); assert.equal(h.batch.current().documentIds.length, 6);
  assert.equal(h.data.documents.find(d => d.id === 'doc0').fileName, '策划说明.docx');
  assert.deepEqual([...h.batch.current().references], []);
});

test('cancelled or failed document picker preserves draft and reports failures', async () => {
  let fail = false;
  const h = harness({}, async () => { if (fail) throw Error('文档读取失败'); return []; });
  await h.batch.open('p1'); h.batch.current().documentIds = ['doc1']; h.input('chatPrompt', '保留');
  await h.action('import-documents'); fail = true; await h.action('import-documents');
  assert.deepEqual([...h.batch.current().documentIds], ['doc1']); assert.equal(h.batch.current().chatPrompt, '保留');
  assert.match(h.notices.join(' '), /文档读取失败/);
});

test('history document cards survive composer clearing and preview plain text safely on demand', async () => {
  const text = '<script>alert("unsafe")</script>\n# 原始 Markdown';
  const h = harness({ documents: [documentMeta()], messages: [{ conversationId: 'c1', role: 'user', content: '读文档', documentIds: ['doc1'] }] }, async () => ({ ...documentMeta(), text }));
  await h.batch.open('p1'); assert.match(h.markup(), /data-document-id="doc1"/); assert.doesNotMatch(h.markup(), /data-batch-action="remove-document"/);
  assert.equal(h.calls.length, 0); await h.action('preview-document', { documentId: 'doc1' });
  assert.deepEqual(h.calls[0], { method: 'document.get', payload: { id: 'doc1' } });
  assert.equal(h.$('editor-dialog').open, true); assert.match(h.$('editor-title').textContent, /策划说明.docx/);
  assert.match(h.$('editor-content').innerHTML, /&lt;script&gt;/); assert.doesNotMatch(h.$('editor-content').innerHTML, /<script>|<textarea|contenteditable/);
  assert.match(h.$('editor-content').innerHTML, /# 原始 Markdown/); assert.equal(h.data.documents[0].text, undefined);
});

test('document preview failure explains error without opening a misleading empty preview', async () => {
  const h = harness({ documents: [documentMeta()] }, async () => { throw Error('文档不存在'); });
  await h.batch.open('p1'); await h.action('preview-document', { documentId: 'doc1' });
  assert.match(h.notices.join(' '), /文档不存在/); assert.equal(h.$('editor-dialog').open, false);
});

test('attached documents allow discussion of generation commands despite dirty material selection', async () => {
  const h = harness({}, async (method, payload) => task(payload)); await h.batch.open('p1');
  h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: false }); h.batch.current().documentIds = ['doc1'];
  h.input('chatPrompt', '生成图片指令文档'); await h.action('send');
  assert.equal(h.calls[0]?.method, 'project.materials.update'); assert.equal(h.calls[1]?.method, 'project.chat'); assert.deepEqual(h.calls[1].payload.documentIds, ['doc1']);
});

test('uncertain document retry keeps identity until attached documents change', async () => {
  const h = harness({}, async () => { throw Error('IPC disconnected'); }); await h.batch.open('p1');
  h.batch.current().documentIds = ['doc1']; h.input('chatPrompt', '分析文档');
  await h.action('send'); await h.action('send');
  assert.deepEqual(h.calls[0].payload.documentIds, ['doc1']); assert.equal(h.calls[0].payload.requestId, h.calls[1].payload.requestId);
  h.batch.current().documentIds = ['doc2']; await h.action('send');
  assert.notEqual(h.calls[1].payload.requestId, h.calls[2].payload.requestId); assert.deepEqual([...h.batch.current().documentIds], ['doc2']);
});

test('pending document acceptance clears only original unchanged project draft', async () => {
  const wait = deferred(); const h = harness({ projects: [project(), project({ id: 'p2', conversationId: 'c2' })] }, async (method, payload) => { await wait.promise; return task(payload); });
  await h.batch.open('p1'); h.batch.current().documentIds = ['doc1']; const first = h.batch.current(); const sending = h.action('send');
  await h.batch.open('p2'); h.batch.current().documentIds = ['doc2']; wait.resolve(); await sending;
  assert.deepEqual([...first.documentIds], []); assert.deepEqual([...h.batch.current().documentIds], ['doc2']);
});

test('new document attachment during acceptance is retained and snapshot recovery clears unchanged documents', async () => {
  const wait = deferred(); const h = harness({}, async (method, payload) => { await wait.promise; return task(payload); });
  await h.batch.open('p1'); h.batch.current().documentIds = ['doc1']; const sending = h.action('send');
  h.batch.current().documentIds = ['doc2']; wait.resolve(); await sending; assert.deepEqual([...h.batch.current().documentIds], ['doc2']);
  const recovered = harness({}, async () => { throw Error('lost acceptance'); }); await recovered.batch.open('p1'); recovered.batch.current().documentIds = ['doc1'];
  await recovered.action('send'); assert.equal(recovered.calls.length, 1); recovered.data.tasks.push({ ...task(recovered.calls[0].payload), status: 'succeeded' });
  recovered.batch.reconcile(); assert.deepEqual([...recovered.batch.current().documentIds], []); await recovered.action('send'); assert.equal(recovered.calls.length, 1);
});

test('pending document import stays with its original project and mixed images still require vision', async () => {
  const wait = deferred(); const h = harness({ projects: [project(), project({ id: 'p2', conversationId: 'c2' })] }, async () => wait.promise);
  await h.batch.open('p1'); const first = h.batch.current(), picking = h.action('import-documents'); await h.batch.open('p2');
  wait.resolve([documentMeta()]); await picking; assert.deepEqual([...first.documentIds], ['doc1']); assert.deepEqual([...h.batch.current().documentIds], []);
  await h.batch.open('p1'); h.input('chatModel', 'text'); h.batch.current().attachments = ['a1']; await h.action('send');
  assert.equal(h.calls.length, 1); assert.match(h.notices.join(' '), /图片理解/);
});


const retryHistory = (status = 'failed') => ({
  documents: [documentMeta()],
  tasks: [{ id: 'old', projectId: 'p1', conversationId: 'c1', requestId: 'original-request', status, purpose: 'planning-chat', error: '401 <img src=x onerror=alert(1)>', snapshot: { kind: 'chat', modelBindingId: 'disabled-model' } }],
  messages: [{ id: 'user-old', conversationId: 'c1', taskId: 'old', role: 'user', content: '原始要求', assetIds: ['a1'], documentIds: ['doc1'] }, { id: 'assistant-old', conversationId: 'c1', taskId: 'old', role: 'assistant', content: '' }],
});
const retryInput = (h, key, value) => h.batch.input({ dataset: { batchRetryField: key }, value });
const planRetryHistory = (prompt = '请根据以上需求生成可审阅的图片指令文档。') => ({
  tasks: [{ id: 'old-plan', projectId: 'p1', conversationId: 'c1', requestId: 'original-plan-request', status: 'failed', purpose: 'plan', autoApply: true, snapshot: { kind: 'chat', modelBindingId: 'text' } }],
  messages: [{ id: 'plan-user', conversationId: 'c1', taskId: 'old-plan', role: 'user', content: prompt }, { id: 'plan-assistant', conversationId: 'c1', taskId: 'old-plan', role: 'assistant', content: '' }],
});

// A plan retry must keep its document purpose even when the original prompt is not a command.
test('plan retry preserves unchanged or explicit document intent and transport request identity', async () => {
  for (const edited of [null, '请根据以上需求生成可审阅的图片指令文档。']) {
    const h = harness(planRetryHistory('按刚才的选择整理成两项'), async () => { throw Error('lost IPC'); });
    await h.batch.open('p1'); h.input('chatPrompt', '保留主草稿'); await h.action('retry-chat', { taskId: 'old-plan' });
    if (edited) retryInput(h, 'prompt', edited);
    await h.action('retry-send'); await h.action('retry-send');
    assert.equal(h.calls[0].method, 'plan.generate'); assert.equal(h.calls[0].payload.autoApply, true);
    assert.equal(h.calls[0].payload.prompt, edited || '按刚才的选择整理成两项');
    assert.equal(h.calls[0].payload.modelBindingId, 'text');
    assert.equal(h.calls[0].payload.requestId, h.calls[1].payload.requestId); assert.notEqual(h.calls[0].payload.requestId, 'original-plan-request');
    assert.equal(h.batch.current().chatPrompt, '保留主草稿'); assert.equal(h.data.tasks[0].status, 'failed');
  }
});

test('dirty material save failure prevents paid retry and retains editable request', async () => {
  for (const prompt of ['按刚才的选择整理成两项', '请根据以上需求生成可审阅的图片指令文档。']) {
    const h = harness(planRetryHistory(prompt), async () => { throw Error('素材版本冲突'); }); await h.batch.open('p1');
    h.batch.input({ dataset: { batchMaterial: 'mat1' }, checked: false }); await h.action('retry-chat', { taskId: 'old-plan' }); await h.action('retry-send');
    assert.deepEqual(h.calls.map(c => c.method), ['project.materials.update']); assert.equal(h.batch.current().retry.prompt, prompt); assert.match(h.notices.join(' '), /素材版本冲突/);
    await h.action('retry-cancel'); h.input('chatPrompt', '整理成重绘指令'); await h.action('send');
    assert.equal(h.calls.length, 2); assert.equal(h.calls[1].method, 'project.materials.update'); assert.equal(h.batch.current().chatPrompt, '整理成重绘指令');
  }
});

test('editing a plan retry into discussion or adding attachments preserves chat resend semantics', async () => {
  for (const edit of ['discussion', 'image', 'document']) {
    const h = harness({ ...planRetryHistory(), documents: [documentMeta()] }, async (method, payload) => ({ ...task(payload), status: 'succeeded', purpose: 'planning-chat' })); await h.batch.open('p1');
    await h.action('retry-chat', { taskId: 'old-plan' });
    if (edit === 'discussion') retryInput(h, 'prompt', '先不要生成文档，讨论一下配色');
    if (edit === 'image') { h.batch.current().retry.attachments = ['a1']; retryInput(h, 'modelId', 'vision'); }
    if (edit === 'document') h.batch.current().retry.documentIds = ['doc1'];
    await h.action('retry-send');
    assert.equal(h.calls[0].method, 'project.chat'); assert.equal(h.calls[0].payload.autoApply, undefined);
    assert.deepEqual(h.calls[0].payload.attachmentAssetIds, edit === 'image' ? ['a1'] : []);
    assert.deepEqual(h.calls[0].payload.documentIds, edit === 'document' ? ['doc1'] : []);
  }
});

test('real UI retries a failed rewrite as a preview and applies it to v1 without another request', async t => {
  const { setup, candidate } = require('./helpers/batch.cjs');
  let failNext = false, chatCount = 0;
  const f = setup(t, { chat: async () => { chatCount++; if (failNext) { failNext = false; throw Object.assign(Error('HTTP 401 Unauthorized'), { status: 401, uncertain: false }); } return { text: JSON.stringify(chatCount === 1 ? { reply: '图片指令已整理。', plan: candidate() } : candidate({ commonRequirements: '明亮光线' })) }; } });
  const p = f.project();
  f.store().put('projects', { ...p, materials: candidate().items.map(item => ({ id: item.itemId, name: item.name, description: item.scene, selected: true, sourceAssetIds: [] })), materialsRevision: 1, materialsConfirmedRevision: 1 });
  const h = harness(f.invoke('state.get'), (method, payload) => f.invoke(method, payload), { refresh: async data => Object.assign(data, f.invoke('state.get')) });
  await h.batch.open(p.id); h.input('chatPrompt', '请根据以上需求生成可审阅的图片指令文档。'); await h.action('send'); await f.idle();
  let state = f.invoke('state.get'), first = state.tasks[0];
  assert.equal(first.purpose, 'planning-chat'); assert.equal(first.status, 'succeeded'); assert.equal(state.planVersions.length, 1);
  assert.equal(state.messages.find(m => m.taskId === first.id && m.role === 'assistant').planVersionId, state.projects[0].draftVersionId);
  failNext = true; const original = f.generate(p.id, { autoApply: true, freshDocument: true, prompt: '按刚才的选择整理成两项' }); await f.idle();
  Object.assign(h.data, f.invoke('state.get')); h.batch.render(); h.input('chatPrompt', '尚未发送的主草稿');
  await h.action('retry-chat', { taskId: original.id }); assert.match(h.markup(), /可能产生费用/);
  await h.action('retry-send'); await h.action('retry-send'); await f.idle();
  state = f.invoke('state.get'); const retried = state.tasks.find(row => row.id !== first.id && row.id !== original.id);
  assert.equal(h.calls.at(-1).method, 'plan.generate'); assert.equal(retried.purpose, 'plan'); assert.equal(retried.status, 'succeeded'); assert.equal(retried.autoApply, true);
  assert.equal(state.tasks.length, 3); assert.equal(state.tasks.find(row => row.id === original.id).status, 'failed'); assert.equal(state.planVersions.length, 1);
  assert.notEqual(retried.requestId, original.requestId); assert.equal(h.batch.current().chatPrompt, '尚未发送的主草稿');
  assert.equal(h.calls.at(-1).payload.freshDocument, true);
  Object.assign(h.data, state); h.batch.reconcile(); h.batch.render();
  assert.match(h.markup(), /整份重写预览/); assert.match(h.markup(), /明亮光线/);
  await h.action('apply-rewrite', { taskId: retried.id }); await f.idle();
  state = f.invoke('state.get');
  assert.equal(h.calls.at(-1).method, 'plan.apply');
  assert.equal(state.tasks.length, 3); assert.equal(chatCount, 3); assert.equal(f.calls.length, 0);
  const live = state.planVersions.filter(v => !v.supersededBy && !v.deletedAt);
  assert.equal(live.length, 1); assert.equal(live[0].version, 1); assert.equal(live[0].commonRequirements, '明亮光线');
  assert.equal(state.messages.find(m => m.taskId === retried.id && m.role === 'assistant').planVersionId, state.projects[0].draftVersionId);
});

// These catch missing destructive confirmation and stale accepted rows resurrecting a deleted project.
test('project delete requires confirmation, retains resources and purges pending and accepted records across stale refresh', async () => {
  let approve = false, confirmations = [];
  const h = harness({ ...retryHistory(), conversations: [{id:'c1',projectId:'p1'}], planVersions: [version()], batchRuns: [{id:'run',projectId:'p1',status:'completed'}], batchOutputs: [{id:'out',runId:'run'}] }, async (method, payload) => {
    assert.equal(method, 'project.delete'); assert.deepEqual(JSON.parse(JSON.stringify(payload)), {id:'p1',confirm:true}); return {deleted:true,id:'p1'};
  }, { confirm: (...args) => { confirmations.push(args); return approve; }, refresh: async () => { throw Error('offline'); } });
  await h.batch.open('p1'); const stale = JSON.parse(JSON.stringify(h.data));
  h.batch.state.pending.set('projects:p1', {table:'projects',row:h.data.projects[0]}); h.ui.acceptedTasks.set('old', h.data.tasks[0]);
  assert.match(h.$('batch-project-actions').innerHTML, /data-batch-action="delete-project"/); assert.doesNotMatch(h.$('batch-project-actions').innerHTML, /data-batch-action="archive"/);
  await h.action('delete-project'); assert.equal(h.calls.length,0); assert.equal(h.data.projects.length,1);
  assert.match(confirmations[0][1], /永久/); assert.match(confirmations[0][1], /对话.*文档.*批次/); assert.match(confirmations[0][1], /保留.*图片.*导入.*导出/);
  approve=true; await h.action('delete-project'); assert.equal(h.calls.length,1); assert.equal(h.batch.state.projectId,null);
  assert.equal(h.data.projects.length,0); assert.equal(h.ui.acceptedTasks.size,0); assert.equal(h.batch.state.pending.size,0); assert.equal(h.batch.state.drafts.has('p1'),false);
  Object.assign(h.data,stale); h.ui.acceptedTasks.set('old',stale.tasks[0]); h.batch.reconcile(); h.batch.render();
  for (const table of ['projects','conversations','tasks','messages','planVersions','batchRuns','batchOutputs']) assert.equal(h.data[table].length,0,table);
  assert.equal(h.ui.acceptedTasks.size,0); assert.equal(h.data.assets.length,1); assert.equal(h.data.documents.length,1); assert.doesNotMatch(h.$('recent-projects').innerHTML,/p1/);
});

test('delete is disabled for any active project task or running batch, while archived project can restore or delete', async () => {
  for (const overrides of [{tasks:[{id:'busy',projectId:'p1',status:'queued',purpose:'batch'}]}, {batchRuns:[{id:'r',projectId:'p1',status:'pausing'}]}]) {
    const h=harness(overrides); await h.batch.open('p1'); assert.match(h.$('batch-project-actions').innerHTML,/data-batch-action="delete-project"[^>]*disabled/); await h.action('delete-project'); assert.equal(h.calls.length,0);
  }
  const h=harness({projects:[project({archived:true})]},async () => ({deleted:true,id:'p1'})); await h.batch.open('p1'); assert.match(h.$('batch-project-actions').innerHTML,/restore-project/); assert.match(h.$('batch-project-actions').innerHTML,/delete-project/); await h.action('delete-project'); assert.equal(h.data.projects.length,0);
});

test('retry opens inline original text and attachment IDs with viable model, escapes actual error, cancels without touching composer', async () => {
  const h=harness(retryHistory('uncertain')); await h.batch.open('p1'); h.input('chatPrompt','主输入草稿'); h.batch.current().documentIds=['main-doc'];
  assert.match(h.markup(),/401 &lt;img/); assert.doesNotMatch(h.markup(),/<img src=x/); assert.match(h.markup(),/供应商记录与费用/);
  await h.action('retry-chat',{taskId:'old'}); assert.equal(h.calls.length,0); assert.match(h.markup(),/class="chat-retry-editor"/); assert.match(h.markup(),/原操作不会撤销/); assert.match(h.markup(),/新增.*请求/);
  assert.equal(h.batch.current().retry.prompt,'原始要求'); assert.equal(h.batch.current().retry.modelId,'vision'); assert.deepEqual([...h.batch.current().retry.attachments],['a1']); assert.deepEqual([...h.batch.current().retry.documentIds],['doc1']);
  assert.match(h.markup(),/data-batch-action="retry-remove-attachment"/); assert.match(h.markup(),/data-batch-action="retry-remove-document"/);
  await h.action('retry-remove-attachment',{assetId:'a1'}); await h.action('retry-remove-document',{documentId:'doc1'}); retryInput(h,'prompt','修改文本'); await h.action('retry-cancel');
  assert.doesNotMatch(h.markup(),/class="chat-retry-editor"/); assert.equal(h.batch.current().chatPrompt,'主输入草稿'); assert.deepEqual([...h.batch.current().documentIds],['main-doc']); assert.equal(h.calls.length,0);
  await h.action('retry-chat',{taskId:'old'}); assert.equal(h.batch.current().retry.prompt,'修改文本'); assert.equal(h.batch.current().retry.attachments.length,0);
});

test('retry is limited to terminal non-batch chat and remains blocked while project is busy', async () => {
  for (const change of [{status:'running'},{purpose:'batch'},{snapshot:{kind:'image'}}]) {
    const fixture=retryHistory(); Object.assign(fixture.tasks[0],change); const h=harness(fixture); await h.batch.open('p1'); await h.action('retry-chat',{taskId:'old'}); assert.equal(h.batch.current().retry,undefined); assert.doesNotMatch(h.markup(),/data-batch-action="retry-chat"/);
  }
  const h=harness(retryHistory()); await h.batch.open('p1'); h.data.tasks.push({id:'busy',conversationId:'c1',status:'queued'}); h.batch.render(); assert.match(h.markup(),/data-batch-action="retry-chat"[^>]*disabled/); await h.action('retry-chat',{taskId:'old'}); assert.equal(h.batch.current().retry,undefined);
});

test('retry uses per-attempt ID across unknown transport, double-click, cancelled editor and accepted refresh failure', async () => {
  const wait=deferred(); let accept=false;
  const h=harness(retryHistory(),async (method,payload) => { if(!accept) throw Error('lost IPC'); await wait.promise; return {...task(payload),id:'new-task',status:'succeeded'}; },{refresh:async () => {throw Error('offline');}});
  await h.batch.open('p1'); h.input('chatPrompt','main'); await h.action('retry-chat',{taskId:'old'}); retryInput(h,'prompt','新的请求');
  await h.action('retry-send'); await h.action('retry-cancel'); await h.action('retry-chat',{taskId:'old'}); await h.action('retry-send');
  assert.equal(h.calls[0].payload.requestId,h.calls[1].payload.requestId); assert.notEqual(h.calls[0].payload.requestId,'original-request');
  accept=true; const sending=h.action('retry-send'); await h.action('retry-send'); assert.equal(h.calls.length,3); wait.resolve(); await sending;
  await h.action('retry-send'); assert.equal(h.calls.length,3); assert.equal(h.batch.current().chatPrompt,'main'); assert.equal(h.batch.current().retry,null); assert.match(h.notices.join(' '),/刷新失败/);
  assert.equal(h.calls[2].method,'project.chat'); assert.deepEqual(h.calls[2].payload.attachmentAssetIds,['a1']); assert.deepEqual(h.calls[2].payload.documentIds,['doc1']);
  await h.action('retry-chat',{taskId:'old'}); await h.action('retry-send'); assert.equal(h.calls.length,4); assert.notEqual(h.calls[3].payload.requestId,h.calls[2].payload.requestId);
});

test('retry missing attachments and failed material saves are blocked without dropping IDs', async () => {
  const h=harness(retryHistory()); await h.batch.open('p1'); await h.action('retry-chat',{taskId:'old'}); h.data.assets=[]; await h.action('retry-send'); assert.equal(h.calls.length,0); assert.match(h.notices.join(' '),/图片.*缺失/);
  await h.action('retry-remove-attachment',{assetId:'a1'}); h.data.documents=[]; await h.action('retry-send'); assert.equal(h.calls.length,0); assert.match(h.notices.join(' '),/文档.*(缺失|不可用)/);
  await h.action('retry-remove-document',{documentId:'doc1'}); h.batch.input({dataset:{batchMaterial:'mat1'},checked:false}); retryInput(h,'prompt','生成图片指令文档'); await h.action('retry-send'); assert.equal(h.calls.length,1); assert.equal(h.calls[0].method,'project.materials.update'); assert.equal(h.batch.current().retry.prompt,'生成图片指令文档');
});

test('retry keyboard shortcuts are IME-safe and project-scoped with main composer preserved', async () => {
  const h=harness({...retryHistory(),projects:[project(),project({id:'p2',conversationId:'c2'})]},async (method,payload) => task(payload)); await h.batch.open('p1'); h.input('chatPrompt','main'); await h.action('retry-chat',{taskId:'old'}); retryInput(h,'prompt','editor draft');
  await h.batch.open('p2'); assert.equal(h.batch.current().retry,undefined); await h.batch.open('p1'); assert.equal(h.batch.current().retry.prompt,'editor draft');
  let prevented=0; const key=(key,extra={})=>h.key({target:{dataset:{batchRetryField:'prompt'}},key,preventDefault(){prevented++;},...extra});
  await key('Escape',{isComposing:true}); assert.ok(h.batch.current().retry); await key('Enter',{ctrlKey:true,isComposing:true}); await key('Enter',{ctrlKey:true,keyCode:229}); await key('Enter'); assert.equal(h.calls.length,0);
  await key('Escape'); assert.equal(h.batch.current().retry,null); assert.equal(h.batch.current().chatPrompt,'main');
  await h.action('retry-chat',{taskId:'old'}); await key('Enter',{metaKey:true}); assert.equal(h.calls.length,1); assert.equal(prevented,2);
});


test('real core retries failed two-image document chat as one new request with current binding and original records intact', async t => {
  const {setup,PNG}=require('./helpers/batch.cjs'); const providerCalls=[]; const release=deferred();
  const f=setup(t,{chat:async input=>{providerCalls.push(input); if(providerCalls.length===1) {const error=Error('HTTP 401 Unauthorized'); error.status=401; error.uncertain=false; throw error;} await release.promise; return {text:'已分析新需求。'};}},{importImages:async()=>[{bytes:PNG},{bytes:PNG}],importDocuments:async()=>[{fileName:'需求.md',format:'md',text:'DOCUMENT_RETRY_SENTINEL',charCount:23,bytes:23}]});
  f.invoke('model.save',{...f.chat,vision:true}); const p=f.project(); const images=await f.invoke('asset.import',{purpose:'analysis',limit:12}); const docs=await f.invoke('document.import');
  const original=f.invoke('project.chat',{projectId:p.id,modelBindingId:f.chat.id,prompt:'原始双图需求',attachmentAssetIds:images.map(a=>a.id),documentIds:docs.map(d=>d.id),requestId:'original-paid-request'}); await f.idle();
  const failed=f.invoke('state.get').tasks.find(t=>t.id===original.id); assert.equal(failed.status,'failed');
  f.invoke('model.save',{...f.chat,vision:true,enabled:false}); const replacement=f.invoke('model.save',{providerId:f.provider.id,name:'当前视觉模型',modelId:'current-vision',kind:'chat',vision:true});
  let offline=false; const h=harness(f.invoke('state.get'),(method,payload)=>{const result=f.invoke(method,payload); if(method==='project.chat') offline=true; return result;},{refresh:async data=>{if(offline)throw Error('snapshot failed'); Object.assign(data,f.invoke('state.get'));}});
  await h.batch.open(p.id); h.input('chatPrompt','主草稿'); await h.action('retry-chat',{taskId:original.id}); assert.ok(h.batch.current().retry); assert.equal(providerCalls.length,1); assert.equal(h.calls.length,0);
  retryInput(h,'prompt','修改后的双图需求'); retryInput(h,'modelId',replacement.id);
  try { const sending=h.action('retry-send'); await h.action('retry-send'); await sending; await h.action('retry-send'); assert.equal(f.invoke('state.get').tasks.length,2); }
  finally {release.resolve(); await f.idle();}
  const next=f.invoke('state.get'); const newTask=next.tasks.find(t=>t.id!==original.id); assert.equal(next.tasks.find(t=>t.id===original.id).status,'failed');
  const user=next.messages.find(m=>m.taskId===newTask.id&&m.role==='user'); assert.equal(user.content,'修改后的双图需求'); assert.deepEqual(user.assetIds,images.map(a=>a.id)); assert.deepEqual(user.documentIds,docs.map(d=>d.id)); assert.notEqual(newTask.requestId,original.requestId);
  assert.equal(h.calls.filter(c=>c.method==='project.chat').length,1); assert.equal(providerCalls.length,2); assert.equal(h.batch.current().chatPrompt,'主草稿');
  const contents=providerCalls[1].messages.flatMap(m=>Array.isArray(m.content)?m.content:[{type:'text',text:m.content}]); assert.equal(contents.filter(c=>c.type==='image_url').length,2); assert.match(contents.filter(c=>c.type==='text').map(c=>c.text).join(' '),/DOCUMENT_RETRY_SENTINEL/);
});


test('accepted retry recovery preserves later unsent edits and submits them only as a new explicit attempt', async () => {
  const h=harness(retryHistory(),async()=>{throw Error('lost acceptance');}); await h.batch.open('p1'); await h.action('retry-chat',{taskId:'old'}); await h.action('retry-send');
  const originalId=h.calls[0].payload.requestId; retryInput(h,'prompt','NEW UNSENT RETRY DRAFT'); await h.action('retry-remove-document',{documentId:'doc1'});
  h.data.tasks.push({id:'recovered',projectId:'p1',conversationId:'c1',requestId:originalId,status:'succeeded'}); h.batch.reconcile();
  assert.equal(h.batch.current().retry?.prompt,'NEW UNSENT RETRY DRAFT'); assert.equal(h.batch.current().retry.documentIds.length,0); assert.equal(h.calls.length,1);
  await h.action('retry-cancel'); await h.action('retry-chat',{taskId:'old'}); assert.equal(h.batch.current().retry.prompt,'NEW UNSENT RETRY DRAFT');
  await h.action('retry-send'); assert.equal(h.calls.length,2); assert.notEqual(h.calls[1].payload.requestId,originalId); assert.equal(h.calls[1].payload.prompt,'NEW UNSENT RETRY DRAFT');
  await h.action('retry-send'); assert.equal(h.calls.length,3); assert.equal(h.calls[2].payload.requestId,h.calls[1].payload.requestId);
});

test('late retry acceptance preserves edits typed while IPC was pending without resending accepted attempt', async () => {
  const wait=deferred(); const h=harness(retryHistory(),async(method,payload)=>{await wait.promise;return {...task(payload),status:'succeeded'};}); await h.batch.open('p1'); await h.action('retry-chat',{taskId:'old'});
  const sending=h.action('retry-send'); retryInput(h,'prompt','Typed during pending IPC'); wait.resolve(); await sending;
  assert.equal(h.batch.current().retry?.prompt,'Typed during pending IPC'); assert.equal(h.calls.length,1); await h.action('retry-send'); assert.equal(h.calls.length,2); assert.notEqual(h.calls[1].payload.requestId,h.calls[0].payload.requestId); assert.equal(h.batch.current().retry,null);
});


test('project delete captures ownership before its IPC response races a state refresh', async () => {
  const h=harness({...retryHistory(),batchRuns:[{id:'run',projectId:'p1',status:'completed'}],batchOutputs:[{id:'out',runId:'run'}]},async()=>{h.data.tasks=[];h.data.batchRuns=[];h.data.projects=[];return {deleted:true,id:'p1'};});
  await h.batch.open('p1'); h.batch.state.pending.set('batchOutputs:out',{table:'batchOutputs',row:h.data.batchOutputs[0]}); await h.action('delete-project'); h.batch.reconcile();
  assert.equal(h.data.batchOutputs.length,0); assert.equal(h.batch.state.pending.size,0);
});


test('retry collapses primary composer and restores its text and attachments on cancel or acceptance', async () => {
  const h=harness(retryHistory(),async(method,payload)=>({...task(payload),status:'succeeded'})); await h.batch.open('p1'); h.input('chatPrompt','保留主草稿'); h.batch.current().attachments=['a1'];h.batch.current().documentIds=['doc1'];
  await h.action('retry-chat',{taskId:'old'}); assert.match(h.markup(),/class="chat-composer" hidden/); assert.match(h.markup(),/主输入草稿已保留/); assert.match(h.markup(),/class="chat-retry-body"/);
  await h.action('retry-cancel'); assert.doesNotMatch(h.markup(),/class="chat-composer" hidden/); assert.equal(h.batch.current().chatPrompt,'保留主草稿');assert.deepEqual([...h.batch.current().attachments],['a1']);assert.deepEqual([...h.batch.current().documentIds],['doc1']);
  await h.action('retry-chat',{taskId:'old'}); await h.action('retry-send');assert.doesNotMatch(h.markup(),/class="chat-composer" hidden/);assert.equal(h.batch.current().chatPrompt,'保留主草稿');assert.deepEqual([...h.batch.current().attachments],['a1']);assert.deepEqual([...h.batch.current().documentIds],['doc1']);
});
