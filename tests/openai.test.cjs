'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createOpenAIAdapter, createStreamParser } = require('../core/openai.cjs');

const provider = { baseUrl: 'https://api.example.com/v1' };
const model = { modelId: 'image-test', stream: false };
const apiKey = 'test-secret-not-a-real-key';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/wAAAABJRU5ErkJggg==', 'base64');
const json = (data, statusCode = 200) => ({ statusCode, headers: {}, body: Buffer.from(JSON.stringify(data)) });

test('connection check only reads models and explains generation has not been verified', async () => {
  const calls = [];
  const adapter = createOpenAIAdapter({ request: async options => { calls.push(options); return json({ data: [{ id: 'manual-model' }] }); } });
  const result = await adapter.testConnection({ provider, apiKey });
  assert.deepEqual(result.models, ['manual-model']);
  assert.match(result.message, /不代表/);
  assert.equal(calls[0].url, 'https://api.example.com/v1/models');
  assert.equal(calls[0].body, undefined);
  assert.equal(calls[0].headers.Authorization, `Bearer ${apiKey}`);
});

test('chat uses selected upstream model ID and prior conversation messages', async () => {
  let sent;
  const adapter = createOpenAIAdapter({ request: async options => { sent = options; return json({ choices: [{ message: { content: '你好' } }], usage: { total_tokens: 4, secret: apiKey } }); } });
  const messages = [{ role: 'user', content: '你好' }];
  const result = await adapter.chat({ provider, model: { modelId: 'user-entered-model', stream: false }, messages, apiKey });
  assert.equal(sent.url, 'https://api.example.com/v1/chat/completions');
  assert.deepEqual(JSON.parse(sent.body), { model: 'user-entered-model', messages, stream: false });
  assert.deepEqual(result, { text: '你好', usage: { total_tokens: 4 } });
});

test('stream usage is opt-in and the same abort signal reaches chat generation and result downloads', async () => {
  const signal = new AbortController().signal;
  for (const streamUsage of [false, true]) {
    let sent;
    const adapter = createOpenAIAdapter({ request: async options => {
      sent = options;
      options.onChunk(Buffer.from('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: {"usage":{"total_tokens":0}}\n\ndata: [DONE]\n\n'));
      return { statusCode: 200, headers: {}, body: Buffer.alloc(0) };
    } });
    const result = await adapter.chat({ provider, model: { ...model, stream: true, streamUsage }, apiKey, messages: [], signal });
    assert.deepEqual(JSON.parse(sent.body).stream_options, streamUsage ? { include_usage: true } : undefined);
    assert.equal(sent.signal, signal);
    assert.deepEqual(result.usage, { total_tokens: 0 });
  }
  const calls = [];
  const adapter = createOpenAIAdapter({ request: async options => {
    calls.push(options);
    return calls.length === 1 ? json({ data: [{ url: 'https://cdn.example.com/result.png' }] }) : { statusCode: 200, headers: {}, body: png };
  } });
  await adapter.generate({ provider, model, apiKey, prompt: 'test', signal });
  assert.equal(calls[0].signal, signal);
  assert.equal(calls[1].signal, signal);
  assert.equal(calls[1].headers.Authorization, undefined);
});

test('SSE parser handles arbitrary byte and CRLF boundaries with UTF-8 text', async () => {
  const updates = [];
  const source = Buffer.from('data: {"choices":[{"delta":{"content":"你"}}]}\r\n\r\ndata: {"choices":[{"delta":{"content":"好"}}]}\r\n\r\ndata: {"choices":[],"usage":{"total_tokens":7}}\r\n\r\ndata: [DONE]\r\n\r\n');
  const adapter = createOpenAIAdapter({ request: async options => {
    for (const byte of source) options.onChunk(Buffer.from([byte]));
    return { statusCode: 200, headers: {}, body: source };
  } });
  const result = await adapter.chat({ provider, model: { ...model, stream: true }, messages: [], apiKey, onDelta: text => updates.push(text) });
  assert.equal(result.text, '你好');
  assert.deepEqual(result.usage, { total_tokens: 7 });
  assert.deepEqual(updates, ['你', '你好']);
});

test('stream chat uses a 30-minute total timeout and renews its 3-minute idle timeout', async () => {
  let sent;
  const adapter = createOpenAIAdapter({ request: async options => {
    sent = options;
    options.onChunk(Buffer.from('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n'));
    return { statusCode: 200, headers: {}, body: Buffer.alloc(0) };
  } });
  await adapter.chat({ provider, model: { ...model, stream: true }, messages: [], apiKey });
  assert.equal(sent.timeoutMs, 1800000);
  assert.equal(sent.idleTimeoutMs, 180000);
});

test('stream chat returns on SSE DONE without HTTP end but still rejects streams missing DONE', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { EventEmitter } = require('node:events');
  const { createPublicRequester } = require('../core/network.cjs');
  const makeAdapter = ({ includeDone, endResponse }) => createOpenAIAdapter({ request: createPublicRequester({
    httpsRequest: (_url, _options, onResponse) => {
      const req = new EventEmitter();
      req.destroy = () => {};
      req.end = () => {
        const response = new EventEmitter();
        response.statusCode = 200;
        response.headers = {};
        response.destroy = () => {};
        onResponse(response);
        response.emit('data', Buffer.from(`data: {"choices":[{"delta":{"content":"ok"}}]}\n\n${includeDone ? 'data: [DONE]\n\n' : ''}`));
        if (endResponse) response.emit('end');
      };
      return req;
    },
  }) });
  const completed = await Promise.race([
    makeAdapter({ includeDone: true, endResponse: false }).chat({ provider: { baseUrl: 'https://8.8.8.8/v1' }, model: { ...model, stream: true }, messages: [], apiKey }),
    new Promise((_, reject) => setImmediate(() => reject(new Error('chat did not finish on DONE')))),
  ]);
  assert.equal(completed.text, 'ok');
  await assert.rejects(
    makeAdapter({ includeDone: false, endResponse: true }).chat({ provider: { baseUrl: 'https://8.8.8.8/v1' }, model: { ...model, stream: true }, messages: [], apiKey }),
    error => error.code === 'INCOMPLETE_STREAM' && error.uncertain,
  );
});
test('SSE truncation is uncertain and preserves partial reply events', () => {
  const updates = [];
  const parser = createStreamParser({ apiKey, onDelta: value => updates.push(value) });
  parser.push(Buffer.from('data: {"choices":[{"delta":{"content":"部分回复"}}]}\n\n'));
  assert.throws(() => parser.finish(), error => error.code === 'INCOMPLETE_STREAM' && error.uncertain && error.safe);
  assert.deepEqual(updates, ['部分回复']);
});

test('generation saves decoded image bytes and does not send unsupported response_format', async () => {
  let sent;
  const adapter = createOpenAIAdapter({ request: async options => { sent = options; return json({ data: [{ b64_json: png.toString('base64') }] }); } });
  const result = await adapter.generate({ provider, model, apiKey, prompt: '山水', params: { size: '1024x1024', n: 1, quality: 'high' } });
  assert.equal(sent.url, 'https://api.example.com/v1/images/generations');
  assert.deepEqual(JSON.parse(sent.body), { model: 'image-test', prompt: '山水', n: 1, size: '1024x1024', quality: 'high' });
  assert.equal(result.images[0].mimeType, 'image/png');
  assert.deepEqual(result.images[0].bytes, png);
});

test('image result URL is downloaded without forwarding API credentials', async () => {
  const calls = [];
  const adapter = createOpenAIAdapter({ request: async options => {
    calls.push(options);
    return calls.length === 1 ? json({ data: [{ url: 'https://cdn.example.com/image.png?signature=abc' }] }) : { statusCode: 200, headers: {}, body: png };
  } });
  await adapter.generate({ provider, model, apiKey, prompt: 'test' });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.Authorization, undefined);
  assert.equal(calls[1].url, 'https://cdn.example.com/image.png?signature=abc');
});

test('reference images use multipart images/edits with safe filenames', async () => {
  let sent;
  const adapter = createOpenAIAdapter({ request: async options => { sent = options; return json({ data: [{ b64_json: png.toString('base64') }] }); } });
  await adapter.generate({ provider, model, apiKey, prompt: '修改', referenceImages: [{ bytes: png, fileName: 'bad\r\nheader.png', mimeType: 'text/html' }] });
  assert.equal(sent.url, 'https://api.example.com/v1/images/edits');
  assert.match(sent.headers['Content-Type'], /^multipart\/form-data; boundary=workbench-/);
  const body = sent.body.toString('latin1');
  assert.match(body, /name="image\[\]"; filename="reference-1.png"/);
  assert.match(body, /Content-Type: image\/png/);
  assert.ok(!body.includes('bad\r\nheader'));
});

test('HTTP 401 is definite failure and raw provider errors are never exposed', async () => {
  let count = 0;
  const adapter = createOpenAIAdapter({ request: async () => { count++; return json({ error: { message: `invalid key ${apiKey}` } }, 401); } });
  await assert.rejects(adapter.generate({ provider, model, apiKey, prompt: 'test' }), error => error.code === 'HTTP_401' && !error.uncertain && !error.message.includes(apiKey) && error.safe);
  assert.equal(count, 1);
});

test('HTTP 500 and malformed billed responses are uncertain and never retried', async () => {
  for (const response of [json({ error: apiKey }, 500), json({ data: [] }), { statusCode: 200, body: Buffer.from(apiKey) }]) {
    let count = 0;
    const adapter = createOpenAIAdapter({ request: async () => { count++; return response; } });
    await assert.rejects(adapter.generate({ provider, model, apiKey, prompt: 'test' }), error => error.uncertain && !error.message.includes(apiKey));
    assert.equal(count, 1);
  }
});

test('invalid image data and failed result downloads remain uncertain', async () => {
  for (const entry of [{ b64_json: Buffer.from('<html>oops</html>').toString('base64') }, { url: 'https://cdn.example.com/image.png' }]) {
    let count = 0;
    const adapter = createOpenAIAdapter({ request: async () => { if (count++) throw new Error(apiKey); return json({ data: [entry] }); } });
    await assert.rejects(adapter.generate({ provider, model, apiKey, prompt: 'test' }), error => error.uncertain && !error.message.includes(apiKey));
  }
});

test('provider echoes cannot expose the actual credential in text or model list', async () => {
  const adapter = createOpenAIAdapter({ request: async () => json({ choices: [{ message: { content: `Echo ${apiKey}` } }] }) });
  const result = await adapter.chat({ provider, model, apiKey, messages: [] });
  assert.equal(result.text, 'Echo [密钥已隐藏]');
});

test('a later failed download keeps earlier image bytes for local recovery', async () => {
  let count = 0;
  const adapter = createOpenAIAdapter({ request: async () => {
    if (count++) throw new Error('download unavailable');
    return json({ data: [{ b64_json: png.toString('base64') }, { url: 'https://cdn.example.com/missing.png' }] });
  } });
  await assert.rejects(adapter.generate({ provider, model, apiKey, prompt: 'test', params: { n: 2 } }), error => {
    assert.equal(error.uncertain, true);
    assert.equal(error.code, 'IMAGE_DOWNLOAD_FAILED');
    assert.equal(error.partialImages.length, 1);
    assert.deepEqual(error.partialImages[0].bytes, png);
    return true;
  });
});

test('a failed image does not prevent saving valid images later in the result', async () => {
  const adapter = createOpenAIAdapter({ request: async () => json({ data: [{ b64_json: 'invalid' }, { b64_json: png.toString('base64') }] }) });
  await assert.rejects(adapter.generate({ provider, model, apiKey, prompt: 'test', params: { n: 2 } }), error => {
    assert.equal(error.uncertain, true);
    assert.equal(error.partialImages.length, 1);
    assert.deepEqual(error.partialImages[0].bytes, png);
    return true;
  });
});
