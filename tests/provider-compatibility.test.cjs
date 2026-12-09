const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createVault } = require('../core/vault.cjs');
const { createStore } = require('../core/store.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const { setup, candidate } = require('./helpers/batch.cjs');
function temporary(t, beforeCleanup = () => {}) { const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-compat-')); t.after(() => { beforeCleanup(); fs.rmSync(root, { recursive: true, force: true }); }); return root; }
test('vault replacement rollback restores exact ciphertext without decrypting old key', t => {
  const directory = temporary(t); let count = 0;
  const vault = createVault({ directory, safeStorage: { isEncryptionAvailable: () => true, encryptString: () => Buffer.from(`cipher-${++count}`), decryptString: () => { throw new Error('cannot decrypt previous key'); } } });
  vault.set('p', 'old'); const file = path.join(directory, 'credentials/p.enc'), original = fs.readFileSync(file);
  assert.equal(typeof vault.withKeyUpdate, 'function');
  assert.throws(() => vault.withKeyUpdate('p', 'new', () => { assert.notDeepEqual(fs.readFileSync(file), original); throw new Error('database failed'); }), /database failed/);
  assert.deepEqual(fs.readFileSync(file), original);
  assert.throws(() => vault.withKeyUpdate('new-provider', 'new', () => { throw new Error('database failed'); }), /database failed/);
  assert.equal(vault.has('new-provider'), false); assert.deepEqual(fs.readdirSync(path.dirname(file)), ['p.enc']);
  assert.equal(vault.withKeyUpdate('p', 'new', () => 'saved'), 'saved'); assert.notDeepEqual(fs.readFileSync(file), original);
});
test('Gemini image ratios and resolution round trip through real backup', async t => {
  let original, restored;
  const root = temporary(t, () => { original?.close(); restored?.close(); });
  original = createStore({ directory: path.join(root, 'original') }); restored = createStore({ directory: path.join(root, 'restored') });
  original.put('providers', { id: 'p', name: 'Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta', protocol: 'gemini' });
  original.put('models', { id: 'm', providerId: 'p', modelId: 'image', kind: 'image', protocol: 'gemini', sizes: ['16:9'], qualities: ['2K'], maxImages: 1 });
  await createBackup({ store: original, destination: path.join(root, 'backup') });
  await restoreBackup({ store: restored, source: path.join(root, 'backup') });
  assert.deepEqual(restored.get('models', 'm'), original.get('models', 'm'));
});
test('batch Gemini resolutions reach request and backup with frozen model protocol', async t => {
  const x = setup(t); const p = x.project();
  x.invoke('model.save', { ...x.image, protocol: 'gemini', sizes: ['16:9'], qualities: ['2K'] });
  const plan = x.apply(p.id, candidate({ items: candidate().items.map(item => ({ ...item, size: '16:9' })) }));
  x.invoke('plan.confirm', { projectId: p.id, versionId: plan.id, modelBindingId: x.image.id });
  const auth = await x.invoke('batch.pickDirectory', {});
  const run = await x.invoke('batch.start', { requestId: 'gemini-batch', projectId: p.id, versionId: plan.id, modelBindingId: x.image.id, quality: '2K', batchSize: 1, mode: 'batch', outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId });
  await x.idle(); assert.equal(x.calls[0].model.protocol, 'gemini'); assert.equal(x.calls[0].params.quality, '2K');
  x.invoke('model.save', { ...x.image, protocol: 'openai-images' });
  await x.invoke('batch.resume', { runId: run.id }); await x.idle(); assert.equal(x.calls[1].model.protocol, 'gemini');
  const destination = path.join(temporary(t), 'backup'); await createBackup({ store: x.store(), destination });
  assert.equal(x.invoke('state.get').batchRuns.find(row => row.id === run.id).status, 'completed');
});
test('batch reuse distinguishes different model protocols even on same provider and ID', async t => {
  const x = setup(t); const p = x.project();
  x.invoke('model.save', { ...x.image, sizes: ['auto'] });
  const plan = x.apply(p.id, candidate({ items: candidate().items.map(item => ({ ...item, size: 'auto' })) }));
  x.invoke('plan.confirm', { projectId: p.id, versionId: plan.id, modelBindingId: x.image.id });
  const auth = await x.invoke('batch.pickDirectory', {});
  const input = { projectId: p.id, versionId: plan.id, modelBindingId: x.image.id, outputDirectory: auth.directory, outputAuthorizationId: auth.authorizationId };
  await x.invoke('batch.start', { ...input, requestId: 'original' }); await x.idle();
  assert.equal((await x.invoke('batch.prepare', input)).reusableCount, 2);
  x.invoke('model.save', { ...x.image, protocol: 'gemini', sizes: ['auto'] });
  const preview = await x.invoke('batch.prepare', input);
  assert(preview.items.every(item => item.settingsChanged), 'protocol changes must mark existing adopted results as generated with different settings');
  assert.equal(preview.reusableCount, 2, 'adopted images remain available for explicit reuse');
});
