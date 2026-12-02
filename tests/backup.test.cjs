'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = fs.promises;
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('../core/store.cjs');

const PNG = Buffer.from('89504e470d0a1a0a0000000d4948445200000001000000010804000000b51c0c020000000b4944415478da6364f80f00010501012718e3660000000049454e44ae426082', 'hex');
const CIPHER = Buffer.from([0x76, 0x31, 0x30, 0, 0xff, 0xa1, 0x12, 0x45]);
const TABLES = ['providers', 'models', 'conversations', 'messages', 'tasks', 'assets'];
const digest = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

function api() {
  // Removing either exported operation must fail a behavior test, rather than
  // making the entire test file fail to load during the initial RED run.
  assert.ok(fs.existsSync(path.join(__dirname, '../core/backup.cjs')), 'backup module is missing');
  const module = require('../core/backup.cjs');
  assert.equal(typeof module.createBackup, 'function');
  assert.equal(typeof module.restoreBackup, 'function');
  return module;
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'imagine-backup-test-'));
  const stores = [];
  t.after(() => {
    for (const store of stores) store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  function open(name) {
    const store = createStore({ directory: path.join(root, name) });
    stores.push(store);
    return store;
  }
  return { root, open };
}

function seed(store, label = 'original') {
  store.put('providers', { id: 'provider', name: label, baseUrl: 'https://api.example.com/v1', protocol: 'openai' });
  store.put('models', { id: 'model', providerId: 'provider', name: 'Picture', modelId: 'image-v1', kind: 'image' });
  store.put('conversations', { id: 'conversation', title: label, createdAt: '2026-11-30T00:00:00.000Z', updatedAt: '2026-11-30T00:00:00.000Z' });
  store.put('messages', { id: 'message', conversationId: 'conversation', taskId: 'task', role: 'assistant', content: label, assetIds: ['picture'] });
  const snapshot = { providerId: 'deleted-provider', providerName: 'Historical provider', baseUrl: 'https://historical.example.com/v1', modelId: 'historical-image', kind: 'image', prompt: label, params: { n: 1 } };
  store.put('tasks', { id: 'task', conversationId: 'conversation', status: 'succeeded', snapshot });
  store.put('assets', { id: 'picture', fileName: 'picture.png', mimeType: 'image/png', bytes: PNG.length, sha256: digest(PNG), snapshot });
  store.setSetting('preferences', { theme: label, nested: { saved: true } });
  fs.writeFileSync(path.join(store.assetsDirectory, 'picture.png'), PNG);
  fs.mkdirSync(path.join(store.directory, 'credentials'));
  fs.writeFileSync(path.join(store.directory, 'credentials/provider.enc'), CIPHER);
}

function manifestAt(directory) { return JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8')); }
function saveManifest(directory, manifest) { fs.writeFileSync(path.join(directory, 'manifest.json'), JSON.stringify(manifest)); }
function editData(directory, edit) {
  const file = path.join(directory, 'data.json');
  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  edit(snapshot);
  const bytes = Buffer.from(JSON.stringify(snapshot));
  fs.writeFileSync(file, bytes);
  const manifest = manifestAt(directory);
  manifest.data.bytes = bytes.length;
  manifest.data.sha256 = digest(bytes);
  saveManifest(directory, manifest);
}
async function backupFixture(t) {
  const f = fixture(t);
  const store = f.open('live');
  seed(store);
  const destination = path.join(f.root, 'backup');
  await api().createBackup({ store, destination });
  return { ...f, store, destination };
}

// Omitting any table, historical payload, setting, encrypted file, or hash must
// break this round trip; these assertions use the real SQLite store and files.
test('backs up six tables, settings, historical snapshots, images and ciphertext and restores them', async t => {
  api();
  const { root, open } = fixture(t);
  const original = open('original');
  seed(original);
  const expected = original.exportData();
  const destination = path.join(root, 'backup');
  const saved = await api().createBackup({ store: original, destination });
  assert.equal(saved.saved, true);
  assert.equal(saved.directory, destination);
  assert.equal(saved.complete, true);
  const manifest = manifestAt(destination);
  assert.equal(manifest.version, 1);
  assert.equal(manifest.data.sha256, digest(fs.readFileSync(path.join(destination, 'data.json'))));
  assert.equal(manifest.assets[0].sha256, digest(PNG));
  assert.deepEqual(fs.readFileSync(path.join(destination, 'credentials/provider.enc')), CIPHER);
  const restored = open('restored');
  seed(restored, 'replace-me');
  fs.writeFileSync(path.join(restored.assetsDirectory, 'obsolete.png'), PNG);
  const result = await api().restoreBackup({ store: restored, source: destination });
  assert.equal(result.restored, true);
  assert.ok(path.isAbsolute(result.recoveryDirectory));
  assert.deepEqual(restored.exportData(), expected);
  assert.deepEqual(fs.readFileSync(path.join(restored.assetsDirectory, 'picture.png')), PNG);
  assert.equal(fs.existsSync(path.join(restored.assetsDirectory, 'obsolete.png')), false);
  assert.deepEqual(fs.readFileSync(path.join(restored.directory, 'credentials/provider.enc')), CIPHER);
  assert.equal(manifestAt(result.recoveryDirectory).version, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(result.recoveryDirectory, 'data.json'))).tables.providers[0].name, 'replace-me');
  const current = original.exportData();
  assert.deepEqual(current, expected, 'backup must not mutate the original database');
  for (const table of TABLES) assert.equal(current.tables[table].length, 1);
});

test('preserves old records with absent optional fields and an absent credential directory', async t => {
  api();
  const { root, open } = fixture(t);
  const store = open('legacy');
  store.put('providers', { id: 'old-provider', name: 'Legacy' });
  store.put('models', { id: 'old-model', providerId: 'deleted-provider', name: 'Old', upstreamModel: 'old' });
  store.put('tasks', { id: 'old-task', snapshot: { providerName: 'Deleted', modelId: 'old-model' } });
  store.put('assets', { id: 'old-picture', fileName: 'old.png' });
  fs.writeFileSync(path.join(store.assetsDirectory, 'old.png'), PNG);
  store.setSetting('legacy', 'value');
  const snapshot = store.exportData();
  const destination = path.join(root, 'legacy-backup');
  await api().createBackup({ store, destination });
  store.put('providers', { id: 'extra' });
  await api().restoreBackup({ store, source: destination });
  assert.deepEqual(store.exportData(), snapshot);
});

test('records missing images explicitly and restores metadata without inventing image bytes', async t => {
  api();
  const { root, open } = fixture(t);
  const store = open('missing');
  seed(store);
  fs.unlinkSync(path.join(store.assetsDirectory, 'picture.png'));
  const snapshot = store.exportData();
  const destination = path.join(root, 'missing-backup');
  const result = await api().createBackup({ store, destination });
  assert.equal(result.complete, false);
  assert.deepEqual(result.missingAssets, ['picture.png']);
  assert.deepEqual(manifestAt(destination).assets, [{ fileName: 'picture.png', status: 'missing' }]);
  const target = open('target');
  await api().restoreBackup({ store: target, source: destination });
  assert.deepEqual(target.exportData(), snapshot);
  assert.equal(fs.existsSync(path.join(target.assetsDirectory, 'picture.png')), false);
});

test('copies orphan assets and encrypted credentials so recovery does not silently discard local files', async t => {
  const { store, destination } = await backupFixture(t);
  fs.writeFileSync(path.join(store.assetsDirectory, 'orphan.png'), PNG);
  fs.writeFileSync(path.join(store.directory, 'credentials/deleted-provider.enc'), CIPHER);
  const next = path.join(path.dirname(destination), 'with-orphans');
  await api().createBackup({ store, destination: next });
  assert.ok(manifestAt(next).assets.some(entry => entry.fileName === 'orphan.png'));
  assert.deepEqual(fs.readFileSync(path.join(next, 'credentials/deleted-provider.enc')), CIPHER);
});

test('never overwrites or cleans an already existing destination', async t => {
  const { store, destination } = await backupFixture(t);
  const before = fs.readFileSync(path.join(destination, 'manifest.json'));
  await assert.rejects(api().createBackup({ store, destination }));
  assert.deepEqual(fs.readFileSync(path.join(destination, 'manifest.json')), before);
  const file = path.join(path.dirname(destination), 'existing-file');
  fs.writeFileSync(file, 'untouched');
  await assert.rejects(api().createBackup({ store, destination: file }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'untouched');
});

test('cleans only its own failed destination when an asset exceeds 20 MiB', async t => {
  const { root, open } = fixture(t);
  const store = open('live');
  seed(store);
  fs.truncateSync(path.join(store.assetsDirectory, 'picture.png'), 20 * 1024 * 1024 + 1);
  const destination = path.join(root, 'too-big');
  await assert.rejects(api().createBackup({ store, destination }));
  assert.equal(fs.existsSync(destination), false);
  assert.equal(fs.statSync(path.join(store.assetsDirectory, 'picture.png')).size, 20 * 1024 * 1024 + 1);
});

test('rejects credential files exceeding 32 KiB without changing live data', async t => {
  const { root, open } = fixture(t);
  const store = open('live');
  seed(store);
  fs.truncateSync(path.join(store.directory, 'credentials/provider.enc'), 32 * 1024 + 1);
  const destination = path.join(root, 'too-big');
  await assert.rejects(api().createBackup({ store, destination }));
  assert.equal(fs.existsSync(destination), false);
});

test('rejects relative paths and destinations within live image or credential trees', async t => {
  const { store } = await backupFixture(t);
  for (const destination of ['relative', path.join(store.assetsDirectory, 'backup'), path.join(store.directory, 'credentials/backup')]) {
    await assert.rejects(api().createBackup({ store, destination }));
    assert.equal(fs.existsSync(destination), false);
  }
  await assert.rejects(api().restoreBackup({ store, source: 'relative' }));
  for (const source of [store.assetsDirectory, path.join(store.directory, 'credentials')]) {
    await assert.rejects(api().restoreBackup({ store, source }));
  }
});

test('detects image hash corruption before any recovery point or live mutation', async t => {
  const { store, destination } = await backupFixture(t);
  const before = store.exportData();
  const entries = fs.readdirSync(store.directory).sort();
  const corrupted = Buffer.from(PNG);
  corrupted[corrupted.length - 1] ^= 1;
  fs.writeFileSync(path.join(destination, 'assets/picture.png'), corrupted);
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  assert.deepEqual(store.exportData(), before);
  assert.deepEqual(fs.readdirSync(store.directory).sort(), entries);
  assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'picture.png')), PNG);
});

for (const [label, mutate] of [
  ['path traversal', m => { m.assets[0].fileName = '../outside.png'; }],
  ['duplicate image', m => { m.assets.push({ ...m.assets[0] }); }],
  ['case-folded duplicate image', m => { m.assets.push({ ...m.assets[0], fileName: 'PICTURE.png' }); }],
  ['unsupported version', m => { m.version = 999; }],
  ['credential traversal', m => { m.credentials[0].fileName = '../provider.enc'; }],
  ['database descriptor traversal', m => { m.data.fileName = '../data.json'; }],
  ['unreferenced missing image', m => { m.assets.push({ fileName: 'invented.png', status: 'missing' }); }],
]) {
  test(`rejects manifest ${label}`, async t => {
    const { store, destination } = await backupFixture(t);
    const before = store.exportData();
    const manifest = manifestAt(destination);
    mutate(manifest);
    saveManifest(destination, manifest);
    await assert.rejects(api().restoreBackup({ store, source: destination }));
    assert.deepEqual(store.exportData(), before);
  });
}

for (const [label, mutate] of [
  ['duplicate IDs', s => { s.tables.messages.push({ ...s.tables.messages[0] }); }],
  ['nested secrets', s => { s.tables.tasks[0].snapshot.api_key = 'never-import'; }],
  ['case-folded secrets', s => { s.settings[0].value.nested.Authorization = 'never-import'; }],
  ['private provider URL', s => { s.tables.providers[0].baseUrl = 'https://127.0.0.1/v1'; }],
  ['unsafe historical URL', s => { s.tables.tasks[0].snapshot.baseUrl = 'http://api.example.com'; }],
  ['invalid image metadata', s => { s.tables.assets[0].fileName = 'CON.png'; }],
  ['image byte mismatch', s => { s.tables.assets[0].bytes += 1; }],
  ['non-object task snapshot', s => { s.tables.tasks[0].snapshot = 'bad'; }],
  ['non-array table', s => { s.tables.models = {}; }],
  ['non-array model sizes', s => { s.tables.models[0].sizes = '1024x1024'; }],
  ['invalid image count limit', s => { s.tables.models[0].maxImages = 0; }],
  ['string model qualities', s => { s.tables.models[0].qualities = 'high'; }],
  ['numeric model qualities', s => { s.tables.models[0].qualities = 1; }],
  ['object model qualities', s => { s.tables.models[0].qualities = {}; }],
  ['null model qualities', s => { s.tables.models[0].qualities = null; }],
  ['non-string model quality member', s => { s.tables.models[0].qualities = [2]; }],
  ['unknown model quality', s => { s.tables.models[0].qualities = ['ultra']; }],
  ['too many model qualities', s => { s.tables.models[0].qualities = ['auto', 'low', 'medium', 'high', 'standard', 'hd', 'auto']; }],
  ['duplicate model qualities', s => { s.tables.models[0].qualities = ['auto', 'auto']; }],
  ['non-boolean streamUsage', s => { s.tables.models[0].streamUsage = 'false'; }],
  ['missing conversation timestamp', s => { delete s.tables.conversations[0].updatedAt; }],
  ['invalid conversation timestamp', s => { s.tables.conversations[0].updatedAt = 'not-a-date'; }],
  ['invalid message timestamp', s => { s.tables.messages[0].createdAt = 'not-a-date'; }],
  ['invalid task timestamp', s => { s.tables.tasks[0].createdAt = 'not-a-date'; }],
  ['invalid asset timestamp', s => { s.tables.assets[0].createdAt = 'not-a-date'; }],
  ['missing task snapshot', s => { delete s.tables.tasks[0].snapshot; }],
  ['running task without assistant ID', s => { s.tables.tasks[0].status = 'running'; delete s.tables.tasks[0].assistantMessageId; }],
  ['queued task without assistant ID', s => { s.tables.tasks[0].status = 'queued'; delete s.tables.tasks[0].assistantMessageId; }],
  ['running task with null assistant ID', s => { s.tables.tasks[0].status = 'running'; s.tables.tasks[0].assistantMessageId = null; }],
  ['queued task with null assistant ID', s => { s.tables.tasks[0].status = 'queued'; s.tables.tasks[0].assistantMessageId = null; }],
  ['malformed historical kind', s => { s.tables.tasks[0].snapshot.kind = 'execute'; }],
  ['malformed historical ID', s => { s.tables.tasks[0].snapshot.providerId = '../provider'; }],
  ['credential setting ID', s => { s.settings.push({ id: 'api_key', value: 'plaintext' }); }],
  ['oversized single record', s => { s.tables.messages[0].futureField = 'x'.repeat(8 * 1024 * 1024 + 1); }],
]) {
  test(`rejects checksummed data with ${label}`, async t => {
    const { store, destination } = await backupFixture(t);
    const before = store.exportData();
    const liveFiles = fs.readdirSync(store.directory).sort();
    editData(destination, mutate);
    await assert.rejects(api().restoreBackup({ store, source: destination }));
    assert.deepEqual(store.exportData(), before);
    assert.deepEqual(fs.readdirSync(store.directory).sort(), liveFiles);
    assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'picture.png')), PNG);
    assert.deepEqual(fs.readFileSync(path.join(store.directory, 'credentials/provider.enc')), CIPHER);
  });
}

test('rejects excessive JSON, duplicate JSON object keys, and undeclared files', async t => {
  const { store, destination } = await backupFixture(t);
  const manifestFile = path.join(destination, 'manifest.json');
  const original = fs.readFileSync(manifestFile);
  fs.truncateSync(manifestFile, 8 * 1024 * 1024 + 1);
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  fs.writeFileSync(manifestFile, original.toString().replace('"version":1', '"version":1,"version":1'));
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  fs.writeFileSync(manifestFile, original);
  fs.writeFileSync(path.join(destination, 'credentials/unlisted.enc'), CIPHER);
  await assert.rejects(api().restoreBackup({ store, source: destination }));
});

test('rejects a non-image payload even if the attacker recomputes all hashes', async t => {
  const { store, destination } = await backupFixture(t);
  const payload = Buffer.alloc(PNG.length, 65);
  fs.writeFileSync(path.join(destination, 'assets/picture.png'), payload);
  const manifest = manifestAt(destination);
  manifest.assets[0].sha256 = digest(payload);
  saveManifest(destination, manifest);
  editData(destination, s => { s.tables.assets[0].sha256 = digest(payload); });
  await assert.rejects(api().restoreBackup({ store, source: destination }));
});

test('rejects symbolic links in backup input, ancestry, or live file directories', async t => {
  const { store, destination, root } = await backupFixture(t);
  const linked = path.join(root, 'linked-backup');
  fs.symlinkSync(destination, linked, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(api().restoreBackup({ store, source: linked }));
  await assert.rejects(api().createBackup({ store, destination: path.join(linked, 'nested') }));
  const actual = path.join(root, 'real-assets');
  fs.renameSync(store.assetsDirectory, actual);
  fs.symlinkSync(actual, store.assetsDirectory, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(api().createBackup({ store, destination: path.join(root, 'linked-live') }));
});

test('rejects hard-linked files rather than treating aliases as independent backup files', async t => {
  const { store, destination } = await backupFixture(t);
  fs.linkSync(path.join(destination, 'credentials/provider.enc'), path.join(destination, 'credentials/alias.enc'));
  const manifest = manifestAt(destination);
  manifest.credentials.push({ ...manifest.credentials[0], fileName: 'alias.enc' });
  saveManifest(destination, manifest);
  await assert.rejects(api().restoreBackup({ store, source: destination }));
});

test('does not buffer entire images through readFile during backup or restore', async t => {
  const { root, open } = fixture(t);
  const store = open('live');
  seed(store);
  const readFile = fsp.readFile.bind(fsp);
  const readFileSync = fs.readFileSync.bind(fs);
  t.mock.method(fsp, 'readFile', async (file, ...args) => {
    assert.ok(!/\.(?:png|jpg|webp)$/i.test(String(file)), 'image was read in one allocation');
    return readFile(file, ...args);
  });
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.ok(!/\.(?:png|jpg|webp)$/i.test(String(file)), 'image was read synchronously');
    return readFileSync(file, ...args);
  });
  const destination = path.join(root, 'streamed');
  await api().createBackup({ store, destination });
  await api().restoreBackup({ store, source: destination });
  assert.equal(store.get('assets', 'picture').bytes, PNG.length);
});

test('database replacement failure rolls files back and keeps an independently restorable recovery point', async t => {
  const { store, destination, open } = await backupFixture(t);
  store.put('providers', { id: 'provider', name: 'live-before-restore' });
  fs.writeFileSync(path.join(store.directory, 'credentials/provider.enc'), Buffer.from('old-ciphertext'));
  fs.writeFileSync(path.join(store.assetsDirectory, 'extra.png'), PNG);
  const before = store.exportData();
  const replace = store.replaceData.bind(store);
  t.mock.method(store, 'replaceData', () => { throw Error('injected transaction failure'); });
  let failure;
  try { await api().restoreBackup({ store, source: destination }); } catch (error) { failure = error; }
  assert.ok(failure, 'transaction failure must reject restoration');
  assert.deepEqual(store.exportData(), before);
  assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'extra.png')), PNG);
  assert.equal(fs.readFileSync(path.join(store.directory, 'credentials/provider.enc'), 'utf8'), 'old-ciphertext');
  assert.ok(failure.recoveryDirectory);
  assert.ok(fs.existsSync(path.join(failure.recoveryDirectory, 'manifest.json')));
  store.replaceData = replace;
  const target = open('recovered');
  await api().restoreBackup({ store: target, source: failure.recoveryDirectory });
  assert.deepEqual(target.exportData(), before);
});

test('directory switch failure rolls back already-switched assets and preserves credentials and database', async t => {
  const { store, destination } = await backupFixture(t);
  store.put('providers', { id: 'provider', name: 'unchanged' });
  fs.writeFileSync(path.join(store.directory, 'credentials/provider.enc'), Buffer.from('live-ciphertext'));
  const before = store.exportData();
  const rename = fsp.rename.bind(fsp);
  let injected = false;
  t.mock.method(fsp, 'rename', async (from, to) => {
    if (!injected && path.basename(from) === 'credentials' && to === path.join(store.directory, 'credentials')) {
      injected = true;
      throw Object.assign(Error('injected rename failure'), { code: 'EIO' });
    }
    return rename(from, to);
  });
  let failure;
  try { await api().restoreBackup({ store, source: destination }); } catch (error) { failure = error; }
  assert.equal(injected, true, 'fault must exercise the live directory switch');
  assert.ok(failure);
  assert.deepEqual(store.exportData(), before);
  assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'picture.png')), PNG);
  assert.equal(fs.readFileSync(path.join(store.directory, 'credentials/provider.enc'), 'utf8'), 'live-ciphertext');
  assert.ok(fs.existsSync(path.join(failure.recoveryDirectory, 'manifest.json')));
});

test('streams multiple image chunks and preserves valid current metadata and boundary-size ciphertext', async t => {
  const { root, open } = fixture(t);
  const store = open('live');
  seed(store);
  const image = Buffer.concat([PNG, Buffer.alloc(192 * 1024, 7)]);
  const ciphertext = Buffer.alloc(32 * 1024, 0xa7);
  store.put('models', { ...store.get('models', 'model'), sizes: ['auto', '1024x1024'], maxImages: 4,
    qualities: ['auto', 'low', 'medium', 'high', 'standard', 'hd'], streamUsage: false });
  store.put('models', { id: 'chat', providerId: 'provider', kind: 'chat', sizes: [], qualities: [], stream: true, streamUsage: true });
  store.put('assets', { ...store.get('assets', 'picture'), bytes: image.length, sha256: digest(image) });
  fs.writeFileSync(path.join(store.assetsDirectory, 'picture.png'), image);
  fs.writeFileSync(path.join(store.directory, 'credentials/provider.enc'), ciphertext);
  const destination = path.join(root, 'large-chunks');
  await api().createBackup({ store, destination });
  const target = open('restored');
  await api().restoreBackup({ store: target, source: destination });
  assert.deepEqual(target.exportData(), store.exportData());
  assert.deepEqual(fs.readFileSync(path.join(target.assetsDirectory, 'picture.png')), image);
  assert.deepEqual(fs.readFileSync(path.join(target.directory, 'credentials/provider.enc')), ciphertext);
});

test('automatic recovery point creation failure leaves live data unchanged and removes stage', async t => {
  const { store, destination } = await backupFixture(t);
  const before = store.exportData();
  const names = fs.readdirSync(store.directory).sort();
  const mkdir = fsp.mkdir.bind(fsp);
  let injected = false;
  t.mock.method(fsp, 'mkdir', async (directory, ...args) => {
    if (path.basename(directory).startsWith('recovery-')) {
      injected = true;
      throw Object.assign(Error('injected recovery creation failure'), { code: 'EACCES' });
    }
    return mkdir(directory, ...args);
  });
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  assert.equal(injected, true);
  assert.deepEqual(store.exportData(), before);
  assert.deepEqual(fs.readdirSync(store.directory).sort(), names);
  assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'picture.png')), PNG);
  assert.deepEqual(fs.readFileSync(path.join(store.directory, 'credentials/provider.enc')), CIPHER);
});

test('source changed after complete validation is rejected during stage copy before live mutation', async t => {
  const { store, destination } = await backupFixture(t);
  const before = store.exportData();
  const names = fs.readdirSync(store.directory).sort();
  const open = fsp.open.bind(fsp);
  let sourceReads = 0;
  t.mock.method(fsp, 'open', async (file, ...args) => {
    if (file === path.join(destination, 'assets/picture.png') && ++sourceReads === 2) {
      const changed = Buffer.from(PNG);
      changed[changed.length - 1] ^= 1;
      fs.writeFileSync(file, changed);
    }
    return open(file, ...args);
  });
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  assert.equal(sourceReads, 2);
  assert.deepEqual(store.exportData(), before);
  assert.deepEqual(fs.readdirSync(store.directory).sort(), names);
  assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'picture.png')), PNG);
});

test('missing listed file and declared nested directory are rejected before live mutation', async t => {
  const { store, destination } = await backupFixture(t);
  const before = store.exportData();
  const imageFile = path.join(destination, 'assets/picture.png');
  fs.unlinkSync(imageFile);
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  fs.mkdirSync(imageFile);
  await assert.rejects(api().restoreBackup({ store, source: destination }));
  assert.deepEqual(store.exportData(), before);
});

const NEW_TABLES = ['projects', 'planVersions', 'batchRuns', 'batchOutputs', 'documents'];
// The previous release wrote backups whose data.json only listed the six
// original tables; its application had no knowledge of the new ones.
function downgradeToLegacyBackup(destination) {
  editData(destination, snapshot => { for (const table of NEW_TABLES) delete snapshot.tables[table]; });
}

test('restores a legacy backup that lacks the new tables and reports eleven tables afterwards', async t => {
  const { store, destination, open } = await backupFixture(t);
  const expected = store.exportData();
  downgradeToLegacyBackup(destination);
  assert.equal(manifestAt(destination).version, 1);
  const target = open('legacy-target');
  seed(target, 'replace-me');
  const result = await api().restoreBackup({ store: target, source: destination });
  assert.equal(result.restored, true);
  const current = target.exportData();
  assert.equal(Object.keys(current.tables).length, 11);
  assert.deepEqual(current, { ...expected, tables: { ...expected.tables, ...Object.fromEntries(NEW_TABLES.map(table => [table, []])) } });
  assert.equal(target.get('providers', 'provider').name, 'original');
  const reborn = open('legacy-reborn');
  const rewritten = path.join(path.dirname(destination), 'legacy-rewritten');
  await api().createBackup({ store: target, destination: rewritten });
  await api().restoreBackup({ store: reborn, source: rewritten });
  assert.deepEqual(reborn.exportData(), current);
});

test('explicit null tables are refused before restore touches any live files', async t => {
  const { store, destination } = await backupFixture(t);
  store.put('projects', { id: 'keep-project', name: 'Keep project', updatedAt: '2026-11-30T00:00:00.000Z' });
  const before = store.exportData();
  const filesBefore = fs.readdirSync(store.directory).sort();
  for (const table of [...TABLES, ...NEW_TABLES]) {
    editData(destination, snapshot => { snapshot.tables = structuredClone(before.tables); snapshot.tables[table] = null; });
    await assert.rejects(api().restoreBackup({ store, source: destination }), /备份数据表/, table);
    assert.deepEqual(store.exportData(), before, table);
    assert.deepEqual(fs.readdirSync(store.directory).sort(), filesBefore, `${table}: no recovery/staging work before validation`);
    assert.deepEqual(fs.readFileSync(path.join(store.assetsDirectory, 'picture.png')), PNG);
    assert.deepEqual(fs.readFileSync(path.join(store.directory, 'credentials/provider.enc')), CIPHER);
  }
});

test('round-trips new table records and rejects malformed ones in a checksummed backup', async t => {
  const f = fixture(t);
  const store = f.open('live');
  seed(store);
  const timestamp = '2026-11-30T00:00:00.000Z';
  const item = { itemId: 'item-1', number: 1, name: 'cat', group: '', scene: 'cat', finalPrompt: 'a cat', size: '1024x1024', count: 1, referenceAssetIds: [] };
  const version = { id: 'version-1', projectId: 'project', version: 1, schemaVersion: 1, title: 'Cats', commonRequirements: '', expectedCount: 1, items: [item], questions: [], validationErrors: [], createdAt: timestamp, confirmedAt: timestamp, confirmedModelBindingId: 'model' };
  version.contentChecksum = require('../core/plan.cjs').planChecksum(version);
  store.put('conversations', { ...store.get('conversations', 'conversation'), projectId: 'project' });
  const records = {
    projects: { id: 'project', name: '项目 A', conversationId: 'conversation', summary: '', expectedCount: 1, sourceConversationId: null, sourceSnapshot: [], sourceChecksum: null, referenceAssetIds: [], draftVersionId: version.id, confirmedVersionId: version.id, archived: false, lastTab: 'run', candidate: null, createdAt: timestamp, updatedAt: timestamp },
    documents: { id: 'doc-1', fileName: '需求.md', format: 'md', text: '金币图标', charCount: 4, bytes: 12, createdAt: timestamp },
    planVersions: version,
    batchRuns: { id: 'run', requestId: 'run-request', projectId: 'project', conversationId: 'conversation', projectName: '项目 A', planVersion: 1, planVersionId: version.id, planChecksum: version.contentChecksum, modelBindingId: 'model', modelSnapshot: { ...store.get('models', 'model'), sizes: ['1024x1024'], maxImages: 1 }, providerSnapshot: store.get('providers', 'provider'), outputDirectory: path.join(f.root, 'external'), outputNeedsSelection: true, batchSize: 4, mode: 'batch', quality: null, status: 'paused', pauseReason: 'batch-complete', items: [{ ...item, attemptId: 'attempt', requestId: 'request', status: 'succeeded', taskId: null, outputId: 'output', referenceHashes: [], executionKey: digest('execution') }], completedSinceResume: 1, createdAt: timestamp, updatedAt: timestamp },
    batchOutputs: { id: 'output', runId: 'run', projectId: 'project', planVersionId: version.id, itemId: item.itemId, attemptId: 'attempt', requestId: 'request', taskId: null, assetId: 'picture', generationStatus: 'succeeded', saveStatus: 'saved', plannedPath: null, actualPath: path.join(f.root, 'external', 'cat.png'), saveError: null, executionKey: digest('execution'), createdAt: timestamp, updatedAt: timestamp },
  };
  // The backup must be taken after the records exist, otherwise the restore below
  // would legitimately produce empty new tables.
  for (const [table, record] of Object.entries(records)) store.put(table, record);
  const expected = store.exportData();
  assert.equal(Object.keys(expected.tables).length, 11);
  const destination = path.join(f.root, 'backup');
  await api().createBackup({ store, destination });
  const target = f.open('fresh');
  await api().restoreBackup({ store: target, source: destination });
  await api().createBackup({ store: target, destination: path.join(f.root, 'rewritten') });
  const second = f.open('second');
  await api().restoreBackup({ store: second, source: path.join(f.root, 'rewritten') });
  assert.deepEqual(second.exportData(), expected);
  assert.equal(manifestAt(path.join(f.root, 'rewritten')).version, 1);
  for (const [label, mutate] of [
    ['document invalid name', s => { s.tables.documents[0].fileName = '../secret.md'; }],
    ['document wrong char count', s => { s.tables.documents[0].charCount = 100; }],
    ['document excess text', s => { s.tables.documents[0].text = 'x'.repeat(100001); s.tables.documents[0].charCount = 100001; }],
    ['message missing document', s => { s.tables.messages[0].documentIds = ['absent']; }],
    ['snapshot missing document', s => { s.tables.tasks[0].snapshot.documentIds = ['absent']; }],
    ['unknown table', s => { s.tables.projects = []; s.tables.surprise = []; }],
    ['project without name', s => { s.tables.projects[0].name = 7; }],
    ['project without updatedAt', s => { delete s.tables.projects[0].updatedAt; }],
    ['plan version with non-integer version', s => { s.tables.planVersions[0].version = 1.5; }],
    ['plan version with zero version', s => { s.tables.planVersions[0].version = 0; }],
    ['plan version with non-array items', s => { s.tables.planVersions[0].items = {}; }],
    ['plan version without projectId', s => { delete s.tables.planVersions[0].projectId; }],
    ['batch run with invalid projectId', s => { s.tables.batchRuns[0].projectId = '../project'; }],
    ['batch run with non-integer planVersion', s => { s.tables.batchRuns[0].planVersion = '1'; }],
    ['batch run with unknown status', s => { s.tables.batchRuns[0].status = 'paused-by-user'; }],
    ['batch output without runId', s => { delete s.tables.batchOutputs[0].runId; }],
    ['batch output with non-string itemId', s => { s.tables.batchOutputs[0].itemId = 1; }],
    ['batch output with unknown saveStatus', s => { s.tables.batchOutputs[0].saveStatus = 'done'; }],
    ['non-object new table record', s => { s.tables.projects[0] = 'bad'; }],
    ['plan orphan project', s => { s.tables.planVersions[0].projectId = 'absent'; }],
    ['run orphan project', s => { s.tables.batchRuns[0].projectId = 'absent'; }],
    ['output orphan run', s => { s.tables.batchOutputs[0].runId = 'absent'; }],
    ['output unknown item', s => { s.tables.batchOutputs[0].itemId = 'absent'; }],
    ['output authorization token', s => { s.tables.batchRuns[0].outputAuthorizationId = 'never-persist-me'; }],
    ['project wrong draft owner', s => { s.tables.projects[0].draftVersionId = 'absent'; }],
    ['project missing conversation', s => { s.tables.projects[0].conversationId = 'absent'; }],
    ['plan duplicate item', s => { s.tables.planVersions[0].items.push(s.tables.planVersions[0].items[0]); }],
    ['plan changed checksum', s => { s.tables.planVersions[0].items[0].finalPrompt = 'changed'; }],
    ['run wrong plan', s => { s.tables.batchRuns[0].planVersionId = 'absent'; }],
    ['run changed frozen prompt', s => { s.tables.batchRuns[0].items[0].finalPrompt = 'changed'; }],
    ['run duplicate attempt', s => { s.tables.batchRuns[0].items.push(s.tables.batchRuns[0].items[0]); }],
    ['run invalid snapshot', s => { s.tables.batchRuns[0].modelSnapshot = {}; }],
    ['output wrong project', s => { s.tables.batchOutputs[0].projectId = 'absent'; }],
    ['output wrong plan', s => { s.tables.batchOutputs[0].planVersionId = 'absent'; }],
    ['output nonexistent task', s => { s.tables.batchOutputs[0].taskId = 'absent'; }],
    ['output unknown generation status', s => { s.tables.batchOutputs[0].generationStatus = 'maybe'; }],
  ]) {
    const before = target.exportData();
    const copy = path.join(f.root, `reject-${label.replace(/\W+/g, '-')}`);
    await api().createBackup({ store: target, destination: copy });
    // Deep copy: every mutation below must only affect its own backup, never the shared expectation.
    editData(copy, s => { s.tables = structuredClone(expected.tables); mutate(s); });
    await assert.rejects(api().restoreBackup({ store: target, source: copy }), undefined, label);
    assert.deepEqual(target.exportData(), before, label);
  }
});