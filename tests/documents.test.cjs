'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { docx, pdf, zip } = require('./fixtures/document-fixtures.cjs');
// Lazy loading lets the initial RED report the missing public contract per test.
const parser = () => require('../core/documents.cjs');
const parse = (name, bytes) => parser().readDocument({ name, bytes });

// Catches returning container bytes, missing unicode decoding, or changed metadata.
test('TXT and Markdown preserve text with normalized newlines and basename metadata', async () => {
  const bytes = Buffer.from('\ufeff# 中文 brief\r\nBody 😀');
  const result = await parse('C:\\private\\brief.MD', bytes);
  assert.deepEqual(result, { fileName: 'brief.MD', format: 'md', bytes: bytes.length, text: '# 中文 brief\nBody 😀', charCount: 18 });
  assert.equal((await parse('brief.txt', Buffer.from('plain text'))).text, 'plain text');
});
test('extracts actual DOCX XML and PDF text fixtures', async () => {
  assert.equal((await parse('brief.docx', docx())).text.trim(), 'Document fixture: 中文 brief.');
  assert.equal((await parse('brief.pdf', pdf())).text.trim(), 'PDF fixture brief.');
  assert.equal((await parse('中文.pdf', pdf({ chinese: true }))).text, '中文');
  assert.equal((await parse('中文-cmap.pdf', pdf({ chinese: 'predefined' }))).text, '中文');
});
test('rejects unsupported, legacy, malformed and empty files', async () => {
  for (const [name, bytes] of [['old.doc', Buffer.from('old')], ['x.exe', Buffer.from('x')], ['x.docx', Buffer.from('bad zip')], ['x.docx', zip({ 'word/document.xml': '<broken>' })], ['x.pdf', Buffer.from('not pdf')], ['empty.txt', Buffer.from(' \n')], ['binary.txt', Buffer.from([0xff, 0, 1])]]) {
    await assert.rejects(parse(name, bytes), error => error.safe === true);
  }
});
test('rejects encrypted PDFs and image-only PDFs without OCR', async () => {
  await assert.rejects(parse('locked.pdf', pdf({ encrypted: true })), /加密|密码/);
  await assert.rejects(parse('scan.pdf', pdf({ scanned: true })), /文本|扫描/);
});
test('enforces byte, text, DOCX expansion and PDF page limits without truncation', async () => {
  const { MAX_DOCUMENT_BYTES, MAX_DOCUMENT_CHARS, MAX_DOCUMENTS, MAX_DOCUMENT_CONTEXT_CHARS } = parser();
  assert.equal(MAX_DOCUMENT_BYTES, 10485760); assert.equal(MAX_DOCUMENT_CHARS, 100000); assert.equal(MAX_DOCUMENTS, 6); assert.equal(MAX_DOCUMENT_CONTEXT_CHARS, 200000);
  await assert.rejects(parse('big.txt', Buffer.alloc(10485761, 97)), /10|大小/);
  assert.equal((await parse('exact.txt', Buffer.alloc(100000, 97))).charCount, 100000);
  await assert.rejects(parse('long.txt', Buffer.alloc(100001, 97)), /字符|文本/);
  await assert.rejects(parse('long.docx', docx('a'.repeat(100001))), /字符|文本/);
  await assert.rejects(parse('bomb.docx', docx('brief', { 'word/media/bomb.bin': 'x'.repeat(33 * 1024 * 1024) })), /展开|解压|大小/);
  await assert.rejects(parse('pages.pdf', pdf({ pages: 301 })), /页/);
  await assert.rejects(parse('long.pdf', pdf({ text: 'a'.repeat(100001) })), /字符|文本/);
  assert.equal((await parse('exact.pdf', pdf({ text: 'a'.repeat(100000) }))).charCount, 100000);
});
async function importerFixture(t, choices) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'document-import-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const calls = [];
  const { createDocumentImporter } = require('../app/native-documents.cjs');
  const importer = createDocumentImporter({ dialog: { async showOpenDialog(_window, options) { calls.push(options); return { canceled: !choices.length, filePaths: choices.map(name => path.join(directory, name)) }; } }, getWindow: () => undefined });
  return { directory, importer, calls };
}
test('native picker returns parsed records with no id or host path and supports cancellation', async t => {
  const choices = ['brief.txt']; const f = await importerFixture(t, choices);
  await fs.writeFile(path.join(f.directory, 'brief.txt'), 'Native brief');
  assert.deepEqual(await f.importer.importDocuments({ limit: 2 }), [{ fileName: 'brief.txt', format: 'txt', bytes: 12, text: 'Native brief', charCount: 12 }]);
  assert.deepEqual(f.calls[0].properties, ['openFile', 'multiSelections']);
  assert.deepEqual(f.calls[0].filters[0].extensions, ['txt', 'md', 'docx', 'pdf']);
  choices.length = 0; assert.deepEqual(await f.importer.importDocuments(), []);
});
test('native picker rejects count, total text and non-regular or oversized files before returning any records', async t => {
  const choices = ['a.txt', 'b.txt', 'c.txt']; const f = await importerFixture(t, choices);
  await assert.rejects(f.importer.importDocuments({ limit: 2 }), /数量|最多/);
  for (const name of choices) await fs.writeFile(path.join(f.directory, name), 'x'.repeat(70000));
  await assert.rejects(f.importer.importDocuments(), /总|200000/);
  choices.splice(0, choices.length, 'large.txt');
  const handle = await fs.open(path.join(f.directory, 'large.txt'), 'w'); await handle.truncate(10485761); await handle.close();
  await assert.rejects(f.importer.importDocuments(), /10|大小/);
  choices[0] = 'directory.txt'; await fs.mkdir(path.join(f.directory, 'directory.txt'));
  await assert.rejects(f.importer.importDocuments(), /文件|读取/);
  await assert.rejects(f.importer.importDocuments({ limit: 0 }), /数量|最多/);
});
