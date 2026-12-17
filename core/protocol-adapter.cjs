'use strict';

const { createProviderRequester, providerEndpoint } = require('./network.cjs');
const { createOpenAIAdapter, imageMimeType } = require('./openai.cjs');
const { normalizeProtocol, modelProtocol, validateModelProtocol, validateReasoningEffort, isImageSize, imageQualities } = require('./protocols.cjs');
const { failure, scrub, safeError, parseJson, checkResponse, normalizeUsage, decodeImage, preparedMessages, textCollector } = require('./protocol-common.cjs');
const { createProtocolStream, responsesText, anthropicText, geminiText, checkFinish } = require('./protocol-stream.cjs');

const MAX_PAGES = 10;
const MAX_MODELS = 1000;
function abort(signal) { if (signal?.aborted) throw failure('已取消请求。', 'REQUEST_CANCELLED'); }
function auth(protocol, apiKey) {
  if (typeof apiKey !== 'string' || !apiKey.trim() || apiKey.length > 8192 || /[\r\n]/.test(apiKey)) throw failure('请填写有效的 API 密钥。', 'MISSING_API_KEY');
  if (protocol === 'anthropic') return { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' };
  if (protocol === 'gemini') return { 'x-goog-api-key': apiKey };
  return { Authorization: `Bearer ${apiKey}` };
}
function geminiRoute(model, action) {
  const name = typeof model.modelId === 'string' ? model.modelId.replace(/^models\//, '') : '';
  if (!name || name.length > 200 || !/^[A-Za-z0-9._-]+$/.test(name)) throw failure('Gemini 模型 ID 无效，请填写 models/ 后的模型名称。', 'INVALID_MODEL');
  return `models/${encodeURIComponent(name)}:${action}`;
}
function outputLimit(model, required = false) {
  const value = model.maxOutputTokens ?? (required ? 4096 : undefined);
  if (value !== undefined && (!Number.isInteger(value) || value < 1 || value > 1048576)) throw failure('输出 token 上限必须为 1 至 1048576 的整数。', 'INVALID_OUTPUT_LIMIT');
  return value;
}
function buildChat(protocol, model, messages) {
  const prepared = preparedMessages(messages);
  const limit = outputLimit(model, protocol === 'anthropic');
  const effort = validateReasoningEffort({ ...model, protocol, kind: model.kind || 'chat' });
  if (protocol === 'openai-responses') {
    return { model: model.modelId, stream: Boolean(model.stream), ...(effort ? { reasoning: { effort } } : {}), ...(limit === undefined ? {} : { max_output_tokens: limit }), input: prepared.map(message => ({ role: message.role,
      content: message.parts.map(part => part.image ? { type: 'input_image', image_url: `data:${part.image.mimeType};base64,${part.image.data}` }
        : { type: message.role === 'assistant' ? 'output_text' : 'input_text', text: part.text }) })) };
  }
  const systemMessages = prepared.filter(message => ['system', 'developer'].includes(message.role));
  if (systemMessages.some(message => message.parts.some(part => part.image))) throw failure('系统指令不能包含图片。', 'INVALID_MESSAGES');
  const system = systemMessages.map(message => message.parts.map(part => part.text).join('\n')).join('\n\n');
  const conversation = prepared.filter(message => !['system', 'developer'].includes(message.role));
  if (protocol === 'anthropic') return {
    ...(effort ? { thinking: { type: 'adaptive' }, output_config: { effort } } : {}),
    model: model.modelId, max_tokens: limit, stream: Boolean(model.stream), ...(system ? { system } : {}),
    messages: conversation.map(message => ({ role: message.role, content: message.parts.map(part => part.image
      ? { type: 'image', source: { type: 'base64', media_type: part.image.mimeType, data: part.image.data } }
      : { type: 'text', text: part.text }) })),
  };
  return {
    ...(system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
    ...(limit === undefined && !effort ? {} : { generationConfig: {
      ...(limit === undefined ? {} : { maxOutputTokens: limit }),
      ...(effort ? { thinkingConfig: { thinkingLevel: effort.toUpperCase() } } : {}),
    } }),
    contents: conversation.map(message => ({ role: message.role === 'assistant' ? 'model' : 'user', parts: message.parts.map(part => part.image ? { inlineData: part.image } : { text: part.text }) })),
  };
}
function safeCandidate(item, protocol, apiKey) {
  if (!item || typeof item !== 'object') return null;
  const originalId = protocol === 'gemini' ? item.name : item.id;
  if (typeof originalId !== 'string') return null;
  const modelId = protocol === 'gemini' ? originalId.replace(/^models\//, '') : originalId;
  if (!modelId.trim() || modelId.length > 200 || /[\x00-\x1f]/.test(modelId) || modelId.includes(apiKey)) return null;
  if (protocol === 'gemini' && Array.isArray(item.supportedGenerationMethods) && !item.supportedGenerationMethods.includes('generateContent')) return null;
  const label = protocol === 'gemini' ? item.displayName : protocol === 'anthropic' ? item.display_name : item.name;
  const name = scrub(typeof label === 'string' && label.trim() ? label : modelId, apiKey).slice(0, 80);
  return { modelId, name, protocol, ...(protocol === 'anthropic' ? { kind: 'chat' } : {}) };
}

function createProtocolAdapter({ allowLocalProviders = false, request = createProviderRequester({ allowLocalProviders }) } = {}) {
  function endpoint(provider, route, apiKey) {
    const target = providerEndpoint(provider, route, allowLocalProviders);
    if (apiKey && (target.url.includes(apiKey) || target.url.includes(encodeURIComponent(apiKey)))) throw failure('API 地址或模型 ID 不能包含密钥。', 'INVALID_URL');
    return target;
  }
  const openaiForKey = apiKey => createOpenAIAdapter({ allowLocalProviders, request: async options => {
    const url = String(options.url);
    let decodedUrl = url;
    try { decodedUrl = decodeURIComponent(url); } catch { /* Malformed escapes are checked by the requester. */ }
    if (url.includes(apiKey) || url.includes(encodeURIComponent(apiKey)) || decodedUrl.includes(apiKey)) {
      throw failure('请求地址不能包含 API 密钥。', 'INVALID_URL', true);
    }
    return request(options);
  } });
  return {
    async testConnection({ provider, apiKey, signal }) {
      try {
        const protocol = normalizeProtocol(provider.protocol);
        const headers = auth(protocol, apiKey);
        const base = endpoint(provider, 'models', apiKey);
        const models = [], seenModels = new Set(), seenCursors = new Set();
        let cursor, truncated = false;
        for (let page = 0; page < MAX_PAGES; page++) {
          abort(signal);
          const url = new URL(base.url);
          if (protocol === 'anthropic') url.searchParams.set('limit', '100');
          if (protocol === 'gemini') url.searchParams.set('pageSize', '100');
          if (cursor) url.searchParams.set(protocol === 'gemini' ? 'pageToken' : protocol === 'anthropic' ? 'after_id' : 'after', cursor);
          const response = await request({ ...base, url: url.href, method: 'GET', headers, signal, timeoutMs: 20000, maxBytes: 4 * 1024 * 1024 });
          const data = parseJson(response, false, apiKey);
          const entries = protocol === 'gemini' ? data.models : data.data;
          if (!Array.isArray(entries)) throw failure('模型列表响应不符合所选协议；仍可手动添加模型。', 'INVALID_MODEL_LIST');
          for (const item of entries) {
            const candidate = safeCandidate(item, protocol, apiKey);
            if (!candidate || seenModels.has(candidate.modelId)) continue;
            if (models.length >= MAX_MODELS) { truncated = true; break; }
            seenModels.add(candidate.modelId); models.push(candidate);
          }
          const more = protocol === 'gemini' ? Boolean(data.nextPageToken) : data.has_more === true;
          if (!more) break;
          cursor = protocol === 'gemini' ? data.nextPageToken : data.last_id || entries.at(-1)?.id;
          if (models.length >= MAX_MODELS || page === MAX_PAGES - 1 || typeof cursor !== 'string' || !cursor || cursor.length > 2048 || /[\x00-\x1f]/.test(cursor) || cursor.includes(apiKey) || cursor.includes(encodeURIComponent(apiKey)) || seenCursors.has(cursor)) { truncated = true; break; }
          seenCursors.add(cursor);
        }
        return { message: `连接及模型列表接口正常；这不代表具体模型已经通过生成验证。${truncated ? '列表达到读取上限或分页无法继续，可手动补充模型。' : ''}`, models, truncated };
      } catch (error) { throw safeError(error, apiKey, false); }
    },
    async chat(args) {
      const { provider, model, apiKey, messages, signal, onDelta } = args;
      let parser;
      const text = textCollector(apiKey, onDelta);
      try {
        abort(signal);
        const protocol = validateModelProtocol(modelProtocol({ ...model, kind: model.kind || 'chat' }), 'chat');
        const headers = auth(protocol, apiKey);
        endpoint(provider, '', apiKey);
        if (protocol === 'openai-chat') {
          try {
            const result = await openaiForKey(apiKey).chat({ ...args, onDelta: value => text.replace(value) });
            text.replace(result.text); return { ...result, text: text.result() };
          } catch (error) {
            const safe = safeError(error, apiKey);
            if (safe.partialText) text.replace(safe.partialText);
            throw safe;
          }
        }
        const body = buildChat(protocol, model, messages);
        const route = protocol === 'openai-responses' ? 'responses' : protocol === 'anthropic' ? 'messages'
          : geminiRoute(model, model.stream ? 'streamGenerateContent?alt=sse' : 'generateContent');
        if (model.stream) parser = createProtocolStream({ protocol, apiKey, onDelta });
        const response = await request({
          ...endpoint(provider, route, apiKey), method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', Accept: model.stream ? 'text/event-stream' : 'application/json' },
          body: Buffer.from(JSON.stringify(body)), signal, timeoutMs: 1800000, idleTimeoutMs: 180000, maxBytes: 16 * 1024 * 1024,
          onChunk: parser ? chunk => parser.push(chunk) : undefined,
        });
        checkResponse(response, true, apiKey);
        if (parser) return parser.finish();
        const data = parseJson(response, true, apiKey);
        const rawText = protocol === 'openai-responses' ? responsesText(data) : protocol === 'anthropic' ? anthropicText(data) : geminiText(data);
        text.replace(rawText);
        checkFinish(protocol, data);
        const result = text.result();
        if (!result.trim()) throw failure('供应商返回空回复，请检查模型能力或内容限制。', 'EMPTY_RESPONSE', true);
        return { text: result, usage: normalizeUsage(protocol === 'gemini' ? data.usageMetadata : data.usage, protocol) };
      } catch (error) {
        const safe = safeError(error, apiKey);
        const partial = parser ? parser.partial() : text.partial();
        if (partial) { safe.partialText = partial; safe.uncertain = true; }
        throw safe;
      }
    },
    async generate(args) {
      const { provider, model, apiKey, prompt, params = {}, referenceImages = [], signal } = args;
      try {
        abort(signal);
        const protocol = validateModelProtocol(modelProtocol({ ...model, kind: model.kind || 'image' }), 'image');
        const headers = auth(protocol, apiKey);
        endpoint(provider, '', apiKey);
        if (protocol === 'openai-images') return await openaiForKey(apiKey).generate(args);
        if ((params.n ?? 1) !== 1 || (params.size !== undefined && !isImageSize(params.size, 'gemini')) || (params.quality !== undefined && !imageQualities('gemini').includes(params.quality))) {
          throw failure('Gemini 生图单次只支持 1 张；请选择有效比例和 1K、2K 或 4K 分辨率。', 'INVALID_IMAGE_OPTIONS');
        }
        if (!Array.isArray(referenceImages) || referenceImages.length > 4) throw failure('最多支持 4 张参考图。', 'TOO_MANY_REFERENCES');
        const parts = [{ text: prompt }];
        for (const image of referenceImages) {
          let mimeType;
          try { mimeType = imageMimeType(image.bytes); } catch { throw failure('参考图为空、格式无效或超过 20 MB。', 'INVALID_IMAGE'); }
          parts.push({ inlineData: { mimeType, data: image.bytes.toString('base64') } });
        }
        const imageConfig = { ...(params.size && params.size !== 'auto' ? { aspectRatio: params.size } : {}), ...(params.quality ? { imageSize: params.quality } : {}) };
        const body = { contents: [{ role: 'user', parts }], generationConfig: { responseModalities: ['TEXT', 'IMAGE'], ...(Object.keys(imageConfig).length ? { imageConfig } : {}) } };
        const response = await request({ ...endpoint(provider, geminiRoute(model, 'generateContent'), apiKey), method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json', Accept: 'application/json' }, body: Buffer.from(JSON.stringify(body)), signal,
          timeoutMs: 300000, maxBytes: 100 * 1024 * 1024 });
        const data = parseJson(response, true, apiKey);
        const images = [];
        let imageError;
        if (!Array.isArray(data.candidates) || !data.candidates.length || data.candidates.length > 16) throw failure('供应商未返回有效图片，请核对供应商记录。', 'INVALID_IMAGE_RESPONSE', true);
        for (const candidate of data.candidates) {
          if (candidate?.finishReason !== 'STOP' || data.promptFeedback?.blockReason) imageError ||= failure('供应商未完整完成图片生成，请核对供应商记录。', 'INCOMPLETE_RESPONSE', true);
          const returnedParts = candidate?.content?.parts;
          if (!Array.isArray(returnedParts)) { imageError ||= failure('供应商图片响应格式无效。', 'INVALID_IMAGE_RESPONSE', true); continue; }
          for (const part of returnedParts) {
            if (part?.thought || !part?.inlineData) continue;
            if (images.length >= 16) { imageError ||= failure('供应商返回的图片数量超过本地限制。', 'INVALID_IMAGE_RESPONSE', true); continue; }
            try { images.push(decodeImage(part.inlineData.data)); }
            catch { imageError ||= failure('部分图片编码或格式无效，已保留可恢复图片。', 'INVALID_IMAGE_RESPONSE', true); }
          }
        }
        if (!images.length) imageError ||= failure('供应商未返回可保存的图片，请检查模型是否支持图片输出。', 'EMPTY_IMAGE_RESPONSE', true);
        if (imageError) { imageError.partialImages = images; throw imageError; }
        return { images, usage: normalizeUsage(data.usageMetadata, 'gemini') };
      } catch (error) { throw safeError(error, apiKey); }
    },
  };
}

module.exports = { createProtocolAdapter };
