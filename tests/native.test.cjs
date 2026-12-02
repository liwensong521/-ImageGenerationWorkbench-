const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/main.cjs'), 'utf8');
const start = source.indexOf('function createNative()');
const end = source.indexOf('\nasync function start()', start);
assert(start >= 0 && end > start, 'native factory boundaries must exist');
const factory = source.slice(start, end);
function setup({ selected = { canceled: false, filePaths: [path.join(os.tmpdir(), 'selected-backup')] }, confirmed = 1, restore = async () => ({ restored: true }) } = {}) {
  const calls = [];
  const store = { directory: path.join(os.tmpdir(), 'native-test-live') };
  const native = vm.runInNewContext(`${factory}; createNative()`, {
    path, store, window: {}, shell: {},
    createNativeOutput: require('../app/native-output.cjs').createNativeOutput,
    createDocumentImporter: require('../app/native-documents.cjs').createDocumentImporter,
    dialog: {
      showOpenDialog: async () => selected,
      showMessageBox: async (_window, options) => { calls.push({ type: 'confirm', options }); return { response: confirmed }; },
    },
    restoreBackup: async options => { calls.push({ type: 'restore', options }); return restore(options); },
    createBackup: async () => { calls.push({ type: 'backup' }); return { saved: true }; },
    exportAssets: async () => { calls.push({ type: 'export' }); return { saved: true }; },
  });
  return { native, calls, store };
}

test('native directory-picker cancellation never creates a backup export or restore', async () => {
  const x = setup({ selected: { canceled: true, filePaths: [] } });
  assert.equal((await x.native.backupData()).saved, false);
  assert.equal((await x.native.exportAssets(['unused'])).saved, false);
  assert.equal((await x.native.restoreData()).restored, false);
  assert.deepEqual(x.calls, []);
});

test('native restore requires explicit confirmation and defaults to cancel', async () => {
  const x = setup({ confirmed: 0 });
  assert.equal((await x.native.restoreData()).restored, false);
  assert.equal(x.calls.length, 1);
  assert.equal(x.calls[0].options.defaultId, 0);
  assert.equal(x.calls[0].options.cancelId, 0);
});

test('native confirmed restore forwards only the selected source and current store', async () => {
  const result = { restored: true, recoveryDirectory: 'retained-recovery' };
  const x = setup({ restore: async () => result });
  assert.equal(await x.native.restoreData(), result);
  assert.equal(x.calls[1].options.store, x.store);
  assert.equal(x.calls[1].options.source, path.join(os.tmpdir(), 'selected-backup'));
});

test('native restore failures retain approved local recovery paths in the visible safe message', async () => {
  let store;
  const x = setup({ restore: async () => { throw Object.assign(new Error('恢复未完成'), { safe: true,
    recoveryDirectory: path.join(store.directory, 'recovery-1234-abcd'),
    stageDirectory: path.join(store.directory, '.backup-stage-5678-abcd'),
  }); } });
  store = x.store;
  await assert.rejects(x.native.restoreData(), error => error.safe && error.message.includes('恢复未完成') && error.message.includes('recovery-1234-abcd') && error.message.includes('.backup-stage-5678-abcd'));
  const invalid = setup({ restore: async () => { throw Object.assign(new Error('安全错误'), { safe: true, recoveryDirectory: path.join(os.tmpdir(), 'outside-recovery') }); } });
  await assert.rejects(invalid.native.restoreData(), error => error.safe && error.message === '安全错误');
});
