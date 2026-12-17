'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

function target(provider, model) {
  return { id: provider.id, baseUrl: provider.baseUrl, modelId: model.modelId, protocol: model.protocol,
    credentialRevision: provider.credentialRevision || null, modelUpdatedAt: model.updatedAt || null };
}
function fixture(t) {
  const requests = [];
  let docText;
  const x = setup(t, { chat: async request => {
    requests.push(request);
    if (request.messages.at(-1).content === 'FAIL') throw Object.assign(Error('known failure'), { uncertain: false });
    if (request.messages.at(-1).content === 'UNKNOWN') throw Error('unknown result');
    return { text: 'ANSWER-' + requests.length, usage: { total_tokens: 13 } };
  } }, {
    importImages: async () => [{ bytes: PNG, name: 'test.png' }],
    importDocuments: async () => [{ fileName: 'test.md', format: 'md', text: docText, charCount: docText.length, bytes: Buffer.byteLength(docText) }],
  });
  const chat = x.invoke('model.save', { ...x.chat, vision: true });
  const plain = x.invoke('model.save', { providerId: x.provider.id, modelId: 'no-vision', name: 'Plain', kind: 'chat', vision: false });
  const original = x.invoke('conversation.create').id;
  const draft = task => x.invoke('task.reuse', { id: task.id, conversationId: task.conversationId,
    userMessageId: task.userMessageId, forEdit: true });
  const edit = (task, options = {}) => {
    const original = draft(task);
    return { editFromTaskId: task.id, editContextToken: original.editContext.token,
      confirmedProvider: target(x.provider, chat), prompt: 'EDIT', ...options };
  };
  return { ...x, original, chat, plain, requests, draft, edit,
    async doc(text) { docText = text; return (await x.invoke('document.import'))[0].id; },
    async shot() { return (await x.invoke('asset.import', { purpose: 'analysis' }))[0].id; },
    async ask(prompt, extra = {}) { const task = x.send(original, { prompt, ...extra }); await x.idle(); return task; },
    state: () => x.invoke('state.get'),
    remove: id => x.invoke('conversation.delete', { id }),
    messages: id => x.store().list('messages').filter(row => row.conversationId === id),
  };
}
async function roundTrip(x, name) {
  const destination = path.join(x.outputDirectory, name);
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination });
  x.reopen();
}

test('edit B → B′: text-only send keeps A + doc and reply, excludes B/C screenshots, never copies tasks or usage', async t => {
  const x = fixture(t);
  const a = await x.doc('FIRST-DOC'), b = await x.shot(), c = await x.shot(), last = await x.doc('LATER-DOC');
  await x.ask('FIRST', { documentIds: [a] });
  const source = await x.ask('REPLACED', { attachmentAssetIds: [b] });
  await x.ask('LATER', { attachmentAssetIds: [c], documentIds: [last] });
  const before = x.store().exportData();
  const draft = x.draft(source);
  assert.deepEqual(draft.attachmentAssetIds, [b]);
  assert.deepEqual(draft.documentIds, []);
  assert.equal(draft.editContext.turnCount, 1);
  assert.deepEqual(draft.editContext.documentIds, [a]);
  assert.deepEqual(draft.editContext.attachmentAssetIds, []);
  assert.deepEqual(draft.editContext.providers, [{ providerId: x.provider.id, baseUrl: x.provider.baseUrl }]);
  assert.deepEqual(x.store().exportData(), before);
  assert.equal(x.requests.length, 3);

  const input = x.edit(source, { requestId: 'resend', prompt: 'UPDATED', modelBindingId: x.plain.id,
    confirmedProvider: target(x.provider, x.plain), attachmentAssetIds: [], documentIds: [] });
  const branch = x.send(x.original, input);
  assert.notEqual(branch.conversationId, x.original);
  assert.equal(x.send(x.original, input).id, branch.id);
  assert.throws(() => x.send(x.original, { ...input, prompt: 'changed' }), /请求标识/);
  assert.throws(() => x.send(x.original, { ...input, requestId: source.requestId }), /请求标识/);
  assert.throws(() => x.send(x.original, { requestId: 'resend' }), /请求标识/);
  await x.idle();
  assert.equal(x.send(x.original, input).id, branch.id);
  assert.equal(x.requests.length, 4);
  const payload = x.requests.at(-1).messages;
  assert.deepEqual(payload.map(m => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(payload[1].content, /^FIRST.*[\s\S]*FIRST-DOC/);
  assert.deepEqual(payload.slice(2).map(m => m.content), ['ANSWER-1', 'UPDATED']);
  assert.doesNotMatch(JSON.stringify(payload), /REPLACED|LATER|ANSWER-[23]|data:image/);
  assert.deepEqual(branch.snapshot.documentIds, [a]);
  assert.equal(branch.snapshot.analysisAssetIds, undefined);
  assert.deepEqual(x.messages(x.original), before.tables.messages);
  assert.deepEqual(x.store().get('conversations', x.original), before.tables.conversations[0]);
  const state = x.state();
  assert.equal(state.tasks.length, 4);
  assert.deepEqual(state.tasks.slice(0, 3), before.tables.tasks);
  assert.equal(state.tasks.reduce((sum, task) => sum + task.usage.total_tokens, 0), 52);
  assert.equal(state.projects.length + state.planVersions.length + state.batchRuns.length, 0);
  const rows = x.messages(branch.conversationId);
  assert.deepEqual(rows.map(row => row.content), ['FIRST', 'ANSWER-1', 'UPDATED', 'ANSWER-4']);
  assert.ok(rows.slice(0, 2).every(row => row.inherited === true && !row.taskId && !row.usage));
  assert.deepEqual(rows[0].documentIds, [a]);
  assert.ok(rows.slice(2).every(row => row.taskId === branch.id && !row.inherited));
});

test('prefix screenshot once, branch follow-up, nested edit and restart survive source deletion and full backup', async t => {
  const x = fixture(t);
  const shot = await x.shot(), doc = await x.doc('INHERITED');
  await x.ask('EARLY', { attachmentAssetIds: [shot], documentIds: [doc] });
  const old = await x.ask('OLD');
  await x.ask('AFTER');
  const original = x.store().exportData();
  assert.deepEqual(x.draft(old).editContext.attachmentAssetIds, [shot]);
  assert.throws(() => x.send(x.original, x.edit(old, { modelBindingId: x.plain.id, confirmedProvider: target(x.provider, x.plain) })), /图片理解/);
  assert.deepEqual(x.store().exportData(), original);
  const task = x.send(x.original, x.edit(old, { attachmentAssetIds: [shot], documentIds: [doc] }));
  await x.idle();
  const branch = task.conversationId;
  assert.deepEqual(task.snapshot.analysisAssetIds, [shot]);
  assert.deepEqual(task.snapshot.documentIds, [doc]);
  assert.deepEqual(x.draft(task).attachmentAssetIds, [shot]);
  assert.deepEqual(x.draft(task).documentIds, [doc]);
  assert.equal(JSON.stringify(x.requests.at(-1).messages).split('data:image/').length, 2);
  await roundTrip(x, 'both');
  x.remove(x.original);
  x.reopen();
  assert.equal(x.requests.length, 4);
  const next = x.send(branch, { prompt: 'NEXT' }); await x.idle();
  const draft = x.draft(next);
  assert.deepEqual(draft.attachmentAssetIds, []);
  assert.deepEqual(draft.documentIds, []);
  assert.equal(draft.editContext.turnCount, 2);
  assert.deepEqual(draft.editContext.attachmentAssetIds, [shot]);
  assert.deepEqual(x.requests.at(-1).messages.slice(2).map(row => row.content), ['ANSWER-1', 'EDIT', 'ANSWER-4', 'NEXT']);
  const nested = x.send(branch, x.edit(next, { prompt: 'SECOND-EDIT' })); await x.idle();
  x.remove(branch);
  await roundTrip(x, 'nested');
  assert.equal(x.requests.length, 6);
  assert.equal(x.state().tasks.length, 1);
  assert.equal(x.state().conversations.length, 1);
  x.send(nested.conversationId, { prompt: 'FOLLOW-UP' }); await x.idle();
  const messages = x.requests.at(-1).messages;
  assert.deepEqual(messages.slice(2).map(row => row.content), ['ANSWER-1', 'EDIT', 'ANSWER-4', 'SECOND-EDIT', 'ANSWER-6', 'FOLLOW-UP']);
  assert.equal(JSON.stringify(messages).split('data:image/').length, 2);
  assert.equal(JSON.stringify(messages).split('INHERITED').length, 2);
  assert.doesNotMatch(JSON.stringify(messages), /OLD|AFTER|NEXT/);
  x.invoke('asset.delete', { id: shot });
  await roundTrip(x, 'tombstone');
  assert.throws(() => x.send(nested.conversationId), /截图已删除/);
  assert.throws(() => x.draft(nested), /截图已删除/);
  assert.equal(x.requests.length, 7);
});

test('skip failed/partial, cancelled and image turns; first edit has no prefix and terminal failure remains editable', async t => {
  const x = fixture(t);
  const first = await x.ask('FAIL');
  const unknown = await x.ask('UNKNOWN');
  assert.equal(x.draft(unknown).requiresConfirmation, true);
  const queued = x.send(x.original, { prompt: 'CANCELLED' });
  x.invoke('task.cancel', { id: queued.id }); await x.idle();
  const image = await x.ask('IMAGE', { kind: 'image', modelBindingId: x.image.id });
  assert.equal(x.draft(image).editContext, undefined);
  const final = await x.ask('FINAL');
  assert.equal(x.draft(final).editContext.turnCount, 0);
  assert.equal(x.draft(queued).editContext.turnCount, 0);
  const replacement = x.send(x.original, x.edit(first)); await x.idle();
  assert.deepEqual(x.requests.at(-1).messages, [{ role: 'user', content: 'EDIT' }]);
  assert.deepEqual(x.messages(replacement.conversationId).map(row => row.content), ['EDIT', 'ANSWER-4']);
  const resumed = x.send(x.original, x.edit(final)); await x.idle();
  assert.equal(x.messages(resumed.conversationId).length, 2);
  assert.equal(x.calls.length, 1);
});

test('forged IDs, project/batch ownership, active task, stale source and wrong endpoint or model reject before mutation', async t => {
  const x = fixture(t);
  const original = await x.ask('ORIGINAL');
  const options = x.edit(original);
  const pending = x.send(x.original);
  assert.throws(() => x.draft(pending), /进行中/);
  assert.throws(() => x.draft(original), /进行中/);
  assert.throws(() => x.send(x.original, options), /进行中/);
  await x.idle();
  const other = x.invoke('conversation.create');
  const project = x.project();
  const projected = x.send(project.conversationId); await x.idle();
  const image = await x.ask('IMAGE', { kind: 'image', modelBindingId: x.image.id });
  const before = x.store().exportData(), count = x.requests.length;
  assert.throws(() => x.draft({ ...original, conversationId: other.id }), /不匹配/);
  assert.throws(() => x.draft({ ...original, userMessageId: pending.userMessageId }), /不匹配/);
  assert.equal(x.invoke('task.reuse', { id: original.id }).editContext, undefined);
  assert.throws(() => x.draft(projected), /普通对话/);
  assert.throws(() => x.send(project.conversationId, { ...options, editFromTaskId: projected.id }), /普通对话/);
  assert.throws(() => x.send(other.id, options), /普通对话/);
  for (const bad of [{ editContextToken: '' }, { editFromTaskId: 'missing' }, { editFromTaskId: image.id },
    { materialBatchId: 'batch' }, { projectId: project.id }, { kind: 'image' }, { confirmedProvider: null },
    { attachmentAssetIds: ['missing'] }, { referenceAssetIds: ['missing'] }]) {
    assert.throws(() => x.send(x.original, { ...options, ...bad }));
  }
  for (const field of ['id', 'baseUrl', 'modelId', 'protocol', 'credentialRevision', 'modelUpdatedAt']) {
    assert.throws(() => x.send(x.original, { ...options, confirmedProvider: { ...options.confirmedProvider, [field]: 'stale' } }), /核对发送目标/);
  }
  assert.throws(() => x.send(x.original, { kind: 'image', modelBindingId: x.image.id, confirmedProvider: target(x.provider, x.chat) }), /核对发送目标/);
  assert.deepEqual(x.store().exportData(), before);
  const task = x.store().get('tasks', original.id);
  for (const bad of [{ status: 'invalid' }, { purpose: 'batch' }, { purpose: 'plan' }, { runId: 'run' },
    { functionBatchId: 'fn' }, { assistantMessageId: projected.assistantMessageId }]) {
    x.store().put('tasks', { ...task, ...bad });
    assert.throws(() => x.draft(task));
    assert.throws(() => x.send(x.original, options));
  }
  x.store().put('tasks', task);
  const reply = x.store().get('messages', task.assistantMessageId);
  x.store().put('messages', { ...reply, content: 'changed' });
  assert.throws(() => x.send(x.original, options), /已变化/);
  x.store().put('messages', reply);
  assert.deepEqual(x.store().exportData(), before);
  assert.equal(x.requests.length, count);
});

test('multi-provider provenance, explicit updated endpoint, ordered same-timestamp history, changed or deleted files', async t => {
  const x = fixture(t);
  const other = x.invoke('provider.save', { id: 'second', name: 'Second', baseUrl: 'https://second.example.com/v1', apiKey: 'test-only' });
  const model = x.invoke('model.save', { providerId: other.id, name: 'Other', modelId: 'other-chat', kind: 'chat', vision: true });
  const shot = await x.shot(), doc = await x.doc('ORIGINAL-DOC');
  const first = await x.ask('A', { attachmentAssetIds: [shot], documentIds: [doc] });
  await x.ask('B', { providerId: other.id, modelBindingId: model.id });
  const source = await x.ask('C');
  for (const row of x.messages(x.original)) x.store().put('messages', { ...row, createdAt: first.createdAt });
  const providers = [{ providerId: x.provider.id, baseUrl: x.provider.baseUrl }, { providerId: other.id, baseUrl: other.baseUrl }];
  assert.deepEqual(x.draft(source).editContext.providers, providers);
  const input = x.edit(source, { providerId: other.id, modelBindingId: model.id, confirmedProvider: target(other, model) });
  const asset = x.store().get('assets', shot), file = path.join(x.store().assetsDirectory, asset.fileName);
  fs.writeFileSync(file, Buffer.concat([PNG, Buffer.from('swapped')]));
  assert.throws(() => x.send(x.original, input), /图片内容已变化/);
  fs.writeFileSync(file, PNG);
  const record = x.store().get('documents', doc);
  x.store().put('documents', { ...record, text: 'MODIFIED-DOC' });
  assert.throws(() => x.send(x.original, input), /已变化/);
  x.store().put('documents', record);
  x.invoke('provider.save', { ...other, apiKey: 'rotated-test-key' });
  assert.throws(() => x.send(x.original, input), /核对发送目标/);
  const changed = x.invoke('provider.save', { ...other, baseUrl: 'https://changed.example.com/v1', apiKey: 'test-changed' });
  assert.throws(() => x.send(x.original, input), /核对发送目标/);
  assert.equal(x.requests.length, 3);
  const branch = x.send(x.original, { ...input, confirmedProvider: target(changed, model) }); await x.idle();
  assert.equal(x.requests.at(-1).provider.baseUrl, changed.baseUrl);
  assert.deepEqual(x.messages(branch.conversationId).map(row => row.content), ['A', 'ANSWER-1', 'B', 'ANSWER-2', 'EDIT', 'ANSWER-4']);
  assert.deepEqual(x.draft(branch).editContext.providers, providers);
  x.invoke('asset.delete', { id: shot });
  assert.throws(() => x.send(x.original, input), /截图已删除/);
  assert.equal(x.requests.length, 4);
});

test('write failure rolls back branch, prefix and billing records; same request then produces just one task', async t => {
  const x = fixture(t);
  await x.ask('A');
  const source = await x.ask('B'), input = x.edit(source, { requestId: 'retry' });
  const store = x.store(), before = store.exportData(), put = store.put;
  store.put = function (table, row) {
    if (table === 'conversations') throw Error('simulated transaction error');
    return put.call(this, table, row);
  };
  try { assert.throws(() => x.send(x.original, input), /simulated/); } finally { store.put = put; }
  await x.idle();
  assert.deepEqual(store.exportData(), before);
  assert.equal(x.requests.length, 2);
  const result = x.send(x.original, input);
  assert.equal(x.send(x.original, input).id, result.id);
  await x.idle();
  assert.equal(x.requests.length, 3);
  assert.equal(x.state().tasks.length, 3);
  assert.equal(x.state().conversations.length, 2);
});

test('malformed inherited backup rows, duplicate task links and invalid branch ownership fail validation atomically', async t => {
  const x = fixture(t);
  await x.ask('FIRST');
  const original = await x.ask('SOURCE');
  const result = x.send(x.original, x.edit(original)); await x.idle();
  const shot = await x.shot();
  const followUp = x.send(result.conversationId, { prompt: 'FOLLOW UP' }); await x.idle();
  const question = x.store().get('messages', followUp.userMessageId);
  const store = x.store(), before = store.exportData(), row = x.messages(result.conversationId)[0];
  const branch = store.get('conversations', result.conversationId);
  const task = store.get('tasks', result.id);
  const cases = [
    ['messages', row, { role: 'system' }], ['messages', row, { taskId: original.id }],
    ['messages', row, { conversationId: x.original }], ['messages', row, { assetIds: ['forged'] }],
    ['conversations', branch, { inheritedHash: 'bad' }], ['conversations', branch, { editFromConversationId: 'other' }],
    ['tasks', task, { editFromTaskId: 'other' }], ['tasks', task, { userMessageId: row.id }],
    ['messages', question, { assetIds: [shot] }],
  ];
  for (const [index, [table, originalRow, bad]] of cases.entries()) {
    store.put(table, { ...originalRow, ...bad });
    const destination = path.join(x.outputDirectory, 'invalid-' + index);
    await assert.rejects(createBackup({ store, destination }), { code: 'INVALID_BACKUP' });
    store.put(table, originalRow);
  }
  assert.deepEqual(store.exportData(), before);
  assert.equal(x.requests.length, 4);
});
