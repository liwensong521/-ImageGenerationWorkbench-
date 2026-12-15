const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setup, candidate } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const requestId = () => crypto.randomUUID();
function fixture(t, overrides = {}, native = {}) {
  const f = setup(t, overrides, native);
  f.get = projectId => f.invoke('project.get', { id: projectId });
  f.scope = p => ({ projectId: p.id, materialBatchId: p.activeBatchId });
  f.create = (p, extra = {}) => f.invoke('plan.create', { ...f.scope(p), requestId: requestId(), ...extra });
  f.remove = (p, versionId) => f.invoke('plan.delete', { ...f.scope(p), versionId });
  f.removeBatch = p => f.invoke('project.batch.delete', f.scope(p));
  f.seed = () => {
    const p = f.project();
    f.store().put('projects', { ...p, materials: [
      { id: 'cover', name: '封面', group: '介绍', description: '白色桌面', selected: true, sourceAssetIds: [] },
      { id: 'detail', name: '细节', group: '', description: '', selected: false, sourceAssetIds: [] },
    ], materialsRevision: 3, expectedCount: 1 });
    return f.invoke('state.get').projects.find(row => row.id === p.id);
  };
  return f;
}

test('local document copies selections, binds history, stays unconfirmed and is request-idempotent', t => {
  const f = fixture(t), p = f.seed(), req = requestId();
  const v = f.create(p, { requestId: req });
  assert.equal(f.calls.length, 0); assert.equal(v.materialListId, p.activeMaterialListId); assert.equal(v.materialsRevision, 3);
  assert.equal(v.confirmedAt, null); assert.equal(v.confirmedModelBindingId, null); assert.equal(v.expectedCount, 1);
  assert.deepEqual(v.items.map(i => [i.itemId, i.name, i.group, i.description, i.baseInstruction, i.finalPrompt, i.count]), [['cover', '封面', '介绍', '白色桌面', '', '', 1]]);
  assert.ok(v.validationErrors.some(e => e.field === 'finalPrompt')); assert.equal(f.get(p.id).draftVersionId, v.id);
  assert.deepEqual(f.create(p, { requestId: req }), v); assert.equal(f.store().list('planVersions').length, 1);
  const other = f.invoke('project.batch.create', { projectId: p.id, requestId: requestId() });
  assert.throws(() => f.create(other, { requestId: req }), /请求标识/);
  assert.throws(() => f.create(f.seed(), { requestId: req }), /请求标识/);
  f.reopen(); assert.deepEqual(f.create(p, { requestId: req }), v);
});

test('blank local draft can be edited incrementally; blank prompts still cannot confirm', t => {
  const f = fixture(t), p = f.seed(), v = f.create(p);
  const next = f.invoke('plan.update', { ...f.scope(p), versionId: v.id, itemId: 'cover', changes: { size: '1024x1024' } });
  assert.equal(next.items[0].finalPrompt, '');
  assert.throws(() => f.invoke('plan.confirm', { ...f.scope(p), versionId: next.id, modelBindingId: f.image.id }), /finalPrompt/);
  const complete = f.invoke('plan.update', { ...f.scope(p), versionId: next.id, itemId: 'cover', changes: { finalPrompt: '白色桌面上的花瓶' } });
  assert.ok(f.invoke('plan.confirm', { ...f.scope(p), versionId: complete.id, modelBindingId: f.image.id }).confirmedAt);
});


// Main's independent function/document ownership and historical execution are
// already covered by its regression suite; do not import branch-only restrictions.
test('local creation rejects empty selection and archived projects atomically', t => {
  const f = fixture(t), p = f.seed();
  f.invoke('project.archive', { id: p.id });
  let before = f.store().exportData(); assert.throws(() => f.create(p), /归档/); assert.deepEqual(f.store().exportData(), before);
  f.invoke('project.restore', { id: p.id });
  f.invoke('project.materials.update', { ...f.scope(p), revision: 3, selectedIds: [] });
  before = f.store().exportData(); assert.throws(() => f.create(p), /选择|选中/); assert.deepEqual(f.store().exportData(), before);
});
test('editing local historical draft retains its original list and frozen materials', t => {
  const f = fixture(t), p = f.seed(), v = f.create(p);
  f.invoke('project.materials.update', { ...f.scope(p), revision: 3, selectedIds: ['detail'] });
  const next = f.invoke('plan.update', { ...f.scope(p), versionId: v.id, itemId: 'cover', changes: { finalPrompt: '白色桌面' } });
  assert.equal(next.materialListId, v.materialListId); assert.deepEqual(next.materialSnapshot, v.materialSnapshot);
  assert.ok(f.invoke('plan.confirm', { ...f.scope(p), versionId: next.id, modelBindingId: f.image.id }).confirmedAt);
});
test('backup preserves blank local drafts and rejects duplicate creation request IDs', async t => {
  const f = fixture(t), p = f.seed(), first = f.create(p);
  const unchanged = f.store().exportData();
  assert.throws(() => f.create(p), /已有图片指令文档/);
  assert.deepEqual(f.store().exportData(), unchanged);
  const other = f.invoke('project.batch.create', { ...f.scope(p), requestId: requestId() });
  f.store().put('projects', { ...other, materials: p.materials, materialsRevision: 1, expectedCount: 1 });
  const second = f.create(f.get(p.id));
  assert.notEqual(first.materialListId, second.materialListId);
  assert.equal(second.version, first.version + 1);
  const destination = path.join(f.outputDirectory, 'blank-drafts');
  await createBackup({ store: f.store(), destination });
  const before = f.store().exportData(); await restoreBackup({ store: f.store(), source: destination }); assert.deepEqual(f.store().exportData(), before);
  const dataPath = path.join(destination, 'data.json'), manifestPath = path.join(destination, 'manifest.json');
  const data = JSON.parse(fs.readFileSync(dataPath, 'utf8')); data.tables.planVersions[1].requestId = data.tables.planVersions[0].requestId;
  const bytes = Buffer.from(JSON.stringify(data)); fs.writeFileSync(dataPath, bytes);
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); manifest.data.bytes = bytes.length; manifest.data.sha256 = crypto.createHash('sha256').update(bytes).digest('hex'); fs.writeFileSync(manifestPath, JSON.stringify(manifest));
  await assert.rejects(restoreBackup({ store: f.store(), source: destination }), /请求标识|恢复未完成/); assert.deepEqual(f.store().exportData(), before);
});

test('editing a legacy document cannot invent a current reply-history link', async t => {
 const f = fixture(t), p = f.seed(), original = f.create(p);
 delete original.materialListId; f.store().put('planVersions', original);
 const next = f.invoke('plan.update', { ...f.scope(p), versionId: original.id, itemId: 'cover', changes: { finalPrompt: '白色桌面' } });
 assert.equal(next.materialListId ?? null, null); assert.deepEqual(next.materialSnapshot, original.materialSnapshot);
 assert.equal(next.version, original.version);
 assert.deepEqual(f.invoke('plan.list', f.scope(p)), [next]);
 assert.throws(() => f.create(p), /已有图片指令文档/);
 await createBackup({ store: f.store(), destination: path.join(f.outputDirectory, 'legacy-document') });
});
