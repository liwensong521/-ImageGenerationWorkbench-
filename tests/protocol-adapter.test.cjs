'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createProtocolAdapter } = require('../core/protocol-adapter.cjs');
const { ProviderError } = require('../core/network.cjs');
const apiKey = 'fixture-secret-do-not-leak';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/wAAAABJRU5ErkJggg==', 'base64');
const image = `data:image/png;base64,${png.toString('base64')}`;
const json = (data, statusCode = 200) => ({ statusCode, headers: {}, body: Buffer.from(JSON.stringify(data)) });
const provider = protocol => ({ baseUrl: 'https://api.example.com/custom/v1', protocol });
const model = (protocol, extra = {}) => ({ modelId: 'chosen-model', protocol, kind: 'chat', stream: false, ...extra });
const messages = [
  { role: 'system', content: 'Be helpful' },
  { role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image_url', image_url: { url: image } }] },
  { role: 'assistant', content: 'An image' },
  { role: 'user', content: 'Continue' },
];
const sse = entries => entries.map(entry => `data: ${JSON.stringify(entry)}\r\n\r\n`).join('');
const responsesEvents = [
  { type: 'response.created', response: { status: 'in_progress' } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '你' },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: '好' },
  { type: 'response.completed', response: { status: 'completed', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } } },
];
const anthropicEvents = [
  { type: 'message_start', message: { type: 'message', usage: { input_tokens: 4, output_tokens: 0 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '你' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '好' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } },
  { type: 'message_stop' },
];
const geminiEvents = [
  { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '你' }] } }] },
  { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: '好' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } },
];

// These tests catch wrong wire formats, silently dropped images/system context, and wrong routing.
test('Responses sends input blocks, extracts only visible assistant text and normalizes usage', async () => {
  let sent;
  const adapter = createProtocolAdapter({ request: async opts => { sent = opts; return json({ status: 'completed', output: [
    { type: 'reasoning', summary: [{ text: 'private reasoning' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '你好' }] },
  ], usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } }); } });
  const result = await adapter.chat({ provider: provider('openai-chat'), model: model('openai-responses'), apiKey, messages });
  assert.equal(sent.url, 'https://api.example.com/custom/v1/responses');
  assert.equal(sent.headers.Authorization, `Bearer ${apiKey}`);
  const body = JSON.parse(sent.body);
  assert.equal(body.model, 'chosen-model');
  assert.equal(body.stream, false);
  assert.deepEqual(body.input[0], { role: 'system', content: [{ type: 'input_text', text: 'Be helpful' }] });
  assert.deepEqual(body.input[1].content, [{ type: 'input_text', text: 'Describe' }, { type: 'input_image', image_url: image }]);
  assert.deepEqual(body.input[2], { role: 'assistant', content: [{ type: 'output_text', text: 'An image' }] });
  assert.deepEqual(result, { text: '你好', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } });
});

test('Anthropic separates system context, translates images and sends configured output limit', async () => {
  let sent;
  const adapter = createProtocolAdapter({ request: async opts => { sent = opts; return json({ type: 'message', role: 'assistant', content: [{ type: 'thinking', thinking: 'private' }, { type: 'text', text: '你好' }], stop_reason: 'end_turn', usage: { input_tokens: 4, output_tokens: 2 } }); } });
  const result = await adapter.chat({ provider: provider('anthropic'), model: model('anthropic', { maxOutputTokens: 8192 }), apiKey, messages });
  assert.equal(sent.url, 'https://api.example.com/custom/v1/messages');
  assert.equal(sent.headers['x-api-key'], apiKey);
  assert.equal(sent.headers['anthropic-version'], '2023-06-01');
  assert.equal(sent.headers.Authorization, undefined);
  const body = JSON.parse(sent.body);
  assert.equal(body.system, 'Be helpful');
  assert.equal(body.max_tokens, 8192);
  assert.deepEqual(body.messages[0], { role: 'user', content: [{ type: 'text', text: 'Describe' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: png.toString('base64') } }] });
  assert.deepEqual(result, { text: '你好', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 6 } });
});

test('Gemini translates content roles, system instruction, inline image and usage without key URL', async () => {
  let sent;
  const adapter = createProtocolAdapter({ request: async opts => { sent = opts; return json({ candidates: [{ content: { role: 'model', parts: [{ thought: true, text: 'private' }, { text: '你好' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 8, thoughtsTokenCount: 2 } }); } });
  const result = await adapter.chat({ provider: provider('gemini'), model: model('gemini', { modelId: 'models/gemini-test' }), apiKey, messages });
  assert.equal(sent.url, 'https://api.example.com/custom/v1/models/gemini-test:generateContent');
  assert.equal(sent.headers['x-goog-api-key'], apiKey);
  assert.ok(!sent.url.includes(apiKey));
  const body = JSON.parse(sent.body);
  assert.deepEqual(body.systemInstruction, { parts: [{ text: 'Be helpful' }] });
  assert.deepEqual(body.contents[0], { role: 'user', parts: [{ text: 'Describe' }, { inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] });
  assert.equal(body.contents[1].role, 'model');
  assert.deepEqual(result, { text: '你好', usage: { input_tokens: 4, output_tokens: 2, total_tokens: 8 } });
});

for (const [protocol, events] of [['openai-responses', responsesEvents], ['anthropic', anthropicEvents], ['gemini', geminiEvents]]) {
  test(`${protocol} stream accepts UTF-8 and CRLF byte boundaries and finishes on protocol terminal event`, async () => {
    const updates = [];
    const signal = new AbortController().signal;
    let sent, stopped = false;
    const adapter = createProtocolAdapter({ request: async opts => {
      sent = opts;
      for (const byte of Buffer.from(sse(events))) if (opts.onChunk(Buffer.from([byte]))) { stopped = true; break; }
      return json({});
    } });
    const result = await adapter.chat({ provider: provider(protocol), model: model(protocol, { stream: true }), apiKey, messages, signal, onDelta: value => updates.push(value) });
    assert.equal(result.text, '你好');
    assert.deepEqual(updates, ['你', '你好']);
    assert.deepEqual(result.usage, { input_tokens: 4, output_tokens: 2, total_tokens: 6 });
    assert.equal(stopped, true);
    assert.equal(sent.signal, signal);
    assert.equal(sent.idleTimeoutMs, 180000);
    if (protocol === 'gemini') assert.equal(sent.url, 'https://api.example.com/custom/v1/models/chosen-model:streamGenerateContent?alt=sse');
  });

  test(`${protocol} truncated stream preserves partial text with uncertain failure`, async () => {
    const updates = [];
    const partial = protocol === 'gemini' ? events.slice(0, 1) : events.slice(0, -1);
    const adapter = createProtocolAdapter({ request: async opts => { opts.onChunk(Buffer.from(sse(partial))); return json({}); } });
    await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol, { stream: true }), apiKey, messages, onDelta: value => updates.push(value) }), error => {
      assert.equal(error.code, 'INCOMPLETE_STREAM');
      assert.equal(error.uncertain, true);
      assert.ok(error.partialText.startsWith('你'));
      return true;
    });
    assert.ok(updates.at(-1).startsWith('你'));
  });
}

test('stream network errors retain text and safe error fields without echoing credentials', async () => {
  const adapter = createProtocolAdapter({ request: async opts => { opts.onChunk(Buffer.from(sse(responsesEvents.slice(0, 2)))); throw new Error(`https://api.example.com/?key=${apiKey}`); } });
  await assert.rejects(adapter.chat({ provider: provider('openai-responses'), model: model('openai-responses', { stream: true }), apiKey, messages }), error => {
    assert.equal(error.partialText, '你');
    assert.equal(error.uncertain, true);
    assert.equal(error.safe, true);
    assert.ok(!String(error.stack).includes(apiKey));
    assert.ok(!String(error.message).includes('https://'));
    return true;
  });
});

// Discovery must remain GET-only and bounded; server next links never dictate a destination.
test('OpenAI discovery returns structured candidates and uses a bounded same-endpoint cursor', async () => {
  const sent = [];
  const adapter = createProtocolAdapter({ request: async opts => { sent.push(opts); return sent.length === 1
    ? json({ data: [{ id: 'chat-a' }, { id: 'chat-a' }, { id: apiKey }, { id: 'image-b' }], has_more: true, last_id: 'image-b', next: 'https://evil.example.com/steal' })
    : json({ data: [{ id: 'chat-c' }], has_more: false }); } });
  const result = await adapter.testConnection({ provider: provider('openai-responses'), apiKey });
  assert.deepEqual(result.models.map(item => item.modelId), ['chat-a', 'image-b', 'chat-c']);
  assert.equal(result.models[0].protocol, 'openai-responses');
  assert.equal(result.models[0].kind, undefined);
  assert.match(result.message, /不代表/);
  assert.equal(sent.length, 2);
  assert.equal(new URL(sent[1].url).searchParams.get('after'), 'image-b');
  for (const request of sent) {
    assert.equal(request.method, 'GET');
    assert.equal(request.body, undefined);
    assert.equal(new URL(request.url).origin, 'https://api.example.com');
    assert.ok(!request.url.includes(apiKey));
  }
});

test('Anthropic paginates with after_id and retains display names without exposing secret entries', async () => {
  const sent = [];
  const adapter = createProtocolAdapter({ request: async opts => { sent.push(opts); return sent.length === 1 ? json({ data: [{ id: 'claude-a', display_name: 'Claude A' }], has_more: true, last_id: 'claude-a' }) : json({ data: [{ id: 'claude-b', display_name: apiKey }], has_more: false }); } });
  const result = await adapter.testConnection({ provider: provider('anthropic'), apiKey });
  assert.equal(result.models[0].name, 'Claude A');
  assert.equal(result.models[0].kind, 'chat');
  assert.ok(!JSON.stringify(result).includes(apiKey));
  assert.equal(new URL(sent[1].url).searchParams.get('after_id'), 'claude-a');
  assert.equal(sent[0].headers['x-api-key'], apiKey);
});

test('Gemini discovery consumes page tokens, strips resource prefix and skips non-generation models', async () => {
  const sent = [];
  const adapter = createProtocolAdapter({ request: async opts => { sent.push(opts); return sent.length === 1
    ? json({ models: [{ name: 'models/gemini-a', displayName: 'Gemini A', supportedGenerationMethods: ['generateContent'] }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] }], nextPageToken: 'next/page' })
    : json({ models: [{ name: 'models/gemini-b', supportedGenerationMethods: ['generateContent'] }] }); } });
  const result = await adapter.testConnection({ provider: provider('gemini'), apiKey });
  assert.deepEqual(result.models.map(item => item.modelId), ['gemini-a', 'gemini-b']);
  assert.equal(result.models[0].kind, undefined, 'generateContent alone does not prove image or text output capability');
  assert.equal(new URL(sent[1].url).searchParams.get('pageToken'), 'next/page');
  assert.equal(sent[1].headers['x-goog-api-key'], apiKey);
});

test('discovery stops endless pagination and marks incomplete listing', async () => {
  let count = 0;
  const adapter = createProtocolAdapter({ request: async () => { count++; assert.ok(count <= 20, 'unbounded list requests'); return json({ models: [{ name: `models/item-${count}` }], nextPageToken: `page-${count}` }); } });
  const result = await adapter.testConnection({ provider: provider('gemini'), apiKey });
  assert.equal(result.truncated, true);
  assert.ok(result.models.length > 0 && result.models.length <= 1000);
});

test('discovery refuses secret pagination tokens and handles abort without a follow-up request', async () => {
  let count = 0;
  const adapter = createProtocolAdapter({ request: async () => { count++; return json({ models: [{ name: 'models/one' }], nextPageToken: apiKey }); } });
  const result = await adapter.testConnection({ provider: provider('gemini'), apiKey });
  assert.equal(result.truncated, true);
  assert.equal(count, 1);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(adapter.testConnection({ provider: provider('gemini'), apiKey, signal: controller.signal }), error => error.code === 'REQUEST_CANCELLED' && !error.uncertain);
  assert.equal(count, 1);
});

test('malformed discovery response and HTTP errors are sanitized and not retried or billed', async () => {
  for (const response of [json({ data: 'wrong' }), json({ error: { message: apiKey } }, 401), json({ error: apiKey }, 500)]) {
    let calls = 0;
    const adapter = createProtocolAdapter({ request: async () => { calls++; return response; } });
    await assert.rejects(adapter.testConnection({ provider: provider('openai-chat'), apiKey }), error => error.safe && !error.uncertain && !error.message.includes(apiKey));
    assert.equal(calls, 1);
  }
});

// These tests catch loss of gateway rejection details while keeping untrusted response bodies out of errors.
for (const protocol of ['openai-responses', 'openai-chat']) for (const [status, data, expected] of [
  [401, { code: 'INVALID_API_KEY', message: apiKey }, /密钥无效/],
  [401, { code: 'API_KEY_REQUIRED' }, /缺少.*密钥/],
  [403, { error: { type: 'permission_error', message: apiKey } }, /访问权限/],
  [403, { error: { code: 'insufficient_quota' } }, /额度/],
  [429, { error: { code: 'rate_limit_exceeded' } }, /速率/],
  [404, { error: { code: 'model_not_found' } }, /模型/],
  [401, {}, /身份验证未通过/],
  [403, {}, /拒绝.*访问.*客户端/],
  [400, { error: { type: 'invalid_request_error' } }, /请求格式.*协议/],
  [400, { error: { code: 'unsupported_parameter' } }, /不支持的参数/],
  [405, {}, /拒绝请求/],
]) {
  test(`${protocol} rejection retains HTTP ${status} and a safe reason for ${JSON.stringify(data)}`, async () => {
    let calls = 0;
    const adapter = createProtocolAdapter({ request: async () => { calls++; return json(data, status); } });
    await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol, { stream: true }), apiKey, messages }), error => {
      assert.equal(error.code, `HTTP_${status}`);
      assert.match(error.message, new RegExp(`HTTP ${status}`));
      assert.match(error.message, expected);
      const reportedCode = data.error?.code || data.code || data.error?.type;
      if (reportedCode) assert.ok(error.message.includes(reportedCode.toUpperCase()));
      assert.equal(error.uncertain, false);
      assert.equal(error.safe, true);
      assert.ok(!error.message.includes(apiKey));
      return true;
    });
    assert.equal(calls, 1, 'a rejected generation must not be retried automatically');
  });
}

test('HTTP diagnostics never reflect arbitrary error codes, messages, headers or non-JSON bodies', async () => {
  const secret = 'fixture/secret+for=result';
  const sensitive = `${secret} ${encodeURIComponent(secret)} https://private.example.com/secret private-upstream-token`;
  for (const protocol of ['openai-responses', 'openai-chat']) for (const body of [
    Buffer.from(`<html>${sensitive}</html>`),
    Buffer.from(JSON.stringify({ code: sensitive, type: sensitive, message: sensitive })),
    Buffer.from(JSON.stringify({ error: { code: sensitive, type: sensitive, message: sensitive } })),
    Buffer.from(JSON.stringify({ error: { code: '__proto__', type: 'constructor' } })),
    Buffer.from(JSON.stringify([{ code: 'INVALID_API_KEY', message: sensitive }])),
    Buffer.from('null'),
    Buffer.from(`{"code":"INVALID_API_KEY","message":"${'x'.repeat(65536)}"}`),
  ]) {
    const adapter = createProtocolAdapter({ request: async () => ({ statusCode: 403, headers: { 'x-request-id': sensitive }, body }) });
    await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol), apiKey: secret, messages }), error => {
      assert.equal(error.code, 'HTTP_403');
      assert.match(error.message, /HTTP 403/);
      assert.match(error.message, /拒绝.*访问/);
      for (const fragment of [secret, encodeURIComponent(secret), 'https://', 'private-upstream-token', '__proto__', 'constructor']) {
        assert.ok(!String(error.stack).includes(fragment));
      }
      assert.equal(error.uncertain, false);
      return true;
    });
  }
});

for (const protocol of ['openai-responses', 'openai-chat']) {
  test(`${protocol} exposes short validation explanations without changing the request or retrying`, async () => {
    for (const explanation of [
      'This endpoint only supports the Responses API. Please use /v1/responses.',
      "Unsupported parameter: 'max_output_tokens'.",
      'Instructions are required.',
      'Store must be set to false.',
      'This client is not allowed. Please contact the administrator.',
    ]) {
      let calls = 0;
      const adapter = createProtocolAdapter({ request: async () => { calls++; return json({ error: { type: 'invalid_request_error', message: explanation } }, 400); } });
      await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol, { stream: true }), apiKey, messages }), error => {
        assert.match(error.message, /HTTP 400/);
        assert.ok(error.message.includes(explanation), 'preserve the actual safe explanation, not only its error category');
        assert.equal(error.uncertain, false);
        return true;
      });
      assert.equal(calls, 1);
    }
  });

  test(`${protocol} suppresses sensitive or internal explanations before creating an error`, async () => {
    for (const explanation of [
      `Unsupported parameter: ${apiKey}`,
      `Unsupported parameter: ${encodeURIComponent('fixture/secret+for=result')}`,
      `Unsupported parameter: ${Buffer.from(apiKey).toString('base64')}`,
      'Unsupported parameter: sk-upstream-confidential-token',
      'Invalid authorization: Bearer upstream-credential',
      'Invalid API key: upstream-credential',
      "Invalid API key 'upstream-credential-123'.",
      'Invalid request: password is private-pass-123.',
      'Invalid parameter at /app/private/server.js:24',
      'Invalid request: prompt="客户张三的诊断记录"',
      "Unsupported parameter: 'private-upstream-token'.",
      'Instructions are required. private-upstream-token',
      'Invalid request for user person@example.com',
      'Invalid request at https://private.example.com/secret',
      'Invalid request at C:\\private\\server.js:12',
      'Invalid request at /srv/private/server.js:12',
      'Invalid request: <script>privateData()</script>',
      'Invalid request: SQLSTATE 42703 SELECT secret FROM users',
      `Unsupported parameter: ${'x'.repeat(2048)}`,
    ]) {
      const adapter = createProtocolAdapter({ request: async () => json({ error: { type: 'invalid_request_error', message: explanation } }, 400) });
      await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol), apiKey, messages }), error => {
        assert.match(error.message, /HTTP 400/);
        assert.ok(!error.message.includes('供应商说明'), 'withhold the whole unsafe explanation');
        assert.ok(!String(error.stack).includes(explanation));
        return true;
      });
    }
  });
}

test('endpoint hints never copy arbitrary text from an otherwise unrecognized explanation', async () => {
  for (const protocol of ['openai-responses', 'openai-chat']) {
    const explanation = 'Invalid request to /v1/chat/completions; use /v1/responses. password is private-pass-123.';
    const adapter = createProtocolAdapter({ request: async () => json({ error: { type: 'invalid_request_error', message: explanation } }, 400) });
    await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol), apiKey, messages }), error => {
      assert.match(error.message, /同时提及 Chat Completions 与 Responses/);
      assert.ok(!error.message.includes('private-pass-123'));
      assert.ok(!error.message.includes(explanation));
      assert.equal(error.code, 'HTTP_400');
      return true;
    });
  }
});

test('server rejection keeps uncertainty even when a structured error code is present', async () => {
  const adapter = createProtocolAdapter({ request: async () => json({ error: { type: 'authentication_error', message: apiKey } }, 502) });
  await assert.rejects(adapter.chat({ provider: provider('openai-responses'), model: model('openai-responses'), apiKey, messages }), error => {
    assert.equal(error.code, 'HTTP_502');
    assert.match(error.message, /HTTP 502/);
    assert.equal(error.uncertain, true);
    assert.ok(!error.message.includes(apiKey));
    return true;
  });
});

test('Gemini image generation maps ratio, 4K quality and references to a single native call', async () => {
  let sent;
  const adapter = createProtocolAdapter({ request: async opts => { sent = opts; return json({ candidates: [{ content: { parts: [{ text: 'Here it is' }, { inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 2, totalTokenCount: 6 } }); } });
  const result = await adapter.generate({ provider: provider('gemini'), model: model('gemini', { kind: 'image' }), apiKey, prompt: '变成夜景', params: { size: '16:9', quality: '4K', n: 1 }, referenceImages: [{ bytes: png, mimeType: 'text/html' }] });
  assert.equal(sent.url, 'https://api.example.com/custom/v1/models/chosen-model:generateContent');
  const body = JSON.parse(sent.body);
  assert.deepEqual(body.generationConfig, { responseModalities: ['TEXT', 'IMAGE'], imageConfig: { aspectRatio: '16:9', imageSize: '4K' } });
  assert.deepEqual(body.contents[0].parts, [{ text: '变成夜景' }, { inlineData: { mimeType: 'image/png', data: png.toString('base64') } }]);
  assert.equal(body.model, undefined);
  assert.deepEqual(result.images, [{ bytes: png, mimeType: 'image/png' }]);
  assert.equal(result.usage.total_tokens, 6);
});

test('Gemini image request rejects unsupported parameters before sending and auto omits aspect ratio', async () => {
  let count = 0, sent;
  const adapter = createProtocolAdapter({ request: async opts => { count++; sent = opts; return json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] }, finishReason: 'STOP' }] }); } });
  const args = { provider: provider('gemini'), model: model('gemini', { kind: 'image' }), apiKey, prompt: 'test' };
  for (const params of [{ n: 2 }, { size: '1024x1024' }, { quality: 'high' }]) await assert.rejects(adapter.generate({ ...args, params }), error => error.safe && !error.uncertain);
  assert.equal(count, 0);
  await adapter.generate({ ...args, params: { size: 'auto', quality: '1K' } });
  assert.deepEqual(JSON.parse(sent.body).generationConfig.imageConfig, { imageSize: '1K' });
});

test('Gemini invalid or blocked results preserve every valid image, even after a malformed part', async () => {
  for (const finishReason of ['STOP', 'SAFETY']) {
    const adapter = createProtocolAdapter({ request: async () => json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: 'invalid' } }, { inlineData: { mimeType: 'image/png', data: png.toString('base64') } }] }, finishReason }] }) });
    await assert.rejects(adapter.generate({ provider: provider('gemini'), model: model('gemini', { kind: 'image' }), apiKey, prompt: 'test' }), error => {
      assert.equal(error.uncertain, true);
      assert.equal(error.partialImages.length, 1);
      assert.deepEqual(error.partialImages[0].bytes, png);
      return true;
    });
  }
});

test('OpenAI legacy bindings stay routed by model kind despite provider default changes', async () => {
  const sent = [];
  const adapter = createProtocolAdapter({ request: async opts => { sent.push(opts); return opts.url.endsWith('/chat/completions') ? json({ choices: [{ message: { content: 'ok' } }] }) : json({ data: [{ b64_json: png.toString('base64') }] }); } });
  const oldProvider = provider('anthropic');
  assert.equal((await adapter.chat({ provider: oldProvider, model: { modelId: 'legacy-chat', kind: 'chat', stream: false }, messages: [], apiKey })).text, 'ok');
  assert.deepEqual((await adapter.generate({ provider: oldProvider, model: { modelId: 'legacy-image', kind: 'image', protocol: 'openai' }, apiKey, prompt: 'test' })).images[0].bytes, png);
  assert.equal(sent[0].url, 'https://api.example.com/custom/v1/chat/completions');
  assert.equal(sent[1].url, 'https://api.example.com/custom/v1/images/generations');
});

for (const [encoding, secret, encode, referenceImages] of [
  ['raw', apiKey, value => value, []],
  ['URI-encoded', 'fixture/secret+for=result', encodeURIComponent, [{ bytes: png }]],
]) {
  test(`OpenAI image results reject ${encoding} credential URLs before download and retain other images`, async () => {
    const sent = [];
    const unsafeUrl = `https://third-party.example.com/image.png?key=${encode(secret)}`;
    const safeUrl = 'https://cdn.example.com/result.png?signature=unrelated-download-token';
    const signal = new AbortController().signal;
    const adapter = createProtocolAdapter({ request: async opts => {
      sent.push(opts);
      return opts.method === 'POST' ? json({ data: [{ b64_json: png.toString('base64') }, { url: unsafeUrl }, { url: safeUrl }] })
        : { statusCode: 200, headers: {}, body: png };
    } });
    const outcome = await adapter.generate({ provider: provider('openai-images'), model: model('openai-images', { kind: 'image' }), apiKey: secret, prompt: 'test', referenceImages, signal })
      .then(result => ({ result }), error => ({ error }));
    assert.deepEqual(sent.map(opts => opts.url), [`https://api.example.com/custom/v1/images/${referenceImages.length ? 'edits' : 'generations'}`, safeUrl], 'credential URL must be rejected before the requester is called');
    assert.equal(sent[0].headers.Authorization, `Bearer ${secret}`);
    assert.equal(sent[1].headers.Authorization, undefined);
    assert.ok(sent.every(opts => opts.signal === signal));
    assert.equal(outcome.error?.safe, true);
    assert.equal(outcome.error?.uncertain, true);
    assert.equal(outcome.error.code, 'IMAGE_DOWNLOAD_FAILED');
    assert.ok(!outcome.error.stack.includes(secret) && !outcome.error.stack.includes(encode(secret)) && !outcome.error.stack.includes('https://'));
    assert.deepEqual(outcome.error.partialImages, [{ bytes: png, mimeType: 'image/png' }, { bytes: png, mimeType: 'image/png' }]);
  });
}

test('concurrent OpenAI image calls each guard result URLs using their own credential', async () => {
  let posted = 0, downloads = 0, release;
  const ready = new Promise(resolve => { release = resolve; });
  const adapter = createProtocolAdapter({ request: async opts => {
    if (opts.method === 'POST') {
      if (++posted === 2) release();
      await ready;
      return json({ data: [{ url: `https://third-party.example.com/image.png?key=${encodeURIComponent(opts.headers.Authorization.slice(7))}` }] });
    }
    downloads++;
    return { statusCode: 200, headers: {}, body: png };
  } });
  const results = await Promise.allSettled(['fixture-key-a', 'fixture-key-b'].map(secret => adapter.generate({ provider: provider('openai-images'), model: model('openai-images', { kind: 'image' }), apiKey: secret, prompt: 'test' })));
  assert.equal(downloads, 0, 'neither credential may reach the result downloader');
  assert.ok(results.every(result => result.status === 'rejected' && result.reason.safe && result.reason.uncertain));
});

test('unsupported model/protocol pairs and private endpoints are refused before network calls', async () => {
  let called = false;
  const adapter = createProtocolAdapter({ request: async () => { called = true; return json({}); } });
  for (const protocol of ['anthropic', 'openai-responses', 'openai-chat']) await assert.rejects(adapter.generate({ provider: provider(protocol), model: model(protocol, { kind: 'image' }), apiKey, prompt: 'test' }));
  await assert.rejects(adapter.chat({ provider: { baseUrl: 'https://127.0.0.1/v1' }, model: model('gemini'), apiKey, messages }));
  assert.equal(called, false);
});

test('Responses incomplete terminal metadata never erases previously received text', async () => {
  const events = [...responsesEvents.slice(0, 3), { type: 'response.incomplete', response: { status: 'incomplete', output: [] } }];
  const adapter = createProtocolAdapter({ request: async opts => { opts.onChunk(Buffer.from(sse(events))); return json({}); } });
  await assert.rejects(adapter.chat({ provider: provider('openai-responses'), model: model('openai-responses', { stream: true }), apiKey, messages }), error => error.uncertain && error.partialText === '你好');
});

test('invalid local image inputs are definite preflight failures without a generation request', async () => {
  let calls = 0;
  const adapter = createProtocolAdapter({ request: async () => { calls++; return json({}); } });
  const invalidMessages = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }] }];
  for (const protocol of ['anthropic', 'openai-responses', 'gemini']) {
    await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol), apiKey, messages: invalidMessages }), error => error.code === 'INVALID_IMAGE' && !error.uncertain);
  }
  assert.equal(calls, 0);
});

test('a credential split across stream events never appears in callbacks or the final result', async () => {
  const updates = [];
  const events = [{ type: 'response.output_text.delta', delta: `Echo ${apiKey.slice(0, 10)}` }, { type: 'response.output_text.delta', delta: apiKey.slice(10) }, responsesEvents.at(-1)];
  const adapter = createProtocolAdapter({ request: async opts => { for (const event of events) opts.onChunk(Buffer.from(sse([event]))); return json({}); } });
  const result = await adapter.chat({ provider: provider('openai-responses'), model: model('openai-responses', { stream: true }), apiKey, messages, onDelta: value => updates.push(value) });
  assert.equal(result.text, 'Echo [密钥已隐藏]');
  assert.ok(updates.every(value => !value.includes(apiKey) && !value.includes(apiKey.slice(0, 10))));
});

test('discovery caps a large single page and does not repeat a looping cursor', async () => {
  const huge = createProtocolAdapter({ request: async () => json({ data: Array.from({ length: 1200 }, (_, i) => ({ id: `model-${i}` })) }) });
  const result = await huge.testConnection({ provider: provider('openai-chat'), apiKey });
  assert.equal(result.models.length, 1000);
  assert.equal(result.truncated, true);
  let calls = 0;
  const loop = createProtocolAdapter({ request: async () => { calls++; assert.ok(calls <= 2); return json({ data: [{ id: 'one' }], has_more: true, last_id: 'repeat' }); } });
  const loopResult = await loop.testConnection({ provider: provider('anthropic'), apiKey });
  assert.equal(calls, 2);
  assert.equal(loopResult.truncated, true);
});

for (const stream of [false, true]) {
  for (const [shape, parts, expectedText] of [
    ['null part', [{ text: 'paid partial' }, null], 'paid partial'],
    ['non-array parts', { text: 'invalid container' }, ''],
  ]) {
    test(`Gemini ${stream ? 'stream' : 'nonstream'} rejects ${shape} and retains valid partial text`, async () => {
      for (const finishReason of ['STOP', 'MAX_TOKENS']) {
        const updates = [];
        const data = { candidates: [{ content: { parts }, finishReason }] };
        const adapter = createProtocolAdapter({ request: async opts => {
          if (!stream) return json(data);
          opts.onChunk(Buffer.from(sse([{ candidates: [{ content: { parts: [{ text: 'earlier ' }] } }] }])));
          opts.onChunk(Buffer.from(sse([data])));
          return json({});
        } });
        await assert.rejects(adapter.chat({ provider: provider('gemini'), model: model('gemini', { stream }), apiKey, messages, onDelta: value => updates.push(value) }), error => {
          assert.equal(error.code, 'INVALID_RESPONSE');
          assert.equal(error.safe, true);
          assert.equal(error.uncertain, true);
          assert.equal(error.partialText || '', `${stream ? 'earlier ' : ''}${expectedText}`);
          assert.ok(!error.message.includes('TypeError'));
          return true;
        });
        if (stream) assert.equal(updates.at(-1), `earlier ${expectedText}`);
      }
    });
  }
}

for (const [entry, createAdapter] of [['protocol', createProtocolAdapter], ['legacy', require('../core/openai.cjs').createOpenAIAdapter]]) {
  for (const stream of [false, true]) {
    test(`OpenAI ${entry} ${stream ? 'stream' : 'nonstream'} reports explicit non-stop finish with safe partial text`, async () => {
      for (const finishReason of ['length', 'content_filter', 'tool_calls']) {
        const updates = [];
        const content = `paid partial ${apiKey}`;
        const adapter = createAdapter({ request: async opts => {
          if (!stream) return json({ choices: [{ message: { content }, finish_reason: finishReason }] });
          opts.onChunk(Buffer.from(`${sse([{ choices: [{ delta: { content }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: finishReason }] }])}data: [DONE]\n\n`));
          return json({});
        } });
        await assert.rejects(adapter.chat({ provider: provider('openai-chat'), model: model('openai-chat', { stream }), apiKey, messages, onDelta: value => updates.push(value) }), error => {
          assert.equal(error.code, 'INCOMPLETE_RESPONSE');
          assert.equal(error.safe, true);
          assert.equal(error.uncertain, true);
          assert.equal(error.partialText, 'paid partial [密钥已隐藏]');
          assert.ok(!error.stack.includes(apiKey));
          return true;
        });
        if (stream || entry === 'protocol') assert.equal(updates.at(-1), 'paid partial [密钥已隐藏]');
      }
    });
  }
}

test('OpenAI explicit stop and legacy absent finish reasons remain successful', async () => {
  for (const stream of [false, true]) {
    for (const finishReason of ['stop', undefined]) {
      const adapter = createProtocolAdapter({ request: async opts => {
        if (!stream) return json({ choices: [{ message: { content: 'complete' }, finish_reason: finishReason }] });
        opts.onChunk(Buffer.from(`${sse([{ choices: [{ delta: { content: 'complete' }, finish_reason: finishReason }] }])}data: [DONE]\n\n`));
        return json({});
      } });
      assert.equal((await adapter.chat({ provider: provider('openai-chat'), model: model('openai-chat', { stream }), apiKey, messages })).text, 'complete');
    }
  }
});

test('non-success finish states and provider errors retain partial text but never raw provider details', async () => {
  const fixtures = [
    ['openai-responses', { status: 'incomplete', output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }], incomplete_details: { reason: 'max_output_tokens' } }],
    ['anthropic', { content: [{ type: 'text', text: 'partial' }], stop_reason: 'max_tokens' }],
    ['gemini', { candidates: [{ content: { parts: [{ text: 'partial' }] }, finishReason: 'MAX_TOKENS' }] }],
  ];
  for (const [protocol, body] of fixtures) {
    const adapter = createProtocolAdapter({ request: async () => json(body) });
    await assert.rejects(adapter.chat({ provider: provider(protocol), model: model(protocol), messages, apiKey }), error => error.uncertain && error.partialText === 'partial');
  }
  const adapter = createProtocolAdapter({ request: async () => { throw new ProviderError(`bad key ${apiKey}`, 'NETWORK_ERROR', true); } });
  await assert.rejects(adapter.chat({ provider: provider('gemini'), model: model('gemini'), apiKey, messages }), error => error.safe && error.uncertain && !error.stack.includes(apiKey));
});
