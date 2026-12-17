'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { setup, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

function fixture(t, adapters = {}) {
  const chats = [], generations = [];
  let content;
  const x = setup(t, {
    chat: async request => {
      chats.push(request);
      const value = request.messages.at(-1).content;
      if (value === 'FAIL') throw Object.assign(Error('failed'), { uncertain: false });
      if (value === 'EMPTY') return { text: ' ' };
      if (value === 'DROP') { request.onDelta('PARTIAL'); throw Error('interrupted'); }
      if (adapters.chat) return adapters.chat(request);
      return { text: 'ANSWER-' + chats.length, usage: { total_tokens: 11 } };
    },
    generate: async request => {
      generations.push(request);
      return { images: Array.from({ length: request.prompt === 'PARTIAL' ? 1 : request.params.n }, () => ({ bytes: PNG })),
        usage: { total_tokens: 5 } };
    },
  }, { importDocuments: async () => [{ fileName: 'notes.md', text: content, format: 'md',
    charCount: content.length, bytes: Buffer.byteLength(content) }] });
  const chat = x.invoke('model.save', { ...x.chat, vision: true });
  const image = x.invoke('model.save', { ...x.image, maxImages: 2 });
  const id = x.invoke('conversation.create').id;
  const state = () => x.invoke('state.get');
  const rows = (conversationId = id) => state().messages.filter(row => row.conversationId === conversationId);
  const draft = (task, replace = true) => x.invoke('task.reuse', { id: task.id, conversationId: task.conversationId,
    userMessageId: task.userMessageId, forEdit: true, replace });
  function input(task, prompt, replace = true) {
    const model = task.snapshot.kind === 'chat' ? chat : image;
    return { prompt, kind: model.kind, modelBindingId: model.id,
      [replace ? 'replaceTaskId' : 'editFromTaskId']: task.id, editContextToken: draft(task, replace).editContext.token,
      confirmedProvider: { id: x.provider.id, baseUrl: x.provider.baseUrl, credentialRevision: x.provider.credentialRevision,
        modelId: model.modelId, protocol: model.protocol, modelUpdatedAt: model.updatedAt } };
  }
  return { ...x, id, state, rows, chats, generations, image, chat, draft, input,
    async ask(prompt, extra = {}) { const task = x.send(id, { prompt, ...extra }); await x.idle(); return task; },
    async doc(text) { content = text; return (await x.invoke('document.import'))[0].id; },
    async shot() { return (await x.invoke('asset.import', { purpose: 'analysis' }))[0].id; },
    async restore(name) {
      const destination = path.join(x.outputDirectory, name);
      await createBackup({ store: x.store(), destination });
      await restoreBackup({ store: x.store(), source: destination });
      x.reopen();
    },
  };
}
const contents = rows => rows.map(row => row.content);

test('B → B′ → B″ in one slot, visible prefix only, stale/duplicate sends, original history and true usage retained', async t => {
  const x = fixture(t);
  const a = await x.ask('A');
  const b = await x.ask('OLD', { attachmentAssetIds: [await x.shot()] });
  const c = await x.ask('C');
  const original = x.rows(), previous = x.state().tasks;
  const input = { ...x.input(b, 'NEW'), requestId: 'same' };
  const first = x.send(x.id, input);
  assert.deepEqual(x.rows(), original);
  assert.equal(x.send(x.id, input).id, first.id);
  assert.throws(() => x.draft(b), /进行中/);
  await x.idle();
  assert.equal(first.conversationId, x.id);
  assert.equal(first.replaceTaskId, b.id);
  assert.equal(x.send(x.id, input).id, first.id);
  assert.throws(() => x.send(x.id, { ...input, prompt: 'changed' }), /请求标识/);
  assert.throws(() => x.send(x.id, { requestId: input.requestId }), /请求标识/);
  assert.throws(() => x.send(x.id, { ...input, requestId: 'stale' }), /已被替换/);
  assert.throws(() => x.draft(b), /已被替换/);
  assert.deepEqual(contents(x.rows()), ['A', 'ANSWER-1', 'NEW', 'ANSWER-4', 'C', 'ANSWER-3']);
  assert.deepEqual(contents(x.chats.at(-1).messages), ['A', 'ANSWER-1', 'NEW']);
  const second = await x.ask('NEWER', x.input(first, 'NEWER'));
  assert.deepEqual(contents(x.chats.at(-1).messages), ['A', 'ANSWER-1', 'NEWER']);
  assert.deepEqual(x.rows().map(m => m.taskId), [a.id, a.id, second.id, second.id, c.id, c.id]);
  assert.deepEqual(x.store().list('messages').slice(0, 6), original);
  assert.deepEqual(x.state().tasks.slice(0, 3), previous);
  assert.equal(x.state().tasks.reduce((n, task) => n + task.usage.total_tokens, 0), 55);
  assert.equal(x.state().conversations.length, 1);
  await x.restore('twice');
  assert.equal(x.send(x.id, input).id, first.id);
  assert.equal(x.chats.length, 5);
  assert.deepEqual(x.draft(c).editContext.attachmentAssetIds, []);
  await x.ask('FOLLOW');
  assert.deepEqual(contents(x.chats.at(-1).messages), ['A', 'ANSWER-1', 'NEWER', 'ANSWER-5', 'C', 'ANSWER-3', 'FOLLOW']);
  const project = x.invoke('project.create', { sourceConversationId: x.id });
  assert.deepEqual(contents(project.sourceSnapshot), contents(x.rows()));
});

test('failed, dropped, empty and cancelled replacements keep the old answer, retries explicit, even after restore', async t => {
  const x = fixture(t);
  const original = await x.ask('KEEP');
  const visible = x.rows();
  for (const [prompt, status] of [['FAIL', 'failed'], ['DROP', 'uncertain'], ['EMPTY', 'uncertain'], ['CANCEL', 'cancelled']]) {
    const input = { ...x.input(original, prompt), requestId: prompt };
    const task = x.send(x.id, input);
    if (prompt === 'CANCEL') x.invoke('task.cancel', { id: task.id });
    await x.idle();
    assert.equal(x.send(x.id, input).status, status);
    assert.deepEqual(x.rows(), visible);
    assert.throws(() => x.draft(task), /未生效/);
    assert.throws(() => x.send(x.id, { ...input, requestId: 'fresh' }), /已变化/);
  }
  await x.restore('failed');
  assert.equal(x.chats.length, 4);
  assert.deepEqual(x.rows(), visible);
  await x.ask('NEXT');
  assert.deepEqual(contents(x.chats.at(-1).messages), ['KEEP', 'ANSWER-1', 'NEXT']);
  await x.ask('RETRY', x.input(original, 'RETRY'));
  assert.deepEqual(contents(x.rows()), ['RETRY', 'ANSWER-6', 'NEXT', 'ANSWER-5']);
});

test('partial streaming, local abort and recovered interrupted tasks cannot reveal a new answer prematurely', async t => {
  const waiting = Promise.withResolvers(), received = Promise.withResolvers();
  const x = fixture(t, { chat: async request => {
    if (request.messages.at(-1).content === 'KEEP') return { text: 'STAYS' };
    request.onDelta('partial');
    received.resolve();
    await waiting.promise;
    return { text: 'too late' };
  } });
  const source = await x.ask('KEEP');
  const task = x.send(x.id, x.input(source, 'REPLACE'));
  await received.promise;
  try {
    assert.deepEqual(contents(x.rows()), ['KEEP', 'STAYS']);
    assert.equal(x.store().get('messages', task.assistantMessageId).content, 'partial');
    x.invoke('task.cancel', { id: task.id });
  } finally { waiting.resolve(); }
  await x.idle();
  assert.equal(x.state().tasks.at(-1).status, 'uncertain');
  assert.deepEqual(contents(x.rows()), ['KEEP', 'STAYS']);
  for (const [status, expected] of [['running', 'uncertain'], ['queued', 'failed']]) {
    x.store().put('tasks', { ...task, status });
    x.store().put('messages', { ...x.store().get('messages', task.assistantMessageId), status });
    x.reopen();
    assert.equal(x.state().tasks.at(-1).status, expected);
    assert.deepEqual(contents(x.rows()), ['KEEP', 'STAYS']);
  }
  assert.equal(x.chats.length, 2);
});

test('image replacement retains original artwork, distinct references and paid partial outputs without duplicate bubbles', async t => {
  const x = fixture(t);
  const old = await x.shot(), fresh = await x.shot();
  const source = await x.ask('ORIGINAL', { kind: 'image', modelBindingId: x.image.id, referenceAssetIds: [old] });
  const artwork = x.rows()[1].assetIds[0];
  await x.ask('AFTER');
  const before = x.rows();
  assert.equal(x.draft(source).editContext.turnCount, 0);
  const partial = await x.ask('PARTIAL', { ...x.input(source, 'PARTIAL'), params: { n: 2 } });
  assert.equal(x.store().get('tasks', partial.id).status, 'uncertain');
  assert.equal(x.store().get('tasks', partial.id).usage.total_tokens, 5);
  assert.deepEqual(x.rows(), before);
  const input = { ...x.input(source, 'NEW'), params: { size: '1024x1024', n: 2 }, requestId: 'image',
    referenceAssetIds: [fresh] };
  const task = await x.ask('NEW', input);
  for (const change of [{ referenceAssetIds: [old] }, { params: { n: 1 } }, { params: { ...input.params, quality: 'high' } }]) {
    assert.throws(() => x.send(x.id, { ...input, ...change }), /请求标识/);
  }
  assert.equal(x.send(x.id, input).id, task.id);
  assert.equal(x.generations.length, 3);
  assert.equal(x.generations.at(-1).referenceImages[0].fileName, x.store().get('assets', fresh).fileName);
  const visible = x.rows();
  assert.deepEqual(visible.slice(2), before.slice(2));
  assert.equal(visible[0].content, 'NEW');
  assert.deepEqual(visible[0].assetIds, [fresh]);
  assert.equal(visible[1].assetIds.length, 2);
  assert.ok(!visible[1].assetIds.includes(artwork));
  const store = x.store(), result = store.get('messages', task.assistantMessageId);
  store.put('messages', { ...result, assetIds: [artwork, result.assetIds[1]] });
  await assert.rejects(createBackup({ store, destination: path.join(x.outputDirectory, 'cross-linked') }), { code: 'INVALID_BACKUP' });
  store.put('messages', result);
  await x.restore('images');
  assert.deepEqual(x.rows(), visible);
  assert.equal(x.state().assets.filter(a => a.kind === 'generated').length, 4);
  assert.equal(x.state().assets.find(a => a.id === artwork).missing, false);
  assert.equal(x.state().tasks[0].usage.total_tokens, 5);
  assert.equal(x.generations.length, 3);
});

test('editing a legacy branch replays past attachments as sent; current prefix drives new requests and branches', async t => {
  const x = fixture(t);
  const old = await x.shot(), fresh = await x.shot(), doc = await x.doc('DOC-A');
  await x.ask('A', { documentIds: [doc] });
  const b = await x.ask('B');
  const branch = await x.ask('BRANCHED', { ...x.input(b, 'BRANCHED', false), attachmentAssetIds: [old] });
  const id = branch.conversationId;
  const inherited = x.rows(id).slice(0, 2);
  const later = x.send(id, { prompt: 'LATER' }); await x.idle();
  assert.deepEqual(later.snapshot.analysisAssetIds, [old]);
  const stale = x.input(later, 'STALE');
  const revision = x.send(id, { ...x.input(branch, 'REVISION'), attachmentAssetIds: [fresh] }); await x.idle();
  assert.deepEqual(revision.snapshot.analysisAssetIds, [fresh]);
  assert.deepEqual(revision.snapshot.documentIds, [doc]);
  assert.doesNotMatch(JSON.stringify(x.chats.at(-1).messages), /LATER|BRANCHED/);
  assert.throws(() => x.send(id, stale), /已变化/);
  assert.deepEqual(x.rows(id).slice(0, 2), inherited);
  assert.deepEqual(x.draft(later).editContext.attachmentAssetIds, [fresh]);
  const next = x.send(id, { prompt: 'NEXT' }); await x.idle();
  assert.deepEqual(next.snapshot.analysisAssetIds, [fresh]);
  const nested = x.send(id, x.input(later, 'NESTED', false)); await x.idle();
  const rows = x.rows(nested.conversationId);
  assert.deepEqual(contents(rows), ['A', 'ANSWER-1', 'REVISION', 'ANSWER-5', 'NESTED', 'ANSWER-7']);
  assert.deepEqual(rows[2].assetIds, [fresh]);
  x.invoke('conversation.delete', { id: x.id });
  x.invoke('asset.delete', { id: old });
  await x.restore('branch');
  assert.deepEqual(x.draft(later).editContext.attachmentAssetIds, [fresh]);
  assert.deepEqual(x.store().get('tasks', later.id).snapshot.analysisAssetIds, [old]);
  assert.deepEqual(x.rows(nested.conversationId), rows);
  assert.equal(x.chats.length, 7);
});

test('removing an attachment first seen in an edited turn restores later occurrence order without resending old files', async t => {
  const x = fixture(t);
  const a = await x.shot(), b = await x.shot(), c = await x.shot();
  const first = await x.ask('FIRST', { attachmentAssetIds: [a] });
  const second = await x.ask('SECOND', { attachmentAssetIds: [b, a] });
  const last = await x.ask('LAST');
  assert.deepEqual(last.snapshot.analysisAssetIds, [a, b]);
  const next = await x.ask('EDIT', { ...x.input(first, 'EDIT'), attachmentAssetIds: [c] });
  assert.deepEqual(x.draft(last).editContext.attachmentAssetIds, [c, b, a]);
  await x.ask('EDIT-AGAIN', x.input(next, 'EDIT-AGAIN'));
  assert.deepEqual(x.draft(second).editContext.attachmentAssetIds, []);
  const final = await x.ask('FOLLOW');
  assert.deepEqual(final.snapshot.analysisAssetIds, [b, a]);
  await x.restore('reordered');
  assert.deepEqual(x.draft(final).editContext.attachmentAssetIds, [b, a]);
});

test('rejects edited scope, target, binding, credential or attachment mismatches and a queued key rotation before dispatch', async t => {
  const x = fixture(t);
  const shot = await x.shot();
  const source = await x.ask('SOURCE', { attachmentAssetIds: [shot] });
  const other = x.invoke('conversation.create');
  const project = x.project();
  const projected = x.send(project.conversationId); await x.idle();
  const input = { ...x.input(source, 'CHANGE'), attachmentAssetIds: [shot] };
  const before = x.store().exportData();
  assert.throws(() => x.draft(projected), /普通对话/);
  assert.throws(() => x.draft({ ...source, userMessageId: 'other' }), /核对/);
  for (const fields of [{ conversationId: other.id }, { replaceTaskId: projected.id, conversationId: projected.conversationId },
    { editFromTaskId: source.id }, { editContextToken: x.draft(source, false).editContext.token },
    { projectId: project.id }, { materialBatchId: 'fake' }, { runId: 'fake' }, { purpose: 'batch' }, { kind: 'image' },
    { referenceAssetIds: [shot] }, { attachmentAssetIds: ['missing'] }, { documentIds: ['missing'] }, { confirmedProvider: null }]) {
    assert.throws(() => x.send(x.id, { ...input, ...fields }));
  }
  for (const key of Object.keys(input.confirmedProvider)) {
    const target = { ...input.confirmedProvider };
    delete target[key];
    assert.throws(() => x.send(x.id, { ...input, confirmedProvider: target }), /核对发送目标/);
    assert.throws(() => x.send(x.id, { ...input, confirmedProvider: { ...target, [key]: 'stale' } }), /核对发送目标/);
  }
  const file = path.join(x.store().assetsDirectory, x.store().get('assets', shot).fileName);
  fs.writeFileSync(file, Buffer.concat([PNG, Buffer.from('swapped')]));
  assert.throws(() => x.send(x.id, input), /图片内容已变化/);
  fs.writeFileSync(file, PNG);
  assert.deepEqual(x.store().exportData(), before);
  const queued = x.send(x.id, input);
  x.invoke('provider.save', { ...x.provider, apiKey: 'test-only-new' });
  await x.idle();
  assert.equal(x.store().get('tasks', queued.id).status, 'failed');
  assert.equal(x.chats.length, 2);
  assert.equal(x.rows()[0].content, 'SOURCE');
});

test('transaction failure before or after dispatch cannot erase a good answer or create duplicate billing', async t => {
  const x = fixture(t), source = await x.ask('GOOD'), store = x.store();
  const before = x.rows(), put = store.put;
  const input = { ...x.input(source, 'NEW'), requestId: 'atomic' };
  try {
    store.put = (table, row) => {
      if (table === 'conversations') throw Error('submit rollback');
      return put(table, row);
    };
    assert.throws(() => x.send(x.id, input), /submit rollback/);
    assert.deepEqual(x.rows(), before);
    assert.equal(x.state().tasks.length, 1);
    store.put = (table, row) => {
      if (table === 'tasks' && row.status === 'succeeded') throw Error('completion rollback');
      return put(table, row);
    };
    const result = await x.ask('NEW', input);
    assert.equal(x.send(x.id, input).id, result.id);
    assert.equal(x.state().tasks.at(-1).status, 'uncertain');
    assert.deepEqual(x.rows(), before);
    assert.equal(x.chats.length, 2);
  } finally { store.put = put; }
});

test('backup rejects orphan, redirected, forged, detached and mismatched replacement links', async t => {
  const x = fixture(t), doc = await x.doc('original');
  const first = await x.ask('FIRST', { documentIds: [doc] });
  const source = await x.ask('SOURCE');
  const revision = await x.ask('NEW', x.input(source, 'NEW'));
  const store = x.store(), actual = store.get('tasks', revision.id);
  const corruptions = [{ replaceTaskId: first.id }, { replaceTaskId: 'orphan' }, { replaceTaskId: null },
    { replaceRequestHash: '0'.repeat(64) }, { replaceLinkHash: null }, { assistantMessageId: source.assistantMessageId },
    { conversationId: 'other' }, { purpose: 'batch' }, { snapshot: { ...actual.snapshot, prompt: 'altered' } }];
  for (const [index, corruption] of corruptions.entries()) {
    store.put('tasks', { ...actual, ...corruption });
    const destination = path.join(x.outputDirectory, 'invalid-' + index);
    await assert.rejects(createBackup({ store, destination }), { code: 'INVALID_BACKUP' });
  }
  store.put('tasks', actual);
  const old = store.get('tasks', first.id), question = store.get('messages', revision.userMessageId);
  store.put('tasks', { ...old, requestId: revision.requestId });
  await assert.rejects(createBackup({ store, destination: path.join(x.outputDirectory, 'duplicate') }), { code: 'INVALID_BACKUP' });
  store.put('tasks', old);
  await x.ask('FIRST2', x.input(first, 'FIRST2'));
  store.put('messages', { ...question, documentIds: [doc] });
  await assert.rejects(createBackup({ store, destination: path.join(x.outputDirectory, 'local') }), { code: 'INVALID_BACKUP' });
  store.put('messages', question);
  const other = x.invoke('conversation.create').id;
  const foreign = x.send(other, { prompt: 'UNRELATED' }); await x.idle();
  const foreignRow = store.get('messages', foreign.userMessageId);
  store.put('messages', { ...foreignRow, taskId: revision.id });
  assert.equal(x.rows(other)[0].content, 'UNRELATED');
  await assert.rejects(createBackup({ store, destination: path.join(x.outputDirectory, 'foreign') }), { code: 'INVALID_BACKUP' });
  store.put('messages', foreignRow);
  await x.restore('valid');
  assert.deepEqual(x.draft(revision).documentIds, []);
  assert.equal(x.rows()[2].taskId, revision.id);
});
