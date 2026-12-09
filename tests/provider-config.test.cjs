const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createStore } = require('../core/store.cjs');
const { createService } = require('../core/service.cjs');
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-config-'));
  const store = createStore({ directory }); const keys = new Map(); const calls = [];
  const vault = { available: () => true, has: id => keys.has(id), get: id => keys.get(id), set: (id, key) => keys.set(id, key), delete: id => keys.delete(id) };
  const adapter = { testConnection: async input => { calls.push(input); return { models: [{ modelId: 'model-a', name: 'Model A' }], message: '列表可用' }; }, chat: async input => { calls.push(input); return { text: 'ok' }; }, generate: async input => { calls.push(input); return { images: [] }; } };
  const service = createService({ store, vault, adapter });
  t.after(async () => { service.close(); await service.whenIdle(); store.close(); fs.rmSync(directory, { force: true, recursive: true }); });
  return { store, vault, keys, calls, adapter, invoke: (method, input) => service.invoke(method, input), idle: () => service.whenIdle() };
}
const provider = { id: 'p', name: 'Provider', baseUrl: 'https://api.example.com/v1', protocol: 'openai-chat', apiKey: 'test-only-key' };
const chat = { name: 'Chat', modelId: 'chat-1', kind: 'chat', protocol: 'anthropic', maxOutputTokens: 4096 };

test('draft discovery needs no name and never writes provider, models, key or tasks', async t => {
  const x = setup(t); const result = await x.invoke('provider.models', { baseUrl: provider.baseUrl, protocol: 'anthropic', apiKey: provider.apiKey });
  assert.equal(result.models[0].modelId, 'model-a'); assert.equal(x.calls[0].provider.protocol, 'anthropic');
  for (const table of ['providers', 'models', 'tasks']) assert.deepEqual(x.store.list(table), []);
  assert.equal(x.keys.size, 0);
});
test('stored key discovery requires consent for exactly the new origin', async t => {
  const x = setup(t); x.invoke('provider.save', provider);
  await x.invoke('provider.models', { id: 'p', baseUrl: provider.baseUrl, protocol: 'gemini', apiKey: '' });
  assert.equal(x.calls[0].apiKey, 'test-only-key');
  const input = { id: 'p', baseUrl: 'https://other.example.com/v1', protocol: 'gemini' };
  await assert.rejects(x.invoke('provider.models', input), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' });
  await assert.rejects(x.invoke('provider.models', { ...input, credentialTargetConfirmed: 'https://wrong.example.com' }), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' });
  assert.equal(x.calls.length, 1);
  await x.invoke('provider.models', { ...input, credentialTargetConfirmed: 'https://other.example.com' });
  assert.equal(x.calls[1].provider.baseUrl, input.baseUrl); assert.equal(x.store.get('providers', 'p').baseUrl, provider.baseUrl);
});
test('bundle persists all selected models with explicit protocols and no secrets in state', t => {
  const x = setup(t);
  const result = x.invoke('provider.saveBundle', { ...provider, models: [chat, { name: 'Image', modelId: 'image-1', kind: 'image', protocol: 'gemini', sizes: ['16:9'], qualities: ['2K'], maxImages: 1 }], removedModelIds: [] });
  assert.equal(result.id, 'p'); assert.equal(x.store.list('models').length, 2); assert.equal(x.keys.get('p'), provider.apiKey);
  assert.deepEqual(x.store.list('models').map(m => m.protocol).sort(), ['anthropic', 'gemini']);
  assert.equal(x.invoke('state.get').protocols.length, 5); assert(!JSON.stringify(x.invoke('state.get')).includes(provider.apiKey));
});
test('bundle validates every row before writing and retains old key on invalid model', t => {
  const x = setup(t); x.invoke('provider.save', provider);
  assert.throws(() => x.invoke('provider.saveBundle', { ...provider, name: 'Changed', apiKey: 'replacement', models: [chat, { ...chat, protocol: 'openai-images' }] }), /协议|能力/);
  assert.equal(x.store.get('providers', 'p').name, 'Provider'); assert.equal(x.keys.get('p'), provider.apiKey); assert.deepEqual(x.store.list('models'), []);
});
test('database write failure rolls back provider, models, and replacement credential', t => {
  const x = setup(t); x.invoke('provider.save', provider); const original = x.store.put;
  x.store.put = (table, row) => { if (table === 'models') throw new Error('injected write failure'); return original(table, row); };
  assert.throws(() => x.invoke('provider.saveBundle', { ...provider, name: 'Changed', apiKey: 'replacement', models: [chat] }), /injected write failure/);
  assert.equal(x.store.get('providers', 'p').name, 'Provider'); assert.equal(x.keys.get('p'), provider.apiKey); assert.deepEqual(x.store.list('models'), []);
});
test('legacy model protocols remain fixed when provider default changes', t => {
  const x = setup(t); const { apiKey, ...oldProvider } = provider; x.store.put('providers', { ...oldProvider, protocol: 'openai' });
  x.store.put('models', { id: 'legacy-chat', providerId: 'p', kind: 'chat', name: 'Chat', modelId: 'c' });
  x.store.put('models', { id: 'legacy-image', providerId: 'p', kind: 'image', name: 'Image', modelId: 'i', sizes: ['1024x1024'] });
  x.invoke('provider.save', { ...provider, protocol: 'gemini' });
  assert.equal(x.store.get('models', 'legacy-chat').protocol, 'openai-chat');
  assert.equal(x.store.get('models', 'legacy-image').protocol, 'openai-images');
  assert.equal(x.store.get('providers', 'p').protocol, 'gemini');
});
test('bundle preserves untouched models and requires explicit same-provider removals', t => {
  const x = setup(t); x.invoke('provider.save', provider); x.invoke('provider.save', { ...provider, id: 'q' });
  const a = x.invoke('model.save', { ...chat, providerId: 'p' }); const b = x.invoke('model.save', { ...chat, providerId: 'q' });
  x.invoke('provider.saveBundle', { ...provider, models: [] }); assert(x.store.get('models', a.id));
  assert.throws(() => x.invoke('provider.saveBundle', { ...provider, models: [{ ...b, providerId: 'p' }] }), /归属|供应商/);
  assert.throws(() => x.invoke('provider.saveBundle', { ...provider, models: [], removedModelIds: [b.id] }), /归属|供应商/);
  x.invoke('provider.saveBundle', { ...provider, models: [], removedModelIds: [a.id] }); assert.equal(x.store.get('models', a.id), null);
});
test('duplicate selected model configs are rejected without adding records', t => {
  const x = setup(t); assert.throws(() => x.invoke('provider.saveBundle', { ...provider, models: [chat, chat] }), /重复/);
  assert.equal(x.store.list('providers').length, 0); assert.equal(x.keys.size, 0);
});
test('existing duplicate model presets remain editable while new collisions are refused', t => {
  const x = setup(t); x.invoke('provider.save', provider);
  const a = x.invoke('model.save', { ...chat, providerId: 'p', name: 'Streaming preset', stream: true });
  const b = x.invoke('model.save', { ...chat, providerId: 'p', name: 'Non-stream preset', stream: false });
  x.invoke('provider.saveBundle', { ...provider, name: 'Renamed provider', models: [{ ...a, name: 'Primary' }, b] });
  assert.equal(x.store.get('providers', 'p').name, 'Renamed provider');
  assert.equal(x.store.get('models', a.id).name, 'Primary'); assert.equal(x.store.get('models', b.id).stream, false);
  assert.throws(() => x.invoke('provider.saveBundle', { ...provider, models: [a, b, chat] }), /重复/);
  const c = x.invoke('model.save', { ...chat, providerId: 'p', modelId: 'different' });
  assert.throws(() => x.invoke('provider.saveBundle', { ...provider, models: [a, b, { ...c, modelId: chat.modelId }] }), /重复/);
  x.invoke('provider.saveBundle', { ...provider, models: [b, a] });
  assert.equal(x.store.list('models').length, 3);
});
test('model validation distinguishes Gemini ratios from OpenAI pixels and validates output cap', t => {
  const x = setup(t); x.invoke('provider.save', provider);
  assert.throws(() => x.invoke('model.save', { ...chat, providerId: 'p', maxOutputTokens: 0 }), /输出|上限/);
  assert.throws(() => x.invoke('model.save', { name: 'I', modelId: 'i', kind: 'image', protocol: 'gemini', providerId: 'p', sizes: ['1024x1024'] }), /尺寸|比例/);
  assert.throws(() => x.invoke('model.save', { name: 'I', modelId: 'i', kind: 'image', protocol: 'openai-images', providerId: 'p', sizes: ['16:9'] }), /尺寸/);
});
test('nonstream truncated OpenAI reply remains in persisted task history', async t => {
  const x = setup(t);
  x.adapter.chat = require('../core/protocol-adapter.cjs').createProtocolAdapter({ request: async () => ({
    statusCode: 200, body: Buffer.from(JSON.stringify({ choices: [{ message: { content: 'paid partial test-only-key' }, finish_reason: 'length' }] })),
  }) }).chat;
  x.invoke('provider.save', provider);
  const model = x.invoke('model.save', { ...chat, providerId: 'p', protocol: 'openai-chat', stream: false });
  const conversation = x.invoke('conversation.create', {});
  const task = x.invoke('task.submit', { requestId: 'truncated', conversationId: conversation.id, providerId: 'p', modelBindingId: model.id, kind: 'chat', prompt: 'hi' });
  await x.idle();
  assert.equal(x.store.get('tasks', task.id).status, 'uncertain');
  assert.equal(x.store.list('messages').find(row => row.role === 'assistant').content, 'paid partial [密钥已隐藏]');
});
test('task snapshot captures effective model protocol despite provider defaults', async t => {
  const x = setup(t); x.invoke('provider.save', provider); const model = x.invoke('model.save', { ...chat, providerId: 'p' });
  const conversation = x.invoke('conversation.create', {});
  const task = x.invoke('task.submit', { requestId: 'first', conversationId: conversation.id, providerId: 'p', modelBindingId: model.id, kind: 'chat', prompt: 'hi' });
  await x.idle(); assert.equal(x.calls[0].model.protocol, 'anthropic'); assert.equal(task.snapshot.protocol, 'anthropic');
});
