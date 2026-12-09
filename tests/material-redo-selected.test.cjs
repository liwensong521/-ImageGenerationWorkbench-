const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
// These cases exercise the legacy cross-revision selection API; explicit
// document-scoped redo is covered in version-results.test.cjs.
const results = (x, input) => x.invoke('batch.results', { projectId: input.projectId, materialBatchId: input.materialBatchId });
const selection = (x, input) => ({ projectId: input.projectId, materialBatchId: results(x, input).materialBatchId, versionId: undefined,
  selections: results(x, input).items.map(({ itemId, currentOutputId }) => ({ itemId, currentOutputId })) });
const choose = (x, input, item) => x.invoke('batch.output.choose', { projectId: input.projectId, materialBatchId: input.materialBatchId, itemId: item.itemId, outputId: (item.candidates.at(-1) || item.history.at(-1)).id, action: 'adopt' });
async function generated(x, count = 2, extra = {}) {
  const input = await x.ready(count);
  await x.invoke('batch.start', { ...input, ...extra, requestId: crypto.randomUUID() }); await x.idle();
  return input;
}

test('selected redo replays different revisions with original model and prompts, creating candidates and truthful exports', async t => {
  const x = setup(t), input = await generated(x);
  const version = x.invoke('plan.update', { projectId: input.projectId, itemId: 'item-2', changes: { finalPrompt: 'SECOND_ORIGINAL' } });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: version.id, modelBindingId: x.image.id });
  await x.invoke('batch.start', { ...input, versionId: version.id, forceItemIds: ['item-2'], requestId: 'second-original' }); await x.idle();
  choose(x, input, results(x, input).items[1]);
  const before = results(x, input), payload = selection(x, input);
  x.invoke('plan.update', { projectId: input.projectId, commonRequirements: 'MUST_NOT_SEND_CURRENT_DOCUMENT' });
  x.invoke('model.save', { ...x.image, modelId: 'MUST_NOT_SEND_CURRENT_MODEL' });
  const preview = await x.invoke('batch.redoSelected.prepare', payload);
  assert.equal(preview.canStart, true); assert.equal(preview.groups.length, 1);
  assert.equal(preview.newImageCount, 2); assert.equal(preview.selectedCount, 2);
  assert.deepEqual(preview.items.map(i => i.snapshot.prompt), before.items.map(i => i.currentOutput.snapshot.prompt));
  const callCount = x.calls.length;
  const run = await x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'original-multiple' }); await x.idle();
  assert.equal(run.sourceMode, 'original');
  assert.deepEqual(x.calls.slice(callCount).map(c => c.prompt), before.items.map(i => i.currentOutput.snapshot.prompt));
  assert(x.calls.slice(callCount).every(c => c.model.modelId === 'fake-image'));
  const after = results(x, input);
  assert.deepEqual(after.items.map(i => i.currentOutputId), payload.selections.map(i => i.currentOutputId));
  assert(after.items.every(i => i.candidates.length > 0));
  assert.deepEqual(after.items.map(i => i.candidates.at(-1).snapshot.planVersionId), [input.versionId, version.id]);
  const files = fs.readdirSync(x.outputDirectory, { recursive: true });
  const manifestPath = files.filter(f => f.endsWith('manifest.json')).find(f => JSON.parse(fs.readFileSync(path.join(x.outputDirectory, f), 'utf8')).runId === run.id);
  assert(manifestPath);
  const documents = files.filter(f => f.endsWith('.md') && path.dirname(f) === path.dirname(manifestPath));
  assert.equal(documents.length, 1);
  const text = fs.readFileSync(path.join(x.outputDirectory, documents[0]), 'utf8');
  assert.match(text, /原快照/); assert.match(text, /SECOND_ORIGINAL/); assert.doesNotMatch(text, /MUST_NOT_SEND/);
  const manifest = JSON.parse(fs.readFileSync(path.join(x.outputDirectory, manifestPath), 'utf8'));
  assert.equal(manifest.sourceMode, 'original');
  assert.deepEqual(manifest.items.map(i => i.source.planVersionId), [input.versionId, version.id]);
  assert.deepEqual(manifest.items.map(i => i.finalPrompt), before.items.map(i => i.currentOutput.snapshot.prompt));
});

test('compatible snapshots with different configured size lists retain each original capability during replay', async t => {
  const x = setup(t), input = await generated(x);
  x.invoke('model.save', { ...x.image, sizes: ['1024x1024', '1536x1024'] });
  const version = x.invoke('plan.update', { projectId: input.projectId, itemId: 'item-2', changes: { size: '1536x1024' } });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: version.id, modelBindingId: x.image.id });
  await x.invoke('batch.start', { ...input, versionId: version.id, forceItemIds: ['item-2'], requestId: 'expanded-size' }); await x.idle();
  choose(x, input, results(x, input).items[1]);
  const payload = selection(x, input), count = x.calls.length;
  assert.equal((await x.invoke('batch.redoSelected.prepare', payload)).groups.length, 1);
  await x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'all-sizes' }); await x.idle();
  assert.deepEqual(x.calls.slice(count).map(call => call.params.size), ['1024x1024', '1536x1024']);
  for (const item of results(x, input).items) choose(x, input, item);
  await x.invoke('batch.redoSelected.start', { ...input, ...selection(x, input), requestId: 'second-replay' }); await x.idle();
  assert.deepEqual(x.calls.slice(count).map(call => call.params.size), ['1024x1024', '1536x1024', '1024x1024', '1536x1024']);
  await createBackup({ store: x.store(), destination: path.join(x.outputDirectory, 'capability-backup') });
});

test('mixed model or quality snapshots return groups and reject start without sending or creating a run', async t => {
  const x = setup(t), input = await generated(x);
  const other = x.invoke('model.save', { ...x.image, id: undefined, modelId: 'other-model', name: 'Other' });
  await x.invoke('batch.start', { ...input, modelBindingId: other.id, quality: 'high', forceItemIds: ['item-2'], requestId: 'other-source' }); await x.idle();
  choose(x, input, results(x, input).items[1]);
  const payload = selection(x, input), before = x.calls.length, runs = x.store().list('batchRuns').length;
  const preview = await x.invoke('batch.redoSelected.prepare', payload);
  assert.equal(preview.canStart, false); assert.equal(preview.groups.length, 2);
  assert.deepEqual(preview.groups.map(g => g.itemIds), [['item-1'], ['item-2']]);
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'mixed-reject' }), /分组/);
  assert.equal(x.calls.length, before); assert.equal(x.store().list('batchRuns').length, runs);
});

test('fixed reuse replays its frozen source into the target item and batch even after source adoption changes', async t => {
  const x = setup(t), input = await generated(x, 1), original = results(x, input).items[0].currentOutput;
  const p = x.invoke('project.batch.create', { projectId: input.projectId, requestId: 'target-batch' });
  x.invoke('project.update', { id: p.id, expectedCount: 1 });
  x.apply(p.id, candidate({ expectedCount: 1, items: [candidate().items[0]] }));
  x.invoke('project.material.reuse', { projectId: p.id, itemId: 'cover', sourceOutputId: original.id });
  const payload = selection(x, { projectId: p.id });
  await x.invoke('batch.redo', { runId: original.runId, itemId: original.itemId, requestId: 'source-update' }); await x.idle();
  choose(x, { ...input, materialBatchId: original.materialBatchId }, results(x, { ...input, materialBatchId: original.materialBatchId }).items[0]);
  const count = x.calls.length;
  const run = await x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'target-replay' }); await x.idle();
  assert.equal(x.calls[count].prompt, original.snapshot.prompt);
  assert.equal(run.materialBatchId, p.activeBatchId); assert.equal(run.items[0].itemId, 'cover');
  assert.equal(run.items[0].source.outputId, original.id);
  const item = results(x, payload).items[0];
  assert.equal(item.currentOutputId, original.id); assert.equal(item.candidates.length, 1);
  assert.equal(item.candidates[0].materialBatchId, p.activeBatchId);
  const single = await x.invoke('batch.redo', { runId: run.id, itemId: 'cover', requestId: 'single-after-multiple' }); await x.idle();
  assert.equal(single.materialBatchId, p.activeBatchId); assert.equal(single.sourceMode, 'original');
  assert.equal(results(x, payload).items[0].candidates.length, 2);
  const destination = path.join(x.outputDirectory, 'fixed-backup');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(results(x, payload).items[0].candidates[0].snapshot.prompt, original.snapshot.prompt);
});

test('selected redo deduplicates concurrent authorization and rejects changed selections or stale current pointers', async t => {
  let delay = false, release, entered;
  const enteredPromise = new Promise(resolve => { entered = resolve; });
  const x = setup(t, {}, { validateOutputDirectory: async () => {
    if (delay) { entered(); await new Promise(resolve => { release = resolve; }); delay = false; }
    return true;
  } });
  const input = await generated(x), payload = selection(x, input), before = x.calls.length;
  delay = true;
  const start = { ...input, ...payload, requestId: 'deduplicated-original' };
  const first = x.invoke('batch.redoSelected.start', start); await enteredPromise;
  const second = x.invoke('batch.redoSelected.start', start);
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...start, selections: [payload.selections[0]] }), /请求标识/);
  release(); const [a, b] = await Promise.all([first, second]); await x.idle();
  assert.equal(a.id, b.id); assert.equal(x.calls.length - before, 2);
  choose(x, input, results(x, input).items[0]);
  assert.equal((await x.invoke('batch.redoSelected.start', start)).id, a.id);
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...start, requestId: 'stale' }), /当前|变化/);
  assert.equal(x.calls.length - before, 2);
});

test('selected redo pauses after four originals and resumes after reopen only with new directory authorization', async t => {
  const x = setup(t), input = await generated(x, 5, { mode: 'continuous' }), payload = selection(x, input), before = x.calls.length;
  const run = await x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'four-then-pause' }); await x.idle();
  const paused = x.invoke('batch.get', { runId: run.id });
  assert.equal(paused.status, 'paused'); assert.equal(paused.pauseReason, 'batch-complete'); assert.equal(x.calls.length - before, 4);
  x.reopen();
  await assert.rejects(x.invoke('batch.resume', { runId: run.id }), /授权/);
  const auth = await x.invoke('batch.pickDirectory', {});
  await x.invoke('batch.resume', { runId: run.id, outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId }); await x.idle();
  assert.equal(x.calls.length - before, 5); assert.equal(x.invoke('batch.get', { runId: run.id }).status, 'completed');
  assert.deepEqual(results(x, payload).items.map(i => i.currentOutputId), payload.selections.map(i => i.currentOutputId));
});

test('selected redo rejects changed reference content and rotated credentials before sending', async t => {
  const x = setup(t), input = await x.ready(1), [asset] = await x.invoke('asset.import');
  const version = x.invoke('plan.update', { projectId: input.projectId, itemId: 'item-1', changes: { referenceAssetIds: [asset.id] } });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: version.id, modelBindingId: x.image.id });
  await x.invoke('batch.start', { ...input, versionId: version.id, requestId: 'reference-original' }); await x.idle();
  const payload = selection(x, input), count = x.calls.length;
  const file = path.join(x.store().assetsDirectory, asset.fileName); fs.writeFileSync(file, Buffer.from('changed'));
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'bad-reference' }), /参考|素材|内容/);
  fs.writeFileSync(file, PNG);
  x.invoke('provider.save', { ...x.provider, apiKey: 'rotated-secret' });
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...input, ...payload, requestId: 'bad-credentials' }), /凭证/);
  assert.equal(x.calls.length, count);
});

test('selected redo preserves uncertainty and never automatically resends it on reopen or duplicate request', async t => {
  let uncertain = false, sends = 0;
  const x = setup(t, { generate: async () => { sends++; if (uncertain) throw Object.assign(new Error('uncertain'), { safe: true, uncertain: true }); return { images: [{ bytes: PNG }] }; } });
  const input = await generated(x), payload = selection(x, input); uncertain = true;
  const start = { ...input, ...payload, requestId: 'uncertain-original' };
  const run = await x.invoke('batch.redoSelected.start', start); await x.idle();
  assert.equal(x.invoke('batch.get', { runId: run.id }).items[0].status, 'uncertain');
  x.reopen(); await x.invoke('batch.redoSelected.start', start); await x.idle();
  assert.equal(sends, 3); assert.deepEqual(results(x, payload).items.map(i => i.currentOutputId), payload.selections.map(i => i.currentOutputId));
  await assert.rejects(x.invoke('batch.resume', { runId: run.id }), /核对/);
});
