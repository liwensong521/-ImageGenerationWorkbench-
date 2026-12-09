'use strict';
const { ProviderError } = require('./network.cjs');
const PROTOCOLS = [
  { id: 'openai-chat', label: 'OpenAI Chat Completions', kinds: ['chat'], baseExample: 'https://api.openai.com/v1', help: '填写包含 /v1 的基础地址；不要填写 /chat/completions。' },
  { id: 'openai-responses', label: 'OpenAI Responses', kinds: ['chat'], baseExample: 'https://api.openai.com/v1', help: '填写包含 /v1 的基础地址；支持对话与图片理解，暂不包含生图工具。' },
  { id: 'anthropic', label: 'Anthropic Messages', kinds: ['chat'], baseExample: 'https://api.anthropic.com/v1', help: '填写包含 /v1 的基础地址；不要填写 /messages。' },
  { id: 'gemini', label: 'Gemini API', kinds: ['chat', 'image'], baseExample: 'https://generativelanguage.googleapis.com/v1beta', help: '填写包含 /v1beta 或 /v1 的基础地址；原生生图需要支持图片输出的模型。' },
  { id: 'openai-images', label: 'OpenAI Images', kinds: ['image'], baseExample: 'https://api.openai.com/v1', help: '填写包含 /v1 的基础地址；不要填写 /images/generations 或 /images/edits。' },
];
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
module.exports = { PROTOCOLS, normalizeProtocol, modelProtocol, validateModelProtocol, imageOptions, imageQualities, isImageSize };
