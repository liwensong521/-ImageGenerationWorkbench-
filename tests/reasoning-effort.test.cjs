'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, PNG } = require('./helpers/batch.cjs');
const { createProtocolAdapter } = require('../core/protocol-adapter.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

const provider = { baseUrl: 'https://mock.example.com/v1' };
const apiKey = 'test-only-secret';
const messages = [{ role: 'user', content: 'hello' }];
const replies = {
  'openai-chat': { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] },
  'openai-responses': { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'ok' }] }] },
  anthropic: { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'ok' }] },
  gemini: { candidates: [{ finishReason: 'STOP', content: { parts: [{ thought: true, text: 'hidden' }, { text: 'ok' }] } }] },
};
const cases = [
  ['openai-chat', 'gpt-6.3-astra', 'xhigh', { reasoning_effort: 'xhigh' }],
  ['openai-responses', 'gpt-6.1-sol', 'max', { reasoning: { effort: 'max' } }],
  ['openai-chat', 'custom-gateway', 'medium', { reasoning_effort: 'medium' }],
  ['openai-responses', 'gpt-6-luna', 'none', { reasoning: { effort: 'none' } }],
  ['anthropic', 'claude-sonnet-4-6', 'high', { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } }],
  ['gemini', 'models/gemini-3-flash-preview', 'minimal', { generationConfig: { maxOutputTokens: 8192, thinkingConfig: { thinkingLevel: 'MINIMAL' } } }],
];
for (const [protocol, modelId, reasoningEffort, extra] of cases) {
  test(protocol + ' sends only explicitly configured native effort for ' + modelId, async () => {
    const sent = [];
    const adapter = createProtocolAdapter({ request: async options => {
      sent.push(JSON.parse(options.body));
      return { statusCode: 200, body: Buffer.from(JSON.stringify(replies[protocol])) };
    } });
    const model = { kind: 'chat', protocol, modelId, maxOutputTokens: 8192 };
    for (const config of [model, { ...model, reasoningEffort: '' }, { ...model, reasoningEffort }]) {
      assert.equal((await adapter.chat({ provider, model: config, apiKey, messages })).text, 'ok');
    }
    assert.equal(sent.length, 3);
    assert.doesNotMatch(JSON.stringify(sent[0]), /reasoning|thinking|effort/);
    assert.deepEqual(sent[1], sent[0]);
    assert.deepEqual(sent[2], { ...sent[0], ...extra });
  });
}
test('streaming preserves effort and usage settings and never retries without effort on upstream rejection', async () => {
  const bodies = [];
  const adapter = createProtocolAdapter({ request: async options => {
    bodies.push(JSON.parse(options.body));
    return { statusCode: 400, body: Buffer.from('{}') };
  } });
  const model = { kind: 'chat', protocol: 'openai-chat', modelId: 'custom', stream: true, streamUsage: true, reasoningEffort: 'low' };
  await assert.rejects(adapter.chat({ provider, model, apiKey, messages }));
  assert.deepEqual(bodies, [{ model: 'custom', messages, stream: true, stream_options: { include_usage: true }, reasoning_effort: 'low' }]);
  await assert.rejects(adapter.chat({ provider, model: { ...model, reasoningEffort: 'ultra' }, apiKey, messages }), /思考/);
  assert.equal(bodies.length, 1);
});
test('test adapter image calls never receive reasoning settings, even from stray chat parameters', async () => {
  const sent = [];
  for (const protocol of ['openai-images', 'gemini']) {
    const bytes = PNG.toString('base64');
    const adapter = createProtocolAdapter({ request: async options => {
      sent.push(JSON.parse(options.body));
      const result = protocol === 'gemini' ? { candidates: [{ finishReason: 'STOP', content: { parts: [{ inlineData: { data: bytes } }] } }] } : { data: [{ b64_json: bytes }] };
      return { statusCode: 200, body: Buffer.from(JSON.stringify(result)) };
    } });
    await adapter.generate({ provider, model: { protocol, modelId: 'fake', kind: 'image' }, apiKey, prompt: 'test', params: { reasoningEffort: 'high' } });
  }
  assert.doesNotMatch(JSON.stringify(sent), /thinking|reasoning|effort/);
});
test('provider bundle validates all rows atomically and chat profiles reject unsupported effort', t => {
  const x = setup(t), chat = { ...x.chat, modelId: 'gpt-6.3-astra' };
  const protocols = x.invoke('state.get').protocols;
  const openai = protocols.find(p => p.id === 'openai-responses');
  assert.deepEqual(openai.reasoningProfiles.find(p => p.models.includes('gpt-6.3-astra')).levels, ['low', 'medium', 'high', 'xhigh', 'max']);
  assert(!openai.manualReasoningLevels.includes('ultra'));
  for (const model of [
    { ...chat, reasoningEffort: 'none' }, { ...chat, reasoningEffort: ['low'] }, { ...chat, reasoningEffort: 'ultra' },
    { ...chat, modelId: 'gpt-4o', reasoningEffort: 'high' },
    { ...chat, protocol: 'gemini', modelId: 'gemini-3.1-pro-preview', reasoningEffort: 'minimal' },
    { ...chat, protocol: 'anthropic', modelId: 'unknown', reasoningEffort: 'medium' },
    { ...x.image, reasoningEffort: 'high' },
    { ...x.image, reasoningEfforts: [] }, { ...chat, reasoningEfforts: null },
    { ...chat, reasoningEfforts: 'high' }, { ...chat, reasoningEfforts: ['high', 'high'] },
    { ...chat, reasoningEfforts: ['low', ''] }, { ...chat, reasoningEfforts: ['low', ['high']] },
    { ...chat, reasoningEfforts: ['low'], reasoningEffort: 'high' },
    { ...chat, reasoningEfforts: [], reasoningEffort: 'max' },
    { ...chat, protocol: 'gemini', modelId: 'gemini-3-pro-preview', reasoningEfforts: ['low', 'medium'] },
  ]) assert.throws(() => x.invoke('model.save', model), /思考/);
  assert.throws(() => x.invoke('provider.saveBundle', { ...x.provider, name: 'changed', models: [
    { ...chat, reasoningEffort: 'high' }, { ...x.image, reasoningEffort: 'high' },
  ] }), /思考/);
  assert.deepEqual(x.store().get('models', chat.id), x.chat);
  assert.equal(x.store().get('providers', x.provider.id).name, x.provider.name);
});
test('bundle persists model effort, partial edits retain it, explicit default or target change drops it', t => {
  const x = setup(t), config = { ...x.chat, modelId: 'gpt-6.3-astra', protocol: 'openai-responses' };
  x.invoke('provider.saveBundle', { ...x.provider, models: [{ ...config, reasoningEffort: 'max' }, x.image] });
  x.reopen();
  const rows = x.invoke('state.get').models;
  assert.equal(rows.find(m => m.id === config.id).reasoningEffort, 'max');
  assert.equal(rows.find(m => m.id === x.image.id).reasoningEffort, undefined);
  assert.equal(x.invoke('model.save', { ...config, name: 'changed' }).reasoningEffort, 'max');
  assert.equal(x.invoke('model.save', { ...config, reasoningEffort: '' }).reasoningEffort, undefined);
  x.invoke('model.save', { ...config, reasoningEffort: 'medium' });
  assert.equal(x.invoke('model.save', { ...config, modelId: 'gpt-6.1-sol' }).reasoningEffort, undefined);
  x.invoke('model.save', { ...config, reasoningEffort: 'medium' });
  assert.equal(x.invoke('model.save', { ...config, protocol: 'openai-chat' }).reasoningEffort, undefined);
});
test('enabled levels persist in bundles and partial edits but are not inherited across model targets', t => {
  const x = setup(t), config = { ...x.chat, modelId: 'gpt-6.3-astra' };
  const choice = { ...config, reasoningEfforts: ['low', 'max'], reasoningEffort: 'max' };
  x.invoke('provider.saveBundle', { ...x.provider, models: [choice, x.image] });
  x.reopen();
  const saved = x.invoke('state.get').models.find(m => m.id === config.id);
  assert.deepEqual(saved.reasoningEfforts, choice.reasoningEfforts);
  assert.equal(saved.reasoningEffort, 'max');
  assert.deepEqual(x.invoke('model.save', { ...config, name: 'renamed' }).reasoningEfforts, choice.reasoningEfforts);
  assert.throws(() => x.invoke('provider.saveBundle', { ...x.provider, name: 'changed', models: [
    { ...choice, reasoningEfforts: ['low', 'medium'] }, x.image,
  ] }), /思考/);
  assert.equal(x.store().get('providers', x.provider.id).name, x.provider.name);
  assert.deepEqual(x.store().get('models', config.id).reasoningEfforts, choice.reasoningEfforts);
  const cleared = x.invoke('model.save', { ...config, reasoningEfforts: [], reasoningEffort: '' });
  assert.deepEqual(cleared.reasoningEfforts, []); assert.equal(cleared.reasoningEffort, undefined);
  assert.deepEqual(x.invoke('model.save', config).reasoningEfforts, []);
  for (const target of [{ modelId: 'other' }, { protocol: 'openai-responses' }, { kind: 'image', protocol: 'openai-images', sizes: ['1024x1024'] }]) {
    x.invoke('model.save', choice);
    const row = x.invoke('model.save', { ...config, ...target });
    assert.equal(row.reasoningEfforts, undefined); assert.equal(row.reasoningEffort, undefined);
  }
});
test('queued jobs freeze the selected level or model default; replay and backup preserve the effective history', async t => {
  const x = setup(t);
  const config = { ...x.chat, modelId: 'gpt-6.3-astra', protocol: 'openai-responses' };
  x.invoke('model.save', { ...config, reasoningEffort: 'max', reasoningEfforts: ['low', 'max'] });
  const first = x.send(x.invoke('conversation.create', {}).id, { reasoningEffort: 'low', params: { reasoningEffort: 'high' } });
  const second = x.send(x.invoke('conversation.create', {}).id, { params: { reasoningEffort: 'low' } });
  x.invoke('model.save', { ...config, reasoningEffort: 'medium', reasoningEfforts: ['medium'] });
  await x.idle();
  const replay = x.send(first.conversationId, { requestId: first.requestId, reasoningEffort: 'low' });
  assert.equal(replay.id, first.id);
  const reuse = x.invoke('task.reuse', { id: first.id });
  assert.equal(reuse.reasoningEffort, 'low');
  assert.throws(() => x.send(first.conversationId, { reasoningEffort: reuse.reasoningEffort }), /思考/);
  const planning = x.generate(x.project().id); await x.idle();
  assert.deepEqual(x.calls.map(call => call.model.reasoningEffort), ['low', 'max', 'medium']);
  assert.deepEqual([first, second, planning].map(task => task.snapshot.reasoningEffort), ['low', 'max', 'medium']);
  assert.ok(x.calls.every(call => !('reasoningEfforts' in call.model)));
  assert.deepEqual(first.snapshot.params, {}); assert.ok(!('reasoningEfforts' in first.snapshot));
  const store = x.store(), destination = path.join(x.outputDirectory, 'backup');
  await createBackup({ store, destination });
  x.invoke('model.save', { ...config, reasoningEffort: '', reasoningEfforts: [] });
  await restoreBackup({ store, source: destination });
  assert.equal(store.get('tasks', first.id).snapshot.reasoningEffort, 'low');
  assert.equal(store.get('models', config.id).reasoningEffort, 'medium');
  assert.deepEqual(store.get('models', config.id).reasoningEfforts, ['medium']);
  store.put('models', { ...config, reasoningEfforts: ['low', 'bad'] });
  await assert.rejects(createBackup({ store, destination: path.join(x.outputDirectory, 'invalid-list') }), /思考/);
  store.put('models', { ...config, reasoningEffort: 'unknown' });
  await assert.rejects(createBackup({ store, destination: path.join(x.outputDirectory, 'invalid') }), /思考/);
});

test('studio and project choose one native level or provider default; disabled or forged levels never send', async t => {
  const sent = [];
  const adapter = createProtocolAdapter({ request: async options => {
    sent.push(JSON.parse(options.body));
    return { statusCode: 200, body: Buffer.from(JSON.stringify(replies['openai-chat'])) };
  } });
  const x = setup(t, { chat: adapter.chat });
  const config = { ...x.chat, modelId: 'gpt-5.4', stream: false, reasoningEffort: 'high', reasoningEfforts: ['none', 'low', 'high'] };
  x.invoke('model.save', config);
  const conversationId = x.invoke('conversation.create', {}).id, project = x.project();
  const discussion = { requestId: 'project-once', projectId: project.id, modelBindingId: config.id, prompt: '聊一聊', reasoningEffort: 'low' };
  const plain = x.send(conversationId, { reasoningEffort: '' });
  const task = x.invoke('project.chat', discussion); await x.idle();
  assert.equal(task.snapshot.reasoningEffort, 'low');
  assert.ok(!('reasoningEffort' in plain.snapshot));
  x.send(conversationId, { reasoningEffort: 'none' });
  x.invoke('project.chat', { ...discussion, requestId: 'project-default', reasoningEffort: '' }); await x.idle();
  x.generate(project.id, { reasoningEffort: 'low' }); await x.idle();
  assert.equal(x.store().get('models', config.id).reasoningEffort, 'high');
  const before = x.store().list('tasks').length;
  for (const reasoningEffort of ['medium', ['low'], 'secret-string', null, false]) {
    assert.throws(() => x.send(conversationId, { reasoningEffort, reasoningEfforts: ['medium'] }),
      error => /思考/.test(error.message) && !error.message.includes('secret-string'));
  }
  x.invoke('model.save', { ...config, reasoningEffort: '', reasoningEfforts: [] });
  assert.equal(x.invoke('project.chat', discussion).id, task.id);
  assert.throws(() => x.invoke('project.chat', { ...discussion, requestId: 'new-attempt' }), /思考/);
  assert.equal(x.store().list('tasks').length, before);
  x.send(conversationId); await x.idle();
  assert.deepEqual(sent.map(body => body.reasoning_effort), [undefined, 'low', 'none', undefined, 'low', undefined]);
  assert.doesNotMatch(JSON.stringify(sent), /reasoningEfforts/);
});

test('planning rejects stale choices before committing material confirmation or charging', async t => {
  const x = setup(t, { chat: async input => {
    x.calls.push(input);
    return { text: JSON.stringify({ reply: '好', materials: [{ id: 'vase', name: '花瓶', group: '摆件', scene: '桌面', selected: true }] }) };
  } });
  x.invoke('model.save', { ...x.chat, reasoningEfforts: ['low'] });
  const p = x.project();
  x.invoke('project.chat', { requestId: 'list', projectId: p.id, modelBindingId: x.chat.id, prompt: '请整理素材清单', reasoningEffort: 'low' });
  await x.idle();
  const current = () => x.invoke('project.get', { id: p.id });
  const before = current();
  assert.equal(before.materials.length, 1);
  assert.throws(() => x.generate(p.id, { autoApply: true, reasoningEffort: 'high' }), /思考/);
  await x.idle();
  assert.deepEqual(current(), before);
  assert.equal(x.calls.length, 1);
});

test('single-image discussion uses its own chat effort, not the image task or provider binding', async t => {
  const x = setup(t), run = await x.ready(1);
  x.invoke('model.save', { ...x.chat, vision: true, reasoningEffort: 'high', reasoningEfforts: ['low', 'high'] });
  await x.invoke('batch.start', { ...run, requestId: 'image-once' }); await x.idle();
  const { projectId, versionId } = run;
  const materialBatchId = x.invoke('project.get', { id: projectId }).activeBatchId;
  const [item] = x.invoke('batch.results', { projectId, materialBatchId }).items;
  const input = { projectId, materialBatchId, versionId, itemId: item.itemId, outputId: item.currentOutputId,
    modelBindingId: x.chat.id, requestId: 'refine-once', prompt: '把花瓶改为蓝色', reasoningEffort: 'low' };
  const task = x.invoke('project.material.chat', input); await x.idle();
  assert.equal(task.snapshot.reasoningEffort, 'low');
  assert.equal(x.invoke('project.material.chat', input).id, task.id);
  assert.deepEqual(x.calls.map(call => call.model.reasoningEffort), [undefined, 'low']);
  assert.equal(x.store().get('models', x.chat.id).reasoningEffort, 'high');
});
