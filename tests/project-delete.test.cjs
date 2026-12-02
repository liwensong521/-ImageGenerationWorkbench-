const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, PNG } = require('./helpers/batch.cjs');
const { createStore } = require('../core/store.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const remove = (x, id) => x.invoke('project.delete', { id, confirm: true });

// Missing a cascade, deleting shared content, or rewriting history breaks this real-store round trip.
test('deletes the owned graph, preserves shared content and output files, and backs up/restores cleanly', async t => {
  const x = setup(t);
  const input = await x.ready(1);
  const run = await x.invoke('batch.start', { ...input, requestId: 'delete-generated' });
  await x.idle();
  const project = x.invoke('project.get', { id: input.projectId });
  const asset = x.store().list('assets')[0];
  const output = x.store().list('batchOutputs')[0];
  const other = x.project({ sourceConversationId: project.conversationId });
  x.invoke('project.update', { id: other.id, referenceAssetIds: [asset.id] });
  x.store().put('documents', { id: 'shared-doc', fileName: 'shared.txt', format: 'txt', text: 'shared', charCount: 6, bytes: 6 });
  x.store().put('messages', { id: 'shared-message', conversationId: other.conversationId, role: 'user', content: 'keep', assetIds: [asset.id], documentIds: ['shared-doc'] });
  x.store().put('messages', { id: 'owned-document-message', conversationId: project.conversationId, role: 'user', content: 'remove', documentIds: ['shared-doc'] });
  const otherBefore = x.store().get('projects', other.id);
  const outputBytes = fs.readFileSync(output.actualPath);
  assert.deepEqual(remove(x, project.id), { deleted: true, id: project.id });
  for (const table of ['projects', 'conversations', 'messages', 'tasks', 'planVersions', 'batchRuns', 'batchOutputs']) {
    assert.equal(x.store().list(table).some(row => row.id === project.id || row.projectId === project.id || row.conversationId === project.conversationId || row.id === project.conversationId || row.runId === run.id), false, table);
  }
  assert.deepEqual(x.store().get('projects', other.id), otherBefore);
  assert.ok(x.store().get('messages', 'shared-message'));
  assert.equal(x.store().get('documents', 'shared-doc').text, 'shared');
  const retained = x.store().get('assets', asset.id);
  for (const field of ['projectId', 'conversationId', 'taskId', 'runId', 'itemId', 'planVersionId', 'planVersion']) assert.equal(retained[field], null, field);
  assert.deepEqual(retained.snapshot, asset.snapshot);
  assert.deepEqual(fs.readFileSync(path.join(x.store().assetsDirectory, asset.fileName)), PNG);
  assert.deepEqual(fs.readFileSync(output.actualPath), outputBytes);
  const destination = path.join(x.outputDirectory, 'backup-after-delete');
  await createBackup({ store: x.store(), destination });
  const restored = createStore({ directory: path.join(x.directory, 'restore-target') });
  try {
    assert.equal((await restoreBackup({ store: restored, source: destination })).restored, true);
    assert.deepEqual(restored.exportData(), x.store().exportData());
    assert.deepEqual(fs.readFileSync(path.join(restored.assetsDirectory, asset.fileName)), PNG);
  } finally { restored.close(); }
});

// Confirmation must be literal true; invalid IDs must never become successful no-ops.
test('requires explicit confirmation and a legal id without mutating the store', t => {
  const x = setup(t), p = x.project();
  const before = x.store().exportData();
  for (const confirm of [undefined, false, 'true', 1]) assert.throws(() => x.invoke('project.delete', { id: p.id, confirm }), /确认/);
  for (const id of ['', '../bad', null, 'a'.repeat(129)]) assert.throws(() => remove(x, id), /ID|无效/);
  assert.deepEqual(x.store().exportData(), before);
});

test('deletes archived projects and repeats missing legal ids idempotently', t => {
  const x = setup(t), p = x.project();
  x.invoke('project.archive', { id: p.id });
  assert.deepEqual(remove(x, p.id), { deleted: true, id: p.id });
  const after = x.store().exportData();
  assert.deepEqual(remove(x, p.id), { deleted: true, id: p.id });
  assert.deepEqual(remove(x, 'never-created'), { deleted: true, id: 'never-created' });
  assert.deepEqual(x.store().exportData(), after);
});

for (const status of ['queued', 'running']) for (const association of ['projectId', 'conversationId']) {
  test(`blocks ${status} tasks owned through ${association}`, t => {
    const x = setup(t), p = x.project();
    x.store().put('tasks', { id: 'active-task', [association]: association === 'projectId' ? p.id : p.conversationId, status, snapshot: {} });
    const before = x.store().exportData();
    assert.throws(() => remove(x, p.id), /任务|进行|运行/);
    assert.deepEqual(x.store().exportData(), before);
  });
}
for (const status of ['running', 'pausing']) {
  test(`blocks ${status} batch runs without tasks`, t => {
    const x = setup(t), p = x.project();
    x.store().put('batchRuns', { id: 'active-run', projectId: p.id, status });
    const before = x.store().exportData();
    assert.throws(() => remove(x, p.id), /批次|进行|运行|暂停/);
    assert.deepEqual(x.store().exportData(), before);
  });
}

test('rolls back all deletions and asset detachments if a database write fails', async t => {
  const x = setup(t), input = await x.ready(1);
  await x.invoke('batch.start', { ...input, requestId: 'rollback-run' }); await x.idle();
  const before = x.store().exportData(), original = x.store().delete;
  x.store().delete = (table, id) => { if (table === 'projects') throw new Error('injected delete failure'); return original(table, id); };
  try { assert.throws(() => remove(x, input.projectId), /injected delete failure/); }
  finally { x.store().delete = original; }
  assert.deepEqual(x.store().exportData(), before);
  assert.deepEqual(remove(x, input.projectId), { deleted: true, id: input.projectId });
});

// A paused run can still be writing asynchronously; deletion must wait without blocking another project.
test('blocks an in-flight paused batch save but allows deletion of an unrelated project', async t => {
  let hold = false, release, entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const x = setup(t, {}, { validateOutputDirectory: async () => {
    if (hold) { hold = false; entered(); await new Promise(resolve => { release = resolve; }); }
    return true;
  } });
  const input = await x.ready(1);
  const run = await x.invoke('batch.start', { ...input, requestId: 'save-race' }); await x.idle();
  const storedRun = x.store().get('batchRuns', run.id), output = x.store().list('batchOutputs')[0];
  x.store().put('batchRuns', { ...storedRun, status: 'paused' });
  x.store().put('batchOutputs', { ...output, saveStatus: 'failed' });
  hold = true;
  const save = x.invoke('batch.retrySave', { outputId: output.id });
  await reached;
  try {
    const other = x.project();
    assert.deepEqual(remove(x, other.id), { deleted: true, id: other.id });
    assert.throws(() => remove(x, input.projectId), /批次|操作|进行/);
  } finally { release(); await save; }
  await x.idle();
  assert.deepEqual(remove(x, input.projectId), { deleted: true, id: input.projectId });
  await x.idle();
  assert.equal(x.store().list('batchOutputs').length, 0);
  assert.equal(x.store().list('batchRuns').length, 0);
});

test('blocks a batch start awaiting authorization before its run exists', async t => {
  let hold = false, release, entered;
  const reached = new Promise(resolve => { entered = resolve; });
  const x = setup(t, {}, { validateOutputDirectory: async () => {
    if (hold) { hold = false; entered(); await new Promise(resolve => { release = resolve; }); }
    return true;
  } });
  const input = await x.ready(1);
  hold = true;
  const start = x.invoke('batch.start', { ...input, requestId: 'start-race' });
  await reached;
  try { assert.throws(() => remove(x, input.projectId), /批次|操作|进行/); }
  finally { release(); await start; }
  await x.idle();
  assert.deepEqual(remove(x, input.projectId), { deleted: true, id: input.projectId });
});
