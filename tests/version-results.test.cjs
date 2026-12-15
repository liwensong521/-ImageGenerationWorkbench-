'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const getProject = (x, id) => x.invoke('project.get', { id });
const results = (x, input, versionId = input.versionId) => x.invoke('batch.results', { projectId: input.projectId, versionId });
async function firstOutput(x, input, requestId) {
  const run = await x.invoke('batch.start', { ...input, requestId });
  await x.idle();
  return x.invoke('batch.get', { runId: run.id }).outputs[0];
}
function fork(x, input, prompt = '第二版画面') {
  const version = x.invoke('plan.update', { projectId: input.projectId, versionId: input.versionId, itemId: 'item-1', changes: { finalPrompt: prompt } });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: version.id, modelBindingId: x.image.id });
  return version;
}

// Would fail if results or prepare reused a same-item image from another document.
test('each document shows its own complete items and first successful image', async t => {
  const x = setup(t), input = await x.ready(2), old = await firstOutput(x, input, 'v1-first');
  const second = fork(x, input);
  assert.deepEqual(results(x, input, second.id).items.map(row => [row.itemId, row.currentOutputId, row.history.length]), [
    ['item-1', null, 0], ['item-2', null, 0],
  ]);
  const preview = await x.invoke('batch.prepare', { ...input, versionId: second.id });
  assert.equal(preview.generationCount, 2);
  const next = await firstOutput(x, { ...input, versionId: second.id }, 'v2-first');
  assert.notEqual(old.id, next.id);
  assert.equal(results(x, input).items[0].currentOutputId, old.id);
  assert.equal(results(x, input, second.id).items[0].currentOutputId, next.id);
  assert.deepEqual(results(x, input).items[0].history.map(row => row.id), [old.id]);
  x.reopen();
  assert.equal(results(x, input).items[0].currentOutputId, old.id);
  assert.equal(results(x, input, second.id).items[0].currentOutputId, next.id);
});

// Would fail if historical supplement changed the handoff or used the latest prompts.
test('explicit selected mode supplements an old confirmed document without changing handoff', async t => {
  const x = setup(t), input = await x.ready(2), original = x.store().get('planVersions', input.versionId), second = fork(x, input);
  const oldInput = { ...input, versionMode: 'selected', itemIds: ['item-2'] };
  const preview = await x.invoke('batch.prepare', oldInput);
  assert.equal(preview.versionId, input.versionId); assert.equal(preview.generationCount, 1);
  const output = await firstOutput(x, oldInput, 'v1-supplement');
  const run = x.store().get('batchRuns', output.runId);
  assert.equal(run.planVersionId, input.versionId);
  assert.equal(run.items[0].finalPrompt, original.items.find(item => item.itemId === 'item-2').finalPrompt);
  assert.equal(getProject(x, input.projectId).generationVersionId, second.id);
  assert.equal(results(x, input).items[1].currentOutputId, output.id);
  assert.equal(results(x, input, second.id).items[1].currentOutputId, null);
});

// Would fail if adoption ignored explicit version ownership, or backup lost version choices.
test('adopting candidates stays in its document and survives backup restore', async t => {
  const x = setup(t), input = await x.ready(1), old = await firstOutput(x, input, 'adopt-v1');
  const second = fork(x, input);
  const next = await firstOutput(x, { ...input, versionId: second.id }, 'adopt-v2');
  assert.throws(() => x.invoke('batch.output.choose', { projectId: input.projectId, versionId: input.versionId, itemId: 'item-1', outputId: next.id, action: 'adopt' }), /版本|文档|属于/);
  const candidate = await firstOutput(x, { ...input, versionId: input.versionId, versionMode: 'selected', itemIds: ['item-1'], forceItemIds: ['item-1'] }, 'v1-candidate');
  x.invoke('batch.output.choose', { projectId: input.projectId, versionId: input.versionId, itemId: 'item-1', outputId: candidate.id, action: 'adopt' });
  assert.equal(results(x, input).items[0].currentOutputId, candidate.id);
  assert.equal(results(x, input, second.id).items[0].currentOutputId, next.id);
  const destination = path.join(x.outputDirectory, 'versions-backup');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(results(x, input).items[0].currentOutputId, candidate.id);
  assert.equal(results(x, input, second.id).items[0].currentOutputId, next.id);
  assert.equal(results(x, input).items[0].history.length, 2);
  assert.notEqual(old.id, candidate.id);
});

// Would fail if the opt-in bypassed confirmation or function ownership.
test('selected mode still rejects drafts and foreign function versions', async t => {
  const x = setup(t), input = await x.ready(1);
  const draft = x.invoke('plan.update', { projectId: input.projectId, versionId: input.versionId, itemId: 'item-1', changes: { finalPrompt: '草稿' } });
  await assert.rejects(x.invoke('batch.prepare', { ...input, versionId: draft.id, versionMode: 'selected' }), /确认|完整/);
  x.invoke('project.functionBatch.create', { projectId: input.projectId, requestId: 'another-function' });
  await assert.rejects(x.invoke('batch.prepare', { ...input, versionMode: 'selected' }), /功能|属于/);
});

test('an explicit empty version result map prevents fallback to an old adopted pointer', async t => {
  const x = setup(t), input = await x.ready(1);
  await firstOutput(x, input, 'empty-map-first');
  const p = x.store().get('projects', input.projectId);
  p.versionResultSelections = { ...p.versionResultSelections, [input.versionId]: {} };
  p.materialBatches = p.materialBatches.map(b => b.id === p.activeBatchId ? { ...b, versionResultSelections: p.versionResultSelections } : b);
  x.store().put('projects', p);
  assert.equal(results(x, input).items[0].currentOutputId, null);
  const preview = await x.invoke('batch.prepare', input);
  assert.equal(preview.generationCount, 1);
});

test('first version selection update preserves other legacy adopted items', async t => {
  const x = setup(t), input = await x.ready(2);
  const old = await firstOutput(x, input, 'legacy-selection-source');
  const original = results(x, input).items;
  const p = x.store().get('projects', input.projectId);
  delete p.versionResultSelections;
  for (const batch of p.materialBatches) delete batch.versionResultSelections;
  x.store().put('projects', p);
  await x.invoke('batch.redo', { runId: old.runId, itemId: old.itemId, requestId: 'legacy-selection-redo' }); await x.idle();
  const candidate = results(x, input).items[0].candidates[0];
  x.invoke('batch.output.choose', { projectId: input.projectId, versionId: input.versionId, itemId: old.itemId, outputId: candidate.id, action: 'adopt' });
  assert.deepEqual(results(x, input).items.map(row => row.currentOutputId), [candidate.id, original[1].currentOutputId]);
});

test('original-image redo from a historical document stays in its source list after material navigation', async t => {
  const x = setup(t), input = await x.ready(1), old = await firstOutput(x, input, 'old-list-image');
  const selected = x.invoke('project.batch.create', { projectId: input.projectId, requestId: 'new-list' });
  assert.notEqual(selected.activeBatchId, old.materialBatchId);
  const run = await x.invoke('batch.redoSelected.start', { ...input, requestId: 'old-list-redo', selections: [{ itemId: old.itemId, currentOutputId: old.id }] });
  await x.idle();
  assert.equal(run.materialBatchId, old.materialBatchId);
  assert.equal(run.planVersionId, input.versionId);
  assert.equal(results(x, input).items[0].history.length, 2);
});

test('pending original redo rejects a request ID reused for another document version', async t => {
  let release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const native = { validateOutputDirectory: async () => true };
  let hold = false;
  native.validateOutputDirectory = async () => {
    if (!hold) return true;
    entered();
    return new Promise(resolve => { release = () => resolve(true); });
  };
  const x = setup(t, {}, native), input = await x.ready(1), old = await firstOutput(x, input, 'pending-source');
  const second = fork(x, input);
  x.invoke('project.material.reuse', { projectId: input.projectId, versionId: second.id, itemId: old.itemId, sourceOutputId: old.id });
  hold = true;
  const payload = { ...input, requestId: 'pending-original', selections: [{ itemId: old.itemId, currentOutputId: old.id }] };
  const first = x.invoke('batch.redoSelected.start', payload);
  await waiting;
  const conflicting = x.invoke('batch.redoSelected.start', { ...payload, versionId: second.id });
  const rejected = assert.rejects(conflicting, /请求标识/);
  hold = false; release();
  await rejected; await first; await x.idle();
  assert.equal(x.store().list('batchRuns').filter(run => run.requestId === payload.requestId).length, 1);
});

test('historical refinement uses the viewed version image and isolates same-image discussion history', async t => {
  const requests = [];
  const x = setup(t, { chat: async request => { requests.push(request); return { text: JSON.stringify({ reply: '建议', finalPrompt: '完整修改指令' }) }; } });
  const input = await x.ready(1), old = await firstOutput(x, input, 'refine-v1');
  x.invoke('model.save', { ...x.chat, vision: true });
  const second = fork(x, input);
  x.invoke('project.material.reuse', { projectId: input.projectId, versionId: second.id, itemId: 'item-1', sourceOutputId: old.id });
  const third = fork(x, { ...input, versionId: second.id }, '第三版');
  const materialBatchId = old.materialBatchId;
  const send = (versionId, prompt) => x.invoke('project.material.chat', { projectId: input.projectId, materialBatchId, versionId, itemId: 'item-1', outputId: old.id, modelBindingId: x.chat.id, requestId: prompt, prompt });
  const task = send(input.versionId, 'VERSION_ONE_ONLY'); await x.idle();
  send(second.id, 'VERSION_TWO_ONLY'); await x.idle();
  assert.equal(task.snapshot.refinement.versionId, input.versionId);
  assert.equal(task.snapshot.refinement.basePrompt, x.store().get('batchRuns', old.runId).items[0].finalPrompt);
  assert.ok(!JSON.stringify(requests.at(-1).messages).includes('VERSION_ONE_ONLY'));
  const changed = x.invoke('project.material.refinement.apply', { projectId: input.projectId, materialBatchId, taskId: task.id });
  assert.equal(changed.items[0].finalPrompt, '完整修改指令');
  assert.equal(changed.version, 1); assert.equal(changed.supersedes, input.versionId);
  assert.deepEqual(x.invoke('plan.list', { projectId: input.projectId, materialBatchId }).map(v => [v.version, v.id]),
    [[1, changed.id], [2, second.id], [3, third.id]]);
  assert.equal(getProject(x, input.projectId).generationVersionId, third.id);
  // v1 remains visible through its successor. Its prior ID is immutable run evidence only.
  assert.equal(results(x, input, changed.id).items[0].currentOutputId, old.id);
  assert.equal(results(x, input, second.id).items[0].currentOutputId, old.id);
  assert.equal(x.store().get('batchRuns', old.runId).planVersionId, input.versionId);
  assert.throws(() => send(input.versionId, 'SUPERSEDED_V1'), /已更新/);
});

