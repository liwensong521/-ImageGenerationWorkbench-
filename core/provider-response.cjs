'use strict';

const { ProviderError } = require('./network.cjs');

// Machine codes use fixed translations; optional validation explanations are filtered below.
const RESPONSE_REASONS = new Map([
  ['invalid_api_key', '供应商报告 API 密钥无效，请核对该供应商保存的密钥。'],
  ['api_key_required', '供应商报告请求缺少 API 密钥，请核对所选协议的鉴权方式。'],
  ['authentication_error', '供应商报告身份验证未通过，请核对密钥与供应商端的上游账户状态。'],
  ['permission_error', '供应商报告访问权限不足，请核对模型、分组与客户端访问限制。'],
  ['permission_denied', '供应商报告访问权限不足，请核对模型、分组与客户端访问限制。'],
  ['insufficient_quota', '供应商报告可用额度不足，请核对账户或分组额度。'],
  ['rate_limit_exceeded', '供应商报告达到请求速率限制，请稍后手动重试。'],
  ['model_not_found', '供应商报告模型不存在或不可访问，请核对模型 ID 与访问权限。'],
  ['invalid_request_error', '供应商报告请求格式或参数不受支持，请核对模型的调用协议。'],
  ['unsupported_parameter', '供应商报告请求包含不支持的参数，请核对接口兼容性。'],
]);
function readError(response) {
  if (!Buffer.isBuffer(response?.body) || response.body.length > 64 * 1024) return;
  try {
    const data = JSON.parse(response.body.toString('utf8'));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Non-JSON errors keep the status-only diagnostic. */ }
}
function responseReason(data) {
  if (!data) return;
  for (const value of [data.error?.code, data.code, data.error?.type, data.type, data.error?.status]) {
    if (typeof value !== 'string') continue;
    const code = value.toLowerCase();
    const message = RESPONSE_REASONS.get(code);
    if (message) return { code: code.toUpperCase(), message };
  }
}
// Only complete, known validation forms may be shown verbatim. Every variable
// slot is an explicit protocol field/endpoint enum, never arbitrary provider text.
const SAFE_FIELDS = 'model|messages|input|instructions|stream|store|max_output_tokens|max_tokens|max_completion_tokens|temperature|top_p|reasoning|reasoning_effort|tools|tool_choice|parallel_tool_calls|prompt_cache_key|prompt_cache_retention|stream_options|service_tier';
const SAFE_ENDPOINT = '(?:/v1)?/(?:responses|chat/completions)';
const DETAIL_FORMS = [
  new RegExp(`^(?:Unsupported|Unknown|Unrecognized|Missing required) parameter: ['"]?(?:${SAFE_FIELDS})['"]?\\.?$`, 'i'),
  new RegExp(`^['"]?(?:${SAFE_FIELDS})['"]? (?:is|are) required\\.?$`, 'i'),
  new RegExp(`^['"]?(?:${SAFE_FIELDS})['"]? must be (?:set to )?(?:true|false|a string|an array|an object|a boolean)\\.?$`, 'i'),
  new RegExp(`^This endpoint only supports the (?:Responses|Chat Completions) API\\.(?: Please use ${SAFE_ENDPOINT}\\.)?$`, 'i'),
  new RegExp(`^(?:Unsupported legacy protocol|Legacy protocol is not supported): ${SAFE_ENDPOINT}\\. Please use ${SAFE_ENDPOINT} instead\\.?$`, 'i'),
  /^(?:Request body is empty|Failed to parse request body|Instructions are required|Store must be set to false)\.?$/i,
  /^This client is not allowed\.(?: Please contact the administrator\.)?$/i,
  /^This endpoint only accepts requests from (?:Codex|Claude Code) CLI\.?$/i,
];
function responseDetail(data, apiKey) {
  if (typeof apiKey !== 'string' || !apiKey) return '';
  const value = data?.error?.message ?? data?.message;
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) return '';
  const lower = value.toLowerCase();
  if ([apiKey, encodeURIComponent(apiKey), Buffer.from(apiKey).toString('base64')].some(secret => lower.includes(secret.toLowerCase()))) return '';
  const detail = value.replace(/\s+/g, ' ').trim();
  if (detail.length > 512) return '';
  if (DETAIL_FORMS.some(form => form.test(detail))) return detail;
  if (/\/chat\/completions\b/i.test(detail) && /\/responses\b/i.test(detail)) {
    return '上游说明同时提及 Chat Completions 与 Responses 接口，请核对该供应商支持的调用协议。';
  }
  return '';
}
function checkResponse(response, generating = true, apiKey = '') {
  const status = Number(response?.statusCode);
  if (status >= 200 && status < 300) return;
  const uncertain = generating && (!status || status >= 500 || status === 408);
  const data = readError(response);
  const reason = responseReason(data);
  const detail = status >= 400 && status < 500 ? responseDetail(data, apiKey) : '';
  const message = reason?.message || (status === 401 ? '供应商身份验证未通过，请核对密钥与供应商端的上游账户状态。'
    : status === 403 ? '供应商拒绝本次访问，请核对模型、分组、客户端或网络访问限制。'
      : status === 404 ? '供应商接口或模型不存在，请检查基础地址与模型 ID。'
        : status === 429 ? '供应商达到速率或额度限制，请检查账户后手动重试。'
          : uncertain ? '供应商未能确认请求结果；任务可能已被处理，请先核对供应商记录。'
            : '供应商拒绝请求，请核对模型、参数及接口兼容性。');
  const validStatus = Number.isInteger(status) && status >= 100 && status <= 599;
  const diagnostic = validStatus ? `（HTTP ${status}${reason ? `；${reason.code}` : ''}）` : '';
  throw new ProviderError(`${message}${diagnostic}${detail ? ` 供应商说明：${detail}` : ''}`, validStatus ? `HTTP_${status}` : 'INVALID_RESPONSE', uncertain);
}

module.exports = { checkResponse };
