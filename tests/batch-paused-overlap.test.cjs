'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { setup } = require('./helpers/batch.cjs');

const overlap = /所选素材与已暂停的任务重叠.*执行历史.*未新建任务/;
const state = (x, runId) => x.invoke('batch.get', { runId });

test('paused ten-item run survives restart; new overlapping paid starts cannot replace resume', async t => {
  const x = setup(t), input = await x.ready(10);
  const itemIds = Array.from({ length: 10 }, (_, i) => 'item-' + (i + 1));
  const initial = { ...input, itemIds, forceItemIds: itemIds, requestId: 'ten' };
  const { id: runId } = await x.invoke('batch.start', initial);
  await x.idle();
  const first = state(x, runId);
  assert.equal(first.pauseReason, 'batch-complete');
  assert.equal(x.calls.length, 4);
  const firstIds = first.items.slice(0, 4).map(row => row.outputId);
  assert(firstIds.every(Boolean));
  await assert.rejects(x.invoke('batch.start', { ...initial, requestId: 'again' }), overlap);
  x.invalidate(); x.reopen();
  assert.equal(state(x, runId).outputNeedsSelection, true);
  assert.equal((await x.invoke('batch.start', initial)).id, runId); // transport retry, no new work
  await assert.rejects(x.invoke('batch.resume', { runId }), /授权/);
  const grant = await x.invoke('batch.pickDirectory', { runId });
  assert.equal(state(x, runId).outputNeedsSelection, false);
  assert.equal(x.calls.length, 4);
  const next = { ...initial, outputAuthorizationId: grant.authorizationId, materialBatchId: first.materialBatchId };
  await assert.rejects(x.invoke('batch.start', { ...next, requestId: 'restart-full' }), overlap);
  const rest = { ...next, itemIds: itemIds.slice(4), forceItemIds: itemIds.slice(4) };
  const review = await x.invoke('batch.review', rest);
  await assert.rejects(x.invoke('batch.start', { ...rest, requestId: 'reviewed', previewKey: review.previewKey }), overlap);
  const edit = { ...next, itemIds: ['item-5'], forceItemIds: ['item-5'], manualPrompts: [
    { itemId: 'item-5', basePrompt: first.items[4].finalPrompt, finalPrompt: '不得写入的提示词' },
  ] };
  const before = x.store().get('projects', input.projectId);
  const manual = await x.invoke('batch.review', edit);
  await assert.rejects(x.invoke('batch.start', { ...edit, requestId: 'edit', previewKey: manual.previewKey }), overlap);
  assert.deepEqual(x.store().get('projects', input.projectId), before);
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...next, requestId: 'original',
    selections: [{ itemId: itemIds[0], currentOutputId: firstIds[0] }] }), overlap);
  assert.equal(x.calls.length, 4);
  assert.equal(x.store().list('batchRuns').length, 1);
  for (const count of [8, 10]) {
    await x.invoke('batch.resume', { runId }); await x.idle();
    assert.equal(x.calls.length, count);
    const current = state(x, runId);
    assert.equal(current.status, count === 10 ? 'completed' : 'paused');
    assert.deepEqual(current.items.slice(0, 4).map(row => row.outputId), firstIds);
  }
  assert.equal(x.store().list('batchRuns').length, 1);
  const outputs = state(x, runId).outputs;
  assert.equal(new Set(outputs.map(row => row.requestId)).size, 10);
  assert.equal(new Set(outputs.map(row => row.itemId)).size, 10);
  assert(outputs.every(row => row.saveStatus === 'saved'));
});

test('pause overlap is scoped, allows unrelated items, explicit redo, reuse and new intent after cancellation', async t => {
  const x = setup(t), input = await x.ready(3);
  const { id: runId } = await x.invoke('batch.start', { ...input, requestId: 'first', batchSize: 1, itemIds: ['item-1', 'item-2'] });
  await x.idle();
  const one = { ...input, itemIds: ['item-1'] };
  await x.invoke('batch.start', { ...one, requestId: 'copy-only' }); await x.idle();
  assert.equal(x.calls.length, 1);
  await x.invoke('batch.start', { ...input, requestId: 'disjoint', itemIds: ['item-3'] }); await x.idle();
  await x.invoke('batch.redo', { runId, itemId: 'item-1', requestId: 'explicit-redo' }); await x.idle();
  assert.equal(state(x, runId).status, 'paused');
  assert.equal(x.calls.length, 3);
  const other = await x.ready(2);
  await x.invoke('batch.start', { ...other, requestId: 'different-project' }); await x.idle();
  assert.equal(x.calls.length, 5);
  await x.invoke('batch.cancel', { runId }); await x.idle();
  await x.invoke('batch.start', { ...one, requestId: 'intentional', forceItemIds: ['item-1'] }); await x.idle();
  assert.equal(x.calls.length, 6);
});

test('a new physical revision of the same split list does not bypass the paused run guard', async t => {
  const splitItems = Array.from({ length: 10 }, (_, i) => ({ name: '职业' + i, scene: '单独绘制职业' + i, finalPrompt: '职业图标' + i }));
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '拆分完成', splitItems }) }) });
  const input = await x.ready(2);
  x.invoke('model.save', { ...x.chat, vision: true });
  const first = await x.invoke('batch.start', { ...input, requestId: 'seed' }); await x.idle();
  const scope = { projectId: input.projectId, materialBatchId: first.materialBatchId };
  const output = state(x, first.id).outputs.find(row => row.itemId === 'item-1');
  x.invoke('project.material.chat', { ...scope, versionId: input.versionId, modelBindingId: x.chat.id, requestId: 'split',
    itemId: output.itemId, outputId: output.id, prompt: '直接拆成10个素材条目，并同步当前素材清单和指令文档' });
  await x.idle();
  const split = x.invoke('plan.get', scope);
  assert.equal(split.items.length, 11);
  const run = await x.invoke('batch.start', { ...input, ...scope, versionId: split.id, requestId: 'after-split' });
  await x.idle();
  const pending = state(x, run.id).items.filter(row => row.status === 'pending').map(row => row.itemId);
  assert.equal(pending.length, 6);
  const next = x.invoke('plan.update', { ...scope, versionId: split.id, commonRequirements: '新风格' });
  assert.equal(next.supersedes, split.id);
  x.invoke('plan.confirm', { ...scope, versionId: next.id, modelBindingId: x.image.id });
  await assert.rejects(x.invoke('batch.start', { ...input, ...scope, versionId: next.id, itemIds: pending, requestId: 'revised' }), overlap);
  assert.equal(x.calls.length, 6); // two seed images + four, no duplicate
});
