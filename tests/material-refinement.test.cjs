'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const getProject = (x, id) => x.invoke('project.get', { id });
const send = (x, input, extra = {}) => x.invoke('project.material.chat', { ...input, requestId: crypto.randomUUID(), modelBindingId: x.chat.id, prompt: '只把花瓶改为蓝色', ...extra });
const apply = (x, input, task) => x.invoke('project.material.refinement.apply', { projectId: input.projectId, materialBatchId: input.materialBatchId, taskId: task.id });
const reply = (x, task) => x.store().get('messages', task.assistantMessageId);
async function ready(x, count = 2) {
  const runInput = await x.ready(count);
  x.invoke('model.save', { ...x.chat, vision: true });
  const run = await x.invoke('batch.start', { ...runInput, requestId: crypto.randomUUID() }); await x.idle();
  const p = getProject(x, runInput.projectId);
  const items = x.invoke('batch.results', { projectId: p.id, materialBatchId: p.activeBatchId }).items;
  return { ...runInput, materialBatchId: p.activeBatchId, itemId: items[0].itemId, outputId: items[0].currentOutputId, runId: run.id, items };
}
function rewriteBackup(destination, mutate) {
  const file = path.join(destination, 'data.json'); const value = JSON.parse(fs.readFileSync(file, 'utf8'));
  mutate(value.tables); const bytes = Buffer.from(JSON.stringify(value)); fs.writeFileSync(file, bytes);
  const manifestFile = path.join(destination, 'manifest.json'); const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.data.bytes = bytes.length; manifest.data.sha256 = crypto.createHash('sha256').update(bytes).digest('hex'); fs.writeFileSync(manifestFile, JSON.stringify(manifest));
}

// Catches using the current edited plan instead of the paid generation snapshot,
// leaking another item's conversation, or silently applying model suggestions.
test('refinement carries adopted image and actual prompt, persists two isolated turns, and never generates or edits plans', async t => {
  const requests = [];
  const x = setup(t, { chat: async request => { requests.push(request); return { text: JSON.stringify({ reply: `修改讨论${requests.length}`, finalPrompt: `完整新指令${requests.length}` }), usage: { total_tokens: 17 } }; } });
  let input = await ready(x);
  const original = input.items[0].currentOutput;
  const edited = x.invoke('plan.update', { projectId: input.projectId, materialBatchId: input.materialBatchId, itemId: input.itemId, changes: { finalPrompt: '尚未生成过的计划指令' } });
  input = { ...input, versionId: edited.id };
  const before = x.store().exportData();
  const first = send(x, input, { prompt: 'ITEM_ONE_ONLY' }); await x.idle();
  assert.equal(first.purpose, 'material-refine'); assert.equal(first.itemId, 'item-1');
  assert.equal(first.snapshot.refinement.basePrompt, original.snapshot.prompt);
  assert.equal(first.snapshot.refinement.outputId, original.id); assert.equal(first.snapshot.refinement.versionId, edited.id);
  const content = JSON.stringify(requests[0].messages);
  const imageContext = requests[0].messages.find(message => Array.isArray(message.content)).content[0].text;
  assert.equal(JSON.parse(imageContext.split('\n截图顺序')[0]).basePrompt, original.snapshot.prompt);
  assert.ok(content.includes('data:image/png;base64,')); assert.ok(!content.includes('尚未生成过的计划指令'));
  assert.equal(reply(x, first).content, '修改讨论1');
  assert.deepEqual(reply(x, first).refinement, { itemId: 'item-1', outputId: original.id, versionId: edited.id, finalPrompt: '完整新指令1' });
  const secondItem = send(x, input, { itemId: 'item-2', outputId: input.items[1].currentOutputId, prompt: 'ITEM_TWO_ONLY' }); await x.idle();
  assert.ok(!JSON.stringify(requests[1].messages).includes('ITEM_ONE_ONLY'));
  for (const table of ['projects', 'planVersions', 'assets', 'batchRuns', 'batchOutputs']) assert.deepEqual(x.store().list(table), before.tables[table]);
  x.reopen();
  const reopened = x.store().exportData(); // Restart intentionally clears external-directory authorizations.
  const second = send(x, input, { prompt: '继续修改第一项' }); await x.idle();
  const history = JSON.stringify(requests[2].messages);
  assert.ok(history.includes('ITEM_ONE_ONLY')); assert.ok(history.includes('完整新指令1')); assert.ok(!history.includes('ITEM_TWO_ONLY'));
  for (const task of [first, secondItem, second]) for (const messageId of [task.userMessageId, task.assistantMessageId]) assert.equal(x.store().get('messages', messageId).refinementItemId, task.itemId);
  for (const table of ['projects', 'planVersions', 'assets', 'batchRuns', 'batchOutputs']) assert.deepEqual(x.store().list(table), reopened.tables[table]);
  x.invoke('project.chat', { projectId: input.projectId, materialBatchId: input.materialBatchId, requestId: 'ordinary-chat', modelBindingId: x.chat.id, prompt: '普通清单讨论' }); await x.idle();
  assert.ok(!JSON.stringify(requests[3].messages).includes('ITEM_ONE_ONLY'));
  assert.ok(!JSON.stringify(requests[3].messages).includes('完整新指令'));
});

test('apply changes only the chosen item in the current confirmed document and is idempotent without replacing adopted outputs', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '蓝色建议', finalPrompt: '蓝色花瓶，保留构图与柔和光线' }) }) });
  const input = await ready(x), before = x.store().exportData();
  const task = send(x, input); await x.idle();
  const version = apply(x, input, task);
  assert.ok(version.confirmedAt); assert.equal(version.materialBatchId, input.materialBatchId);
  assert.equal(version.items[0].finalPrompt, '蓝色花瓶，保留构图与柔和光线');
  const base = before.tables.planVersions.find(v => v.id === input.versionId);
  assert.deepEqual({ ...version.items[0], finalPrompt: base.items[0].finalPrompt }, base.items[0]);
  assert.deepEqual(version.items[1], base.items[1]); assert.equal(version.commonRequirements, base.commonRequirements);
  assert.equal(version.version, base.version); assert.equal(version.supersedes, base.id);
  assert.deepEqual(x.invoke('plan.list', { projectId: input.projectId, materialBatchId: input.materialBatchId }), [version]);
  assert.deepEqual(x.store().get('planVersions', base.id), { ...base, supersededBy: version.id, supersededAt: version.confirmedAt });
  assert.equal(apply(x, input, task).id, version.id); assert.equal(x.store().list('planVersions').length, 2);
  const p = getProject(x, input.projectId), old = before.tables.projects[0];
  assert.equal(p.materialBatches.length, 1); assert.equal(p.confirmedVersionId, version.id);
  assert.deepEqual(p.materials, old.materials); assert.deepEqual(p.resultSelections, old.resultSelections);
  for (const table of ['assets', 'batchRuns', 'batchOutputs']) assert.deepEqual(x.store().list(table), before.tables[table]);
  x.invoke('plan.confirm', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: version.id, modelBindingId: x.image.id });
  const run = await x.invoke('batch.start', { ...input, requestId: 'refined-single-run', versionId: version.id, itemIds: [input.itemId], force: true }); await x.idle();
  assert.equal(run.items.length, 1); assert.equal(run.items[0].finalPrompt, version.items[0].finalPrompt);
  assert.equal(apply(x, input, task).id, version.id); // Lost generation receipt after confirmation remains an idempotent retry.
  assert.equal(x.invoke('batch.results', { ...input, versionId: version.id }).items[1].currentOutputId, input.items[1].currentOutputId);
});

test('manual reviewed prompt edits are scoped, atomic and replayable without a visible version or history rewrite', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '建议', finalPrompt: 'AI 蓝色' }) }) });
  const input = await ready(x), { projectId, materialBatchId, versionId, itemId } = input;
  const scope = { projectId, materialBatchId, versionId }, ids = [itemId];
  const start = { ...input, itemIds: ids, forceItemIds: ids };
  const original = x.store().get('planVersions', versionId), originalRun = x.store().get('batchRuns', input.runId);
  const task = send(x, input); await x.idle();
  await x.invoke('batch.start', { ...start, requestId: 'ai-before-manual', refinementTaskId: task.id }); await x.idle();
  const aiRedo = await x.invoke('batch.start', { ...start, requestId: 'ai-redo' }); await x.idle();
  assert.equal(aiRedo.items[0].finalPrompt, 'AI 蓝色');
  const row = { itemId, basePrompt: 'AI 蓝色', finalPrompt: '手动改成绿色' };
  const edit = { ...start, manualPrompts: [row] };
  const before = x.store().exportData(), calls = x.calls.length;
  await assert.rejects(x.invoke('batch.start', { ...edit, requestId: 'no-review' }), /审阅/);
  await assert.rejects(x.invoke('batch.review', { ...edit, forceItemIds: [] }), /审阅/);
  await assert.rejects(x.invoke('batch.review', { ...edit, manualPrompts: [{ ...row, itemId: 'item-2' }] }), /范围/);
  await assert.rejects(x.invoke('batch.review', { ...edit, manualPrompts: [{ ...row, basePrompt: 'old' }] }), /已变化/);
  await assert.rejects(x.invoke('batch.review', { ...edit, refinementTaskId: task.id }), /审阅/);
  const preview = await x.invoke('batch.review', edit);
  assert.equal(preview.requestCount, 1); assert.equal(preview.items[0].finalPrompt, row.finalPrompt);
  const approved = { ...edit, previewKey: preview.previewKey, requestId: 'manual-reviewed' };
  await assert.rejects(x.invoke('batch.start', { ...approved, manualPrompts: [{ ...row, finalPrompt: 'stale' }] }), /预览/);
  assert.deepEqual(x.store().exportData(), before); assert.equal(x.calls.length, calls);
  const run = await x.invoke('batch.start', approved); await x.idle();
  assert.equal((await x.invoke('batch.start', { ...approved, requestId: 'duplicate' })).id, run.id);
  assert.equal(x.calls.length, calls + 1); assert.equal(x.calls.at(-1).prompt, row.finalPrompt);
  assert.equal(run.planVersionId, versionId); assert.equal(run.planVersion, 1); assert.equal(run.items.length, 1);
  const out = x.store().list('batchOutputs').find(output => output.runId === run.id);
  const root = path.dirname(path.dirname(out.actualPath));
  assert.match(fs.readFileSync(path.join(root, '图片指令文档-v1.md'), 'utf8'), /手动改成绿色/);
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'generation-manifest.json'), 'utf8'));
  assert.equal(manifest.contentChecksum, original.contentChecksum); assert.match(manifest.executionChecksum, /^[a-f0-9]{64}$/);
  assert.deepEqual(x.store().get('planVersions', versionId), original); assert.deepEqual(x.store().get('batchRuns', input.runId), originalRun);
  const results = x.invoke('batch.results', scope).items;
  assert.equal(results[0].instruction.finalPrompt, row.finalPrompt); assert.equal(results[0].currentOutputId, input.outputId);
  assert.deepEqual(results[1], input.items[1]); assert.deepEqual(x.invoke('plan.list', scope), [original]);
  const redraw = await x.invoke('batch.start', { ...start, requestId: 'redraw-manual' }); await x.idle();
  assert.equal(redraw.items[0].finalPrompt, row.finalPrompt);
  const next = { ...start, manualPrompts: [{ ...row, basePrompt: row.finalPrompt, finalPrompt: '第二次手动编辑' }] };
  const nextReview = await x.invoke('batch.review', next);
  const last = await x.invoke('batch.start', { ...next, requestId: 'manual-again', previewKey: nextReview.previewKey }); await x.idle();
  const redo = await x.invoke('batch.redo', { runId: run.id, itemId, requestId: 'historical-manual' }); await x.idle();
  assert.equal(redo.items[0].finalPrompt, row.finalPrompt);
  const destination = path.join(x.outputDirectory, 'manual-edit-backup');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(x.invoke('batch.results', scope).items[0].instruction.finalPrompt, '第二次手动编辑');
  assert.equal(x.store().get('batchRuns', redraw.id).items[0].finalPrompt, row.finalPrompt);
  for (const [index, mutation] of [
    tables => { tables.projects[0].materialBatches[0].instructionOverrides[0].sourceRunId = run.id; },
    tables => { tables.batchRuns.find(r => r.id === last.id).items[0].finalPrompt = 'forged'; },
    tables => { tables.batchRuns.find(r => r.id === run.id).reviewedPreviewKey = ''; },
    tables => { tables.batchRuns.find(r => r.id === redraw.id).items[0].promptSource.sourceRunId = last.id; },
  ].entries()) {
    const tampered = path.join(x.outputDirectory, 'manual-forged-' + index);
    fs.cpSync(destination, tampered, { recursive: true }); rewriteBackup(tampered, mutation);
    await assert.rejects(restoreBackup({ store: x.store(), source: tampered }), /备份/);
  }
});

test('generating a refinement suggestion keeps the original version and stores its prompt only in the new image request', async t => {
  const prompt = '蓝色花瓶，保留构图与柔和光线';
  const x = setup(t, {
    chat: async () => ({ text: JSON.stringify({ reply: '蓝色建议', finalPrompt: prompt }) }),
    generate: async request => {
      if (request.prompt === prompt) throw Object.assign(new Error('controlled unknown outcome'), { uncertain: true, safe: true });
      return { images: [{ bytes: PNG }] };
    },
  });
  const input = await ready(x), original = input.items[0].currentOutput;
  const materialBatchId = getProject(x, input.projectId).activeBatchId;
  input.materialBatchId = materialBatchId;
  const task = send(x, input); await x.idle();
  const oneItemPayload = { ...input, itemIds: [input.itemId], forceItemIds: [input.itemId], refinementTaskId: task.id };
  await assert.rejects(x.invoke('batch.prepare', { ...oneItemPayload, itemIds: ['item-2'], forceItemIds: ['item-2'] }), /单张图片/);
  const preview = await x.invoke('batch.prepare', oneItemPayload);
  assert.equal(preview.versionId, input.versionId);
  assert.equal(preview.items.find(row => row.itemId === input.itemId).finalPrompt, prompt);
  const versionsBefore = x.store().list('planVersions'), versionChecksum = x.store().get('planVersions', input.versionId).contentChecksum;
  const run = await x.invoke('batch.start', { ...oneItemPayload, requestId: 'refinement-one-off' });
  await x.idle();
  const savedRun = x.store().get('batchRuns', run.id);
  assert.equal(savedRun.planVersionId, input.versionId);
  assert.equal(savedRun.refinementTaskId, task.id);
  assert.equal(savedRun.items[0].finalPrompt, prompt);
  assert.equal(savedRun.modelSnapshot.modelId, x.image.modelId);
  assert.equal(savedRun.items[0].status, 'uncertain');
  assert.equal(x.store().list('planVersions').length, versionsBefore.length);
  assert.equal(x.store().get('planVersions', input.versionId).contentChecksum, versionChecksum);
  assert.equal(x.store().get('planVersions', input.versionId).items[0].finalPrompt, original.snapshot.prompt);
  assert.ok(x.store().get('batchOutputs', original.id));
  assert.equal(x.store().get('batchOutputs', original.id).id, original.id);
  const storedBatch = x.store().get('projects', input.projectId).materialBatches.find(row => row.id === input.materialBatchId);
  const overrides = storedBatch.instructionOverrides || [];
  const storedOverride = overrides.find(row => row.versionId === input.versionId && row.itemId === input.itemId);
  assert.deepEqual({ versionId: storedOverride.versionId, itemId: storedOverride.itemId, finalPrompt: storedOverride.finalPrompt, sourceTaskId: storedOverride.sourceTaskId },
    { versionId: input.versionId, itemId: input.itemId, finalPrompt: prompt, sourceTaskId: task.id });
  assert.equal(storedBatch.instructionOverrides.length, 1);
  const results = x.invoke('batch.results', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: input.versionId });
  assert.equal(results.items.find(row => row.itemId === input.itemId).instruction.finalPrompt, prompt);
  assert.equal(results.items.find(row => row.itemId === 'item-2').instruction.finalPrompt, versionsBefore[0].items[1].finalPrompt);
  const updatedAt = storedOverride.updatedAt;
  const runCountBefore = x.store().list('batchRuns').length;
  await assert.rejects(x.invoke('batch.start', { ...oneItemPayload, requestId: 'refinement-blocked-by-uncertain' }), /核对/);
  assert.equal(x.store().get('projects', input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].updatedAt, updatedAt);
  assert.equal(x.store().list('batchRuns').length, runCountBefore);
  x.reopen();
  assert.equal(x.store().get('projects', input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].finalPrompt, prompt);
  assert.equal(x.store().get('batchRuns', run.id).items[0].finalPrompt, prompt);
});

test('an applied suggestion cannot rewind a subsequent draft or supersede a newer discussion', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '建议', finalPrompt: '已应用建议' }) }) }), input = await ready(x);
  const task = send(x, input); await x.idle(); const version = apply(x, input, task);
  x.invoke('plan.confirm', { ...input, versionId: version.id, modelBindingId: x.image.id });
  assert.equal(apply(x, input, task).id, version.id);
  const newer = x.invoke('plan.update', { projectId: input.projectId, materialBatchId: input.materialBatchId, itemId: 'item-2', changes: { finalPrompt: '必须保留的另项新修改' } });
  assert.throws(() => apply(x, input, task), /过期|版本|草稿/);
  assert.equal(getProject(x, input.projectId).draftVersionId, newer.id);
  const next = send(x, { ...input, versionId: newer.id }); await x.idle(); const nextVersion = apply(x, input, next);
  send(x, { ...input, versionId: nextVersion.id }); await x.idle();
  assert.throws(() => apply(x, input, next), /最新|过期|后续/);
});

test('request IDs are idempotent within an item and reject cross-item, version, list, project and purpose conflicts', async t => {
  let requests = 0;
  const x = setup(t, { chat: async () => { requests++; return { text: JSON.stringify({ reply: '建议', finalPrompt: '完整指令' }) }; } });
  const input = await ready(x), first = send(x, input, { requestId: 'same-request' });
  assert.equal(send(x, input, { requestId: 'same-request' }).id, first.id); await x.idle();
  assert.equal(send(x, input, { requestId: 'same-request' }).id, first.id); assert.equal(requests, 1);
  assert.throws(() => x.invoke('task.submit', { requestId: 'same-request', conversationId: first.conversationId, providerId: x.chat.providerId, modelBindingId: x.chat.id, kind: 'chat', prompt: '普通对话' }), /请求标识/);
  for (const extra of [{ itemId: 'item-2', outputId: input.items[1].currentOutputId }, { versionId: 'foreign-version' }, { outputId: input.items[1].currentOutputId }]) {
    assert.throws(() => send(x, input, { requestId: 'same-request', ...extra }), /请求标识/);
  }
  const p = x.invoke('project.batch.create', { projectId: input.projectId, materialBatchId: input.materialBatchId, requestId: 'other-list' });
  assert.throws(() => send(x, input, { requestId: 'same-request', materialBatchId: p.activeBatchId }), /请求标识/);
  assert.throws(() => send(x, input, { requestId: 'same-request', projectId: x.project().id }), /请求标识/);
  assert.throws(() => send(x, input, { requestId: x.store().list('tasks')[0].requestId }), /请求标识/);
});

test('missing vision, missing originals and foreign output associations are rejected before creating paid tasks', async t => {
  const x = setup(t), input = await ready(x), count = x.store().list('tasks').length;
  x.invoke('model.save', { ...x.chat, vision: false });
  assert.throws(() => send(x, input), /图片理解|视觉/);
  x.invoke('model.save', { ...x.chat, vision: true });
  assert.throws(() => send(x, input, { outputId: input.items[1].currentOutputId }), /原图|采用|输出/);
  assert.throws(() => send(x, input, { itemId: 'missing' }), /素材|条目/);
  x.invoke('asset.delete', { id: input.items[0].currentAssetId });
  assert.throws(() => send(x, input), /原图|丢失|文件/);
  assert.equal(x.store().list('tasks').length, count);
});

test('latest non-candidate replies prevent falling back to an older prompt and remain readable', async t => {
  let next = JSON.stringify({ reply: '有效建议', finalPrompt: '旧建议不可误用' });
  const x = setup(t, { chat: async () => ({ text: next }) }), input = await ready(x);
  const good = send(x, input); await x.idle();
  for (const value of ['请说明蓝色的深浅', '{bad json', JSON.stringify({ reply: '缺少指令' }), JSON.stringify({ reply: '无效指令', finalPrompt: '' }), JSON.stringify({ reply: '错误类型', finalPrompt: 12 }), JSON.stringify({ reply: '超长指令', finalPrompt: 'x'.repeat(32001) })]) {
    next = value; const task = send(x, input); await x.idle();
    const message = reply(x, task); assert.ok(message.content.length > 0); assert.equal(message.refinement, undefined);
    assert.throws(() => apply(x, input, task), /建议|指令|候选/);
    assert.throws(() => apply(x, input, good), /最新|过期|后续/);
  }
  assert.equal(x.store().list('planVersions').length, 1);
});

test('failed or cancelled partial streams never expose an applicable candidate or enter subsequent history', async t => {
  let mode = 'failed'; const requests = [];
  const x = setup(t, { chat: async request => {
    requests.push(request);
    if (mode === 'ok') return { text: JSON.stringify({ reply: '新建议', finalPrompt: '有效新指令' }) };
    request.onDelta('{"reply":"PARTIAL_ONLY","finalPrompt":"incomplete');
    if (mode === 'cancel') await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }));
    throw Object.assign(new Error('上游失败'), { safe: true, uncertain: false });
  } });
  const input = await ready(x), failed = send(x, input, { prompt: 'FAILED_ONLY' }); await x.idle();
  assert.equal(x.store().get('tasks', failed.id).status, 'failed'); assert.equal(reply(x, failed).refinement, undefined);
  assert.ok(!reply(x, failed).content.startsWith('{')); assert.throws(() => apply(x, input, failed), /成功|完成/);
  mode = 'cancel'; const cancelled = send(x, input); await new Promise(resolve => setImmediate(resolve)); x.invoke('task.cancel', { id: cancelled.id }); await x.idle();
  assert.equal(x.store().get('tasks', cancelled.id).status, 'uncertain'); assert.equal(reply(x, cancelled).refinement, undefined);
  mode = 'ok'; send(x, input); await x.idle();
  assert.ok(!JSON.stringify(requests.at(-1).messages).includes('FAILED_ONLY'));
  assert.ok(!JSON.stringify(requests.at(-1).messages).includes('PARTIAL_ONLY'));
});

test('apply rejects stale versions, changed adopted outputs, archives and deleted functions', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '建议', finalPrompt: '完整新指令' }) }) }), input = await ready(x);
  const first = send(x, input); await x.idle();
  const updated = x.invoke('plan.update', { projectId: input.projectId, itemId: input.itemId, changes: { finalPrompt: '手动编辑' } });
  assert.throws(() => apply(x, input, first), /过期|版本|草稿/);
  const nextInput = { ...input, versionId: updated.id }, next = send(x, nextInput); await x.idle();
  await x.invoke('batch.redo', { runId: input.runId, itemId: input.itemId, requestId: 'new-output' }); await x.idle();
  const candidateOutput = x.invoke('batch.results', input).items[0].candidates[0];
  x.invoke('batch.output.choose', { ...input, outputId: candidateOutput.id, action: 'adopt' });
  assert.throws(() => apply(x, nextInput, next), /原图|采用|过期/);
  const freshInput = { ...nextInput, outputId: candidateOutput.id }, fresh = send(x, freshInput); await x.idle();
  x.invoke('project.archive', { id: input.projectId }); assert.throws(() => apply(x, freshInput, fresh), /归档/);
  x.invoke('project.restore', { id: input.projectId });
  x.invoke('project.batch.delete', { projectId: input.projectId, batchId: input.materialBatchId, confirm: true });
  assert.equal(apply(x, freshInput, fresh).materialBatchId, input.materialBatchId);
  send(x, { ...freshInput, versionId: getProject(x, input.projectId).draftVersionId }); await x.idle();
  const owner = getProject(x, input.projectId).materialBatches.find(batch => batch.id === input.materialBatchId).functionBatchId;
  x.invoke('project.functionBatch.delete', { projectId: input.projectId, functionBatchId: owner, confirm: true });
  assert.throws(() => apply(x, freshInput, fresh), /删除/); assert.throws(() => send(x, freshInput), /删除/);
});

test('async expiry suppresses the returned candidate and another function remains usable', async t => {
  let release;
  const x = setup(t, { chat: async request => new Promise(resolve => { release = () => resolve({ text: JSON.stringify({ reply: '完成建议', finalPrompt: '过期指令' }) }); request.signal.addEventListener('abort', release, { once: true }); }) });
  const input = await ready(x), task = send(x, input); await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => x.invoke('project.batch.delete', { projectId: input.projectId, batchId: input.materialBatchId, confirm: true }), /活动|请求/);
  x.invoke('plan.update', { projectId: input.projectId, materialBatchId: input.materialBatchId, itemId: input.itemId, changes: { finalPrompt: '并发修改' } });
  const other = x.invoke('project.functionBatch.create', { projectId: input.projectId, requestId: 'independent-function' });
  x.invoke('project.update', { id: input.projectId, materialBatchId: other.activeBatchId, expectedCount: 2 });
  const otherVersion = x.apply(input.projectId, candidate()); assert.equal(otherVersion.materialBatchId, other.activeBatchId);
  release(); await x.idle();
  assert.equal(reply(x, task).refinement, undefined); assert.match(reply(x, task).content, /过期|变化|版本/);
  assert.equal(getProject(x, input.projectId).activeFunctionBatchId, other.activeFunctionBatchId);
});

test('refinement of a reused output isolates the target item and survives deletion of the source list and backup', async t => {
  const requests = [];
  const x = setup(t, { chat: async request => { requests.push(request); return { text: JSON.stringify({ reply: '复用图修改建议', finalPrompt: '只修改目标清单的花瓶颜色' }) }; } });
  const source = await ready(x);
  send(x, source, { prompt: 'SOURCE_LIST_ONLY' }); await x.idle();
  const project = x.invoke('project.batch.create', { projectId: source.projectId, requestId: 'refine-reuse-list' });
  const version = x.apply(source.projectId, candidate());
  const target = { ...source, materialBatchId: project.activeBatchId, versionId: version.id, itemId: 'detail' };
  x.invoke('project.material.reuse', { ...target, sourceOutputId: source.outputId });
  const originalVersion = x.store().get('planVersions', source.versionId);
  x.invoke('project.batch.delete', { projectId: source.projectId, batchId: source.materialBatchId, confirm: true });
  const task = send(x, target, { prompt: 'TARGET_LIST_ONLY' }); await x.idle();
  assert.equal(task.snapshot.refinement.basePrompt, source.items[0].currentOutput.snapshot.prompt);
  assert.ok(!JSON.stringify(requests.at(-1).messages).includes('SOURCE_LIST_ONLY'));
  const draft = apply(x, target, task);
  assert.deepEqual(draft.items[0], version.items[0]); assert.equal(draft.items[1].finalPrompt, '只修改目标清单的花瓶颜色');
  assert.deepEqual(x.store().get('planVersions', source.versionId), originalVersion);
  const destination = path.join(x.outputDirectory, 'refinement-reuse');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination });
  assert.equal(apply(x, target, task).id, draft.id);
});

test('backup restores an applied refinement at v2 without reviving deleted v1', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '建议', finalPrompt: 'v2 上的新完整指令' }) }) });
  const input = await ready(x, 1), firstVersion = x.store().get('planVersions', input.versionId);
  const secondVersion = x.invoke('plan.update', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: firstVersion.id, commonRequirements: '第二个版本' });
  x.invoke('plan.confirm', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: secondVersion.id, modelBindingId: x.image.id });
  const run = await x.invoke('batch.start', { ...input, versionId: secondVersion.id, requestId: 'base-v2-image' }); await x.idle();
  const result = x.invoke('batch.results', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: secondVersion.id }).items[0];
  const scoped = { ...input, versionId: secondVersion.id, itemId: result.itemId, outputId: result.currentOutputId };
  x.invoke('plan.delete', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: firstVersion.id, confirm: true });
  const task = send(x, scoped); await x.idle();
  const applied = apply(x, scoped, task);
  assert.equal(applied.version, secondVersion.version);
  assert.ok(applied.version > firstVersion.version);
  const destination = path.join(x.outputDirectory, 'refinement-reused-lower-version');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(x.store().get('planVersions', applied.id).sourceTaskId, task.id);
  assert.equal(x.store().get('planVersions', applied.id).version, secondVersion.version);
  assert.equal(apply(x, scoped, task).id, applied.id);
});
test('backup roundtrips refinement discussion and apply links, rejecting forged relationships atomically', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '建议', finalPrompt: '备份完整指令' }) }) }), input = await ready(x);
  const otherTask = send(x, { ...input, itemId: 'item-2', outputId: input.items[1].currentOutputId }); await x.idle();
  const task = send(x, input); await x.idle(); const version = apply(x, input, task);
  const anotherVersion = x.invoke('plan.update', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: version.id, commonRequirements: '另一个版本' });
  x.invoke('project.batch.create', { projectId: input.projectId, materialBatchId: input.materialBatchId, requestId: 'override-other-batch' });
  const otherBatchVersion = x.apply(input.projectId);
  const foreignProject = x.project(), foreignVersion = x.apply(foreignProject.id);
  const project = x.store().get('projects', input.projectId), batch = project.materialBatches.find(row => row.id === input.materialBatchId);
  batch.instructionOverrides = [{ versionId: input.versionId, itemId: input.itemId, finalPrompt: '备份完整指令', sourceTaskId: task.id, updatedAt: '2026-12-11T00:00:00.000Z' }];
  x.store().put('projects', project);
  const destination = path.join(x.outputDirectory, 'refinement-good'); await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(reply(x, task).refinement.finalPrompt, '备份完整指令');
  assert.equal(x.store().get('projects', input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].finalPrompt, '备份完整指令');

  const legacy = path.join(x.outputDirectory, 'refinement-legacy-override');
  fs.cpSync(destination, legacy, { recursive: true });
  rewriteBackup(legacy, tables => {
    const row = tables.projects.find(row => row.id === input.projectId);
    delete row.instructionOverrides;
    for (const materialBatch of row.materialBatches) delete materialBatch.instructionOverrides;
  });
  await restoreBackup({ store: x.store(), source: legacy }); x.reopen();
  assert.deepEqual(x.store().get('projects', input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides, undefined);

  const mutations = [
    tables => { tables.tasks.find(row => row.id === task.id).itemId = 'item-2'; },
    tables => { tables.tasks.find(row => row.id === task.id).snapshot.refinement.outputId = input.items[1].currentOutputId; },
    tables => { tables.tasks.find(row => row.id === task.id).snapshot.refinement.versionId = 'absent'; },
    tables => { tables.tasks.find(row => row.id === task.id).snapshot.refinement.basePrompt = '伪造生成指令'; },
    tables => { tables.messages.find(row => row.id === task.assistantMessageId).refinementItemId = 'item-2'; },
    tables => { tables.messages.find(row => row.id === task.assistantMessageId).refinement.finalPrompt = '篡改已应用指令'; },
    tables => { tables.messages.find(row => row.id === task.assistantMessageId).refinement.outputId = input.items[1].currentOutputId; },
    tables => { delete tables.tasks.find(row => row.id === task.id).snapshot.refinement; },
    tables => { tables.planVersions.find(row => row.id === version.id).sourceTaskId = tables.tasks[0].id; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].itemId = 'absent-item'; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].versionId = anotherVersion.id; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].versionId = otherBatchVersion.id; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].versionId = foreignVersion.id; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].sourceTaskId = otherTask.id; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].finalPrompt = '伪造覆盖指令'; },
    tables => { const rows = tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides; rows.push({ ...rows[0] }); },
    tables => { delete tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].versionId; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].finalPrompt = ' '.repeat(32001); },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].finalPrompt = '   '; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].updatedAt = 0; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides[0].unexpected = true; },
    tables => { tables.projects.find(row => row.id === input.projectId).materialBatches.find(row => row.id === input.materialBatchId).instructionOverrides = null; },
  ];
  for (const [index, mutation] of mutations.entries()) {
    const tampered = path.join(x.outputDirectory, `refinement-tampered-${index}`);
    fs.cpSync(destination, tampered, { recursive: true }); rewriteBackup(tampered, mutation);
    const before = x.store().exportData();
    await assert.rejects(restoreBackup({ store: x.store(), source: tampered }), /备份|修改|关联|指令|覆盖/);
    assert.deepEqual(x.store().exportData(), before);
  }
});

test('only explicit current-item split instructions grant a bounded structural edit', () => {
  const { splitCount } = require('../core/material-split.cjs');
  const name = '头像品质圆框系列';
  for (const phrase of ['那你能直接拆成三个素材条目吗', '拆成３项', '直接把“头像品质圆框系列”拆成3张图', '请将这个素材拆分为3个独立条目']) {
    assert.equal(splitCount(phrase, name), 3, phrase);
  }
  for (const phrase of ['能不能拆成三个素材条目', '能拆成三个吗？', '先不要拆成三个素材条目', '把另一个系列拆成三个素材条目', '如果拆成3项，效果如何？', '“直接拆成3项”', '讨论一下拆成三张图', '拆成三个素材条目之前先问我', '就按这个生成']) {
    assert.equal(splitCount(phrase, name), 0, phrase);
  }
});

test('a split may name both current sync destinations, not another target, question or extra action', () => {
  const { splitCount } = require('../core/material-split.cjs');
  const name = '功法与武技图标内容系列', sync = '，并同步当前素材清单和指令文档';
  for (const phrase of [
    '直接拆成10个素材条目' + sync,
    '请将「' + name + '」直接拆分为 １０ 个独立素材条目，并同步更新当前的素材清单和当前的图片指令文档。',
    '直接拆成十个素材条目并同步至当前图片指令文档与素材清单！',
  ]) assert.equal(splitCount(phrase, name), 10, phrase);
  for (const phrase of [
    '先不要直接拆成10个素材条目' + sync, '把另一个系列拆成10个素材条目' + sync,
    '能拆成10个素材条目' + sync + '吗？', '如果直接拆成10个素材条目' + sync + '会怎样？',
    '能直接拆成10个素材条目' + sync + '吗？', '帮我拆成10个素材条目' + sync + '？',
    '直接拆成10个素材条目吗' + sync, '直接拆成10个素材条目，并同步当前素材清单和素材清单',
    '“直接拆成10个素材条目' + sync + '”', '直接拆成10个素材条目' + sync + '，并生成图片',
    '直接拆成10个素材条目，并同步另一份素材清单和指令文档', '直接拆成10个素材条目，但不要同步当前素材清单和指令文档',
    '直接拆成10个素材条目，并同步当前素材清单和指令文档v2', '直接拆成10个素材条目' + sync + '之前先问我',
  ]) assert.equal(splitCount(phrase, name), 0, phrase);
});

test('unsolicited, incomplete, duplicate or mis-scoped split replies do not apply or offer single image generation', async t => {
  const parts = ['甲', '乙', '丙'].map(name => ({ name, scene: '画面' + name, finalPrompt: '只画' + name }));
  let result;
  const x = setup(t, { chat: async () => ({ text: JSON.stringify(result) }) });
  const input = await ready(x), before = x.store().exportData().tables;
  for (const [prompt, splitItems, extra] of [
    ['直接拆成10个素材条目，并同步当前素材清单和指令文档', undefined, { reply: '可以拆分' }],
    ['直接拆成10个素材条目，并同步当前素材清单和指令文档', parts],
    ['看看是否可以拆', parts], ['直接拆成三项', parts.slice(1)], ['直接拆成三项', [parts[0], parts[0], parts[2]]],
    ['直接拆成三项', parts, { finalPrompt: '改动当前单图' }],
    ['直接拆成三项', [parts[0], parts[1], { ...parts[2], itemId: 'item-2' }]],
  ]) {
    result = { reply: '已处理', splitItems, ...extra };
    const task = send(x, input, { prompt }); await x.idle();
    const message = reply(x, task);
    assert.equal(message.refinement, undefined); assert.equal(message.materialSplit, undefined);
    if (prompt.includes('直接')) assert.match(message.content, /未拆分/);
    for (const table of ['projects', 'planVersions', 'batchOutputs', 'batchRuns', 'assets']) assert.deepEqual(x.store().list(table), before[table]);
  }
  assert.throws(() => send(x, input, { prompt: '直接拆成200项' }), /200 项/);
});

test('a late split cannot overwrite a newer handoff or inventory', async t => {
  let release, started;
  const gate = new Promise(done => { started = done; });
  const x = setup(t, { chat: async () => new Promise(resolve => { release = resolve; started(); }) });
  const input = await ready(x);
  const task = send(x, input, { prompt: '直接拆成两条素材' }); await gate;
  const { projectId, materialBatchId, versionId } = input;
  let newer;
  try {
    newer = x.invoke('plan.update', { projectId, materialBatchId, versionId, itemId: 'item-2', changes: { finalPrompt: '保留我的修改' } });
  } finally {
    release({ text: JSON.stringify({ reply: '准备好了', splitItems: ['A', 'B'].map(name => ({ name, scene: name, finalPrompt: '单独绘制' + name })) }) });
  }
  await x.idle();
  assert.match(reply(x, task).content, /未拆分/);
  assert.equal(getProject(x, input.projectId).draftVersionId, newer.id);
  assert.equal(x.store().list('planVersions').length, 2);
  assert.equal(x.store().list('batchRuns').length, 1);
});

for (const fixture of ['deleted model', 'missing provider', 'disabled model', 'changed sizes']) {
  test('confirmed split survives an unavailable historical image binding: ' + fixture, async t => {
    const parts = ['金黄头像框', '淡金头像框', '深紫头像框'].map(name => ({ name, scene: name, finalPrompt: '仅绘制' + name }));
    const requests = [];
    const x = setup(t, { chat: async request => { requests.push(request); return { text: JSON.stringify({ reply: '已整理', splitItems: parts }) }; } });
    const input = await ready(x), original = x.store().get('planVersions', input.versionId);
    const { projectId, materialBatchId } = input;
    const before = x.store().exportData().tables;
    const provider = x.invoke('provider.save', { id: 'replacement', name: 'New', baseUrl: 'https://replacement.example.com/v1', apiKey: 'test-only-key' });
    const chat = x.invoke('model.save', { providerId: provider.id, name: 'New chat', modelId: 'chat2', kind: 'chat', vision: true });
    if (fixture === 'deleted model') x.invoke('model.delete', { id: x.image.id });
    if (fixture === 'missing provider') x.store().delete('providers', x.provider.id);
    if (fixture === 'disabled model') x.invoke('model.save', { ...x.image, enabled: false });
    if (fixture === 'changed sizes') x.invoke('model.save', { ...x.image, sizes: ['1536x1024'] });
    const configs = x.store().exportData().tables;
    const task = send(x, input, { modelBindingId: chat.id, prompt: '拆成三个素材条目' });
    await x.idle();
    const response = reply(x, task);
    assert.ok(response.materialSplit, response.content);
    const next = x.invoke('plan.get', { projectId, materialBatchId });
    assert.equal(requests.length, 1);
    assert.equal(next.items.length, 4); assert.ok(next.confirmedAt);
    assert.equal(next.confirmedModelBindingId, original.confirmedModelBindingId);
    assert.deepEqual(next.validationErrors, []);
    assert.equal(next.version, original.version);
    assert.deepEqual(x.invoke('plan.list', { projectId, materialBatchId }), [next]);
    assert.throws(() => x.invoke('plan.get', { projectId, versionId: original.id }), /已更新/);
    assert.deepEqual(x.store().get('planVersions', original.id), { ...original, supersededBy: next.id, supersededAt: next.confirmedAt });
    assert.deepEqual(x.store().list('models'), configs.models);
    assert.deepEqual(x.store().list('providers'), configs.providers);
    for (const table of ['assets', 'batchRuns', 'batchOutputs']) assert.deepEqual(x.store().list(table), before[table]);
    const preview = { projectId, materialBatchId, versionId: next.id, modelBindingId: x.image.id };
    await assert.rejects(x.invoke('batch.prepare', preview), /模型|供应商|尺寸/);
    const replacement = x.invoke('model.save', { providerId: provider.id, name: 'New image', modelId: 'image2', kind: 'image', sizes: ['1024x1024'] });
    const checked = await x.invoke('batch.prepare', { ...preview, modelBindingId: replacement.id });
    assert.equal(checked.requestCount, 3); assert.equal(checked.reusableCount, 1);
    const destination = path.join(x.outputDirectory, 'history-split');
    await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination });
    x.reopen();
    assert.deepEqual(x.invoke('plan.get', { projectId, materialBatchId }), next);
    assert.deepEqual(x.invoke('plan.list', { projectId, materialBatchId }), [next]);
    assert.deepEqual(x.store().get('planVersions', original.id), { ...original, supersededBy: next.id, supersededAt: next.confirmedAt });
    assert.equal(x.store().list('batchRuns').length, 1);
  });
}

test('successive in-place splits keep one v1, one list and immutable run evidence through backups, deletion and manual edits', async t => {
  let chats = 0;
  const x = setup(t, { chat: async () => {
    const names = ++chats === 1 ? ['甲', '乙', '丙'] : ['丁', '戊'];
    return { text: JSON.stringify({ reply: '拆分完成', splitItems: names.map(name => ({ name, scene: name, finalPrompt: '单独绘制' + name })) }) };
  } });
  const input = await ready(x), scope = { projectId: input.projectId, materialBatchId: input.materialBatchId };
  const original = x.invoke('plan.get', scope), runs = x.store().list('batchRuns'), outputs = x.store().list('batchOutputs');
  const first = send(x, input, { prompt: '拆成三个素材条目', requestId: 'in-place-first' }); await x.idle();
  const revised = x.invoke('plan.get', scope), list = getProject(x, input.projectId).materialLists[0];
  const receipt = reply(x, first);
  assert.ok(receipt.materialSplit, receipt.content);
  assert.equal(receipt.materialSplit.originalAssetId, input.items[0].currentAssetId);
  assert.equal(receipt.materialSplit.originalOutputId, input.outputId);
  assert.match(receipt.content, /素材清单 v1 和图片指令文档 v1/);
  assert.equal(revised.version, 1); assert.equal(revised.supersedes, original.id);
  assert.equal(list.number, 1); assert.equal(list.materials.length, 4);
  assert.deepEqual(x.invoke('plan.list', scope), [revised]);
  assert.equal(x.invoke('batch.results', scope).items.length, 4);
  assert.equal(send(x, input, { prompt: '拆成三个素材条目', requestId: 'in-place-first' }).id, first.id);
  assert.throws(() => send(x, input, { prompt: '拆成三个素材条目' }), /已更新/);
  assert.throws(() => x.invoke('plan.update', { ...scope, versionId: original.id }), /已更新/);
  await assert.rejects(x.invoke('batch.prepare', { ...scope, versionId: original.id, versionMode: 'selected', modelBindingId: x.image.id }), /已更新/);
  assert.equal(chats, 1);
  const second = send(x, { ...input, versionId: revised.id, itemId: input.items[1].itemId, outputId: input.items[1].currentOutputId },
    { prompt: '直接拆成两条素材' }); await x.idle();
  assert.ok(reply(x, second).materialSplit, reply(x, second).content);
  const latest = x.invoke('plan.get', scope), project = getProject(x, input.projectId);
  assert.equal(latest.version, 1); assert.equal(latest.items.length, 5);
  assert.equal(latest.supersedes, revised.id);
  assert.equal(latest.materialListId, list.id); assert.equal(project.activeMaterialListId, list.id);
  assert.equal(project.materialLists.length, 1); assert.equal(project.materialLists[0].number, list.number);
  assert.deepEqual(project.materialLists[0].materials.map(m => m.id), latest.items.map(item => item.itemId));
  assert.deepEqual(x.invoke('plan.list', scope), [latest]);
  assert.equal(x.invoke('batch.results', scope).items.filter(item => !item.currentOutputId).length, 5);
  assert.deepEqual(x.store().list('batchRuns'), runs); assert.deepEqual(x.store().list('batchOutputs'), outputs);
  const saved = path.join(x.outputDirectory, 'in-place-saved');
  await createBackup({ store: x.store(), destination: saved });
  await restoreBackup({ store: x.store(), source: saved }); x.reopen();
  assert.deepEqual(x.invoke('plan.list', scope), [latest]);
  assert.equal(x.store().get('batchRuns', input.runId).planChecksum, original.contentChecksum);
  for (const [i, change] of [
    row => { row.supersededBy = row.id; },
    row => { row.supersededBy = original.id; },
    row => { row.version = 99; },
    row => { delete row.supersededAt; },
  ].entries()) {
    const bad = path.join(x.outputDirectory, 'bad-in-place-' + i);
    fs.cpSync(saved, bad, { recursive: true });
    rewriteBackup(bad, tables => change(tables.planVersions.find(row => row.id === revised.id)));
    const before = x.store().exportData();
    await assert.rejects(restoreBackup({ store: x.store(), source: bad }), /备份/);
    assert.deepEqual(x.store().exportData(), before);
  }
  const manual = x.invoke('plan.update', { ...scope, versionId: latest.id, commonRequirements: '新文档' });
  assert.equal(manual.version, 1); assert.equal(manual.supersedes, latest.id);
  assert.deepEqual(x.invoke('plan.list', scope), [manual]);
  x.invoke('plan.delete', { ...scope, versionId: manual.id, confirm: true });
  assert.deepEqual(x.invoke('plan.list', scope), []);
  const removed = path.join(x.outputDirectory, 'in-place-removed');
  await createBackup({ store: x.store(), destination: removed });
  await restoreBackup({ store: x.store(), source: removed }); x.reopen();
  assert.deepEqual(x.invoke('plan.list', scope), []);
  assert.equal(x.store().get('batchRuns', input.runId).planChecksum, original.contentChecksum);
});

// Recreate the persisted pre-in-place layout: an independent v2 document and
// a second list, both created by the same paid three-way refinement task.
async function legacySplitPair(x) {
  const input = await ready(x), { projectId, materialBatchId, versionId } = input;
  const store = x.store(), project = getProject(x, projectId), v1 = store.get('planVersions', versionId);
  const rows = v1.items.map(item => ({ id: item.itemId, name: item.name, group: item.group,
    description: item.scene, selected: true, sourceAssetIds: [] }));
  const original = { id: 'old-list-1', number: 1, sourceTaskId: null, createdAt: v1.createdAt, materials: rows };
  const fields = { materialLists: [original], activeMaterialListId: original.id, materials: rows,
    materialsRevision: 1, materialsConfirmedRevision: 1, expectedCount: rows.length };
  const batch = project.materialBatches.find(row => row.id === materialBatchId);
  Object.assign(project, fields); Object.assign(batch, fields);
  store.put('projects', project);
  v1.materialListId = original.id; v1.materialsRevision = 1;
  Object.assign(v1.materialSnapshot, { materials: rows, materialsRevision: 1, materialsConfirmedRevision: 1 });
  store.put('planVersions', v1);
  const first = send(x, input, { prompt: '拆成三个素材条目' }); await x.idle();
  const receipt = reply(x, first);
  assert.ok(receipt.materialSplit, receipt.content);
  const task = store.get('tasks', first.id), project2 = getProject(x, projectId);
  const v2 = store.get('planVersions', receipt.planVersionId);
  const second = { id: 'old-list-2', number: 2, sourceTaskId: task.id, createdAt: v2.createdAt, materials: project2.materials };
  for (const holder of [project2, project2.materialBatches.find(row => row.id === materialBatchId)]) {
    holder.materialLists = [original, second]; holder.activeMaterialListId = second.id;
  }
  delete task.snapshot.refinement.split.inPlace; delete task.snapshot.refinement.split.materialListId;
  receipt.materialSplit = { itemIds: receipt.materialSplit.itemIds };
  delete v2.supersedes; v2.version = 2; v2.materialListId = second.id;
  store.put('tasks', task); store.put('messages', receipt); store.put('projects', project2);
  store.put('planVersions', v1); store.put('planVersions', v2);
  const old = path.join(x.outputDirectory, 'pre-in-place');
  await createBackup({ store, destination: old }); await restoreBackup({ store, source: old }); x.reopen();
  return { input, v1, v2, original, second };
}

for (const scenario of ['delete now', 'already deleted', 'edited inventory']) {
  test('legacy split v2 deletion followed by five-way retry: ' + scenario, async t => {
    let chats = 0, bad = false;
    const x = setup(t, { chat: async () => {
      const count = ++chats === 1 ? 3 : bad ? 2 : 5;
      return { text: JSON.stringify({ reply: '可拆分', splitItems: Array.from({ length: count }, (_, i) =>
        ({ name: '框' + i, scene: '样式' + i, finalPrompt: '单独绘制框' + i })) }) };
    } });
    const { input, v1, v2, original, second } = await legacySplitPair(x);
    const { projectId, materialBatchId } = input, scope = { projectId, materialBatchId };
    const previous = getProject(x, projectId);
    if (scenario === 'edited inventory') {
      for (const holder of [previous, previous.materialBatches[0]]) {
        holder.materials[0].description = '保留用户的后续编辑';
        holder.materialLists[1].materials[0].description = '保留用户的后续编辑';
      }
      x.store().put('projects', previous);
    }
    x.invoke('plan.delete', { ...scope, versionId: v2.id, confirm: true });
    const after = getProject(x, projectId);
    if (scenario === 'edited inventory') {
      assert.equal(after.activeMaterialListId, second.id);
      const saved = x.store().exportData();
      assert.throws(() => send(x, input, { prompt: '直接拆成五个素材条目' }), /当前清单缺少/);
      assert.deepEqual(x.store().exportData(), saved);
      assert.equal(chats, 1); return;
    }
    assert.equal(after.activeMaterialListId, original.id);
    assert.deepEqual(after.materials, original.materials);
    assert.equal(after.confirmedVersionId, v1.id);
    if (scenario === 'already deleted') {
      // Prior builds retired only the document, leaving list #2 active.
      for (const holder of [after, after.materialBatches[0]]) {
        for (const field of ['activeMaterialListId', 'materials', 'materialsRevision', 'materialsConfirmedRevision', 'expectedCount']) holder[field] = previous[field];
      }
      x.store().put('projects', after); x.reopen();
      bad = true;
      const before = getProject(x, projectId);
      const failed = send(x, input, { prompt: '直接拆成五个素材条目' }); await x.idle();
      assert.match(reply(x, failed).content, /未拆分/);
      assert.deepEqual(getProject(x, projectId), before);
      bad = false;
    }
    const saved = x.store().exportData().tables;
    const retry = send(x, input, { prompt: '直接拆成五个素材条目' }); await x.idle();
    const response = reply(x, retry);
    assert.ok(response.materialSplit, response.content);
    assert.equal(response.materialSplit.itemIds.length, 5);
    assert.equal(response.materialSplit.materialListId, original.id);
    assert.equal(response.materialSplit.originalOutputId, input.outputId);
    const updated = getProject(x, projectId), doc = x.invoke('plan.get', scope);
    assert.equal(updated.activeMaterialListId, original.id);
    assert.equal(updated.materialLists.length, 2); assert.deepEqual(updated.materialLists[1], second);
    assert.equal(doc.materialListId, original.id); assert.equal(doc.version, 1);
    assert.equal(doc.items.length, 6); assert.equal(updated.materials.length, 6);
    assert.deepEqual(x.invoke('plan.list', scope), [doc]);
    assert.deepEqual(x.store().get('planVersions', v2.id), saved.planVersions.find(row => row.id === v2.id));
    for (const table of ['assets', 'batchRuns', 'batchOutputs']) assert.deepEqual(x.store().list(table), saved[table]);
    const destination = path.join(x.outputDirectory, 'post-legacy-retry');
    await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination }); x.reopen();
    assert.deepEqual(x.invoke('plan.list', scope), [doc]);
    assert.deepEqual(getProject(x, projectId).materialLists[1], second);
  });
}

test('split rejects real conflicting drafts before a billable chat, without losing the source', async t => {
  const x = setup(t), input = await ready(x);
  const { projectId, materialBatchId, versionId } = input;
  const draft = x.invoke('plan.update', { projectId, materialBatchId, versionId, itemId: input.itemId, changes: { finalPrompt: '不能覆盖这份草稿' } });
  const before = x.store().exportData(), calls = x.calls.length;
  assert.throws(() => send(x, input, { prompt: '拆成三个素材条目' }), err =>
    err.code === 'MATERIAL_SPLIT_CONFLICT' && err.message.includes('未确认草稿 v' + draft.version));
  assert.equal(x.calls.length, calls);
  assert.deepEqual(x.store().exportData(), before);
});

test('a changed generation pointer while a split is pending prevents commitment', async t => {
  let release, started;
  const gate = new Promise(done => { started = done; });
  const x = setup(t, { chat: async () => new Promise(resolve => { release = resolve; started(); }) });
  const input = await ready(x);
  const task = send(x, input, { prompt: '拆成三个素材条目' });
  await gate;
  try {
    const project = getProject(x, input.projectId);
    project.generationVersionId = project.functionBatches[0].generationVersionId = null;
    x.store().put('projects', project);
  } finally {
    release({ text: JSON.stringify({ reply: '已准备', splitItems: ['A', 'B', 'C'].map(name => ({ name, scene: name, finalPrompt: '单独绘制' + name })) }) });
  }
  await x.idle();
  assert.match(reply(x, task).content, /未拆分/);
  assert.equal(getProject(x, input.projectId).generationVersionId, null);
  assert.equal(x.store().list('planVersions').length, 1);
});
