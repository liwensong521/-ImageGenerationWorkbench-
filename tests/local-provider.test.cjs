'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createProviderRequester, createPublicRequester, validateBaseUrl, validateProviderBaseUrl } = require('../core/network.cjs');
const { createProtocolAdapter } = require('../core/protocol-adapter.cjs');
const { createService } = require('../core/service.cjs');
const { createStore } = require('../core/store.cjs');
const { createVault } = require('../core/vault.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

const baseUrl = 'http://localhost:3000/v1';
const provider = { id: 'local', baseUrl, name: 'Local', protocol: 'openai-responses', localOnly: true };
const apiKey = 'fixture-only-local';
const chat = { kind: 'chat', name: 'Chat', modelId: 'model-1', protocol: 'openai-responses', stream: false };
const messages = [{ role: 'user', content: 'hi' }];
const allowLocalProviders = true;
const response = { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'ok' }] }] };

// Both transports and DNS are replaced; not even a loopback socket is opened.
function wire(replies = []) {
  const calls = [], lookups = [];
  const send = transport => (url, options, receive) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = body => {
      calls.push({ url, options, transport, body });
      const next = replies.shift() || { data: [{ id: 'model-1' }] };
      queueMicrotask(() => {
        const res = Object.assign(new EventEmitter(), { statusCode: next.statusCode || 200, headers: next.headers || {} });
        receive(res);
        res.emit('data', next.bytes || Buffer.from(JSON.stringify(next)));
        res.emit('end');
      });
    };
    return req;
  };
  const options = { allowLocalProviders, httpRequest: send('http'), httpsRequest: send('https'),
    lookup: async host => { lookups.push(host); return [{ address: '8.8.8.8', family: 4 }]; } };
  const request = createProviderRequester(options);
  return { calls, lookups, request, options, adapter: createProtocolAdapter({ allowLocalProviders, request }) };
}
function fixture(t, replies, desktop = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'local-provider-'));
  const store = createStore({ directory: path.join(root, 'data') });
  const safeStorage = { isEncryptionAvailable: () => true, encryptString: value => Buffer.from(value).reverse(),
    decryptString: bytes => Buffer.from(bytes).reverse().toString() };
  const vault = createVault({ safeStorage, directory: store.directory });
  const net = wire(replies);
  const service = createService({ store, vault, adapter: net.adapter, allowLocalProviders: desktop });
  t.after(async () => { service.close(); await service.whenIdle(); store.close(); fs.rmSync(root, { force: true, recursive: true }); });
  return { ...net, root, store, vault, invoke: (method, payload = {}) => service.invoke(method, payload), idle: () => service.whenIdle() };
}

test('HTTP requires desktop capability and explicit localOnly; public requester remains HTTPS-only', async t => {
  const x = fixture(t, [], false);
  assert.throws(() => x.invoke('provider.save', { ...provider, apiKey }), { code: 'LOCAL_PROVIDER_DISABLED' });
  assert.throws(() => validateBaseUrl(baseUrl));
  assert.throws(() => validateProviderBaseUrl({ baseUrl }, true));
  assert.throws(() => validateProviderBaseUrl({ baseUrl, localOnly: 'true' }, true));
  const target = { localBaseUrl: baseUrl, url: baseUrl + '/models' };
  await assert.rejects(createPublicRequester(x.options)(target));
  await assert.rejects(x.request({ url: target.url }));
  await assert.rejects(createProtocolAdapter({ request: x.request }).testConnection({ provider, apiKey }));
  assert.equal(x.calls.length, 0);
  assert.equal(x.lookups.length, 0);
});

test('only literal localhost and 127.0.0.1 with a valid explicit port and plain path are eligible', () => {
  const check = baseUrl => validateProviderBaseUrl({ baseUrl, localOnly: true }, true);
  assert.equal(check('HTTP://LOCALHOST:3000/v1/'), baseUrl);
  assert.equal(check('http://127.0.0.1:65535/proxy/v1/'), 'http://127.0.0.1:65535/proxy/v1');
  for (const host of ['127.1', '127.0.0.2', '127.000.0.1', '0x7f000001', '2130706433', '0177.0.0.1', '[::1]', '[::ffff:127.0.0.1]',
    'localhost.', 'x.localhost', 'localhost.example.com', 'localhost@127.0.0.1', 'user:pass@localhost', '@localhost', 'local%68ost',
    '127。0。0。1', '192.168.1.2', '10.0.0.1', '169.254.169.254', '0.0.0.0', 'example.com']) {
    assert.throws(() => check('http://' + host + ':3000/v1'), { code: 'INVALID_LOCAL_URL' }, host);
  }
  for (const invalid of ['https://localhost:3000/v1', 'http://localhost/v1', 'http://localhost:0', 'http://localhost:65536',
    baseUrl + '?', baseUrl + '#', baseUrl + '?key=anything', baseUrl + '/..', baseUrl + '/%2e%2e', baseUrl + '\\x', baseUrl + '/x\r\n']) {
    assert.throws(() => check(invalid), { code: 'INVALID_LOCAL_URL' }, invalid);
  }
});

test('discovery, save, connection test and Responses task use the pinned service with no DNS or credential echo', async t => {
  const x = fixture(t, [{ data: [{ id: 'first' }], has_more: true, last_id: 'next/1' }, { data: [{ id: 'second' }] }, { data: [] }, response]);
  const found = await x.invoke('provider.models', { ...provider, apiKey });
  assert.deepEqual(found.models.map(m => m.modelId), ['first', 'second']);
  assert.equal(x.store.list('providers').length, 0);
  assert.equal(x.vault.has(provider.id), false);
  const saved = x.invoke('provider.saveBundle', { ...provider, apiKey, models: [chat] });
  assert.equal(saved.localOnly, true);
  await x.invoke('provider.test', { id: saved.id });
  const conversation = x.invoke('conversation.create');
  const task = x.invoke('task.submit', { requestId: 'local-1', conversationId: conversation.id, providerId: saved.id,
    modelBindingId: x.store.list('models')[0].id, kind: 'chat', prompt: 'hi' });
  await x.idle();
  assert.equal(x.store.get('tasks', task.id).status, 'succeeded');
  assert.equal(x.store.get('tasks', task.id).snapshot.localOnly, true);
  assert.equal(JSON.stringify(x.invoke('state.get')).includes(apiKey), false);
  assert.deepEqual(x.lookups, []);
  assert.deepEqual(x.calls.map(c => c.url.pathname + c.url.search), ['/v1/models', '/v1/models?after=next%2F1', '/v1/models', '/v1/responses']);
  for (const { url, options, transport } of x.calls) {
    assert.equal(transport, 'http');
    assert.equal(url.host, '127.0.0.1:3000');
    assert.equal(options.headers.Host, 'localhost:3000');
    assert.equal(options.headers.Authorization, 'Bearer ' + apiKey);
    assert.equal(options.agent, false);
  }
  assert.equal(JSON.parse(x.calls.at(-1).body).model, 'model-1');
});

test('local scopes reject changed targets, paths and redirects without sending a second request', async () => {
  const x = wire([{ statusCode: 307, headers: { location: 'https://elsewhere.example.com' } }]);
  for (const url of ['http://localhost:3001/v1/models', 'http://localhost:3000/v10/models', 'http://127.1:3000/v1/models',
    'http://localhost:3000/v1/../other', 'http://10.1.1.1:3000/v1/models', 'https://example.com/v1']) {
    await assert.rejects(x.request({ localBaseUrl: baseUrl, url }), { code: 'INVALID_LOCAL_URL' });
  }
  await assert.rejects(x.request({ localBaseUrl: baseUrl, url: baseUrl + '/responses', method: 'POST' }), { code: 'REDIRECT_BLOCKED', uncertain: true });
  assert.equal(x.calls.length, 1);
  assert.deepEqual(x.lookups, []);
});

test('Chat Completions and Images route locally; returned URLs never inherit that permission or key', async () => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/wAAAABJRU5ErkJggg==', 'base64');
  const x = wire([{ choices: [{ message: { content: 'hello' }, finish_reason: 'stop' }] }, { data: [{ url: baseUrl + '/untrusted' }] },
    { data: [{ url: 'https://cdn.example.com/p.png?sig=signed' }] }, { bytes: png }]);
  const local = { ...provider, baseUrl: 'http://127.0.0.1:3000/v1' };
  const result = await x.adapter.chat({ provider: local, apiKey, messages, model: { ...chat, protocol: 'openai-chat' } });
  assert.equal(result.text, 'hello');
  const input = { provider, apiKey, prompt: 'mock', model: { kind: 'image', modelId: 'img', protocol: 'openai-images' } };
  await assert.rejects(x.adapter.generate(input), { code: 'IMAGE_DOWNLOAD_FAILED' });
  assert.equal((await x.adapter.generate(input)).images.length, 1);
  assert.deepEqual(x.calls.map(c => c.url.pathname), ['/v1/chat/completions', '/v1/images/generations', '/v1/images/generations', '/p.png']);
  assert.deepEqual(x.lookups, ['cdn.example.com']);
  assert.equal(x.calls.at(-1).transport, 'https');
  assert.equal(x.calls.at(-1).options.headers.Authorization, undefined);
});

test('a stored key cannot cross modes, paths, ports, stale ids or encrypted credential scopes', async t => {
  const x = fixture(t);
  const remote = { ...provider, localOnly: false, baseUrl: 'https://api.example.com/v1' };
  x.invoke('provider.save', { ...remote, apiKey: 'fixture-remote' });
  assert.throws(() => x.vault.get(provider.id, baseUrl));
  const blocked = async input => {
    const payload = { ...input, credentialTargetConfirmed: new URL(input.baseUrl).origin };
    assert.throws(() => x.invoke('provider.saveBundle', payload), { code: 'LOCAL_KEY_REQUIRED' });
    await assert.rejects(x.invoke('provider.models', payload), { code: 'LOCAL_KEY_REQUIRED' });
  };
  await blocked(provider);
  x.invoke('provider.save', { ...provider, apiKey });
  assert.throws(() => x.vault.get(provider.id));
  assert.throws(() => x.vault.get(provider.id, baseUrl + '/other'));
  await blocked(remote);
  await blocked({ ...provider, baseUrl: baseUrl + '/other' });
  await blocked({ ...provider, baseUrl: 'http://localhost:3001/v1' });
  assert.equal(x.invoke('provider.save', { ...provider, enabled: false }).enabled, false);
  x.invoke('provider.save', provider);
  x.store.delete('providers', provider.id);
  await blocked(provider);
  assert.equal(x.calls.length, 0);
});

test('restore keeps historical localhost tasks but deauthorizes local providers even on the same machine', async t => {
  const x = fixture(t, [response]);
  x.invoke('provider.saveBundle', { ...provider, apiKey, models: [chat] });
  const task = x.invoke('task.submit', { requestId: 'backup-1', conversationId: x.invoke('conversation.create').id,
    providerId: provider.id, modelBindingId: x.store.list('models')[0].id, kind: 'chat', prompt: 'hi' });
  await x.idle();
  const destination = path.join(x.root, 'backup');
  await createBackup({ store: x.store, destination });
  await restoreBackup({ store: x.store, source: destination });
  const restored = x.invoke('state.get').providers[0];
  assert.equal(restored.hasKey, false);
  assert.equal(restored.enabled, false);
  assert.equal(x.store.get('tasks', task.id).snapshot.baseUrl, baseUrl);
  await assert.rejects(x.invoke('provider.test', { id: provider.id }), { code: 'LOCAL_KEY_REQUIRED' });
  await assert.rejects(x.invoke('provider.models', provider), { code: 'LOCAL_KEY_REQUIRED' });
  assert.throws(() => x.invoke('provider.save', provider), { code: 'LOCAL_KEY_REQUIRED' });
  assert.equal(x.calls.length, 1);
  x.invoke('provider.save', { ...provider, apiKey: 'fixture-local-replacement' });
  await x.invoke('provider.test', { id: provider.id });
  assert.equal(x.calls.at(-1).options.headers.Authorization, 'Bearer fixture-local-replacement');
});

test('a queued request is not sent to a stale local endpoint after reconfiguration', async t => {
  const x = fixture(t);
  x.invoke('provider.saveBundle', { ...provider, apiKey, models: [chat] });
  const task = x.invoke('task.submit', { requestId: 'queued-1', conversationId: x.invoke('conversation.create').id,
    providerId: provider.id, modelBindingId: x.store.list('models')[0].id, kind: 'chat', prompt: 'hi' });
  x.invoke('provider.save', { ...provider, apiKey: 'new-fixture', baseUrl: 'http://localhost:8080/v1' });
  await x.idle();
  assert.equal(x.store.get('tasks', task.id).status, 'failed');
  assert.equal(x.calls.length, 0);
});
