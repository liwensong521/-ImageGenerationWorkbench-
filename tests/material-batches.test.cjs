const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, candidate, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const chat = (x, projectId, extra = {}) => x.invoke('project.chat', { projectId, requestId: crypto.randomUUID(), modelBindingId: x.chat.id, prompt: '分析素材', ...extra });
const project = (x, id) => x.invoke('project.get', { id });
const create = (x, projectId) => x.invoke('project.batch.create', { projectId, requestId: crypto.randomUUID() });
const results = (x, projectId, materialBatchId) => x.invoke('batch.results', { projectId, materialBatchId });
test('empty batches return an empty result collection and reject reuse without a target document', async t => {
  const x = setup(t), p = x.project();
  assert.deepEqual(results(x, p.id), { projectId: p.id, materialBatchId: p.activeBatchId, items: [] });
  const input = await x.ready(1);
  await x.invoke('batch.start', { ...input, requestId: 'empty-source' }); await x.idle();
  const output = results(x, input.projectId).items[0].currentOutputId;
  create(x, input.projectId);
  assert.throws(() => x.invoke('project.material.reuse', { projectId: input.projectId, itemId: 'item-1', sourceOutputId: output }), /指令/);
});

test('rejected screenshot submission is atomic and accepted retries with the original batch ID do not create V3', async t => {
  const x = setup(t), input = await x.ready(1), p = project(x, input.projectId), [a] = await x.invoke('asset.import');
  assert.throws(() => chat(x, p.id, { materialBatchId: p.activeBatchId, attachmentAssetIds: [a.id] }), /图片理解/);
  assert.equal(project(x, p.id).materialBatches.length, 1);
  x.invoke('model.save', { ...x.chat, vision: true });
  const payload = { materialBatchId: p.activeBatchId, attachmentAssetIds: [a.id], requestId: 'original-batch-request' };
  const task = chat(x, p.id, payload); await x.idle();
  assert.notEqual(task.materialBatchId, p.activeBatchId);
  assert.equal(chat(x, p.id, payload).id, task.id);
  assert.equal(project(x, p.id).materialBatches.length, 2);
});

test('legacy results retain the latest valid success, not the oldest or a missing newer output', async t => {
  const x = setup(t), input = await x.ready(1);
  const run = await x.invoke('batch.start', { ...input, requestId: 'legacy-first' }); await x.idle();
  await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'legacy-latest' }); await x.idle();
  const expected = results(x, input.projectId).items[0].candidates[0].id;
  await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'legacy-missing' }); await x.idle();
  const newest = results(x, input.projectId).items[0].candidates.at(-1);
  x.invoke('asset.delete', { id: newest.assetId });
  const p = project(x, input.projectId);
  for (const key of ['functionBatches', 'activeFunctionBatchId', 'materialBatches', 'activeBatchId', 'resultSelections', 'versionResultSelections', 'outputChoices', 'generationVersionId']) delete p[key];
  x.store().put('projects', p);
  for (const table of ['planVersions', 'batchRuns', 'batchOutputs', 'tasks', 'messages', 'assets']) for (const row of x.store().list(table)) {
    delete row.materialBatchId; delete row.functionBatchId; delete row.materialSnapshot; x.store().put(table, row);
  }
  x.reopen();
  assert.equal(results(x, input.projectId).items[0].currentOutputId, expected);
});

test('copy-only runs keep actual generation snapshots even when current settings changed', async t => {
  const x = setup(t), input = await x.ready(1);
  await x.invoke('batch.start', { ...input, requestId: 'copy-source' }); await x.idle();
  const original = results(x, input.projectId).items[0].currentOutput;
  const v = x.invoke('plan.update', { projectId: input.projectId, commonRequirements: 'CHANGED_PROMPT' });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: v.id, modelBindingId: x.image.id });
  x.invoke('model.save', { ...x.image, modelId: 'changed-model' });
  x.invoke('project.material.reuse', { projectId: input.projectId, versionId: v.id, itemId: 'item-1', sourceOutputId: original.id });
  await x.invoke('batch.start', { ...input, versionId: v.id, requestId: 'copy-only', itemIds: ['item-1'] }); await x.idle();
  const item = results(x, input.projectId).items[0];
  assert.equal(x.calls.length, 1); assert.equal(item.history.length, 2);
  assert.equal(item.history[1].snapshot.prompt, original.snapshot.prompt);
  assert.equal(item.history[1].snapshot.modelId, original.snapshot.modelId);
  assert.equal(item.currentOutputId, original.id);
});

function tamperBackup(destination, edit) {
  const file = path.join(destination, 'data.json'), value = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(value.tables);
  const bytes = Buffer.from(JSON.stringify(value)); fs.writeFileSync(file, bytes);
  const manifestFile = path.join(destination, 'manifest.json'), manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  manifest.data.bytes = bytes.length; manifest.data.sha256 = require('node:crypto').createHash('sha256').update(bytes).digest('hex');
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
}

test('backup restore rejects forged material batch relationships and selections before mutating live data', async t => {
  const x = setup(t), input = await x.ready(1);
  await x.invoke('batch.start', { ...input, requestId: 'tamper-source' }); await x.idle();
  await x.invoke('batch.redo', { runId: x.store().list('batchRuns')[0].id, itemId: 'item-1', requestId: 'tamper-candidate' }); await x.idle();
  const first = project(x, input.projectId).activeBatchId, second = create(x, input.projectId).activeBatchId;
  const mutations = [
    p => { p.activeFunctionBatchId = 'absent'; },
    p => { p.materialBatches[1].functionBatchId = 'absent'; },
    p => { p.functionBatches[0].activeMaterialBatchId = 'absent'; },
    p => { p.functionBatches[0].deleted = true; p.functionBatches[0].deletedAt = new Date().toISOString(); },
    p => { p.materialBatches[1].deleted = true; p.materialBatches[1].deletedAt = new Date().toISOString(); },
    p => { delete p.materialBatches; delete p.activeBatchId; delete p.resultSelections; delete p.outputChoices; },
    (p, tables) => { tables.tasks[0].functionBatchId = 'absent'; },
    p => { p.materialBatches[1].id = first; },
    p => { p.activeBatchId = 'absent'; },
    p => { p.materialBatches[1].number = 1; },
    p => { p.materialBatches[1].draftVersionId = input.versionId; },
    p => { p.materialBatches[0].materialsRevision = -1; },
    p => { p.materialBatches[0].resultSelections['item-1'].outputId = 'absent'; },
    p => { p.materialBatches[0].resultSelections['item-1'].type = 'invalid'; },
    p => { p.materialBatches[0].outputChoices.absent = 'adopt'; },
    p => { p.materialBatches[0].outputChoices[Object.keys(p.materialBatches[0].outputChoices)[0]] = 'keep'; },
    (p, tables) => { tables.batchOutputs[0].materialBatchId = second; },
    (p, tables) => { tables.batchRuns[0].materialBatchId = second; },
    (p, tables) => { tables.tasks[0].materialBatchId = second; },
    (p, tables) => { tables.messages[0].materialBatchId = second; },
    (p, tables) => { tables.planVersions[0].materialBatchId = second; },
    (p, tables) => { p.materialBatches[1].resultSelections['item-1'] = { outputId: tables.batchOutputs[1].id, type: 'reuse', chosenAt: new Date().toISOString() }; },
  ];
  const expected = x.store().exportData();
  for (const [index, mutate] of mutations.entries()) {
    const destination = path.join(x.outputDirectory, `tamper-${index}`);
    await createBackup({ store: x.store(), destination });
    tamperBackup(destination, tables => mutate(tables.projects[0], tables));
    await assert.rejects(restoreBackup({ store: x.store(), source: destination }), /批次|素材|关联|采用|输出|修订/, `mutation ${index} must be rejected`);
    assert.deepEqual(x.store().exportData(), expected);
  }
});

test('keeping an already adopted historical result does not invalidate another batch pinned to it', async t => {
  const x = setup(t), input = await x.ready(1);
  const run = await x.invoke('batch.start', { ...input, requestId: 'pin-first' }); await x.idle();
  const first = project(x, input.projectId).activeBatchId, original = results(x, input.projectId).items[0].currentOutputId;
  const second = create(x, input.projectId).activeBatchId;
  x.invoke('project.update', { id: input.projectId, expectedCount: 1 });
  x.apply(input.projectId, candidate({ expectedCount: 1, items: [candidate().items[0]] }));
  x.invoke('project.material.reuse', { projectId: input.projectId, itemId: 'cover', sourceOutputId: original });
  await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'pin-redo' }); await x.idle();
  const next = results(x, input.projectId, first).items[0].candidates[0].id;
  x.invoke('batch.output.choose', { projectId: input.projectId, materialBatchId: first, itemId: 'item-1', outputId: next, action: 'adopt' });
  x.invoke('batch.output.choose', { projectId: input.projectId, materialBatchId: first, itemId: 'item-1', outputId: original, action: 'keep' });
  assert.equal(results(x, input.projectId, second).items[0].currentOutputId, original);
  await createBackup({ store: x.store(), destination: path.join(x.outputDirectory, 'pinned-backup') });
});

test('new requests cannot cross batches while image generation is active, and completion stays in the original batch', async t => {
  let release;
  const x = setup(t, { generate: async request => new Promise(resolve => {
    release = () => resolve({ images: [{ bytes: PNG }] }); request.signal.addEventListener('abort', release, { once: true });
  }) });
  const input = await x.ready(1), first = project(x, input.projectId).activeBatchId;
  const run = await x.invoke('batch.start', { ...input, requestId: 'active-original' });
  const second = create(x, input.projectId).activeBatchId;
  assert.deepEqual(results(x, input.projectId).items, []);
  assert.throws(() => chat(x, input.projectId), /活动|请求/);
  assert.equal((await x.invoke('batch.start', { ...input, materialBatchId: first, requestId: 'active-original' })).id, run.id);
  release(); await x.idle();
  assert.equal(results(x, input.projectId, first).items[0].status, 'succeeded');
  assert.deepEqual(results(x, input.projectId, second).items, []);
});

test('ordinary project image tasks capture batch identity and project deletion detaches gallery records', async t => {
  const x = setup(t), p = x.project(), first = p.activeBatchId;
  const task = x.send(p.conversationId, { kind: 'image', modelBindingId: x.image.id }); await x.idle();
  assert.equal(task.materialBatchId, first);
  const asset = x.store().list('assets')[0]; assert.equal(asset.materialBatchId, first);
  create(x, p.id); x.reopen();
  x.invoke('project.delete', { id: p.id, confirm: true });
  assert.equal(x.store().get('assets', asset.id).materialBatchId, null);
  await createBackup({ store: x.store(), destination: path.join(x.outputDirectory, 'deleted-project') });
});

test('stale plan and discussion responses cannot overwrite the original batch selection after switching away', async t => {
  let release, delayed = false;
  const x = setup(t, { chat: async request => delayed ? new Promise(resolve => {
    release = () => resolve({ text: JSON.stringify({ reply: 'late', materials: rows, plan: candidate() }) }); request.signal.addEventListener('abort', release, { once: true });
  }) : { text: JSON.stringify({ reply: 'first', materials: rows }) } });
  const p = x.project(); chat(x, p.id); await x.idle(); delayed = true;
  const task = chat(x, p.id, { prompt: '请生成图片指令文档' }); await new Promise(resolve => setImmediate(resolve));
  const before = project(x, p.id);
  x.invoke('project.materials.update', { projectId: p.id, revision: before.materialsRevision, selectedIds: ['cover'] });
  const second = create(x, p.id).activeBatchId; release(); await x.idle();
  const old = project(x, p.id).materialBatches.find(row => row.id === p.activeBatchId);
  assert.deepEqual(old.materials.filter(row => row.selected).map(row => row.id), ['cover']);
  assert.equal(old.draftVersionId, null); assert.equal(project(x, p.id).activeBatchId, second);
  assert.match(x.store().get('messages', task.assistantMessageId).content, /未更新|已变化/);
});

test('failed and uncertain redo outputs never replace current images and cannot be adopted', async t => {
  let failGeneration = false;
  const x = setup(t, { generate: async () => {
    if (failGeneration) throw Object.assign(new Error('controlled unknown outcome'), { uncertain: true, safe: true });
    return { images: [{ bytes: PNG }] };
  } });
  const input = await x.ready(1);
  const run = await x.invoke('batch.start', { ...input, requestId: 'known-good' }); await x.idle();
  const original = results(x, input.projectId).items[0].currentOutputId;
  failGeneration = true;
  const redo = await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'unknown-redo' }); await x.idle();
  const item = results(x, input.projectId).items[0];
  assert.equal(item.currentOutputId, original); assert.equal(item.candidates.length, 0);
  assert.throws(() => x.invoke('batch.output.choose', { projectId: input.projectId, itemId: 'item-1', outputId: item.history.at(-1).id, action: 'adopt' }), /成功/);
  await assert.rejects(x.invoke('batch.redo', { runId: redo.id, itemId: 'item-1', requestId: 'must-not-send' }), /核对/);
  x.reopen(); assert.equal(results(x, input.projectId).items[0].currentOutputId, original);
});

test('legacy backups restored through the live service migrate once without losing documents or results', async t => {
  let destination;
  const x = setup(t, {}, { restoreData: () => restoreBackup({ store: x.store(), source: destination }) });
  const input = await x.ready(1);
  const run = await x.invoke('batch.start', { ...input, requestId: 'old-backup-first' }); await x.idle();
  await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'old-backup-latest' }); await x.idle();
  const expected = results(x, input.projectId).items[0].candidates[0].id;
  destination = path.join(x.outputDirectory, 'legacy-backup'); await createBackup({ store: x.store(), destination });
  tamperBackup(destination, tables => {
    for (const p of tables.projects) for (const key of ['functionBatches', 'activeFunctionBatchId', 'materialBatches', 'activeBatchId', 'resultSelections', 'versionResultSelections', 'outputChoices', 'generationVersionId']) delete p[key];
    for (const table of ['planVersions', 'batchRuns', 'batchOutputs', 'tasks', 'messages', 'assets']) for (const row of tables[table]) { delete row.materialBatchId; delete row.functionBatchId; delete row.materialSnapshot; }
  });
  create(x, input.projectId);
  await x.invoke('settings.restore');
  assert.equal(project(x, input.projectId).materialBatches.length, 1);
  assert.equal(results(x, input.projectId).items[0].currentOutputId, expected);
  assert.equal(x.invoke('plan.get', { projectId: input.projectId }).id, input.versionId);
  await createBackup({ store: x.store(), destination: path.join(x.outputDirectory, 'migrated-backup') });
});

test('candidate adoption validates output ownership, item identity and missing files without losing prior current results', async t => {
  const x = setup(t), input = await x.ready(2);
  const run = await x.invoke('batch.start', { ...input, requestId: 'validation-first' }); await x.idle();
  await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'validation-candidate' }); await x.idle();
  const first = project(x, input.projectId).activeBatchId, before = results(x, input.projectId), candidateOutput = before.items[0].candidates[0];
  const base = { projectId: input.projectId, materialBatchId: first, itemId: 'item-1', outputId: candidateOutput.id, action: 'adopt' };
  assert.throws(() => x.invoke('batch.output.choose', { ...base, itemId: 'item-2' }), /不属于/);
  const other = x.project();
  assert.throws(() => x.invoke('batch.output.choose', { ...base, projectId: other.id, materialBatchId: other.activeBatchId }), /不属于/);
  assert.throws(() => x.invoke('project.material.reuse', { projectId: other.id, itemId: 'item-1', sourceOutputId: before.items[0].currentOutputId }), /本项目/);
  fs.unlinkSync(path.join(x.store().assetsDirectory, x.store().get('assets', candidateOutput.assetId).fileName));
  assert.throws(() => x.invoke('batch.output.choose', base), /文件有效/);
  assert.equal(results(x, input.projectId, first).items[0].currentOutputId, before.items[0].currentOutputId);
});

test('unresolved uncertain attempts block paid force and original redo across fresh request IDs until explicitly resolved', async t => {
  let calls = 0;
  const x = setup(t, { generate: async () => { calls++; if (calls === 2) throw Object.assign(new Error('controlled unknown outcome'), { uncertain: true, safe: true }); return { images: [{ bytes: PNG }] }; } });
  const input = await x.ready(1);
  const first = await x.invoke('batch.start', { ...input, requestId: 'uncertain-gate-first' }); await x.idle();
  const current = results(x, input.projectId).items[0].currentOutputId;
  const uncertain = await x.invoke('batch.start', { ...input, forceItemIds: ['item-1'], requestId: 'uncertain-gate-second' }); await x.idle();
  await assert.rejects(x.invoke('batch.redo', { runId: uncertain.id, itemId: 'item-1', requestId: 'old-redo-blocked' }), /核对/);
  await assert.rejects(x.invoke('batch.start', { ...input, forceItemIds: ['item-1'], requestId: 'force-must-be-blocked' }), /核对/);
  await assert.rejects(x.invoke('batch.redo', { runId: first.id, itemId: 'item-1', requestId: 'older-run-must-be-blocked' }), /核对/);
  await assert.rejects(x.invoke('batch.redoSelected.start', { ...input, selections: [{ itemId: 'item-1', currentOutputId: current }], requestId: 'selected-must-be-blocked' }), /核对/);
  assert.equal(calls, 2); assert.equal(results(x, input.projectId).items[0].currentOutputId, current);
  await x.invoke('batch.resolveUncertain', { runId: uncertain.id, itemId: 'item-1', action: 'retry' }); await x.idle();
  assert.equal(calls, 3);
  await x.invoke('batch.redoSelected.start', { ...input, selections: [{ itemId: 'item-1', currentOutputId: current }], requestId: 'resolved-selected' }); await x.idle();
  assert.equal(calls, 4);
});

test('a new screenshot starts a new batch when V1 already contains source conversation requirements', async t => {
  const x = setup(t), source = x.invoke('conversation.create', { title: 'source' });
  x.send(source.id, { prompt: 'OLD_SOURCE_ONLY_SENTINEL' }); await x.idle();
  const p = x.invoke('project.create', { sourceConversationId: source.id });
  assert.equal(p.sourceSnapshot.length, 2);
  x.invoke('model.save', { ...x.chat, vision: true }); const [asset] = await x.invoke('asset.import');
  const task = chat(x, p.id, { attachmentAssetIds: [asset.id] }); await x.idle();
  assert.equal(project(x, p.id).materialBatches.length, 2); assert.notEqual(task.materialBatchId, p.activeBatchId);
  assert(!JSON.stringify(x.calls.at(-1).messages).includes('OLD_SOURCE_ONLY_SENTINEL'));
  const same = x.invoke('project.batch.select', { projectId: p.id, batchId: p.activeBatchId });
  const supplement = chat(x, same.id, { attachmentAssetIds: [asset.id], attachmentMode: 'current' }); await x.idle();
  assert.equal(supplement.materialBatchId, same.activeBatchId);
  assert(JSON.stringify(x.calls.at(-1).messages).includes('OLD_SOURCE_ONLY_SENTINEL'));
});

test('backup refuses forged incompatible reuse and preserves legitimate reuse after target size changes', async t => {
  const x = setup(t), input = await x.ready(1);
  await x.invoke('batch.start', { ...input, requestId: 'size-source' }); await x.idle();
  const outputId = results(x, input.projectId).items[0].currentOutputId;
  const second = create(x, input.projectId).activeBatchId;
  x.invoke('project.update', { id: input.projectId, expectedCount: 1 });
  x.invoke('model.save', { ...x.image, sizes: ['1024x1024', '1536x1024'] });
  const bad = x.apply(input.projectId, candidate({ expectedCount: 1, items: [{ ...candidate().items[0], size: '1536x1024' }] }));
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: bad.id, modelBindingId: x.image.id });
  assert.throws(() => x.invoke('project.material.reuse', { projectId: input.projectId, itemId: 'cover', sourceOutputId: outputId }), /尺寸/);
  const destination = path.join(x.outputDirectory, 'forged-size'); await createBackup({ store: x.store(), destination });
  tamperBackup(destination, tables => {
    const p = tables.projects[0], batch = p.materialBatches.find(row => row.id === second);
    batch.resultSelections.cover = { outputId, type: 'reuse', chosenAt: new Date().toISOString() };
    p.resultSelections = batch.resultSelections;
  });
  const before = x.store().exportData();
  await assert.rejects(restoreBackup({ store: x.store(), source: destination }), /尺寸|兼容|复用|关联/);
  assert.deepEqual(x.store().exportData(), before);
  const compatible = x.invoke('plan.update', { projectId: input.projectId, itemId: 'cover', changes: { size: '1024x1024' } });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: compatible.id, modelBindingId: x.image.id });
  x.invoke('project.material.reuse', { projectId: input.projectId, itemId: 'cover', sourceOutputId: outputId });
  const pinned = results(x, input.projectId).items[0];
  assert.equal(pinned.source.targetPlanVersionId, compatible.id); assert.equal(pinned.source.targetSize, '1024x1024');
  x.invoke('plan.update', { projectId: input.projectId, itemId: 'cover', changes: { size: '1536x1024' } });
  const valid = path.join(x.outputDirectory, 'edited-after-reuse'); await createBackup({ store: x.store(), destination: valid });
  await restoreBackup({ store: x.store(), source: valid }); x.reopen();
  assert.equal(results(x, input.projectId).items[0].currentOutputId, outputId);
});

const rows = [{ id: 'cover', name: '封面', group: '介绍', description: '花瓶', sourceAssetIds: [] }, { id: 'detail', name: '细节', group: '介绍', description: '瓶口', sourceAssetIds: [] }];

test('legacy document revisions migrate to one durable material V1, not multiple batches', async t => {
  const x = setup(t); const input = await x.ready(1);
  const v2 = x.invoke('plan.update', { projectId: input.projectId, versionId: input.versionId, commonRequirements: '新版' });
  const p = project(x, input.projectId); delete p.materialBatches; delete p.activeBatchId; delete p.materialBatchId; delete p.functionBatches; delete p.activeFunctionBatchId;
  x.store().put('projects', p);
  for (const v of x.store().list('planVersions')) { delete v.materialBatchId; delete v.functionBatchId; x.store().put('planVersions', v); }
  x.reopen();
  const migrated = project(x, p.id);
  assert.equal(migrated.materialBatches.length, 1); assert.equal(migrated.materialBatches[0].number, 1);
  assert.equal(migrated.draftVersionId, v2.id);
  assert(x.invoke('plan.list', { projectId: p.id }).every(v => v.materialBatchId === migrated.activeBatchId));
  x.reopen(); assert.equal(project(x, p.id).activeBatchId, migrated.activeBatchId);
});

test('new material batches isolate selections, versions and in-flight discussion writes', async t => {
  let release;
  const x = setup(t, { chat: async input => new Promise(resolve => { release = () => resolve({ text: JSON.stringify({ reply: '清单', materials: rows, plan: candidate() }) }); input.signal.addEventListener('abort', release, { once: true }); }) });
  const p = x.project(), first = p.activeBatchId;
  const task = chat(x, p.id, { prompt: '请生成图片指令文档' });
  await new Promise(resolve => setImmediate(resolve));
  const v2 = create(x, p.id); assert.notEqual(v2.activeBatchId, first);
  release(); await x.idle();
  assert.equal(task.materialBatchId, first);
  const active = project(x, p.id); assert(active.draftVersionId); assert.deepEqual(active.materials, []);
  const old = x.invoke('project.batch.select', { projectId: p.id, batchId: first });
  assert.equal(old.materials.length, 2); assert(old.draftVersionId);
  assert.equal(x.invoke('plan.get', { projectId: p.id }).materialBatchId, first);
  x.invoke('project.materials.update', { projectId: p.id, materialBatchId: first, revision: old.materialsRevision, selectedIds: ['cover'] });
  x.invoke('project.batch.select', { projectId: p.id, batchId: v2.activeBatchId });
  assert.deepEqual(project(x, p.id).materials, []);
  const fork = x.invoke('plan.update', { projectId: p.id, versionId: old.draftVersionId });
  assert.equal(fork.materialBatchId, first);
  assert.equal(x.invoke('plan.get', { projectId: p.id, materialBatchId: first }).id, fork.id);
  x.reopen(); assert.equal(project(x, p.id).activeBatchId, v2.activeBatchId);
});

test('new screenshots create V2 by default, initial empty V1 and explicit current reuse their batch', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '素材', materials: rows }) }) });
  x.invoke('model.save', { ...x.chat, vision: true });
  const [a] = await x.invoke('asset.import'); const p = x.project();
  chat(x, p.id, { attachmentAssetIds: [a.id] }); await x.idle();
  assert.equal(project(x, p.id).materialBatches.length, 1);
  const second = chat(x, p.id, { attachmentAssetIds: [a.id], requestId: 'new-shot' }); await x.idle();
  assert.notEqual(second.materialBatchId, p.activeBatchId);
  assert.equal(chat(x, p.id, { attachmentAssetIds: [a.id], requestId: 'new-shot' }).id, second.id);
  chat(x, p.id, { attachmentAssetIds: [a.id], attachmentMode: 'current' }); await x.idle();
  assert.equal(project(x, p.id).materialBatches.length, 2);
  assert.throws(() => chat(x, p.id, { attachmentMode: 'invalid' }), /模式/);
});

test('batch context never includes another batch screenshots, documents or successful chat', async t => {
  const x = setup(t, { chat: async input => { x.calls.push(input); return { text: JSON.stringify({ reply: 'FIRST_BATCH_REPLY', materials: rows }) }; } });
  x.invoke('model.save', { ...x.chat, vision: true });
  const p = x.project(), [a] = await x.invoke('asset.import');
  chat(x, p.id, { prompt: 'FIRST_BATCH_PROMPT', attachmentAssetIds: [a.id] }); await x.idle();
  const next = create(x, p.id);
  const task = chat(x, p.id); await x.idle();
  assert.equal(task.materialBatchId, next.activeBatchId);
  assert(!JSON.stringify(x.calls.at(-1).messages).includes('FIRST_BATCH'));
  assert.equal(task.snapshot.analysisAssetIds, undefined);
});

test('first success becomes current; changed settings stay unselected; forced redo stays candidate until chosen', async t => {
  const x = setup(t); const input = await x.ready(2); const batchId = project(x, input.projectId).activeBatchId;
  const run = await x.invoke('batch.start', { ...input, requestId: 'first' }); await x.idle();
  let list = results(x, input.projectId, batchId);
  const original = list.items.map(i => i.currentOutputId); assert(original.every(Boolean));
  assert.equal(list.items[0].currentOutput.snapshot.prompt, '柔和光线\n\n画面 1');
  assert.equal(x.invoke('batch.get', { runId: run.id }).materialBatchId, batchId);
  const v = x.invoke('plan.update', { projectId: input.projectId, commonRequirements: '新风格' });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: v.id, modelBindingId: x.image.id });
  x.invoke('model.save', { ...x.image, modelId: 'changed-model' });
  const next = { ...input, versionId: v.id, materialBatchId: batchId };
  for (const [index, outputId] of original.entries()) x.invoke('project.material.reuse', { projectId: input.projectId, versionId: v.id, itemId: `item-${index + 1}`, sourceOutputId: outputId });
  const preview = await x.invoke('batch.prepare', next);
  assert(preview.items.every(i => !i.selectedByDefault && !i.selected && i.settingsChanged && i.reusable));
  assert.equal(preview.requestCount, 0);
  const redo = await x.invoke('batch.start', { ...next, forceItemIds: ['item-1', 'item-2'], requestId: 'redo-both' }); await x.idle();
  assert.equal((await x.invoke('batch.start', { ...next, requestId: 'redo-both' })).id, redo.id);
  list = results(x, input.projectId, batchId);
  assert.deepEqual(list.items.map(i => i.currentOutputId), original);
  assert(list.items.every(i => i.candidates.length === 1));
  const candidateId = list.items[0].candidates[0].id;
  x.invoke('batch.output.choose', { projectId: input.projectId, materialBatchId: batchId, itemId: 'item-1', outputId: candidateId, action: 'adopt' });
  x.invoke('batch.output.choose', { projectId: input.projectId, materialBatchId: batchId, itemId: 'item-2', outputId: list.items[1].candidates[0].id, action: 'keep' });
  list = results(x, input.projectId, batchId);
  assert.equal(list.items[0].currentOutputId, candidateId); assert.equal(list.items[1].currentOutputId, original[1]);
  assert.equal(list.items[1].candidates.length, 0); assert.equal(list.items[0].history.length, 2);
  assert.equal(list.items[0].history[0].snapshot.modelId, 'fake-image');
});

test('explicit reuse validates ownership and size and stays pinned when source adopts another result', async t => {
  const x = setup(t); const input = await x.ready(1); const first = project(x, input.projectId).activeBatchId;
  const run = await x.invoke('batch.start', { ...input, requestId: 'source' }); await x.idle();
  const outputId = results(x, input.projectId, first).items[0].currentOutputId;
  await x.invoke('batch.redo', { runId: run.id, itemId: 'item-1', requestId: 'source-redo' }); await x.idle();
  const candidateId = results(x, input.projectId, first).items[0].candidates[0].id;
  const next = create(x, input.projectId), second = next.activeBatchId;
  x.invoke('project.update', { id: input.projectId, expectedCount: 1 });
  const v = x.apply(input.projectId, candidate({ expectedCount: 1, items: [{ ...candidate().items[0], itemId: 'different-id', size: '1536x1024' }] }));
  const reuse = { projectId: input.projectId, materialBatchId: second, itemId: 'different-id', sourceOutputId: outputId };
  assert.throws(() => x.invoke('project.material.reuse', reuse), /尺寸/);
  const compatible = x.invoke('plan.update', { projectId: input.projectId, versionId: v.id, itemId: 'different-id', changes: { size: '1024x1024' } });
  x.invoke('plan.confirm', { projectId: input.projectId, versionId: compatible.id, modelBindingId: x.image.id });
  assert.throws(() => x.invoke('project.material.reuse', { ...reuse, sourceOutputId: candidateId }), /采用/);
  x.invoke('project.material.reuse', reuse);
  assert.equal(results(x, input.projectId, second).items[0].currentOutputId, outputId);
  x.invoke('batch.output.choose', { projectId: input.projectId, materialBatchId: first, itemId: 'item-1', outputId: candidateId, action: 'adopt' });
  assert.equal(results(x, input.projectId, second).items[0].currentOutputId, outputId);
  const preview = await x.invoke('batch.prepare', { ...input, versionId: compatible.id, materialBatchId: second });
  assert.equal(preview.requestCount, 0); assert.equal(preview.items[0].selectedByDefault, false);
  x.invoke('project.material.reuse', { ...reuse, sourceOutputId: candidateId });
  assert.equal(results(x, input.projectId, second).items[0].currentOutputId, candidateId);
  x.reopen(); assert.equal(results(x, input.projectId, second).items[0].currentOutputId, candidateId);
});

test('new batch fields and adopted/reused results survive backup restore and project delete detaches assets', async t => {
  const x = setup(t); const input = await x.ready(1);
  await x.invoke('batch.start', { ...input, requestId: 'saved' }); await x.idle();
  const first = project(x, input.projectId).activeBatchId, outputId = results(x, input.projectId, first).items[0].currentOutputId;
  const second = create(x, input.projectId).activeBatchId;
  x.invoke('project.update', { id: input.projectId, expectedCount: 1 });
  x.apply(input.projectId, candidate({ expectedCount: 1, items: [candidate().items[0]] }));
  x.invoke('project.material.reuse', { projectId: input.projectId, materialBatchId: second, itemId: 'cover', sourceOutputId: outputId });
  const destination = path.join(x.outputDirectory, 'backup');
  await createBackup({ store: x.store(), destination });
  x.invoke('project.delete', { id: input.projectId, confirm: true });
  assert(x.store().list('assets').every(a => a.materialBatchId == null));
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  assert.equal(project(x, input.projectId).materialBatches.length, 2);
  const item = results(x, input.projectId, second).items[0]; assert.equal(item.currentOutputId, outputId); assert.equal(item.source.type, 'reuse');
  fs.unlinkSync(path.join(x.store().assetsDirectory, x.store().get('assets', item.currentAssetId).fileName));
  assert.equal(results(x, input.projectId, second).items[0].missing, true);
});

test('instruction overrides project by version and item in results and generation preparation', async t => {
  const x = setup(t), input = await x.ready(2), version = x.store().get('planVersions', input.versionId);
  const projectRow = x.store().get('projects', input.projectId), materialBatchId = projectRow.activeBatchId, batch = projectRow.materialBatches.find(row => row.id === materialBatchId);
  const prompt = '第一项的持久化修改指令';
  batch.instructionOverrides = [{ versionId: version.id, itemId: 'item-1', finalPrompt: prompt, sourceTaskId: 'refinement-task', updatedAt: '2026-12-11T00:00:00.000Z' }];
  x.store().put('projects', projectRow);

  const projected = x.invoke('batch.results', { projectId: input.projectId, materialBatchId, versionId: version.id });
  assert.equal(projected.items.find(row => row.itemId === 'item-1').instruction.finalPrompt, prompt);
  assert.equal(projected.items.find(row => row.itemId === 'item-2').instruction.finalPrompt, version.items[1].finalPrompt);

  const preview = await x.invoke('batch.prepare', { ...input, materialBatchId, itemIds: ['item-2'], versionMode: 'selected' });
  assert.equal(preview.items.find(row => row.itemId === 'item-1').finalPrompt, prompt);
  assert.equal(preview.items.find(row => row.itemId === 'item-2').finalPrompt, version.items[1].finalPrompt);

  const next = x.invoke('plan.update', { projectId: input.projectId, materialBatchId, commonRequirements: '第二版本公共要求' });
  x.invoke('plan.confirm', { projectId: input.projectId, materialBatchId, versionId: next.id, modelBindingId: x.image.id });
  const nextResults = x.invoke('batch.results', { projectId: input.projectId, materialBatchId, versionId: next.id });
  assert.equal(nextResults.items.find(row => row.itemId === 'item-1').instruction.finalPrompt, next.items[0].finalPrompt);
  const nextPreview = await x.invoke('batch.prepare', { ...input, materialBatchId, versionId: next.id, itemIds: ['item-1'] });
  assert.equal(nextPreview.items.find(row => row.itemId === 'item-1').finalPrompt, next.items[0].finalPrompt);
  assert.equal(x.store().get('planVersions', version.id).contentChecksum, version.contentChecksum);
});
