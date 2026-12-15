const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { setup, candidate } = require('./helpers/batch.cjs');
const doc = (text = '需要金币图标和任务面板。', fileName = '需求.md') => ({ fileName, format: 'md', text, charCount: text.length, bytes: Buffer.byteLength(text) });
const chat = (x, p, extra = {}) => x.invoke('project.chat', { projectId: p.id, modelBindingId: x.chat.id, requestId: crypto.randomUUID(), prompt: '请阅读文档', ...extra });
const payloadText = call => call.messages.map(m => typeof m.content === 'string' ? m.content : m.content.filter(p => p.type === 'text').map(p => p.text).join('\n')).join('\n');

test('documents import as metadata, send without vision, and remain readable after reopening', async t => {
  const x = setup(t, {}, { importDocuments: async () => [doc()] }); const p = x.project();
  const [d] = await x.invoke('document.import');
  assert.equal(d.fileName, '需求.md'); assert.equal(d.text, undefined);
  assert.equal(x.invoke('document.get', { id: d.id }).text, '需要金币图标和任务面板。');
  const task = chat(x, p, { documentIds: [d.id], prompt: '' }); await x.idle();
  assert.match(payloadText(x.calls[0]), /需要金币图标和任务面板。/);
  assert.deepEqual(x.invoke('state.get').messages.find(m => m.id === task.userMessageId).documentIds, [d.id]);
  assert.deepEqual(task.snapshot.documentIds, [d.id]);
  assert.equal(x.invoke('state.get').documents[0].text, undefined);
  x.reopen(); assert.equal(x.invoke('document.get', { id: d.id }).text, '需要金币图标和任务面板。');
});

test('document-only 新素材 creates a fresh list scope; 补充当前 stays in the selected scope', async t => {
  let contents = 'ORIGINAL_DOCUMENT_ONLY_MATERIALS';
  const x = setup(t, {}, { importDocuments: async () => [doc(contents)] });
  const p = x.project();
  const initial = x.invoke('state.get').projects.find(row => row.id === p.id);
  const oldId = initial.activeBatchId;
  const [oldDoc] = await x.invoke('document.import');
  const initialTask = chat(x, p, { materialBatchId: oldId, attachmentMode: 'new', documentIds: [oldDoc.id] });
  await x.idle();
  assert.equal(initialTask.materialBatchId, oldId, 'first upload uses the empty v1 scope');

  contents = 'SUPPLEMENT_ONLY_MATERIALS';
  const [supplementDoc] = await x.invoke('document.import');
  const supplement = chat(x, p, { materialBatchId: oldId, attachmentMode: 'current', documentIds: [supplementDoc.id] });
  await x.idle();
  assert.equal(supplement.materialBatchId, oldId);
  assert.match(payloadText(x.calls.at(-1)), /ORIGINAL_DOCUMENT_ONLY_MATERIALS/);

  contents = 'NEW_INDEPENDENT_MATERIALS';
  const [newDoc] = await x.invoke('document.import');
  const input = { materialBatchId: oldId, attachmentMode: 'new', documentIds: [newDoc.id], requestId: 'new-materials-from-document' };
  const fresh = chat(x, p, input);
  await x.idle();
  const updated = x.invoke('state.get').projects.find(row => row.id === p.id);
  assert.equal(updated.activeBatchId, fresh.materialBatchId);
  assert.notEqual(fresh.materialBatchId, oldId);
  assert.equal(updated.materialBatches.length, 2);
  assert.equal(fresh.requestedMaterialBatchId, oldId);
  assert.match(payloadText(x.calls.at(-1)), /NEW_INDEPENDENT_MATERIALS/);
  assert.doesNotMatch(payloadText(x.calls.at(-1)), /ORIGINAL_DOCUMENT_ONLY_MATERIALS|SUPPLEMENT_ONLY_MATERIALS/);
  assert.equal(chat(x, p, input).id, fresh.id, 'retry reuses the original accepted task');
  await x.idle();
  assert.equal(x.calls.length, 3);
});

test('history older than 12 turns pins document content exactly once for chat and plan generation', async t => {
  const x = setup(t, {}, { importDocuments: async () => [doc('UNIQUE_REQUIREMENT_485')] }); const p = x.project();
  const [d] = await x.invoke('document.import'); chat(x, p, { documentIds: [d.id] }); await x.idle();
  for (let i = 0; i < 8; i++) { chat(x, p, { prompt: '继续讨论' }); await x.idle(); }
  chat(x, p, { documentIds: [d.id] }); await x.idle();
  assert.equal(payloadText(x.calls.at(-1)).split('UNIQUE_REQUIREMENT_485').length - 1, 1);
  x.generate(p.id); await x.idle();
  assert.equal(payloadText(x.calls.at(-1)).split('UNIQUE_REQUIREMENT_485').length - 1, 1);
});

test('document-only upload accompanying a generate request remains a discussion and is idempotent', async t => {
  const x = setup(t, {}, { importDocuments: async () => [doc()] }); const p = x.project(); const [d] = await x.invoke('document.import');
  const task = chat(x, p, { documentIds: [d.id], prompt: '生成图片指令文档', requestId: 'doc-attachment-once' }); await x.idle();
  const repeated = chat(x, p, { documentIds: [d.id], prompt: '生成图片指令文档', requestId: 'doc-attachment-once' });
  assert.equal(task.purpose, 'planning-chat'); assert.equal(repeated.id, task.id); assert.equal(x.calls.length, 1);
});

test('document import is atomic on invalid records or remaining slot overflow', async t => {
  let selection = [doc(), doc('', 'empty.md')]; const x = setup(t, {}, { importDocuments: async () => selection });
  await assert.rejects(x.invoke('document.import'), /文档|文本/);
  assert.equal(x.invoke('state.get').documents.length, 0);
  selection = [doc(), doc('第二个')]; await assert.rejects(x.invoke('document.import', { limit: 1 }), /1/);
  assert.equal(x.invoke('state.get').documents.length, 0);
  selection = []; assert.deepEqual(await x.invoke('document.import'), []);
});

test('invalid, duplicate, excessive and missing document ids reject before any task exists', async t => {
  const x = setup(t); const p = x.project();
  for (const documentIds of [['missing'], ['one', 'one'], Array.from({ length: 7 }, (_, i) => `doc-${i}`), 'wrong']) assert.throws(() => chat(x, p, { documentIds }));
  assert.equal(x.invoke('state.get').tasks.length, 0);
});

test('document context overflow rejects before creating a new task, without silently dropping old files', async t => {
  let n = 0; const x = setup(t, {}, { importDocuments: async () => [doc(String(++n).repeat(80000))] }); const p = x.project();
  for (let i = 0; i < 2; i++) { const [d] = await x.invoke('document.import'); chat(x, p, { documentIds: [d.id] }); await x.idle(); }
  const [third] = await x.invoke('document.import');
  assert.throws(() => chat(x, p, { documentIds: [third.id] }), /200000|20 万/);
  assert.equal(x.invoke('state.get').tasks.length, 2);
});

test('backup roundtrip preserves extracted documents and permits continued discussion', async t => {
  const { createBackup, restoreBackup } = require('../core/backup.cjs');
  const x = setup(t, {}, { importDocuments: async () => [doc()] }); const p = x.project(); const [d] = await x.invoke('document.import');
  chat(x, p, { documentIds: [d.id] }); await x.idle();
  const destination = path.join(x.outputDirectory, 'document-backup'); await createBackup({ store: x.store(), destination });
  await restoreBackup({ store: x.store(), source: destination }); x.reopen();
  chat(x, p); await x.idle(); assert.match(payloadText(x.calls.at(-1)), /需要金币图标和任务面板。/);
  assert.equal(x.invoke('document.get', { id: d.id }).fileName, '需求.md');
});


test('a failed or uncertain upload keeps its documents available to an explicit follow-up', async t => {
  const calls = [];
  const x = setup(t, { chat: async input => {
    calls.push(input);
    if (calls.length === 1) throw new Error('connection interrupted');
    return { text: '已经阅读需求文档。' };
  } }, { importDocuments: async () => [doc('RETAINED_AFTER_INTERRUPTION')] });
  const p = x.project(); const [d] = await x.invoke('document.import');
  const first = chat(x, p, { documentIds: [d.id] }); await x.idle();
  assert.notEqual(x.invoke('state.get').tasks.find(task => task.id === first.id).status, 'succeeded');
  const second = chat(x, p, { prompt: '请重新阅读刚才的文档' }); await x.idle();
  assert.deepEqual(second.snapshot.documentIds, [d.id]);
  assert.equal(payloadText(calls[1]).split('RETAINED_AFTER_INTERRUPTION').length - 1, 1);
  assert.equal(calls.length, 2, 'only the explicit follow-up creates another request');
});
