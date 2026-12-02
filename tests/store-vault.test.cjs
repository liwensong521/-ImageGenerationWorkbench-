const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../core/store.cjs');
const { createVault } = require('../core/vault.cjs');

const TABLES = ['providers', 'models', 'conversations', 'messages', 'tasks', 'assets'];
function temporary(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'imagine-store-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

test('SQLite persists independent model bindings and snapshots across restarts', t => {
  const directory = temporary(t);
  let store = createStore({ directory });
  store.put('providers', { id: 'alpha', name: 'First provider' });
  store.put('models', { id: 'model-a', providerId: 'alpha', name: 'same-name', upstreamModel: 'one' });
  store.put('models', { id: 'model-b', providerId: 'beta', name: 'same-name', upstreamModel: 'two' });
  store.put('tasks', { id: 'task', snapshot: { providerName: 'First provider', modelId: 'model-a' } });
  store.put('providers', { id: 'alpha', name: 'Renamed' });
  store.close();
  store = createStore({ directory });
  try {
    assert.equal(store.list('models').length, 2);
    assert.equal(store.get('models', 'model-b').providerId, 'beta');
    assert.equal(store.get('tasks', 'task').snapshot.providerName, 'First provider');
    assert.equal(store.get('providers', 'alpha').name, 'Renamed');
  } finally { store.close(); }
});

test('transactions roll back all writes and reject asynchronous callbacks', t => {
  const store = createStore({ directory: temporary(t) });
  try {
    assert.throws(() => store.transaction(() => {
      store.put('messages', { id: 'message', content: 'discard' });
      store.put('tasks', { id: 'task' });
      throw Error('interrupted');
    }), /interrupted/);
    assert.deepEqual(store.list('messages'), []);
    assert.deepEqual(store.list('tasks'), []);
    assert.throws(() => store.transaction(() => Promise.resolve()), /同步/);
    store.transaction(() => store.put('tasks', { id: 'task', status: 'queued' }));
    assert.equal(store.get('tasks', 'task').status, 'queued');
  } finally { store.close(); }
});

test('store rejects unknown tables, traversal IDs and nested credential fields', t => {
  const store = createStore({ directory: temporary(t) });
  try {
    assert.throws(() => store.list('providers; DROP TABLE providers;'), /未知/);
    assert.throws(() => store.put('providers', { id: '../key' }), /ID/);
    assert.throws(() => store.put('tasks', { id: 'task', snapshot: { apiKey: 'secret' } }), /敏感/);
    assert.throws(() => store.setSetting('unsafe', { password: 'secret' }), /敏感/);
    store.setSetting('safe', { value: 'stored' });
    assert.deepEqual(store.getSetting('safe'), { value: 'stored' });
  } finally { store.close(); }
});

test('vault uses OS encryption and stores only ciphertext; replacement and deletion work', t => {
  const directory = temporary(t);
  const calls = [];
  const secrets = new Map();
  const safeStorage = {
    isEncryptionAvailable: () => true,
    getSelectedStorageBackend: () => 'test_secure_store',
    encryptString: key => {
      calls.push('encrypt');
      const encrypted = Buffer.from(`encrypted-token-${calls.length}`);
      secrets.set(encrypted.toString(), key);
      return encrypted;
    },
    decryptString: bytes => { calls.push('decrypt'); return secrets.get(bytes.toString()); },
  };
  const vault = createVault({ safeStorage, directory });
  vault.set('provider', 'first-key');
  assert.equal(vault.has('provider'), true);
  const encrypted = fs.readFileSync(path.join(directory, 'credentials', 'provider.enc'));
  assert.equal(encrypted.includes(Buffer.from('first-key')), false);
  assert.equal(vault.get('provider'), 'first-key');
  vault.set('provider', 'second-key');
  assert.equal(vault.get('provider'), 'second-key');
  vault.delete('provider');
  assert.equal(vault.has('provider'), false);
  assert.equal(vault.get('provider'), null);
  assert.throws(() => vault.set('../escape', 'key'), /ID/);
  assert.throws(() => vault.set('provider', 'key\nheader'), /格式/);
});

test('vault never falls back to plaintext when secure storage is unavailable', t => {
  const directory = temporary(t);
  const vault = createVault({ directory, safeStorage: { isEncryptionAvailable: () => false } });
  assert.equal(vault.available(), false);
  assert.throws(() => vault.set('provider', 'secret'), /不可用/);
  assert.throws(() => vault.get('provider'), /不可用/);
  assert.deepEqual(fs.readdirSync(path.join(directory, 'credentials')), []);
});

test('vault decryption errors do not expose raw key or backend diagnostics', t => {
  const directory = temporary(t);
  const vault = createVault({ directory, safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: () => Buffer.from('ciphertext'),
    decryptString: () => { throw Error('sensitive backend key'); },
  } });
  vault.set('provider', 'secret');
  assert.throws(() => vault.get('provider'), error => !error.message.includes('sensitive') && /无法解密/.test(error.message));
});

test('full snapshots preserve settings and reject duplicate or secret-bearing imports without replacing data', t => {
  const store = createStore({ directory: temporary(t) });
  try {
    store.put('conversations', { id: 'c', title: 'original' });
    store.setSetting('display', { theme: 'system' });
    const snapshot = store.exportData();
    store.put('conversations', { id: 'extra', title: 'new' });
    store.setSetting('display', { theme: 'dark' });
    store.replaceData(snapshot);
    assert.deepEqual(store.list('conversations'), [{ id: 'c', title: 'original' }]);
    assert.deepEqual(store.getSetting('display'), { theme: 'system' });
    const duplicate = structuredClone(snapshot);
    duplicate.tables.conversations.push({ id: 'c', title: 'duplicate' });
    assert.throws(() => store.replaceData(duplicate));
    const secret = structuredClone(snapshot);
    secret.tables.tasks.push({ id: 'unsafe', snapshot: { apiKey: 'secret' } });
    assert.throws(() => store.replaceData(secret), /敏感/);
    assert.deepEqual(store.exportData(), snapshot);
  } finally { store.close(); }
});

// A database written by the previous release: user_version=1 and only the six
// original tables. Built with raw SQLite so the test does not depend on the
// current store to produce the legacy layout.
function legacyDatabase(directory) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'workbench.sqlite'));
  for (const table of ['providers', 'models', 'conversations', 'messages', 'tasks', 'assets', 'settings']) {
    db.exec(`CREATE TABLE ${table} (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)))`);
  }
  db.prepare('INSERT INTO providers(id,data) VALUES(?,?)').run('alpha', JSON.stringify({ id: 'alpha', name: 'Legacy' }));
  db.exec('PRAGMA user_version=1');
  db.close();
}
function userVersion(directory) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'workbench.sqlite'));
  try { return db.prepare('PRAGMA user_version').get().user_version; } finally { db.close(); }
}
const NEW_TABLES = ['projects', 'planVersions', 'batchRuns', 'batchOutputs', 'documents'];

test('opens a user_version=1 database, upgrades it to 3, keeps its rows and lists five new empty tables', t => {
  const directory = temporary(t);
  legacyDatabase(directory);
  const store = createStore({ directory });
  try {
    for (const table of NEW_TABLES) assert.deepEqual(store.list(table), [], table);
    assert.equal(store.get('providers', 'alpha').name, 'Legacy');
    assert.deepEqual(Object.keys(store.exportData().tables).sort(), [...TABLES, ...NEW_TABLES].sort());
    store.put('projects', { id: 'project', name: 'Kept' });
  } finally { store.close(); }
  assert.equal(userVersion(directory), 3);
  // Close the reopened handle: Windows refuses to delete a directory held open by a leaked store.
  const reopened = createStore({ directory });
  try { assert.equal(reopened.get('projects', 'project').name, 'Kept'); } finally { reopened.close(); }
});

test('refuses a database written by a newer release without touching it', t => {
  const directory = temporary(t);
  createStore({ directory }).close();
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'workbench.sqlite'));
  db.exec('PRAGMA user_version=4');
  db.close();
  assert.throws(() => createStore({ directory }), /较新版本/);
  assert.equal(userVersion(directory), 4);
});

test('replaceData treats tables absent from an old snapshot as empty but still rejects unknown or missing legacy tables', t => {
  const store = createStore({ directory: temporary(t) });
  try {
    // A pre-batch snapshot: every legacy table present, the four new ones absent.
    const old = { tables: { providers: [{ id: 'alpha', name: 'Original' }], models: [], conversations: [], messages: [], tasks: [], assets: [] }, settings: [] };
    store.put('projects', { id: 'stale', name: 'Discard' });
    store.put('batchOutputs', { id: 'stale-output', runId: 'run', itemId: '1', saveStatus: 'saved' });
    assert.deepEqual(store.replaceData(old), { records: 1 });
    assert.deepEqual(store.list('providers'), [{ id: 'alpha', name: 'Original' }]);
    for (const table of NEW_TABLES) assert.deepEqual(store.list(table), [], table);
    const restored = store.exportData();
    assert.deepEqual(Object.keys(restored.tables).sort(), [...TABLES, ...NEW_TABLES].sort());
    const { messages: _omitted, ...withoutMessages } = old.tables;
    for (const tables of [
      { ...old.tables, unknown: [] },
      withoutMessages,
      { providers: old.tables.providers },
      { ...old.tables, projects: {} },
      ...[...TABLES, ...NEW_TABLES].flatMap(table => [null, undefined].map(value => ({ ...old.tables, [table]: value }))),
    ]) {
      assert.throws(() => store.replaceData({ ...old, tables }), /备份数据(库结构|表)无效/);
    }
    assert.deepEqual(store.exportData(), restored, 'rejected snapshots must not change stored data');
  } finally { store.close(); }
});


test('upgrades a version 2 batch database while preserving projects and adding document storage', t => {
  const directory = temporary(t);
  legacyDatabase(directory);
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(directory, 'workbench.sqlite'));
  for (const table of ['projects', 'planVersions', 'batchRuns', 'batchOutputs']) db.exec(    'CREATE TABLE ' + table + ' (id TEXT PRIMARY KEY, data TEXT NOT NULL CHECK (json_valid(data)))');
  db.prepare('INSERT INTO projects(id,data) VALUES(?,?)').run('kept', JSON.stringify({id: 'kept', name: '旧项目'}));
  db.exec('PRAGMA user_version=2'); db.close();
  const store = createStore({ directory });
  try {
    assert.equal(store.get('projects', 'kept').name, '旧项目');
    assert.deepEqual(store.list('documents'), []);
  } finally { store.close(); }
  assert.equal(userVersion(directory), 3);
});
