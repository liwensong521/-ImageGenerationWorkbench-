'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { setup, candidate } = require('./helpers/batch.cjs');

async function pending(t, count = 2) {
  const items = Array.from({ length: count }, (_, i) => ({ ...candidate().items[0], itemId: i ? `part-${i}` : 'portraits', number: i + 1, name: i ? `素材 ${i}` : '头像人物内容' }));
  const materials = [...items.map(item => ({ id: item.itemId, name: item.name, group: item.group, description: item.scene, sourceAssetIds: [] })),
    { id: 'illustration', name: '半身立绘', group: '角色', description: '以后制作', sourceAssetIds: [] }];
  let response = { reply: '完整素材清单', materials };
  let calls = 0;
  const f = setup(t, { chat: async () => { calls++; return { text: JSON.stringify(response) }; } });
  const p = f.project();
  const chat = prompt => f.invoke('project.chat', { projectId: p.id, modelBindingId: f.chat.id, requestId: randomUUID(), prompt });
  const project = () => f.invoke('project.get', { id: p.id });
  const version = () => f.invoke('plan.get', { projectId: p.id });
  chat('整理素材清单'); await f.idle();
  f.invoke('project.materials.update', { projectId: p.id, revision: project().materialsRevision, selectedIds: items.map(i => i.itemId) });
  const originalPlan = candidate({ expectedCount: count, items, questions: ['头像人物是否制作？', '背景是否透明？'] });
  response = { reply: '请确认问题', plan: originalPlan };
  chat('生成图片指令文档'); await f.idle();
  const original = version(); assert.equal(original.items.length, count);
  return { f, p, chat, project, version, original, materials, items, calls: () => calls, reply: value => { response = value; },
    reduced: () => ({ reply: '已按确认同步清单和文档', materials: materials.map(m => m.id === 'portraits' ? { ...m, description: '人物暂不制作，保留素材记录', selected: false } : m),
      plan: candidate({ expectedCount: count - 1, items: items.slice(1), commonRequirements: '透明背景', questions: [] }) }) };
}

// Reproduces the live 64 records / 63 selected -> 62 selected failure through real persistence.
test('confirmed deferral synchronizes 63 to 62 in the existing draft and survives reopening', async t => {
  const h = await pending(t, 63), before = h.project(), calls = h.calls();
  h.reply(h.reduced());
  const task = h.chat('头像人物先不做，其他问题已确认，透明背景，可以重新生成此指令文档'); await h.f.idle();
  const p = h.project(), v = h.version();
  assert.equal(p.materials.length, 64);
  assert.equal(p.materials.filter(m => m.selected).length, 62);
  assert.equal(p.materials.find(m => m.id === 'portraits').selected, false);
  assert.equal(p.materials.find(m => m.id === 'illustration').selected, false);
  assert.equal(p.expectedCount, 62); assert.equal(p.materialsRevision, before.materialsRevision + 1);
  assert.equal(v.id, h.original.id); assert.equal(v.items.length, 62); assert.equal(v.expectedCount, 62);
  assert.deepEqual(v.questions, []); assert.match(v.items[0].finalPrompt, /透明背景/);
  assert.equal(v.materialSnapshot.materials.filter(m => m.selected).length, 62);
  assert.equal(v.materialsRevision, p.materialsRevision);
  assert.equal(h.f.invoke('plan.list', { projectId: h.p.id }).length, 1);
  assert.equal(h.f.store().get('messages', task.assistantMessageId).planVersionId, v.id);
  assert.equal(h.calls(), calls + 1); assert.equal(h.f.invoke('state.get').batchRuns.length, 0);
  h.f.reopen(); assert.deepEqual(h.version(), v);
  assert.equal(h.f.invoke('plan.confirm', { projectId: h.p.id, versionId: v.id, modelBindingId: h.f.image.id }).id, v.id);
});

// Catches treating an explicit synchronization request as list-only discussion.
for (const prompt of [
  '按照上述我确认的清单 直接修改数量 意思及时保持素材的数量和指令文档的数量一致',
  '同步素材清单和指令文档',
  '按确认结果修改指令文档',
  '把当前文档更新为确认后的内容',
]) test(`confirmation synchronization creates an updated document: ${prompt}`, async t => {
  const h = await pending(t); h.reply(h.reduced());
  const task = h.chat(prompt); await h.f.idle();
  assert.equal(task.snapshot.planContext.planRequested, true);
  assert.equal(h.version().id, h.original.id); assert.equal(h.version().items.length, 1);
  assert.deepEqual(h.version().questions, []); assert.equal(h.project().expectedCount, 1);
  assert.equal(h.f.store().get('messages', task.assistantMessageId).planVersionId, h.original.id);
});

// Catches broadening sync recognition into permission for negated, deferred or questioned work.
test('synchronization intent respects negation deferral and questions', async t => {
  const h = await pending(t);
  h.reply({ reply: '继续讨论', plan: candidate({ items: h.items, questions: [] }) });
  for (const prompt of ['不要同步素材清单和指令文档', '以后再同步素材清单和指令文档', '怎么同步素材清单和指令文档？',
    '同步素材清单和指令文档之前先讨论', '只修改素材清单，不要修改指令文档', '不用更新当前文档',
    '保持素材数量和指令文档数量一致是什么意思？', '请保持素材清单和指令文档原样']) {
    const task = h.chat(prompt); await h.f.idle();
    assert.equal(task.snapshot.planContext.planRequested, false, prompt);
    assert.deepEqual(h.version(), h.original, prompt);
  }
});

// Catches actions swallowing a later negation, preposed objects and informational questions.
test('sync wording cannot authorize an explicitly denied deferred or informational update', async t => {
  const h = await pending(t);
  h.reply(h.reduced());
  for (const prompt of [
    '只修改素材说明而不要修改指令文档',
    '不要把素材清单同步到指令文档',
    '等明天再同步素材清单和指令文档',
    '同步素材清单和指令文档会改变哪些内容？',
    '同步素材清单和指令文档需要多久？',
  ]) await t.test(prompt, async () => {
    const task = h.chat(prompt); await h.f.idle();
    assert.equal(task.snapshot.planContext.planRequested, false, prompt);
    assert.deepEqual(h.version(), h.original, prompt);
    assert.equal(h.f.store().get('messages', task.assistantMessageId).planVersionId, undefined);
  });
});

// Catches silently treating a model omission as user-approved deselection.
test('unexplained plan omissions preserve the list and draft and lead with the save failure', async t => {
  const h = await pending(t), before = h.project();
  const response = h.reduced(); delete response.materials;
  h.reply(response);
  const task = h.chat('背景透明，重新生成'); await h.f.idle();
  assert.deepEqual(h.project().materials, before.materials); assert.deepEqual(h.version(), h.original);
  assert.equal(h.project().expectedCount, 2);
  const message = h.f.store().get('messages', task.assistantMessageId);
  assert.match(message.content, /^素材与指令未更新/);
  assert.match(message.content, /未应用/); assert.equal(message.planVersionId, undefined);
});

// Catches partial list application when an authorized document response contains no document.
test('missing requested plan cannot partially apply materials or claim synchronization succeeded', async t => {
  const h = await pending(t), before = h.project();
  const response = h.reduced(); delete response.plan; h.reply(response);
  const task = h.chat('头像暂缓，重新生成指令文档'); await h.f.idle();
  assert.deepEqual(h.project().materials, before.materials);
  assert.equal(h.project().materialsRevision, before.materialsRevision);
  assert.deepEqual(h.version(), h.original);
  assert.match(h.f.store().get('messages', task.assistantMessageId).content, /^素材与指令未更新/);
});

// Catches accepting truthy strings as selections and discarding an existing user selection when omitted.
test('explicit selection updates support re-inclusion and omission preserves choices', async t => {
  const h = await pending(t);
  h.reply({ reply: '保留原选择', materials: h.materials }); h.chat('只更新素材说明'); await h.f.idle();
  assert.equal(h.project().materials.find(m => m.id === 'illustration').selected, false);
  h.reply({ reply: '加入半身立绘', materials: h.materials.map(m => m.id === 'illustration' ? { ...m, selected: true } : m) });
  h.chat('半身立绘现在加入制作清单'); await h.f.idle();
  assert.equal(h.project().materials.find(m => m.id === 'illustration').selected, true);
  assert.equal(h.project().expectedCount, 3);
});

test('non-boolean selection rejects the entire proposed update', async t => {
  const h = await pending(t), before = h.project();
  const response = h.reduced(); response.materials[0].selected = 'false'; h.reply(response);
  const task = h.chat('头像暂缓，重新生成指令文档'); await h.f.idle();
  assert.deepEqual(h.project().materials, before.materials); assert.deepEqual(h.version(), h.original);
  assert.match(h.f.store().get('messages', task.assistantMessageId).content, /选择|selected/);
});
