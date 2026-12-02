'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { readDocument, MAX_DOCUMENT_BYTES, MAX_DOCUMENTS, MAX_DOCUMENT_CONTEXT_CHARS } = require('../core/documents.cjs');
const fail = message => Object.assign(new Error(message), { safe: true });

async function readBounded(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const stat = await handle.stat();
    if (!stat.isFile()) throw fail('所选项目不是普通文档文件。');
    if (stat.size > MAX_DOCUMENT_BYTES) throw fail('文档大小不能超过 10 MB。');
    // Use the opened handle, not a second path lookup, and cap allocation/read even
    // if the selected file grows between stat and read.
    const bytes = Buffer.alloc(stat.size + 1); let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (offset > stat.size || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw fail('文档在读取时发生变化，请重新导入。');
    return bytes.subarray(0, offset);
  } catch (error) { if (error.safe) throw error; throw fail('无法读取所选文档，请检查文件和读取权限。'); }
  finally { await handle?.close(); }
}
function createDocumentImporter({ dialog, getWindow }) {
  let importing = false;
  return {
    async importDocuments({ limit = MAX_DOCUMENTS } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > MAX_DOCUMENTS) throw fail('文档数量无效，最多可导入 6 个文档。');
      if (importing) throw fail('文档正在导入，请稍候。');
      importing = true;
      try {
        const selected = await dialog.showOpenDialog(getWindow(), {
          title: '导入参考文档', properties: ['openFile', 'multiSelections'],
          filters: [{ name: '文档', extensions: ['txt', 'md', 'docx', 'pdf'] }],
        });
        if (selected.canceled || !selected.filePaths?.length) return [];
        if (selected.filePaths.length > limit) throw fail(`文档数量超出限制，本次最多可导入 ${limit} 个。`);
        const documents = []; let total = 0;
        for (const filePath of selected.filePaths) {
          const record = await readDocument({ name: path.basename(filePath), bytes: await readBounded(filePath) });
          total += record.charCount;
          if (total > MAX_DOCUMENT_CONTEXT_CHARS) throw fail('文档总文本不能超过 200000 个字符，请减少文档。');
          documents.push(record);
        }
        return documents;
      } finally { importing = false; }
    },
  };
}
module.exports = { createDocumentImporter };
