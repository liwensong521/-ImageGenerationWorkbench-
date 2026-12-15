'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/main.cjs'), 'utf8');
const start = source.indexOf("  ipcMain.handle('workbench:invoke'");
const end = source.indexOf('\n  window = new BrowserWindow(', start);
assert(start >= 0 && end > start, 'IPC registration boundaries must exist');
function ipc(invoke) {
  let handle;
  const frame = { url: 'file:///workbench/index.html' }, contents = { mainFrame: null }; contents.mainFrame = frame;
  vm.runInNewContext(source.slice(start, end), {
    closing: false, rendererUrl: frame.url, window: { webContents: contents }, service: { invoke },
    ipcMain: { handle: (channel, callback) => { assert.equal(channel, 'workbench:invoke'); handle = callback; } },
  });
  return { handle, event: { sender: contents, senderFrame: frame } };
}

test('IPC forwards only the safe pre-submission context rejection code', async () => {
  const x = ipc(() => { throw Object.assign(new Error('文档超过上下文预算。'), { safe: true, code: 'PROJECT_CONTEXT_LIMIT' }); });
  const result = await x.handle(x.event, 'project.chat', {});
  assert.equal(result.ok, false); assert.equal(result.code, 'PROJECT_CONTEXT_LIMIT'); assert.equal(result.error, '文档超过上下文预算。');
});

test('IPC labels only a confirmed local split rejection on the item chat method', async () => {
  const x = ipc(() => { throw Object.assign(new Error('冲突'), { safe: true, code: 'MATERIAL_SPLIT_CONFLICT' }); });
  assert.equal((await x.handle(x.event, 'project.material.chat', {})).code, 'MATERIAL_SPLIT_CONFLICT');
  assert.equal((await x.handle(x.event, 'project.chat', {})).code, undefined);
});

test('IPC does not expose arbitrary exception codes or classify unsafe failures as definite rejection', async () => {
  for (const error of [Object.assign(new Error('secret-path'), { code: 'PROJECT_CONTEXT_LIMIT' }), Object.assign(new Error('可显示的本地错误。'), { safe: true, code: 'secret-code' })]) {
    const x = ipc(() => { throw error; }); const result = await x.handle(x.event, 'project.chat', {});
    assert.equal(result.ok, false); assert.equal(result.code, undefined);
    assert.equal(result.error, error.safe ? error.message : '操作未完成，请重试或检查本地数据目录。');
  }
});

test('IPC rejects an untrusted frame before invoking the service', async () => {
  let calls = 0; const x = ipc(() => { calls++; });
  const result = await x.handle({ ...x.event, senderFrame: { url: x.event.senderFrame.url } }, 'project.chat', {});
  assert.equal(result.ok, false); assert.equal(result.code, undefined); assert.equal(calls, 0);
});
