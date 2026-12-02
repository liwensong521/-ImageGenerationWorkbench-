'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { checkOutputDirectory, sanitizeName } = require('../core/output.cjs');
const fail = message => Object.assign(new Error(message), { safe: true });
const identity = value => process.platform === 'win32' ? value.toLowerCase() : value;
const contained = (root, child) => {
  const relative = path.relative(identity(root), identity(child));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

// Capabilities live only in this main-process closure. No caller-supplied path
// authorizes writes, and neither the map nor its tokens is persisted in store.
function createNativeOutput({ store, dialog, shell, getWindow }) {
  const authorizations = new Map();
  const safety = { dataDirectory: store.directory, assetsDirectory: store.assetsDirectory };
  return {
    async pickOutputDirectory() {
      const result = await dialog.showOpenDialog(getWindow(), { title: '选择批量图片保存目录', properties: ['openDirectory', 'createDirectory'] });
      if (result.canceled || !result.filePaths?.[0]) return { canceled: true };
      const directory = await checkOutputDirectory(result.filePaths[0], safety);
      const authorizationId = randomUUID();
      authorizations.set(authorizationId, directory);
      return { directory, authorizationId };
    },
    async validateOutputDirectory({ directory, authorizationId } = {}) {
      const authorized = authorizations.get(authorizationId);
      if (typeof directory !== 'string' || !authorized || identity(directory) !== identity(authorized)) throw fail('目录授权无效，请重新选择输出目录。');
      const canonical = await checkOutputDirectory(directory, safety);
      if (identity(canonical) !== identity(authorized)) throw fail('目录已改变，请重新选择输出目录。');
      return canonical;
    },
    invalidateOutputAuthorizations() { authorizations.clear(); },
    async openOutputDirectory({ runId, outputId } = {}) {
      if ((!runId && !outputId) || (runId && outputId)) throw fail('请选择已有批次或输出记录。');
      const output = outputId ? store.get('batchOutputs', outputId) : null;
      const run = store.get('batchRuns', output ? output.runId : runId);
      const recordedRoot = output?.outputDirectory ?? run?.outputDirectory;
      if (!run || (outputId && !output) || !recordedRoot) throw fail('输出记录不存在。');
      // Core records the validated root with each saved copy. A later run move
      // must not grant that copy access to the new root. Legacy records without
      // this field remain constrained by the run root. Opening grants no writes.
      const root = await checkOutputDirectory(recordedRoot, safety);
      const target = output?.actualPath ? path.dirname(output.actualPath) : root;
      if (!contained(root, path.resolve(target))) throw fail('输出路径超出记录目录。');
      const canonical = await checkOutputDirectory(target, safety);
      if (!contained(root, canonical)) throw fail('输出目录不安全。');
      const error = await shell.openPath(canonical);
      if (error) throw fail('无法打开输出目录。');
      return { opened: true };
    },
    async exportMarkdown({ markdown, defaultName } = {}) {
      if (typeof markdown !== 'string' || Buffer.byteLength(markdown, 'utf8') > 8 * 1024 * 1024) throw fail('文档内容无效或过大。');
      const name = `${sanitizeName(String(defaultName || '图片指令文档').replace(/\.md$/i, ''))}.md`;
      const result = await dialog.showSaveDialog(getWindow(), { title: '导出图片指令文档', defaultPath: name, filters: [{ name: 'Markdown', extensions: ['md'] }] });
      if (result.canceled || !result.filePath) return { saved: false, canceled: true };
      try { await fs.writeFile(result.filePath, markdown, 'utf8'); }
      catch { throw fail('文档保存失败，请检查所选文件的位置和写入权限。'); }
      return { saved: true, canceled: false };
    },
  };
}
module.exports = { createNativeOutput };
