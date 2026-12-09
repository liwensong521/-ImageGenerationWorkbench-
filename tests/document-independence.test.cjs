'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const project = (x, id) => x.invoke('project.get', { id });
const owner = p => p.functionBatches.find(row => row.id === p.activeFunctionBatchId);
function nextList(x, p, requestId = 'new-list') {
  return x.invoke('project.batch.create', { projectId: p.id, materialBatchId: p.activeBatchId, requestId });
}
function materialsFixture(x, p) {
  const materials = [{ id: 'cover', name: '封面', group: '介绍', description: '白色桌面', selected: true, sourceAssetIds: [] },
    { id: 'detail', name: '细节', group: '介绍', description: '瓶口特写', selected: true, sourceAssetIds: [] }];
  const fields = { materials, materialsRevision: 3, materialsConfirmedRevision: 3 };
  x.store().put('projects', { ...p, ...fields, materialBatches: p.materialBatches.map(row => row.id === p.activeBatchId ? { ...row, ...fields } : row) });
  return project(x, p.id);
}
const confirm = (x, p, v) => x.invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id });

// Catches resetting document selection when the materials V selector changes.
test('document revisions belong to the function while list selection and new drafts never change the handoff', t => {
  const x = setup(t), p = x.project(), first = x.apply(p.id);
  assert.equal(owner(project(x, p.id)).draftVersionId, first.id);
  assert.equal(project(x, p.id).generationVersionId, null);
  confirm(x, p, first);
  const other = nextList(x, project(x, p.id));
  assert.equal(other.draftVersionId, first.id); assert.equal(other.generationVersionId, first.id);
  assert.deepEqual(x.invoke('plan.list', { projectId: p.id }).map(row => row.id), [first.id]);
  assert.equal(x.invoke('plan.get', { projectId: p.id, versionId: first.id }).id, first.id);
  const fork = x.invoke('plan.update', { projectId: p.id, versionId: first.id, itemId: 'cover', changes: { finalPrompt: '独立修改' } });
  assert.equal(fork.materialBatchId, p.activeBatchId);
  assert.equal(project(x, p.id).generationVersionId, first.id);
  confirm(x, p, fork); assert.equal(project(x, p.id).generationVersionId, fork.id);
  confirm(x, p, first); assert.equal(project(x, p.id).generationVersionId, first.id);
  const independent = x.invoke('project.functionBatch.create', { projectId: p.id, requestId: 'other-function' });
  assert.equal(independent.draftVersionId, null); assert.equal(independent.generationVersionId, null);
  assert.throws(() => x.invoke('plan.get', { projectId: p.id, versionId: first.id }), /功能|属于/);
});

// Catches comparing a frozen document against edited or newly selected materials.
test('documents freeze source metadata and materials, and forks retain that snapshot after list edits', t => {
  const x = setup(t), p = materialsFixture(x, x.project()), first = x.apply(p.id);
  assert.equal(first.materialSnapshot.materialBatchId, p.activeBatchId);
  assert.equal(first.materialSnapshot.materialsRevision, 3);
  assert.equal(first.materialSnapshot.name, 'V1'); assert.equal(first.materialSnapshot.expectedCount, 2);
  assert.deepEqual(first.materialSnapshot.materials.map(row => row.id), ['cover', 'detail']);
  x.invoke('project.materials.update', { projectId: p.id, revision: 3, selectedIds: ['detail'] });
  confirm(x, p, first);
  const other = nextList(x, project(x, p.id));
  x.invoke('project.update', { id: p.id, expectedCount: 9 });
  const fork = x.invoke('plan.update', { projectId: p.id, versionId: first.id, itemId: 'detail', changes: { finalPrompt: '冻结来源后修改' } });
  assert.deepEqual(fork.materialSnapshot, first.materialSnapshot); assert.equal(fork.materialBatchId, p.activeBatchId);
  assert.deepEqual(x.store().get('planVersions', first.id).materialSnapshot, first.materialSnapshot);
  confirm(x, other, fork); assert.equal(project(x, p.id).generationVersionId, fork.id);
});

// Catches feeding a previous document to the model and asking it to merge it.
test('new document generation uses current selected materials without including the previous document', async t => {
  const x = setup(t), p = materialsFixture(x, x.project());
  x.apply(p.id, candidate({ title: 'OLD_DOCUMENT_MUST_NOT_MERGE', items: candidate().items.map(row => ({ ...row, finalPrompt: 'OLD_DOCUMENT_MUST_NOT_MERGE' })) }));
  const task = x.generate(p.id, { autoApply: true }); await x.idle();
  assert.equal(x.store().get('tasks', task.id).status, 'succeeded');
  assert.equal(task.snapshot.planContext.currentPlan, null);
  assert.ok(!JSON.stringify(x.calls[0].messages).includes('OLD_DOCUMENT_MUST_NOT_MERGE'));
  const versions = x.invoke('plan.list', { projectId: p.id });
  assert.equal(versions.length, 2); assert.deepEqual(versions.at(-1).materialSnapshot.materials.map(row => row.id), ['cover', 'detail']);
  assert.equal(project(x, p.id).generationVersionId, null);
});

// Catches requiring the current live list instead of the handed-off document source.
test('handed-off document executes from a deleted source list while the function remains alive', async t => {
  const x = setup(t), input = await x.ready(), p = project(x, input.projectId), sourceId = p.activeBatchId;
  nextList(x, p);
  x.invoke('project.batch.delete', { projectId: p.id, batchId: sourceId, confirm: true });
  const preview = await x.invoke('batch.prepare', { ...input, versionId: undefined });
  assert.equal(preview.versionId, input.versionId); assert.equal(preview.materialBatchId, sourceId);
  const run = await x.invoke('batch.start', { ...input, versionId: undefined, requestId: 'deleted-source-run' }); await x.idle();
  assert.equal(x.invoke('batch.get', { runId: run.id }).status, 'completed');
  assert.ok(x.store().list('tasks').filter(row => row.purpose === 'batch').every(row => row.materialBatchId === sourceId));
  const output = x.invoke('batch.get', { runId: run.id }).outputs[0];
  assert.equal(x.invoke('batch.output.choose', { projectId: p.id, materialBatchId: sourceId, itemId: output.itemId, outputId: output.id, action: 'adopt' }).items[0].currentOutputId, output.id);
  const redoInput = { ...input, materialBatchId: sourceId, selections: [{ itemId: output.itemId, currentOutputId: output.id }], requestId: 'deleted-source-original-redo' };
  assert.equal((await x.invoke('batch.redoSelected.prepare', redoInput)).items.length, 1);
  const redo = await x.invoke('batch.redoSelected.start', redoInput); await x.idle();
  assert.equal(x.invoke('batch.get', { runId: redo.id }).status, 'completed');
  x.invoke('project.functionBatch.create', { projectId: p.id, requestId: 'cross-function' });
  await assert.rejects(x.invoke('batch.prepare', input), /功能|属于|确认|发送/);
  x.invoke('project.functionBatch.delete', { projectId: p.id, functionBatchId: p.activeFunctionBatchId, confirm: true });
  await assert.rejects(x.invoke('batch.start', { ...input, materialBatchId: sourceId, requestId: 'dead-owner' }), /删除|功能/);
});

// Catches automatically sending another confirmed document when the sent one is deleted.
test('deleting the sent document clears handoff without silently sending the remaining confirmed revision', async t => {
  const x = setup(t), input = await x.ready(), p = project(x, input.projectId), first = x.invoke('plan.get', input);
  const second = x.invoke('plan.update', { projectId: p.id, versionId: first.id, itemId: first.items[0].itemId, changes: { finalPrompt: '第二版' } });
  confirm(x, p, second);
  x.invoke('plan.delete', { projectId: p.id, versionId: second.id, confirm: true });
  assert.equal(project(x, p.id).generationVersionId, null);
  await assert.rejects(x.invoke('batch.prepare', { ...input, versionId: undefined }), /确认|发送|文档/);
  x.reopen(); assert.equal(project(x, p.id).generationVersionId, null);
});

// Catches bypassing an explicit handoff by supplying another confirmed revision ID.
test('explicit execution version must be handed off again before a new run can use it', async t => {
  const x = setup(t), input = await x.ready(), p = project(x, input.projectId), first = x.invoke('plan.get', input);
  const second = x.invoke('plan.update', { projectId: p.id, versionId: first.id, itemId: first.items[0].itemId, changes: { finalPrompt: '第二版已确认文档' } });
  confirm(x, p, second);
  await assert.rejects(x.invoke('batch.prepare', input), /发送|交接/);
  confirm(x, p, first);
  assert.equal((await x.invoke('batch.prepare', input)).versionId, first.id);
});

// Catches losing legacy list-owned pointers or re-sending a fallback on reopen.
test('legacy list pointers seed function document pointers once and survive restart and backup', async t => {
  const x = setup(t), input = await x.ready(), p = project(x, input.projectId), second = x.apply(p.id);
  const legacy = x.store().get('projects', p.id);
  legacy.functionBatches = legacy.functionBatches.map(({ draftVersionId, confirmedVersionId, generationVersionId, ...row }) => row);
  legacy.materialBatches = legacy.materialBatches.map(row => ({ ...row, draftVersionId: second.id, confirmedVersionId: input.versionId }));
  legacy.draftVersionId = second.id; legacy.confirmedVersionId = input.versionId; delete legacy.generationVersionId;
  x.store().put('projects', legacy); x.reopen();
  const migrated = project(x, p.id);
  assert.equal(owner(migrated).draftVersionId, second.id); assert.equal(owner(migrated).confirmedVersionId, input.versionId);
  assert.equal(owner(migrated).generationVersionId, input.versionId);
  nextList(x, migrated); const fork = x.invoke('plan.update', { projectId: p.id, versionId: second.id, itemId: 'cover', changes: { finalPrompt: '跨清单备份' } });
  confirm(x, p, fork); x.invoke('project.batch.delete', { projectId: p.id, batchId: p.activeBatchId, confirm: true });
  const destination = path.join(x.outputDirectory, 'independent-backup'); await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(project(x, p.id).generationVersionId, fork.id);
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id, versionId: fork.id }).materialSnapshot, fork.materialSnapshot);
});

// Catches authorization awaits starting an obsolete paid run and locking the UI's list instead of the document source.
test('pending start rechecks handed-off revision and locks its actual source after authorization', async t => {
  let held = false, entered, release;
  const waitEntered = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const x = setup(t, {}, { validateOutputDirectory: async () => { if (held) { held = false; entered(); await gate; } return true; } });
  const input = await x.ready(1), p = project(x, input.projectId), first = x.invoke('plan.get', input);
  const second = x.invoke('plan.update', { projectId: p.id, versionId: first.id, itemId: first.items[0].itemId, changes: { finalPrompt: '授权等待期间新交接的版本' } });
  const active = nextList(x, p); held = true;
  const start = x.invoke('batch.start', { ...input, materialBatchId: active.activeBatchId, requestId: 'pending-handoff-race' });
  await waitEntered;
  confirm(x, p, second);
  assert.throws(() => x.invoke('plan.delete', { projectId: p.id, versionId: first.id, confirm: true }), /进行|活动/);
  release();
  await assert.rejects(start, /变化|发送|交接/);
  assert.equal(x.store().list('batchRuns').length, 0); assert.equal(x.calls.length, 0);
});

// Catches an unsent draft changing compatibility checks for the document in the generation panel.
test('reuse validates the handed-off source document even after an unsent size edit', async t => {
  const x = setup(t), input = await x.ready(1), p = project(x, input.projectId), sourceId = p.activeBatchId;
  const run = await x.invoke('batch.start', { ...input, requestId: 'reuse-pinned-origin' }); await x.idle();
  const output = x.invoke('batch.get', { runId: run.id }).outputs[0];
  x.invoke('batch.output.choose', { projectId: p.id, materialBatchId: sourceId, itemId: output.itemId, outputId: output.id, action: 'adopt' });
  const target = nextList(x, p);
  x.invoke('project.update', { id: p.id, expectedCount: 1 });
  const version = x.apply(p.id, candidate({ expectedCount: 1, items: [candidate().items[0]] }));
  confirm(x, target, version);
  x.invoke('project.batch.delete', { projectId: p.id, batchId: sourceId, confirm: true });
  const reuse = { projectId: p.id, materialBatchId: target.activeBatchId, itemId: version.items[0].itemId, sourceOutputId: output.id };
  x.invoke('project.material.reuse', reuse);
  x.invoke('plan.update', { projectId: p.id, versionId: version.id, itemId: version.items[0].itemId, changes: { size: '1024x1536' } });
  x.invoke('project.material.reuse', reuse);
  const selection = project(x, p.id).materialBatches.find(row => row.id === target.activeBatchId).resultSelections[version.items[0].itemId];
  assert.equal(selection.targetPlanVersionId, version.id); assert.equal(selection.targetSize, '1024x1024');
});
