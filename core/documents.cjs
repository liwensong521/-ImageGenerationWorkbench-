'use strict';
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;
const MAX_DOCUMENT_CHARS = 100000;
const MAX_DOCUMENTS = 6;
const MAX_DOCUMENT_CONTEXT_CHARS = 200000;
const PARSE_TIMEOUT_MS = 15000;
const fail = message => Object.assign(new Error(message), { safe: true });

function extractInWorker(format, bytes) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, 'document-worker.cjs'), {
      workerData: { format, bytes, maxChars: MAX_DOCUMENT_CHARS },
      resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
    });
    let settled = false;
    const finish = (error, text) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      // Always await termination: no orphan parser remains after a timeout/error.
      worker.terminate().finally(() => error ? reject(error) : resolve(text));
    };
    const timer = setTimeout(() => finish(fail('文档解析超时，请缩小文档后重试。')), PARSE_TIMEOUT_MS);
    worker.once('message', result => finish(result.error ? fail(result.error) : null, result.text));
    worker.once('error', () => finish(fail('文档解析失败，文件可能损坏或内容过于复杂。')));
    worker.once('exit', () => { if (!settled) finish(fail('文档解析失败，文件可能损坏或内容过于复杂。')); });
  });
}

async function readDocument({ name, bytes } = {}) {
  if (typeof name !== 'string' || !name.trim() || name.includes('\0')) throw fail('文档文件名无效。');
  const fileName = path.basename(name.replace(/\\/g, '/'));
  const format = path.extname(fileName).slice(1).toLowerCase();
  if (!['txt', 'md', 'docx', 'pdf'].includes(format)) throw fail(format === 'doc' ? '不支持旧版 .doc，请另存为 DOCX 后导入。' : '仅支持 TXT、MD、DOCX 和文本型 PDF 文档。');
  if (!(bytes instanceof Uint8Array)) throw fail('文档文件内容无效。');
  if (bytes.byteLength > MAX_DOCUMENT_BYTES) throw fail('文档大小不能超过 10 MB。');
  if (!bytes.byteLength) throw fail('文档没有可读取的文本。');
  let text;
  if (format === 'txt' || format === 'md') {
    try {
      const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
      text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    } catch { throw fail('文本文档编码无效，请保存为 UTF-8 后重试。'); }
    if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw fail('文档包含二进制内容，无法作为文本导入。');
  } else {
    text = await extractInWorker(format, bytes);
  }
  text = text.replace(/^\ufeff/, '').replace(/\r\n?/g, '\n');
  if (!text.trim()) throw fail(format === 'pdf' ? 'PDF 没有可提取的文本，扫描件请先进行 OCR。' : '文档没有可读取的文本。');
  if (text.length > MAX_DOCUMENT_CHARS) throw fail('文档文本不能超过 100000 个字符，请拆分后导入。');
  return { fileName, format, bytes: bytes.byteLength, text, charCount: text.length };
}
module.exports = { readDocument, MAX_DOCUMENT_BYTES, MAX_DOCUMENT_CHARS, MAX_DOCUMENTS, MAX_DOCUMENT_CONTEXT_CHARS };
