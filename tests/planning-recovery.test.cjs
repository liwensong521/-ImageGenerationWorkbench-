const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

const materials = [
  { id: 'cover', name: '封面', description: '主界面背景', group: '背景', sourceAssetIds: [] },
  { id: 'detail', name: '细节', description: '金币图标', group: '图标', sourceAssetIds: [] },
];
const partial = '{"title":"花瓶组图","items":[{"itemId":"cover","finalPrompt":"柔和光线';
const formatReply = () => candidate({ commonRequirements: ['柔和光线', '统一配色'], questions: ['背景用哪种颜色？'], items: candidate().items.map((row, i) => ({ ...row, number: i ? '002' : '01' })) });

// Persist an old format-failed reply directly in an isolated fixture: recovery must never call a model.
function historical(t, value = formatReply()) {
  let calls = 0;
  const x = setup(t, { chat: async () => { calls++; throw Error('Recovery must not request a model'); } });
  const original = x.project();
  const task = { id: 'historical-plan', projectId: original.id, conversationId: original.conversationId, assistantMessageId: 'historical-answer', purpose: 'plan', status: 'succeeded', autoApply: true, materialsRevision: 1,
    snapshot: { kind: 'chat', planContext: { referenceAssetIds: [], materials: materials.map(row => ({ ...row, selected: true })), materialsConfirmed: true } } };
  const rawReply = typeof value === 'string' ? value : JSON.stringify(value);
  const project = { ...original, materials: materials.map(row => ({ ...row, selected: true })), materialsRevision: 1, materialsConfirmedRevision: 1,
    candidate: { taskId: task.id, rawReply, plan: null, errors: [{ itemIndex: null, field: 'commonRequirements', message: '必须为文本' }], questions: ['背景用哪种颜色？'] } };
  x.store().put('projects', project); x.store().put('tasks', task);
  x.store().put('messages', { id: task.assistantMessageId, conversationId: project.conversationId, taskId: task.id, role: 'assistant', status: 'succeeded', content: '图片指令文档尚需完善。' });
  return { ...x, project, task, rawReply, count: () => calls, recover: (extra = {}) => x.invoke('plan.apply', { projectId: project.id, recover: true, taskId: task.id, ...extra }) };
}

test('auto-apply normalizes model format, retains questions and exposes prompt field types', async t => {
  let request;
  const x = await prepared(t, async input => { request = input; return { text: JSON.stringify(formatReply()) }; });
  const task = x.generate(x.project.id, { autoApply: true }); await x.idle();
  const after = records(x, task), v = after.state.planVersions[0];
  assert.ok(v, 'compatible model format must become a draft');
  assert.equal(v.commonRequirements, '柔和光线\n统一配色'); assert.deepEqual(v.items.map(row => row.number), [1, 2]);
  assert.deepEqual(v.questions, ['背景用哪种颜色？']); assert.equal(v.materialsRevision, 1);
  assert.match(after.message.content, /草稿/); assert.match(after.message.content, /1.*待确认|待确认.*1/);
  assert.throws(() => x.invoke('plan.confirm', { projectId: x.project.id, versionId: v.id, modelBindingId: x.image.id }), /待确认问题/);
  const system = request.messages.filter(row => row.role === 'system').map(row => row.content).join('\n');
  assert.match(system, /commonRequirements[^。]*字符串/); assert.match(system, /number[^。]*正整数/); assert.match(system, /questions[^。]*文本数组/);
});

test('successful but structurally invalid reply reports specific diagnostics and retained questions', async t => {
  const value = formatReply(); value.commonRequirements = ['x', 12];
  const x = await prepared(t, async () => ({ text: JSON.stringify(value) }));
  const task = x.generate(x.project.id, { autoApply: true }); await x.idle();
  const after = records(x, task);
  assert.equal(after.task.status, 'succeeded'); assert.equal(after.state.planVersions.length, 0);
  assert.match(after.message.content, /格式/); assert.match(after.message.content, /commonRequirements/);
  assert.deepEqual(after.project.candidate.questions, ['背景用哪种颜色？']);
});

test('an unbound historical candidate cannot overwrite a newer confirmed document or fork its list', t => {
  const x = historical(t);
  const old = x.apply(x.project.id, candidate());
  x.invoke('plan.confirm', { projectId: x.project.id, versionId: old.id, modelBindingId: x.image.id });
  const before = x.store().exportData();
  assert.throws(() => x.recover(), /已确认文档/);
  assert.deepEqual(x.store().exportData(), before);
  assert.equal(x.count(), 0);
});

test('historical recovery is local, idempotent before edits and cannot overwrite a later revision', async t => {
  const x = historical(t);
  const v = x.recover();
  assert.equal(v.version, 1); assert.equal(v.confirmedAt, null); assert.equal(v.materialsRevision, 1);
  assert.deepEqual(v.questions, ['背景用哪种颜色？']); assert.deepEqual(v.items.map(row => row.itemId), ['cover', 'detail']);
  assert.equal(v.commonRequirements, '柔和光线\n统一配色'); assert.deepEqual(v.items.map(row => row.number), [1, 2]);
  assert.throws(() => x.invoke('plan.confirm', { projectId: x.project.id, versionId: v.id, modelBindingId: x.image.id }), /待确认问题/);
  await assert.rejects(x.invoke('batch.prepare', { projectId: x.project.id, versionId: v.id, modelBindingId: x.image.id }), /确认/);
  assert.equal(x.recover().id, v.id);
  const edited = x.invoke('plan.update', { projectId: x.project.id, versionId: v.id, itemId: 'cover', changes: { scene: '用户修改后的场景' } });
  assert.throws(() => x.recover(), /已更新/); x.reopen(); assert.throws(() => x.recover(), /已更新/);
  const state = x.invoke('state.get'), p = state.projects.find(row => row.id === x.project.id);
  assert.equal(p.draftVersionId, edited.id); assert.equal(p.confirmedVersionId, null);
  assert.equal(p.candidate.rawReply, x.rawReply); assert.equal(state.planVersions.length, 2);
  assert.equal(edited.version, v.version); assert.equal(x.invoke('plan.list', { projectId: p.id }).length, 1);
  assert.equal(state.messages.find(row => row.id === x.task.assistantMessageId).planVersionId, v.id);
  assert.equal(state.tasks.length, 1); assert.equal(x.count(), 0);
});

test('unapplied historical recovery cannot replace a draft saved after its task snapshot', t => {
  const x = historical(t);
  const newer = x.apply(x.project.id, candidate({ title: '后续手工草稿' }));
  const before = x.invoke('state.get');
  assert.throws(() => x.recover(), /后续草稿|草稿已变化/);
  const after = x.invoke('state.get');
  assert.deepEqual(after.planVersions, before.planVersions); assert.deepEqual(after.projects, before.projects);
  assert.equal(after.projects.find(row => row.id === x.project.id).draftVersionId, newer.id); assert.equal(x.count(), 0);
});

test('recovery may replace the unchanged draft from its task snapshot', t => {
  const x = historical(t);
  const original = x.apply(x.project.id, candidate());
  x.store().put('tasks', { ...x.task, snapshot: { ...x.task.snapshot, planContext: { ...x.task.snapshot.planContext, currentPlan: original } } });
  const restored = x.recover();
  assert.equal(restored.version, original.version); assert.equal(restored.id, original.id);
  assert.equal(x.invoke('project.get', { id: x.project.id }).draftVersionId, restored.id);
  assert.equal(x.count(), 0);
});

test('recovery uses the current material revision without requiring a confirmation step', t => {
  const x = historical(t);
  x.store().put('projects', { ...x.project, materialsConfirmedRevision: null });
  const v = x.recover();
  assert.equal(v.materialsRevision, 1);
  assert.deepEqual(v.items.map(row => row.itemId), ['cover', 'detail']);
  assert.equal(x.count(), 0);
});

for (const [label, change, message] of [
  ['failed', x => x.store().put('tasks', { ...x.task, status: 'failed' }), /成功/],
  ['uncertain', x => x.store().put('tasks', { ...x.task, status: 'uncertain' }), /成功/],
  ['cancelled', x => x.store().put('tasks', { ...x.task, status: 'cancelled' }), /成功/],
  ['wrong purpose', x => x.store().put('tasks', { ...x.task, purpose: 'planning-chat' }), /任务/],
  ['cross project', x => x.store().put('tasks', { ...x.task, projectId: 'other' }), /任务/],
  ['cross conversation', x => x.store().put('tasks', { ...x.task, conversationId: 'other' }), /任务/],
  ['stale task ID', x => x.store().put('projects', { ...x.project, candidate: { ...x.project.candidate, taskId: 'new-task' } }), /候选|任务/],
  ['changed revision', x => x.store().put('projects', { ...x.project, materialsRevision: 2, materialsConfirmedRevision: 2 }), /过期|变化/],
  ['missing revision', x => x.store().put('tasks', { ...x.task, materialsRevision: undefined }), /过期|清单/],
  ['wrong snapshot materials', x => x.store().put('tasks', { ...x.task, snapshot: { ...x.task.snapshot, planContext: { ...x.task.snapshot.planContext, materials: [{ id: 'other', selected: true }] } } }), /素材|条目/],
  ['archived', x => x.store().put('projects', { ...x.project, archived: true }), /归档/],
  ['active task', x => x.store().put('tasks', { id: 'active', projectId: x.project.id, conversationId: x.project.conversationId, status: 'queued' }), /任务|运行/],
  ['running batch', x => x.store().put('batchRuns', { id: 'active-run', projectId: x.project.id, status: 'running' }), /运行|暂停/],
]) test(`recovery rejects ${label} without writing a version or making a request`, t => {
  const x = historical(t); change(x);
  const before = x.invoke('state.get');
  assert.throws(() => x.recover(), message);
  const after = x.invoke('state.get');
  assert.deepEqual(after.planVersions, before.planVersions); assert.deepEqual(after.projects, before.projects);
  assert.equal(x.count(), 0);
});

for (const [label, value, message] of [
  ['truncated JSON', partial, /JSON/],
  ['mixed requirements', { ...formatReply(), commonRequirements: ['text', {}] }, /commonRequirements/],
  ['item mismatch', { ...formatReply(), items: formatReply().items.map(row => ({ ...row, itemId: 'wrong-' + row.itemId })) }, /素材|条目/],
  ['missing item ID', { ...formatReply(), items: formatReply().items.map(({ itemId, ...row }) => row) }, /素材|条目/],
  ['unauthorized reference', { ...formatReply(), items: formatReply().items.map(row => ({ ...row, referenceAssetIds: ['analysis-image'] })) }, /参考图|引用/],
]) test(`recovery does not repair ${label}`, t => {
  const x = historical(t, value);
  assert.throws(() => x.recover(), message); assert.equal(x.invoke('state.get').planVersions.length, 0); assert.equal(x.count(), 0);
});

test('recovery validates references against the original authorization and current asset availability', async t => {
  const x = historical(t);
  const [asset] = await x.invoke('asset.import');
  const reply = formatReply(); reply.items[0].referenceAssetIds = [asset.id];
  x.store().put('tasks', { ...x.task, snapshot: { ...x.task.snapshot, planContext: { ...x.task.snapshot.planContext, referenceAssetIds: [asset.id] } } });
  x.store().put('projects', { ...x.project, referenceAssetIds: [asset.id], candidate: { ...x.project.candidate, rawReply: JSON.stringify(reply) } });
  const v = x.recover(); assert.deepEqual(v.items[0].referenceAssetIds, [asset.id]); assert.equal(x.count(), 0);
});

test('recovery rejects missing authorized assets and newly added implicit references', t => {
  for (const explicit of [true, false]) {
    const x = historical(t); const reply = formatReply();
    if (explicit) reply.items[0].referenceAssetIds = ['missing-image'];
    x.store().put('tasks', { ...x.task, snapshot: { ...x.task.snapshot, planContext: { ...x.task.snapshot.planContext, referenceAssetIds: explicit ? ['missing-image'] : [] } } });
    x.store().put('projects', { ...x.project, referenceAssetIds: ['missing-image'], candidate: { ...x.project.candidate, rawReply: JSON.stringify(reply) } });
    assert.throws(() => x.recover(), /参考|引用/); assert.equal(x.invoke('state.get').planVersions.length, 0);
  }
});

test('manual apply and update remain strict, while legal non-autoApply candidates retain their existing workflow', async t => {
  const x = setup(t), p = x.project();
  assert.throws(() => x.apply(p.id, formatReply()), /commonRequirements|number/);
  const task = x.generate(p.id); await x.idle();
  assert.equal(x.invoke('state.get').planVersions.length, 0);
  const v = x.invoke('plan.apply', { projectId: p.id }); assert.equal(v.items.length, 2);
  assert.throws(() => x.invoke('plan.update', { projectId: p.id, versionId: v.id, commonRequirements: ['array'] }), /commonRequirements/);
  assert.throws(() => x.invoke('plan.update', { projectId: p.id, versionId: v.id, itemId: 'cover', changes: { number: '01' } }), /number/);
  assert.equal(x.invoke('state.get').tasks.find(row => row.id === task.id).status, 'succeeded');
});

const timeout = () => Object.assign(new Error('请求超时；供应商可能已处理，请先核对记录再决定是否重试。'), { safe: true, uncertain: true, code: 'REQUEST_TIMEOUT' });

async function prepared(t, respond) {
  let calls = 0;
  const x = setup(t, { chat: async input => ++calls === 1
    ? { text: JSON.stringify({ reply: '请确认素材', materials }) }
    : respond(input, x) });
  const project = x.project();
  x.invoke('project.chat', { projectId: project.id, modelBindingId: x.chat.id, requestId: crypto.randomUUID(), prompt: '分析需要的素材' });
  await x.idle();
  const current = x.invoke('project.get', { id: project.id });
  x.invoke('project.materials.update', { projectId: project.id, selectedIds: ['cover', 'detail'], revision: current.materialsRevision, confirm: true });
  return { ...x, project, count: () => calls };
}
function records(x, task) {
  const state = x.invoke('state.get');
  return { state, task: state.tasks.find(row => row.id === task.id), message: state.messages.find(row => row.id === task.assistantMessageId), project: state.projects.find(row => row.id === x.project.id) };
}

test('auto-apply document streams persist partial text before timeout and never apply incomplete JSON', async t => {
  let inFlight;
  const x = await prepared(t, async (input, fixture) => {
    input.onDelta(partial);
    inFlight = fixture.invoke('state.get').messages.find(row => row.status === 'running');
    throw timeout();
  });
  const task = x.generate(x.project.id, { autoApply: true, requestId: 'partial-document' });
  await x.idle();
  const after = records(x, task);
  assert.equal(inFlight.rawReply, partial);
  assert.equal(inFlight.content, '');
  assert.equal(after.task.status, 'uncertain');
  assert.equal(after.message.rawReply, partial);
  assert.match(after.message.content, /未完成/);
  assert.equal(after.project.candidate.rawReply, partial);
  assert.equal(after.project.candidate.plan, null);
  assert.equal(after.state.planVersions.length, 0);
  assert.equal(after.project.materialsConfirmedRevision, after.project.materialsRevision);
  assert.equal(x.generate(x.project.id, { autoApply: true, requestId: 'partial-document' }).id, task.id);
  await x.idle();
  assert.equal(x.count(), 2, 'retrying the same request id must not make another paid request');
});

test('failed material discussion keeps its partial raw reply without applying suggestions or showing raw JSON as the answer', async t => {
  const discussion = '{"reply":"已找到两个素材","materials":[{"id":"changed"';
  const x = await prepared(t, async input => { input.onDelta(discussion); throw timeout(); });
  const before = x.invoke('project.get', { id: x.project.id });
  const task = x.invoke('project.chat', { projectId: x.project.id, modelBindingId: x.chat.id, requestId: 'partial-discussion', prompt: '再讨论背景细节' });
  await x.idle();
  const after = records(x, task);
  assert.equal(after.message.rawReply, discussion);
  assert.match(after.message.content, /未完成/);
  assert(!after.message.content.includes('"materials"'));
  assert.deepEqual(after.project.materials, before.materials);
  assert.equal(after.project.materialsConfirmedRevision, before.materialsConfirmedRevision);
  assert.equal(after.state.planVersions.length, 0);
});

test('cancelled document retains the last accepted partial reply and ignores late deltas', async t => {
  const x = await prepared(t, async (input, fixture) => {
    input.onDelta(partial);
    const active = fixture.invoke('state.get').tasks.find(row => row.status === 'running');
    fixture.invoke('task.cancel', { id: active.id });
    input.onDelta('late output must be ignored');
    return { text: JSON.stringify(candidate()) };
  });
  const task = x.generate(x.project.id, { autoApply: true }); await x.idle();
  const after = records(x, task);
  assert.equal(after.task.status, 'uncertain');
  assert.equal(after.message.rawReply, partial);
  assert.equal(after.project.candidate.rawReply, partial);
  assert.equal(after.state.planVersions.length, 0);
});

test('restart recovers a saved structured partial reply rather than the empty presentation text', async t => {
  const x = await prepared(t, async input => { input.onDelta(partial); throw timeout(); });
  const task = x.generate(x.project.id, { autoApply: true }); await x.idle();
  const after = records(x, task);
  // Simulate a crash after a stream checkpoint but before the failure transaction.
  x.store().put('tasks', { ...after.task, status: 'running' });
  x.store().put('messages', { ...after.message, content: '', rawReply: partial, status: 'running' });
  x.reopen();
  const recovered = records(x, task);
  assert.equal(recovered.task.status, 'uncertain');
  assert.equal(recovered.project.candidate.rawReply, partial);
  assert.equal(recovered.project.candidate.plan, null);
  assert.equal(recovered.message.rawReply, partial);
  assert.equal(recovered.state.planVersions.length, 0);
});

test('successful structured replies finish normally and remove temporary partial text', async t => {
  let checkpoint, replies = 0;
  const x = await prepared(t, async (input, fixture) => {
    input.onDelta(partial);
    checkpoint = fixture.invoke('state.get').messages.find(row => row.status === 'running');
    return { text: JSON.stringify(++replies === 1 ? candidate() : { reply: '可以继续讨论' }), usage: { total_tokens: 27 } };
  });
  const task = x.generate(x.project.id, { autoApply: true }); await x.idle();
  const after = records(x, task);
  assert.equal(checkpoint.rawReply, partial);
  assert.equal(after.task.status, 'succeeded');
  assert.equal(after.task.usage.total_tokens, 27);
  assert.equal(after.message.rawReply, undefined);
  assert.equal(after.state.planVersions.length, 1);
  assert.equal(after.message.planVersionId, after.state.planVersions[0].id);
  assert.deepEqual(after.state.planVersions[0].items.map(row => row.itemId), ['cover', 'detail']);
  const discussion = x.invoke('project.chat', { projectId: x.project.id, modelBindingId: x.chat.id, requestId: 'completed-discussion', prompt: '继续讨论' });
  await x.idle();
  assert.equal(records(x, discussion).message.rawReply, undefined);
});

test('backup and restore retain interrupted paid document text without creating an applied document', async t => {
  const x = await prepared(t, async input => { input.onDelta(partial); throw timeout(); });
  const task = x.generate(x.project.id, { autoApply: true }); await x.idle();
  const destination = path.join(x.outputDirectory, 'partial-backup');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  const after = records(x, task);
  assert.equal(after.message.rawReply, partial);
  assert.equal(after.project.candidate.rawReply, partial);
  assert.equal(after.task.status, 'uncertain');
  assert.equal(after.state.planVersions.length, 0);
});
