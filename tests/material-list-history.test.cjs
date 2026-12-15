const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

const rows = names => names.map((name, i) => ({ id: ['cover', 'detail', 'extra'][i], name, group: '介绍', description: `${name}说明`, sourceAssetIds: [] }));
function fixture(t) {
  let response;
  const f = setup(t, { chat: async () => ({ text: JSON.stringify(response) }) });
  f.reply = async (projectId, value, extra = {}) => {
    response = value;
    const task = f.invoke('project.chat', { projectId, requestId: crypto.randomUUID(), modelBindingId: f.chat.id, prompt: value.plan ? '请生成图片指令文档' : '请整理素材清单', ...extra });
    await f.idle();
    return task;
  };
  f.get = id => f.invoke('state.get').projects.find(row => row.id === id);
  f.select = (p, listId, extra = {}) => f.invoke('project.materials.selectVersion', { projectId: p.id, materialBatchId: p.activeBatchId, materialListId: listId, revision: p.materialsRevision, ...extra });
  return f;
}

function seedHistoricalList(f, id, historical, number = 2) {
  const p = f.store().get('projects', id);
  const lists = [...p.materialLists, { ...structuredClone(historical), id: crypto.randomUUID(), number }];
  f.store().put('projects', { ...p, materialLists: lists,
    materialBatches: p.materialBatches.map(b => b.id === p.activeBatchId ? { ...b, materialLists: lists } : b) });
  return lists.at(-1).id;
}

test('materials replies update the same numbered live list; identical and plan-only replies do not add lists', async t => {
  const f = fixture(t), p = f.project();
  assert.deepEqual(p.materialLists, []);
  const first = await f.reply(p.id, { reply: '第一份', materials: rows(['封面', '细节']) });
  const firstListId = f.get(p.id).activeMaterialListId;
  await f.reply(p.id, { reply: '第二份', materials: rows(['新封面', '新细节']) });
  await f.reply(p.id, { reply: '相同内容', materials: rows(['新封面', '新细节']) });
  await f.reply(p.id, { reply: '讨论' });
  await f.reply(p.id, { reply: '文档', plan: candidate({ items: candidate().items.map((item, i) => ({ ...item, name: ['新封面', '新细节'][i] })) }) });
  const saved = f.get(p.id);
  assert.deepEqual(saved.materialLists.map(v => v.number), [1]);
  assert.deepEqual(saved.materialLists[0].materials.map(r => r.name), ['新封面', '新细节']);
  assert.equal(saved.materialLists[0].sourceTaskId, first.id);
  assert.deepEqual(Object.keys(saved.materialLists[0]).sort(), ['createdAt', 'id', 'materials', 'number', 'sourceTaskId']);
  assert.equal(saved.activeMaterialListId, firstListId);
  assert.equal(f.store().list('planVersions')[0].materialListId, saved.activeMaterialListId);
  f.reopen();
  assert.deepEqual(f.get(p.id).materialLists, saved.materialLists);
});

test('switch restores snapshot selection, increments revision even for identical content, and isolates batches', async t => {
  const f = fixture(t), p = f.project();
  await f.reply(p.id, { reply: '一', materials: rows(['封面', '细节']) });
  let saved = f.get(p.id), v1 = saved.activeMaterialListId;
  saved = f.invoke('project.materials.update', { projectId: p.id, revision: saved.materialsRevision, selectedIds: ['detail'], confirm: true });
  assert.equal(saved.materialLists.length, 1);
  assert.deepEqual(saved.materialLists[0].materials.map(r => r.selected), [false, true]);
  const v2 = seedHistoricalList(f, p.id, { ...saved.materialLists[0],
    materials: rows(['新封面', '新细节']).map(row => ({ ...row, selected: true })) });
  saved = f.get(p.id);
  const rev = saved.materialsRevision;
  saved = f.select(saved, v2);
  assert.equal(saved.materialsRevision, rev + 1);
  assert.equal(saved.materialsConfirmedRevision, null);
  saved = f.select(saved, v1);
  assert.deepEqual(saved.materials.map(r => [r.name, r.selected]), [['封面', false], ['细节', true]]);
  const other = f.invoke('project.batch.create', { projectId: p.id, requestId: crypto.randomUUID() });
  await f.reply(p.id, { reply: '其他批次', materials: rows(['另一封面']) });
  const before = f.get(p.id).materialBatches.find(b => b.id === other.activeBatchId);
  f.select(saved, v2);
  const after = f.get(p.id);
  assert.equal(after.activeBatchId, other.activeBatchId);
  assert.deepEqual(after.materialBatches.find(b => b.id === other.activeBatchId), before);
  assert.deepEqual(after.materials.map(r => r.name), ['另一封面']);
});

test('legacy nonempty material batches migrate once; empty batches stay without V1', t => {
  const f = fixture(t), p = f.project(), old = f.get(p.id);
  delete old.materialLists; delete old.activeMaterialListId;
  old.materials = rows(['封面']).map(r => ({ ...r, selected: true })); old.materialsRevision = 4;
  delete old.materialBatches; delete old.activeBatchId; delete old.functionBatches; delete old.activeFunctionBatchId;
  f.store().put('projects', old); f.reopen();
  const migrated = f.get(p.id);
  assert.equal(migrated.materialLists.length, 1);
  assert.equal(migrated.materialLists[0].number, 1);
  assert.equal(migrated.materialLists[0].sourceTaskId, null);
  assert.deepEqual(migrated.materialLists[0].materials, old.materials);
  f.reopen(); assert.deepEqual(f.get(p.id).materialLists, migrated.materialLists);
  assert.deepEqual(f.project().materialLists, []);
});

// A stale project draft must not overwrite the selected-row count or make its backup invalid.
for (const scenario of [
  { name: 'null draft count after a one-item AI list', requested: null, selectedIds: ['cover'], expected: 1 },
  { name: 'external positive count after a one-item AI list', requested: 7, selectedIds: ['cover'], expected: 1 },
  { name: 'positive draft count after deselecting every material', requested: 2, selectedIds: [], expected: null },
]) test(`shared requirement/reference updates preserve the derived count: ${scenario.name}`, async t => {
  const f = fixture(t), p = f.invoke('project.create');
  assert.equal(p.expectedCount, null);
  await f.reply(p.id, { reply: '一项清单', materials: rows(['封面']) });
  let listed = f.get(p.id);
  listed = f.invoke('project.materials.update', { projectId: p.id, revision: listed.materialsRevision, selectedIds: scenario.selectedIds });
  const [asset] = await f.invoke('asset.import');
  const updated = f.invoke('project.update', { id: p.id, summary: '更新共享需求', referenceAssetIds: [asset.id], expectedCount: scenario.requested });
  assert.equal(updated.summary, '更新共享需求');
  assert.deepEqual(updated.referenceAssetIds, [asset.id]);
  assert.deepEqual(updated.materialLists, listed.materialLists);
  const destination = path.join(f.outputDirectory, 'updated-count-backup');
  await createBackup({ store: f.store(), destination });
  const beforeRestore = f.store().exportData();
  await restoreBackup({ store: f.store(), source: destination });
  assert.deepEqual(f.store().exportData(), beforeRestore);
  assert.equal(updated.expectedCount, scenario.expected);
  assert.equal(f.get(p.id).expectedCount, scenario.expected);
  assert.equal(f.get(p.id).materialBatches[0].expectedCount, scenario.expected);
});

// Migrating a previously valid legacy backup must not introduce a count/history mismatch.
for (const scenario of [
  { name: 'pre-batch materials with a null count', count: null, hasBatch: false },
  { name: 'legacy batch materials with an outdated positive count', count: 2, hasBatch: true },
]) test(`reading legacy data keeps backup/restore valid: ${scenario.name}`, async t => {
  const f = fixture(t), p = f.project(), legacy = f.store().get('projects', p.id);
  legacy.materials = rows(['旧封面']).map(row => ({ ...row, selected: true }));
  legacy.materialsRevision = 4; legacy.expectedCount = scenario.count;
  delete legacy.materialLists; delete legacy.activeMaterialListId;
  if (scenario.hasBatch) {
    const batch = legacy.materialBatches[0];
    batch.materials = structuredClone(legacy.materials); batch.materialsRevision = 4; batch.expectedCount = scenario.count;
    delete batch.materialLists; delete batch.activeMaterialListId;
  } else {
    delete legacy.materialBatches; delete legacy.activeBatchId; delete legacy.functionBatches; delete legacy.activeFunctionBatchId; delete legacy.versionResultSelections;
    delete legacy.resultSelections; delete legacy.outputChoices;
  }
  f.store().put('projects', legacy);
  await createBackup({ store: f.store(), destination: path.join(f.outputDirectory, 'before-migration') });
  const migrated = f.get(p.id);
  assert.equal(migrated.materialLists.length, 1);
  assert.equal(migrated.materialLists[0].number, 1);
  assert.equal(migrated.materialLists[0].sourceTaskId, null);
  assert.deepEqual(migrated.materialLists[0].materials, legacy.materials);
  const destination = path.join(f.outputDirectory, 'after-migration');
  await createBackup({ store: f.store(), destination });
  const beforeRestore = f.store().exportData();
  await restoreBackup({ store: f.store(), source: destination });
  assert.deepEqual(f.store().exportData(), beforeRestore);
  assert.equal(migrated.expectedCount, 1);
  assert.equal(migrated.materialBatches[0].expectedCount, 1);
  f.reopen();
  assert.deepEqual(f.get(p.id).materialLists, migrated.materialLists);
  assert.equal(f.get(p.id).expectedCount, 1);
});

test('a project without a material list retains its legal manual count through updates and backup/restore', async t => {
  const f = fixture(t), p = f.invoke('project.create');
  const manual = f.invoke('project.update', { id: p.id, expectedCount: 3, summary: '手动规划三张图' });
  assert.equal(manual.expectedCount, 3);
  assert.deepEqual(manual.materialLists, []);
  const destination = path.join(f.outputDirectory, 'manual-count-backup');
  await createBackup({ store: f.store(), destination });
  const beforeRestore = f.store().exportData();
  await restoreBackup({ store: f.store(), source: destination });
  assert.deepEqual(f.store().exportData(), beforeRestore);
  f.reopen();
  assert.equal(f.get(p.id).expectedCount, 3);
  assert.deepEqual(f.get(p.id).materialLists, []);
});

async function generateCover(f, p) {
  await f.reply(p.id, { reply: '清单文档', materials: rows(['封面', '细节']), plan: candidate() });
  const v = f.get(p.id).draftVersionId;
  f.invoke('plan.confirm', { projectId: p.id, versionId: v, modelBindingId: f.image.id });
  const auth = await f.invoke('batch.pickDirectory', {});
  await f.invoke('batch.start', { projectId: p.id, versionId: v, modelBindingId: f.image.id, requestId: crypto.randomUUID(), batchSize: 1, mode: 'batch', itemIds: ['cover'], outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId, confirm: true });
  await f.idle();
  assert.equal(f.invoke('batch.results', { projectId: p.id }).items.find(i => i.itemId === 'cover').status, 'succeeded');
}

test('valid generated items retain their current prompt and default off; manual reselection works', async t => {
  const f = fixture(t), p = f.project(); await generateCover(f, p);
  const first = f.get(p.id).materialLists[0].id;
  const original = f.invoke('plan.get', { projectId: p.id });
  await f.reply(p.id, { reply: '新清单和文档', materials: rows(['封面', '细节']), plan: candidate() });
  let saved = f.get(p.id);
  assert.deepEqual(saved.materials.map(r => [r.id, r.selected]), [['cover', false], ['detail', true]]);
  const version = f.store().get('planVersions', saved.draftVersionId);
  assert.deepEqual(version.items.map(i => i.itemId), ['cover', 'detail']);
  assert.equal(version.items[0].finalPrompt, original.items[0].finalPrompt);
  assert.equal(version.expectedCount, 2);
  assert.equal(version.materialListId, saved.activeMaterialListId);
  saved = f.invoke('project.materials.update', { projectId: p.id, revision: saved.materialsRevision, selectedIds: ['cover', 'detail'] });
  assert.deepEqual(saved.materialLists.at(-1).materials.map(r => r.selected), [true, true]);
  saved = f.select(saved, first);
  assert.deepEqual(saved.materials.map(r => r.selected), [false, true]);
  // Missing image bytes must stop being evidence of a valid generated result.
  const output = f.store().list('batchOutputs').find(o => o.itemId === 'cover');
  const asset = f.store().get('assets', output.assetId); fs.unlinkSync(path.join(f.store().assetsDirectory, asset.fileName));
  await f.reply(p.id, { reply: '缺图恢复', materials: rows(['封面', '细节']) });
  assert.equal(f.get(p.id).materials[0].selected, false); // Preserves the user's saved choice once the default no longer applies.
  saved = f.get(p.id);
  f.invoke('project.materials.update', { projectId: p.id, revision: saved.materialsRevision, selectedIds: ['cover', 'detail'] });
  await f.reply(p.id, { reply: '缺图未视为已生成', materials: rows(['封面', '细节']) });
  assert.equal(f.get(p.id).materials[0].selected, true);
});

test('all-generated reply saves the full list and readable empty selection without creating a document', async t => {
  const f = fixture(t), p = f.project(); await generateCover(f, p);
  const before = f.store().list('planVersions').length;
  const task = await f.reply(p.id, { reply: '完成', materials: rows(['封面']), plan: candidate({ expectedCount: 1, items: [candidate().items[0]] }) });
  assert.equal(f.get(p.id).materialLists.length, 1);
  assert.deepEqual(f.get(p.id).materials.map(r => [r.id, r.selected]), [['cover', false]]);
  assert.equal(f.store().list('planVersions').length, before);
  assert.match(f.store().get('messages', task.assistantMessageId).content, /暂无选中项/);
});

test('invalid combined plan cannot partially write a list, including malformed generated items', async t => {
  const f = fixture(t), p = f.project(); await generateCover(f, p);
  const before = f.get(p.id), versions = f.store().list('planVersions');
  for (const bad of [candidate({ items: [{ ...candidate().items[0], count: 2 }, candidate().items[1]] }), candidate({ items: [{ ...candidate().items[0], itemId: 'alien' }, candidate().items[1]] }), candidate({ items: [{ ...candidate().items[0], referenceAssetIds: ['alien'] }, candidate().items[1]] })]) {
    const task = await f.reply(p.id, { reply: '无效', materials: rows(['封面', '细节']), plan: bad });
    const after = f.get(p.id);
    assert.deepEqual(after.materialLists, before.materialLists);
    assert.deepEqual(after.materials, before.materials);
    assert.equal(after.materialsRevision, before.materialsRevision);
    assert.deepEqual(f.store().list('planVersions'), versions);
    assert.match(f.store().get('messages', task.assistantMessageId).content, /未更新/);
  }
});

test('stale/foreign/archive/active switch is rejected atomically; delayed reply cannot overwrite selection', async t => {
  let release;
  const f = setup(t, { chat: async () => new Promise(resolve => { release = () => resolve({ text: JSON.stringify({ reply: '旧回复', materials: rows(['覆盖']) }) }); }) });
  const p = f.project();
  const legacy = f.store().get('projects', p.id); legacy.materials = rows(['封面']).map(r => ({ ...r, selected: true }));
  f.store().put('projects', legacy); f.reopen();
  let saved = f.invoke('project.get', { id: p.id });
  assert.equal(saved.materialLists.length, 1);
  const input = { projectId: p.id, materialBatchId: saved.activeBatchId, materialListId: saved.activeMaterialListId, revision: saved.materialsRevision };
  for (const changes of [{ revision: -1 }, { materialListId: 'foreign' }]) {
    const before = f.store().exportData(); assert.throws(() => f.invoke('project.materials.selectVersion', { ...input, ...changes })); assert.deepEqual(f.store().exportData(), before);
  }
  f.invoke('project.archive', { id: p.id });
  const archived = f.store().exportData(); assert.throws(() => f.invoke('project.materials.selectVersion', input)); assert.deepEqual(f.store().exportData(), archived);
  f.invoke('project.restore', { id: p.id });
  const task = f.invoke('project.chat', { projectId: p.id, requestId: crypto.randomUUID(), modelBindingId: f.chat.id, prompt: '整理素材' });
  await new Promise(setImmediate);
  const active = f.store().exportData(); assert.throws(() => f.invoke('project.materials.selectVersion', input)); assert.deepEqual(f.store().exportData(), active);
  saved = f.invoke('project.materials.update', { projectId: p.id, revision: saved.materialsRevision, selectedIds: [] });
  release(); await f.idle();
  const after = f.invoke('project.get', { id: p.id });
  assert.deepEqual(after.materialLists, saved.materialLists); assert.deepEqual(after.materials, saved.materials);
  assert.match(f.store().get('messages', task.assistantMessageId).content, /回复期间已变化/);
});

test('an existing foreign list and running/pausing runs reject switching without changing state', async t => {
  const f = fixture(t), p = f.project(); await generateCover(f, p);
  const original = f.get(p.id);
  f.invoke('project.batch.create', { projectId: p.id, requestId: crypto.randomUUID() });
  await f.reply(p.id, { reply: '另一批次', materials: rows(['另一封面']) });
  const other = f.get(p.id);
  assert.notEqual(other.activeBatchId, original.activeBatchId);
  assert.ok(other.materialLists.some(list => list.id === other.activeMaterialListId));
  const before = f.store().exportData();
  assert.throws(() => f.select(original, other.activeMaterialListId), /不属于此批次/);
  assert.deepEqual(f.store().exportData(), before);

  const run = f.store().list('batchRuns').find(row => row.materialBatchId === original.activeBatchId);
  assert.ok(run);
  for (const status of ['running', 'pausing']) {
    f.store().put('batchRuns', { ...run, status });
    const active = f.store().exportData();
    assert.throws(() => f.select(other, other.activeMaterialListId), /活动请求/);
    assert.deepEqual(f.store().exportData(), active);
  }
});

function tamper(destination, edit) {
  const dataPath = path.join(destination, 'data.json'), manifestPath = path.join(destination, 'manifest.json');
  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8')); edit(data.tables);
  const bytes = Buffer.from(JSON.stringify(data)); fs.writeFileSync(dataPath, bytes);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); manifest.data.bytes = bytes.length; manifest.data.sha256 = crypto.createHash('sha256').update(bytes).digest('hex'); fs.writeFileSync(manifestPath, JSON.stringify(manifest));
}

test('backup roundtrip retains history and rejects forged history relations before any restore writes', async t => {
  const f = fixture(t), p = f.project();
  await f.reply(p.id, { reply: '一', materials: rows(['封面', '细节']), plan: candidate() });
  const listed = f.get(p.id);
  const old = seedHistoricalList(f, p.id, { ...listed.materialLists[0], materials: rows(['新封面']).map(row => ({ ...row, selected: true })) });
  f.select(f.get(p.id), old);
  const before = f.store().exportData(), destination = path.join(f.outputDirectory, 'history-backup');
  await createBackup({ store: f.store(), destination });
  await restoreBackup({ store: f.store(), source: destination });
  assert.deepEqual(f.store().exportData(), before);
  const mutations = [
    b => { b.activeMaterialListId = 'foreign'; },
    b => { b.materialLists[0].id = b.materialLists[1].id; },
    b => { b.materialLists[0].number = 0; },
    b => { b.materialLists[1].number = 1; },
    b => { b.materialLists[0].sourceTaskId = 'foreign'; },
    b => { b.materialLists[0].materials = Array.from({ length: 201 }, (_, i) => ({ ...b.materialLists[0].materials[0], id: `row-${i}` })); },
    b => { b.materialLists[1].materials[0].selected = false; },
  ];
  for (let i = 0; i < mutations.length; i++) {
    const dest = path.join(f.outputDirectory, `bad-${i}`); await createBackup({ store: f.store(), destination: dest });
    tamper(dest, tables => { const project = tables.projects.find(x => x.id === p.id); mutations[i](project.materialBatches[0]); Object.assign(project, { materialLists: project.materialBatches[0].materialLists, activeMaterialListId: project.materialBatches[0].activeMaterialListId }); });
    await assert.rejects(restoreBackup({ store: f.store(), source: dest }), /清单|素材|恢复未完成/);
    assert.deepEqual(f.store().exportData(), before);
  }
});

for (const [name, mutate] of [
  ['matching top-level and batch count still disagrees with selected rows', batch => { batch.expectedCount = 2; }],
  ['all unselected materials cannot retain a positive count', batch => {
    batch.materials.forEach(row => { row.selected = false; });
    batch.materialLists.find(list => list.id === batch.activeMaterialListId).materials.forEach(row => { row.selected = false; });
    batch.expectedCount = 1;
  }],
  ['history must begin at version one even when numbers remain increasing', batch => {
    batch.materialLists.forEach(list => { list.number += 1; });
  }],
]) test(`backup rejects ${name} atomically`, async t => {
  const f = fixture(t), p = f.project();
  await f.reply(p.id, { reply: '一', materials: rows(['封面', '细节']) });
  await f.reply(p.id, { reply: '二', materials: rows(['新封面']) });
  const before = f.store().exportData(), destination = path.join(f.outputDirectory, 'forged-history');
  await createBackup({ store: f.store(), destination });
  tamper(destination, tables => {
    const project = tables.projects.find(row => row.id === p.id);
    const batch = project.materialBatches.find(row => row.id === project.activeBatchId);
    mutate(batch);
    Object.assign(project, { materials: batch.materials, materialLists: batch.materialLists, expectedCount: batch.expectedCount });
  });
  await assert.rejects(restoreBackup({ store: f.store(), source: destination }), /清单|素材|恢复未完成/);
  assert.deepEqual(f.store().exportData(), before);
});

test('identical reply does not invalidate confirmation for an unchanged current list', async t => {
 const f = fixture(t), p = f.project();
 await f.reply(p.id, { reply: 'first', materials: rows(['封面']) });
 let saved = f.get(p.id);
 saved = f.invoke('project.materials.update', { projectId: p.id, revision: saved.materialsRevision, selectedIds: ['cover'], confirm: true });
 await f.reply(p.id, { reply: 'same', materials: rows(['封面']) });
 const next = f.get(p.id); assert.equal(next.materialsRevision, saved.materialsRevision); assert.equal(next.materialsConfirmedRevision, saved.materialsConfirmedRevision);
 await createBackup({ store: f.store(), destination: path.join(f.outputDirectory, 'same-list') });
});

test('empty material reply cannot erase a previous history snapshot', async t => {
 const f = fixture(t), p = f.project();
 await f.reply(p.id, { reply: 'first', materials: rows(['封面']) });
 const before = f.get(p.id);
 await f.reply(p.id, { reply: 'empty', materials: [] });
 const after = f.get(p.id);
 assert.deepEqual(after.materialLists, before.materialLists);
 assert.deepEqual(after.materials, before.materials);
 assert.equal(after.materialsRevision, before.materialsRevision);
});
