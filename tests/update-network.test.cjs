'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { createHash } = require('node:crypto');
const { validateProxy, createUpdateNetwork } = require('../app/update-network.cjs');

const apiUrl = 'https://api.github.com/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest';
const releaseUrl = 'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases/download/v1.2.3/ImagineWorkbench-1.2.3-win-x64.zip';
const sidecarUrl = 'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases/download/v0.2.0-20261217-1532/ImagineWorkbench-0.2.0-20261217-1532-win-x64.zip.sha256';
const zip = Buffer.concat([Buffer.from('PK\x03\x04'), Buffer.from('update package fixture')]);
const digest = createHash('sha256').update(zip).digest('hex');

class FakeRequest extends EventEmitter {
  constructor(options, fixture) {
    super();
    this.options = options;
    this.fixture = fixture;
    this.aborted = false;
    this.followCount = 0;
  }

  end() { queueMicrotask(() => this.dispatch(this.options.url)); }

  dispatch(url) {
    if (this.aborted) return;
    const result = this.fixture(url, this.options) || {};
    if (result.redirect) {
      this.redirectTarget = result.redirect;
      this.emit('redirect', result.redirectStatus || 302, 'GET', result.redirect);
      return;
    }
    const response = new PassThrough();
    response.statusCode = result.statusCode ?? 200;
    response.headers = result.headers || {};
    this.response = response;
    this.emit('response', response);
    if (result.respond) result.respond(response);
    else if (result.hang) response.write(result.body || Buffer.alloc(0));
    else response.end(result.body || Buffer.alloc(0));
  }

  followRedirect() {
    this.followCount++;
    queueMicrotask(() => this.dispatch(this.redirectTarget));
  }

  abort() {
    this.aborted = true;
    if (this.response && !this.response.destroyed) this.response.destroy();
  }
}

function createHarness(fixture) {
  const requests = [];
  const proxyConfigs = [];
  let closedConnections = 0;
  const updateSession = {
    async setProxy(config) { proxyConfigs.push(config); },
    async closeAllConnections() { closedConnections++; },
  };
  const electronNet = {
    request(options) {
      const request = new FakeRequest(options, fixture);
      requests.push(request);
      return request;
    },
  };
  return {
    network: createUpdateNetwork({ electronNet, updateSession }),
    requests, proxyConfigs,
    get closedConnections() { return closedConnections; },
    updateSession,
  };
}

async function tempFolder(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'workbench-update-network-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test('validateProxy accepts direct mode and a plain HTTP origin, and rejects unsafe proxy URLs', () => {
  assert.equal(validateProxy(undefined), '');
  assert.equal(validateProxy(''), '');
  assert.equal(validateProxy('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.equal(validateProxy('http://localhost:8080/'), 'http://localhost:8080');
  for (const value of [
    ' https://127.0.0.1:7890',
    'http://user:pass@127.0.0.1:7890',
    'http://127.0.0.1:7890/path',
    'http://127.0.0.1:0',
    'http://proxy,other:9000',
    'http://127.0.0.1:7890/?token=x',
    'http://127.0.0.1:7890/#fragment',
    'not a URL',
    'x'.repeat(2049),
    7890,
  ]) assert.throws(() => validateProxy(value), error => error.safe === true);
});

test('request applies direct and HTTP proxy settings and caches an unchanged proxy', async () => {
  const harness = createHarness(url => ({ body: Buffer.from(url === apiUrl ? '{"ok":true}' : 'unexpected') }));
  const direct = await harness.network.request({ url: apiUrl });
  assert.equal(direct.statusCode, 200);
  assert.equal(direct.body.toString(), '{"ok":true}');
  assert.deepEqual(harness.proxyConfigs, [{ mode: 'direct' }]);
  assert.equal(harness.closedConnections, 1);

  await harness.network.request({ url: apiUrl, proxy: 'http://127.0.0.1:7890' });
  await harness.network.request({ url: apiUrl, proxy: 'http://127.0.0.1:7890' });
  assert.deepEqual(harness.proxyConfigs, [
    { mode: 'direct' },
    { proxyRules: 'https=127.0.0.1:7890' },
  ]);
  assert.equal(harness.closedConnections, 2);
  assert.ok(harness.requests.every(request => request.options.session === harness.updateSession));
  assert.ok(harness.requests.every(request => request.options.useSessionCookies === false));
  assert.ok(harness.requests.every(request => request.options.headers['Accept-Encoding'] === 'identity'));
});

test('only the GitHub API host can serve release metadata, and API redirects are refused', async () => {
  const blocked = createHarness(() => ({ body: Buffer.from('unexpected') }));
  for (const url of [
    'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases/latest',
    'https://api.github.com.evil.example/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest',
    'https://user@api.github.com/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest',
    'http://api.github.com/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest',
    'https://api.github.com/repos/example/workbench/releases/latest',
  ]) {
    assert.throws(() => blocked.network.request({ url }), error => error.safe === true);
  }
  assert.equal(blocked.requests.length, 0);

  const redirect = createHarness(url => ({
    redirect: url === apiUrl ? 'https://api.github.com/repos/example/workbench/releases/other' : null,
  }));
  await assert.rejects(redirect.network.request({ url: apiUrl }), /重定向.*阻止/);
  assert.equal(redirect.requests.length, 1);
  assert.equal(redirect.requests[0].followCount, 0);
  assert.equal(redirect.requests[0].aborted, true);
});

test('sidecar reads allow only the exact project release checksum asset', async () => {
  const cdnUrl = 'https://release-assets.githubusercontent.com/assets/sidecar?signature=fixture';
  const harness = createHarness(url => url === sidecarUrl
    ? { redirect: cdnUrl }
    : { body: Buffer.from(digest) });
  const result = await harness.network.request({ url: sidecarUrl, kind: 'sidecar', maxBytes: 4096 });
  assert.equal(result.body.toString(), digest);
  assert.equal(harness.requests[0].options.redirect, 'manual');
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].followCount, 1);
  for (const url of [
    'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases/latest',
    'https://github.com/liwensong521/-ImageGenerationWorkbench-/releases/download/v1.2.3/ImagineWorkbench-1.2.4-win-x64.zip.sha256',
    'https://github.com/other/project/releases/download/v1.2.3/ImagineWorkbench-1.2.3-win-x64.zip.sha256',
  ]) assert.throws(() => harness.network.request({ url, kind: 'sidecar' }), error => error.safe === true);
  assert.equal(harness.requests.length, 1);
  const blocked = createHarness(() => ({ redirect: 'https://downloads.example.com/forged.sha256' }));
  await assert.rejects(blocked.network.request({ url: sidecarUrl, kind: 'sidecar', maxBytes: 4096 }), /重定向目标不受支持/);
  assert.equal(blocked.requests[0].followCount, 0);
  assert.equal(blocked.requests[0].aborted, true);
});

test('download follows an official GitHub asset redirect, reports progress, and verifies the saved ZIP', async t => {
  const directory = await tempFolder(t);
  const filePath = path.join(directory, 'ImagineWorkbench.zip');
  const assetUrl = 'https://release-assets.githubusercontent.com/assets/123?signature=fixture';
  const harness = createHarness(url => {
    if (url === releaseUrl) return { redirect: assetUrl };
    assert.equal(url, assetUrl);
    return { body: zip, headers: { 'content-length': String(zip.length) } };
  });
  const progress = [];
  const result = await harness.network.download({
    url: releaseUrl, proxy: 'http://127.0.0.1:7890', filePath,
    expectedBytes: zip.length, expectedSha256: digest,
    onProgress: value => progress.push(value),
  });

  assert.deepEqual(result, { bytes: zip.length, sha256: digest });
  assert.deepEqual(await fs.readFile(filePath), zip);
  assert.deepEqual(await fs.readdir(directory), ['ImagineWorkbench.zip']);
  assert.deepEqual(progress.at(-1), { received: zip.length, total: zip.length });
  assert.equal(harness.requests.length, 1);
  assert.equal(harness.requests[0].followCount, 1);
  assert.equal(harness.requests[0].options.url, releaseUrl);
  assert.equal(harness.requests[0].options.session, harness.updateSession);
  assert.equal(harness.requests[0].options.useSessionCookies, false);
  assert.deepEqual(harness.proxyConfigs, [{ proxyRules: 'https=127.0.0.1:7890' }]);
});

test('download accepts only the official release origin and restricted HTTPS asset redirects', async t => {
  const directory = await tempFolder(t);
  const harness = createHarness(() => ({ body: zip }));
  for (const url of [
    'https://example.com/releases/download/v1.2.3/ImagineWorkbench.zip',
    'https://release-assets.githubusercontent.com/assets/123',
    'https://github.com.evil.example/releases/download/v1.2.3/ImagineWorkbench.zip',
    'https://github.com/other/repo/releases/download/v1.2.3/ImagineWorkbench-1.2.3-win-x64.zip',
  ]) {
    await assert.rejects(() => harness.network.download({ url, filePath: path.join(directory, 'blocked.zip'), expectedBytes: zip.length }));
  }
  assert.equal(harness.requests.length, 0);

  const redirect = createHarness(url => ({
    redirect: url === releaseUrl ? 'https://downloads.example.com/forged.zip' : null,
  }));
  await assert.rejects(redirect.network.download({
    url: releaseUrl, filePath: path.join(directory, 'blocked.zip'), expectedBytes: zip.length,
  }), /更新地址不属于受支持的 GitHub HTTPS 地址/);
  assert.equal(redirect.requests[0].followCount, 0);
  assert.equal(redirect.requests[0].aborted, true);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('download rejects bad size, incomplete bodies, non-ZIP bytes, and a mismatched SHA-256', async t => {
  const directory = await tempFolder(t);
  const cases = [
    {
      name: 'declared size mismatch',
      body: zip,
      headers: { 'content-length': String(zip.length + 1) },
      expectedBytes: zip.length,
      message: /大小与 GitHub 发布信息不一致/,
    },
    {
      name: 'body too large',
      body: Buffer.concat([zip, Buffer.from('x')]),
      expectedBytes: zip.length,
      message: /超过 GitHub 公布的大小/,
    },
    {
      name: 'incomplete body',
      body: zip.subarray(0, zip.length - 1),
      expectedBytes: zip.length,
      message: /下载内容不完整/,
    },
    {
      name: 'not a ZIP',
      body: Buffer.from('nope'),
      expectedBytes: 4,
      message: /不是有效的 ZIP/,
    },
    {
      name: 'digest mismatch',
      body: zip,
      expectedBytes: zip.length,
      expectedSha256: '0'.repeat(64),
      message: /SHA-256 与 GitHub 发布信息不一致/,
    },
  ];

  for (const item of cases) {
    const filePath = path.join(directory, item.name.replaceAll(' ', '-') + '.zip');
    const harness = createHarness(() => ({ body: item.body, headers: item.headers }));
    await assert.rejects(harness.network.download({
      url: releaseUrl, filePath, expectedBytes: item.expectedBytes, expectedSha256: item.expectedSha256 ?? null,
    }), item.message, item.name);
    await assert.rejects(fs.stat(filePath), { code: 'ENOENT' }, item.name + ' leaves no destination file');
    assert.deepEqual(await fs.readdir(directory), [], item.name + ' removes its partial file');
  }
});

test('cancelling a streaming download removes the partial file and leaves no ZIP', async t => {
  const directory = await tempFolder(t);
  const filePath = path.join(directory, 'ImagineWorkbench.zip');
  const controller = new AbortController();
  let reportProgress;
  const progressStarted = new Promise(resolve => { reportProgress = resolve; });
  const harness = createHarness(() => ({
    hang: true,
    body: zip,
    headers: { 'content-length': String(zip.length) },
  }));
  const pending = harness.network.download({
    url: releaseUrl, filePath, expectedBytes: zip.length, signal: controller.signal,
    onProgress: reportProgress,
  });

  await progressStarted;
  let partialFiles = [];
  for (let attempt = 0; attempt < 50; attempt++) {
    partialFiles = (await fs.readdir(directory)).filter(name => name.endsWith('.part'));
    if (partialFiles.length) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(partialFiles.length, 1, 'stream has opened its temporary file before cancellation');
  controller.abort();
  await assert.rejects(pending, /DOWNLOAD_CANCELLED/);
  assert.equal(harness.requests[0].aborted, true);
  assert.deepEqual(await fs.readdir(directory), []);
});

test('cancellation after a validated download enters commit cannot report a false cancellation', async t => {
  const directory = await tempFolder(t);
  const filePath = path.join(directory, 'ImagineWorkbench.zip');
  const controller = new AbortController();
  const harness = createHarness(() => ({ body: zip, headers: { 'content-length': String(zip.length) } }));
  let commits = 0;
  const result = await harness.network.download({
    url: releaseUrl, filePath, expectedBytes: zip.length, expectedSha256: digest, signal: controller.signal,
    onCommit() { commits++; controller.abort(); },
  });
  assert.deepEqual(result, { bytes: zip.length, sha256: digest });
  assert.equal(commits, 1);
  assert.deepEqual(await fs.readFile(filePath), zip);
  assert.deepEqual(await fs.readdir(directory), ['ImagineWorkbench.zip']);
});
