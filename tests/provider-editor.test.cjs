'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const file = path.join(__dirname, '../app/renderer/provider-editor.js');
const protocols = [
  { id: 'openai-chat', label: 'OpenAI Chat Completions', kinds: ['chat'], baseExample: 'https://api.openai.com/v1', help: 'OpenAI 基础地址' },
  { id: 'openai-responses', label: 'OpenAI Responses', kinds: ['chat'], baseExample: 'https://api.openai.com/v1', help: 'Responses 基础地址' },
  { id: 'anthropic', label: 'Anthropic Messages', kinds: ['chat'], baseExample: 'https://api.anthropic.com/v1', help: 'Anthropic 基础地址' },
  { id: 'gemini', label: 'Gemini API', kinds: ['chat', 'image'], baseExample: 'https://generativelanguage.googleapis.com/v1beta', help: 'Gemini 基础地址' },
  { id: 'openai-images', label: 'OpenAI Images', kinds: ['image'], baseExample: 'https://api.openai.com/v1', help: '图片基础地址' },
];
const provider = { id: 'p', name: 'Saved provider', baseUrl: 'https://old.example/v1', protocol: 'openai-chat', hasKey: true, enabled: true };
const model = { id: 'm', providerId: 'p', name: 'My name', modelId: 'chat-one', protocol: 'openai-responses', kind: 'chat', vision: true, stream: true, enabled: true, sizes: [], qualities: [], maxImages: 1 };
const escapeHtml = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function harness(options = {}) {
  const elements = new Map(), calls = [], notices = [], confirmations = [];
  const $ = id => {
    if (!elements.has(id)) elements.set(id, { value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, open: true, classList: { add() {}, remove() {} }, addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; }, focus() {}, showModal() { this.open = true; }, close() { this.open = false; } });
    return elements.get(id);
  };
  const context = vm.createContext({ URL, console });
  if (fs.existsSync(file)) vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  assert.equal(typeof context.createProviderEditor, 'function', 'provider editor must expose the real draft controller');
  const data = { protocols, providers: [provider], models: [model], ...options.data };
  const editor = context.createProviderEditor({ $, data, escapeHtml, openEditor(title, content) { $('editor-title').textContent = title; $('editor-content').innerHTML = content; },
    api: async (method, payload) => { calls.push({ method, payload: JSON.parse(JSON.stringify(payload)) }); return options.api?.(method, payload) ?? {}; },
    refresh: options.refresh || (async () => {}), toast: text => notices.push(text),
    confirmAction: async (title, text) => { confirmations.push({ title, text }); return options.confirm ? options.confirm(title, text) : true; },
  });
  const input = (field, value) => editor.input({ dataset: { providerField: field }, value, checked: value, type: typeof value === 'boolean' ? 'checkbox' : 'text' });
  const change = (key, field, value) => editor.input({ dataset: { modelKey: key, modelField: field }, value, checked: value, type: typeof value === 'boolean' ? 'checkbox' : 'text' });
  return { context, editor, data, $, calls, notices, confirmations, input, change, action: (action, modelKey) => editor.click({ providerAction: action, modelKey }) };
}
function modelHarness(values, modelOverride = {}) {
  const elements = new Map(), calls = [];
  const $ = id => { if (!elements.has(id)) elements.set(id, { hidden: false, value: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector() { return null; }, querySelectorAll() { return []; } }); return elements.get(id); };
  const context = vm.createContext({ $, providerUI: null, data: { protocols }, escapeHtml, byId: (kind) => kind === 'providers' ? provider : { ...model, ...modelOverride },
    openEditor(title, markup) { $('markup').text = markup; }, saveForm: async (form, method, payload) => calls.push({ method, payload }),
    FormData: class {
      get(key) { return values[key] ?? ''; }
      getAll(key) { return [values[key]].flat().filter(value => value !== undefined); }
      has(key) { return Boolean(values[key]); }
    }, console });
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer/renderer.js'), 'utf8');
  vm.runInContext(fs.readFileSync(file, 'utf8'), context);
  vm.runInContext(source.slice(source.indexOf('function modelEditor('), source.indexOf('async function saveForm(')), context);
  context.modelEditor('p', 'm');
  return { $, calls, submit: () => $('model-form').listeners.submit({ preventDefault() {}, currentTarget: $('model-form') }) };
}

test('standalone editor sends explicit Anthropic protocol and output limit instead of losing protocol on save', async () => {
  const h = modelHarness({ name: 'Claude', modelId: 'claude', kind: 'chat', protocol: 'anthropic', maxOutputTokens: '8192', enabled: true }, { protocol: 'anthropic', maxOutputTokens: 8192 });
  await h.submit(); assert.equal(h.calls[0].payload.protocol, 'anthropic'); assert.equal(h.calls[0].payload.maxOutputTokens, 8192); assert.match(h.$('markup').text, /maxOutputTokens/);
});

test('standalone native image editor preserves ratios, resolution and single-image limit', async () => {
  const h = modelHarness({ name: 'Gemini image', modelId: 'native-image', kind: 'image', protocol: 'gemini', sizes: '1:1, 16:9', qualities: '1K, 4K', maxImages: '1', enabled: true }, { protocol: 'gemini', kind: 'image', sizes: ['1:1', '16:9'], qualities: ['1K', '4K'], maxImages: 1 });
  await h.submit(); assert.equal(h.calls[0].payload.protocol, 'gemini'); assert.equal(h.calls[0].payload.sizes.join(','), '1:1,16:9'); assert.match(h.$('markup').text, /宽高比/);
});

const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const next = () => new Promise(r => setImmediate(r));
function fill(h) { h.input('name', 'Draft provider'); h.input('baseUrl', 'https://new.example/v1'); h.input('apiKey', 'temporary-test-key'); }

test('the local setup hint matches the desktop validator, not a normalized or partial hostname', () => {
  const { validateProviderBaseUrl } = require('../core/network.cjs');
  const { isLocalProviderAddress } = harness().context;
  const local = 'http://localhost:3000/v1';
  for (const raw of [local, ' HTTP://LOCALHOST:3000/v1/ ', 'http://127.0.0.1:65535/proxy/v1/', 'http://localhost:80',
    'https://localhost:3000/v1', 'http://localhost/v1', 'http://localhost:0', 'http://localhost:65536',
    local + '/..', local + '/%2e%2e', local + '?', local + '#', local + '?key=anything', local + '/x'.repeat(1024),
    ...['127.1', '127.0.0.2', '127.000.0.1', '0x7f000001', '2130706433', '[::1]', 'localhost.', 'x.localhost',
      'localhost.example.com', 'localhost@127.0.0.1', 'user:pass@localhost', 'local%68ost', '127。0。0。1',
      '192.168.1.2', '10.0.0.1', '169.254.169.254', '0.0.0.0', 'example.com'].map(h => 'http://' + h + ':3000/v1')]) {
    let accepted = false;
    try { accepted = Boolean(validateProviderBaseUrl({ localOnly: true, baseUrl: raw.trim() }, true)); }
    catch (error) { assert.equal(error.code, 'INVALID_LOCAL_URL'); }
    assert.equal(isLocalProviderAddress(raw), accepted, raw);
  }
});

test('both actions stop before IPC for a pasted local address and preserve non-secret drafts across opt-in', async () => {
  const h = harness();
  h.editor.open(); fill(h);
  await h.action('manual');
  const row = h.editor.current().rows[0];
  h.change(row.key, 'name', 'Manual text');
  h.input('baseUrl', 'http://localhost:3000/v1');
  assert.match(h.$('provider-base-help').textContent, /检测到本机地址/);
  assert.match(h.$('provider-local-help').textContent, /将清空/);
  for (const action of ['fetch', 'save']) {
    await h.action(action);
    assert.match(h.$('provider-error').textContent, /勾选「连接本机供应商/);
    assert.equal(h.editor.current().connection.localOnly, undefined);
    assert.equal(h.editor.current().picker, undefined);
  }
  h.input('localOnly', true);
  assert.equal(h.$('provider-error').hidden, true);
  assert.equal(h.editor.current().connection.apiKey, '');
  assert.equal(h.editor.current().connection.name, 'Draft provider');
  assert.equal(h.editor.current().rows[0].model.name, 'Manual text');
  assert.equal(h.calls.length, 0);
});

test('checkbox-first flow requires a valid address and never submits to LAN or reuses a different local key', async () => {
  const h = harness();
  h.editor.open();
  h.input('name', 'Desktop');
  h.input('localOnly', true);
  for (const address of ['https://public.example/v1', 'http://192.168.0.2:3000/v1', 'http://localhost:3000/v1?key=x']) {
    h.input('baseUrl', address);
    await h.action('fetch'); await h.action('save');
    assert.match(h.$('provider-error').textContent, /本机 HTTP 地址/);
  }
  h.input('baseUrl', 'http://127.0.0.1:3000/v1');
  h.input('apiKey', 'temporary-test-key');
  h.input('baseUrl', 'http://127.0.0.1:3001/v1');
  await h.action('save');
  assert.equal(h.calls.length, 0);
  h.input('apiKey', 'new-temporary-test-key');
  await h.action('save');
  assert.equal(h.calls[0].payload.localOnly, true);
  assert.equal(h.calls[0].payload.baseUrl, 'http://127.0.0.1:3001/v1');
});

test('local provider is opt-in and discovery and save use its explicit scope', async () => {
  const h = harness({ api: async method => method === 'provider.models' ? { models: [] } : {} });
  h.editor.open();
  assert.match(h.$('editor-content').innerHTML, /连接本机供应商/);
  assert.equal(h.editor.current().connection.localOnly, undefined);
  h.input('name', '本机模型');
  h.input('baseUrl', 'http://localhost:3000/v1');
  h.input('apiKey', 'old-synthetic-draft');
  h.input('localOnly', true);
  assert.equal(h.editor.current().connection.apiKey, '');
  await h.action('fetch');
  assert.equal(h.calls.length, 0);
  h.input('protocol', 'openai-responses');
  h.input('apiKey', 'new-local-fixture-key');
  await h.action('fetch');
  assert.deepEqual(h.calls[0].payload, { baseUrl:'http://localhost:3000/v1', protocol:'openai-responses', localOnly:true, apiKey:'new-local-fixture-key' });
  await h.action('picker-cancel');
  await h.action('save');
  assert.equal(h.calls[1].method, 'provider.saveBundle');
  assert.equal(h.calls[1].payload.localOnly, true);
  assert.equal(h.confirmations.length, 0);
});

test('changing a local target or crossing from public to local cannot reuse a saved key', async () => {
  const h = harness();
  h.editor.open('p');
  h.input('localOnly', true);
  h.input('baseUrl', 'http://localhost:3000/v1');
  await h.action('fetch');
  await h.action('save');
  assert.equal(h.calls.length, 0);
  assert.match(h.$('provider-error').textContent, /当前服务的密钥/);
  const b = harness({ data: { providers:[{...provider, baseUrl:'http://localhost:3000/v1', localOnly:true}] } });
  b.editor.open('p');
  assert.equal(b.editor.current().connection.localOnly, true);
  b.input('apiKey', 'fixture-key');
  b.input('baseUrl', 'http://localhost:3000/v2');
  assert.equal(b.editor.current().connection.apiKey, '');
  await b.action('fetch');
  assert.equal(b.calls.length, 0);
});

// Catch accidental early persistence, unfiltered selection and guesses treated as confirmed capabilities.
test('fetch is draft-only; filtering and select-visible only select matching candidates; unknown kind blocks save', async () => {
  const h = harness({ api: async method => method === 'provider.models' ? { models: [{ modelId: 'chat-one', name: 'Chat', kind: 'chat' }, { modelId: 'mystery', name: 'Unknown' }, { modelId: 'image-one', kind: 'image', protocol: 'openai-images' }] } : {} });
  h.editor.open(); fill(h); await h.action('fetch');
  assert.deepEqual(h.calls.map(c => c.method), ['provider.models']);
  assert.equal(h.editor.current().rows.length, 0);
  assert.equal(h.$('provider-picker-apply').disabled, true);
  h.input('pickerSearch', 'mystery'); await h.action('picker-all');
  assert.equal(h.editor.current().rows.length, 0);
  await h.action('picker-apply');
  assert.equal(h.editor.current().rows.length, 1);
  assert.equal(h.editor.current().rows.filter(r => r.selected).length, 1);
  assert.equal(h.editor.current().rows.find(r => r.selected).model.modelId, 'mystery');
  await h.action('save'); assert.equal(h.calls.some(c => c.method === 'provider.saveBundle'), false);
  assert.match(h.$('provider-error').textContent, /用途|待确认/);
  const key = h.editor.current().rows.find(r => r.selected).key;
  h.change(key, 'kind', 'chat'); await h.action('save');
  const saved = h.calls.find(c => c.method === 'provider.saveBundle').payload;
  assert.equal(saved.models.length, 1); assert.equal(saved.models[0].modelId, 'mystery'); assert.equal(saved.models[0].protocol, 'openai-chat');
});

test('refresh preserves existing custom configuration and missing upstream models, removal is explicit and cancel discards', async () => {
  const h = harness({ api: async () => ({ models: [{ modelId: 'chat-one', name: 'Remote changed', kind: 'chat', protocol: 'openai-responses' }] }) });
  h.editor.open('p'); await h.action('fetch');
  assert.match(h.$('provider-picker-list').innerHTML, /已在列表/);
  await h.action('picker-all'); assert.equal(h.$('provider-picker-apply').disabled, true);
  await h.action('picker-cancel');
  assert.equal(h.editor.current().rows.length, 1); assert.equal(h.editor.current().rows[0].model.name, 'My name');
  const row = h.editor.current().rows[0]; h.change(row.key, 'selected', false);
  assert.equal(row.selected, true); assert.deepEqual([...h.editor.current().removedModelIds], []);
  await h.action('remove', row.key); assert.deepEqual([...h.editor.current().removedModelIds], ['m']);
  h.editor.close(); assert.equal(h.editor.current(), null); assert.equal(h.data.models[0].name, 'My name');
  h.editor.open('p'); assert.equal(h.editor.current().rows.length, 1); assert.equal(h.calls.some(c => c.method === 'provider.saveBundle'), false);
});

test('catalog rematch after a URL change is opt-in and preserves custom name, capabilities and effort', async () => {
  const chat = { ...protocols[0], manualReasoningLevels: ['low', 'high'] };
  const h = harness({ data: { protocols: [chat] }, api: async (method, payload) => method === 'provider.models' ?
    { models: [{ modelId: 'chat-one', kind: 'chat', name: payload.baseUrl }] } : {} });
  h.editor.open(); fill(h); await h.action('fetch'); await h.action('picker-all'); await h.action('picker-apply');
  const key = h.editor.current().rows[0].key;
  await h.action('configure', key); h.change(key, 'name', '我的模型'); h.change(key, 'vision', true);
  h.editor.input({ dataset: { modelKey: key, modelField: 'reasoningEfforts' }, value: 'low', checked: false });
  h.change(key, 'reasoningEffort', 'high'); await h.action('collapse');
  h.input('baseUrl', 'https://other.example/v1'); await h.action('fetch');
  assert.match(h.$('provider-picker-list').innerHTML, /重新核对|重新匹配/);
  assert.equal(h.$('provider-picker-apply').disabled, true);
  await h.action('picker-all'); await h.action('picker-cancel');
  assert.match(h.$('provider-model-list').innerHTML, /失效/);
  await h.action('fetch');
  const pick = h.editor.current().picker.rows[0];
  h.editor.input({ dataset: { providerField: 'pickerChoice', modelKey: pick.key }, checked: true });
  await h.action('picker-apply');
  assert.doesNotMatch(h.$('provider-model-list').innerHTML, /失效/);
  assert.match(h.$('provider-fetch-notice').textContent, /未验证|不代表/);
  assert.equal(h.calls.every(c => c.method === 'provider.models'), true);
  await h.action('save');
  const saved = h.calls.at(-1).payload;
  assert.equal(saved.baseUrl, 'https://other.example/v1'); assert.equal(saved.models.length, 1);
  assert.equal(saved.models[0].name, '我的模型'); assert.equal(saved.models[0].vision, true);
  assert.deepEqual(saved.models[0].reasoningEfforts, ['high']); assert.equal(saved.models[0].reasoningEffort, 'high');
  assert.equal(h.confirmations.length, 0);
});

test('catalog rematch cannot clear a different kind or protocol; stale choices need consent to save manually', async () => {
  let allow = false;
  const h = harness({ confirm: () => allow, api: async (method, payload) => method === 'provider.models' ?
    { models: payload.baseUrl.includes('other') ? [
      { modelId: 'dual', kind: 'image', protocol: 'gemini' }, { modelId: 'dual', kind: 'chat', protocol: 'openai-chat' },
    ] : [{ modelId: 'dual', kind: 'chat', protocol: 'gemini' }] } : {} });
  h.editor.open(); fill(h); await h.action('fetch'); await h.action('picker-all'); await h.action('picker-apply');
  h.input('baseUrl', 'https://other.example/v1'); await h.action('fetch');
  await h.action('picker-all'); await h.action('picker-apply');
  assert.match(h.$('provider-model-list').innerHTML, /失效/);
  await h.action('save');
  assert.equal(h.calls.some(c => c.method === 'provider.saveBundle'), false);
  assert.match(h.confirmations.at(-1).text, /手动/);
  allow = true; await h.action('save');
  const saved = h.calls.at(-1).payload.models;
  assert.deepEqual(saved.map(m => [m.kind, m.protocol]), [['chat', 'gemini'], ['image', 'gemini'], ['chat', 'openai-chat']]);
});

test('connection edits invalidate pending model discovery and cannot overwrite a newer list', async () => {
  const first = deferred(); let n = 0;
  const h = harness({ api: async () => ++n === 1 ? first.promise : { models: [{ modelId: 'new-model', kind: 'chat' }] } });
  h.editor.open(); fill(h); const pending = h.action('fetch'); await next();
  h.input('baseUrl', 'https://other.example/v1'); await h.action('fetch'); first.resolve({ models: [{ modelId: 'stale-model' }] }); await pending;
  assert.equal(h.editor.current().rows.length, 0);
  await h.action('picker-all'); await h.action('picker-apply');
  assert.deepEqual(h.editor.current().rows.map(r => r.model.modelId).join(','), 'new-model');
  assert.equal(h.editor.current().fetching, false);
});

test('closing while discovery is pending discards response even after reopening', async () => {
  const pending = deferred(); const h = harness({ api: async () => pending.promise });
  h.editor.open(); fill(h); const fetch = h.action('fetch'); h.editor.close(); h.editor.open(); pending.resolve({ models: [{ modelId: 'late' }] }); await fetch;
  assert.equal(h.editor.current().rows.length, 0);
});

test('saved credential crossing origin retries only after explicit target confirmation', async () => {
  const h = harness({ api: async (method, payload) => { if (!payload.credentialTargetConfirmed) throw Object.assign(Error('Confirm target'), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' }); return { models: [] }; } });
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); await h.action('fetch');
  assert.equal(h.confirmations.length, 1); assert.match(h.confirmations[0].text, /https:\/\/new.example/);
  assert.equal(h.calls[1].payload.credentialTargetConfirmed, 'https://new.example'); assert.equal(h.calls[1].payload.apiKey, undefined);
});

test('saving a changed origin also requires credential confirmation and fetch approval can be reused', async () => {
  const h = harness({ api: async (method, payload) => { if (!payload.credentialTargetConfirmed) throw Object.assign(Error('Confirm target'), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' }); return { models: [] }; } });
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); await h.action('save');
  assert.equal(h.calls.length, 2); assert.equal(h.calls[1].method, 'provider.saveBundle'); assert.equal(h.calls[1].payload.credentialTargetConfirmed, 'https://new.example'); assert.equal(h.editor.current(), null);
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); await h.action('fetch'); await h.action('picker-cancel'); await h.action('save');
  assert.equal(h.confirmations.length, 2); assert.equal(h.calls.at(-1).payload.credentialTargetConfirmed, 'https://new.example');
});

test('declining save credential confirmation preserves edits and resets saving state', async () => {
  const h = harness({ confirm: async () => false, api: async () => { throw Object.assign(Error('Confirm target'), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' }); } });
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); await h.action('save');
  assert.equal(h.calls.length, 1); assert.equal(h.editor.current().saving, false); assert.equal(h.editor.current().connection.baseUrl, 'https://new.example/v1'); assert.equal(h.confirmations.length, 1);
});

test('declining credential confirmation makes no retry and keeps drafts', async () => {
  const h = harness({ confirm: async () => false, api: async () => { throw Object.assign(Error('Confirm'), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' }); } });
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); await h.action('fetch');
  assert.equal(h.calls.length, 1); assert.equal(h.editor.current().connection.baseUrl, 'https://new.example/v1');
});

test('credential confirmation is discarded if the target changes while awaiting the answer', async () => {
  const confirmation = deferred(); const h = harness({ confirm: async () => confirmation.promise, api: async () => { throw Object.assign(Error('Confirm'), { code: 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED' }); } });
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); const fetch = h.action('fetch'); await next();
  h.input('baseUrl', 'https://changed.example/v1'); confirmation.resolve(true); await fetch; assert.equal(h.calls.length, 1);
});

test('save errors preserve selected model edits and entered key, retry uses one bundle', async () => {
  let fail = true; const h = harness({ api: async method => { if (method === 'provider.saveBundle' && fail) throw Error('storage unavailable'); return {}; } });
  h.editor.open(); fill(h); await h.action('manual'); const row = h.editor.current().rows[0];
  h.change(row.key, 'name', 'Custom'); h.change(row.key, 'modelId', 'custom'); h.change(row.key, 'kind', 'chat');
  await h.action('save'); assert.equal(h.editor.current().connection.apiKey, 'temporary-test-key'); assert.equal(row.model.name, 'Custom'); assert.match(h.$('provider-error').textContent, /storage unavailable/);
  fail = false; await h.action('save'); assert.equal(h.calls.filter(c => c.method === 'provider.saveBundle').length, 2); assert.equal(h.editor.current(), null);
});

test('Gemini image defaults never leak pixel sizes or OpenAI quality; Anthropic supplies an output cap', async () => {
  const h = harness(); h.editor.open(); fill(h); await h.action('manual'); const key = h.editor.current().rows[0].key;
  h.change(key, 'name', 'Native'); h.change(key, 'modelId', 'native'); h.change(key, 'protocol', 'gemini'); h.change(key, 'kind', 'image'); await h.action('save');
  const image = h.calls[0].payload.models[0]; assert.equal(image.maxImages, 1); assert.deepEqual(image.sizes, ['1:1']); assert.deepEqual(image.qualities, ['1K', '2K', '4K']);
  h.editor.open(); fill(h); await h.action('manual'); const nextKey = h.editor.current().rows[0].key;
  h.change(nextKey, 'name', 'Claude'); h.change(nextKey, 'modelId', 'claude'); h.change(nextKey, 'protocol', 'anthropic'); h.change(nextKey, 'kind', 'chat'); await h.action('save');
  assert.equal(h.calls[1].payload.models[0].maxOutputTokens, 4096);
});

test('changing provider default leaves saved model protocol pinned and custom endpoint untouched', () => {
  const h = harness(); h.editor.open('p'); h.input('protocol', 'anthropic');
  assert.equal(h.editor.current().connection.baseUrl, 'https://old.example/v1'); assert.equal(h.editor.current().rows[0].model.protocol, 'openai-responses');
});

test('remote content is escaped in list and configuration labels', async () => {
  const h = harness({ api: async () => ({ models: [{ modelId: '<script>x</script>', name: '<img src=x onerror=alert(1)>', kind: 'chat' }] }) });
  h.editor.open(); fill(h); await h.action('fetch');
  assert.match(h.$('provider-picker-list').innerHTML, /&lt;img/); assert.doesNotMatch(h.$('provider-picker-list').innerHTML, /<script>|<img/);
  await h.action('picker-all'); await h.action('picker-apply');
  assert.match(h.$('provider-model-list').innerHTML, /&lt;img/); assert.doesNotMatch(h.$('provider-model-list').innerHTML, /<script>|<img/);
});

test('Gemini discovery keeps distinct chat and image uses of one model ID', async () => {
  const common = { modelId: 'dual', protocol: 'gemini' };
  const h = harness({ data: { models: [{ ...model, ...common }] }, api: async () => ({
    models: [{ ...common, kind: 'chat' }, { ...common, kind: 'image' }, { ...common, kind: 'image' }],
  }) });
  h.editor.open('p'); await h.action('fetch');
  assert.equal(h.editor.current().picker.rows.length, 2);
  await h.action('picker-all'); await h.action('picker-apply');
  assert.equal(h.editor.current().rows.map(row => row.model.kind).join(','), 'chat,image');
  assert.equal(h.editor.current().rows[0].model.name, 'My name');
});

test('model picker: cancel, late replies and failed fetch never leak candidates or trigger save', async () => {
  const pending = deferred(); let n = 0;
  const h = harness({ api: async () => {
    if (!n++) return pending.promise;
    if (n === 2) return { models: ['candidate'] };
    throw Error('模拟获取失败');
  } });
  h.editor.open('p');
  const before = JSON.stringify(h.editor.current().rows), delayed = h.action('fetch');
  assert.equal(h.$('provider-model-picker').open, true);
  await h.action('picker-cancel'); pending.resolve({ models: ['late'] }); await delayed;
  assert.equal(h.$('provider-model-picker').open, false);
  await h.action('fetch'); await h.action('picker-all'); await h.action('save');
  assert.equal(h.calls.length, 2);
  await h.action('picker-cancel');
  assert.equal(JSON.stringify(h.editor.current().rows), before);
  await h.action('fetch');
  assert.match(h.$('provider-error').textContent, /模拟获取失败/);
  assert.equal(h.editor.current().picker, null);
  assert.equal(JSON.stringify(h.editor.current().rows), before);
  assert(h.calls.every(call => call.method === 'provider.models'));
});

test('model picker merges only checked unseen IDs and preserves custom drafts across filters', async () => {
  const h = harness({ api: async () => ({ models: ['manual', 'fresh', 'fresh', 'also-fresh', 'ignored'] }) });
  h.editor.open('p');
  await h.action('manual');
  const key = h.editor.current().activeKey;
  h.change(key, 'kind', 'chat'); h.change(key, 'name', '保留自定义名称'); h.change(key, 'modelId', 'manual');
  await h.action('collapse'); await h.action('fetch');
  const picker = h.editor.current().picker;
  assert.equal(picker.rows.length, 4);
  assert.equal(picker.rows[0].present, true);
  h.input('pickerSearch', 'fresh'); await h.action('picker-all');
  h.input('pickerSearch', 'also'); await h.action('picker-clear');
  assert.equal(h.editor.current().rows.length, 2);
  await h.action('picker-apply');
  assert.equal(h.editor.current().rows.map(row => row.model.modelId).join(','), 'chat-one,manual,fresh');
  assert.equal(h.editor.current().rows[1].model.name, '保留自定义名称');
  await h.action('fetch');
  const specific = h.editor.current().picker.rows.find(row => row.model.modelId === 'ignored');
  h.editor.input({ dataset: { providerField: 'pickerChoice', modelKey: specific.key }, checked: true });
  await h.action('picker-apply');
  assert.equal(h.editor.current().rows.map(row => row.model.modelId).join(','), 'chat-one,manual,fresh,ignored');
  assert.equal(h.calls.length, 2);
});

test('supplier model effort uses explicit protocol profiles, manual fallback, and resets on model changes', async () => {
  const chat = { ...protocols[1], reasoningProfiles: [
    { models: ['chat-one'], levels: ['low', 'high'] }, { models: ['no-reasoning'], levels: [] },
  ], manualReasoningLevels: ['low', 'high', 'xhigh'] };
  const h = harness({ data: { protocols: [chat, protocols[4]], models: [{ ...model, reasoningEffort: 'high' }] } });
  h.editor.open('p'); const row = h.editor.current().rows[0];
  await h.action('configure', row.key);
  assert.match(h.$('provider-model-config').innerHTML, /value="high" selected/);
  assert.doesNotMatch(h.$('provider-model-config').innerHTML, /xhigh/);
  h.change(row.key, 'modelId', 'no-reasoning');
  assert.equal(h.$('provider-reasoning').innerHTML, '');
  assert.equal(row.model.reasoningEffort, '');
  h.change(row.key, 'modelId', 'custom');
  assert.match(h.$('provider-reasoning').innerHTML, /xhigh/);
  assert.match(h.$('provider-reasoning').innerHTML, /供应商文档/);
  h.change(row.key, 'reasoningEffort', 'xhigh');
  await h.action('collapse'); await h.action('save');
  assert.equal(h.calls[0].payload.models[0].reasoningEffort, 'xhigh');
  h.editor.open('p'); const saved = h.editor.current().rows[0];
  h.change(saved.key, 'reasoningEffort', ''); await h.action('save');
  assert.equal(h.calls[1].payload.models[0].reasoningEffort, '');
  h.editor.open('p'); const image = h.editor.current().rows[0];
  h.change(image.key, 'kind', 'image'); await h.action('save');
  assert.equal('reasoningEffort' in h.calls[2].payload.models[0], false);
});

test('retyping the same model ID saves the displayed choices while untouched legacy rows stay implicit', async () => {
  const legacy = { ...model, id: 'legacy', modelId: 'custom' };
  const h = harness({ data: { protocols: [effortProfile], models: [{ ...model, reasoningEfforts: ['high'], reasoningEffort: 'high' }, legacy] } });
  h.editor.open('p');
  const { key } = h.editor.current().rows[0];
  await h.action('configure', key);
  h.change(key, 'modelId', 'pinned');
  assert.equal(h.$('provider-reasoning').innerHTML, '');
  h.change(key, 'modelId', model.modelId);
  await h.action('save');
  const [changed, untouched] = h.calls[0].payload.models;
  assert.deepEqual(changed.reasoningEfforts, ['low', 'medium', 'high']);
  assert.equal(changed.reasoningEffort, '');
  assert.equal('reasoningEfforts' in untouched, false);
  assert.equal('reasoningEffort' in untouched, false);
});

const effortProfile = { ...protocols[1], reasoningProfiles: [
  { models: ['chat-one'], levels: ['low', 'medium', 'high'] },
  { models: ['pinned'], levels: [] },
], manualReasoningLevels: ['low', 'high', 'xhigh'] };

test('supplier effort checkboxes edit a local set; unchecking the default never picks another level', async () => {
  const original = { ...model, reasoningEfforts: ['low', 'high'], reasoningEffort: 'high' };
  const h = harness({ data: { protocols: [effortProfile], models: [original] } });
  h.editor.open('p');
  const { key, model: draft } = h.editor.current().rows[0];
  await h.action('configure', key);
  const form = h.$('provider-model-config').innerHTML;
  assert.match(form, /<fieldset[^>]*>[\s\S]*<legend>思考程度.*多选/);
  assert.equal((form.match(/data-model-field="reasoningEfforts"/g) || []).length, 3);
  assert.match(form, /value="low" checked/);
  assert.doesNotMatch(form, /value="medium" checked/);
  assert.match(form, /value="high" selected/);
  const toggle = (value, checked) => h.editor.input({ dataset: { modelKey: key, modelField: 'reasoningEfforts' }, type: 'checkbox', value, checked });
  toggle('medium', true);
  toggle('medium', true);
  toggle('xhigh', true);
  assert.equal(draft.reasoningEfforts.join(','), 'low,medium,high');
  assert.equal(draft.reasoningEffort, 'high');
  toggle('high', false);
  h.change(key, 'reasoningEffort', 'high');
  assert.equal(draft.reasoningEffort, '');
  assert.doesNotMatch(h.$('provider-reasoning-default').innerHTML, /value="high"/);
  assert.match(h.$('provider-reasoning-default').innerHTML, /供应商默认/);
  h.change(key, 'reasoningEffort', 'medium');
  await h.action('collapse'); h.input('search', 'chat-one'); await h.action('configure', key);
  assert.match(h.$('provider-model-config').innerHTML, /value="medium" selected/);
  assert.equal(h.calls.length, 0);
  assert.deepEqual(original.reasoningEfforts, ['low', 'high']);
  assert.equal(original.reasoningEffort, 'high');
  await h.action('save');
  assert.deepEqual(h.calls.map(item => item.method), ['provider.saveBundle']);
  assert.deepEqual(h.calls[0].payload.models[0].reasoningEfforts, ['low', 'medium']);
  assert.equal(h.calls[0].payload.models[0].reasoningEffort, 'medium');
});

test('supplier effort checkboxes support provider-only and reset on a new model or image binding', async () => {
  const h = harness({ data: { protocols: [effortProfile, protocols[4]], models: [{ ...model, reasoningEffort: 'high' }] } });
  h.editor.open('p');
  const { key } = h.editor.current().rows[0];
  await h.action('configure', key);
  assert.equal((h.$('provider-model-config').innerHTML.match(/value="(low|medium|high)" checked/g) || []).length, 3);
  for (const value of ['low', 'high', 'medium']) h.editor.input({ dataset: { modelKey: key, modelField: 'reasoningEfforts' }, type: 'checkbox', value, checked: false });
  await h.action('save');
  const saved = h.calls[0].payload.models[0];
  assert.deepEqual(saved.reasoningEfforts, []);
  assert.equal(saved.reasoningEffort, '');
  h.data.models = [saved];
  h.editor.open('p');
  const row = h.editor.current().rows[0];
  await h.action('configure', row.key);
  assert.doesNotMatch(h.$('provider-model-config').innerHTML, /value="(low|medium|high)" checked/);
  h.change(row.key, 'modelId', 'custom');
  assert.match(h.$('provider-reasoning').innerHTML, /value="xhigh" checked/);
  h.change(row.key, 'kind', 'image');
  assert.doesNotMatch(h.$('provider-model-config').innerHTML, /data-model-field="reasoningEfforts?"/);
  await h.action('save');
  assert.equal('reasoningEfforts' in h.calls[1].payload.models[0], false);
  assert.equal('reasoningEffort' in h.calls[1].payload.models[0], false);
});

test('shared chat choices honor protocol and checked levels; distinguish inherit from explicit provider default', () => {
  const { providerEnabledEfforts: enabled, providerChatEffortOptions: options, providerEffortChoices: choices } = harness().context;
  const configured = { ...model, reasoningEfforts: ['high', 'low', 'xhigh'], reasoningEffort: 'high' };
  assert.equal(enabled(effortProfile, configured).join(','), 'low,high');
  assert.equal(enabled(effortProfile, { ...model, kind: 'image' }).length, 0);
  assert.equal(enabled(effortProfile, { ...model, modelId: 'pinned' }).length, 0);
  assert.equal(enabled(effortProfile, { ...model, reasoningEfforts: [] }).length, 0);
  assert.equal(enabled(effortProfile, model).length, 3);
  assert.match(options(effortProfile, configured, 'medium'), /value="inherit" selected/);
  assert.match(options(effortProfile, configured, ''), /value="" selected/);
  assert.match(options(effortProfile, configured, 'low'), /value="low" selected/);
  assert.doesNotMatch(options(effortProfile, configured), /medium|xhigh/);
  assert.doesNotMatch(options(effortProfile, model, ''), /value=""/);
  assert.match(choices(['low'], ['low']), /name="reasoningEfforts"/);
  assert.doesNotMatch(choices(['low', 'x"><img src=x>'], []), /<img/);
});
