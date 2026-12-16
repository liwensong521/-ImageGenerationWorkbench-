'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../app/renderer/provider-editor.js'), 'utf8');
function fixture() {
  const elements = new Map(), calls = [];
  const $ = id => {
    if (!elements.has(id)) elements.set(id, {
      classList: { add() {}, remove() {} }, addEventListener() {}, close() {}, showModal() {},
      querySelectorAll: () => [], querySelector: () => null, focus() { this.focused = true; },
    });
    return elements.get(id);
  };
  const create = vm.runInNewContext(source + '\ncreateProviderEditor', { URL });
  const editor = create({
    $, escapeHtml: String, openEditor: (_, body) => { $('editor-content').innerHTML = body; },
    refresh() {}, toast() {}, confirmAction: async () => true,
    data: {
      providers: [{ id: 'channel', name: 'A', hasKey: true, baseUrl: 'https://provider.invalid/v1' }],
      models: [{ id: 'saved', providerId: 'channel', modelId: 'saved-1', name: 'Saved', kind: 'chat', protocol: 'openai-chat', enabled: false }],
      protocols: [{ id: 'openai-chat', kinds: ['chat'] }, { id: 'gemini', kinds: ['chat', 'image'] }],
    },
    api: async (method, payload) => {
      calls.push({ method, payload });
      if (method === 'provider.models') return { models: [{ modelId: 'candidate', kind: 'chat' }] };
      assert.equal(method, 'provider.saveBundle');
    },
  });
  editor.open('channel');
  const action = (providerAction, modelKey) => editor.click({ providerAction, modelKey });
  const field = (providerField, value) => editor.input({ dataset: { providerField }, value });
  const edit = (modelKey, modelField, value) => editor.input({ dataset: { modelKey, modelField }, value, checked: value });
  return { $, editor, action, edit, field, calls };
}

test('provider R2: manual model keeps its scoped draft through search, return and reset', async () => {
  const { $, editor, action, edit, field, calls } = fixture();
  assert.match($('provider-model-list').innerHTML, /已停用/);
  field('search', 'not-found');
  await action('manual');
  const key = editor.current().activeKey;
  assert.equal($('provider-model-browser').hidden, true);
  assert.equal($('provider-model-config').hidden, false);
  edit(key, 'name', 'Native');
  edit(key, 'modelId', 'native-1');
  edit(key, 'protocol', 'gemini');
  edit(key, 'kind', 'image');
  assert.match($('provider-model-config').innerHTML, /max="1" readonly/);
  await action('collapse');
  assert.equal($('provider-model-config').hidden, true);
  assert.equal($('provider-model-browser').hidden, false);
  assert.match($('provider-model-list').innerHTML, /reset-filter/);
  await action('reset-filter');
  assert.equal($('provider-model-search').focused, true);
  assert.match($('provider-model-list').innerHTML, /native-1/);
  assert.match($('provider-model-count').textContent, /已选择 2/);
  assert.equal(calls.length, 0);
  await action('save');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].payload.models[1].protocol, 'gemini');
  assert.equal(calls[0].payload.models[0].enabled, false);
  assert.equal('apiKey' in calls[0].payload, false);
});

test('provider R2: inspecting a discovered model does not select it; inclusion is explicit', async () => {
  const { $, editor, action, edit, calls } = fixture();
  await action('fetch');
  assert.equal(editor.current().rows.length, 1);
  await action('picker-all'); await action('picker-apply');
  edit(editor.current().rows.find(item => item.discovered).key, 'selected', false);
  const row = editor.current().rows.find(item => item.discovered);
  await action('configure', row.key);
  assert.equal(row.selected, false);
  assert.match($('provider-model-config').innerHTML, /data-model-field="selected"/);
  edit(row.key, 'selected', true);
  await action('collapse');
  assert.match($('provider-save-summary').textContent, /2 个已选模型/);
  await action('remove', editor.current().rows[0].key);
  assert.match($('provider-save-summary').textContent, /移除 1 个/);
  assert.equal(calls.length, 1);
  await action('save');
  const saved = calls[1].payload;
  assert.equal(saved.models.length, 1);
  assert.equal(saved.models[0].modelId, 'candidate');
  assert.equal(saved.removedModelIds[0], 'saved');
});

test('provider R2: changing endpoint while inspecting an unselected suggestion dismisses only the invalid inspector', async () => {
  const { $, editor, action, field, calls } = fixture();
  await action('fetch');
  await action('picker-all'); await action('picker-apply');
  field('search', 'candidate'); await action('clear-visible'); await action('reset-filter');
  await action('configure', editor.current().rows.find(item => item.discovered).key);
  field('baseUrl', 'https://another.invalid/v1');
  assert.equal($('provider-model-browser').hidden, false);
  assert.equal($('provider-model-config').hidden, true);
  assert.equal(editor.current().activeKey, '');
  assert.match($('provider-model-list').innerHTML, /saved-1/);
  assert.doesNotMatch($('provider-model-list').innerHTML, /candidate/);
  assert.equal(calls.length, 1);
});
