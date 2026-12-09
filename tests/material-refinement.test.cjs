'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { setup, candidate } = require('./helpers/batch.cjs');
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

test('apply changes only the chosen item in a new draft and is idempotent without replacing adopted outputs', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '蓝色建议', finalPrompt: '蓝色花瓶，保留构图与柔和光线' }) }) });
  const input = await ready(x), before = x.store().exportData();
  const task = send(x, input); await x.idle();
  const version = apply(x, input, task);
  assert.equal(version.confirmedAt, null); assert.equal(version.materialBatchId, input.materialBatchId);
  assert.equal(version.items[0].finalPrompt, '蓝色花瓶，保留构图与柔和光线');
  const base = before.tables.planVersions.find(v => v.id === input.versionId);
  assert.deepEqual({ ...version.items[0], finalPrompt: base.items[0].finalPrompt }, base.items[0]);
  assert.deepEqual(version.items[1], base.items[1]); assert.equal(version.commonRequirements, base.commonRequirements);
  assert.deepEqual(x.store().get('planVersions', base.id), base);
  assert.equal(apply(x, input, task).id, version.id); assert.equal(x.store().list('planVersions').length, 2);
  const p = getProject(x, input.projectId), old = before.tables.projects[0];
  assert.equal(p.materialBatches.length, 1); assert.equal(p.confirmedVersionId, old.confirmedVersionId);
  assert.deepEqual(p.materials, old.materials); assert.deepEqual(p.resultSelections, old.resultSelections);
  for (const table of ['assets', 'batchRuns', 'batchOutputs']) assert.deepEqual(x.store().list(table), before.tables[table]);
  x.invoke('plan.confirm', { projectId: input.projectId, materialBatchId: input.materialBatchId, versionId: version.id, modelBindingId: x.image.id });
  const run = await x.invoke('batch.start', { ...input, requestId: 'refined-single-run', versionId: version.id, itemIds: [input.itemId], force: true }); await x.idle();
  assert.equal(run.items.length, 1); assert.equal(run.items[0].finalPrompt, version.items[0].finalPrompt);
  assert.equal(apply(x, input, task).id, version.id); // Lost generation receipt after confirmation remains an idempotent retry.
  assert.equal(x.invoke('batch.results', input).items[1].currentOutputId, input.items[1].currentOutputId);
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

test('backup roundtrips refinement discussion and apply links, rejecting forged relationships atomically', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '建议', finalPrompt: '备份完整指令' }) }) }), input = await ready(x);
  const task = send(x, input); await x.idle(); const version = apply(x, input, task);
  const destination = path.join(x.outputDirectory, 'refinement-good'); await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(reply(x, task).refinement.finalPrompt, '备份完整指令'); assert.equal(apply(x, input, task).id, version.id);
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
  ];
  for (const [index, mutation] of mutations.entries()) {
    const tampered = path.join(x.outputDirectory, `refinement-tampered-${index}`);
    fs.cpSync(destination, tampered, { recursive: true }); rewriteBackup(tampered, mutation);
    const before = x.store().exportData();
    await assert.rejects(restoreBackup({ store: x.store(), source: tampered }), /备份|修改|关联|指令/);
    assert.deepEqual(x.store().exportData(), before);
  }
});
