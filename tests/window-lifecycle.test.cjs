'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { createWindowLifecycle } = require('../app/window-lifecycle.cjs');

const event = () => ({ prevented: false, preventDefault() { this.prevented = true; } });

function setup({ smoke = false, maintaining = false, emptyIcon = false, trayError = false } = {}) {
  const app = new EventEmitter(), window = new EventEmitter(), trays = [], errors = [];
  let cleanups = 0, quitCalls = 0;
  Object.assign(window, {
    visible: true, minimized: false, destroyed: false, focused: false,
    isDestroyed() { return this.destroyed; },
    isMinimized() { return this.minimized; },
    restore() { this.minimized = false; },
    show() { this.visible = true; },
    hide() { this.visible = false; },
    focus() { this.focused = true; },
    close() { const e = event(); this.emit('close', e); if (!e.prevented) this.destroyed = true; return e; },
  });
  app.quit = () => {
    quitCalls++;
    const e = event(); app.emit('before-quit', e);
    if (!e.prevented) window.close();
  };
  class Tray extends EventEmitter {
    constructor() { super(); this.destroyed = false; trays.push(this); }
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(menu) { if (trayError) throw new Error('tray unavailable'); this.menu = menu; }
    destroy() { this.destroyed = true; }
  }
  createWindowLifecycle({
    app, Tray, Menu: { buildFromTemplate: items => items },
    nativeImage: { createFromDataURL: () => ({ isEmpty: () => emptyIcon }) },
    smoke, getWindow: () => window, isMaintaining: () => maintaining,
    onQuit: () => { cleanups++; }, onTrayError: error => errors.push(error),
  }).attachWindow(window);
  return { app, window, trays, errors, cleanups: () => cleanups, quitCalls: () => quitCalls,
    setMaintaining(value) { maintaining = value; }, setTrayError(value) { trayError = value; } };
}

test('close hides the live window, leaves work running and reuses one tray', () => {
  const x = setup();
  assert.equal(x.window.close().prevented, true);
  assert.equal(x.window.visible, false);
  assert.equal(x.window.destroyed, false);
  assert.equal(x.cleanups(), 0);
  assert.equal(x.quitCalls(), 0);
  x.window.close();
  assert.equal(x.trays.length, 1);
});

for (const action of ['click', 'double-click', 'menu']) {
  test(`tray ${action} restores and focuses the same window`, () => {
    const x = setup(); x.window.close(); x.window.minimized = true;
    if (action === 'menu') x.trays[0].menu.find(item => item.label === '打开绘境').click();
    else x.trays[0].emit(action);
    assert.equal(x.window.visible, true);
    assert.equal(x.window.minimized, false);
    assert.equal(x.window.focused, true);
    assert.equal(x.window.destroyed, false);
  });
}

for (const action of ['second-instance', 'activate']) {
  test(`${action} reveals a hidden minimized window`, () => {
    const x = setup(); x.window.close(); x.window.minimized = true;
    x.app.emit(action);
    assert.equal(x.window.visible, true);
    assert.equal(x.window.minimized, false);
    assert.equal(x.window.focused, true);
  });
}

test('explicit tray exit closes the window and cleans up once', () => {
  const x = setup(); x.window.close();
  x.trays[0].menu.find(item => item.label === '退出').click();
  assert.equal(x.quitCalls(), 1);
  assert.equal(x.cleanups(), 1);
  assert.equal(x.trays[0].destroyed, true);
  assert.equal(x.window.destroyed, true);
  x.app.emit('before-quit', event());
  assert.equal(x.cleanups(), 1);
});

test('maintenance blocks close and quit; a later exit still works', () => {
  const x = setup(); x.window.close(); x.setMaintaining(true);
  const exit = x.trays[0].menu.find(item => item.label === '退出').click;
  exit();
  assert.equal(x.cleanups(), 0);
  assert.equal(x.trays[0].destroyed, false);
  assert.equal(x.window.destroyed, false);
  x.trays[0].emit('click');
  assert.equal(x.window.close().prevented, true);
  assert.equal(x.window.visible, true);
  x.setMaintaining(false); exit();
  assert.equal(x.cleanups(), 1);
  assert.equal(x.window.destroyed, true);
});

test('unreadable tray icon never hides the only window', () => {
  const x = setup({ emptyIcon: true });
  assert.equal(x.window.close().prevented, true);
  assert.equal(x.window.visible, true);
  assert.equal(x.window.destroyed, false);
  assert.equal(x.trays.length, 0);
  assert.equal(x.errors.length, 1);
  assert.equal(x.cleanups(), 0);
});

test('partial tray creation failure leaves the window accessible and can be retried', () => {
  const x = setup({ trayError: true }); x.window.close();
  assert.equal(x.window.visible, true);
  assert.equal(x.trays[0].destroyed, true);
  assert.equal(x.errors.length, 1);
  x.setTrayError(false); x.window.close();
  assert.equal(x.window.visible, false);
  assert.equal(x.trays.length, 2);
  assert.equal(x.trays[1].destroyed, false);
});

test('smoke mode closes normally without a tray and quits after the last window', () => {
  const x = setup({ smoke: true });
  assert.equal(x.window.close().prevented, false);
  assert.equal(x.window.destroyed, true);
  assert.equal(x.trays.length, 0);
  x.app.emit('window-all-closed');
  assert.equal(x.quitCalls(), 1);
  assert.equal(x.cleanups(), 1);
});

test('activation ignores a missing or destroyed window', () => {
  const x = setup(); x.window.destroyed = true;
  x.app.emit('activate');
  assert.equal(x.window.focused, false);
  const app = new EventEmitter();
  createWindowLifecycle({ app, getWindow: () => null });
  assert.doesNotThrow(() => app.emit('second-instance'));
});
