'use strict';
const { ProviderError } = require('./network.cjs');
// Only advertise fixed, documented chat effort choices. Missing means the
// provider chooses: in particular, "none" is a real value, not this default.
// Exact IDs (not display names) keep custom gateways out of the known profiles.
// https://developers.openai.com/api/docs/guides/reasoning
// https://platform.claude.com/docs/en/build-with-claude/effort
// https://ai.google.dev/gemini-api/docs/thinking
const BASIC = ['low', 'medium', 'high'];
const EXTENDED = [...BASIC, 'xhigh', 'max'];
const OPENAI_PRO = ['gpt-5.2-pro', 'gpt-5.2-pro-2025-12-11', 'gpt-5.4-pro', 'gpt-5.4-pro-2026-03-05', 'gpt-5.5-pro', 'gpt-5.5-pro-2026-04-23'];
const OPENAI_PROFILES = [
  { models: ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol', 'gpt-6.1-sol', 'gpt-6-astra'], levels: EXTENDED },
  { models: ['gpt-6-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.6', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna'], levels: ['none', ...EXTENDED] },
  { models: ['gpt-5.5', 'gpt-5.5-2026-04-23', 'gpt-5.4', 'gpt-5.4-2026-03-05', 'gpt-5.4-mini', 'gpt-5.4-mini-2026-03-17',
    'gpt-5.4-nano', 'gpt-5.4-nano-2026-03-17', 'gpt-5.2', 'gpt-5.2-2025-12-11'], levels: ['none', ...BASIC, 'xhigh'] },
  { models: ['gpt-5.1', 'gpt-5.1-2025-11-13'], levels: ['none', ...BASIC] },
  { models: ['gpt-5', 'gpt-5-2025-08-07', 'gpt-5-mini', 'gpt-5-mini-2025-08-07', 'gpt-5-nano', 'gpt-5-nano-2025-08-07'], levels: ['minimal', ...BASIC] },
  { models: ['o1', 'o1-2024-12-17', 'o3', 'o3-2025-04-16', 'o3-mini', 'o3-mini-2025-01-31', 'o4-mini', 'o4-mini-2025-04-16'], levels: BASIC },
  { models: ['gpt-4o', 'gpt-4o-mini', 'gpt-4o-2024-05-13', 'gpt-4o-2024-08-06', 'gpt-4o-2024-11-20', 'gpt-4o-mini-2024-07-18',
    'gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4.1-2025-04-14', 'gpt-4.1-mini-2025-04-14', 'gpt-4.1-nano-2025-04-14',
    'gpt-4', 'gpt-4-turbo', 'gpt-3.5-turbo', 'o1-mini', 'o1-preview'], levels: [] },
];
const MANUAL_LEVELS = ['none', 'minimal', ...EXTENDED];
const REASONING = {
  'openai-chat': { reasoningProfiles: [...OPENAI_PROFILES, { models: OPENAI_PRO, levels: [] }], manualReasoningLevels: MANUAL_LEVELS },
  'openai-responses': { reasoningProfiles: [...OPENAI_PROFILES, { models: OPENAI_PRO, levels: ['medium', 'high', 'xhigh'] }], manualReasoningLevels: MANUAL_LEVELS },
  anthropic: { reasoningProfiles: [
    { models: ['claude-opus-4-6', 'claude-sonnet-4-6'], levels: [...BASIC, 'max'] },
    { models: ['claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5', 'claude-sonnet-5', 'claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5',
      'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-mythos-5', 'claude-mythos-5-1', 'claude-mythos-5-2'], levels: EXTENDED },
  ] },
  gemini: { reasoningProfiles: [
    { models: ['gemini-3-pro-preview'], levels: ['low', 'high'] },
    { models: ['gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-4-carbon', 'gemini-4-argon'], levels: BASIC },
    { models: ['gemini-4-neon', 'gemini-4-hydrogen'], levels: [...BASIC, 'xhigh'] },
    { models: ['gemini-3-flash-preview', 'gemini-3.1-flash-lite', 'gemini-3.1-flash-lite-preview', 'gemini-3.5-flash', 'gemini-3.5-flash-lite', 'gemini-3.6-flash'], levels: ['minimal', ...BASIC] },
  ] },
};
function validateReasoningEffort(model) {
  const { reasoningEffort: effort, reasoningEfforts: enabled, kind, modelId } = model;
  const useDefault = effort === undefined || effort === '';
  if (useDefault && enabled === undefined) return undefined;
  const protocol = modelProtocol(model);
  const id = typeof modelId === 'string' ? modelId.trim() : '';
  const name = protocol === 'gemini' ? id.replace(/^models\//, '') : id;
  const config = REASONING[protocol];
  const levels = config?.reasoningProfiles.find(row => row.models.includes(name))?.levels ?? config?.manualReasoningLevels ?? [];
  // Absent on legacy bindings: offer their compatible choices. An explicit
  // empty list allows only the provider default, never a guessed level.
  if (kind !== 'chat' || !name || !config || (enabled !== undefined &&
      (!Array.isArray(enabled) || enabled.length > levels.length || new Set(enabled).size !== enabled.length ||
       !Array.from(enabled).every(level => levels.includes(level))))) {
    throw new ProviderError('此模型或协议不支持所选思考程度，请重新选择或使用供应商默认值。', 'INVALID_REASONING_EFFORT');
  }
  if (useDefault) return undefined;
  if (!(enabled ?? levels).includes(effort)) {
    throw new ProviderError('当前模型不支持或未启用所选思考程度，请重新选择或使用供应商默认值。', 'INVALID_REASONING_EFFORT');
  }
  return effort;
}
const PROTOCOLS = [
  { id: 'openai-chat', label: 'OpenAI Chat Completions', kinds: ['chat'], baseExample: 'https://api.openai.com/v1', help: '填写包含 /v1 的基础地址；不要填写 /chat/completions。' },
  { id: 'openai-responses', label: 'OpenAI Responses', kinds: ['chat'], baseExample: 'https://api.openai.com/v1', help: '填写包含 /v1 的基础地址；支持对话与图片理解，暂不包含生图工具。' },
  { id: 'anthropic', label: 'Anthropic Messages', kinds: ['chat'], baseExample: 'https://api.anthropic.com/v1', help: '填写包含 /v1 的基础地址；不要填写 /messages。' },
  { id: 'gemini', label: 'Gemini API', kinds: ['chat', 'image'], baseExample: 'https://generativelanguage.googleapis.com/v1beta', help: '填写包含 /v1beta 或 /v1 的基础地址；原生生图需要支持图片输出的模型。' },
  { id: 'openai-images', label: 'OpenAI Images', kinds: ['image'], baseExample: 'https://api.openai.com/v1', help: '填写包含 /v1 的基础地址；不要填写 /images/generations 或 /images/edits。' },
].map(protocol => ({ ...protocol, ...REASONING[protocol.id] }));
const OPENAI_QUALITIES = ['auto', 'low', 'medium', 'high', 'standard', 'hd'];
const GEMINI_QUALITIES = ['1K', '2K', '4K'];
const GEMINI_RATIOS = ['auto', '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9'];
function normalizeProtocol(value, kind) {
  if (value === undefined || value === null || value === '' || value === 'openai') return kind === 'image' ? 'openai-images' : 'openai-chat';
  if (!PROTOCOLS.some(p => p.id === value)) throw new ProviderError('不支持此 API 协议，请重新选择。', 'INVALID_PROTOCOL');
  return value;
}
// Missing model protocols belong to legacy OpenAI data, never to today's provider default.
function modelProtocol(model) { return normalizeProtocol(model.protocol, model.kind); }
function validateModelProtocol(protocol, kind) {
  const normalized = normalizeProtocol(protocol, kind);
  if (!PROTOCOLS.find(p => p.id === normalized).kinds.includes(kind)) throw new ProviderError('所选协议不支持此模型能力。', 'INVALID_PROTOCOL_KIND');
  return normalized;
}
function imageQualities(protocol) { return normalizeProtocol(protocol, 'image') === 'gemini' ? GEMINI_QUALITIES : OPENAI_QUALITIES; }
function isImageSize(size, protocol) {
  return typeof size === 'string' && (normalizeProtocol(protocol, 'image') === 'gemini' ? GEMINI_RATIOS.includes(size) : /^(auto|[1-9]\d{1,4}x[1-9]\d{1,4})$/.test(size));
}
function imageOptions(protocol) {
  return normalizeProtocol(protocol, 'image') === 'gemini'
    ? { sizes: ['1:1', '16:9', '9:16'], qualities: [...GEMINI_QUALITIES], maxImages: 1 }
    : { sizes: ['1024x1024', '1536x1024', '1024x1536'], qualities: [...OPENAI_QUALITIES], maxImages: 10 };
}
module.exports = { PROTOCOLS, validateReasoningEffort, normalizeProtocol, modelProtocol, validateModelProtocol, imageOptions, imageQualities, isImageSize };
