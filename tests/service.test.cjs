const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../core/store.cjs');
const { createService } = require('../core/service.cjs');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');

function setup(t, overrides = {}, nativeOverrides = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-service-'));
  let store = createStore({ directory });
  const secrets = new Map();
  const vault = { available: () => true, has: key => secrets.has(key), get: key => secrets.get(key), set: (key, value) => secrets.set(key, value), delete: key => secrets.delete(key) };
  const calls = [];
  const events = [];
  const adapter = {
    testConnection: async input => { calls.push(input); return { message: '连接正常' }; },
    chat: async input => { calls.push(input); input.onDelta('hello'); return { text: 'hello world' }; },
    generate: async input => { calls.push(input); return { images: [{ bytes: PNG }] }; },
    ...overrides,
  };
  const options = { store, vault, adapter, emit: e => events.push(e), native: { importImages: async () => [{ bytes: PNG, name: 'ref.png' }], ...nativeOverrides } };
  let service = createService(options);
  t.after(() => { service.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const invoke = (method, payload) => service.invoke(method, payload);
  function configure(suffix = 'a', kind = 'chat') {
    const provider = invoke('provider.save', { id: `provider-${suffix}`, name: `Provider ${suffix}`, baseUrl: `https://${suffix}.example.com/v1`, apiKey: `test-secret-${suffix}`, enabled: true });
    const model = invoke('model.save', { providerId: provider.id, name: 'Same model', modelId: `upstream-${suffix}`, kind, referenceImages: kind === 'image', stream: true, sizes: ['1024x1024'], maxImages: 1 });
    return { provider, model };
  }
  const conversation = () => invoke('conversation.create', {});
  const send = (binding, convo, extra = {}) => invoke('task.submit', { requestId: crypto.randomUUID(), conversationId: convo.id, providerId: binding.provider.id, modelBindingId: binding.model.id, kind: binding.model.kind, prompt: '你好', params: { size: '1024x1024', n: 1 }, ...extra });
  return { invoke, configure, conversation, send, calls, events, directory, vault,
    idle: () => service.whenIdle(),
    store: () => store,
    reopen() { service.close(); store.close(); store = createStore({ directory }); service = createService({ ...options, store }); },
  };
}

test('same-name models route by binding and keep immutable history without secrets', async t => {
  const x = setup(t);
  const a = x.configure('a'); const b = x.configure('b');
  const conversation = x.conversation();
  const first = x.send(a, conversation);
  await x.idle();
  x.send(b, conversation, { prompt: '继续' });
  await x.idle();
  assert.equal(x.calls[0].provider.baseUrl, 'https://a.example.com/v1');
  assert.equal(x.calls[0].apiKey, 'test-secret-a');
  assert.equal(x.calls[1].model.modelId, 'upstream-b');
  assert.deepEqual(x.calls[1].messages.map(m => m.role), ['user', 'assistant', 'user']);
  x.invoke('provider.save', { ...a.provider, name: 'Renamed' });
  x.invoke('provider.delete', { id: a.provider.id });
  const state = x.invoke('state.get');
  assert.equal(state.tasks.find(t => t.id === first.id).snapshot.providerName, 'Provider a');
  assert.equal(x.invoke('task.reuse', { id: first.id }).configurationMissing, true);
  assert(!JSON.stringify(state).includes('test-secret'));
  assert(x.events.some(e => e.type === 'task.delta' && e.text === 'hello'));
  x.reopen();
  assert.equal(x.invoke('state.get').messages.filter(m => m.role === 'assistant').length, 2);
});

test('duplicate requests and repeated clicks cannot create a second concurrent task', async t => {
  const x = setup(t); const binding = x.configure(); const c = x.conversation();
  const first = x.send(binding, c, { requestId: 'same-request' });
  const second = x.send(binding, c, { requestId: 'same-request' });
  assert.equal(second.id, first.id);
  assert.throws(() => x.send(binding, c), /已有任务/);
  await x.idle();
  assert.equal(x.calls.length, 1);
  assert.equal(x.send(binding, c, { requestId: 'same-request' }).id, first.id);
});

test('disabled, mismatched and unsupported model inputs reject before network', t => {
  const x = setup(t); const a = x.configure(); const b = x.configure('b'); const c = x.conversation();
  assert.throws(() => x.send(a, c, { modelBindingId: b.model.id }), /不匹配/);
  assert.throws(() => x.send(a, c, { kind: 'image' }), /不支持/);
  x.invoke('provider.save', { ...a.provider, enabled: false });
  assert.throws(() => x.send(a, c), /停用/);
  assert.equal(x.calls.length, 0);
});

test('image references and generated assets persist with favorites and snapshots', async t => {
  const x = setup(t); const binding = x.configure('a', 'image'); const c = x.conversation();
  const [ref] = await x.invoke('asset.import');
  assert.throws(() => x.send(binding, c, { params: { size: '99x99', n: 1 } }), /尺寸/);
  assert.throws(() => x.send(binding, c, { params: { size: '1024x1024', n: 2 } }), /张数/);
  const task = x.send(binding, c, { referenceAssetIds: [ref.id] });
  await x.idle();
  const generated = x.invoke('state.get').assets.find(a => a.kind === 'generated');
  assert(generated && !generated.missing);
  assert.deepEqual(x.calls[0].referenceImages[0].bytes, PNG);
  assert.equal(x.invoke('state.get').tasks[0].status, 'succeeded');
  assert.deepEqual(x.invoke('task.reuse', { id: task.id }).referenceAssetIds, [ref.id]);
  x.invoke('asset.favorite', { id: generated.id, favorite: true });
  x.reopen();
  assert(x.invoke('state.get').assets.find(a => a.id === generated.id).favorite);
  assert.deepEqual(fs.readFileSync(path.join(x.directory, 'assets', generated.fileName)), PNG);
});

test('uncertain failures preserve prompt and partial text, never auto retry or expose secrets', async t => {
  const x = setup(t, { chat: async input => { input.onDelta('partial'); throw Object.assign(new Error('test-secret-a upstream raw'), { safe: true, uncertain: true }); } });
  const binding = x.configure(); const c = x.conversation(); const task = x.send(binding, c);
  await x.idle();
  const state = x.invoke('state.get');
  assert.equal(state.tasks[0].status, 'uncertain');
  assert.equal(state.messages[0].content, '你好');
  assert.equal(state.messages[1].content, 'partial');
  assert(!JSON.stringify(state).includes('test-secret'));
  assert(x.invoke('task.reuse', { id: task.id }).requiresConfirmation);
  assert.equal(state.tasks.length, 1);
});

test('definite upstream rejection is failed and connection test never generates', async t => {
  const x = setup(t, { chat: async () => { throw Object.assign(new Error('模型不存在'), { safe: true, uncertain: false }); } });
  const binding = x.configure();
  const result = await x.invoke('provider.test', { id: binding.provider.id });
  assert.equal(result.message, '连接正常');
  assert.equal(x.invoke('state.get').tasks.length, 0);
  x.send(binding, x.conversation()); await x.idle();
  assert.equal(x.invoke('state.get').tasks[0].status, 'failed');
});

test('restart distinguishes running uncertain tasks from unsent queued tasks', t => {
  const x = setup(t);
  x.store().put('tasks', { id: 'running', status: 'running', assistantMessageId: 'reply-running' });
  x.store().put('tasks', { id: 'queued', status: 'queued', assistantMessageId: 'reply-queued' });
  x.store().put('messages', { id: 'reply-running', content: 'partial' });
  x.store().put('messages', { id: 'reply-queued', content: '' });
  x.reopen();
  const state = x.invoke('state.get');
  assert.equal(state.tasks.find(t => t.id === 'running').status, 'uncertain');
  assert.equal(state.tasks.find(t => t.id === 'queued').status, 'failed');
  assert.equal(state.messages.find(m => m.id === 'reply-running').content, 'partial');
});

test('unknown IPC methods and private API addresses are rejected', t => {
  const x = setup(t);
  assert.throws(() => x.invoke('__proto__'), /不支持/);
  assert.throws(() => x.invoke('provider.save', { name: 'Local', baseUrl: 'https://127.0.0.1/v1' }), /公开 HTTPS/);
  assert.throws(() => x.invoke('provider.save', { name: 'Local', baseUrl: 'https://user:pass@example.com/v1' }), /公开 HTTPS/);
});

test('partial image success is retained even when upstream returned fewer images', async t => {
  const x = setup(t);
  const binding = x.configure('a', 'image');
  x.invoke('model.save', { ...binding.model, maxImages: 2 });
  x.send(binding, x.conversation(), { params: { size: '1024x1024', n: 2 } });
  await x.idle();
  const state = x.invoke('state.get');
  assert.equal(state.tasks[0].status, 'uncertain');
  assert.equal(state.assets.length, 1);
  assert.equal(state.messages[1].assetIds.length, 1);
});

test('images downloaded before a later failure survive and retain details after deleting conversation', async t => {
  const x = setup(t, { generate: async () => { throw Object.assign(new Error('下载不完整'), { safe: true, uncertain: true, partialImages: [{ bytes: PNG }] }); } });
  const binding = x.configure('a', 'image'); const c = x.conversation();
  x.send(binding, c); await x.idle();
  assert.equal(x.invoke('state.get').assets.length, 1);
  x.invoke('conversation.delete', { id: c.id });
  const state = x.invoke('state.get');
  assert.equal(state.tasks.length, 0);
  assert.equal(state.assets[0].snapshot.prompt, '你好');
  assert.equal(state.assets[0].snapshot.providerName, binding.provider.name);
  assert.equal(state.assets[0].missing, false);
});

test('invalid image before a valid result does not discard the recoverable paid result', async t => {
  const x = setup(t, { generate: async () => ({ images: [{ bytes: Buffer.from('invalid image response') }, { bytes: PNG }] }) });
  const binding = x.configure('a', 'image');
  x.invoke('model.save', { ...binding.model, maxImages: 2 });
  x.send(binding, x.conversation(), { params: { size: '1024x1024', n: 2 } }); await x.idle();
  const state = x.invoke('state.get');
  assert.equal(state.tasks[0].status, 'uncertain');
  assert.equal(state.assets.length, 1);
});

test('disabling a provider stops queued requests before they reach the network', async t => {
  let release;
  let started;
  const began = new Promise(resolve => { started = resolve; });
  let calls = 0;
  const x = setup(t, { chat: async () => { calls++; started(); await new Promise(resolve => { release = resolve; }); return { text: 'finished' }; } });
  const binding = x.configure();
  x.send(binding, x.conversation());
  await began;
  const queued = x.send(binding, x.conversation());
  x.invoke('provider.save', { ...binding.provider, enabled: false });
  release(); await x.idle();
  assert.equal(calls, 1);
  const task = x.invoke('state.get').tasks.find(t => t.id === queued.id);
  assert.equal(task.status, 'failed');
  assert.match(task.error, /未发送/);
});

test('asynchronous image decoder rejection prevents invalid asset files from being stored', async t => {
  const x = setup(t, {}, { validateImage: async () => false });
  await assert.rejects(x.invoke('asset.import'), /无法解码/);
  assert.equal(x.invoke('state.get').assets.length, 0);
  assert.equal(fs.readdirSync(path.join(x.directory, 'assets')).length, 0);
});

test('cancelled queued tasks never reach upstream even after their conversation is deleted', async t => {
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const x = setup(t, { chat: async () => { started(); await new Promise(resolve => { release = resolve; }); return { text: 'done' }; } });
  const binding = x.configure();
  x.send(binding, x.conversation()); await began;
  const c = x.conversation(); const queued = x.send(binding, c);
  assert.equal(x.invoke('task.cancel', { id: queued.id }).status, 'cancelled');
  x.invoke('conversation.delete', { id: c.id });
  release(); await x.idle();
  assert.equal(x.invoke('state.get').tasks.length, 1);
  assert.equal(x.invoke('state.get').tasks[0].status, 'succeeded');
});

test('running cancellation stops local waiting, keeps partial text, and unblocks the queue without auto retry', async t => {
  let started, calls = 0, signal;
  const began = new Promise(resolve => { started = resolve; });
  const x = setup(t, { chat: async input => {
    if (++calls === 1) { signal = input.signal; input.onDelta('paid partial'); started(); return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })); }
    return { text: 'next' };
  } });
  const binding = x.configure(); const task = x.send(binding, x.conversation()); await began;
  const next = x.send(binding, x.conversation());
  x.invoke('task.cancel', { id: task.id });
  await x.idle();
  const state = x.invoke('state.get');
  assert.equal(signal.aborted, true);
  assert.equal(state.tasks.find(row => row.id === task.id).status, 'uncertain');
  assert.match(state.tasks.find(row => row.id === task.id).error, /上游|供应商/);
  assert.equal(state.messages.find(row => row.id === task.assistantMessageId).content, 'paid partial');
  assert.equal(state.tasks.find(row => row.id === next.id).status, 'succeeded');
  assert.equal(calls, 2);
});

test('usage persists across restart, keeps zero, and discards unsafe or invalid fields', async t => {
  const x = setup(t, { chat: async () => ({ text: 'reply', usage: { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7, input_tokens: -1, output_tokens: Infinity, raw: 'test-secret-a' } }) });
  x.send(x.configure(), x.conversation()); await x.idle(); x.reopen();
  assert.deepEqual(x.invoke('state.get').tasks[0].usage, { prompt_tokens: 7, completion_tokens: 0, total_tokens: 7 });
});

test('image quality is capability checked and survives in the immutable request snapshot', async t => {
  const x = setup(t); const binding = x.configure('a', 'image'); const c = x.conversation();
  binding.model = x.invoke('model.save', { ...binding.model, qualities: ['standard', 'hd'] });
  assert.deepEqual(binding.model.qualities, ['standard', 'hd']);
  assert.throws(() => x.send(binding, c, { params: { quality: 'high' } }), /画质/);
  const task = x.send(binding, c, { params: { quality: 'hd' } }); await x.idle();
  assert.equal(x.invoke('task.reuse', { id: task.id }).params.quality, 'hd');
  assert.equal(x.calls[0].params.quality, 'hd');
});

test('asset deletion protects active references and preserves immutable history with missing-reference warnings', async t => {
  let release, started;
  const began = new Promise(resolve => { started = resolve; });
  const x = setup(t, { generate: async () => { started(); await new Promise(resolve => { release = resolve; }); return { images: [{ bytes: PNG }] }; } });
  const binding = x.configure('a', 'image');
  const [ref] = await x.invoke('asset.import');
  const task = x.send(binding, x.conversation(), { referenceAssetIds: [ref.id] }); await began;
  assert.throws(() => x.invoke('asset.delete', { id: ref.id }), /任务/);
  release(); await x.idle();
  const before = x.invoke('state.get').tasks[0].snapshot;
  assert.equal(x.invoke('asset.delete', { id: ref.id }).deleted, true);
  assert.equal(fs.existsSync(path.join(x.directory, 'assets', ref.fileName)), false);
  assert.deepEqual(x.invoke('state.get').tasks[0].snapshot, before);
  assert.deepEqual(x.invoke('task.reuse', { id: task.id }).missingReferenceAssetIds, [ref.id]);
  assert.equal(x.invoke('state.get').assets.length, 1);
});

test('batch export validates all selected assets before opening native dialog and returns cancellation', async t => {
  const exported = [];
  const x = setup(t, {}, { exportAssets: async ids => { exported.push(ids); return { saved: false, canceled: true }; } });
  const [asset] = await x.invoke('asset.import');
  assert.throws(() => x.invoke('asset.exportMany', { ids: [asset.id, 'missing'] }));
  assert.throws(() => x.invoke('asset.exportMany', { ids: [] }));
  assert.equal(exported.length, 0);
  assert.deepEqual(await x.invoke('asset.exportMany', { ids: [asset.id, asset.id] }), { saved: false, canceled: true });
  assert.deepEqual(exported, [[asset.id]]);
});

test('backup restore maintenance rejects active tasks and blocks concurrent mutations until native operation ends', async t => {
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const x = setup(t, {}, { backupData: async () => { began(); return new Promise(resolve => { release = resolve; }); }, restoreData: async () => ({ restored: false, canceled: true }) });
  const binding = x.configure();
  const task = x.send(binding, x.conversation());
  await assert.rejects(Promise.resolve().then(() => x.invoke('settings.backup')), /任务/);
  await x.idle();
  const pending = x.invoke('settings.backup'); await started;
  assert.throws(() => x.invoke('provider.save', { ...binding.provider }), /备份|维护|数据操作/);
  assert.throws(() => x.invoke('task.cancel', { id: task.id }), /备份|维护|数据操作/);
  assert.equal(x.invoke('state.get').settings.maintenance, 'backup');
  release({ saved: false, canceled: true });
  assert.equal((await pending).saved, false);
  assert.equal(x.invoke('state.get').settings.maintenance, null);
  assert.equal((await x.invoke('settings.restore')).restored, false);
  assert.equal(x.invoke('state.get').tasks.length, 1);
});

test('a pending file import prevents backup from taking a mixed snapshot', async t => {
  let release;
  const x = setup(t, {}, { importImages: () => new Promise(resolve => { release = resolve; }), backupData: async () => ({ saved: true }) });
  const importing = x.invoke('asset.import');
  await assert.rejects(Promise.resolve().then(() => x.invoke('settings.backup')), /操作/);
  release([{ bytes: PNG }]); await importing;
  assert.equal((await x.invoke('settings.backup')).saved, true);
});

test('startup safely terminates orphan interrupted tasks without invalid message lookups', async t => {
  const x = setup(t);
  for (const [index, assistantMessageId] of [undefined, null, '../bad-message', 17].entries()) {
    x.store().put('tasks', { id: `orphan-${index}`, status: index % 2 ? 'queued' : 'running', assistantMessageId, snapshot: { kind: 'chat' } });
  }
  x.reopen();
  const tasks = x.invoke('state.get').tasks;
  assert.deepEqual(tasks.map(task => task.status), ['uncertain', 'failed', 'uncertain', 'failed']);
  assert.equal(x.calls.length, 0);
  await x.idle();
});

test('restored interrupted tasks become terminal without sending any upstream requests', async t => {
  let x;
  x = setup(t, {}, { backupData: async () => ({ saved: true }), restoreData: async () => {
    const store = x.store();
    store.transaction(() => {
      for (const [taskId, status] of [['restored-running', 'running'], ['restored-queued', 'queued']]) {
        store.put('tasks', { id: taskId, assistantMessageId: `reply-${taskId}`, status, updatedAt: '2026-01-01T00:00:00.000Z' });
        store.put('messages', { id: `reply-${taskId}`, content: 'partial', status });
      }
    });
    return { restored: true, recoveryDirectory: 'recovery-point' };
  } });
  assert.equal((await x.invoke('settings.restore')).restored, true);
  const state = x.invoke('state.get');
  assert.equal(state.tasks.find(task => task.id === 'restored-running').status, 'uncertain');
  assert.equal(state.tasks.find(task => task.id === 'restored-queued').status, 'failed');
  assert.equal(state.messages.find(message => message.id === 'reply-restored-running').content, 'partial');
  assert.equal(state.messages.find(message => message.id === 'reply-restored-running').status, 'uncertain');
  await x.idle();
  assert.equal(x.calls.length, 0);
  assert.equal((await x.invoke('settings.backup')).saved, true);
});

test('startup and restore park interrupted batch runs and fail in-flight output saves without touching terminal ones', async t => {
  let x;
  const seedInterrupted = store => store.transaction(() => {
    for (const [id, status] of [['run-running', 'running'], ['run-pausing', 'pausing'], ['run-paused', 'paused'], ['run-completed', 'completed']]) {
      store.put('batchRuns', { id, projectId: 'project', planVersion: 1, status, ...(status === 'paused' ? { pauseReason: 'user' } : {}) });
    }
    for (const [id, saveStatus] of [['out-saving', 'saving'], ['out-pending', 'pending'], ['out-saved', 'saved'], ['out-failed', 'failed']]) {
      store.put('batchOutputs', { id, runId: 'run-running', itemId: id, saveStatus });
    }
  });
  x = setup(t, {}, { restoreData: async () => {
    // The restored snapshot itself carries in-flight batch state, as a backup taken
    // mid-run by a previous session would.
    seedInterrupted(x.store());
    return { restored: true, recoveryDirectory: 'recovery-point' };
  } });
  seedInterrupted(x.store());
  x.reopen();
  let runs = Object.fromEntries(x.store().list('batchRuns').map(run => [run.id, run]));
  assert.equal(runs['run-running'].status, 'paused');
  assert.equal(runs['run-running'].pauseReason, 'interrupted');
  assert.ok(Number.isFinite(Date.parse(runs['run-running'].interruptedAt)));
  assert.equal(runs['run-pausing'].status, 'paused');
  assert.equal(runs['run-pausing'].pauseReason, 'interrupted');
  assert.equal(runs['run-paused'].status, 'paused');
  assert.equal(runs['run-paused'].pauseReason, 'user', 'an already paused run keeps its own reason');
  assert.equal(runs['run-paused'].interruptedAt, undefined);
  assert.equal(runs['run-completed'].status, 'completed');
  const outputs = Object.fromEntries(x.store().list('batchOutputs').map(output => [output.id, output]));
  assert.equal(outputs['out-saving'].saveStatus, 'failed');
  assert.equal(outputs['out-saving'].saveError, '应用在保存期间退出。');
  for (const [id, saveStatus] of [['out-pending', 'pending'], ['out-saved', 'saved'], ['out-failed', 'failed']]) {
    assert.equal(outputs[id].saveStatus, saveStatus, 'untouched output keeps its status');
    assert.equal(outputs[id].saveError, undefined);
  }
  assert.equal(x.calls.length, 0);
  // Recovery is idempotent across a second restart.
  x.reopen();
  assert.deepEqual(x.store().list('batchRuns').find(run => run.id === 'run-running').interruptedAt, runs['run-running'].interruptedAt);
  // The same recovery runs after a restore: a restored running run must not dispatch anything.
  // The live database is clean here, so the maintenance lock lets the restore through.
  assert.equal((await x.invoke('settings.restore')).restored, true);
  runs = Object.fromEntries(x.store().list('batchRuns').map(run => [run.id, run]));
  assert.equal(runs['run-running'].status, 'paused');
  assert.equal(runs['run-pausing'].status, 'paused');
  assert.equal(x.store().list('batchOutputs').find(output => output.id === 'out-saving').saveStatus, 'failed');
  await x.idle();
  assert.equal(x.calls.length, 0);
});

test('backup and restore maintenance refuse active batch runs but allow paused, completed and cancelled ones', async t => {
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const x = setup(t, {}, { backupData: async () => { began(); return new Promise(resolve => { release = resolve; }); } });
  const putRun = status => x.store().put('batchRuns', { id: 'run', projectId: 'project', planVersion: 1, status });
  for (const status of ['running', 'pausing']) {
    putRun(status);
    await assert.rejects(Promise.resolve().then(() => x.invoke('settings.backup')), /任务/);
    await assert.rejects(Promise.resolve().then(() => x.invoke('settings.restore')), /任务/);
  }
  for (const status of ['paused', 'completed', 'cancelled']) {
    putRun(status);
    const pending = x.invoke('settings.backup'); await started;
    release({ saved: true });
    assert.equal((await pending).saved, true, status);
  }
});
