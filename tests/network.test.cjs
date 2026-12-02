'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { isPublicAddress, validateBaseUrl, createPublicRequester } = require('../core/network.cjs');

function settlesWithinTurn(promise) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setImmediate(() => reject(Object.assign(new Error('request did not settle'), { code: 'NOT_SETTLED' })));
    }),
  ]);
}

test('blocks loopback, private, metadata, multicast and IPv6 transition addresses', () => {
  const blocked = ['0.0.0.0', '10.0.0.1', '127.0.0.1', '100.64.0.1', '169.254.169.254', '168.63.129.16', '172.16.0.1', '192.168.1.1', '192.0.2.1', '198.18.0.1', '198.51.100.1', '203.0.113.1', '224.0.0.1', '255.255.255.255', '::', '::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '64:ff9b::a00:1', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::', '3fff::1'];
  for (const address of blocked) assert.equal(isPublicAddress(address), false, address);
  for (const address of ['8.8.8.8', '1.1.1.1', '104.18.1.1', '2001:4860:4860::8888', '2606:4700:4700::1111']) assert.equal(isPublicAddress(address), true, address);
});

test('base URL rejects unsafe schemes, embedded credentials and obfuscated loopback', () => {
  for (const url of ['http://api.example.com/v1', 'https://user:pass@api.example.com/v1', 'https://api.example.com/v1?key=secret', 'https://api.example.com/v1#key', 'https://localhost/v1', 'https://127.0.0.1/v1', 'https://2130706433/v1', 'https://[::1]/v1', 'https://myhost.local/v1', 'file:///tmp/key']) {
    assert.throws(() => validateBaseUrl(url), undefined, url);
  }
  assert.equal(validateBaseUrl(' https://api.example.com/v1/ '), 'https://api.example.com/v1');
});

test('DNS validation rejects mixed public/private answers before opening a socket', async () => {
  let opened = false;
  const request = createPublicRequester({
    lookup: async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }],
    httpsRequest: () => { opened = true; },
  });
  await assert.rejects(request({ url: 'https://api.example.com/v1' }), error => error.code === 'PRIVATE_ADDRESS' && error.uncertain === false);
  assert.equal(opened, false);
});

function fakeHttps({ statusCode = 200, data = 'ok', headers = {}, inspect, hanging = false } = {}) {
  return (url, options, onResponse) => {
    inspect?.(url, options);
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      if (hanging) return;
      queueMicrotask(() => {
        const response = new EventEmitter();
        response.statusCode = statusCode;
        response.headers = headers;
        response.destroy = () => {};
        onResponse(response);
        response.emit('data', Buffer.from(data));
        response.emit('end');
      });
    };
    return req;
  };
}

test('checked DNS answer is pinned to the actual TLS request lookup', async () => {
  let lookupCalls = 0;
  let pinned;
  const request = createPublicRequester({
    lookup: async () => { lookupCalls++; return [{ address: '8.8.8.8', family: 4 }]; },
    httpsRequest: fakeHttps({ inspect: (_url, options) => {
      assert.equal(options.agent, false);
      options.lookup('api.example.com', { all: true }, (error, result) => { assert.equal(error, null); pinned = result; });
    } }),
  });
  assert.equal((await request({ url: 'https://api.example.com/v1' })).body.toString(), 'ok');
  assert.equal(lookupCalls, 1);
  assert.deepEqual(pinned, [{ address: '8.8.8.8', family: 4 }]);
});

test('redirects are rejected and never followed', async () => {
  let calls = 0;
  const request = createPublicRequester({
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
    httpsRequest: fakeHttps({ statusCode: 302, headers: { location: 'http://169.254.169.254' }, inspect: () => calls++ }),
  });
  await assert.rejects(request({ url: 'https://api.example.com/v1', method: 'POST' }), error => error.code === 'REDIRECT_BLOCKED' && error.uncertain);
  assert.equal(calls, 1);
});

test('cancellation aborts DNS without opening sockets and destroys an already sent request', async () => {
  let opened = 0;
  const early = new AbortController();
  const duringDNS = createPublicRequester({ lookup: () => new Promise(() => {}), httpsRequest: () => opened++ });
  const pending = duringDNS({ url: 'https://api.example.com/v1', signal: early.signal, timeoutMs: 100 });
  early.abort();
  await assert.rejects(pending, error => error.code === 'REQUEST_CANCELLED' && error.uncertain === false);
  assert.equal(opened, 0);
  let sent, destroyed = 0;
  const began = new Promise(resolve => { sent = resolve; });
  const late = new AbortController();
  const duringRequest = createPublicRequester({ lookup: async () => [{ address: '8.8.8.8', family: 4 }], httpsRequest: () => {
    const req = new EventEmitter(); req.end = () => sent(); req.destroy = () => destroyed++; return req;
  } });
  const response = duringRequest({ url: 'https://api.example.com/v1', method: 'POST', signal: late.signal, timeoutMs: 100 });
  await began; late.abort();
  await assert.rejects(response, error => error.code === 'REQUEST_CANCELLED' && error.uncertain === true);
  assert.equal(destroyed, 1);
});

test('response body limit and timeout produce safe uncertain errors for POST', async () => {
  const lookup = async () => [{ address: '8.8.8.8', family: 4 }];
  const request = createPublicRequester({ lookup, httpsRequest: fakeHttps({ data: 'too large' }) });
  await assert.rejects(request({ url: 'https://api.example.com/v1', method: 'POST', maxBytes: 2 }), error => error.code === 'RESPONSE_TOO_LARGE' && error.uncertain);
  const slowRequest = createPublicRequester({ lookup, httpsRequest: fakeHttps({ hanging: true }) });
  await assert.rejects(slowRequest({ url: 'https://api.example.com/v1', method: 'POST', timeoutMs: 10 }), error => error.code === 'REQUEST_TIMEOUT' && error.uncertain && error.safe);
});

test('idle timeout renews on chunks while the total timeout remains absolute', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let response;
  let destroyed = 0;
  const request = createPublicRequester({
    httpsRequest: (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => { destroyed++; };
      req.end = () => {
        response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        response.destroy = () => {};
        onResponse(response);
      };
      return req;
    },
  });
  let settled = false;
  const pending = request({ url: 'https://8.8.8.8/v1', timeoutMs: 400000, idleTimeoutMs: 180000, onChunk: () => {} })
    .finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  response.emit('data', Buffer.from('one'));
  t.mock.timers.tick(179999);
  assert.equal(settled, false);
  response.emit('data', Buffer.from('two'));
  t.mock.timers.tick(179999);
  assert.equal(settled, false);
  response.emit('data', Buffer.from('three'));
  response.emit('end');
  assert.equal((await pending).body.toString(), 'onetwothree');
  assert.equal(destroyed, 0);
});

test('idle timeout destroys a request after a quiet response interval', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let destroyed = 0;
  const request = createPublicRequester({
    httpsRequest: (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => { destroyed++; };
      req.end = () => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        response.destroy = () => {};
        onResponse(response);
        response.emit('data', Buffer.from('first'));
      };
      return req;
    },
  });
  const pending = request({ url: 'https://8.8.8.8/v1', method: 'POST', timeoutMs: 400000, idleTimeoutMs: 180000 });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(180000);
  await assert.rejects(settlesWithinTurn(pending), error => error.code === 'REQUEST_TIMEOUT' && error.uncertain);
  assert.equal(destroyed, 1);
});

test('total timeout is not renewed by continued response data', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let response;
  let destroyed = 0;
  const request = createPublicRequester({
    httpsRequest: (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => { destroyed++; };
      req.end = () => {
        response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        response.destroy = () => {};
        onResponse(response);
      };
      return req;
    },
  });
  const pending = request({ url: 'https://8.8.8.8/v1', method: 'POST', timeoutMs: 300000, idleTimeoutMs: 200000, onChunk: () => {} });
  await new Promise(resolve => setImmediate(resolve));
  for (let index = 0; index < 3; index++) {
    t.mock.timers.tick(100000);
    response.emit('data', Buffer.from('x'));
  }
  await assert.rejects(settlesWithinTurn(pending), error => error.code === 'REQUEST_TIMEOUT' && error.uncertain);
  assert.equal(destroyed, 1);
});

test('abort clears request timers and destroys the request once', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let destroyed = 0;
  let response;
  const controller = new AbortController();
  const request = createPublicRequester({
    httpsRequest: (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => { destroyed++; };
      req.end = () => {
        response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        response.destroy = () => {};
        onResponse(response);
      };
      return req;
    },
  });
  const pending = request({ url: 'https://8.8.8.8/v1', method: 'POST', timeoutMs: 300000, idleTimeoutMs: 180000, signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(pending, error => error.code === 'REQUEST_CANCELLED' && error.uncertain);
  t.mock.timers.tick(400000);
  assert.equal(destroyed, 1);
});

test('application protocol completion resolves without waiting for HTTP end', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let destroyed = 0;
  const request = createPublicRequester({
    httpsRequest: (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => { destroyed++; };
      req.end = () => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        response.destroy = () => {};
        onResponse(response);
        response.emit('data', Buffer.from('done'));
      };
      return req;
    },
  });
  const result = await settlesWithinTurn(request({ url: 'https://8.8.8.8/v1', onChunk: () => true }));
  assert.equal(result.body.toString(), 'done');
  assert.equal(destroyed, 1);
});
test('raw DNS errors never include untrusted upstream diagnostics', async () => {
  const request = createPublicRequester({ lookup: async () => { throw new Error('sensitive-value'); } });
  await assert.rejects(request({ url: 'https://api.example.com/v1' }), error => error.code === 'DNS_ERROR' && !error.message.includes('sensitive-value') && !error.uncertain);
});
