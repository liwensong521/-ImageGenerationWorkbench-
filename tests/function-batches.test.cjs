'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const get = (x, id) => x.invoke('project.get', { id });
const chat = (x, p, extra = {}) => x.invoke('project.chat', { projectId: p.id, materialBatchId: p.activeBatchId, requestId: crypto.randomUUID(), modelBindingId: x.chat.id, prompt: '分析素材', ...extra });
const createFunction = (x, p, extra = {}) => x.invoke('project.functionBatch.create', { projectId: p.id, requestId: crypto.randomUUID(), ...extra });
const rows = [{ id: 'cover', name: '封面', description: '独立素材', group: '介绍', sourceAssetIds: [] }];

// These tests catch screenshots creating a new conversation, stale writes changing
// the selected conversation, and deletion invalidating pinned generation records.
test('function conversations own independently numbered lists and screenshots stay in their conversation', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '清单', materials: rows }) }) });
  const p = x.project();
  assert.equal(p.functionBatches.length, 1);
  const firstFunction = p.activeFunctionBatchId;
  chat(x, p, { prompt: 'FIRST_ONLY' }); await x.idle();
  x.invoke('model.save', { ...x.chat, vision: true }); const [asset] = await x.invoke('asset.import');
  const next = chat(x, get(x, p.id), { attachmentAssetIds: [asset.id] }); await x.idle();
  const after = get(x, p.id);
  assert.equal(after.functionBatches.length, 1); assert.equal(after.activeFunctionBatchId, firstFunction);
  assert.equal(after.materialBatches.find(b => b.id === next.materialBatchId).number, 2);
  assert.equal(next.functionBatchId, firstFunction);
  assert.ok(x.store().list('messages').every(m => m.functionBatchId === firstFunction));
  const supplement = chat(x, after, { attachmentAssetIds: [asset.id], attachmentMode: 'current' }); await x.idle();
  assert.equal(supplement.materialBatchId, next.materialBatchId); assert.equal(get(x, p.id).materialBatches.length, 2);
  const second = createFunction(x, after); assert.notEqual(second.activeFunctionBatchId, firstFunction);
  assert.equal(second.materialBatches.find(b => b.id === second.activeBatchId).number, 1);
  assert.deepEqual(second.materials, []); assert.equal(second.draftVersionId, null);
  const restored = x.invoke('project.functionBatch.select', { projectId: p.id, functionBatchId: firstFunction });
  assert.equal(restored.activeBatchId, after.activeBatchId);
});

test('new conversations can submit while another function is active and replies remain scoped', async t => {
  let release, first = true;
  const x = setup(t, { chat: async request => first ? (first = false, new Promise(resolve => { release = () => resolve({ text: JSON.stringify({ reply: 'first', materials: rows }) }); request.signal.addEventListener('abort', release, { once: true }); })) : { text: JSON.stringify({ reply: 'second', materials: [{ ...rows[0], id: 'other', name: '另一个' }] }) } });
  const p = x.project(), a = chat(x, p); await new Promise(resolve => setImmediate(resolve));
  const second = createFunction(x, p), b = chat(x, second);
  assert.notEqual(a.functionBatchId, b.functionBatchId);
  assert.throws(() => x.invoke('project.functionBatch.delete', { projectId: p.id, functionBatchId: p.activeFunctionBatchId, confirm: true }), /活动|请求/);
  release(); await x.idle();
  const saved = get(x, p.id);
  assert.equal(saved.activeFunctionBatchId, second.activeFunctionBatchId);
  assert.equal(saved.materialBatches.find(r => r.id === p.activeBatchId).materials[0].id, 'cover');
  assert.equal(saved.materials[0].id, 'other');
});

test('list deletion is confirmed, keeps chat and pinned history, and chooses the adjacent list', async t => {
  const x = setup(t), input = await x.ready(1), p = get(x, input.projectId);
  await x.invoke('batch.start', { ...input, requestId: 'delete-source' }); await x.idle();
  const output = x.invoke('batch.results', { projectId: p.id }).items[0].currentOutputId;
  const second = x.invoke('project.batch.create', { projectId: p.id, requestId: 'list-two', materialBatchId: p.activeBatchId });
  x.invoke('project.update', { id: p.id, expectedCount: 1 });
  x.apply(p.id, candidate({ expectedCount: 1, items: [candidate().items[0]] }));
  x.invoke('project.material.reuse', { projectId: p.id, itemId: 'cover', sourceOutputId: output });
  assert.throws(() => x.invoke('project.batch.delete', { projectId: p.id, batchId: p.activeBatchId }), /确认/);
  const messages = x.store().list('messages');
  const deleted = x.invoke('project.batch.delete', { projectId: p.id, batchId: p.activeBatchId, confirm: true });
  assert.equal(deleted.materialBatches.find(b => b.id === p.activeBatchId).deleted, true);
  assert.equal(deleted.activeBatchId, second.activeBatchId);
  assert.deepEqual(x.store().list('messages'), messages);
  assert.equal(x.invoke('batch.results', { projectId: p.id }).items[0].currentOutputId, output);
  assert.throws(() => x.invoke('project.batch.select', { projectId: p.id, batchId: p.activeBatchId }), /删除|不存在/);
  const destination = path.join(x.outputDirectory, 'deleted-list'); await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(x.invoke('batch.results', { projectId: p.id }).items[0].currentOutputId, output);
  const last = x.invoke('project.batch.delete', { projectId: p.id, batchId: second.activeBatchId, confirm: true });
  assert.equal(last.materialBatches.filter(b => !b.deleted).length, 1);
  assert.equal(last.materialBatches.find(b => b.id === last.activeBatchId).number, 1);
});

test('function deletion preserves other conversations and last deletion creates a fresh V1', t => {
  const x = setup(t), p = x.project(), second = createFunction(x, p);
  const original = x.invoke('project.functionBatch.delete', { projectId: p.id, functionBatchId: second.activeFunctionBatchId, confirm: true });
  assert.equal(original.activeFunctionBatchId, p.activeFunctionBatchId);
  assert.equal(original.functionBatches.find(b => b.id === second.activeFunctionBatchId).deleted, true);
  const fresh = x.invoke('project.functionBatch.delete', { projectId: p.id, functionBatchId: p.activeFunctionBatchId, confirm: true });
  assert.equal(fresh.functionBatches.filter(b => !b.deleted).length, 1);
  assert.equal(fresh.materialBatches.find(b => b.id === fresh.activeBatchId).number, 1);
  assert.deepEqual(fresh.materials, []);
});

test('deleted function and material batches reuse the first available number', async t => {
  const x = setup(t), p = x.project(), firstFunctionId = p.activeFunctionBatchId;
  const secondFunction = createFunction(x, p), secondFunctionId = secondFunction.activeFunctionBatchId;
  assert.equal(secondFunction.functionBatches.find(row => row.id === secondFunctionId).number, 2);
  const afterDeleteFunction = x.invoke('project.functionBatch.delete', { projectId: p.id, functionBatchId: secondFunctionId, confirm: true });
  const replacementFunction = createFunction(x, afterDeleteFunction);
  assert.equal(replacementFunction.functionBatches.find(row => row.id === replacementFunction.activeFunctionBatchId).number, 2);

  const secondList = x.invoke('project.batch.create', { projectId: p.id, materialBatchId: p.activeBatchId, requestId: 'second-material-list' });
  assert.equal(secondList.materialBatches.find(row => row.id === secondList.activeBatchId).number, 2);
  x.invoke('project.batch.delete', { projectId: p.id, batchId: secondList.activeBatchId, confirm: true });
  const replacementList = x.invoke('project.batch.create', { projectId: p.id, materialBatchId: p.activeBatchId, requestId: 'replacement-material-list' });
  assert.equal(replacementList.materialBatches.find(row => row.id === replacementList.activeBatchId).number, 2);
  const destination = path.join(x.outputDirectory, 'reused-batch-numbers');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  const restored = get(x, p.id);
  assert.equal(restored.functionBatches.find(row => !row.deleted && row.number === 2).number, 2);
  assert.equal(restored.materialBatches.find(row => row.functionBatchId === firstFunctionId && !row.deleted && row.number === 2).number, 2);
  assert.equal(x.invoke('project.functionBatch.select', { projectId: p.id, functionBatchId: firstFunctionId }).activeFunctionBatchId, firstFunctionId);
});

test('list creation captures its source function even after selection changes and rejects foreign request reuse', t => {
  const x = setup(t), p = x.project(), second = createFunction(x, p);
  const list = x.invoke('project.batch.create', { projectId: p.id, materialBatchId: p.activeBatchId, requestId: 'captured-source' });
  assert.equal(list.activeFunctionBatchId, p.activeFunctionBatchId);
  assert.equal(list.materialBatches.find(b => b.id === list.activeBatchId).number, 2);
  assert.throws(() => x.invoke('project.batch.create', { projectId: p.id, materialBatchId: second.activeBatchId, requestId: 'captured-source' }), /请求标识/);
  assert.equal(x.invoke('project.batch.create', { projectId: p.id, materialBatchId: p.activeBatchId, requestId: 'captured-source' }).materialBatches.length, 3);
});

test('image generation in separate function conversations queues independently and retains its owner', async t => {
  let release, first = true;
  const x = setup(t, { generate: async input => first ? (first = false, new Promise(resolve => { release = () => resolve({ images: [{ bytes: PNG }] }); input.signal.addEventListener('abort', release, { once: true }); })) : { images: [{ bytes: PNG }] } });
  const input = await x.ready(1), p = get(x, input.projectId);
  const runA = await x.invoke('batch.start', { ...input, requestId: 'function-a-run' });
  await new Promise(resolve => setImmediate(resolve));
  const second = createFunction(x, p);
  x.invoke('project.update', { id: p.id, expectedCount: 1 });
  const version = x.apply(p.id, candidate({ expectedCount: 1, items: [candidate().items[0]] }));
  x.invoke('plan.confirm', { projectId: p.id, versionId: version.id, modelBindingId: x.image.id });
  const runB = await x.invoke('batch.start', { ...input, versionId: version.id, requestId: 'function-b-run' });
  assert.equal(runB.functionBatchId, second.activeFunctionBatchId);
  assert.throws(() => x.invoke('project.batch.delete', { projectId: p.id, batchId: p.activeBatchId, confirm: true }), /活动|请求/);
  release(); await x.idle();
  assert.equal(x.invoke('batch.get', { runId: runA.id }).status, 'completed');
  assert.equal(x.invoke('batch.get', { runId: runB.id }).status, 'completed');
  assert.equal(get(x, p.id).activeFunctionBatchId, second.activeFunctionBatchId);
  for (const output of x.store().list('batchOutputs')) assert.equal(output.functionBatchId, output.runId === runA.id ? p.activeFunctionBatchId : second.activeFunctionBatchId);
});

test('pending output authorization prevents deleting the captured list', async t => {
  let waiting = false, release;
  const x = setup(t, {}, { validateOutputDirectory: async () => waiting ? new Promise(resolve => { release = () => resolve(true); }) : true });
  const input = await x.ready(1), p = get(x, input.projectId);
  waiting = true;
  const pending = x.invoke('batch.start', { ...input, requestId: 'pending-directory' });
  await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => x.invoke('project.batch.delete', { projectId: p.id, batchId: p.activeBatchId, confirm: true }), /进行|活动|请求/);
  waiting = false; release(); await pending; await x.idle();
  assert.equal(get(x, p.id).materialBatches[0].deleted, undefined);
});

test('deleted function runs remain inspectable but cannot be mutated or restarted', async t => {
  const x = setup(t), input = await x.ready(1), p = get(x, input.projectId);
  const run = await x.invoke('batch.start', { ...input, requestId: 'deleted-run' }); await x.idle();
  const output = x.invoke('batch.get', { runId: run.id }).outputs[0];
  x.invoke('project.batch.delete', { projectId: p.id, batchId: p.activeBatchId, confirm: true });
  x.invoke('project.functionBatch.delete', { projectId: p.id, functionBatchId: p.activeFunctionBatchId, confirm: true });
  const before = x.store().list('batchRuns');
  assert.equal(x.invoke('batch.get', { runId: run.id }).id, run.id);
  for (const method of ['batch.cancel', 'batch.pause', 'batch.resume', 'batch.skip', 'batch.redo', 'batch.resolveUncertain', 'batch.pickDirectory']) {
    await assert.rejects(async () => x.invoke(method, { runId: run.id, itemId: 'item-1', requestId: `deleted-${method.replaceAll('.', '-')}` }), /删除/);
  }
  await assert.rejects(async () => x.invoke('batch.retrySave', { outputId: output.id }), /删除/);
  assert.deepEqual(x.store().list('batchRuns'), before);
});

test('function and list creation request namespaces roundtrip independently', async t => {
  const x = setup(t), p = x.project();
  const list = x.invoke('project.batch.create', { projectId: p.id, requestId: 'independent-requests' });
  const second = createFunction(x, list, { requestId: 'independent-requests' });
  const destination = path.join(x.outputDirectory, 'request-namespaces');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(get(x, p.id).activeFunctionBatchId, second.activeFunctionBatchId);
  assert.equal(get(x, p.id).materialBatches.length, 3);
});

test('legacy material lists migrate to isolated function conversations once without losing identifiers', t => {
  const x = setup(t), p = x.project();
  x.invoke('project.batch.create', { projectId: p.id, requestId: 'legacy-two' });
  const legacy = get(x, p.id); delete legacy.functionBatches; delete legacy.activeFunctionBatchId;
  for (const b of legacy.materialBatches) delete b.functionBatchId;
  x.store().put('projects', legacy); x.reopen();
  const migrated = get(x, p.id);
  assert.equal(migrated.functionBatches.length, 2); assert.equal(new Set(migrated.materialBatches.map(b => b.functionBatchId)).size, 2);
  assert.deepEqual(migrated.materialBatches.map(b => b.id), legacy.materialBatches.map(b => b.id));
  x.reopen(); assert.deepEqual(get(x, p.id), migrated);
});
