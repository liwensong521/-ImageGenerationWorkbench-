const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, PNG, candidate } = require('./helpers/batch.cjs');
const { documentCommand } = require('../core/planning-chat.cjs');
const materialRows = [
  { id: 'cover', name: '封面', description: '主界面背景', group: '背景', sourceAssetIds: [] },
  { id: 'detail', name: '细节', description: '金币图标', group: '图标', sourceAssetIds: [] },
];
function chat(x, project, extra = {}) { return x.invoke('project.chat', { projectId: project.id, modelBindingId: x.chat.id, requestId: crypto.randomUUID(), prompt: '分析一下有哪些 UI 素材', ...extra }); }
function stateProject(x, p) { return x.invoke('project.get', { id: p.id }); }
function confirm(x, p, selectedIds = ['cover', 'detail']) { return x.invoke('project.materials.update', { projectId: p.id, selectedIds, revision: stateProject(x, p).materialsRevision, confirm: true }); }

test('multiple analysis images reach the model and survive a text-only follow-up and restart', async t => {
  const calls = [];
  const x = setup(t, { chat: async input => { calls.push(input); return { text: JSON.stringify({ reply: '发现背景和图标', materials: materialRows }) }; } }, { importImages: async () => Array.from({ length: 5 }, (_, i) => ({ bytes: PNG, name: `${i}.png` })) });
  x.invoke('model.save', { ...x.chat, vision: true });
  const assets = await x.invoke('asset.import', { purpose: 'analysis', limit: 12 });
  assert.equal(assets.length, 5);
  const p = x.project(); const first = chat(x, p, { attachmentAssetIds: assets.map(a => a.id) }); await x.idle();
  const parts = calls[0].messages.at(-1).content;
  assert.equal(parts.filter(p => p.type === 'image_url').length, 5);
  assert.equal(parts.find(p => p.type === 'image_url').image_url.url, `data:image/png;base64,${PNG.toString('base64')}`);
  const snapshot = x.invoke('state.get');
  assert.deepEqual(snapshot.messages.find(m => m.id === first.userMessageId).assetIds, assets.map(a => a.id));
  assert(!JSON.stringify(snapshot).includes('data:image/'));
  assert.equal(snapshot.messages.find(m => m.id === first.assistantMessageId).content, '发现背景和图标');
  x.reopen(); chat(x, p, { prompt: '第二张图的按钮也要' }); await x.idle();
  assert.equal(calls[1].messages.flatMap(m => Array.isArray(m.content) ? m.content : []).filter(p => p.type === 'image_url').length, 5);
});

test('unsupported vision, missing image and too many attachments reject before creating tasks', async t => {
  const x = setup(t); const p = x.project(); const [a] = await x.invoke('asset.import');
  assert.throws(() => chat(x, p, { attachmentAssetIds: [a.id] }), /图片理解/);
  x.invoke('model.save', { ...x.chat, vision: true });
  assert.throws(() => chat(x, p, { attachmentAssetIds: Array.from({ length: 13 }, (_, i) => `a-${i}`) }), /12/);
  fs.unlinkSync(path.join(x.store().assetsDirectory, a.fileName));
  assert.throws(() => chat(x, p, { attachmentAssetIds: [a.id] }), /丢失|不存在/);
  assert.equal(x.invoke('state.get').tasks.length, 0);
});

test('analysis import honors remaining slots and does not silently truncate the selection', async t => {
  const x = setup(t, {}, { importImages: async () => [{ bytes: PNG }, { bytes: PNG }, { bytes: PNG }] });
  await assert.rejects(x.invoke('asset.import', { purpose: 'analysis', limit: 2 }), /2/);
  assert.equal(x.invoke('state.get').assets.length, 0);
});

test('materials need no confirmation and a natural-language request creates one draft without image calls', async t => {
  let imageCalls = 0, chats = 0;
  const x = setup(t, { chat: async () => ({ text: JSON.stringify(++chats === 1 ? { reply: '已整理素材', materials: materialRows } : { reply: '已整理指令', plan: candidate() }) }), generate: async () => { imageCalls++; return { images: [{ bytes: PNG }] }; } });
  const p = x.project(); chat(x, p); await x.idle();
  assert.equal(stateProject(x, p).materialsConfirmedRevision, null);
  assert.equal(x.invoke('state.get').planVersions.length, 0);
  const task = chat(x, p, { prompt: '帮我生成图片指令文档吧', requestId: 'doc-once' }); await x.idle();
  assert.equal(chat(x, p, { prompt: '帮我生成图片指令文档吧', requestId: 'doc-once' }).id, task.id);
  const current = stateProject(x, p); const v = x.invoke('plan.get', { projectId: p.id });
  assert.equal(task.purpose, 'planning-chat');
  assert.equal(v.items.length, 2); assert.equal(v.confirmedAt, null);
  assert.equal(v.materialsRevision, current.materialsRevision);
  assert.equal(x.invoke('state.get').messages.find(m => m.id === task.assistantMessageId).planVersionId, v.id);
  assert.equal(x.invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id }).id, v.id);
  assert.equal(imageCalls, 0); assert.equal(chats, 2);
});

test('changing selected materials invalidates confirmation and an existing document; stale UI updates reject', async t => {
  let n = 0;
  const x = setup(t, { chat: async () => ({ text: ++n === 1 ? JSON.stringify({ reply: '素材', materials: materialRows }) : JSON.stringify(candidate()) }) });
  const p = x.project(); chat(x, p); await x.idle(); const confirmed = confirm(x, p);
  x.generate(p.id, { autoApply: true }); await x.idle(); const v = x.invoke('plan.get', { projectId: p.id });
  x.invoke('project.materials.update', { projectId: p.id, revision: confirmed.materialsRevision, selectedIds: ['cover'], confirm: false });
  assert.equal(stateProject(x, p).materialsConfirmedRevision, null);
  assert.throws(() => confirm(x, p, ['nonexistent']), /素材/);
  assert.throws(() => x.invoke('project.materials.update', { projectId: p.id, revision: confirmed.materialsRevision, selectedIds: ['cover'], confirm: true }), /更新|变化/);
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id }), /清单.*变化|已过期/);
});

test('direct document requests accept the default full sentence without broadening discussion into commands', () => {
  for (const prompt of ['请根据以上需求生成可审阅的图片指令文档。', '根据以上需求生成图片指令文档', '请根据上述需求整理一份可审阅的生图指令文档。', '请生成一份图片指令文档', '直接输出可审阅的提示词文档。']) assert.equal(documentCommand(prompt), true, prompt);
  for (const prompt of ['请不要根据以上需求生成可审阅的图片指令文档。', '请根据以上需求不要生成可审阅的图片指令文档。', '能根据以上需求生成可审阅的图片指令文档吗？', '请根据以上需求生成可审阅的图片指令文档好吗？', '确认以后再根据以上需求生成图片指令文档', '如果确认了就生成图片指令文档', '帮我生成一个文档图标']) assert.equal(documentCommand(prompt), false, prompt);
});

test('a first-turn screenshot request creates materials and a matching reviewable document in one call', async t => {
  const calls = []; let sourceId;
  const x = setup(t, { chat: async input => { calls.push(input); return { text: JSON.stringify({ reply: '已识别并整理重绘指令',
    materials: materialRows.map(row => ({ ...row, sourceAssetIds: [sourceId] })), plan: candidate() }) }; } });
  x.invoke('model.save', { ...x.chat, vision: true });
  const p = x.project(); [sourceId] = (await x.invoke('asset.import')).map(asset => asset.id);
  const task = chat(x, p, { prompt: '请根据截图生成可审阅的图片指令文档。', attachmentAssetIds: [sourceId], requestId: 'first-shot-plan' }); await x.idle();
  assert.equal(task.purpose, 'planning-chat');
  assert.equal(calls.length, 1);
  assert(calls[0].messages.some(message => Array.isArray(message.content) && message.content.some(part => part.type === 'image_url')));
  const v = x.invoke('plan.get', { projectId: p.id });
  assert.deepEqual(v.items.map(item => item.itemId), ['cover', 'detail']); assert.equal(v.confirmedAt, null);
  assert.equal(stateProject(x, p).draftVersionId, v.id);
  assert.equal(stateProject(x, p).expectedCount, 2);
  assert.equal(v.materialsRevision, stateProject(x, p).materialsRevision);
  assert.equal(x.invoke('state.get').messages.find(m => m.id === task.assistantMessageId).planVersionId, v.id);
});

test('a combined removal, redesign and instruction request binds the updated stable material ID', async t => {
  const calls = []; let n = 0;
  const initial = [{ id: 'button', name: '按钮', group: '控件', description: '金色按钮', sourceAssetIds: [] },
    { id: 'crystal', name: '晶石', group: '图标', description: '蓝色晶石', sourceAssetIds: [] }];
  const plan = candidate({ title: '紫色晶石重绘', commonRequirements: '统一紫金游戏风格，透明背景', expectedCount: 1,
    items: [{ ...candidate().items[0], itemId: 'model-new-id', name: '晶石', group: '图标', scene: '紫色晶石，重新设计棱面', finalPrompt: '紫色晶石，重新设计棱面和高光细节' }] });
  const x = setup(t, { chat: async input => { calls.push(input); return { text: JSON.stringify(++n === 1 ? { reply: '素材清单', materials: initial }
    : { reply: '已移除按钮并整理紫色晶石重绘指令', materials: [{ ...initial[1], id: 'model-new-id', description: '紫色晶石，重新设计棱面' }], plan }) }; } });
  const p = x.project(); chat(x, p); await x.idle();
  chat(x, p, { prompt: '按钮不要，晶石改成紫色，整理成重绘指令' }); await x.idle();
  const current = stateProject(x, p), v = x.invoke('plan.get', { projectId: p.id });
  assert.deepEqual(current.materials.map(row => row.id), ['crystal']);
  assert.equal(current.materials[0].description, '紫色晶石，重新设计棱面');
  assert.deepEqual(v.items.map(item => item.itemId), ['crystal']);
  assert.equal(v.items[0].finalPrompt, '统一紫金游戏风格，透明背景\n\n紫色晶石，重新设计棱面和高光细节');
  assert.equal(v.materialsRevision, current.materialsRevision);
  assert.equal(calls.length, 2);
});

test('an unsolicited plan cannot turn a list-only request into a document', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '素材清单', materials: materialRows, plan: candidate() }) }) });
  const p = x.project(); chat(x, p, { prompt: '只列出素材清单，不要生成重绘指令' }); await x.idle();
  assert.equal(stateProject(x, p).materials.length, 2);
  assert.equal(x.invoke('state.get').planVersions.length, 0);
});

test('an invalid combined plan cannot partially apply its new material list', async t => {
  let n = 0;
  const x = setup(t, { chat: async () => ({ text: JSON.stringify(++n === 1 ? { reply: '素材', materials: materialRows } : {
    reply: '已更新', materials: [{ ...materialRows[0], description: '不应提交的改动' }], plan: candidate({ expectedCount: 1 }) }) }) });
  const p = x.project(); chat(x, p); await x.idle(); const before = stateProject(x, p);
  const task = chat(x, p, { prompt: '移除图标并整理成重绘指令' }); await x.idle();
  assert.deepEqual(stateProject(x, p).materials, before.materials);
  assert.equal(stateProject(x, p).materialsRevision, before.materialsRevision);
  assert.equal(x.invoke('state.get').planVersions.length, 0);
  assert.match(x.invoke('state.get').messages.find(message => message.id === task.assistantMessageId).content, /未更新|未建立/);
});

test('a negative or question about document generation remains a conversation', async t => {
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '可以继续讨论' }) }) }); const p = x.project();
  for (const prompt of ['先不要生成图片指令文档', '生成图片指令文档是什么意思？', '确认以后再生成文档', '你能生成图片指令文档吗？', '我不想生成文档', '暂时不生成图片指令文档', '帮我生成一个文档图标']) { const task = chat(x, p, { prompt }); assert.equal(task.purpose, 'planning-chat'); await x.idle(); }
  assert.equal(x.invoke('state.get').planVersions.length, 0);
});

test('invalid structured suggestions do not erase confirmed materials or expose JSON as assistant text', async t => {
  let n = 0; const x = setup(t, { chat: async () => ({ text: JSON.stringify(++n === 1 ? { reply: '清单', materials: materialRows } : { reply: '新建议', materials: [{ id: 'bad', name: '', sourceAssetIds: ['invented'] }] }) }) });
  const p = x.project(); chat(x, p); await x.idle(); const before = confirm(x, p);
  const task = chat(x, p, { prompt: '再讨论一下' }); await x.idle();
  assert.deepEqual(stateProject(x, p).materials, before.materials);
  const answer = x.invoke('state.get').messages.find(m => m.id === task.assistantMessageId);
  assert.match(answer.content, /新建议/); assert(!answer.content.includes('"materials"'));
});

test('long discussions keep original screenshots and active requests protect their files', async t => {
  let resolveReply;
  const x = setup(t, { chat: async () => resolveReply ? new Promise(resolve => { resolveReply = resolve; }) : { text: JSON.stringify({ reply: '继续讨论' }) } });
  x.invoke('model.save', { ...x.chat, vision: true });
  const p = x.project(), [asset] = await x.invoke('asset.import');
  chat(x, p, { attachmentAssetIds: [asset.id] }); await x.idle();
  for (let i = 0; i < 7; i++) { chat(x, p, { prompt: `第 ${i} 轮` }); await x.idle(); }
  resolveReply = true;
  const task = chat(x, p, { prompt: '再看看最初那张图' });
  assert.deepEqual(task.snapshot.analysisAssetIds, [asset.id]);
  assert.throws(() => x.invoke('asset.delete', { id: asset.id }), /正在使用/);
  await new Promise(resolve => setImmediate(resolve));
  resolveReply({ text: JSON.stringify({ reply: '好的' }) }); await x.idle();
});

test('a delayed suggestion cannot overwrite a newer user material selection', async t => {
  let next; let count = 0;
  const x = setup(t, { chat: async () => ++count === 1 ? { text: JSON.stringify({ reply: '清单', materials: materialRows }) } : new Promise(resolve => { next = resolve; }) });
  const p = x.project(); chat(x, p); await x.idle(); confirm(x, p);
  const task = chat(x, p, { prompt: '再想想' }); await new Promise(resolve => setImmediate(resolve));
  confirm(x, p, ['cover']);
  next({ text: JSON.stringify({ reply: '建议', materials: materialRows }) }); await x.idle();
  assert.deepEqual(stateProject(x, p).materials.filter(row => row.selected).map(row => row.id), ['cover']);
  assert.match(x.invoke('state.get').messages.find(m => m.id === task.assistantMessageId).content, /未更新/);
});

test('backup restores vision, attachments, confirmed materials and the generated document artifact', async t => {
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  let n = 0; const x = setup(t, { chat: async () => ({ text: ++n === 1 ? JSON.stringify({ reply: '清单', materials: materialRows }) : JSON.stringify(candidate()) }) });
  x.invoke('model.save', { ...x.chat, vision: true });
  const p = x.project(), [asset] = await x.invoke('asset.import');
  chat(x, p, { attachmentAssetIds: [asset.id] }); await x.idle(); confirm(x, p);
  const task = chat(x, p, { prompt: '生成图片指令文档' }); await x.idle();
  const before = x.invoke('state.get');
  const destination = path.join(x.outputDirectory, 'backup');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  const after = x.invoke('state.get');
  assert.equal(after.models.find(row => row.id === x.chat.id).vision, true);
  assert.deepEqual(after.projects.find(row => row.id === p.id).materials, before.projects.find(row => row.id === p.id).materials);
  assert(after.messages.find(row => row.id === task.assistantMessageId).planVersionId);
  chat(x, p, { prompt: '继续讨论' }); await x.idle();
});

test('model-generated documents cannot promote analysis images into generation references', async t => {
  let proposal; let chats = 0;
  const x = setup(t, { chat: async () => ({ text: ++chats === 1 ? JSON.stringify({ reply: '素材', materials: materialRows }) : JSON.stringify(proposal) }) });
  x.invoke('model.save', { ...x.chat, vision: true });
  const p = x.project(), [image] = await x.invoke('asset.import');
  chat(x, p, { attachmentAssetIds: [image.id] }); await x.idle(); confirm(x, p);
  proposal = candidate(); proposal.items.forEach(item => { item.referenceAssetIds = [image.id]; });
  chat(x, p, { prompt: '生成图片指令文档' }); await x.idle();
  assert.equal(x.invoke('state.get').planVersions.length, 0);
  assert.equal(stateProject(x, p).candidate.plan, null);
  assert.match(stateProject(x, p).candidate.errors[0].message, /参考图/);
  x.invoke('project.update', { id: p.id, referenceAssetIds: [image.id] });
  chat(x, p, { prompt: '生成图片指令文档' }); await x.idle();
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id }).items[0].referenceAssetIds, [image.id]);
});

function largeQuestionDocument() {
  const commonRequirements = '统一风格\n' + '蓝金配色、透明背景、完整造型与安全留白。'.repeat(100);
  return candidate({ title: '54 项待审阅素材', commonRequirements, expectedCount: 54,
    questions: Array.from({ length: 9 }, (_, i) => `待确认问题 ${i + 1}：是否沿用已有造型与蓝金配色？`),
    items: Array.from({ length: 54 }, (_, i) => ({ ...candidate().items[0], itemId: `large-${i + 1}`, number: i + 1,
      name: `素材 ${i + 1}`, scene: `第 ${i + 1} 项的独立造型要求`, finalPrompt: `第 ${i + 1} 项的完整画面细节` })) });
}

test('54-item question discussion losslessly shares common prefixes without changing authoritative prompts or confirmation', async t => {
  const x = setup(t); const p = x.project(), raw = largeQuestionDocument();
  const [reference] = await x.invoke('asset.import');
  x.invoke('project.update', { id: p.id, expectedCount: 54, referenceAssetIds: [reference.id] });
  raw.items[0].finalPrompt = raw.commonRequirements.replace(/\n/g, '\r\n') + '\r\n\r\nCRLF 独立正文';
  raw.items[1].finalPrompt = raw.commonRequirements;
  const original = x.apply(p.id, raw);
  const v = x.invoke('plan.update', { projectId: p.id, versionId: original.id, itemId: 'large-3', changes: { finalPrompt: '手写权威提示词，不使用公共前缀' } });
  assert(JSON.stringify(v).length > 64000, 'fixture must reproduce the full-document budget deadlock');
  const request = { requestId: 'large-question-answer', prompt: '技能模板先不展开具体技能，其他待确认项沿用原方案。' };
  const accepted = chat(x, p, request);
  assert.equal(chat(x, p, request).id, accepted.id); await x.idle();
  const messages = x.calls.at(-1).messages, sent = JSON.parse(messages[1].content);
  assert(messages.reduce((sum, message) => sum + message.content.length, 0) <= 64000);
  assert.equal(sent.currentPlanMode, 'shared-prefixes');
  assert.deepEqual(sent.currentPlan.questions, raw.questions);
  assert.equal(sent.currentPlan.items.length, 54);
  for (let i = 0; i < 54; i++) {
    const { finalPromptPrefix, ...row } = sent.currentPlan.items[i];
    if (finalPromptPrefix !== undefined) row.finalPrompt = sent.currentPlan.promptPrefixes[finalPromptPrefix] + row.finalPrompt;
    assert.deepEqual(row, v.items[i], `complete authoritative item ${i + 1} must be reconstructable`);
  }
  assert.equal(sent.currentPlan.items[2].finalPrompt, '手写权威提示词，不使用公共前缀');
  assert.equal(sent.currentPlan.items[2].finalPromptPrefix, undefined);
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id }), v);
  assert.throws(() => x.invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id }), /问题|确认/);
  assert.equal(x.calls.length, 1);
});

test('answers to a large draft reach regeneration without dropping items or rewriting the old version', async t => {
  const raw = largeQuestionDocument(), requests = [];
  const x = setup(t, { chat: async input => { requests.push(input); return { text: requests.length === 1
    ? JSON.stringify({ reply: '已记录：所有模板暂不展开技能，其他项目沿用原方案。' })
    : JSON.stringify({ ...raw, questions: [] }) }; } });
  const p = x.project(); x.invoke('project.update', { id: p.id, expectedCount: 54 });
  x.store().put('projects', { ...stateProject(x, p), materials: raw.items.map(item => ({ id: item.itemId, name: item.name, description: item.scene, group: item.group, selected: true, sourceAssetIds: [] })), materialsRevision: 1, materialsConfirmedRevision: 1 });
  const old = x.apply(p.id, raw), answer = '所有模板暂不展开技能，其他待确认项沿用原方案。';
  chat(x, p, { prompt: answer }); await x.idle();
  const task = x.generate(p.id, { autoApply: true, requestId: 'regenerate-large-document' }); await x.idle();
  assert.equal(x.generate(p.id, { autoApply: true, requestId: 'regenerate-large-document' }).id, task.id);
  assert(requests[1].messages.some(message => message.role === 'user' && message.content === answer));
  assert(requests[1].messages.reduce((sum, message) => sum + message.content.length, 0) <= 64000);
  assert.equal(JSON.parse(requests[1].messages[1].content).currentPlanMode, 'shared-prefixes');
  const v = x.invoke('plan.get', { projectId: p.id });
  assert.notEqual(v.id, old.id); assert.equal(v.items.length, 54); assert.equal(v.confirmedAt, null);
  assert.deepEqual(v.questions, []); assert.deepEqual(v.items, old.items);
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id, versionId: old.id }), old);
  assert.equal(requests.length, 2);
});

test('near-budget regeneration retains the latest answer before optional assistant history or rejects before sending', async t => {
  for (const answer of ['所有模板保留原造型。', '回答要求'.repeat(500)]) {
    const raw = largeQuestionDocument(), requests = [];
    const x = setup(t, { chat: async input => { requests.push(input); return { text: input.messages.at(-1).content === answer
      ? JSON.stringify({ reply: '已记录'.repeat(100) }) : JSON.stringify(raw) }; } });
    const p = x.project(); x.invoke('project.update', { id: p.id, expectedCount: 54 });
    x.apply(p.id, raw); x.generate(p.id); await x.idle();
    const seedSize = requests.at(-1).messages.reduce((sum, message) => sum + message.content.length, 0);
    const padding = 63900 - seedSize;
    assert(padding > 0 && padding < 60000);
    raw.items[0].scene += '甲'.repeat(Math.floor(padding / 2));
    raw.items[1].scene += '乙'.repeat(padding - Math.floor(padding / 2));
    const old = x.apply(p.id, raw);
    x.generate(p.id); await x.idle();
    const nearSize = requests.at(-1).messages.reduce((sum, message) => sum + message.content.length, 0);
    assert(nearSize >= 63890 && nearSize <= 63910, `near-budget fixture: ${nearSize}`);
    chat(x, p, { prompt: answer }); await x.idle();
    const before = x.invoke('state.get'), callsBefore = requests.length;
    if (answer.length < 100) {
      const task = x.generate(p.id); await x.idle();
      const sent = requests.at(-1).messages;
      assert(sent.some(message => message.role === 'user' && message.content === answer), 'latest user answer must reach the model even when its assistant reply does not fit');
      assert(!sent.some(message => message.content === '已记录'.repeat(100)));
      assert(sent.reduce((sum, message) => sum + message.content.length, 0) <= 64000);
      assert.equal(task.snapshot.planContext.omittedMessageCount, 1);
    } else {
      assert.throws(() => x.generate(p.id), error => error.code === 'PROJECT_CONTEXT_LIMIT');
      assert.deepEqual(x.invoke('state.get').tasks, before.tasks);
      assert.deepEqual(x.invoke('state.get').messages, before.messages);
      assert.equal(requests.length, callsBefore);
    }
    assert.deepEqual(x.invoke('plan.get', { projectId: p.id }), old);
  }
});

test('irreducible document keeps question discussion available but full regeneration rejects before task creation', async t => {
  const x = setup(t), p = x.project();
  const raw = candidate({ commonRequirements: '', questions: ['角色是否保留原立绘？', '尺寸是否沿用模型能力？'] });
  raw.items[0].finalPrompt = 'a'.repeat(32000); raw.items[1].finalPrompt = 'b'.repeat(32000);
  const v = x.apply(p.id, raw);
  chat(x, p, { prompt: '保留原立绘，尺寸使用当前模型支持的尺寸。' }); await x.idle();
  const sent = JSON.parse(x.calls[0].messages[1].content);
  assert.equal(sent.currentPlanMode, 'questions'); assert.match(sent.currentPlanNotice, /正文|全文/);
  assert.deepEqual(sent.currentPlan.questions, raw.questions);
  assert.deepEqual(sent.currentPlan.items.map(item => [item.itemId, item.name, item.size, item.referenceAssetIds]), v.items.map(item => [item.itemId, item.name, item.size, item.referenceAssetIds]));
  assert(sent.currentPlan.items.every(item => item.scene === undefined && item.finalPrompt === undefined));
  assert(x.calls[0].messages.reduce((sum, message) => sum + message.content.length, 0) <= 64000);
  const before = x.invoke('state.get');
  assert.throws(() => x.generate(p.id), error => error.safe === true && error.code === 'PROJECT_CONTEXT_LIMIT');
  const after = x.invoke('state.get');
  assert.deepEqual(after.tasks, before.tasks); assert.deepEqual(after.messages, before.messages);
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id }), v); assert.equal(x.calls.length, 1);
});

test('document intent follows the generation action rather than unrelated material negations', async t => {
  for (const [prompt, expected] of [
    ['请生成不需要参考图的重绘指令', true],
    ['按钮不要并整理成重绘指令', true],
    ['生成提示词前先列出素材清单', false],
    ['先不要生成图片指令文档', false],
    ['生成图片指令文档是什么意思？', false],
    ['确认以后再生成重绘指令', false],
    ['暂时不生成重绘指令', false],
    ['只列出素材清单，不要生成重绘指令', false],
  ]) {
    const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '已整理', materials: materialRows, plan: candidate() }) }) });
    const p = x.project(), task = chat(x, p, { prompt }); await x.idle();
    assert.equal(task.snapshot.planContext.planRequested, expected, prompt);
    assert.equal(x.invoke('state.get').planVersions.length, Number(expected), prompt);
  }
});

test('polite image AI document requests use the same one-response chat flow', async t => {
  for (const prompt of ['能否搜集截图中的素材并生成图片 AI 指令文档？', '帮我整理素材并生成图片AI指令文档', '能帮我整理成重绘指令吗？']) {
    const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '已整理', materials: materialRows, plan: candidate() }) }) });
    const p = x.project(); chat(x, p, { prompt }); await x.idle();
    assert.equal(x.invoke('state.get').planVersions.length, 1, prompt);
    assert.equal(x.invoke('state.get').tasks.length, 1);
  }
});

test('missing material IDs do not shift later plan aliases to the wrong material', async t => {
  const materials = materialRows.map(row => ({ ...row })); delete materials[0].id;
  const plan = candidate(); delete plan.items[0].itemId;
  plan.items[0].group = materials[0].group;
  const x = setup(t, { chat: async () => ({ text: JSON.stringify({ reply: '已整理', materials, plan }) }) });
  const p = x.project(); chat(x, p, { prompt: '整理成重绘指令' }); await x.idle();
  const current = stateProject(x, p), v = x.invoke('plan.get', { projectId: p.id });
  assert.equal(v.items[0].itemId, current.materials[0].id);
  assert.equal(v.items[1].itemId, 'detail');
  assert.notEqual(v.items[0].itemId, v.items[1].itemId);
});

test('a delayed combined plan cannot overwrite a newer material selection or the previous version', async t => {
  let finish, n = 0;
  const x = setup(t, { chat: async () => ++n === 1
    ? { text: JSON.stringify({ reply: '已整理', materials: materialRows, plan: candidate() }) }
    : new Promise(resolve => { finish = resolve; }) });
  const p = x.project(); chat(x, p, { prompt: '生成图片指令文档' }); await x.idle();
  const old = x.invoke('plan.get', { projectId: p.id });
  const task = chat(x, p, { prompt: '修改背景并生成图片指令文档' }); await new Promise(resolve => setImmediate(resolve));
  x.invoke('project.materials.update', { projectId: p.id, revision: stateProject(x, p).materialsRevision, selectedIds: ['cover'] });
  finish({ text: JSON.stringify({ reply: '已修改', materials: materialRows, plan: candidate() }) }); await x.idle();
  assert.deepEqual(stateProject(x, p).materials.filter(row => row.selected).map(row => row.id), ['cover']);
  assert.deepEqual(x.invoke('plan.get', { projectId: p.id }), old);
  assert.equal(x.invoke('state.get').planVersions.length, 1);
  assert.match(x.invoke('state.get').messages.find(row => row.id === task.assistantMessageId).content, /未更新/);
});

test('legacy project discussions and manual plan workflow remain supported', async t => {
  const x = setup(t); const p = x.project(); x.send(p.conversationId); await x.idle(); x.generate(p.id); await x.idle();
  const v = x.invoke('plan.apply', { projectId: p.id });
  assert.equal(x.invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: x.image.id }).id, v.id);
});
