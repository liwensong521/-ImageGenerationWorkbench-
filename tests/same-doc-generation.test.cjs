'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

const inventory = items => items.map(({ itemId:id, name, group, scene:description }) =>
  ({ id, name, group, description, sourceAssetIds:[], selected:true }));
const added = { ...candidate().items[1], number:3, itemId:'new', name:'底座', scene:'玻璃', finalPrompt:'玻璃底座' };

async function fixture(t) {
  let reply, requests = [];
  const x = setup(t, { chat: async input => { requests.push(input); return { text:JSON.stringify(reply) }; } });
  const projectId = x.project().id;
  const get = () => x.invoke('project.get', { id:projectId });
  const list = () => x.invoke('plan.list', {projectId});
  const chat = async (value, prompt = '生成素材清单') => {
    reply = value;
    const task = x.invoke('project.chat', {projectId, prompt, modelBindingId:x.chat.id, requestId:randomUUID()});
    await x.idle();
    return x.store().get('messages', task.assistantMessageId);
  };
  const generate = async (value, options = {}) => {
    reply = value;
    const task = x.generate(projectId, { autoApply:true, ...options });
    await x.idle();
    return task;
  };
  await chat({ reply:'清单', materials:inventory(candidate().items) });
  assert.equal(list().length, 0);
  await generate(candidate());
  assert.equal(list().length, 1);
  const original = list()[0], versionId = original.id;
  assert.equal(original.materialListId, get().activeMaterialListId);
  assert.equal(get().materialsConfirmedRevision, get().materialsRevision);
  const confirm = () => x.invoke('plan.confirm', {projectId, versionId:list()[0].id, modelBindingId:x.image.id});
  const apply = task => x.invoke('plan.apply', {projectId, recover:true, taskId:task.id});
  const roundTrip = async name => {
    const destination = path.join(x.outputDirectory, name);
    await createBackup({store:x.store(),destination}); await restoreBackup({store:x.store(),source:destination}); x.reopen();
  };
  return { x, projectId, get, list, requests, chat, generate, original, versionId, confirm, apply, roundTrip };
}

test('same inventory: no-op needs neither model nor task; edited rows stay local; delta is restricted to new and changed IDs', async t => {
  const { x, projectId, get, list, requests, chat, generate, versionId, confirm, roundTrip } = await fixture(t);
  const before = confirm(), count = requests.length;
  assert.equal((await generate(null, {modelBindingId:'gone'})).unchanged, true);
  assert.equal(requests.length, count); assert.deepEqual(list(),[before]);
  assert.throws(() => x.invoke('plan.create', { projectId, requestId:randomUUID() }), /已有/);
  assert.throws(() => x.apply(projectId), /已有/);
  const manual = x.invoke('plan.update', { projectId, versionId, itemId:'cover', changes:{finalPrompt:'手动保护文字'} });
  assert.equal(manual.version, 1); assert.equal(manual.confirmedAt, null);
  assert.equal((await generate(null)).unchanged, true);
  const rows = [...candidate().items.map(item => ({...item,scene:item.scene+'新'})), added];
  await chat({reply:'更新清单', materials:inventory(rows)});
  assert.equal(get().materialLists.length, 1);
  const task = await generate(candidate({items:[{...rows[1],finalPrompt:'新的特写'}, added]}));
  assert.deepEqual(task.snapshot.planContext.targetItemIds, ['detail', 'new']);
  const latest = list()[0];
  assert.equal(list().length, 1); assert.equal(latest.version, 1); assert.equal(latest.items.length, 3);
  assert.equal(latest.items[0].finalPrompt,'手动保护文字'); assert.match(latest.items[1].finalPrompt,/新的特写/);
  assert.equal(latest.materialListId, manual.materialListId); assert.equal(x.calls.length,0);
  assert.equal((await generate(null)).unchanged,true);
  await roundTrip('manual-delta');
  assert.deepEqual(list(),[latest]);
});

test('rewrite is only a preview, rechecks identity, preserves image selections and run-linked manual prompt through incremental updates', async t => {
  const { x, projectId, versionId, get, list, chat, generate, confirm, apply, roundTrip } = await fixture(t);
  const original = confirm();
  const directory = await x.invoke('batch.pickDirectory', {});
  const input = { projectId, versionId, materialBatchId:get().activeBatchId, modelBindingId:x.image.id, batchSize:4, mode:'batch',
    outputDirectory:directory.directory, outputAuthorizationId:directory.authorizationId };
  const run = await x.invoke('batch.start', {...input, requestId:randomUUID()}); await x.idle();
  const oldRun = x.store().get('batchRuns',run.id), originalResults = x.invoke('batch.results', input).items;
  const edit = { ...input, itemIds:['cover'], forceItemIds:['cover'],
    manualPrompts:[{itemId:'cover',basePrompt:original.items[0].finalPrompt,finalPrompt:'已采用的手动文字'}] };
  const review = await x.invoke('batch.review', edit);
  await x.invoke('batch.start', {...edit,previewKey:review.previewKey,requestId:randomUUID()}); await x.idle();
  const images = x.calls.length;
  const rows = [...candidate().items, added];
  await chat({reply:'补一项',materials:inventory(rows)});
  const delta = await generate(candidate({expectedCount:1,items:[added]}));
  assert.deepEqual(delta.snapshot.planContext.targetItemIds,['new']);
  const active = list()[0]; assert.equal(active.version,1); assert.ok(active.confirmedAt);
  assert.equal(active.items[0].finalPrompt,'已采用的手动文字');
  const rewritten = candidate({commonRequirements:'改用紫色',expectedCount:3,items:rows});
  const preview = await generate(rewritten,{freshDocument:true});
  assert.deepEqual(list(),[active]);
  const diff = get().candidate.rewritePreview;
  assert.equal(diff.versionId,active.id);
  assert.match(diff.changes.find(row => row.itemId==='cover').before,/已采用的手动文字/);
  assert.throws(() => x.invoke('plan.apply',{projectId}), /已有/);
  assert.deepEqual(x.store().get('batchRuns',run.id),oldRun);
  await roundTrip('rewrite-preview');
  // Restore intentionally invalidates directory authorization and updates its timestamp.
  const restoredRun = x.store().get('batchRuns',run.id);
  assert.deepEqual(restoredRun.items,oldRun.items); assert.equal(restoredRun.planChecksum,oldRun.planChecksum);
  const applied = apply(preview); assert.equal(apply(preview).id,applied.id);
  assert.deepEqual(list(),[applied]); assert.equal(applied.version,1); assert.equal(applied.materialListId,original.materialListId);
  assert.equal(get().candidate.rewritePreview,undefined); assert.equal(get().confirmedVersionId,applied.id);
  assert.match(applied.items[0].finalPrompt,/改用紫色/);
  const results = x.invoke('batch.results', {...input,versionId:applied.id}).items;
  assert.equal(results[0].currentOutputId,originalResults[0].currentOutputId);
  assert.equal(results[1].currentOutputId,originalResults[1].currentOutputId);
  assert.deepEqual(x.store().get('batchRuns',run.id),restoredRun); assert.equal(x.calls.length,images);
  await roundTrip('rewrite-applied'); assert.deepEqual(list(),[applied]);
});

test('stale rewrite fails closed on later inventory changes, and survives neither a candidate swap nor a manual edit', async t => {
  const { x, projectId, get, list, generate, original, apply } = await fixture(t);
  const task = await generate(candidate({commonRequirements:'蓝色'}), {freshDocument:true});
  x.invoke('project.materials.update',{projectId,revision:get().materialsRevision,selectedIds:['detail']});
  assert.throws(() => apply(task), /变化|过期/); assert.deepEqual(list(), [original]);
  const later = await generate(candidate({commonRequirements:'另一份'}), {freshDocument:true});
  assert.throws(() => apply(task), /已变化/);
  const edited = x.invoke('plan.update', {projectId, versionId:original.id, itemId:'detail', changes:{finalPrompt:'新手动'}});
  assert.throws(() => apply(later), /变化|过期/); assert.deepEqual(list(), [edited]); assert.equal(x.calls.length,0);
});

test('planning changes on a confirmed structured document remain v1 and undo restores its exact confirmed snapshot', async t => {
  const { x, projectId, get, list, chat, confirm, roundTrip } = await fixture(t);
  const original = confirm();
  const reply = await chat({changes:[{itemId:'cover',selected:false}],answeredQuestionIds:[],questions:[]},'封面暂缓');
  assert.equal(reply.planningReceipt?.status,'saved',reply.content);
  assert.equal(list().length,1); assert.equal(list()[0].version,1);
  assert.equal(list()[0].confirmedAt,null); assert.equal(list()[0].items.length,1);
  await roundTrip('planning-change');
  x.invoke('project.chat.undo',{projectId,materialBatchId:get().activeBatchId,taskId:reply.taskId});
  assert.deepEqual(list(),[original]); assert.equal(get().confirmedVersionId,original.id);
  await roundTrip('planning-undo'); assert.deepEqual(list(),[original]); assert.equal(x.calls.length,0);
});
