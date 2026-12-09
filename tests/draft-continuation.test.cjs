'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { setup, candidate } = require('./helpers/batch.cjs');

async function pendingDraft(t) {
  let response = { reply: '已整理草稿，请确认背景。', materials: candidate().items.map(row => ({ id: row.itemId, name: row.name, group: row.group, description: row.scene, sourceAssetIds: [] })), plan: candidate({ questions: ['背景是否透明？'] }) };
  const calls = [];
  const x = setup(t, { chat: async input => { calls.push(input); return { text: JSON.stringify(response) }; } });
  const p = x.project();
  const chat = (prompt, extra = {}) => x.invoke('project.chat', { projectId: p.id, materialBatchId: x.invoke('project.get', { id: p.id }).activeBatchId, modelBindingId: x.chat.id, requestId: crypto.randomUUID(), prompt, ...extra });
  chat('生成图片指令文档'); await x.idle();
  const versions = () => x.invoke('plan.list', { projectId: p.id });
  const first = versions()[0]; assert.ok(first?.questions.length);
  return { x, p, first, chat, calls, versions, reply: value => { response = value; } };
}

// Catches treating the user's contextual regenerate request as discussion, and allocating a new document for its answer.
test('confirming pending questions and regenerating updates the same draft and survives reopening', async t => {
  const f = await pendingDraft(t);
  f.reply({ reply: '已按确认结果更新。', plan: candidate({ commonRequirements: '透明背景', questions: [] }) });
  const task = f.chat('确认了这些问题，使用透明背景，重新生成'); await f.x.idle();
  assert.equal(task.snapshot.planContext.planRequested, true);
  assert.equal(task.snapshot.planContext.currentPlan.id, f.first.id);
  const updated = f.versions(); assert.equal(updated.length, 1);
  assert.equal(updated[0].id, f.first.id); assert.equal(updated[0].version, f.first.version);
  assert.deepEqual(updated[0].questions, []); assert.match(updated[0].items[0].finalPrompt, /透明背景/);
  assert.notEqual(updated[0].contentChecksum, f.first.contentChecksum);
  assert.equal(f.x.store().get('messages', task.assistantMessageId).planVersionId, f.first.id);
  assert.equal(f.x.invoke('project.get', { id: f.p.id }).generationVersionId, null);
  const repeated = f.chat('确认了这些问题，使用透明背景，重新生成', { requestId: task.requestId });
  assert.equal(repeated.id, task.id); assert.equal(f.calls.length, 2);
  f.x.reopen(); assert.deepEqual(f.versions()[0], updated[0]);
});

// Catches the generation button discarding the questions, full item prompts, or the user's preceding answer.
test('generate after answering questions continues the pending document with complete context', async t => {
  const f = await pendingDraft(t);
  f.reply({ reply: '收到，背景按透明处理。' }); f.chat('背景透明，保留金色描边'); await f.x.idle();
  f.reply(candidate({ commonRequirements: '透明背景，金色描边', questions: [] }));
  const task = f.x.generate(f.p.id, { autoApply: true }); await f.x.idle();
  assert.equal(task.snapshot.planContext.currentPlan?.id, f.first.id);
  assert.equal(task.snapshot.planContext.currentPlan.items[0].finalPrompt, f.first.items[0].finalPrompt);
  assert.ok(JSON.stringify(f.calls.at(-1).messages).includes('背景透明，保留金色描边'));
  assert.equal(f.versions().length, 1); assert.equal(f.versions()[0].id, f.first.id);
  assert.deepEqual(f.versions()[0].questions, []);
});

// Catches broadening bare regeneration into an unconditional document-writing command.
test('bare regeneration without pending questions stays in discussion', async t => {
  const f = await pendingDraft(t);
  f.reply({ reply: '完成。', plan: candidate() }); f.chat('生成图片指令文档'); await f.x.idle();
  f.reply({ reply: '讨论。', plan: candidate({ title: '不应写入' }) });
  const task = f.chat('重新生成'); await f.x.idle();
  assert.equal(task.snapshot.planContext.planRequested, false);
  assert.ok(f.versions().every(row => row.title !== '不应写入'));
});

// Catches negation, deferred work, or a question authorizing a paid document operation merely because a draft is pending.
test('pending draft continuation respects negation, questions and deferred requests', async t => {
  const f = await pendingDraft(t); f.reply({ reply: '继续讨论。', plan: candidate() });
  for (const prompt of ['不要重新生成', '重新生成之前先说说原因', '以后再重新生成', '怎么重新生成？', '重新生成是什么意思？']) {
    const task = f.chat(prompt); await f.x.idle();
    assert.equal(task.snapshot.planContext.planRequested, false, prompt);
  }
  assert.equal(f.versions().length, 1); assert.deepEqual(f.versions()[0], f.first);
});

// Catches a material-only regeneration request being promoted to document continuation just because questions are pending.
test('regenerating only the materials list does not authorize updating the pending document', async t => {
  const f = await pendingDraft(t); f.reply({ reply: '仅整理素材。', plan: candidate({ title: '不应覆盖文档' }) });
  for (const prompt of ['请重新生成素材清单，不要生成指令文档', '这些问题暂时不回答，重新整理素材列表']) {
    const task = f.chat(prompt); await f.x.idle();
    assert.equal(task.snapshot.planContext.planRequested, false, prompt);
  }
  assert.equal(f.versions().length, 1); assert.deepEqual(f.versions()[0], f.first);
});

// Catches a new screenshot inheriting a pending document from the previous materials list.
test('new screenshot produces the next draft without inheriting another list pending questions', async t => {
  const f = await pendingDraft(t); f.x.invoke('model.save', { ...f.x.chat, vision: true });
  const [asset] = await f.x.invoke('asset.import', {});
  f.reply({ reply: '新截图的新草稿。', materials: candidate().items.map(row => ({ id: row.itemId, name: row.name, group: row.group, sourceAssetIds: [asset.id] })), plan: candidate({ title: '新截图文档' }) });
  const task = f.chat('根据新截图生成图片指令文档', { attachmentAssetIds: [asset.id], attachmentMode: 'new' }); await f.x.idle();
  assert.notEqual(task.materialBatchId, f.first.materialBatchId);
  assert.equal(task.snapshot.planContext.currentPlan, null);
  const versions = f.versions(); assert.equal(versions.length, 2);
  assert.equal(versions[1].version, f.first.version + 1); assert.notEqual(versions[1].id, f.first.id);
  assert.deepEqual(versions[0], f.first); assert.equal(versions[1].materialBatchId, task.materialBatchId);
});

// Catches a delayed answer or manual recovery overwriting a document edited after submission.
test('a late continuation cannot overwrite a newer draft or bypass protection through recovery', async t => {
  const f = await pendingDraft(t); f.reply(candidate({ title: '迟到回复' }));
  const task = f.x.generate(f.p.id, { autoApply: true, prompt: '确认背景透明，重新生成' });
  const newer = f.x.invoke('plan.update', { projectId: f.p.id, versionId: f.first.id, itemId: 'cover', changes: { finalPrompt: '用户后续手动修改' } });
  await f.x.idle();
  assert.equal(f.versions().length, 2);
  assert.equal(f.x.invoke('project.get', { id: f.p.id }).draftVersionId, newer.id);
  assert.deepEqual(f.x.invoke('plan.get', { projectId: f.p.id, versionId: f.first.id }), f.first);
  assert.match(f.x.store().get('messages', task.assistantMessageId).content, /草稿.*变化|后续草稿/);
  assert.throws(() => f.x.invoke('plan.apply', { projectId: f.p.id, taskId: task.id, recover: true }), /草稿.*变化|后续草稿/);
});

// Catches the pending-document rule swallowing an explicit request for another standalone document.
test('explicit new independent document remains a new revision even when the current draft has questions', async t => {
  const f = await pendingDraft(t); f.reply(candidate({ title: '另一份独立文档' }));
  const task = f.x.generate(f.p.id, { autoApply: true, prompt: '根据当前素材生成一份全新独立的指令文档' }); await f.x.idle();
  assert.equal(task.snapshot.planContext.currentPlan, null);
  assert.equal(f.versions().length, 2); assert.deepEqual(f.versions()[0], f.first);
});

test('explicit new instruction document wording does not overwrite the pending draft', async t => {
  for (const prompt of ['重新生成一份独立的指令文档', '重新生成一份新的指令文档']) await t.test(prompt, async t => {
    const f = await pendingDraft(t); f.reply({ reply: '独立的新文档。', plan: candidate({ title: '独立文档' }) });
    const task = f.chat(prompt); await f.x.idle();
    assert.equal(task.snapshot.planContext.currentPlan, null);
    assert.equal(task.snapshot.planContext.draftUpdate, undefined);
    assert.equal(f.versions().length, 2); assert.deepEqual(f.versions()[0], f.first);
  });
});

// Catches a negated, deferred or questioned new-document phrase diverting a direct continuation into a new revision.
test('new document wording respects its own negation questions and deferral during continuation', async t => {
  for (const prompt of ['不要新建文档，直接重新生成', '不用另一份文档，重新生成', '怎么新建文档？先按透明背景重新生成', '以后新建文档，当前先重新生成', '新建文档之前先讨论，确认背景透明后重新生成']) await t.test(prompt, async t => {
    const f = await pendingDraft(t); f.reply({ reply: '已更新当前草稿。', plan: candidate() });
    const task = f.chat(prompt); await f.x.idle();
    assert.equal(task.snapshot.planContext.planRequested, true);
    assert.equal(task.snapshot.planContext.draftUpdate?.versionId, f.first.id);
    assert.equal(f.versions().length, 1); assert.equal(f.versions()[0].id, f.first.id);
  });
});
