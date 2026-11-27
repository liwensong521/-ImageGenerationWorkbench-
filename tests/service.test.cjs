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
