'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const MAX_EXPANDED_BYTES = 32 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 2048;
const MAX_PDF_PAGES = 300;
const fail = message => Object.assign(new Error(message), { safe: true });

// Validate advertised AND actual expanded sizes before Mammoth materializes XML.
// Reading every entry also catches invalid deflate streams and truncated archives.
async function validateDocx(bytes) {
  const yauzl = require('yauzl');
  const archive = await new Promise((resolve, reject) => yauzl.fromBuffer(bytes, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => error ? reject(error) : resolve(zip)));
  let entries = 0, declared = 0, expanded = 0; const names = new Set();
  try {
    await new Promise((resolve, reject) => {
      archive.on('error', reject); archive.on('end', resolve);
      archive.on('entry', entry => {
        (async () => {
          if (++entries > MAX_ZIP_ENTRIES || (declared += entry.uncompressedSize) > MAX_EXPANDED_BYTES) throw fail('DOCX 解压后大小或条目数量超出限制。');
          if (entry.generalPurposeBitFlag & 1) throw fail('不支持加密的 DOCX 文档。');
          if (names.has(entry.fileName)) throw fail('DOCX 文件结构无效。');
          names.add(entry.fileName);
          const stream = await new Promise((res, rej) => archive.openReadStream(entry, (error, value) => error ? rej(error) : res(value)));
          for await (const chunk of stream) { expanded += chunk.length; if (expanded > MAX_EXPANDED_BYTES) { stream.destroy(); throw fail('DOCX 解压后大小超出限制。'); } }
          archive.readEntry();
        })().catch(reject);
      });
      archive.readEntry();
    });
    if (!names.has('[Content_Types].xml') || !names.has('word/document.xml')) throw fail('DOCX 文件结构无效或损坏。');
  } finally { archive.close(); }
}
async function extractDocx(bytes) {
  await validateDocx(bytes);
  const { value } = await require('mammoth').extractRawText({ buffer: bytes });
  if (value.length > workerData.maxChars) throw fail('文档文本不能超过 100000 个字符，请拆分后导入。');
  return value;
}
async function extractPdf(bytes) {
  if (bytes.subarray(0, 5).toString() !== '%PDF-') throw fail('PDF 文件格式无效或损坏。');
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const path = require('node:path');
  const assets = path.dirname(require.resolve('pdfjs-dist/package.json')).replace(/\\/g, '/');
  const task = pdfjs.getDocument({
    cMapUrl: `${assets}/cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${assets}/standard_fonts/`,
    wasmUrl: `${assets}/wasm/`,
    data: new Uint8Array(bytes), isEvalSupported: false, useSystemFonts: false,
    disableFontFace: true, useWorkerFetch: false, stopAtErrors: true,
    isOffscreenCanvasSupported: false, isImageDecoderSupported: false, verbosity: 0,
  });
  // Even empty-password encryption is unsupported, not just locked documents.
  task.onPassword = () => { task.destroy(); };
  let document;
  try {
    document = await task.promise;
    if ((await document.getMetadata()).info.EncryptFilterName) throw fail('不支持加密或需要密码的 PDF。');
    if (document.numPages > MAX_PDF_PAGES) throw fail('PDF 不能超过 300 页，请拆分后导入。');
    const pieces = []; let length = 0, separator = '';
    const append = text => { length += text.length; if (length > workerData.maxChars) throw fail('文档文本不能超过 100000 个字符，请拆分后导入。'); pieces.push(text); };
    for (let number = 1; number <= document.numPages; number++) {
      const page = await document.getPage(number);
      const reader = page.streamTextContent({ includeMarkedContent: false }).getReader();
      try {
        while (true) {
          const chunk = await reader.read(); if (chunk.done) break;
          for (const item of chunk.value.items) {
            if (typeof item.str !== 'string') continue;
            if (item.str) { append(separator); append(item.str); separator = ' '; }
            if (item.hasEOL) separator = '\n';
          }
        }
      } finally { await reader.cancel(new Error('Document extraction finished')); page.cleanup(); }
      if (pieces.length) separator = '\n';
    }
    return pieces.join('').trim();
  } catch (error) {
    if (error.name === 'PasswordException' || /password|destroyed/i.test(error.message)) throw fail('不支持加密或需要密码的 PDF。');
    throw error;
  } finally { await task.destroy(); }
}
(async () => {
  try {
    const bytes = Buffer.from(workerData.bytes);
    const text = workerData.format === 'docx' ? await extractDocx(bytes) : await extractPdf(bytes);
    parentPort.postMessage({ text });
  } catch (error) { parentPort.postMessage({ error: error.safe ? error.message : '文档解析失败，文件格式无效或文件已损坏。' }); }
})();
