const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const requestId = () => crypto.randomUUID();
function fixture(t, overrides = {}, native = {}) {
  const f = setup(t, overrides, native);
  f.get = projectId => f.invoke('project.get', { id: projectId });
  f.scope = p => ({ projectId: p.id, materialBatchId: p.activeBatchId });
  f.create = (p, extra = {}) => f.invoke('plan.create', { ...f.scope(p), requestId: requestId(), ...extra });
  f.remove = (p, versionId) => f.invoke('plan.delete', { ...f.scope(p), versionId });
  f.removeBatch = p => f.invoke('project.batch.delete', f.scope(p));
  f.seed = () => {
    const p = f.project();
    f.store().put('projects', { ...p, materials: [
      { id: 'cover', name: '封面', group: '介绍', description: '白色桌面', selected: true, sourceAssetIds: [] },
      { id: 'detail', name: '细节', group: '', description: '', selected: false, sourceAssetIds: [] },
    ], materialsRevision: 3, expectedCount: 1 });
    return f.invoke('state.get').projects.find(row => row.id === p.id);
  };
  return f;
}

test('local document copies selections, binds history, stays unconfirmed and is request-idempotent', t => {
  const f = fixture(t), p = f.seed(), req = requestId();
  const v = f.create(p, { requestId: req });
  assert.equal(f.calls.length, 0); assert.equal(v.materialListId, p.activeMaterialListId); assert.equal(v.materialsRevision, 3);
  assert.equal(v.confirmedAt, null); assert.equal(v.confirmedModelBindingId, null); assert.equal(v.expectedCount, 1);
  assert.deepEqual(v.items.map(i => [i.itemId, i.name, i.group, i.description, i.baseInstruction, i.finalPrompt, i.count]), [['cover', '封面', '介绍', '白色桌面', '', '', 1]]);
  assert.ok(v.validationErrors.some(e => e.field === 'finalPrompt')); assert.equal(f.get(p.id).draftVersionId, v.id);
  assert.deepEqual(f.create(p, { requestId: req }), v); assert.equal(f.store().list('planVersions').length, 1);
  const other = f.invoke('project.batch.create', { projectId: p.id, requestId: requestId() });
  assert.throws(() => f.create(other, { requestId: req }), /请求标识/);
  assert.throws(() => f.create(f.seed(), { requestId: req }), /请求标识/);
  f.reopen(); assert.deepEqual(f.create(p, { requestId: req }), v);
});

test('blank local draft can be edited incrementally; blank prompts still cannot confirm', t => {
  const f = fixture(t), p = f.seed(), v = f.create(p);
  const next = f.invoke('plan.update', { ...f.scope(p), versionId: v.id, itemId: 'cover', changes: { size: '1024x1024' } });
  assert.equal(next.items[0].finalPrompt, '');
  assert.throws(() => f.invoke('plan.confirm', { ...f.scope(p), versionId: next.id, modelBindingId: f.image.id }), /finalPrompt/);
  const complete = f.invoke('plan.update', { ...f.scope(p), versionId: next.id, itemId: 'cover', changes: { finalPrompt: '白色桌面上的花瓶' } });
  assert.ok(f.invoke('plan.confirm', { ...f.scope(p), versionId: complete.id, modelBindingId: f.image.id }).confirmedAt);
});

test('create/delete reject empty selection, archive and project activity atomically', t => {
  const f = fixture(t), p = f.seed(), v = f.create(p);
  const operations = [() => f.create(p), () => f.remove(p, v.id), () => f.removeBatch(p)];
  f.invoke('project.archive', { id: p.id });
  for (const operation of operations) { const before = f.store().exportData(); assert.throws(operation, /归档/); assert.deepEqual(f.store().exportData(), before); }
  f.invoke('project.restore', { id: p.id });
  for (const status of ['queued', 'running']) {
    f.store().put('tasks', { id: 'busy', projectId: p.id, status });
    for (const operation of operations) { const before = f.store().exportData(); assert.throws(operation, /活动/); assert.deepEqual(f.store().exportData(), before); }
  }
  f.store().delete('tasks', 'busy');
  for (const status of ['running', 'pausing']) {
    f.store().put('batchRuns', { id: 'busy', projectId: p.id, status });
    for (const operation of operations) { const before = f.store().exportData(); assert.throws(operation, /活动|运行/); assert.deepEqual(f.store().exportData(), before); }
  }
  f.store().delete('batchRuns', 'busy');
  f.invoke('project.materials.update', { ...f.scope(p), revision: 3, selectedIds: [] });
  const before = f.store().exportData(); assert.throws(() => f.create(p), /选择|选中/); assert.deepEqual(f.store().exportData(), before);
});

test('document tombstones filter lists, roll back pointers, clear confirmation and retain numbering', t => {
  const f = fixture(t), p = f.seed();
  const first = f.create(p), middle = f.create(p), last = f.create(p);
  const complete = f.invoke('plan.update', { ...f.scope(p), versionId: last.id, itemId: 'cover', changes: { finalPrompt: '白桌花瓶' } });
  f.invoke('plan.confirm', { ...f.scope(p), versionId: complete.id, modelBindingId: f.image.id });
  f.invoke('project.materials.update', { ...f.scope(p), revision: 3, selectedIds: ['cover'], confirm: true });
  f.remove(p, middle.id); assert.equal(f.get(p.id).draftVersionId, complete.id);
  let saved = f.remove(p, complete.id);
  assert.equal(saved.draftVersionId, last.id); assert.equal(saved.confirmedVersionId, null); assert.equal(saved.materialsConfirmedRevision, null);
  f.remove(p, last.id); saved = f.remove(p, first.id);
  assert.equal(saved.draftVersionId, null); assert.equal(saved.confirmedVersionId, null); assert.deepEqual(f.invoke('plan.list', f.scope(p)), []);
  const before = f.store().exportData(); assert.deepEqual(f.remove(p, first.id), saved); assert.deepEqual(f.store().exportData(), before);
  assert.equal(f.store().list('planVersions').length, 4);
  for (const row of f.store().list('planVersions')) assert.ok(Number.isFinite(Date.parse(row.deletedAt)));
  assert.ok(f.create(p).version > complete.version);
});

test('deleting an unconfirmed draft preserves an independent material confirmation', t => {
  const f = fixture(t), p = f.seed(), first = f.create(p), last = f.create(p);
  f.invoke('project.materials.update', { ...f.scope(p), revision: 3, selectedIds: ['cover'], confirm: true });
  const saved = f.remove(p, first.id);
  assert.equal(saved.draftVersionId, last.id); assert.equal(saved.materialsConfirmedRevision, 3);
});

test('deletion during resume authorization rejects before changing historical run state', async t => {
  let gate = false, release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const f = fixture(t, {}, { validateOutputDirectory: async () => {
    if (!gate) return true;
    entered(); return new Promise(resolve => { release = () => resolve(true); });
  } });
  const input = await f.ready(2), run = await f.invoke('batch.start', { ...input, requestId: requestId(), batchSize: 1 });
  await f.idle(); gate = true;
  const resuming = f.invoke('batch.resume', { runId: run.id, ...input });
  await waiting;
  try {
    f.remove(f.get(input.projectId), input.versionId);
    const before = f.store().exportData(); release();
    await assert.rejects(resuming, /删除/); assert.deepEqual(f.store().exportData(), before);
  } finally { release?.(); await f.idle(); }
});

test('confirmed fallback stays in batch; deletion rejects foreign ownership', t => {
  const f = fixture(t), p = f.project();
  const v1 = f.apply(p.id); f.invoke('plan.confirm', { projectId: p.id, versionId: v1.id, modelBindingId: f.image.id });
  const v2 = f.apply(p.id); f.invoke('plan.confirm', { projectId: p.id, versionId: v2.id, modelBindingId: f.image.id });
  const other = f.invoke('project.batch.create', { projectId: p.id, requestId: requestId() }), foreign = f.apply(p.id), foreignProject = f.project();
  const before = f.store().exportData();
  assert.throws(() => f.remove(p, foreign.id), /不属于/); assert.throws(() => f.remove(foreignProject, v1.id), /不属于/);
  assert.deepEqual(f.store().exportData(), before);
  const saved = f.remove(p, v2.id), batch = saved.materialBatches.find(b => b.id === p.activeBatchId);
  assert.equal(saved.activeBatchId, other.activeBatchId); assert.equal(saved.draftVersionId, foreign.id);
  assert.equal(batch.draftVersionId, v1.id); assert.equal(batch.confirmedVersionId, v1.id);
});

test('deleted document blocks mutation and execution but keeps output history and files', async t => {
  const f = fixture(t), input = await f.ready(2);
  const run = await f.invoke('batch.start', { ...input, requestId: requestId(), batchSize: 1 }); await f.idle();
  const p = f.get(input.projectId), history = f.invoke('batch.get', { runId: run.id }), output = history.outputs[0];
  const asset = f.store().get('assets', output.assetId), bytes = fs.readFileSync(path.join(f.store().assetsDirectory, asset.fileName));
  f.remove(p, input.versionId); const before = f.store().exportData(), calls = f.calls.length;
  for (const method of ['plan.update', 'plan.confirm', 'plan.exportMarkdown']) assert.throws(() => f.invoke(method, { ...input, versionId: input.versionId }), /删除/);
  for (const [method, payload] of [
    ['batch.prepare', input], ['batch.start', { ...input, requestId: requestId() }],
    ['batch.redo', { runId: run.id, itemId: 'item-1', requestId: requestId() }], ['batch.resume', { runId: run.id }],
    ['batch.redoSelected.prepare', { ...f.scope(p), selections: [{ itemId: 'item-1', currentOutputId: output.id }] }],
  ]) await assert.rejects(Promise.resolve().then(() => f.invoke(method, payload)), /删除/);
  assert.equal(f.calls.length, calls); assert.deepEqual(f.store().exportData(), before);
  assert.ok(f.invoke('plan.get', { ...input, versionId: input.versionId }).deletedAt); assert.deepEqual(f.invoke('batch.get', { runId: run.id }), history);
  assert.ok(f.invoke('batch.results', f.scope(p)).items[0].history.length);
  assert.deepEqual(fs.readFileSync(path.join(f.store().assetsDirectory, asset.fileName)), bytes); assert.ok(fs.existsSync(output.actualPath));
});

for (const [name, deleteNumbers, expected] of [
  ['trailing deleted batches', [2, 3], [1, 2]],
  ['a gap below a surviving batch', [2], [1, 3, 4]],
]) test(`new batch numbering follows visible maximum after ${name}`, t => {
  const f = fixture(t), first = f.project();
  const second = f.invoke('project.batch.create', { projectId: first.id, requestId: requestId() });
  const third = f.invoke('project.batch.create', { projectId: first.id, requestId: requestId() });
  for (const number of deleteNumbers) f.removeBatch(number === 2 ? second : third);
  f.reopen();
  const before = f.get(first.id).materialBatches;
  const req = requestId(), saved = f.invoke('project.batch.create', { projectId: first.id, requestId: req });
  const added = saved.materialBatches.find(b => b.id === saved.activeBatchId);
  assert.deepEqual(saved.materialBatches.filter(b => !b.deletedAt).map(b => b.number), expected);
  assert.equal(added.name, `V${expected.at(-1)}`);
  assert.ok(before.every(b => b.id !== added.id));
  assert.deepEqual(saved.materialBatches.slice(0, -1), before);
  assert.deepEqual(f.invoke('project.batch.create', { projectId: first.id, requestId: req }), saved);
  f.reopen(); assert.deepEqual(f.get(first.id).materialBatches, saved.materialBatches);
});

test('batch deletion retains audit, isolates other batches and resets an empty list to batch 1', async t => {
  const f = fixture(t), input = await f.ready(1);
  const run = await f.invoke('batch.start', { ...input, requestId: requestId() }); await f.idle();
  const p1 = f.get(input.projectId), original = structuredClone(p1.materialBatches[0]);
  const p2 = f.invoke('project.batch.create', { projectId: p1.id, requestId: requestId() }), p3 = f.invoke('project.batch.create', { projectId: p1.id, requestId: requestId() });
  let saved = f.removeBatch(p2); assert.equal(saved.activeBatchId, p3.activeBatchId); assert.deepEqual(saved.materialBatches[0], original);
  assert.ok(saved.materialBatches.find(b => b.id === p2.activeBatchId).deletedAt);
  saved = f.removeBatch(p3); assert.equal(saved.activeBatchId, p1.activeBatchId);
  saved = f.removeBatch(p1); assert.equal(saved.materialBatches.at(-1).number, 1); assert.deepEqual(saved.materials, []);
  const before = f.store().exportData(); assert.deepEqual(f.removeBatch(p1), saved); assert.deepEqual(f.store().exportData(), before);
  assert.throws(() => f.invoke('project.batch.select', { projectId: p1.id, batchId: p1.activeBatchId }), /删除/);
  assert.throws(() => f.removeBatch({ id: f.project().id, activeBatchId: p1.activeBatchId }), /不属于/);
  assert.throws(() => f.invoke('project.update', { id: p1.id, materialBatchId: p1.activeBatchId, summary: '复活' }), /删除/);
  assert.throws(() => f.invoke('plan.apply', { ...f.scope(p1), candidate: candidate() }), /删除/);
  assert.equal(f.invoke('batch.get', { runId: run.id }).outputs.length, 1); assert.equal(f.invoke('batch.results', f.scope(p1)).items[0].history.length, 1);
  assert.ok(fs.existsSync(f.store().list('batchOutputs')[0].actualPath));
  f.reopen(); assert.equal(f.get(p1.id).activeBatchId, saved.activeBatchId);
  assert.equal(f.invoke('project.batch.create', { projectId: p1.id, requestId: requestId() }).materialBatches.at(-1).number, 2);
});

test('backup roundtrip preserves reused batch numbers and keeps deleted outputs scoped by ID', async t => {
  const f = fixture(t), input = await f.ready(1);
  const run = await f.invoke('batch.start', { ...input, requestId: requestId() }); await f.idle();
  const first = f.get(input.projectId), history = f.invoke('batch.get', { runId: run.id });
  const second = f.invoke('project.batch.create', { projectId: first.id, requestId: requestId() });
  f.removeBatch(first); f.removeBatch(second);
  const current = f.get(first.id), active = current.materialBatches.find(b => b.id === current.activeBatchId);
  assert.notEqual(active.id, first.activeBatchId);
  // Model repeated number reuse independently of the allocation assertions above.
  f.store().put('projects', { ...current, materialBatches: current.materialBatches.map(b => b.id === active.id ? { ...b, number: 1, name: 'V1' } : b) });
  const before = f.store().exportData(), destination = path.join(f.outputDirectory, 'reused-batch-numbers');
  await createBackup({ store: f.store(), destination });
  await restoreBackup({ store: f.store(), source: destination });
  assert.deepEqual(f.store().exportData(), before);
  assert.deepEqual(f.invoke('batch.get', { runId: run.id }), history);
  f.reopen();
  assert.deepEqual(f.get(first.id).materialBatches, before.tables.projects.find(p => p.id === first.id).materialBatches);
  assert.deepEqual(f.invoke('batch.get', { runId: run.id }).outputs, history.outputs);
  assert.equal(f.invoke('batch.results', f.scope(first)).items[0].currentOutputId, history.outputs[0].id);
  assert.deepEqual(f.invoke('batch.results', f.scope(current)).items, []);
  assert.ok(fs.existsSync(history.outputs[0].actualPath));
});

for (const [name, mutate] of [
  ['duplicate visible batch numbers', batches => { batches.at(-1).number = 1; }],
  ['a duplicate ID on a deleted batch', batches => { batches[1].id = batches[0].id; }],
  ['an invalid number on a deleted batch', batches => { batches[1].number = 0; }],
]) test(`restore rejects ${name} even when deleted batches exist`, async t => {
  const f = fixture(t), first = f.project();
  const second = f.invoke('project.batch.create', { projectId: first.id, requestId: requestId() });
  f.invoke('project.batch.create', { projectId: first.id, requestId: requestId() }); f.removeBatch(second);
  const before = f.store().exportData(), destination = path.join(f.outputDirectory, 'invalid-batch-number');
  await createBackup({ store: f.store(), destination });
  tamper(destination, tables => mutate(tables.projects.find(p => p.id === first.id).materialBatches));
  await assert.rejects(restoreBackup({ store: f.store(), source: destination }), /批次|恢复未完成/);
  assert.deepEqual(f.store().exportData(), before);
});

test('canceled delayed planning replies cannot restore a deleted batch', async t => {
  for (const method of ['project.chat', 'plan.generate']) {
    let release;
    const f = fixture(t, { chat: async () => new Promise(resolve => { release = () => resolve({ text: JSON.stringify(method === 'project.chat' ? { reply: '晚回复', materials: [{ id: 'late', name: '晚到', description: '', sourceAssetIds: [] }], plan: candidate() } : candidate()) }); }) });
    const p = f.seed(), task = f.invoke(method, { ...f.scope(p), modelBindingId: f.chat.id, requestId: requestId(), prompt: '整理素材', autoApply: true });
    await new Promise(setImmediate);
    try {
      f.invoke('task.cancel', { id: task.id });
      // Model a persisted terminal cancellation while an adapter ignores abort;
      // deletion must stay safe even if that obsolete completion arrives later.
      f.store().put('tasks', { ...f.store().get('tasks', task.id), status: 'cancelled' });
      f.removeBatch(p); const before = f.get(p.id);
      release(); await f.idle(); assert.deepEqual(f.get(p.id), before); assert.equal(f.store().list('planVersions').length, 0);
    } finally { release?.(); await f.idle(); }
  }
});

async function currentDocument(f, twoItems = false) {
  let p = f.seed();
  if (twoItems) p = f.invoke('project.materials.update', { ...f.scope(p), revision: p.materialsRevision, selectedIds: ['cover', 'detail'] });
  let version = f.create(p);
  for (const item of version.items) version = f.invoke('plan.update', { ...f.scope(p), versionId: version.id, itemId: item.itemId, changes: { scene: '白桌', finalPrompt: `原始画面 ${item.itemId}` } });
  version = f.invoke('plan.confirm', { ...f.scope(p), versionId: version.id, modelBindingId: f.image.id });
  const authorization = await f.invoke('batch.pickDirectory', {});
  return { p, version, input: { ...f.scope(p), versionId: version.id, modelBindingId: f.image.id, outputDirectory: authorization.directory, outputAuthorizationId: authorization.authorizationId } };
}
function changeSelection(f, p) {
  return f.invoke('project.materials.update', { ...f.scope(p), revision: p.materialsRevision, selectedIds: p.expectedCount === 2 ? ['cover'] : ['cover', 'detail'] });
}

test('current prepare and start reject a confirmed document after materials revision changes', async t => {
  const f = fixture(t), { p, version, input } = await currentDocument(f);
  const changed = changeSelection(f, p); assert.ok(changed.materialsRevision > version.materialsRevision);
  const before = f.store().exportData();
  for (const method of ['batch.prepare', 'batch.start']) await assert.rejects(f.invoke(method, { ...input, requestId: requestId() }), /过期|素材清单已变化/);
  assert.equal(f.calls.length, 0); assert.deepEqual(f.store().exportData(), before);
});

for (const [method, gateAt, mutation] of [
  ['batch.prepare', 1, 'revision'], ['batch.start', 2, 'revision'], ['batch.prepare', 1, 'delete'],
]) test(`${method} rechecks ${mutation} after output authorization`, async t => {
  let count = 0, armed = false, release, entered;
  const waiting = new Promise(resolve => { entered = resolve; });
  const f = fixture(t, {}, { validateOutputDirectory: async () => {
    if (!armed || ++count !== gateAt) return true;
    entered(); return new Promise(resolve => { release = () => resolve(true); });
  } });
  const { p, version, input } = await currentDocument(f); armed = true;
  const pending = f.invoke(method, { ...input, requestId: requestId() }); await waiting;
  try {
    if (mutation === 'delete') f.remove(p, version.id); else changeSelection(f, p);
    const before = f.store().exportData(); release();
    await assert.rejects(pending, mutation === 'delete' ? /删除/ : /过期|素材清单已变化/);
    assert.equal(f.calls.length, 0); assert.deepEqual(f.store().exportData(), before);
  } finally { release?.(); await f.idle(); }
});

test('changed materials do not invalidate frozen resume, historical redo or original replay', async t => {
  const f = fixture(t), { p, input } = await currentDocument(f, true);
  const run = await f.invoke('batch.start', { ...input, requestId: requestId(), batchSize: 1 }); await f.idle();
  assert.equal(f.invoke('batch.get', { runId: run.id }).status, 'paused');
  changeSelection(f, p);
  await f.invoke('batch.resume', { runId: run.id, ...input }); await f.idle();
  const finished = f.invoke('batch.get', { runId: run.id }); assert.equal(finished.status, 'completed');
  const output = finished.outputs.find(row => row.itemId === 'cover');
  const selection = { ...f.scope(p), selections: [{ itemId: 'cover', currentOutputId: output.id }] };
  assert.equal((await f.invoke('batch.redoSelected.prepare', selection)).canStart, true);
  await f.invoke('batch.redo', { runId: run.id, itemId: 'cover', requestId: requestId() }); await f.idle();
  await f.invoke('batch.redoSelected.start', { ...selection, ...input, requestId: requestId() }); await f.idle();
  assert.equal(f.calls.length, 4);
  assert.deepEqual(f.calls.map(call => call.prompt), ['原始画面 cover', '原始画面 detail', '原始画面 cover', '原始画面 cover']);
});

function tamper(destination, edit) {
  const dataPath = path.join(destination, 'data.json'), manifestPath = path.join(destination, 'manifest.json');
  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8')); edit(data.tables);
  const bytes = Buffer.from(JSON.stringify(data)); fs.writeFileSync(dataPath, bytes);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); manifest.data.bytes = bytes.length; manifest.data.sha256 = crypto.createHash('sha256').update(bytes).digest('hex'); fs.writeFileSync(manifestPath, JSON.stringify(manifest));
}

test('backup roundtrip retains tombstones, blank drafts, audit and legacy missing history fields', async t => {
  const f = fixture(t), input = await f.ready(1);
  await f.invoke('batch.start', { ...input, requestId: requestId() }); await f.idle(); const p = f.get(input.projectId);
  f.remove(p, input.versionId); f.removeBatch(p); f.create(f.seed());
  let before = f.store().exportData(), destination = path.join(f.outputDirectory, 'tombstones');
  await createBackup({ store: f.store(), destination }); await restoreBackup({ store: f.store(), source: destination }); assert.deepEqual(f.store().exportData(), before);
  const legacy = f.project(), row = f.store().get('projects', legacy.id); delete row.materialBatches; delete row.activeBatchId; delete row.materialLists; delete row.activeMaterialListId; delete row.resultSelections; delete row.outputChoices; f.store().put('projects', row);
  before = f.store().exportData(); destination = path.join(f.outputDirectory, 'legacy');
  await createBackup({ store: f.store(), destination }); await restoreBackup({ store: f.store(), source: destination }); assert.deepEqual(f.store().exportData(), before);
});

for (const [name, mutation] of [
  ['bad document deletion time', (tables, p, v) => { tables.planVersions.find(r => r.id === v.id).deletedAt = 'yesterday'; }],
  ['bad batch deletion time', (tables, p) => { tables.projects.find(r => r.id === p.id).materialBatches[0].deletedAt = 123; }],
  ['deleted active batch', (tables, p) => { tables.projects.find(r => r.id === p.id).materialBatches[0].deletedAt = new Date().toISOString(); }],
  ['deleted draft pointer', (tables, p, v) => { tables.planVersions.find(r => r.id === v.id).deletedAt = new Date().toISOString(); }],
  ['deleted confirmed pointer', (tables, p, v) => { const project = tables.projects.find(r => r.id === p.id); project.draftVersionId = null; project.materialBatches[0].draftVersionId = null; tables.planVersions.find(r => r.id === v.id).deletedAt = new Date().toISOString(); }],
]) test(`restore rejects ${name} before any writes`, async t => {
  const f = fixture(t), input = await f.ready(1), p = f.get(input.projectId), v = f.store().get('planVersions', input.versionId), before = f.store().exportData(), destination = path.join(f.outputDirectory, 'bad');
  await createBackup({ store: f.store(), destination }); tamper(destination, tables => mutation(tables, p, v));
  await assert.rejects(restoreBackup({ store: f.store(), source: destination }), /删除|文档|批次|恢复未完成/); assert.deepEqual(f.store().exportData(), before);
});
