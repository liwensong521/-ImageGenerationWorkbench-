'use strict';
const assert = require('node:assert/strict');
const test = require('node:test');
const { EventEmitter } = require('node:events');
const { setImmediate: flush } = require('node:timers/promises');
const { installWindowClose, restoreWindow } = require('../app/window-close.cjs');

function setup(options = {}) {
  const x = { requests: [], trays: [], visible: true, quits: 0, maintenance: false, active: false };
  const window = Object.assign(new EventEmitter(), {
    isVisible: () => x.visible, isDestroyed: () => !!x.destroyed, isMinimized: () => !!x.minimized,
    restore() { x.minimized = false; }, show() { x.visible = true; }, focus() { x.focused = true; },
    hide() { x.visible = false; },
  });
  class Tray extends EventEmitter {
    constructor() { super(); if (options.trayFails) throw Error('unavailable'); x.trays.push(this); }
    isDestroyed() { return !!this.destroyed; }
    destroy() { this.destroyed = true; }
    setToolTip(text) { this.tip = text; }
    setContextMenu(menu) { if (options.menuFails) throw Error('unavailable'); this.menu = menu; }
  }
  const service = { isMaintaining: () => x.maintenance, hasPendingWork: () => x.active };
  const update = {
    isDownloading: () => !!x.updateDownloading,
    async cancelDownload() { x.updateCancels = (x.updateCancels || 0) + 1; x.updateDownloading = false; },
  };
  const dialog = { showMessageBox: (_, opts) => new Promise(resolve => x.requests.push({ ...opts, resolve })) };
  const app = { quit: () => { x.quits++; x.controller.dispose(); } };
  x.ports = [];
  class Channel {
    constructor() {
      this.port1 = Object.assign(new EventEmitter(), {
        start() {}, close() { this.closed = true; }, postMessage(data) { this.last = data; },
      });
      this.port2 = this.port1;
    }
  }
  const rendererUrl = 'file:///app/renderer/index.html';
  window.webContents = x.contents = Object.assign(new EventEmitter(), {
    mainFrame: { url: rendererUrl }, isLoadingMainFrame: () => !!options.loading,
    postMessage(channel, prompt, [port]) {
      assert.equal(channel, 'workbench:close-prompt');
      x.ports.push({ port, prompt, reply: data => port.emit('message', { data }) });
    },
  });
  x.controller = installWindowClose({ window, service, update, app, dialog, Tray, rendererUrl,
    MessageChannelMain: options.custom ? Channel : undefined,
    nativeImage: { createFromBuffer: buffer => ({ isEmpty: () => buffer.length === 0 }) },
    Menu: { buildFromTemplate: items => items } });
  x.close = () => {
    let cancelled = false;
    window.emit('close', { preventDefault: () => { cancelled = true; } });
    return cancelled;
  };
  x.restore = () => restoreWindow(window);
  x.answer = async response => { x.requests.at(-1).resolve({ response }); await flush(); };
  return x;
}

test('close asks once and defaults to hiding; cancel or dialog dismissal does not exit', async () => {
  const x = setup();
  assert.ok(x.close()); assert.ok(x.close()); assert.equal(x.requests.length, 1);
  const prompt = x.requests[0];
  assert.deepEqual(prompt.buttons, ['取消', '仅隐藏', '退出应用']);
  assert.equal(prompt.defaultId, 1); assert.equal(prompt.cancelId, 0);
  assert.match(prompt.detail, /未保存/);
  await x.answer(0);
  x.close(); await x.answer(-1);
  assert.ok(x.visible); assert.equal(x.quits, 0); assert.equal(x.trays.length, 0);
});

test('hide during work leaves tasks alone and restores the same window via tray or second instance', async () => {
  const x = setup(); x.active = true;
  for (const action of ['click', 'double-click', 'menu', 'second-instance']) {
    x.close(); await x.answer(1);
    assert.equal(x.visible, false); assert.equal(x.quits, 0); assert.equal(x.trays.length, 1);
    x.minimized = true; x.focused = false;
    const tray = x.trays[0];
    if (action === 'menu') tray.menu[0].click();
    else if (action === 'second-instance') x.restore();
    else tray.emit(action);
    assert.ok(x.visible && x.focused && !x.minimized);
  }
  x.controller.dispose();
  assert.equal(x.trays[0].isDestroyed(), true);
});

test('tray failure never strands the window and cleans partial initialization', async () => {
  for (const flags of [{ trayFails: true }, { menuFails: true }]) {
    const x = setup(flags);
    x.close(); await x.answer(1);
    assert.ok(x.visible); assert.equal(x.quits, 0);
    assert.ok(x.trays.every(tray => tray.isDestroyed()));
    assert.equal(x.requests.at(-1).type, 'error'); await x.answer(0);
    x.close(); await x.answer(2); assert.equal(x.quits, 1);
  }
});

test('exit rechecks active work and warns that requests may complete and incur fees; default cancels', async () => {
  const x = setup();
  x.close(); x.active = true; await x.answer(2);
  const prompt = x.requests.at(-1);
  assert.match(prompt.detail, /供应商.*完成.*计费/);
  assert.equal(prompt.cancelId, 0); assert.equal(prompt.defaultId, 0);
  await x.answer(0); assert.equal(x.quits, 0);
  x.close(); await x.answer(2); await x.answer(1);
  assert.equal(x.quits, 1); assert.equal(x.close(), false);
});

test('exit warns about update downloads and waits for cancellation cleanup before quitting', async () => {
  const x = setup(); x.updateDownloading = true;
  x.close(); await x.answer(2);
  assert.match(x.requests.at(-1).detail, /停止下载并清理临时文件/);
  assert.equal(x.quits, 0);
  await x.answer(1); await flush();
  assert.equal(x.updateCancels, 1);
  assert.equal(x.quits, 1);
});

test('tray exit cannot silently discard drafts or bypass the active-work warning', async () => {
  const x = setup();
  x.close(); await x.answer(1);
  const exit = x.trays[0].menu.at(-1).click;
  exit(); assert.match(x.requests.at(-1).detail, /未保存/); assert.ok(x.visible);
  x.active = true; await x.answer(1);
  assert.equal(x.quits, 0);
  exit(); assert.match(x.requests.at(-1).detail, /计费/);
  await x.answer(1); assert.equal(x.quits, 1); assert.ok(x.trays[0].isDestroyed());
});

test('maintenance blocks close even if it starts during either pending prompt', async () => {
  const x = setup(); x.maintenance = true;
  assert.ok(x.close()); assert.equal(x.requests.length, 0);
  x.maintenance = false; x.close(); x.maintenance = true; await x.answer(1);
  assert.ok(x.visible);
  x.maintenance = false; x.active = true; x.close(); await x.answer(2);
  x.maintenance = true; await x.answer(1); assert.equal(x.quits, 0);
});

test('programmatic disposal detaches the close guard, cancels dialogs, ignores stale responses', async () => {
  const x = setup(); x.close();
  x.controller.dispose(); x.controller.dispose();
  assert.ok(x.requests[0].signal.aborted);
  await x.answer(2);
  assert.equal(x.quits, 0); assert.equal(x.close(), false);
});

test('in-app prompts are single-use, preserve hide and require a fresh busy confirmation', async () => {
  const x = setup({ custom: true });
  x.close(); x.close();
  assert.equal(x.requests.length, 0);
  assert.equal(x.ports.length, 1);
  const first = x.ports[0];
  assert.equal(first.prompt.kind, 'choose');
  first.reply('ready'); first.reply(1); await flush();
  assert.ok(first.port.closed && !x.visible);
  first.reply(2); await flush(); assert.equal(x.quits, 0);
  x.trays[0].emit('click');
  x.close(); x.active = true;
  x.ports[1].reply('ready'); x.ports[1].reply(2); await flush();
  const warning = x.ports[2];
  assert.equal(warning.prompt.kind, 'busy');
  assert.match(warning.prompt.detail, /计费/);
  warning.reply('ready'); warning.reply(1); await flush();
  assert.equal(x.quits, 1);
  assert.ok(warning.port.closed && x.trays[0].isDestroyed());
});

test('unavailable close UI falls back to the native question; dismissal never falls through', async () => {
  const x = setup({ custom: true });
  x.close(); x.ports[0].reply('unavailable'); await flush();
  assert.ok(x.ports[0].port.closed);
  assert.equal(x.requests[0].defaultId, 1); await x.answer(0);
  x.close(); x.ports[1].reply('ready'); x.ports[1].reply('2'); await flush();
  assert.equal(x.requests.length, 1); assert.equal(x.quits, 0);
  x.contents.mainFrame.url = 'file:///other.html';
  x.close(); await flush();
  assert.equal(x.ports.length, 2); assert.equal(x.requests.length, 2);
  await x.answer(0);
});

test('only the handshake times out; late replies cannot open a second prompt', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const x = setup({ custom: true });
  x.close();
  const late = x.ports[0];
  t.mock.timers.tick(2000); await flush();
  assert.equal(x.requests.length, 1);
  assert.equal(x.requests[0].cancelId, 0);
  late.reply('ready'); late.reply(2);
  assert.ok(late.port.closed && late.port.last !== 'open');
  await x.answer(0);
  x.close(); x.ports[1].reply('ready');
  t.mock.timers.tick(60000); await flush();
  assert.equal(x.requests.length, 1);
  assert.equal(x.ports[1].port.last, 'open');
  x.ports[1].reply(0); await flush();
  assert.equal(x.quits, 0);
});

test('navigation, lost renderer, maintenance and disposal invalidate pending in-app decisions', async () => {
  for (const action of ['did-start-loading', 'render-process-gone', 'maintenance', 'dispose']) {
    const x = setup({ custom: true });
    x.close();
    const { port, reply } = x.ports[0];
    reply('ready');
    if (action === 'dispose') x.controller.dispose();
    else if (action === 'maintenance') x.maintenance = true;
    else x.contents.emit(action);
    reply(2); await flush();
    assert.ok(port.closed && x.visible);
    assert.equal(x.quits, 0);
    assert.equal(x.requests.length, 0);
    assert.equal(x.contents.listenerCount('render-process-gone'), 0);
  }
});

test('a detached port or dead frame cannot strand the active guard or authorize a stale reply', async () => {
  for (const fault of ['port', 'frame']) {
    const x = setup({ custom: true });
    x.close();
    const { port, reply } = x.ports[0];
    reply('ready');
    if (fault === 'port') {
      port.postMessage = port.close = () => { throw Error('detached'); };
      x.contents.emit('render-process-gone');
    } else {
      Object.defineProperty(x.contents.mainFrame, 'url', { get() { throw Error('disposed'); } });
      reply(2);
    }
    await flush();
    assert.equal(x.quits, 0);
    x.contents.mainFrame = { url: 'file:///app/renderer/index.html' };
    x.close();
    assert.equal(x.ports.length, 2);
    x.ports[1].reply('ready'); x.ports[1].reply(0); await flush();
  }
});

test('main-only pending work distinguishes active/paused work and native operations without mutation', async t => {
  const fs = require('node:fs'), os = require('node:os'), path = require('node:path');
  const { createStore } = require('../core/store.cjs');
  const { createService } = require('../core/service.cjs');
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-close-'));
  const store = createStore({ directory });
  let done;
  const service = createService({ store, adapter: {}, vault: {}, native: {
    openDataDirectory: () => new Promise(resolve => { done = resolve; }),
  } });
  t.after(() => { service.close(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  assert.equal(service.hasPendingWork(), false);
  for (const [table, active, stopped] of [['tasks', ['queued', 'running'], 'uncertain'], ['batchRuns', ['running', 'pausing'], 'paused']]) {
    for (const status of [...active, stopped]) {
      store.put(table, { id: 'probe', status });
      assert.equal(service.hasPendingWork(), status !== stopped);
      assert.equal(store.get(table, 'probe').status, status);
    }
  }
  const promise = service.invoke('settings.openDataDirectory');
  assert.equal(service.hasPendingWork(), true); done(); await promise;
  assert.equal(service.hasPendingWork(), false);
  assert.throws(() => service.invoke('hasPendingWork'), /不支持/);
});
