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
    if (!elements.has(id)) elements.set(id, { value: '', innerHTML: '', textContent: '', hidden: false, disabled: false, open: true, classList: { add() {}, remove() {} }, addEventListener() {}, querySelectorAll() { return []; }, querySelector() { return null; }, focus() {}, close() { this.open = false; } });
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
  return { editor, data, $, calls, notices, confirmations, input, change, action: (action, modelKey) => editor.click({ providerAction: action, modelKey }) };
}
function modelHarness(values, modelOverride = {}) {
  const elements = new Map(), calls = [];
  const $ = id => { if (!elements.has(id)) elements.set(id, { hidden: false, value: '', listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; }, querySelector() { return null; }, querySelectorAll() { return []; } }); return elements.get(id); };
  const context = vm.createContext({ $, providerUI: null, data: { protocols }, escapeHtml, byId: (kind) => kind === 'providers' ? provider : { ...model, ...modelOverride },
    openEditor(title, markup) { $('markup').text = markup; }, saveForm: async (form, method, payload) => calls.push({ method, payload }),
    FormData: class { get(key) { return values[key] ?? ''; } has(key) { return Boolean(values[key]); } }, console });
  const source = fs.readFileSync(path.join(__dirname, '../app/renderer/renderer.js'), 'utf8');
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

// Catch accidental early persistence, unfiltered selection and guesses treated as confirmed capabilities.
test('fetch is draft-only; filtering and select-visible only select matching candidates; unknown kind blocks save', async () => {
  const h = harness({ api: async method => method === 'provider.models' ? { models: [{ modelId: 'chat-one', name: 'Chat', kind: 'chat' }, { modelId: 'mystery', name: 'Unknown' }, { modelId: 'image-one', kind: 'image', protocol: 'openai-images' }] } : {} });
  h.editor.open(); fill(h); await h.action('fetch');
  assert.deepEqual(h.calls.map(c => c.method), ['provider.models']);
  h.input('search', 'mystery'); await h.action('select-visible');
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
  assert.equal(h.editor.current().rows.length, 1); assert.equal(h.editor.current().rows[0].model.name, 'My name');
  const row = h.editor.current().rows[0]; h.change(row.key, 'selected', false);
  assert.equal(row.selected, true); assert.deepEqual([...h.editor.current().removedModelIds], []);
  await h.action('remove', row.key); assert.deepEqual([...h.editor.current().removedModelIds], ['m']);
  h.editor.close(); assert.equal(h.editor.current(), null); assert.equal(h.data.models[0].name, 'My name');
  h.editor.open('p'); assert.equal(h.editor.current().rows.length, 1); assert.equal(h.calls.some(c => c.method === 'provider.saveBundle'), false);
});

test('connection edits invalidate pending model discovery and cannot overwrite a newer list', async () => {
  const first = deferred(); let n = 0;
  const h = harness({ api: async () => ++n === 1 ? first.promise : { models: [{ modelId: 'new-model', kind: 'chat' }] } });
  h.editor.open(); fill(h); const pending = h.action('fetch'); await next();
  h.input('baseUrl', 'https://other.example/v1'); await h.action('fetch'); first.resolve({ models: [{ modelId: 'stale-model' }] }); await pending;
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
  h.editor.open('p'); h.input('baseUrl', 'https://new.example/v1'); await h.action('fetch'); await h.action('save');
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
  h.editor.open(); fill(h); await h.action('fetch'); assert.match(h.$('provider-model-list').innerHTML, /&lt;img/); assert.doesNotMatch(h.$('provider-model-list').innerHTML, /<script>|<img/);
});
