'use strict';

const http = require('node:http');
const https = require('node:https');
const dns = require('node:dns').promises;
const net = require('node:net');

class ProviderError extends Error {
  constructor(message, code = 'PROVIDER_ERROR', uncertain = false) {
    super(message);
    this.name = 'ProviderError';
    this.code = code;
    this.uncertain = uncertain;
    this.safe = true;
  }
}

function ipv4Number(address) {
  return address.split('.').reduce((value, octet) => value * 256 + Number(octet), 0);
}

function ipv6Number(address) {
  const halves = address.toLowerCase().split('::');
  if (halves.length > 2 || address.includes('.') || address.includes('%')) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const parts = halves.length === 2
    ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right]
    : left;
  if (parts.length !== 8) return null;
  return parts.reduce((value, part) => (value << 16n) | BigInt(parseInt(part, 16)), 0n);
}

function isPublicAddress(input) {
  const address = String(input).replace(/^\[|\]$/g, '');
  const family = net.isIP(address);
  if (family === 4) {
    const value = ipv4Number(address);
    const excluded = [
      ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
      ['168.63.129.16', 32], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
      ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
      ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
    ];
    return !excluded.some(([start, bits]) => Math.floor(value / 2 ** (32 - bits)) === Math.floor(ipv4Number(start) / 2 ** (32 - bits)));
  }
  if (family === 6) {
    const value = ipv6Number(address);
    // Only ordinary global unicast addresses; exclude transition and special-purpose networks.
    if (value === null || value >> 125n !== 1n) return false;
    const excluded = [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]];
    return !excluded.some(([start, bits]) => value >> BigInt(128 - bits) === ipv6Number(start) >> BigInt(128 - bits));
  }
  return false;
}

function parsePublicUrl(input, baseOnly = false) {
  let url;
  try { url = new URL(String(input)); } catch { throw new ProviderError('请输入有效的 HTTPS API 地址。', 'INVALID_URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (baseOnly && url.search)) {
    throw new ProviderError('API 地址必须使用 HTTPS，且不能包含凭证、查询参数或片段。', 'INVALID_URL');
  }
  const hostname = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal') || !hostname.includes('.') && !net.isIP(hostname)) {
    throw new ProviderError('仅允许公网供应商地址，不支持本机或内部网络地址。', 'PRIVATE_ADDRESS');
  }
  if (net.isIP(hostname) && !isPublicAddress(hostname)) {
    throw new ProviderError('仅允许公网供应商地址，不支持本机或内部网络地址。', 'PRIVATE_ADDRESS');
  }
  return url;
}

function validateBaseUrl(input) {
  return parsePublicUrl(String(input).trim(), true).href.replace(/\/+$/, '');
}

// Match the original authority before WHATWG URL normalizes integer, hex,
// shortened, escaped or Unicode spellings of an IPv4 address.
function localBase(input) {
  const match = typeof input === 'string' && input.length <= 2048 &&
    /^http:\/\/(localhost|127\.0\.0\.1):([1-9][0-9]{0,4})((?:\/[a-z0-9._~-]+)*\/*)$/i.exec(input);
  if (!match || Number(match[2]) > 65535 || match[3].split('/').some(part => part === '.' || part === '..')) {
    throw new ProviderError('本机地址请用 http://localhost:3000/v1 或 http://127.0.0.1:端口/v1，不能含凭证、查询参数或片段。', 'INVALID_LOCAL_URL');
  }
  return 'http://' + match[1].toLowerCase() + ':' + match[2] + match[3].replace(/\/+$/, '');
}

function validateProviderBaseUrl(provider, allowLocalProviders = false) {
  if (provider.localOnly !== true) return validateBaseUrl(provider.baseUrl);
  if (allowLocalProviders !== true) throw new ProviderError('此环境未开启本机供应商。', 'LOCAL_PROVIDER_DISABLED');
  return localBase(provider.baseUrl);
}

// Only first-party API routes receive a local scope. Never pass this object
// to the separate downloader for URLs found in an upstream response.
function providerEndpoint(provider, route, allowLocalProviders) {
  const base = validateProviderBaseUrl(provider, allowLocalProviders);
  return { url: base + '/' + route, ...(provider.localOnly === true ? { localBaseUrl: base } : {}) };
}

function parseLocalRequest(input, scope) {
  const base = new URL(localBase(scope));
  // Model pagination uses URL.searchParams. Only the internally built route
  // can have a query, never the configured base, credentials or a fragment.
  const prefix = base.href.replace(/\/$/, '') + '/';
  let url;
  try { url = new URL(input); } catch { /* handled below */ }
  if (!url || typeof input !== 'string' || !(input.startsWith(prefix) || input.startsWith(scope + '/')) ||
      !url.href.startsWith(prefix) || url.username || url.password || input.includes('#') || /[\\\x00-\x20]/.test(input)) {
    throw new ProviderError('请求超出已确认的本机服务地址。', 'INVALID_LOCAL_URL');
  }
  return url;
}

function createPublicRequester(options = {}) {
  return createProviderRequester({ ...options, allowLocalProviders: false });
}

function createProviderRequester({ allowLocalProviders = false, lookup = dns.lookup.bind(dns), httpsRequest = https.request, httpRequest = http.request } = {}) {
  return async function request({ url: input, localBaseUrl, method = 'GET', headers = {}, body, timeoutMs = 120000, idleTimeoutMs, maxBytes = 32 * 1024 * 1024, onChunk, signal } = {}) {
    const cancelError = uncertain => new ProviderError('已停止本地等待；供应商可能仍在执行，请先核对记录。', 'REQUEST_CANCELLED', uncertain);
    if (signal?.aborted) throw cancelError(false);
    const local = allowLocalProviders === true && localBaseUrl !== undefined;
    const url = local ? parseLocalRequest(input, localBaseUrl) : parsePublicUrl(input);
    if (local) {
      // Preserve the service's HTTP Host header, not its DNS resolution.
      headers = { ...headers, Host: url.host };
      url.hostname = '127.0.0.1';
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, '');
    const started = Date.now();
    let lookupTimer;
    let abortLookup;
    let addresses;
    try {
      addresses = net.isIP(hostname)
        ? [{ address: hostname, family: net.isIP(hostname) }]
        : await Promise.race([
          lookup(hostname, { all: true, verbatim: true }),
          new Promise((_, reject) => {
            lookupTimer = setTimeout(() => reject(new ProviderError('解析供应商地址超时，请检查网络。', 'DNS_TIMEOUT')), Math.min(timeoutMs, idleTimeoutMs ?? Infinity, 15000));
            abortLookup = () => reject(cancelError(false));
            signal?.addEventListener('abort', abortLookup, { once: true });
            if (signal?.aborted) abortLookup();
          }),
        ]);
    } catch (error) {
      if (error instanceof ProviderError) throw error;
      throw new ProviderError('无法解析供应商地址，请检查 API 地址与网络。', 'DNS_ERROR');
    } finally { clearTimeout(lookupTimer); if (abortLookup) signal?.removeEventListener('abort', abortLookup); }
    if (signal?.aborted) throw cancelError(false);
    if (!Array.isArray(addresses) || addresses.length === 0 || addresses.some(entry => local ? entry.address !== '127.0.0.1' : !isPublicAddress(entry.address))) {
      throw new ProviderError('供应商地址解析到受限网络，已阻止请求。', 'PRIVATE_ADDRESS');
    }
    const selected = addresses[0];
    const remaining = timeoutMs - (Date.now() - started);
    if (remaining <= 0) throw new ProviderError('连接供应商超时，请检查网络。', 'CONNECTION_TIMEOUT');
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer;
      let idleTimer;
      let req;
      let sent = false;
      const abortRequest = () => { if (finish(cancelError(sent && method !== 'GET'))) req?.destroy(); };
      const finish = (error, result) => {
        if (settled) return false;
        settled = true;
        clearTimeout(timer);
        clearTimeout(idleTimer);
        signal?.removeEventListener('abort', abortRequest);
        if (error) reject(error); else resolve(result);
        return true;
      };
      const timeout = () => {
        if (finish(new ProviderError('请求超时；供应商可能已处理，请先核对记录再决定是否重试。', 'REQUEST_TIMEOUT', method !== 'GET'))) req?.destroy();
      };
      const renewIdle = delay => {
        if (idleTimeoutMs === undefined) return;
        clearTimeout(idleTimer);
        idleTimer = setTimeout(timeout, Math.max(0, delay));
      };
      try {
        const transport = local ? httpRequest : httpsRequest;
        req = transport(url, {
          method,
          headers: { 'Accept-Encoding': 'identity', ...headers },
          agent: false,
          family: selected.family,
          // DNS is resolved and checked exactly once; the socket cannot re-resolve it.
          lookup: (_host, options, callback) => {
            const done = typeof options === 'function' ? options : callback;
            if (options && options.all) done(null, [selected]);
            else done(null, selected.address, selected.family);
          },
        }, response => {
          const chunks = [];
          let size = 0;
          const failResponse = error => { if (finish(error)) req.destroy(); };
          if (response.statusCode >= 300 && response.statusCode < 400) {
            failResponse(new ProviderError('供应商返回重定向，已阻止。请填写最终 API 地址。', 'REDIRECT_BLOCKED', method !== 'GET'));
            return;
          }
          if (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity') {
            failResponse(new ProviderError('供应商返回不支持的压缩响应。', 'UNSUPPORTED_ENCODING', method !== 'GET'));
            return;
          }
          if (Number(response.headers['content-length']) > maxBytes) {
            failResponse(new ProviderError('供应商响应超过本地大小限制。', 'RESPONSE_TOO_LARGE', method !== 'GET'));
            return;
          }
          response.on('data', chunk => {
            if (settled) return;
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += bytes.length;
            if (size > maxBytes) {
              failResponse(new ProviderError('供应商响应超过本地大小限制。', 'RESPONSE_TOO_LARGE', method !== 'GET'));
              return;
            }
            chunks.push(bytes);
            if (response.statusCode >= 200 && response.statusCode < 300) {
              if (bytes.length) renewIdle(idleTimeoutMs);
              if (onChunk) {
                try {
                  if (onChunk(bytes) === true && finish(null, { statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) })) req.destroy();
                } catch { failResponse(new ProviderError('供应商流式响应无法解析，任务状态待确认。', 'INVALID_STREAM', method !== 'GET')); }
              }
            }
          });
          response.on('end', () => finish(null, { statusCode: response.statusCode, headers: response.headers, body: Buffer.concat(chunks) }));
          response.on('aborted', () => finish(new ProviderError('连接已中断；请求可能已被处理，请先核对供应商记录。', 'CONNECTION_INTERRUPTED', method !== 'GET')));
          response.on('error', () => finish(new ProviderError('读取供应商响应失败；请先核对供应商记录。', 'RESPONSE_ERROR', method !== 'GET')));
        });
        req.on('error', () => finish(new ProviderError('无法完成供应商请求；请检查网络并核对供应商记录。', 'NETWORK_ERROR', method !== 'GET')));
        timer = setTimeout(timeout, remaining);
        renewIdle(idleTimeoutMs - (Date.now() - started));
        signal?.addEventListener('abort', abortRequest, { once: true });
        if (signal?.aborted) { abortRequest(); return; }
        sent = true;
        req.end(body);
      } catch {
        if (finish(new ProviderError('无法建立供应商连接，请检查配置。', 'CONNECTION_ERROR', method !== 'GET'))) req?.destroy();
      }
    });
  };
}

module.exports = { ProviderError, isPublicAddress, validateBaseUrl, validateProviderBaseUrl, providerEndpoint, createPublicRequester, createProviderRequester };
