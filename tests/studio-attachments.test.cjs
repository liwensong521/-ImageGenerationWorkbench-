'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, PNG } = require('./helpers/batch.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');

function fixture(t, { vision = true, adapter = {}, documentText = 'STUDIO_ATTACHMENT_TEXT' } = {}) {
  const x = setup(t, adapter, {
    importImages: async ({ limit }) => Array.from({ length: limit }, () => ({ bytes: PNG, name: '截图.png' })),
    importDocuments: async ({ limit }) => Array.from({ length: limit }, () => ({
      fileName: '说明.md', format: 'md', text: documentText, charCount: documentText.length, bytes: Buffer.byteLength(documentText),
    })),
  });
  x.invoke('model.save', { ...x.chat, vision });
  const c = x.invoke('conversation.create');
  return Object.assign(x, {
    turn: options => x.send(c.id, options),
    shots: async (limit = 1) => (await x.invoke('asset.import', { purpose: 'analysis', limit })).map(row => row.id),
    docs: async (limit = 1) => (await x.invoke('document.import', { limit })).map(row => row.id),
    reuse: task => x.invoke('task.reuse', { id: task.id }),
    state: () => x.invoke('state.get'),
  });
}

test('studio mixed attachments hydrate once, persist only IDs on each user message, retry just the selected turn', async t => {
  const x = fixture(t);
  const a = await x.shots(), b = await x.shots(), d = await x.docs();
  const first = x.turn({ requestId: 'studio-mixed', attachmentAssetIds: a, documentIds: d, prompt: '' });
  assert.equal(first.snapshot.prompt, '请分析所附资料，概括主要内容。');
  assert.deepEqual(first.snapshot.referenceAssetIds, []);
  assert.throws(() => x.invoke('asset.delete', { id: a[0] }), /正在使用/);
  assert.equal(x.turn({ requestId: 'studio-mixed', attachmentAssetIds: a, documentIds: d }).id, first.id);
  await x.idle();
  assert.equal(x.calls.length, 1);
  const messages = x.calls[0].messages;
  assert.equal(messages[0].role, 'system');
  assert.match(messages.at(-1).content[0].text, /STUDIO_ATTACHMENT_TEXT/);
  assert.ok(messages.at(-1).content[1].image_url.url.startsWith('data:image/png;base64,'));
  const second = x.turn({ attachmentAssetIds: b, prompt: '补充截图' }); await x.idle();
  assert.deepEqual(second.snapshot.analysisAssetIds, [...a, ...b]);
  assert.deepEqual(second.snapshot.documentIds, d);
  assert.deepEqual(x.reuse(second).attachmentAssetIds, b);
  assert.deepEqual(x.reuse(second).documentIds, []);
  assert.deepEqual(x.reuse(first).documentIds, d);
  const third = x.turn({ attachmentAssetIds: b, documentIds: d }); await x.idle();
  assert.equal(JSON.stringify(x.calls.at(-1).messages).split('STUDIO_ATTACHMENT_TEXT').length - 1, 1);
  assert.equal(JSON.stringify(x.calls.at(-1).messages).split('data:image/png;base64,').length - 1, 2);
  const state = x.state();
  assert.deepEqual(state.messages.find(m => m.id === third.userMessageId).assetIds, b);
  assert.deepEqual(state.messages.find(m => m.id === third.userMessageId).documentIds, d);
  assert.doesNotMatch(JSON.stringify(state), /STUDIO_ATTACHMENT_TEXT|data:image\//);
  assert.equal(state.projects.length + state.planVersions.length + state.batchRuns.length, 0);
  const other = x.invoke('conversation.create');
  x.send(other.id); await x.idle();
  assert.doesNotMatch(JSON.stringify(x.calls.at(-1).messages), /STUDIO_ATTACHMENT_TEXT|data:image\//);
});

test('non-vision chat accepts document-only; screenshots require vision on this and subsequent turns', async t => {
  const x = fixture(t, { vision: false });
  const d = await x.docs(), a = await x.shots();
  x.turn({ documentIds: d }); await x.idle();
  assert.match(JSON.stringify(x.calls[0].messages), /STUDIO_ATTACHMENT_TEXT/);
  assert.throws(() => x.turn({ attachmentAssetIds: a }), /图片理解/);
  x.invoke('model.save', { ...x.chat, vision: true });
  x.turn({ attachmentAssetIds: a }); await x.idle();
  x.invoke('model.save', { ...x.chat, vision: false });
  assert.throws(() => x.turn(), /图片理解/);
  assert.equal(x.calls.length, 2);
  assert.equal(x.state().tasks.length, 2);
});

test('invalid IDs and scopes fail before enqueue; analysis and image-generation limits are separate', async t => {
  const x = fixture(t);
  const a = await x.shots(12), d = await x.docs(6);
  for (const bad of [null, 'bad', ['missing'], [a[0], a[0]], [...a, 'one-more']])
    assert.throws(() => x.turn({ attachmentAssetIds: bad }));
  for (const bad of [null, 1, ['missing'], [d[0], d[0]], [...d, 'one-more']])
    assert.throws(() => x.turn({ documentIds: bad }));
  assert.throws(() => x.turn({ prompt: '' }), /提示词/);
  const image = { kind: 'image', modelBindingId: x.image.id };
  assert.throws(() => x.turn({ ...image, attachmentAssetIds: a }), /文字对话/);
  assert.throws(() => x.turn({ ...image, documentIds: d }), /文字对话/);
  assert.throws(() => x.turn({ ...image, referenceAssetIds: a.slice(0, 5) }), /4 张/);
  assert.throws(() => x.turn({ referenceAssetIds: [a[0]] }), /参考图/);
  const p = x.project();
  assert.throws(() => x.send(p.conversationId, { documentIds: d }), /素材助手/);
  assert.equal(x.calls.length + x.state().tasks.length, 0);
  x.turn({ attachmentAssetIds: a, documentIds: d }); await x.idle();
  assert.equal(x.calls[0].messages.at(-1).content.filter(row => row.type === 'image_url').length, 12);
  const task = x.turn({ ...image, referenceAssetIds: a.slice(0, 4) }); await x.idle();
  assert.deepEqual(task.snapshot.referenceAssetIds, a.slice(0, 4));
  assert.equal(task.snapshot.documentIds, undefined);
  assert.equal(task.snapshot.analysisAssetIds, undefined);
});

test('cumulative document limits reject locally without silently reducing earlier context', async t => {
  const x = fixture(t, { documentText: 'a'.repeat(80000) });
  for (let i = 0; i < 2; i++) { x.turn({ documentIds: await x.docs() }); await x.idle(); }
  const documentIds = await x.docs();
  assert.throws(() => x.turn({ documentIds }), /200000/);
  assert.equal(x.state().tasks.length, 2);
  assert.equal(x.calls.length, 2);
});

test('failed chat does not leak its attachments into future requests, reuse explicitly restores them', async t => {
  const calls = [];
  const x = fixture(t, { adapter: { chat: async request => {
    calls.push(request);
    if (calls.length === 1) throw Error('interrupted');
    return { text: 'ok' };
  } } });
  const a = await x.shots(), d = await x.docs();
  const first = x.turn({ attachmentAssetIds: a, documentIds: d }); await x.idle();
  x.turn(); await x.idle();
  assert.doesNotMatch(JSON.stringify(calls[1].messages), /STUDIO_ATTACHMENT_TEXT|data:image\//);
  assert.deepEqual(x.reuse(first).attachmentAssetIds, a);
  assert.deepEqual(x.reuse(first).documentIds, d);
  x.invoke('asset.delete', { id: a[0] });
  assert.deepEqual(x.reuse(first).missingAttachmentAssetIds, a);
  assert.deepEqual(x.reuse(first).missingDocumentIds, []);
  assert.equal(calls.length, 2);
});

test('studio attachment backup roundtrip preserves documents and images without any implicit resend', async t => {
  const x = fixture(t);
  const a = await x.shots(), d = await x.docs();
  const task = x.turn({ attachmentAssetIds: a, documentIds: d }); await x.idle();
  const destination = path.join(x.outputDirectory, 'studio-roundtrip');
  await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination });
  x.reopen();
  assert.equal(x.calls.length, 1);
  assert.deepEqual(x.reuse(task).attachmentAssetIds, a);
  assert.deepEqual(x.reuse(task).documentIds, d);
  x.turn(); await x.idle();
  assert.match(JSON.stringify(x.calls[1].messages), /STUDIO_ATTACHMENT_TEXT/);
  assert.match(JSON.stringify(x.calls[1].messages), /data:image\/png/);
});
