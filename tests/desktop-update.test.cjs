'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { createDesktopUpdate } = require('../app/desktop-update.cjs');
const { version: current } = require('../package.json');
const repo = 'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases';
const version = current.split('.').map((part, index) => index === 1 ? Number(part) + 10 : part).join('.');
const label = '0.2.0-guide-fold-attachments-20261217-0844';
const zipName = 'ImagineWorkbench.zip';
// SHA fixture, not an executable: neither verification nor reveal should unpack the archive.
const bytes = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.alloc(1024 * 1024 + 17, 12)]);
const digest = createHash('sha256').update(bytes).digest('hex');
const asset = v => 'ImagineWorkbench-' + v + '-win-x64.zip';
function release(v = version) {
  const prefix = repo + '/download/v' + v + '/';
  return {
    tag_name: 'v' + v, draft: false, prerelease: false, html_url: repo + '/tag/v' + v,
    body: 'Release notes', published_at: '2026-12-17T04:00:00Z',
    assets: [
      { name: asset(v), size: bytes.length, state: 'uploaded', browser_download_url: prefix + asset(v), digest: 'sha256:' + digest },
      { name: asset(v) + '.sha256', size: 100, state: 'uploaded', browser_download_url: prefix + asset(v) + '.sha256' },
    ],
  };
}

function setup(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-update-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const state = { root, selected: null, savePath: path.join(root, 'downloaded.zip'), opened: [], revealed: [], requests: [], picks: [], downloads: [], settings: {}, release: release(), code: 200 };
  state.write = (name = label, hash = digest) => {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, zipName);
    fs.writeFileSync(zip, bytes);
    if (hash) fs.writeFileSync(zip + '.sha256', hash + '  ' + zipName + '\r\n');
    return zip;
  };
  state.call = createDesktopUpdate({
    getWindow: () => 123, resourcesPath: root,
    dialog: { showOpenDialog: async (window, config) => {
      assert.equal(window, 123);
      state.picks.push(config);
      return state.selected ? { filePaths: [state.selected] } : { canceled: true, filePaths: [] };
    }, showSaveDialog: async (window, config) => {
      assert.equal(window, 123);
      state.saveConfig = config;
      return state.savePath ? { canceled: false, filePath: state.savePath } : { canceled: true };
    } },
    shell: {
      openExternal: async url => state.opened.push(url),
      showItemInFolder: file => state.revealed.push(file),
    },
    request: async args => {
      state.requests.push(args);
      if (state.fail) throw state.fail;
      if (args.url.endsWith('.sha256')) return { statusCode: state.checksumCode ?? 200, body: Buffer.from(state.checksumBody ?? digest) };
      return { statusCode: state.code, body: Buffer.from(state.body ?? JSON.stringify(state.release)) };
    },
    downloadFile: async args => {
      state.downloads.push(args);
      if (state.downloadFail) throw state.downloadFail;
      await fs.promises.writeFile(args.filePath, bytes);
      args.onProgress?.({ received: bytes.length, total: bytes.length });
      return { bytes: bytes.length, sha256: digest };
    },
    store: {
      getSetting: (id, fallback) => state.settings[id] ?? fallback,
      setSetting: (id, value) => { state.settings[id] = value; return value; },
    },
    ...options,
  });
  return state;
}

test('About reads portable identity only from packaged metadata and never contacts a server', async t => {
  const dev = setup(t);
  assert.deepEqual(await dev.call('update.info'), { version: current, build: null, packaged: false });
  const app = setup(t, { packaged: true });
  const file = path.join(app.root, 'build-info.json');
  assert.equal((await app.call('update.info')).build, null);
  const timestamp = '2026-12-17T03:00:00.000Z';
  for (const content of ['invalid', JSON.stringify({ build: '../bad', timestamp }), JSON.stringify({ build: 'safe', timestamp: 'bad' })]) {
    fs.writeFileSync(file, content);
    assert.equal((await app.call('update.info')).build, null);
  }
  fs.writeFileSync(file, JSON.stringify({ build: 'trial-123', timestamp }));
  assert.match((await app.call('update.info')).build, /^trial-123 · /);
  assert.deepEqual([...dev.requests, ...app.requests, ...app.opened, ...app.picks], []);
});

test('official check and app download use main-generated GitHub targets; IPC URLs cannot redirect them', async t => {
  const x = setup(t);
  const abuse = { url: 'file:///do-not-open', headers: { Authorization: 'secret' }, version };
  await assert.rejects(x.call('update.download', abuse), /重新检查/);
  await assert.rejects(x.call('update.checksum', abuse), /重新检查/);
  await assert.rejects(x.call('update.install', abuse), /未知/);
  const result = await x.call('update.check', abuse);
  assert.deepEqual(x.requests, [{ method: 'GET', url: 'https://api.github.com/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest',
    headers: { 'User-Agent': 'ImagineWorkbench', Accept: 'application/vnd.github+json' }, timeoutMs: 12000, maxBytes: 262144 }]);
  assert.equal(result.relation, 'newer');
  assert.equal(result.latest, version);
  assert.equal(result.bytes, bytes.length);
  assert.equal(result.sha256, digest);
  assert.equal(result.checksumAvailable, true);
  assert.deepEqual(x.opened, []);
  result.filename = 'injected.exe';
  await assert.rejects(x.call('update.download', { version: current }), /重新检查/);
  await x.call('update.download', abuse);
  x.checksumBody = 'a'.repeat(64);
  await assert.rejects(x.call('update.checksum', abuse), /与发布信息不一致/);
  x.checksumBody = digest;
  const checksum = await x.call('update.checksum', abuse);
  await x.call('update.releases', abuse);
  const download = repo + '/download/v' + version + '/' + asset(version);
  assert.deepEqual(x.opened, [repo]);
  assert.equal(x.downloads.length, 1);
  assert.equal(x.downloads[0].url, download);
  assert.equal(x.downloads[0].expectedBytes, bytes.length);
  assert.equal(x.downloads[0].expectedSha256, digest);
  assert.equal(checksum.sha256, digest);
  assert.equal(x.requests.filter(item => item.url.endsWith('.sha256')).length, 2);
});

test('HTTP proxy settings are validated, persisted, used for checks and downloads, and invalidate prior release authorization', async t => {
  const x = setup(t);
  assert.deepEqual(await x.call('update.proxy.get'), { proxy: '' });
  for (const proxy of ['https://127.0.0.1:7890', 'http://user:pass@127.0.0.1:7890', 'http://proxy.example:8080/path', 'http://proxy.example:8080?x=1', 'socks5://127.0.0.1:1080']) {
    await assert.rejects(x.call('update.proxy.set', { proxy }), /代理/);
  }
  assert.deepEqual(await x.call('update.proxy.set', { proxy: 'http://127.0.0.1:7890' }), { proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(x.settings.desktopUpdate, { proxy: 'http://127.0.0.1:7890' });
  await x.call('update.check');
  assert.equal(x.requests.at(-1).proxy, 'http://127.0.0.1:7890');
  await x.call('update.download', { version });
  assert.equal(x.downloads[0].proxy, 'http://127.0.0.1:7890');
  await x.call('update.proxy.set', { proxy: '' });
  await assert.rejects(x.call('update.download', { version }), /重新检查/);
  assert.deepEqual(await x.call('update.proxy.get'), { proxy: '' });
});

test('app download honors a canceled save picker and can cancel an active transfer cleanly', async t => {
  const x = setup(t);
  await x.call('update.check');
  x.savePath = null;
  assert.deepEqual(await x.call('update.download', { version }), { canceled: true });
  assert.equal(x.downloads.length, 0);
  x.savePath = path.join(x.root, 'cancelled.zip');
  x.call = createDesktopUpdate({
    getWindow: () => 123, resourcesPath: x.root, store: { getSetting: (_id, fallback) => fallback, setSetting() {} },
    dialog: { showSaveDialog: async () => ({ canceled: false, filePath: x.savePath }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    shell: { openExternal() {}, showItemInFolder() {} },
    request: async () => ({ statusCode: 200, body: Buffer.from(JSON.stringify(x.release)) }),
    downloadFile: ({ signal }) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('DOWNLOAD_CANCELLED'), { safe: true })), { once: true });
      x.cancelReady = true;
    }),
  });
  await x.call('update.check');
  const pending = x.call('update.download', { version });
  while (!x.cancelReady) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(await x.call('update.cancel'), { canceled: true });
  assert.deepEqual(await pending, { canceled: true });
  assert.deepEqual(await x.call('update.cancel'), { canceled: false });
});

test('official dated releases compare publication time with the packaged build and keep exact asset names', async t => {
  const x = setup(t, { packaged: true });
    const buildTimestamp = '2026-12-17T07:35:51.315Z';
  fs.writeFileSync(path.join(x.root, 'build-info.json'), JSON.stringify({
      build: 'ImagineWorkbench-inline-resend-20261217-1532', timestamp: buildTimestamp,
  }));
    for (const [suffix, publishedAt, relation] of [
      ['20261217-1529', '2026-12-17T07:32:00.000Z', 'older'],
      ['20261217-1532', buildTimestamp, 'same'],
      ['20261217-1533', '2026-12-17T07:36:00.000Z', 'newer'],
    ]) {
    const tag = current + '-' + suffix;
    x.release = release(tag);
      x.release.published_at = publishedAt;
    const result = await x.call('update.check');
    assert.equal(result.relation, relation);
    assert.equal(result.filename, relation === 'newer' ? asset(tag) : null);
    if (relation === 'newer') {
      await x.call('update.download', { version: tag });
      assert.equal(x.downloads[0].url, repo + '/download/v' + tag + '/' + asset(tag));
    }
  }
  for (const suffix of ['20260229-0900', '20261217-2460', '20261217-1532-rc']) {
    x.release = release(version + '-' + suffix);
    await assert.rejects(x.call('update.check'), /无法确认/);
  }
});

test('same or older semantic versions never offer a download or label a matching build', async t => {
  const x = setup(t);
  for (const v of [current, '0.0.0']) {
    x.release = release(v);
    const info = await x.call('update.check');
    assert.equal(info.relation, v === current ? 'same' : 'older');
    assert.equal(info.filename, null);
    assert.equal(info.checksumAvailable, false);
    await assert.rejects(x.call('update.download', { version: v }), /重新检查/);
  }
  assert.deepEqual(x.opened, []);
});

test('no stale authorizations after 404, redirect, rate limit, malformed data or network failure', async t => {
  const x = setup(t);
  await x.call('update.check');
  for (const code of [404, 302, 429, 403, 500]) {
    x.code = code;
    await assert.rejects(x.call('update.check'), code === 404 ? /无法判断/ : /GitHub/);
    await assert.rejects(x.call('update.download', { version }), /重新检查/);
    await assert.rejects(x.call('update.verify', { version }), /重新检查/);
  }
  x.code = 200;
  x.body = '{';
  await assert.rejects(x.call('update.check'), /无法确认/);
  x.fail = Object.assign(new Error('secret'), { safe: true });
  await assert.rejects(x.call('update.check'), e => e.safe && !e.message.includes('secret'));
  assert.deepEqual([...x.opened, ...x.picks], []);
});

test('draft, prerelease, noncanonical tags and foreign release URLs are not trusted', async t => {
  const x = setup(t);
  for (const invalid of [
    { draft: true }, { prerelease: true }, { html_url: repo + '/tag/v' + version + '?mirror=1' },
    { assets: null }, { tag_name: null }, ...['v1.0.1-rc1', 'v02.0.0', 'v1.0.0/../../exe', 'v9007199254740993.0.0', 'v1.0.0\n'].map(tag_name => ({ tag_name, html_url: repo + '/tag/' + tag_name })),
  ]) {
    x.release = { ...release(), ...invalid };
    await assert.rejects(x.call('update.check'), /无法确认/);
  }
  assert.deepEqual(x.opened, []);
});

test('malformed, duplicate, oversize and foreign assets never control a shell target', async t => {
  const x = setup(t);
  for (const patch of [
    { size: 1024 ** 3 + 1 }, { size: -1 }, { state: 'uploading' }, { digest: 'md5:bogus' },
    { browser_download_url: 'https://other.example/test.zip' }, { browser_download_url: 'file:///malware' },
    { name: 'app.exe' }, 'duplicate', 'no checksum',
  ]) {
    x.release = release();
    const [zip] = x.release.assets;
    if (patch === 'duplicate') x.release.assets.push(zip);
    else if (patch === 'no checksum') { delete zip.digest; x.release.assets.pop(); }
    else Object.assign(zip, patch);
    const info = await x.call('update.check');
    assert.equal(info.filename, null);
    assert.equal(info.checksumAvailable, false);
    await assert.rejects(x.call('update.download', { version }), /重新检查/);
  }
  assert.deepEqual(x.opened, []);
});

test('a valid GitHub digest can support a ZIP without a sidecar; a sidecar alone never impersonates a digest', async t => {
  const x = setup(t);
  x.release.assets.pop();
  x.release.body = 'a'.repeat(5000);
  const info = await x.call('update.check');
  assert.equal(info.filename, asset(version));
  assert.equal(info.checksumAvailable, false);
  assert.equal(info.notes.length, 4001);
  await assert.rejects(x.call('update.checksum', { version }), /重新检查/);
  x.release = release();
  x.release.assets[0].digest = null;
  const legacy = await x.call('update.check');
  assert.equal(legacy.sha256, null);
  assert.equal(legacy.filename, asset(version));
  await assert.rejects(x.call('update.verify', { version }), /没有此版本/);
  x.checksumBody = digest + '  ImagineWorkbench-other.zip';
  await assert.rejects(x.call('update.checksum', { version }), /文件名无效/);
  x.checksumBody = digest + '  ' + asset(version);
  assert.deepEqual(await x.call('update.checksum', { version }), { sha256: digest });
});

test('concurrent requests do not race network state or native dialogs', async t => {
  let finish;
  const x = setup(t, { request: () => new Promise(resolve => { finish = resolve; }) });
  const loading = x.call('update.check');
  for (const method of ['update.local', 'update.verify', 'update.check']) await assert.rejects(x.call(method), /稍候/);
  finish({ statusCode: 200, body: Buffer.from(JSON.stringify(release())) });
  assert.equal((await loading).relation, 'newer');
  assert.deepEqual(x.picks, []);
});

test('offline picker ignores incomplete, nested, invalid-date and unrelated folders and reveals only the selected ZIP', async t => {
  const x = setup(t);
  const zip = x.write();
  x.write('0.2.0-guide-20261216-1908');
  x.write('0.1.9-other-20261218-0900');
  x.write('9.0.0-invalid-20261232-0000');
  x.write('unrelated/9.0.0-other-20261218-0900');
  x.write('1.0.0-stage-20261218-0900', null);
  x.selected = x.root;
  const found = await x.call('update.local', { path: 'C:\\outside' });
  assert.deepEqual(found, { canceled: false, release: label, version: '0.2.0', sha256: digest, bytes: bytes.length, matched: true });
  await assert.rejects(x.call('update.reveal', { release: 'wrong' }), /重新检查/);
  await x.call('update.reveal', { release: label, file: 'C:\\outside.exe' });
  assert.deepEqual(x.revealed, [zip]);
  fs.appendFileSync(zip, 'changed');
  await assert.rejects(x.call('update.reveal', { release: label }), /重新检查/);
  assert.deepEqual(x.revealed, [zip]);
  assert.deepEqual([...x.requests, ...x.opened], []);
});

test('numeric release ranking never silently falls back after a mismatch; equal labels require explicit choice', async t => {
  const x = setup(t);
  x.write();
  const top = '0.10.0-test-20260101-0000';
  const zip = x.write(top, '0'.repeat(64));
  x.selected = x.root;
  const result = await x.call('update.local');
  assert.equal(result.release, top);
  assert.equal(result.matched, false);
  await assert.rejects(x.call('update.reveal', { release: top }), /重新检查/);
  x.write('0.10.0-second-20260101-0000');
  await assert.rejects(x.call('update.local'), /多个包/);
  x.selected = path.dirname(zip);
  fs.writeFileSync(zip + '.sha256', digest + '  wrong.zip\n');
  await assert.rejects(x.call('update.local'), /格式或文件名/);
  fs.writeFileSync(zip + '.sha256', digest.toUpperCase());
  assert.equal((await x.call('update.local')).matched, true);
  fs.unlinkSync(zip + '.sha256');
  await assert.rejects(x.call('update.reveal', { release: top }), /重新检查/);
  await assert.rejects(x.call('update.local'), /ImagineWorkbench\.zip/);
  assert.deepEqual(x.revealed, []);
});

test('local release scan rejects invalid roots, excessive entries, junctions on Windows and symlinks elsewhere', async t => {
  const x = setup(t);
  x.selected = '\\\\server\\share\\folder';
  await assert.rejects(x.call('update.local'), /本机/);
  x.selected = x.root;
  const original = path.dirname(x.write('unrelated'));
  fs.symlinkSync(original, path.join(x.root, label), process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(x.call('update.local'), /未发现/);
  x.selected = path.join(x.root, label);
  await assert.rejects(x.call('update.local'), /符号链接/);
  x.selected = x.root;
  for (let i = 0; i < 512; i++) fs.writeFileSync(path.join(x.root, 'entry-' + i), 'fixture');
  await assert.rejects(x.call('update.local'), /目录项目过多/);
});

test('verification separates manual, calculated-only and GitHub provenance and rejects untrusted files', async t => {
  const x = setup(t);
  for (const method of ['update.local', 'update.verify']) assert.deepEqual(await x.call(method), { canceled: true });
  x.selected = x.write();
  await assert.rejects(x.call('update.verify', { sha256: '123' }), /64 位/);
  const calculated = await x.call('update.verify');
  assert.deepEqual(calculated, { canceled: false, source: null, sha256: digest, matched: null, bytes: bytes.length, filename: zipName });
  const manual = await x.call('update.verify', { sha256: digest.toUpperCase() });
  assert.equal(manual.source, 'manual');
  assert.equal(manual.matched, true);
  assert.equal((await x.call('update.verify', { sha256: '0'.repeat(64) })).matched, false);
  await x.call('update.check');
  const checked = await x.call('update.verify', { version });
  assert.equal(checked.source, 'github');
  assert.equal(checked.matched, true);
  await assert.rejects(x.call('update.verify', { version, sha256: digest }), /重新检查/);
  x.release.assets[0].size++;
  await x.call('update.check');
  assert.equal((await x.call('update.verify', { version })).matched, false);
  fs.writeFileSync(x.selected, 'not ZIP');
  await assert.rejects(x.call('update.verify'), /有效的便携版/);
  x.selected = x.selected + '.sha256';
  await assert.rejects(x.call('update.verify'), /ZIP/);
  assert.deepEqual([...x.opened, ...x.revealed], []);
});

test('real IPC dispatcher validates frame, keeps updates separate from state and hides internal errors', async () => {
  const src = fs.readFileSync(path.join(__dirname, '../app/main.cjs'), 'utf8');
  const block = src.slice(src.indexOf("  ipcMain.handle('workbench:invoke'"), src.indexOf('\n  window = new BrowserWindow('));
  let handler, count = 0;
  const frame = { url: 'file:///app/index.html' };
  const contents = { mainFrame: frame };
  const event = { sender: contents, senderFrame: frame };
  vm.runInNewContext(block, {
    closing: false, rendererUrl: frame.url, window: { webContents: contents },
    update: async method => { count++; if (method === 'update.info') return 'info'; throw new Error('secret'); },
    service: { invoke() { throw new Error('do not call'); } },
    ipcMain: { handle: (_name, fn) => { handler = fn; } },
  });
  assert.equal((await handler({ ...event, senderFrame: { ...frame } }, 'update.download')).ok, false);
  assert.equal(count, 0);
  assert.equal((await handler(event, 'update.info')).data, 'info');
  const denied = await handler(event, 'update.check');
  assert.equal(denied.ok, false);
  assert.doesNotMatch(denied.error, /secret/);
  assert.equal(count, 2);
});
