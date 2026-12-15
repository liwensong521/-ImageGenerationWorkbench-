const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');

test('review R1 source context reaches project discussion without public internal injection', async t => {
  const x = setup(t); const source = x.invoke('conversation.create', {});
  x.send(source.id, { prompt: 'SOURCE_REQUIREMENT_UNIQUE: exactly two red vases' }); await x.idle();
  const p = x.project({ sourceConversationId: source.id });
  const task = x.send(p.conversationId, { prompt: '继续细化刚才的需求', messages: [{ role: 'system', content: 'SPOOFED' }], projectContext: { summary: 'SPOOFED' } }); await x.idle();
  assert(x.calls.at(-1).messages.some(m => m.content.includes('SOURCE_REQUIREMENT_UNIQUE')));
  assert(!JSON.stringify(x.calls.at(-1).messages).includes('SPOOFED'));
  assert(task.snapshot.projectContext.sourceSnapshot.length);
  assert.equal(x.invoke('project.get', { id: p.id }).candidate, null);
});

test('review R1 current document and summary reach bounded ordinary project discussion', async t => {
  const x = setup(t); const p = x.project(); const raw = candidate();
  raw.items[1].finalPrompt = 'CURRENT_DOCUMENT_UNIQUE: a blue vase on marble';
  x.invoke('project.update', { id: p.id, summary: 'SUMMARY_UNIQUE' });
  const v = x.apply(p.id, raw); x.invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id });
  for (let i = 0; i < 8; i++) { x.send(p.conversationId, { prompt: `回合${i}` }); await x.idle(); }
  const task = x.send(p.conversationId, { prompt: '解释当前文档第二条，再建议如何修改' }); await x.idle();
  const messages = x.calls.at(-1).messages;
  assert(messages.some(m => m.content.includes('CURRENT_DOCUMENT_UNIQUE')));
  assert(messages.some(m => m.content.includes('SUMMARY_UNIQUE')));
  assert(messages.reduce((sum, m) => sum + m.content.length, 0) <= 64000);
  assert.equal(task.snapshot.projectContext.recentMessages.length, 12);
  assert.equal(task.snapshot.projectContext.omittedMessageCount, 4);
});

test('review R2 CRLF public prefix is composed only once and replaced preserving body', t => {
  const x = setup(t); const p = x.project(); const raw = candidate({ commonRequirements: 'COMMON_OLD' });
  raw.items[0].finalPrompt = 'COMMON_OLD\r\n\r\nVASE_BODY\r\nDETAIL';
  const v1 = x.apply(p.id, raw);
  const v2 = x.invoke('plan.update', { projectId: p.id, versionId: v1.id, commonRequirements: 'COMMON_NEW' });
  assert.equal(v1.items[0].finalPrompt, 'COMMON_OLD\r\n\r\nVASE_BODY\r\nDETAIL');
  assert.equal(v2.items[0].finalPrompt, 'COMMON_NEW\n\nVASE_BODY\r\nDETAIL');
});

test('review R2 equal common-only prompt is replaced', t => {
  const x = setup(t); const p = x.project(); const raw = candidate({ commonRequirements: 'OLD_COMMON_ONLY' });
  raw.items[0].finalPrompt = 'OLD_COMMON_ONLY'; const v1 = x.apply(p.id, raw);
  const v2 = x.invoke('plan.update', { projectId: p.id, versionId: v1.id, commonRequirements: 'NEW_COMMON_ONLY' });
  assert.equal(v2.items[0].finalPrompt, 'NEW_COMMON_ONLY');
});

test('project source snapshot is independent, deduplicated by content, durable after deleting source', async t => {
  const x = setup(t);
  const source = x.invoke('conversation.create', { title: '来源' });
  x.send(source.id, { prompt: '两张花瓶照片' }); await x.idle();
  const p = x.project({ sourceConversationId: source.id, requestId: 'create-once' });
  assert.notEqual(p.conversationId, source.id);
  assert.deepEqual(p.sourceSnapshot.map(m => m.role), ['user', 'assistant']);
  assert.deepEqual(Object.keys(p.sourceSnapshot[0]).sort(), ['content', 'role']);
  assert.equal(x.invoke('project.create', { sourceConversationId: source.id }).id, p.id);
  assert.equal(x.invoke('project.create', { requestId: 'create-once' }).id, p.id);
  x.send(source.id, { prompt: '新增需求' }); await x.idle();
  assert.notEqual(x.invoke('project.create', { sourceConversationId: source.id }).id, p.id);
  assert.throws(() => x.invoke('conversation.delete', { id: p.conversationId }), /项目/);
  x.invoke('conversation.delete', { id: source.id });
  x.reopen();
  assert.deepEqual(x.invoke('project.get', { id: p.id }).sourceSnapshot, p.sourceSnapshot);
});

test('project CRUD returns counts, tracks tabs, bounds quantity and separates archived projects', t => {
  const x = setup(t); const p = x.project();
  assert.equal(p.lastTab, 'plan');
  assert.equal(x.invoke('state.get').projects.length, 1);
  assert.equal(x.invoke('state.get').conversations.find(c => c.id === p.conversationId).projectId, p.id);
  x.invoke('project.rename', { id: p.id, title: '新名称' });
  x.invoke('project.update', { id: p.id, summary: '产品照片', lastTab: 'doc', expectedCount: null });
  assert.throws(() => x.generate(p.id), /数量/);
  for (const value of [0, 201, 1.5, '2']) assert.throws(() => x.invoke('project.update', { id: p.id, expectedCount: value }), /数量|200/);
  x.invoke('project.update', { id: p.id, expectedCount: 2 }); x.apply(p.id);
  const listed = x.invoke('project.list', {})[0];
  assert.equal(listed.name, '新名称'); assert.equal(listed.instructionCount, 2); assert.equal(listed.docVersion, 1); assert.equal(listed.progress, 0);
  x.invoke('project.archive', { id: p.id });
  assert.equal(x.invoke('project.list', {}).length, 0); assert.equal(x.invoke('project.list', { archived: true }).length, 1);
  assert.equal(x.invoke('project.restore', { id: p.id }).archived, false);
});

test('plan generation shares serial queue, persists request intent and only produces a candidate', async t => {
  let release, start;
  const started = new Promise(resolve => { start = resolve; });
  let calls = 0;
  const x = setup(t, { chat: async input => {
    if (++calls === 1) { start(); await new Promise(resolve => { release = resolve; input.signal.addEventListener('abort', resolve, { once: true }); }); return { text: 'ordinary' }; }
    input.onDelta('{"title":'); return { text: JSON.stringify(candidate()), usage: { total_tokens: 17 } };
  } });
  x.send(x.invoke('conversation.create', {}).id); await started;
  const p = x.project(); const task = x.generate(p.id, { requestId: 'generate-once' });
  assert.equal(calls, 1); assert.equal(task.status, 'queued'); assert.equal(task.purpose, 'plan'); assert.equal(task.projectId, p.id);
  assert.equal(x.generate(p.id, { requestId: 'generate-once' }).id, task.id);
  assert.throws(() => x.send(p.conversationId), /已有任务/);
  release(); await x.idle();
  const state = x.invoke('state.get'); const done = state.tasks.find(row => row.id === task.id);
  assert.equal(calls, 2); assert.equal(done.status, 'succeeded'); assert.deepEqual(done.usage, { total_tokens: 17 });
  const updated = x.invoke('project.get', { id: p.id });
  assert.equal(updated.draftVersionId, null); assert.equal(updated.candidate.taskId, task.id); assert.equal(updated.candidate.plan.items.length, 2);
  assert.equal(state.messages.find(m => m.id === task.assistantMessageId).content, JSON.stringify(candidate()));
  x.send(p.conversationId, { purpose: 'plan', projectId: p.id, systemContext: 'spoof' }); await x.idle();
  assert.deepEqual(x.invoke('project.get', { id: p.id }).candidate, updated.candidate);
  assert.equal(x.invoke('state.get').tasks.at(-1).purpose, undefined);
});

test('bad replies and upstream failure preserve inspectable text without executable versions or retry', async t => {
  for (const response of ['not-json', JSON.stringify(candidate({ items: [] }))]) {
    const x = setup(t, { chat: async () => ({ text: response }) }); const p = x.project(); x.generate(p.id); await x.idle();
    const saved = x.invoke('project.get', { id: p.id });
    assert.equal(saved.candidate.rawReply, response); assert(saved.candidate.errors.length);
    assert.throws(() => x.invoke('plan.apply', { projectId: p.id }));
    assert.equal(x.invoke('plan.list', { projectId: p.id }).length, 0);
  }
  const x = setup(t, { chat: async input => { input.onDelta('paid partial'); throw Object.assign(new Error('test-only-secret'), { safe: true, uncertain: true }); } });
  const p = x.project(); x.generate(p.id); await x.idle();
  const saved = x.invoke('project.get', { id: p.id });
  assert.equal(saved.candidate.rawReply, 'paid partial'); assert(saved.candidate.errors.length);
  assert.equal(x.invoke('state.get').tasks[0].status, 'uncertain');
  assert(!JSON.stringify(x.invoke('state.get')).includes('test-only-secret'));
});

test('apply/update create immutable versions with stable item IDs, authoritative prompts and one common prefix', t => {
  const x = setup(t); const p = x.project();
  const raw = candidate(); delete raw.items[0].itemId;
  const v1 = x.apply(p.id, raw);
  assert.match(v1.items[0].itemId, /^[a-zA-Z0-9_-]{1,128}$/);
  assert.equal(v1.items[0].finalPrompt, '柔和光线\n\n白色桌面上的花瓶');
  const confirmed = x.invoke('plan.confirm', { projectId: p.id, versionId: v1.id, modelBindingId: x.image.id });
  assert.equal(confirmed.confirmedModelBindingId, x.image.id);
  assert.deepEqual(x.invoke('plan.confirm', { projectId: p.id, versionId: v1.id, modelBindingId: x.image.id }), confirmed);
  const v2 = x.invoke('plan.update', { projectId: p.id, versionId: v1.id, itemId: v1.items[0].itemId, changes: { finalPrompt: '权威手写提示词' } });
  assert.equal(v2.items[0].finalPrompt, '权威手写提示词');
  const v3 = x.invoke('plan.update', { projectId: p.id, versionId: v2.id, commonRequirements: '自然光线', items: [...v2.items].reverse() });
  assert.equal(v3.items[1].itemId, v1.items[0].itemId);
  assert.equal(v3.items[1].finalPrompt, '自然光线\n\n权威手写提示词');
  assert.equal(v3.items[0].finalPrompt, '自然光线\n\n花瓶瓶口特写');
  const v4 = x.invoke('plan.update', { projectId: p.id, versionId: v3.id, commonRequirements: '自然光线' });
  assert.equal(v4.items[0].finalPrompt, v3.items[0].finalPrompt);
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id, versionId: v1.id }), confirmed);
  assert.equal(x.invoke('project.get', { id: p.id }).confirmedVersionId, v1.id);
  assert.equal(x.invoke('plan.get', { projectId: p.id }).id, v4.id);
  assert.equal(v4.version, 4); assert.equal(v4.confirmedAt, null);
});

test('apply rejects invalid structure, retains unresolved size, confirm revalidates model, assets, questions and ownership', async t => {
  const x = setup(t); const p = x.project(); const other = x.project();
  for (const raw of [candidate({ expectedCount: 3 }), candidate({ items: [candidate().items[0], candidate().items[0]] }), {}, { items: 'bad' }]) assert.throws(() => x.apply(p.id, raw));
  const pending = candidate(); pending.items[0].size = '横幅';
  const draft = x.apply(p.id, pending); assert(draft.validationErrors.some(e => e.field === 'size'));
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: draft.id, modelBindingId: x.image.id }), /尺寸/);
  assert.throws(() => x.invoke('plan.get', { projectId: other.id, versionId: draft.id }), /项目/);
  const [ref] = await x.invoke('asset.import');
  x.invoke('project.update', { id: p.id, referenceAssetIds: [ref.id] });
  const raw = candidate(); raw.items[1].referenceAssetIds = [];
  const valid = x.apply(p.id, raw);
  assert.deepEqual(valid.items.map(i => i.referenceAssetIds), [[ref.id], []]);
  x.invoke('model.save', { ...x.image, referenceImages: false });
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: valid.id, modelBindingId: x.image.id }), /参考/);
  x.invoke('model.save', { ...x.image, sizes: ['1536x1024'] });
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: valid.id, modelBindingId: x.image.id }), /尺寸/);
  x.invoke('model.save', x.image); fs.rmSync(path.join(x.directory, 'assets', ref.fileName));
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: valid.id, modelBindingId: x.image.id }), /参考|素材/);
  x.invoke('project.update', { id: p.id, referenceAssetIds: [] });
  const questions = x.apply(p.id, candidate({ questions: ['颜色待确定'] }));
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: questions.id, modelBindingId: x.image.id }), /问题|确认/);
});

test('active batch blocks document mutations, archive and references while ordinary chat and candidate generation still queue', async t => {
  const x = setup(t); const p = x.project(); const v = x.apply(p.id);
  for (const status of ['running', 'pausing']) {
    x.store().put('batchRuns', { id: 'run', projectId: p.id, planVersion: v.version, status });
    for (const [method, payload] of [
      ['plan.apply', { projectId: p.id, candidate: candidate() }], ['plan.update', { projectId: p.id, versionId: v.id, commonRequirements: 'new' }],
      ['plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id }], ['project.archive', { id: p.id }], ['project.update', { id: p.id, referenceAssetIds: [] }],
    ]) assert.throws(() => x.invoke(method, payload), /运行|暂停|批次/);
  }
  x.send(p.conversationId); await x.idle(); x.generate(p.id); await x.idle();
  assert.equal(x.invoke('state.get').tasks.length, 2);
  x.store().put('batchRuns', { id: 'run', projectId: p.id, planVersion: v.version, status: 'paused' });
  x.send(p.conversationId); assert.throws(() => x.invoke('project.archive', { id: p.id }), /任务/); await x.idle();
  assert.equal(x.invoke('project.archive', { id: p.id }).archived, true);
});

test('generation snapshots bounded inspectable context and excludes earlier documents even when oversized', async t => {
  const x = setup(t); const p = x.project();
  x.invoke('project.update', { id: p.id, summary: '可检查摘要' });
  for (let n = 0; n < 8; n++) { x.send(p.conversationId, { prompt: `ordinary-${n}` }); await x.idle(); }
  x.generate(p.id); await x.idle();
  const task = x.invoke('state.get').tasks.at(-1);
  assert.equal(task.snapshot.planContext.summary, '可检查摘要');
  assert.equal(task.snapshot.planContext.omittedMessageCount, 4);
  const messages = x.calls.at(-1).messages;
  assert(messages.reduce((sum, m) => sum + m.content.length, 0) <= 64000);
  assert(!messages.some(m => m.content === 'ordinary-0')); assert(messages.some(m => m.content === 'ordinary-7'));
  x.generate(p.id); await x.idle();
  assert.equal(x.invoke('state.get').tasks.at(-1).snapshot.planContext.omittedMessageCount, 4);
  const huge = candidate({ commonRequirements: '' }); huge.items[0].finalPrompt = 'a'.repeat(32000); huge.items[1].finalPrompt = 'b'.repeat(32000);
  x.apply(p.id, huge);
  x.generate(p.id); await x.idle();
  assert.equal(JSON.parse(x.calls.at(-1).messages[1].content).currentPlan, null);
  assert(x.calls.at(-1).messages.reduce((sum, message) => sum + message.content.length, 0) <= 64000);
});

test('candidate normalization never persists untrusted object keys and invalid references remain unappliable', async t => {
  const raw = candidate(); raw.apiKey = 'model-invented-value'; raw.items[0].extra = { constructor: { prototype: true } };
  const x = setup(t, { chat: async () => ({ text: JSON.stringify(raw) }) });
  const p = x.project(); x.generate(p.id); await x.idle();
  const saved = x.invoke('project.get', { id: p.id });
  assert.equal(x.invoke('state.get').tasks.at(-1).status, 'succeeded');
  assert.equal(saved.candidate.rawReply, JSON.stringify(raw));
  assert(saved.candidate.plan); assert.equal(saved.candidate.errors.length, 0);
  assert.equal(saved.candidate.plan.apiKey, undefined); assert.equal(saved.candidate.plan.items[0].extra, undefined);
  const bad = candidate(); bad.items[0].referenceAssetIds = ['a', 'b', 'c', 'd', 'e'];
  const y = setup(t, { chat: async () => ({ text: JSON.stringify(bad) }) });
  const q = y.project(); y.generate(q.id); await y.idle();
  assert(y.invoke('project.get', { id: q.id }).candidate.errors.some(error => error.field === 'referenceAssetIds'));
  assert.throws(() => y.invoke('plan.apply', { projectId: q.id }));
  assert.equal(y.invoke('plan.list', { projectId: q.id }).length, 0);
});

test('candidate IDs and shared references are frozen once and survive reopening and repeated apply', async t => {
  const raw = candidate(); delete raw.items[0].itemId;
  const x = setup(t, { chat: async () => ({ text: JSON.stringify(raw), usage: { total_tokens: 0 } }) });
  const p = x.project(); const [asset] = await x.invoke('asset.import');
  x.invoke('project.update', { id: p.id, referenceAssetIds: [asset.id] });
  x.generate(p.id); await x.idle();
  const candidateBefore = x.invoke('project.get', { id: p.id }).candidate;
  assert.match(candidateBefore.plan.items[0].itemId, /^[a-zA-Z0-9_-]{1,128}$/);
  x.reopen();
  assert.deepEqual(x.invoke('project.get', { id: p.id }).candidate, candidateBefore);
  const v1 = x.invoke('plan.apply', { projectId: p.id });
  const v2 = x.invoke('plan.apply', { projectId: p.id });
  assert.deepEqual(v2.items, v1.items);
  assert.equal(v2.items[0].itemId, candidateBefore.plan.items[0].itemId);
  assert.deepEqual(v2.items[0].referenceAssetIds, [asset.id]);
  assert.equal(x.invoke('state.get').tasks.at(-1).usage.total_tokens, 0);
});

test('queued cancellation and upstream rejection leave a candidate error and do not auto retry', async t => {
  let release, start; const started = new Promise(resolve => { start = resolve; }); let calls = 0;
  const x = setup(t, { chat: async input => {
    calls++; start(); await new Promise(resolve => { release = resolve; input.signal.addEventListener('abort', resolve, { once: true }); }); return { text: 'ordinary' };
  } });
  x.send(x.invoke('conversation.create', {}).id); await started;
  const p = x.project(); const task = x.generate(p.id);
  x.invoke('task.cancel', { id: task.id }); release(); await x.idle();
  assert.equal(calls, 1); assert.equal(x.invoke('state.get').tasks.at(-1).status, 'cancelled');
  assert.match(x.invoke('project.get', { id: p.id }).candidate.errors[0].message, /未向供应商发送/);
  const y = setup(t, { chat: async () => { throw Object.assign(new Error('明确拒绝'), { safe: true, uncertain: false }); } });
  const q = y.project(); y.generate(q.id); await y.idle();
  assert.equal(y.invoke('state.get').tasks.at(-1).status, 'failed');
  assert.equal(y.invoke('project.get', { id: q.id }).candidate.errors[0].message, '明确拒绝');
});

test('restart parks interrupted plan requests and retains raw text without generating a version', t => {
  const x = setup(t); const p = x.project();
  x.store().put('messages', { id: 'reply', conversationId: p.conversationId, taskId: 'plan-running', role: 'assistant', content: '{partial', status: 'running', createdAt: '2026-01-01' });
  x.store().put('tasks', { id: 'plan-running', requestId: 'old-request', conversationId: p.conversationId, projectId: p.id, purpose: 'plan', assistantMessageId: 'reply', status: 'running', snapshot: { kind: 'chat' } });
  x.reopen();
  assert.equal(x.calls.length, 0);
  assert.equal(x.invoke('state.get').tasks.at(-1).status, 'uncertain');
  assert.equal(x.invoke('project.get', { id: p.id }).candidate.rawReply, '{partial');
  assert.equal(x.invoke('plan.list', { projectId: p.id }).length, 0);
});

test('confirmation rejects old drafts, disabled models/providers and chat bindings; fresh confirmation preserves checksum', t => {
  const x = setup(t); const p = x.project(); const old = x.apply(p.id); const current = x.apply(p.id);
  const confirm = modelBindingId => x.invoke('plan.confirm', { projectId: p.id, versionId: current.id, modelBindingId });
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: old.id, modelBindingId: x.image.id }), /当前草稿/);
  assert.throws(() => confirm(x.chat.id), /图片模型/);
  x.invoke('model.save', { ...x.image, enabled: false }); assert.throws(() => confirm(x.image.id), /启用/);
  x.invoke('model.save', x.image);
  x.invoke('provider.save', { ...x.provider, enabled: false }); assert.throws(() => confirm(x.image.id), /启用/);
  x.invoke('provider.save', x.provider);
  assert.equal(confirm(x.image.id).contentChecksum, current.contentChecksum);
});

test('Markdown export uses the selected version and controlled native bridge', async t => {
  const x = setup(t); const p = x.project(); const v = x.apply(p.id);
  const result = x.invoke('plan.exportMarkdown', { projectId: p.id, versionId: v.id });
  assert.match(result.markdown, /白色桌面上的花瓶/); assert.match(result.defaultName, /v1\.md$/);
  let received;
  const y = setup(t, {}, { exportMarkdown: async input => { received = input; return { saved: true }; } }); const q = y.project(); y.apply(q.id);
  assert.deepEqual(await y.invoke('plan.exportMarkdown', { projectId: q.id }), { saved: true });
  assert.match(received.markdown, /花瓶瓶口特写/);
});

test('Markdown export overlays only the matching instruction override without changing the document version', t => {
  const x = setup(t), p = x.project(), version = x.apply(p.id);
  x.invoke('plan.confirm', { projectId: p.id, versionId: version.id, modelBindingId: x.image.id });
  const project = x.store().get('projects', p.id), batch = project.materialBatches.find(row => row.id === version.materialBatchId);
  const prompt = '导出使用的持久化提示词';
  batch.instructionOverrides = [{ versionId: version.id, itemId: version.items[0].itemId, finalPrompt: prompt, sourceTaskId: 'refinement', updatedAt: new Date().toISOString() }];
  x.store().put('projects', project);
  const exported = x.invoke('plan.exportMarkdown', { projectId: p.id, materialBatchId: batch.id, versionId: version.id });
  assert.match(exported.markdown, new RegExp(prompt));
  assert.match(exported.markdown, /花瓶瓶口特写/);
  assert.equal(x.store().get('planVersions', version.id).contentChecksum, version.contentChecksum);
  assert.equal(x.store().get('planVersions', version.id).items[0].finalPrompt, version.items[0].finalPrompt);
});

function gate() {
  let entered, release;
  const started = new Promise(resolve => { entered = resolve; });
  return { started, release: () => release(), wait: async signal => {
    entered(); await new Promise(resolve => { release = resolve; signal.addEventListener('abort', resolve, { once: true }); });
  } };
}
const runState = (x, run) => x.invoke('batch.get', { runId: run.id });

test('Markdown export resolves overrides from the selected version batch', t => {
  const x = setup(t), p = x.project(), v1 = x.apply(p.id);
  const batch2 = x.invoke('project.batch.create', { projectId: p.id, materialBatchId: v1.materialBatchId, requestId: 'export-second-batch' }).activeBatchId;
  const v2 = x.apply(p.id);
  const project = x.store().get('projects', p.id);
  project.materialBatches.find(batch => batch.id === v1.materialBatchId).instructionOverrides = [{ versionId: v1.id, itemId: v1.items[0].itemId, finalPrompt: 'V1 批次导出覆盖', sourceTaskId: 'refine-v1', updatedAt: '2026-12-11T00:00:00.000Z' }];
  project.materialBatches.find(batch => batch.id === batch2).instructionOverrides = [{ versionId: v2.id, itemId: v2.items[0].itemId, finalPrompt: 'V2 批次导出覆盖', sourceTaskId: 'refine-v2', updatedAt: '2026-12-11T00:00:00.000Z' }];
  x.store().put('projects', project);

  const exported = x.invoke('plan.exportMarkdown', { projectId: p.id, materialBatchId: batch2, versionId: v1.id });
  assert.match(exported.markdown, /V1 批次导出覆盖/);
  assert.doesNotMatch(exported.markdown, /V2 批次导出覆盖/);
  assert.match(exported.markdown, /花瓶瓶口特写/);
  assert.equal(x.store().get('planVersions', v1.id).contentChecksum, v1.contentChecksum);
});

test('batch 12 by 4 persists one intent at a time; repeated start/resume never duplicates and whenIdle includes all tails', async t => {
  let active = 0, maximum = 0, calls = 0;
  const x = setup(t, { generate: async () => { maximum = Math.max(maximum, ++active); calls++; await Promise.resolve(); active--; return { images: [{ bytes: PNG }], usage: { total_tokens: 2 } }; } });
  const input = await x.ready(12);
  const run = await x.invoke('batch.start', { ...input, requestId: 'twelve' });
  assert.equal((await x.invoke('batch.start', { ...input, requestId: 'twelve' })).id, run.id);
  await x.idle();
  let saved = runState(x, run);
  assert.equal(calls, 4); assert.equal(saved.status, 'paused'); assert.equal(saved.pauseReason, 'batch-complete');
  assert.equal(saved.outputs.filter(o => o.saveStatus === 'saved').length, 4);
  for (const expected of [8, 12]) {
    await Promise.all([x.invoke('batch.resume', { runId: run.id }), x.invoke('batch.resume', { runId: run.id })]);
    await x.idle(); assert.equal(calls, expected);
  }
  saved = runState(x, run); assert.equal(saved.status, 'completed'); assert.equal(maximum, 1);
  assert.equal(new Set(saved.outputs.map(o => o.attemptId)).size, 12);
  assert(saved.outputs.every(o => fs.existsSync(o.actualPath)));
  assert.equal(x.invoke('project.list')[0].progress, 1);
  const state = x.invoke('state.get');
  assert(state.assets.every(a => a.projectId === input.projectId && a.runId === run.id && a.itemId));
  assert(state.tasks.every(task => task.purpose === 'batch' && task.runId === run.id && task.snapshot.params.n === 1));
  assert(!JSON.stringify(x.store().exportData()).includes(input.outputAuthorizationId));
});

test('continuous queue gives ordinary chat and plan a turn without parallel adapter calls', async t => {
  const blocked = gate(); let calls = 0, active = 0, maximum = 0; const order = [];
  const wrap = async (kind, input) => { maximum = Math.max(maximum, ++active); order.push(kind); if (kind === 'image' && ++calls === 1) await blocked.wait(input.signal); active--; return kind === 'image' ? { images: [{ bytes: PNG }] } : { text: JSON.stringify(candidate()) }; };
  const x = setup(t, { generate: input => wrap('image', input), chat: input => wrap('chat', input) });
  const input = await x.ready(3); const run = await x.invoke('batch.start', { ...input, mode: 'continuous', requestId: 'continuous' }); await blocked.started;
  const other = x.project(); x.send(other.conversationId); const plan = x.project(); x.generate(plan.id);
  blocked.release(); await x.idle();
  assert.equal(maximum, 1); assert.deepEqual(order, ['image', 'chat', 'chat', 'image', 'image']); assert.equal(runState(x, run).status, 'completed');
});

test('pause waits for current image; resume freezes old model/provider/prompt; cancel leaves uncertain billable evidence', async t => {
  const blocked = gate(); const requests = [];
  const x = setup(t, { generate: async input => { requests.push(input); if (requests.length === 1) await blocked.wait(input.signal); return { images: [{ bytes: PNG }] }; } });
  const input = await x.ready(3); const run = await x.invoke('batch.start', { ...input, requestId: 'pause' }); await blocked.started;
  assert.equal((await x.invoke('batch.pause', { runId: run.id })).status, 'pausing');
  blocked.release(); await x.idle(); assert.equal(requests.length, 1); assert.equal(runState(x, run).status, 'paused');
  x.invoke('model.save', { ...x.image, modelId: 'different', sizes: ['1536x1024'] });
  x.invoke('provider.save', { ...x.provider, baseUrl: 'https://changed.example.com/v1', credentialTargetConfirmed: 'https://changed.example.com' });
  await x.invoke('batch.resume', { runId: run.id }); await x.idle();
  assert.equal(requests.length, 3); assert(requests.every(r => r.model.modelId === 'fake-image' && r.provider.baseUrl === 'https://fake.example.com/v1'));
  const cancelGate = gate(); const y = setup(t, { generate: async input => { await cancelGate.wait(input.signal); return { images: [{ bytes: PNG }] }; } });
  const yInput = await y.ready(3); const cancelled = await y.invoke('batch.start', { ...yInput, requestId: 'cancel' }); await cancelGate.started;
  await y.invoke('batch.cancel', { runId: cancelled.id }); await y.idle();
  const state = runState(y, cancelled); assert.equal(state.status, 'cancelled'); assert.equal(state.items[0].status, 'uncertain');
  assert.equal(state.items.filter(i => i.status === 'skipped').length, 2); assert.equal(y.invoke('state.get').tasks[0].status, 'uncertain');
});

test('definite failures require skip and uncertain retry creates one explicit new attempt', async t => {
  let calls = 0;
  const x = setup(t, { generate: async () => { calls++; throw Object.assign(new Error('rejected'), { safe: true, uncertain: false }); } });
  const input = await x.ready(); const run = await x.invoke('batch.start', { ...input, requestId: 'fail' }); await x.idle();
  assert.equal(runState(x, run).items[0].status, 'failed');
  await assert.rejects(() => x.invoke('batch.resume', { runId: run.id }), /失败|处理/);
  await x.invoke('batch.skip', { runId: run.id, itemId: 'item-1' }); await x.invoke('batch.resume', { runId: run.id }); await x.idle(); assert.equal(calls, 2);
  let uncertainCalls = 0; const y = setup(t, { generate: async () => { if (++uncertainCalls <= 2) throw new Error('timeout'); return { images: [{ bytes: PNG }] }; } });
  const yi = await y.ready(); const r = await y.invoke('batch.start', { ...yi, requestId: 'uncertain' }); await y.idle();
  await assert.rejects(() => y.invoke('batch.skip', { runId: r.id, itemId: 'item-1' }), /核对|uncertain/);
  await assert.rejects(() => y.invoke('batch.redo', { runId: r.id, itemId: 'item-1', requestId: 'bad-redo' }), /核对/);
  await y.invoke('batch.resolveUncertain', { runId: r.id, itemId: 'item-1', action: 'retry' }); await y.idle();
  assert.equal(uncertainCalls, 2); assert.equal(runState(y, r).status, 'paused'); assert.equal(runState(y, r).outputs.length, 2);
  assert(runState(y, r).outputs[0].resolution.at);
  await y.invoke('batch.resolveUncertain', { runId: r.id, itemId: 'item-1', action: 'skip' });
  await y.invoke('batch.resume', { runId: r.id }); await y.idle(); assert.equal(uncertainCalls, 3); assert.equal(runState(y, r).status, 'completed');
});

test('external save failure retains gallery and retrySave only copies; uncertain link saves an existing real image', async t => {
  let calls = 0; let x;
  x = setup(t, { generate: async () => { calls++; x.invalidate(); return { images: [{ bytes: PNG }] }; } });
  const input = await x.ready(); const run = await x.invoke('batch.start', { ...input, requestId: 'save-fail' }); await x.idle();
  let saved = runState(x, run); assert.equal(saved.status, 'paused'); assert.equal(saved.outputNeedsSelection, true); assert.equal(saved.outputs[0].generationStatus, 'succeeded'); assert.equal(saved.outputs[0].saveStatus, 'failed'); assert.equal(x.invoke('state.get').assets.length, 1);
  const picked = await x.invoke('batch.pickDirectory', { runId: run.id });
  await x.invoke('batch.retrySave', { outputId: saved.outputs[0].id, outputDirectory: picked.directory, outputAuthorizationId: picked.authorizationId });
  saved = runState(x, run); assert.equal(saved.outputs[0].saveStatus, 'saved'); assert.equal(calls, 1); assert.equal(x.invoke('state.get').tasks.length, 1);
  const y = setup(t, { generate: async () => { throw new Error('timeout'); } }); const yi = await y.ready(); const yr = await y.invoke('batch.start', { ...yi, requestId: 'link' }); await y.idle();
  const [asset] = await y.invoke('asset.import');
  await y.invoke('batch.resolveUncertain', { runId: yr.id, itemId: 'item-1', action: 'link', assetId: asset.id });
  const linked = runState(y, yr); assert.equal(linked.items[0].status, 'succeeded'); assert.equal(linked.outputs.at(-1).assetId, asset.id); assert.equal(linked.outputs.at(-1).saveStatus, 'saved'); assert.equal(y.invoke('state.get').tasks.length, 1);
});

test('reusable previews ignore names/order/output paths but validate real hashes; explicit reuse only saves and redo preserves originals', async t => {
  const x = setup(t); const input = await x.ready(); const run = await x.invoke('batch.start', { ...input, requestId: 'original' }); await x.idle();
  let preview = await x.invoke('batch.prepare', input); assert.equal(preview.requestCount, 0); assert.equal(preview.reusableCount, 2); assert(preview.items.every(i => !i.selectedByDefault));
  await assert.rejects(() => x.invoke('batch.start', { ...input, requestId: 'nothing' }), /选择/);
  const version = x.invoke('plan.get', { projectId: input.projectId });
  const edited = x.invoke('plan.update', { projectId: input.projectId, versionId: version.id, items: [...version.items].reverse().map(i => ({ ...i, name: '改名' })) });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: edited.id, modelBindingId: x.image.id });
  for (const output of runState(x, run).outputs) x.invoke('project.material.reuse', { projectId: input.projectId, versionId: edited.id, itemId: output.itemId, sourceOutputId: output.id });
  const reused = await x.invoke('batch.start', { ...input, versionId: edited.id, requestId: 'reuse', itemIds: ['item-1', 'item-2'] }); await x.idle();
  assert.equal(x.calls.length, 2); assert(runState(x, reused).outputs.every(o => o.reusedFrom && o.saveStatus === 'saved'));
  const redone = await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'redo' }); await x.idle(); assert.notEqual(redone.id, run.id); assert.equal(x.calls.length, 3); assert.equal(x.invoke('state.get').assets.length, 3);
  for (const asset of x.invoke('state.get').assets) fs.rmSync(path.join(x.directory, 'assets', asset.fileName));
  preview = await x.invoke('batch.prepare', { ...input, versionId: edited.id }); assert.equal(preview.reusableCount, 0); assert.equal(preview.requestCount, 2);
});

test('all preflight failures reject before adapter; unauthorized paths and capability changes cannot start', async t => {
  const x = setup(t); const input = await x.ready();
  for (const patch of [{ outputAuthorizationId: 'forged' }, { outputDirectory: x.directory }, { quality: 'impossible' }, { batchSize: 0 }, { itemIds: [] }]) await assert.rejects(() => x.invoke('batch.start', { ...input, ...patch, requestId: 'preflight' }));
  x.invoke('model.save', { ...x.image, sizes: ['1536x1024'] }); await assert.rejects(() => x.invoke('batch.prepare', input), /尺寸/);
  assert.equal(x.calls.length, 0); assert.equal(x.invoke('state.get').batchRuns.length, 0);
});

for (const mode of ['chat', 'plan']) test(`same project ${mode} queues behind batch while the ordinary conversation lock remains`, async t => {
  const blocked = gate(); let calls = 0, active = 0, maximum = 0; const order = [];
  const x = setup(t, {
    generate: async input => { maximum = Math.max(maximum, ++active); order.push('image'); if (++calls === 1) await blocked.wait(input.signal); active--; return { images: [{ bytes: PNG }] }; },
    chat: async () => { maximum = Math.max(maximum, ++active); order.push(mode); active--; return { text: JSON.stringify(candidate()) }; },
  });
  const input = await x.ready(2); const run = await x.invoke('batch.start', { ...input, mode: 'continuous', requestId: 'same-project-' + mode }); await blocked.started;
  const p = x.invoke('project.get', { id: input.projectId });
  try {
    const task = mode === 'chat' ? x.send(p.conversationId) : x.generate(p.id);
    assert.equal(task.status, 'queued'); assert.throws(() => x.send(p.conversationId), /已有任务/);
  } finally { blocked.release(); }
  await x.idle(); assert.deepEqual(order, ['image', mode, 'image']); assert.equal(maximum, 1); assert.equal(runState(x, run).status, 'completed');
});

test('output records retain their original roots when later outputs change directory', async t => {
  const x = setup(t, {}, { validateOutputDirectory: async () => true }); const input = await x.ready(2);
  const run = await x.invoke('batch.start', { ...input, batchSize: 1, requestId: 'two-roots' }); await x.idle();
  const original = runState(x, run).outputs[0]; const secondRoot = path.join(x.outputDirectory, 'second-root'); fs.mkdirSync(secondRoot);
  await x.invoke('batch.resume', { runId: run.id, outputDirectory: secondRoot, outputAuthorizationId: 'fictional-local-test' }); await x.idle();
  const final = runState(x, run); assert.equal(final.status, 'completed');
  assert.equal(final.outputs[0].outputDirectory, x.outputDirectory); assert.equal(final.outputs[0].actualPath, original.actualPath);
  assert.equal(final.outputs[1].outputDirectory, secondRoot); assert.equal(final.outputDirectory, secondRoot);
});

test('initial documents and manifest are on disk before the first billable dispatch', async t => {
  let x; x = setup(t, { generate: async () => {
    const run = x.store().list('batchRuns')[0];
    const directories = fs.readdirSync(x.outputDirectory, { withFileTypes: true }).filter(entry => entry.isDirectory());
    assert.equal(directories.length, 1);
    const root = path.join(x.outputDirectory, directories[0].name);
    assert.equal(fs.existsSync(path.join(root, `图片指令文档-v${run.planVersion}.md`)), true);
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'generation-manifest.json'), 'utf8'));
    assert.equal(manifest.runId, run.id); assert.equal(manifest.items.length, 1);
    return { images: [{ bytes: PNG }] };
  } });
  const input = await x.ready(1); const run = await x.invoke('batch.start', { ...input, requestId: 'documents-before-send' }); await x.idle();
  assert.equal(runState(x, run).status, 'completed');
});

test('batch blocks new preflight during ordinary project chat and changed credentials never reach frozen endpoint', async t => {
  const waiting = gate(); const x = setup(t, { chat: async input => { await waiting.wait(input.signal); return { text: 'done' }; } });
  const input = await x.ready(); const p = x.invoke('project.get', { id: input.projectId });
  x.send(p.conversationId); await waiting.started;
  try { await assert.rejects(() => x.invoke('batch.prepare', input), /活动|任务|请求/); } finally { waiting.release(); }
  await x.idle();
  const run = await x.invoke('batch.start', { ...input, batchSize: 1, requestId: 'key-rotation' }); await x.idle();
  assert.equal(x.calls.length, 1);
  x.invoke('provider.save', { ...x.provider, apiKey: 'replacement-secret', baseUrl: 'https://changed.example.com/v1' });
  await x.invoke('batch.resume', { runId: run.id }); await x.idle();
  assert.equal(x.calls.length, 1); assert.equal(runState(x, run).status, 'paused'); assert.match(runState(x, run).error, /凭证|密钥/);
});

test('simultaneous start and redo are idempotent, manifests reflect final terminal state', async t => {
  const x = setup(t); const input = await x.ready(1);
  const [a, b] = await Promise.all([x.invoke('batch.start', { ...input, requestId: 'same-start' }), x.invoke('batch.start', { ...input, requestId: 'same-start' })]);
  assert.equal(a.id, b.id); await x.idle();
  const [c, d] = await Promise.all([x.invoke('batch.redo', { runId: a.id, itemId: 'item-1', requestId: 'same-redo' }), x.invoke('batch.redo', { runId: a.id, itemId: 'item-1', requestId: 'same-redo' })]);
  assert.equal(c.id, d.id); await x.idle(); assert.equal(x.calls.length, 2);
  for (const run of [a, c]) {
    const output = runState(x, run).outputs[0];
    const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(output.actualPath)), 'generation-manifest.json'), 'utf8'));
    assert.equal(manifest.status, 'completed'); assert.equal(manifest.outputs[0].saveStatus, 'saved');
  }
});

test('backup/restore cannot overlap cancellation and pending external save finalization', async t => {
  let generated = false, release, entered; const started = new Promise(resolve => { entered = resolve; });
  const x = setup(t, { generate: async () => { generated = true; return { images: [{ bytes: PNG }] }; } }, {
    validateOutputDirectory: async () => { if (generated) { generated = false; entered(); await new Promise(resolve => { release = resolve; }); } return true; },
    backupData: async () => { throw new Error('must not reach backup'); },
    restoreData: async () => { throw new Error('must not reach restore'); },
  });
  const input = await x.ready(2); const run = await x.invoke('batch.start', { ...input, requestId: 'save-lock' }); await started;
  try {
    await x.invoke('batch.cancel', { runId: run.id });
    await assert.rejects(() => x.invoke('settings.backup'), /操作|任务/);
    await assert.rejects(() => x.invoke('settings.restore'), /操作|任务/);
  } finally { release(); }
  await x.idle(); assert.equal(runState(x, run).status, 'cancelled'); assert.equal(runState(x, run).outputs[0].saveStatus, 'saved');
});

test('directory picker cancel and open output use only controlled IDs', async t => {
  let seen; const x = setup(t, {}, { openOutputDirectory: async input => { seen = input; return { opened: true }; } });
  const input = await x.ready(1); const run = await x.invoke('batch.start', { ...input, requestId: 'open' }); await x.idle();
  const output = runState(x, run).outputs[0];
  assert.equal((await x.invoke('batch.openOutputDirectory', { outputId: output.id, directory: 'untrusted' })).opened, true);
  assert.deepEqual(seen, { outputId: output.id });
  const y = setup(t, {}, { pickOutputDirectory: async () => ({ canceled: true }) });
  assert.deepEqual(await y.invoke('batch.pickDirectory'), { canceled: true });
});

test('service-generated batch records roundtrip backup with attempts and deleted gallery history', async t => {
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  const x = setup(t); const input = await x.ready(); const run = await x.invoke('batch.start', { ...input, requestId: 'real-backup' }); await x.idle();
  const reuse = await x.invoke('batch.start', { ...input, requestId: 'real-reuse', itemIds: ['item-1'] }); await x.idle();
  const asset = runState(x, reuse).outputs[0].assetId; x.invoke('asset.delete', { id: asset });
  const destination = path.join(x.outputDirectory, 'backup'); await createBackup({ store: x.store(), destination });
  const y = setup(t); await restoreBackup({ store: y.store(), source: destination }); y.reopen();
  assert.equal(runState(y, run).status, 'completed'); assert.equal(runState(y, run).outputNeedsSelection, true); assert.equal(y.calls.length, 0);
  assert.equal(runState(y, reuse).outputs[0].assetId, asset);
});

test('cancel and skip decisions reach the persisted manifest without another image request', async t => {
  const x = setup(t); const input = await x.ready(2); const run = await x.invoke('batch.start', { ...input, batchSize: 1, requestId: 'cancel-paused' }); await x.idle();
  const output = runState(x, run).outputs[0]; await x.invoke('batch.cancel', { runId: run.id }); await x.idle();
  const manifest = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(output.actualPath)), 'generation-manifest.json'), 'utf8'));
  assert.equal(manifest.status, 'cancelled'); assert.equal(manifest.items[1].status, 'skipped'); assert.equal(x.calls.length, 1);
  const y = setup(t, { generate: async () => { throw Object.assign(new Error('no'), { uncertain: false }); } });
  const yi = await y.ready(1); const failed = await y.invoke('batch.start', { ...yi, requestId: 'skip-failed' }); await y.idle();
  await y.invoke('batch.skip', { runId: failed.id, itemId: 'item-1' }); await y.idle();
  const root = fs.readdirSync(y.outputDirectory, { withFileTypes: true }).find(entry => entry.isDirectory()).name;
  const skipped = JSON.parse(fs.readFileSync(path.join(y.outputDirectory, root, 'generation-manifest.json'), 'utf8'));
  assert.equal(skipped.items[0].status, 'skipped'); assert.equal(skipped.outputs[0].resolution.action, 'skip');
});

test('restart between successful generation and scheduler settlement requires save only, never another generation', async t => {
  const x = setup(t); const input = await x.ready(1); const run = await x.invoke('batch.start', { ...input, requestId: 'settlement-crash' }); await x.idle();
  const saved = runState(x, run), output = saved.outputs[0];
  x.store().put('batchRuns', { ...x.store().get('batchRuns', run.id), status: 'running', items: saved.items.map(item => ({ ...item, status: 'queued' })) });
  x.store().put('batchOutputs', { ...output, generationStatus: 'queued', saveStatus: 'pending', assetId: null, actualPath: null });
  x.reopen(); const restored = runState(x, run);
  assert.equal(restored.status, 'paused'); assert.equal(restored.items[0].status, 'succeeded');
  assert.equal(restored.outputs[0].assetId, output.assetId); assert.equal(restored.outputs[0].saveStatus, 'failed'); assert.equal(x.calls.length, 1);
  await x.invoke('batch.pickDirectory', { runId: run.id }); await x.invoke('batch.retrySave', { outputId: output.id }); await x.idle();
  assert.equal(x.calls.length, 1); assert.equal(runState(x, run).status, 'completed');
});

for (const reuse of [false, true]) test(`review R3-1 restart with succeeded pending ${reuse ? 'reused' : 'generated'} output requires copy only`, async t => {
  const x = setup(t); const input = await x.ready(1);
  let run = await x.invoke('batch.start', { ...input, requestId: 'pending-original' }); await x.idle();
  if (reuse) { run = await x.invoke('batch.start', { ...input, itemIds: ['item-1'], requestId: 'pending-reuse' }); await x.idle(); }
  const before = runState(x, run), output = before.outputs[0], tasks = x.invoke('state.get').tasks;
  // Replay the persisted checkpoint after settlement, before save marks saving.
  // Only this fixture's external copy is removed; its real gallery asset remains.
  fs.unlinkSync(output.actualPath);
  x.store().put('batchRuns', { ...x.store().get('batchRuns', run.id), status: 'running' });
  x.store().put('batchOutputs', { ...output, saveStatus: 'pending', actualPath: null, plannedPath: null, sha256: null });
  x.reopen();
  const restored = runState(x, run);
  assert.equal(restored.status, 'paused'); assert.equal(restored.items[0].status, 'succeeded');
  assert.equal(restored.outputs[0].saveStatus, 'failed'); assert.equal(restored.outputs[0].assetId, output.assetId);
  await x.invoke('batch.pickDirectory', { runId: run.id });
  await assert.rejects(() => x.invoke('batch.resume', { runId: run.id }), /保存/);
  assert.equal(x.calls.length, 1); assert.deepEqual(x.invoke('state.get').tasks, tasks);
  await x.invoke('batch.retrySave', { outputId: output.id }); await x.idle();
  const saved = runState(x, run);
  assert.equal(saved.status, 'completed'); assert.equal(saved.outputs[0].saveStatus, 'saved');
  assert.deepEqual(fs.readFileSync(saved.outputs[0].actualPath), PNG);
  assert.equal(saved.completedSinceResume, before.completedSinceResume);
  assert.equal(x.calls.length, 1); assert.deepEqual(x.invoke('state.get').tasks, tasks);
});

for (const saveStatus of ['pending', 'saving', 'failed']) test(`review R3-1 current ${saveStatus} output blocks resume and completion after skip`, async t => {
  const x = setup(t); const input = await x.ready(2);
  const run = await x.invoke('batch.start', { ...input, batchSize: 1, requestId: 'unsaved-' + saveStatus }); await x.idle();
  const output = runState(x, run).outputs[0];
  fs.unlinkSync(output.actualPath);
  x.store().put('batchOutputs', { ...output, saveStatus, actualPath: null, plannedPath: null, sha256: null });
  await assert.rejects(() => x.invoke('batch.resume', { runId: run.id }), /保存/);
  await x.invoke('batch.skip', { runId: run.id, itemId: 'item-2' }); await x.idle();
  const waiting = runState(x, run);
  assert.equal(waiting.status, 'paused'); assert.equal(waiting.items[1].status, 'skipped');
  const manifestPath = path.join(path.dirname(path.dirname(output.actualPath)), 'generation-manifest.json');
  assert.equal(JSON.parse(fs.readFileSync(manifestPath, 'utf8')).status, 'paused');
  assert.equal(x.calls.length, 1);
  await x.invoke('batch.retrySave', { outputId: output.id }); await x.idle();
  assert.equal(runState(x, run).status, 'completed'); assert.equal(x.calls.length, 1);
});

for (const skipRemaining of [false, true]) test(`review R3-2 failed linked output blocks ${skipRemaining ? 'completion after skip' : 'resume'} until retrySave`, async t => {
  let failSave = false, validations = 0, calls = 0;
  const x = setup(t, { generate: async () => {
    if (++calls === 1) throw new Error('fake upstream timeout');
    return { images: [{ bytes: PNG }], usage: { total_tokens: 3 } };
  } }, { validateOutputDirectory: async () => !failSave || ++validations !== 2 });
  const input = await x.ready(2);
  const run = await x.invoke('batch.start', { ...input, requestId: 'link-save-gate' }); await x.idle();
  const [asset] = await x.invoke('asset.import'); failSave = true;
  await x.invoke('batch.resolveUncertain', { runId: run.id, itemId: 'item-1', action: 'link', assetId: asset.id });
  failSave = false;
  const linked = runState(x, run), output = linked.outputs.find(o => o.id === linked.items[0].outputId);
  assert.equal(output.generationStatus, 'succeeded'); assert.equal(output.saveStatus, 'failed'); assert.equal(output.resolution.action, 'link');
  const tasks = x.invoke('state.get').tasks;
  if (skipRemaining) await x.invoke('batch.skip', { runId: run.id, itemId: 'item-2' });
  else await assert.rejects(() => x.invoke('batch.resume', { runId: run.id }), /保存/);
  assert.equal(runState(x, run).status, 'paused'); assert.equal(calls, 1);
  await x.invoke('batch.retrySave', { outputId: output.id }); await x.idle();
  assert.equal(runState(x, run).outputs.find(o => o.id === output.id).saveStatus, 'saved');
  assert.deepEqual(x.invoke('state.get').tasks, tasks); assert.equal(calls, 1);
  if (!skipRemaining) { await x.invoke('batch.resume', { runId: run.id }); await x.idle(); }
  assert.equal(runState(x, run).status, 'completed'); assert.equal(calls, skipRemaining ? 1 : 2);
});

test('review R3 current saved attempt ignores resolved historical failure and skipped items need no output', async t => {
  let calls = 0;
  const x = setup(t, { generate: async () => {
    if (++calls === 1) throw new Error('fake upstream timeout');
    return { images: [{ bytes: PNG }] };
  } });
  const input = await x.ready(3), run = await x.invoke('batch.start', { ...input, batchSize: 1, requestId: 'history-gate' }); await x.idle();
  const [asset] = await x.invoke('asset.import');
  await x.invoke('batch.resolveUncertain', { runId: run.id, itemId: 'item-1', action: 'link', assetId: asset.id });
  const linked = runState(x, run), historical = linked.outputs.find(o => o.id !== linked.items[0].outputId);
  // Restored history may retain failed saves from superseded attempts. Its
  // resolution and asset do not make it the current item's output again.
  x.store().put('batchOutputs', { ...historical, assetId: asset.id, saveStatus: 'failed' });
  x.reopen(); await x.invoke('batch.pickDirectory', { runId: run.id });
  await x.invoke('batch.resume', { runId: run.id }); await x.idle();
  assert.equal(calls, 2); assert.equal(runState(x, run).status, 'paused');
  await x.invoke('batch.skip', { runId: run.id, itemId: 'item-3' });
  const done = runState(x, run);
  assert.equal(done.status, 'completed'); assert.equal(done.items[2].outputId, null);
  assert.equal(done.outputs.find(o => o.id === historical.id).saveStatus, 'failed');
  assert.equal(done.outputs.find(o => o.id === done.items[0].outputId).saveStatus, 'saved');
  assert.equal(x.invoke('state.get').tasks.length, 2);
});

test('restart and restore never dispatch, preserve queued as failed, invalidate all historic output authorizations', async t => {
  let invalidated = 0;
  const x = setup(t, {}, { restoreData: async () => ({ restored: true }), invalidateOutputAuthorizations: () => { invalidated++; } });
  const input = await x.ready(); const run = await x.invoke('batch.start', { ...input, requestId: 'recovery' }); await x.idle();
  const first = runState(x, run).outputs[0]; const task = x.store().get('tasks', first.taskId);
  x.store().put('tasks', { ...task, status: 'queued' });
  const interrupted = x.store().get('batchRuns', run.id);
  x.store().put('batchRuns', { ...interrupted, status: 'running', items: interrupted.items.map((item, index) => index === 0 ? { ...item, status: 'queued' } : item) });
  x.store().put('batchOutputs', { ...first, saveStatus: 'saving', generationStatus: 'queued' });
  x.reopen();
  const recovered = runState(x, run); assert.equal(recovered.status, 'paused'); assert.equal(recovered.outputNeedsSelection, true); assert.equal(recovered.items[0].status, 'failed'); assert.equal(recovered.outputs[0].saveStatus, 'failed');
  assert.equal(x.invoke('state.get').tasks[0].status, 'failed'); assert.equal(x.calls.length, 2);
  await x.invoke('settings.restore'); assert.equal(invalidated, 1); assert.equal(runState(x, run).outputNeedsSelection, true); assert.equal(x.calls.length, 2);
});
