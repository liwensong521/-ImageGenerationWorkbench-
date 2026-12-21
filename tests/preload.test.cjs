'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const source = fs.readFileSync(path.join(__dirname, '../app/preload.cjs'), 'utf8');
function bridge(reply) {
  let workbench; const calls = []; const listeners = new Map();
  vm.runInNewContext(source, { require: name => {
    assert.equal(name, 'electron');
    return { contextBridge: { exposeInMainWorld: (name, value) => { assert.equal(name, 'workbench'); workbench = value; } },
      ipcRenderer: { on: (channel, handler) => listeners.set(channel, handler),
        removeListener: (channel, handler) => { if (listeners.get(channel) === handler) listeners.delete(channel); },
        invoke: async (...args) => { calls.push(args); return reply(...args); } } };
  } });
  return { workbench, calls, listeners };
}

test('preload default invocation remains data-or-throw for existing callers', async () => {
  const x = bridge((_channel, method) => method === 'state.get' ? { ok: true, data: { projects: [] } } : { ok: false, error: '本地校验未通过。' });
  assert.deepEqual(Object.keys(x.workbench).sort(), ['invoke', 'subscribe', 'subscribeDownloadProgress']);
  assert.deepEqual(await x.workbench.invoke('state.get'), { projects: [] });
  await assert.rejects(x.workbench.invoke('project.chat', {}), /本地校验未通过/);
  assert.deepEqual(x.calls[1], ['workbench:invoke', 'project.chat', {}]);
});

test('preload download progress listener is type checked and can be removed', () => {
  const x = bridge(() => ({ ok: true, data: null }));
  assert.throws(() => x.workbench.subscribeDownloadProgress(null), /listener must be a function/);
  const received = [];
  const unsubscribe = x.workbench.subscribeDownloadProgress(value => received.push(value));
  const progress = { received: 12, total: 34 };
  x.listeners.get('workbench:update-download-progress')({}, progress);
  assert.deepEqual(received, [progress]);
  unsubscribe();
  assert.equal(x.listeners.has('workbench:update-download-progress'), false);
});

test('preload envelope mode retains rejection code as ordinary data across the isolated bridge', async () => {
  const reply = { ok: false, error: '单次上下文超过预算。', code: 'PROJECT_CONTEXT_LIMIT' };
  const x = bridge(() => reply);
  assert.deepEqual(await x.workbench.invoke('project.chat', { projectId: 'p1' }, { envelope: true }), reply);
  assert.deepEqual(x.calls, [['workbench:invoke', 'project.chat', { projectId: 'p1' }]]);
  const success = bridge(() => ({ ok: true, data: { id: 't1' } }));
  assert.deepEqual(await success.workbench.invoke('project.chat', {}, { envelope: true }), { ok: true, data: { id: 't1' } });
});

test('preload envelope mode cannot turn a disconnected IPC transport into a definite rejection', async () => {
  const x = bridge(() => { throw new Error('IPC disconnected'); });
  await assert.rejects(x.workbench.invoke('project.chat', {}, { envelope: true }), /IPC disconnected/);
});
