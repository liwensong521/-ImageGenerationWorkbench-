'use strict';

const { randomUUID } = require('node:crypto');
const { ProviderError, validateBaseUrl, createProviderRequester, providerEndpoint } = require('./network.cjs');

const { validateReasoningEffort } = require('./protocols.cjs');
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function imageMimeType(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_IMAGE_BYTES) {
    throw new ProviderError('图片为空或超过 20 MB 限制。', 'INVALID_IMAGE', true);
  }
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes.length >= 3 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  throw new ProviderError('供应商未返回受支持的 PNG、JPEG 或 WebP 图片。', 'INVALID_IMAGE', true);
}

const { checkResponse } = require('./provider-response.cjs');

function parseJson(response, generating = true, apiKey = '') {
  checkResponse(response, generating, apiKey);
  try {
    const data = JSON.parse(response.body.toString('utf8'));
    if (!data || typeof data !== 'object' || data.error) throw new Error('invalid');
    return data;
  } catch { throw new ProviderError('供应商返回了无法识别的数据，请核对接口兼容性及请求记录。', 'INVALID_RESPONSE', generating); }
}

function usageNumbers(usage) {
  if (!usage || typeof usage !== 'object') return undefined;
  const result = {};
  for (const name of ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens']) {
    if (Number.isSafeInteger(usage[name]) && usage[name] >= 0) result[name] = usage[name];
  }
  return Object.keys(result).length ? result : undefined;
}

function scrub(text, apiKey) {
  return apiKey ? String(text).split(apiKey).join('[密钥已隐藏]') : String(text);
}

function checkChatFinish(reason, text, apiKey) {
  if (reason === undefined || reason === null || reason === 'stop') return;
  const error = new ProviderError('供应商未完整完成回复，已保留部分内容；请先核对供应商记录。', 'INCOMPLETE_RESPONSE', true);
  if (typeof text === 'string' && text) error.partialText = scrub(text, apiKey);
  throw error;
}

function createStreamParser({ apiKey, onDelta }) {
  const decoder = new TextDecoder();
  let buffer = '';
  let text = '';
  let done = false;
  let finishReason;
  let usage;
  const consume = block => {
    const payload = block.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!payload || done) return;
    if (payload.trim() === '[DONE]') { done = true; return; }
    let data;
    try { data = JSON.parse(payload); } catch { throw new ProviderError('无法解析供应商的流式回复。', 'INVALID_STREAM', true); }
    if (!data || data.error) throw new ProviderError('供应商未能完成流式回复，请核对供应商记录。', 'STREAM_ERROR', true);
    const reason = data.choices?.[0]?.finish_reason;
    if (reason !== undefined && reason !== null) finishReason = reason;
    const delta = data.choices?.[0]?.delta?.content;
    if (typeof delta === 'string') {
      text += delta;
      onDelta?.(scrub(text, apiKey));
    }
    usage = usageNumbers(data.usage) || usage;
  };
  const drain = () => {
    // Normalize CRLF after decoding, including line breaks split across chunks.
    buffer = buffer.replace(/\r\n/g, '\n');
    let end;
    while ((end = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      consume(block);
    }
  };
  return {
    push(chunk) { buffer += decoder.decode(chunk, { stream: true }); drain(); return done; },
    finish() {
      buffer += decoder.decode(); drain();
      if (buffer.trim()) consume(buffer);
      checkChatFinish(finishReason, text, apiKey);
      if (!done) throw new ProviderError('流式连接提前结束；已保留部分回复，请先核对供应商记录。', 'INCOMPLETE_STREAM', true);
      if (!text.trim()) throw new ProviderError('供应商返回空回复，请检查模型能力或内容限制。', 'EMPTY_RESPONSE', true);
      return { text: scrub(text, apiKey), usage };
    },
  };
}

function multipartImageRequest(fields, references) {
  const boundary = `workbench-${randomUUID()}`;
  const parts = [];
  for (const [name, value] of Object.entries(fields)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  references.forEach((reference, index) => {
    const mimeType = imageMimeType(reference.bytes);
    const extension = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' }[mimeType];
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="image[]"; filename="reference-${index + 1}.${extension}"\r\nContent-Type: ${mimeType}\r\n\r\n`));
    parts.push(reference.bytes, Buffer.from('\r\n'));
  });
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

function createOpenAIAdapter({ allowLocalProviders = false, request = createProviderRequester({ allowLocalProviders }) } = {}) {
  function endpoint(provider, route) { return providerEndpoint(provider, route, allowLocalProviders); }
  function auth(apiKey) {
    if (typeof apiKey !== 'string' || !apiKey || /[\r\n]/.test(apiKey)) throw new ProviderError('请先保存有效的 API 密钥。', 'MISSING_API_KEY');
    return { Authorization: `Bearer ${apiKey}` };
  }
  return {
    async testConnection({ provider, apiKey }) {
      const response = await request({ ...endpoint(provider, 'models'), headers: auth(apiKey), timeoutMs: 20000, maxBytes: 4 * 1024 * 1024 });
      const data = parseJson(response, false, apiKey);
      if (!Array.isArray(data.data)) throw new ProviderError('模型列表响应不符合 OpenAI 兼容协议；仍可手动添加模型。', 'INVALID_MODEL_LIST');
      return {
        message: '连接及模型列表接口正常；这不代表具体模型已经通过生成验证。',
        models: data.data.filter(item => item && typeof item.id === 'string').map(item => scrub(item.id, apiKey)).slice(0, 1000),
      };
    },
    async chat({ provider, model, messages, apiKey, onDelta, signal }) {
      const effort = validateReasoningEffort({ ...model, protocol: 'openai-chat', kind: model.kind || 'chat' });
      const stream = Boolean(model.stream);
      const parser = stream ? createStreamParser({ apiKey, onDelta }) : null;
      const response = await request({
        ...endpoint(provider, 'chat/completions'), method: 'POST',
        headers: { ...auth(apiKey), 'Content-Type': 'application/json', Accept: stream ? 'text/event-stream' : 'application/json' },
        body: Buffer.from(JSON.stringify({ model: model.modelId, messages, stream, ...(effort ? { reasoning_effort: effort } : {}), ...(stream && model.streamUsage ? { stream_options: { include_usage: true } } : {}) })),
        signal, timeoutMs: 1800000, idleTimeoutMs: 180000, maxBytes: 16 * 1024 * 1024,
        onChunk: parser ? chunk => parser.push(chunk) : undefined,
      });
      checkResponse(response, true, apiKey);
      if (parser) return parser.finish();
      const data = parseJson(response, true, apiKey);
      const text = data.choices?.[0]?.message?.content;
      checkChatFinish(data.choices?.[0]?.finish_reason, text, apiKey);
      if (typeof text !== 'string' || !text.trim()) throw new ProviderError('供应商没有返回文字回复，请检查模型能力或内容限制。', 'EMPTY_RESPONSE', true);
      return { text: scrub(text, apiKey), usage: usageNumbers(data.usage) };
    },
    async generate({ provider, model, prompt, params = {}, referenceImages = [], apiKey, signal }) {
      const fields = { model: model.modelId, prompt, n: params.n ?? 1 };
      if (params.size) fields.size = params.size;
      if (params.quality) fields.quality = params.quality;
      if (referenceImages.length > 4) throw new ProviderError('最多支持 4 张参考图。', 'TOO_MANY_REFERENCES');
      const multipart = referenceImages.length ? multipartImageRequest(fields, referenceImages) : null;
      const response = await request({
        ...endpoint(provider, referenceImages.length ? 'images/edits' : 'images/generations'), method: 'POST',
        headers: { ...auth(apiKey), 'Content-Type': multipart?.contentType || 'application/json', Accept: 'application/json' },
        body: multipart?.body || Buffer.from(JSON.stringify(fields)),
        signal, timeoutMs: 300000, maxBytes: 100 * 1024 * 1024,
      });
      const data = parseJson(response, true, apiKey);
      if (!Array.isArray(data.data) || data.data.length < 1 || data.data.length > 16) throw new ProviderError('供应商未返回有效图片；请核对接口与供应商记录。', 'INVALID_IMAGE_RESPONSE', true);
      const images = [];
      let imageError;
      for (const item of data.data) {
        if (signal?.aborted) { imageError = new ProviderError('已停止下载。上游可能已处理或计费。', 'REQUEST_CANCELLED', true); break; }
        try {
          let bytes;
          if (typeof item?.b64_json === 'string' && item.b64_json) {
            if (item.b64_json.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(item.b64_json)) {
              throw new ProviderError('供应商图片编码无效或超过 20 MB 限制。', 'INVALID_IMAGE', true);
            }
            bytes = Buffer.from(item.b64_json, 'base64');
          } else if (typeof item?.url === 'string' && item.url) {
            try {
              // Signed result URLs are fetched separately and never receive the API credential.
              const imageResponse = await request({ url: item.url, signal, headers: { Accept: 'image/png,image/jpeg,image/webp' }, timeoutMs: 60000, maxBytes: MAX_IMAGE_BYTES });
              checkResponse(imageResponse);
              bytes = imageResponse.body;
            } catch {
              throw new ProviderError('生成请求已返回，但图片下载失败；请先核对供应商结果，避免重复计费。', 'IMAGE_DOWNLOAD_FAILED', true);
            }
          } else throw new ProviderError('供应商未返回可保存的图片数据。', 'INVALID_IMAGE_RESPONSE', true);
          images.push({ bytes, mimeType: imageMimeType(bytes) });
        } catch (error) {
          imageError ||= error instanceof ProviderError ? error : new ProviderError('部分图片无法保存，请先核对供应商记录。', 'IMAGE_RESULT_FAILED', true);
        }
      }
      if (imageError) {
        // Keep every recoverable paid-for result, including images after a broken result.
        imageError.partialImages = images;
        throw imageError;
      }
      return { images, usage: usageNumbers(data.usage) };
    },
  };
}

module.exports = { usageNumbers, createOpenAIAdapter, createStreamParser, imageMimeType, validateBaseUrl };
