'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { setup } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

async function fixture(t, { selected = false, bound = true, prompt = '橙色圆形按钮，保留原有构图' } = {}) {
  let answer = { reply: '完整建议', finalPrompt: prompt };
  const x = setup(t, { chat: async () => ({ text: JSON.stringify(answer) }) });
  const input = await x.ready(2);
  x.invoke('model.save', { ...x.chat, vision: true });
  await x.invoke('batch.start', { ...input, requestId: randomUUID() });
  await x.idle();
  const { projectId, versionId } = input;
  const project = () => x.invoke('project.get', { id: projectId });
  const p = project(), materialBatchId = p.activeBatchId;
  const scope = { projectId, materialBatchId, versionId };
  const v = x.store().get('planVersions', versionId);
  if (bound) {
    const rows = v.items.map(item => ({ id: item.itemId, name: item.name, group: item.group,
      description: item.scene, selected: true, sourceAssetIds: [] }));
    const list = { id: 'original-list', number: 1, sourceTaskId: null, createdAt: v.createdAt, materials: rows };
    const fields = { materialLists: [list], activeMaterialListId: list.id, materials: rows,
      materialsRevision: 1, materialsConfirmedRevision: 1, expectedCount: rows.length };
    Object.assign(p, fields);
    Object.assign(p.materialBatches.find(b => b.id === materialBatchId), fields);
    x.store().put('projects', p);
    v.materialListId = list.id; v.materialsRevision = 1;
    Object.assign(v.materialSnapshot, { materials: rows, materialsRevision: 1, materialsConfirmedRevision: 1 });
    x.store().put('planVersions', v);
    if (!selected) x.invoke('project.materials.update', { ...scope, revision: 1, selectedIds: [] });
  }
  const items = () => x.invoke('batch.results', scope).items;
  const itemId = items()[0].itemId, outputId = items()[1].currentOutputId;
  x.invoke('project.material.reuse', { ...scope, itemId, sourceOutputId: outputId });
  const target = { ...scope, itemId, outputId };
  const chat = async (message, response, extra = {}) => {
    if (response) answer = response;
    const task = x.invoke('project.material.chat', { ...target, modelBindingId: x.chat.id, requestId: randomUUID(), prompt: message, ...extra });
    await x.idle();
    return task;
  };
  const task = await chat('只修改橙色按钮');
  const apply = (extra = {}) => x.invoke('project.material.refinement.apply', { ...target, taskId: task.id, expectedFinalPrompt: prompt, ...extra });
  const ordinary = { ...input, materialBatchId, itemIds: [itemId], forceItemIds: [itemId] };
  const redraw = { ...ordinary, refinementTaskId: task.id };
  return { x, scope, project, v, items, task, apply, ordinary, redraw, prompt, chat };
}

test('an all-unchecked inventory accepts only its saved, exact, reviewed single redraw; confirmation itself never pays', async t => {
  const { x, scope, project, v, items, task, apply, ordinary, redraw, prompt, chat } = await fixture(t);
  const before = project(), source = items()[0], requests = x.calls.length;
  assert.equal(source.source.type, 'reuse');
  // A suggestion that was already on screen in a pre-fix installation.
  const legacy = x.store().get('tasks', task.id);
  delete legacy.snapshot.refinement.confirmationSource;
  x.store().put('tasks', legacy);
  await assert.rejects(x.invoke('batch.review', ordinary), /没有要制作/);
  await assert.rejects(x.invoke('batch.review', redraw), /没有要制作/);
  await chat('确认新指令', { reply: '收到' });
  await chat('确认这版指令！', { reply: '好的' });
  for (const extra of [{ expectedFinalPrompt: '过期建议' }, { versionId: 'wrong' }, { itemId: 'item-2' }, { outputId: 'old' }]) {
    assert.throws(() => apply(extra), /核对/);
  }
  assert.deepEqual(project(), before);
  assert.equal(apply().id, v.id);
  const saved = project();
  assert.equal(saved.activeMaterialListId, before.activeMaterialListId);
  assert.equal(saved.materialsRevision, before.materialsRevision + 1);
  assert.equal(saved.materials[0].description, prompt);
  assert.deepEqual(saved.materialLists[0].materials, saved.materials);
  assert.deepEqual(saved.materials[1], before.materials[1]);
  assert.ok(saved.materials.every(row => !row.selected));
  assert.deepEqual(x.store().list('planVersions'), [v]);
  assert.ok(x.store().get('messages', task.assistantMessageId).refinement.confirmedAt);
  assert.equal(items()[0].instruction.finalPrompt, prompt);
  assert.equal(items()[0].material.description, prompt);
  assert.deepEqual(items()[0].currentOutput, source.currentOutput);
  assert.equal(x.calls.length, requests);
  assert.equal(apply().id, v.id);
  assert.deepEqual(project(), saved);
  await assert.rejects(x.invoke('batch.review', ordinary), /没有要制作/);
  await assert.rejects(x.invoke('batch.start', { ...redraw, requestId: randomUUID() }), /没有要制作/);
  await assert.rejects(x.invoke('batch.review', { ...redraw, itemIds: ['item-1', 'item-2'] }), /单张/);
  await assert.rejects(x.invoke('batch.review', { ...redraw, modelBindingId: 'missing' }), /图片模型/);
  await assert.rejects(x.invoke('batch.review', { ...redraw, outputAuthorizationId: 'wrong' }), /授权/);
  const preview = await x.invoke('batch.review', redraw);
  assert.equal(preview.requestCount, 1);
  assert.equal(x.calls.length, requests);
  const start = () => x.invoke('batch.start', { ...redraw, previewKey: preview.previewKey, requestId: randomUUID() });
  const run = await start(); await x.idle();
  assert.equal(run.items.length, 1);
  assert.equal(run.items[0].finalPrompt, prompt);
  assert.equal((await start()).id, run.id);
  assert.equal(x.calls.length, requests + 1);
  assert.deepEqual(project().instructionOverrides, saved.instructionOverrides);
  await assert.rejects(x.invoke('batch.review', redraw), /已提交|原图已变化/);
  assert.equal(x.invoke('plan.list', scope).length, 1);
  const destination = path.join(x.outputDirectory, 'generated');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination });
  assert.equal(items()[0].instruction.finalPrompt, prompt);
});

test('changing the material after discussion invalidates the suggestion rather than overwriting it', async t => {
  const { x, project, scope, apply, redraw } = await fixture(t, { selected: true });
  x.invoke('project.materials.update', { ...scope, revision: project().materialsRevision, selectedIds: ['item-2'] });
  const before = project();
  assert.throws(() => apply(), /已变化/);
  await assert.rejects(x.invoke('batch.review', redraw), /已变化/);
  assert.deepEqual(project(), before);
});

test('long instructions survive backup; ordinary review and later split still work with a proven description change', async t => {
  const prompt = '橙' + '🟠'.repeat(3000);
  const { x, scope, project, v, items, apply, ordinary, chat } = await fixture(t, { selected: true, prompt });
  apply();
  assert.ok(project().materials[0].description.length <= 4000);
  assert.match(project().materials[0].description, /完整内容见图片指令文档/);
  assert.equal(x.invoke('plan.get', scope).materialsRevisionAligned, true);
  const destination = path.join(x.outputDirectory, 'saved');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination });
  x.reopen();
  assert.equal(apply().id, v.id);
  assert.equal(items()[0].instruction.finalPrompt, prompt);
  const auth = await x.invoke('batch.pickDirectory', {});
  const preview = await x.invoke('batch.review', { ...ordinary, outputAuthorizationId: auth.authorizationId });
  assert.equal(preview.requestCount, 1);
  const split = await chat('直接拆成两个素材条目', { reply: '已整理', splitItems: ['甲', '乙'].map(name => ({ name, scene: name, finalPrompt: '独立绘制' + name })) },
    { itemId: items()[1].itemId, outputId: items()[1].currentOutputId });
  const receipt = x.store().get('messages', split.assistantMessageId);
  assert.ok(receipt.materialSplit, receipt.content);
  assert.equal(x.invoke('plan.list', scope)[0].items[0].finalPrompt, prompt);
});

test('a later edit without a suggestion cannot be skipped as a confirmation', async t => {
  const { chat, apply } = await fixture(t);
  await chat('确认新指令，但把按钮换成蓝色', { reply: '请澄清' });
  assert.throws(() => apply(), /后续讨论/);
});

test('document-only projects save the current prompt without inventing a list', async t => {
  const { x, project, apply, items, prompt, redraw } = await fixture(t, { bound: false });
  apply();
  assert.equal(project().materialLists.length, 0);
  assert.equal(items()[0].instruction.finalPrompt, prompt);
  assert.equal((await x.invoke('batch.review', redraw)).requestCount, 1);
});

test('direct reviewed AI generation commits its approval to the current list and document exactly once', async t => {
  const { x, scope, project, v, items, task, apply, redraw, prompt } = await fixture(t, { selected: true });
  const original = project(), before = items(), calls = x.calls.length;
  const review = await x.invoke('batch.review', redraw);
  const otherGrant = await x.invoke('batch.pickDirectory', {});
  const alternate = { ...redraw, outputAuthorizationId: otherGrant.authorizationId };
  const alternateReview = await x.invoke('batch.review', alternate);
  assert.notEqual(review.previewKey, alternateReview.previewKey);
  assert.deepEqual(project(), original);
  const payload = { ...redraw, previewKey: review.previewKey, requestId: randomUUID() };
  const run = await x.invoke('batch.start', payload);
  await x.idle();
  const saved = project();
  assert.equal(saved.activeMaterialListId, original.activeMaterialListId);
  assert.equal(saved.materials[0].description, prompt);
  assert.deepEqual(saved.materialLists[0].materials, saved.materials);
  assert.deepEqual(saved.materials.map(row => row.selected), original.materials.map(row => row.selected));
  assert.equal(items()[0].instruction.finalPrompt, prompt);
  assert.deepEqual(items()[0].currentOutput, before[0].currentOutput);
  assert.deepEqual(items()[1], before[1]);
  assert.ok(x.store().get('messages', task.assistantMessageId).refinement.confirmedAt);
  assert.deepEqual(x.store().list('planVersions'), [v]);
  assert.equal(apply().id, v.id);
  assert.equal((await x.invoke('batch.start', { ...payload, requestId: randomUUID() })).id, run.id);
  await assert.rejects(x.invoke('batch.review', alternate), /已提交/);
  await assert.rejects(x.invoke('batch.start', { ...alternate, previewKey: alternateReview.previewKey, requestId: randomUUID() }), /已提交/);
  assert.deepEqual(project(), saved);
  assert.equal(x.calls.length, calls + 1);
  const destination = path.join(x.outputDirectory, 'direct-approved');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination });
  x.reopen();
  assert.equal((await x.invoke('batch.start', payload)).id, run.id);
  const grant = await x.invoke('batch.pickDirectory', { runId: run.id });
  await assert.rejects(x.invoke('batch.review', { ...redraw, outputAuthorizationId: grant.authorizationId }), /已提交/);
  const explicitRedo = await x.invoke('batch.redo', { runId: run.id, itemId: redraw.itemIds[0], requestId: randomUUID() });
  await x.idle();
  assert.notEqual(explicitRedo.id, run.id);
  assert.equal(explicitRedo.items[0].finalPrompt, prompt);
  assert.equal(x.calls.length, calls + 2);
  assert.equal(x.invoke('plan.get', scope).materialsRevisionAligned, true);
});

test('restoring the original description via a new approval still allows ordinary batch review', async t => {
  const { x, scope, project, items, apply, ordinary, chat } = await fixture(t, { selected: true });
  const original = project().materials[0].description;
  apply();
  const back = await chat('改回原来', { reply: '改回', finalPrompt: original });
  apply({ taskId: back.id, expectedFinalPrompt: original });
  assert.equal(project().materials[0].description, original);
  assert.equal(items()[0].instruction.finalPrompt, original);
  assert.equal(x.invoke('plan.get', scope).materialsRevisionAligned, true);
  assert.equal((await x.invoke('batch.review', ordinary)).requestCount, 1);
  x.invoke('project.materials.update', { ...scope, revision: project().materialsRevision, selectedIds: ['item-2'] });
  await assert.rejects(x.invoke('batch.review', ordinary), /已变化/);
});

test('a prior run without a confirmation receipt blocks later local confirmation', async t => {
  const { x, scope, project, items, task, apply, redraw } = await fixture(t, { selected: true });
  const original = project(), priorMessage = x.store().get('messages', task.assistantMessageId);
  const adoptedId = items()[0].currentOutputId, calls = x.calls.length;
  const review = await x.invoke('batch.review', redraw);
  const run = await x.invoke('batch.start', { ...redraw, previewKey: review.previewKey, requestId: randomUUID() });
  await x.idle();
  // Recreate an older run without the newer receipt. Keep all discussion
  // bindings current so only the durable run can prevent a late confirmation.
  x.store().put('messages', priorMessage);
  x.store().put('projects', original);
  assert.equal(items()[0].currentOutputId, adoptedId);
  assert.equal(x.store().get('batchRuns', run.id).refinementTaskId, task.id);
  const before = project();
  assert.throws(() => apply(), /已提交生成/);
  assert.throws(() => x.invoke('project.material.refinement.apply', {
    projectId: scope.projectId, materialBatchId: scope.materialBatchId, taskId: task.id,
  }), /已提交生成/);
  await assert.rejects(x.invoke('batch.review', redraw), /已提交生成/);
  assert.deepEqual(project(), before);
  assert.deepEqual(x.store().get('messages', task.assistantMessageId), priorMessage);
  assert.equal(x.calls.length, calls + 1);
});

test('reviewed manual image edits update current material descriptions and preserve approval across backup', async t => {
  const { x, scope, project, v, items, apply, ordinary } = await fixture(t, { selected: true });
  apply();
  const before = project(), adopted = items().map(row => row.currentOutputId), calls = x.calls.length;
  const manualPrompts = items().map((row, i) => ({
    itemId: row.itemId, basePrompt: row.instruction.finalPrompt,
    finalPrompt: i === 0 ? '蓝' + '🔵'.repeat(3000) : '清晰的蓝色边缘',
  }));
  const itemIds = manualPrompts.map(row => row.itemId);
  const manual = { ...ordinary, itemIds, forceItemIds: itemIds, manualPrompts };
  const review = await x.invoke('batch.review', manual);
  assert.deepEqual(project(), before);
  const payload = { ...manual, previewKey: review.previewKey, requestId: randomUUID() };
  const run = await x.invoke('batch.start', payload);
  await x.idle();
  assert.equal((await x.invoke('batch.start', payload)).id, run.id);
  const saved = project();
  assert.equal(saved.activeMaterialListId, before.activeMaterialListId);
  assert.equal(saved.materialsRevision, before.materialsRevision + 1);
  assert.equal(saved.materialsConfirmedRevision, saved.materialsRevision);
  assert.equal(saved.materials[1].description, manualPrompts[1].finalPrompt);
  assert.ok(saved.materials[0].description.length <= 4000);
  assert.match(saved.materials[0].description, /完整内容见图片指令文档/);
  assert.deepEqual(saved.materialLists[0].materials, saved.materials);
  assert.deepEqual(saved.materials.map(row => row.selected), before.materials.map(row => row.selected));
  assert.deepEqual(items().map(row => row.currentOutputId), adopted);
  assert.equal(items()[0].material.description, saved.materials[0].description);
  assert.equal(items()[0].instruction.finalPrompt, manualPrompts[0].finalPrompt);
  assert.deepEqual(x.store().list('planVersions'), [v]);
  assert.equal(x.calls.length, calls + 2);
  const destination = path.join(x.outputDirectory, 'manual-approved');
  await createBackup({ store: x.store(), destination }); await restoreBackup({ store: x.store(), source: destination });
  x.reopen();
  assert.equal(x.invoke('plan.get', scope).materialsRevisionAligned, true);
  const auth = await x.invoke('batch.pickDirectory', {});
  const second = await x.invoke('batch.review', { ...ordinary, itemIds: [itemIds[1]], forceItemIds: [itemIds[1]], outputAuthorizationId: auth.authorizationId });
  assert.equal(second.requestCount, 1);
  assert.equal(second.items.find(row => row.selected).finalPrompt, manualPrompts[1].finalPrompt);
});
