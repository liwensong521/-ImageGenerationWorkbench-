'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { pipeline } = require('node:stream/promises');
const { Transform } = require('node:stream');

const safe = message => Object.assign(new Error(message), { safe: true });
const API_HOST = 'api.github.com';
const RELEASE_HOSTS = new Set([
  'github.com',
  'release-assets.githubusercontent.com',
  'objects.githubusercontent.com',
  'github-releases.githubusercontent.com',
]);

function validateProxy(input) {
  if (input == null || input === '') return '';
  // A single origin only: Chromium interprets commas and semicolons as proxy rules.
  if (typeof input !== 'string' || input.length > 2048 ||
      !/^http:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::[1-9]\d{0,4})?\/?$/i.test(input)) {
    throw safe('仅支持不带账号密码的 HTTP 代理，例如 http://127.0.0.1:7890。');
  }
  let url;
  try { url = new URL(input); } catch { throw safe('代理地址无效，请输入 http://主机:端口。'); }
  return 'http://' + url.host;
}

// Official portable builds also use vX.Y.Z-YYYYMMDD-HHmm. Compare their
// labels as wall-clock minutes, independent of the local time zone.
function parseReleaseVersion(value) {
  if (typeof value !== 'string') return null;
  const match = /^((?:0|[1-9]\d{0,8})(?:\.(?:0|[1-9]\d{0,8})){2})(?:-(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d))?$/.exec(value);
  if (!match) return null;
  const [, version, y, m, d, hh, mm] = match;
  if (!y) return { version, stamp: null };
  const stamp = y + '-' + m + '-' + d + 'T' + hh + ':' + mm + ':00.000Z';
  if (!Number.isFinite(Date.parse(stamp)) || new Date(stamp).toISOString() !== stamp) return null;
  return { version, stamp };
}

function allowedUrl(input, kind) {
  let url;
  try { url = new URL(input); } catch { throw safe('更新地址无效。'); }
  const apiPath = '/repos/liwensong521/-ImageGenerationWorkbench-/releases/latest';
  const targetAllowed = kind === 'api'
    ? url.hostname === API_HOST && url.pathname === apiPath && !url.search
    : kind === 'sidecar'
      ? url.hostname === 'github.com' && projectAssetPath(url.pathname, true) && !url.search
      : kind === 'asset' && RELEASE_HOSTS.has(url.hostname) &&
        (url.hostname !== 'github.com' || projectAssetPath(url.pathname) && !url.search);
  if (url.protocol !== 'https:' || url.port || !targetAllowed || url.username || url.password || url.hash) {
    throw safe('更新地址不属于受支持的 GitHub HTTPS 地址。');
  }
  return url;
}

function headerLength(headers) {
  const raw = headers?.['content-length'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : null;
}

function projectAssetPath(pathname, sidecar = false) {
  const match = /^\/liwensong521\/-ImageGenerationWorkbench-\/releases\/download\/v([^/]+)\/ImagineWorkbench-([^/]+)-win-x64\.zip(\.sha256)?$/.exec(pathname);
  return Boolean(match && match[1] === match[2] && parseReleaseVersion(match[1]) && Boolean(match[3]) === sidecar);
}

function createUpdateNetwork({ electronNet, updateSession }) {
  if (!electronNet?.request || !updateSession?.setProxy) throw new TypeError('Electron network and isolated session are required.');
  let configuredProxy;
  async function configure(proxyInput) {
    const proxy = validateProxy(proxyInput);
    if (proxy === configuredProxy) return proxy;
    await updateSession.setProxy(proxy ? { proxyRules: 'https=' + new URL(proxy).host } : { mode: 'direct' });
    await updateSession.closeAllConnections?.();
    configuredProxy = proxy;
    return proxy;
  }

  function request(options = {}) {
    const { timeoutMs = 12000, maxBytes = 256 * 1024, signal } = options;
    const url = allowedUrl(options.url, options.kind === 'sidecar' ? 'sidecar' : 'api');
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 * 1024) throw safe('版本信息大小限制无效。');
    return configure(options.proxy).then(() => new Promise((resolve, reject) => {
      let settled = false;
      let size = 0;
      const chunks = [];
      let timer;
      let request;
      let currentUrl = url;
      let redirects = 0;
      const finish = (error, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        if (error) reject(error); else resolve(result);
      };
      const abort = () => {
        request?.abort();
        finish(safe('更新请求已取消。'));
      };
      try {
        if (signal?.aborted) return abort();
        request = electronNet.request({
          url: url.href, method: 'GET', session: updateSession, useSessionCookies: false, redirect: 'manual',
          headers: { ...options.headers, 'Accept-Encoding': 'identity' },
        });
        request.on('redirect', (_status, _method, target) => {
          if (options.kind !== 'sidecar') {
            request.abort();
            finish(safe('GitHub 版本信息请求返回了重定向，已阻止。'));
            return;
          }
          let next;
          try { next = new URL(target, currentUrl); } catch { next = null; }
          if (!next || next.protocol !== 'https:' || next.port || next.username || next.password || next.hash ||
              !RELEASE_HOSTS.has(next.hostname) || next.hostname === 'github.com' || ++redirects > 5) {
            request.abort();
            finish(safe('GitHub 校验文件重定向目标不受支持，已阻止。'));
            return;
          }
          currentUrl = next;
          request.followRedirect();
        });
        request.on('response', response => {
          response.on('data', chunk => {
            if (settled) return;
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += bytes.length;
            if (size > maxBytes) { request.abort(); finish(safe('GitHub 版本信息超过大小限制。')); return; }
            chunks.push(bytes);
          });
          response.on('end', () => finish(null, { statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
          response.on('error', () => finish(safe('读取 GitHub 版本信息失败，请检查代理和网络。')));
        });
        request.on('error', () => finish(safe('无法连接 GitHub，请检查代理地址和网络。')));
        timer = setTimeout(() => { request.abort(); finish(safe('连接 GitHub 超时，请检查代理地址和网络。')); }, timeoutMs);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) return abort();
        request.end();
      } catch { finish(safe('无法连接 GitHub，请检查代理地址和网络。')); }
    }));
  }

  async function download({ url: input, proxy, filePath, expectedBytes, expectedSha256 = null, maxBytes = 1024 ** 3, signal, onProgress, onCommit } = {}) {
    const initial = allowedUrl(input, 'asset');
    if (initial.hostname !== 'github.com' || !projectAssetPath(initial.pathname) || initial.search || !path.isAbsolute(filePath) || /^[\\/]{2}/.test(filePath) ||
        !Number.isSafeInteger(expectedBytes) || expectedBytes < 1 || expectedBytes > maxBytes ||
        (expectedSha256 !== null && !/^[a-fA-F0-9]{64}$/.test(expectedSha256))) {
      throw safe('更新包参数无效，请重新检查版本。');
    }
    await configure(proxy);
    const directory = path.dirname(filePath);
    const partialPath = path.join(directory, '.' + path.basename(filePath) + '.' + randomUUID() + '.part');
    try {
      const result = await new Promise((resolve, reject) => {
        let settled = false;
        let committing = false;
        let pipelineActive = false;
        let activeResponse = null;
        let timeoutError = null;
        let redirects = 0;
        let request;
        let timer;
        const finish = (error, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          if (error) reject(error); else resolve(value);
        };
        const abort = () => {
          if (committing) return;
          request?.abort();
          if (pipelineActive) activeResponse?.destroy?.();
          else finish(safe('DOWNLOAD_CANCELLED'));
        };
        try {
          if (signal?.aborted) return abort();
          request = electronNet.request({
            url: initial.href, method: 'GET', session: updateSession, useSessionCookies: false, redirect: 'manual',
            headers: { 'User-Agent': 'ImagineWorkbench', 'Accept-Encoding': 'identity' },
          });
          request.on('redirect', (_status, _method, target) => {
            let next;
            try { next = allowedUrl(new URL(target, initial).href, 'asset'); } catch (error) { request.abort(); finish(error.safe ? error : safe('GitHub 下载重定向目标无效。')); return; }
            if (++redirects > 5) { request.abort(); finish(safe('GitHub 下载重定向次数过多，已停止。')); return; }
            // Only GitHub and its official release asset hosts can receive this download.
            if (next.hostname === 'github.com' && next.href !== initial.href) {
              request.abort(); finish(safe('GitHub 下载重定向目标不受支持。')); return;
            }
            request.followRedirect();
          });
          request.on('response', response => {
            if (response.statusCode !== 200) { response.resume?.(); request.abort(); finish(safe('GitHub 未能提供完整更新包，请稍后重试。')); return; }
            const declared = headerLength(response.headers);
            if (declared !== null && declared !== expectedBytes) { request.abort(); finish(safe('下载大小与 GitHub 发布信息不一致。')); return; }
            let received = 0;
            let prefix = Buffer.alloc(0);
            const hash = createHash('sha256');
            let lastProgress = 0;
            const meter = new Transform({
              transform(chunk, _encoding, callback) {
                const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                received += bytes.length;
                if (received > maxBytes || received > expectedBytes) return callback(safe('下载内容超过 GitHub 公布的大小。'));
                if (prefix.length < 4) prefix = Buffer.concat([prefix, bytes.subarray(0, 4 - prefix.length)]);
                hash.update(bytes);
                const now = Date.now();
                if (typeof onProgress === 'function' && (now - lastProgress > 120 || received === expectedBytes)) {
                  lastProgress = now;
                  try { onProgress({ received, total: expectedBytes }); } catch { /* UI progress is best effort. */ }
                }
                callback(null, bytes);
              },
            });
            const output = fs.createWriteStream(partialPath, { flags: 'wx' });
            activeResponse = response;
            pipelineActive = true;
            void pipeline(response, meter, output, signal ? { signal } : {}).then(async () => {
              pipelineActive = false;
              activeResponse = null;
              if (received !== expectedBytes) throw safe('下载内容不完整，请重新下载。');
              if (prefix.length !== 4 || prefix.readUInt32LE(0) !== 0x04034b50) throw safe('下载内容不是有效的 ZIP 文件。');
              const sha256 = hash.digest('hex');
              if (expectedSha256 && expectedSha256.toLowerCase() !== sha256) throw safe('下载包 SHA-256 与 GitHub 发布信息不一致，文件已丢弃。');
              if (signal?.aborted) throw safe('DOWNLOAD_CANCELLED');
              // After validation, finish the local rename as one non-cancellable commit.
              committing = true;
              clearTimeout(timer);
              signal?.removeEventListener('abort', abort);
              try { onCommit?.(); } catch { /* Lifecycle notification is best effort. */ }
              await fs.promises.rename(partialPath, filePath);
              finish(null, { bytes: received, sha256 });
            }).catch(error => {
              pipelineActive = false;
              activeResponse = null;
              request.abort();
              finish(signal?.aborted ? safe('DOWNLOAD_CANCELLED') : timeoutError || (error.safe ? error : safe('写入更新包失败，请检查磁盘空间和目标文件夹。')));
            });
          });
          request.on('error', () => {
            if (pipelineActive && (signal?.aborted || timeoutError)) return;
            finish(signal?.aborted ? safe('DOWNLOAD_CANCELLED') : safe('下载中断，请检查代理地址和网络。'));
          });
          timer = setTimeout(() => {
            timeoutError = safe('下载超时，请检查代理地址和网络。');
            request.abort();
            if (pipelineActive) activeResponse?.destroy?.();
            else finish(timeoutError);
          }, 15 * 60 * 1000);
          signal?.addEventListener('abort', abort, { once: true });
          if (signal?.aborted) return abort();
          request.end();
        } catch { finish(safe('无法开始下载，请检查代理地址和目标文件夹。')); }
      });
      return result;
    } catch (error) {
      await fs.promises.rm(partialPath, { force: true }).catch(() => {});
      throw error;
    }
  }

  return { request, download };
}

module.exports = { validateProxy, parseReleaseVersion, createUpdateNetwork };
