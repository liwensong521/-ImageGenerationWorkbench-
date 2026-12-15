'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');

test('review prepares an exact subset without a request or document lock; start locks and dispatches exactly once', async t => {
  let requests = 0;
  const x = setup(t, { generate: async () => { requests++; return { images: [{ bytes: PNG }] }; } });
  const project = x.project();
  const entries = candidate();
  entries.items[1].size = '2048x2048'; // An unselected entry does not prevent a valid target.
  const draft = x.apply(project.id, entries);
  const grant = await x.invoke('batch.pickDirectory', {});
  const input = { projectId: project.id, materialBatchId: draft.materialBatchId, versionId: draft.id, modelBindingId: x.image.id,
    itemIds: [draft.items[0].itemId], outputDirectory: grant.directory, outputAuthorizationId: grant.authorizationId };
  await assert.rejects(x.invoke('batch.review', { ...input, itemIds: [draft.items[1].itemId] }), /尺寸/);
  await assert.rejects(x.invoke('batch.review', { ...input, itemIds: [] }), /范围/);
  const preview = await x.invoke('batch.review', input);
  assert.equal(preview.requestCount, 1);
  assert.equal(x.store().get('planVersions', draft.id).confirmedAt, null);
  assert.equal(requests, 0);
  const fresh = await x.invoke('batch.pickDirectory', {});
  await assert.rejects(x.invoke('batch.start', { ...input, outputAuthorizationId: fresh.authorizationId, requestId: 'stale-reviewed', previewKey: preview.previewKey }), /预览已变化/);
  assert.equal(x.store().get('planVersions', draft.id).confirmedAt, null);
  const [run, duplicate] = await Promise.all([
    x.invoke('batch.start', { ...input, previewKey: preview.previewKey, requestId: 'first-reviewed' }),
    x.invoke('batch.start', { ...input, previewKey: preview.previewKey, requestId: 'duplicate-reviewed' }),
  ]);
  await x.idle();
  assert.equal(run.id, duplicate.id); assert.equal(requests, 1);
  assert.equal(run.items.length, 1); assert.equal(run.items[0].itemId, input.itemIds[0]);
  assert.ok(x.store().get('planVersions', draft.id).confirmedAt);
  x.reopen();
  const again = await x.invoke('batch.start', { ...input, previewKey: preview.previewKey, requestId: 'reopened-reviewed' });
  assert.equal(again.id, run.id); assert.equal(requests, 1);
});

test('a question-only change invalidates a reviewed draft without locking or requesting images', async t => {
  const x = setup(t); const p = x.project(), draft = x.apply(p.id);
  const directory = await x.invoke('batch.pickDirectory', {});
  const input = { projectId: p.id, materialBatchId: draft.materialBatchId, versionId: draft.id, modelBindingId: x.image.id,
    itemIds: [draft.items[0].itemId], outputDirectory: directory.directory, outputAuthorizationId: directory.authorizationId };
  const preview = await x.invoke('batch.review', input);
  x.store().put('planVersions', { ...draft, questions: ['新的待答题'] });
  await assert.rejects(x.invoke('batch.start', { ...input, previewKey: preview.previewKey, requestId: 'question-changed' }), /问题/);
  assert.equal(x.store().get('planVersions', draft.id).confirmedAt, null);
  assert.equal(x.calls.length, 0);
});
