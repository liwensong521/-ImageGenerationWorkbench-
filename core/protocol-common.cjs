'use strict';

const { ProviderError } = require('./network.cjs');
const { imageMimeType, usageNumbers } = require('./openai.cjs');
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

function failure(message, code, uncertain = false) { return new ProviderError(message, code, uncertain); }
function scrub(value, apiKey) { return apiKey ? String(value).split(apiKey).join('[密钥已隐藏]') : String(value); }
function safeError(error, apiKey, generating = true) {
  const trusted = error instanceof ProviderError && !String(error.message).includes(apiKey) && !/https?:\/\//i.test(error.message);
  const result = failure(trusted ? error.message : '无法完成供应商请求，请检查配置与网络并核对供应商记录。',
    trusted ? error.code : 'PROVIDER_ERROR', error instanceof ProviderError ? Boolean(error.uncertain) : generating);
  if (typeof error?.partialText === 'string') result.partialText = scrub(error.partialText, apiKey);
  if (Array.isArray(error?.partialImages)) result.partialImages = error.partialImages;
  return result;
}
const { checkResponse } = require('./provider-response.cjs');
function parseJson(response, generating = true, apiKey = '') {
  checkResponse(response, generating, apiKey);
  try {
    const value = JSON.parse(response.body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.error) throw new Error('invalid');
    return value;
  } catch { throw failure('供应商返回了无法识别的数据，请核对接口兼容性。', 'INVALID_RESPONSE', generating); }
}
function normalizeUsage(value, protocol) {
  if (protocol === 'gemini') value = { input_tokens: value?.promptTokenCount, output_tokens: value?.candidatesTokenCount, total_tokens: value?.totalTokenCount };
  const usage = usageNumbers(value);
  if (usage && usage.total_tokens === undefined && usage.input_tokens !== undefined && usage.output_tokens !== undefined) {
    const total = usage.input_tokens + usage.output_tokens;
    if (Number.isSafeInteger(total)) usage.total_tokens = total;
  }
  return usage;
}
function decodeImage(data) {
  if (typeof data !== 'string' || !data.length || data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(data) || data.length % 4 === 1) {
    throw failure('图片编码无效或超过 20 MB 限制。', 'INVALID_IMAGE');
  }
  const bytes = Buffer.from(data, 'base64');
  let mimeType;
  try { mimeType = imageMimeType(bytes); } catch { throw failure('图片内容不是有效的 PNG、JPEG 或 WebP。', 'INVALID_IMAGE'); }
  return { bytes, mimeType };
}
function inputParts(content) {
  if (typeof content === 'string') return [{ text: content }];
  if (!Array.isArray(content)) throw failure('对话消息格式无效。', 'INVALID_MESSAGES');
  return content.map(part => {
    if (part?.type === 'text' && typeof part.text === 'string') return { text: part.text };
    const match = part?.type === 'image_url' && /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/.exec(part.image_url?.url || '');
    if (!match) throw failure('此协议仅支持本地 PNG、JPEG 或 WebP 图片输入。', 'INVALID_IMAGE');
    const decoded = decodeImage(match[2]);
    return { image: { mimeType: decoded.mimeType, data: decoded.bytes.toString('base64') } };
  });
}
function preparedMessages(messages) {
  if (!Array.isArray(messages)) throw failure('对话消息格式无效。', 'INVALID_MESSAGES');
  return messages.map(message => {
    if (!['system', 'developer', 'user', 'assistant'].includes(message?.role)) throw failure('此消息角色尚不受支持。', 'INVALID_MESSAGES');
    return { role: message.role, parts: inputParts(message.content) };
  });
}
function textCollector(apiKey, onDelta) {
  let text = '', published = '';
  const visible = complete => {
    let safe = scrub(text, apiKey);
    if (!complete && apiKey) {
      for (let size = Math.min(apiKey.length - 1, safe.length); size > 0; size--) {
        if (safe.endsWith(apiKey.slice(0, size))) { safe = safe.slice(0, -size); break; }
      }
    }
    return safe;
  };
  const publish = complete => { const value = visible(complete); if (value !== published) { published = value; onDelta?.(value); } return value; };
  return {
    append(value) { if (typeof value === 'string') { text += value; publish(false); } },
    replace(value) { if (typeof value === 'string') { text = value; publish(false); } },
    result() { return publish(true); },
    partial() { return visible(false); },
  };
}

module.exports = { failure, scrub, safeError, checkResponse, parseJson, normalizeUsage, decodeImage, preparedMessages, textCollector };
