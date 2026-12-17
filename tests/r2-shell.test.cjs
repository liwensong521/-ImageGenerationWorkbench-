'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = file => fs.readFileSync(path.join(__dirname, '../app/renderer', file), 'utf8');
const html = read('index.html');

// Run the real renderer's startup and delegated click path. All IPC is recorded;
// the only permitted call is the initial snapshot, never import or generation.
async function shell() {
  function element(dataset = {}) {
    const classes = new Set();
    return {
      dataset, value: '', firstChild: {}, querySelectorAll: () => [], querySelector: () => null,
      contains(node) { return node === this; }, addEventListener() {}, focus() {},
      setAttribute(name, value) { this[name] = value; }, removeAttribute(name) { delete this[name]; },
      classList: {
        add: name => classes.add(name), remove: name => classes.delete(name),
        toggle(name, on = !classes.has(name)) { if (on) classes.add(name); else classes.delete(name); return on; },
        contains: name => classes.has(name),
      },
    };
  }
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id, element()]));
  const get = id => elements.get(id);
  const nav = [...html.matchAll(/class="nav-item[^"]*" data-view="([^"]+)"/g)].map(([, view]) => element({ view }));
  const calls = [], listeners = {};
  const snapshot = {
    providers: [{ id: 'one', name: '测试', enabled: true, hasKey: true }],
    models: [{ id: 'plain', providerId: 'one', kind: 'chat', enabled: true, referenceImages: false }],
    assets: ['a', 'b', 'c', 'd', 'e', 'missing'].map(id => ({
      id, url: 'asset://local/' + id, kind: 'generated', favorite: true, missing: id === 'missing',
    })),
  };
  const context = vm.createContext({
    document: {
      getElementById: get,
      querySelectorAll: selector => selector === '.nav-item[data-view]' ? nav : [],
      addEventListener(kind, fn) { if (kind === 'click') listeners.click = fn; },
    },
    window: { workbench: {
      subscribe() {}, async invoke(method) { calls.push(method); return { ok: true, data: snapshot }; },
    } },
    createBatchUI: () => ({ reconcile() {}, render() {} }),
    setTimeout() {}, clearTimeout() {},
  });
  vm.runInContext(read('renderer.js'), context, { filename: 'renderer.js' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('fatal-error-message').textContent, undefined);
  const click = (dataset, button = element()) => {
    button.dataset = dataset;
    return listeners.click({ target: { closest: () => button } });
  };
  return { get, nav, calls, click };
}

test('R2 navigation has one current page and retains project-specific create semantics', async () => {
  const { nav, get, click, calls } = await shell();
  assert.deepEqual(nav.map(b => b.dataset.view).sort(), ['batch', 'favorites', 'gallery', 'history', 'providers', 'settings', 'studio']);
  for (const button of nav) {
    await click(button.dataset, button);
    const { view } = button.dataset;
    assert.deepEqual(nav.filter(b => b['aria-current'] === 'page'), [button]);
    assert.equal(get((view === 'favorites' ? 'gallery' : view) + '-view').hidden, false);
    assert.equal(get('new-work-button').ariaLabel, view === 'batch' ? '新建创作项目' : '新建对话');
  }
  assert.deepEqual(calls, ['state.get']);
});

test('Gallery list toggle keeps selection, favorites and export state; references are draft-only', async () => {
  const { get, click, calls } = await shell();
  await click({ view: 'gallery' });
  await click({ selectAsset: 'a' });
  const layout = get('gallery-layout');
  await click({ action: 'gallery-layout' }, layout);
  assert.equal(layout['aria-pressed'], 'true');
  await click({ view: 'favorites' });
  assert.ok(get('gallery-content').classList.contains('gallery-rows'));
  assert.equal(get('gallery-selection-count').textContent, '已选 1 张');
  assert.equal(get('export-selected-button').disabled, false);
  await click({ action: 'gallery-layout' }, layout);
  assert.equal(layout['aria-pressed'], 'false');
  get('prompt').value = '保留草稿';
  await click({ assetReference: 'missing' });
  assert.equal(get('gallery-view').hidden, false);
  for (const id of ['a', 'a', 'b', 'c', 'd', 'e']) {
    await click({ view: 'gallery' });
    assert.match(get('gallery-content').innerHTML, /data-asset-reference="a"/);
    await click({ assetReference: id });
    if (id !== 'e') assert.equal(get('studio-view').hidden, false);
  }
  assert.equal(get('gallery-view').hidden, false);
  assert.equal(get('prompt').value, '保留草稿');
  assert.equal(get('model-select').value, 'plain');
  assert.equal(get('send-button').disabled, true);
  assert.match(get('reference-hint').textContent, /不支持/);
  assert.deepEqual([...get('reference-previews').innerHTML.matchAll(/data-remove-reference="([^"]+)"/g)].map(([, id]) => id), ['a', 'b', 'c', 'd']);
  assert.deepEqual(calls, ['state.get']);
});
