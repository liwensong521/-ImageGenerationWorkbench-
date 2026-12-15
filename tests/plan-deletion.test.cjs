'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');
const { setup } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

const remove = (h, projectId, versionId, extra = {}) => h.invoke('plan.delete', { projectId, versionId, confirm: true, ...extra });

test('document deletion requires confirmation and scope, falls back through revisions and persists the empty state', async t => {
  const h = setup(t), p = h.project(), first = h.apply(p.id);
  h.invoke('plan.confirm', { projectId: p.id, versionId: first.id, modelBindingId: h.image.id });
  const second = h.invoke('plan.update', { projectId: p.id, versionId: first.id, commonRequirements: '第二版风格' });
  h.invoke('plan.confirm', { projectId: p.id, versionId: second.id, modelBindingId: h.image.id });
  const draft = h.invoke('plan.update', { projectId: p.id, versionId: second.id, commonRequirements: '未确认草稿' });
  assert.throws(() => remove(h, p.id, second.id, { confirm: false }), /确认删除/);
  const other = h.project();
  assert.throws(() => remove(h, other.id, second.id), /不属于此项目/);
  const sibling = h.invoke('project.functionBatch.create', { projectId: p.id, requestId: crypto.randomUUID() });
  assert.throws(() => remove(h, p.id, second.id, { materialBatchId: sibling.activeBatchId }), /不属于此功能/);
  const scope = { materialBatchId: p.activeBatchId };
  const saved = remove(h, p.id, second.id, scope);
  const list = saved.functionBatches.find(b => b.id === p.activeFunctionBatchId);
  assert.equal(list.draftVersionId, draft.id); assert.equal(list.confirmedVersionId, first.id);
  assert.equal(saved.activeBatchId, sibling.activeBatchId);
  assert.deepEqual(h.invoke('plan.list', { projectId: p.id, ...scope }).map(v => v.id), [first.id, draft.id]);
  assert.ok(h.store().get('planVersions', second.id).deletedAt);
  const replacement = h.invoke('plan.update', { projectId: p.id, ...scope, versionId: draft.id, commonRequirements: '重新占用 v2' });
  assert.equal(replacement.version, 2);
  const destination = path.join(h.outputDirectory, 'reused-plan-number');
  await createBackup({ store: h.store(), destination });
  await restoreBackup({ store: h.store(), source: destination }); h.reopen();
  assert.equal(h.store().get('planVersions', replacement.id).version, 2);
  remove(h, p.id, replacement.id, scope);
  for (const method of ['plan.get', 'plan.update', 'plan.confirm', 'plan.exportMarkdown']) {
    assert.throws(() => h.invoke(method, { projectId: p.id, versionId: second.id, modelBindingId: h.image.id, ...scope }), /已删除/);
  }
  remove(h, p.id, draft.id, scope);
  assert.equal(h.invoke('plan.get', { projectId: p.id, ...scope }).id, first.id);
  remove(h, p.id, first.id, scope);
  remove(h, p.id, first.id, scope); // A repeated receipt must not delete another version.
  h.reopen();
  assert.deepEqual(h.invoke('plan.list', { projectId: p.id, ...scope }), []);
  const empty = h.store().get('projects', p.id).functionBatches.find(b => b.id === p.activeFunctionBatchId);
  assert.equal(empty.draftVersionId, null); assert.equal(empty.confirmedVersionId, null);
  assert.equal(empty.generationVersionId, null);
});

test('deleting an instruction preserves generated images and immutable request snapshots', async t => {
  const h = setup(t), ready = await h.ready(1);
  const run = await h.invoke('batch.start', { ...ready, requestId: crypto.randomUUID() }); await h.idle();
  const outputs = h.store().list('batchOutputs'), tasks = h.store().list('tasks');
  remove(h, ready.projectId, ready.versionId);
  assert.deepEqual(h.store().list('batchOutputs'), outputs); assert.deepEqual(h.store().list('tasks'), tasks);
  assert.equal(h.store().get('batchRuns', run.id).planVersionId, ready.versionId);
  assert.equal(h.invoke('batch.results', { projectId: ready.projectId }).items[0].currentOutputId, outputs[0].id);
  await assert.rejects(h.invoke('batch.prepare', ready), /已删除/);
});

test('document deletion rejects active requests, pending batch starts and archived projects', async t => {
  let release, blocked = false;
  const h = setup(t, {}, { validateOutputDirectory: () => blocked ? new Promise(resolve => { release = value => { blocked = false; resolve(value); }; }) : true });
  const ready = await h.ready(1); blocked = true;
  const pending = h.invoke('batch.start', { ...ready, requestId: crypto.randomUUID() });
  await new Promise(resolve => setImmediate(resolve));
  try { assert.throws(() => remove(h, ready.projectId, ready.versionId), /进行|活动/); }
  finally { release(true); }
  await pending; await h.idle();
  const project = h.store().get('projects', ready.projectId);
  h.store().put('tasks', { id: crypto.randomUUID(), projectId: project.id, materialBatchId: project.activeBatchId, status: 'running' });
  assert.throws(() => remove(h, project.id, ready.versionId), /活动/);
  for (const task of h.store().list('tasks').filter(row => row.status === 'running')) h.store().put('tasks', { ...task, status: 'cancelled' });
  h.invoke('project.archive', { id: project.id });
  assert.throws(() => remove(h, project.id, ready.versionId), /归档/);
});
