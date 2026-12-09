'use strict';

const { failure, normalizeUsage, textCollector } = require('./protocol-common.cjs');

function responsesText(data) {
  return (Array.isArray(data.output) ? data.output : []).filter(item => item?.type === 'message' && (!item.role || item.role === 'assistant'))
    .flatMap(item => Array.isArray(item.content) ? item.content : []).filter(part => part?.type === 'output_text' && typeof part.text === 'string').map(part => part.text).join('');
}
function anthropicText(data) {
  return (Array.isArray(data.content) ? data.content : []).filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('');
}
function geminiCandidate(data) {
  return Array.isArray(data.candidates) ? data.candidates.find(candidate => candidate?.index === 0) || data.candidates[0] : undefined;
}
function geminiText(data) {
  const parts = geminiCandidate(data)?.content?.parts;
  return (Array.isArray(parts) ? parts : []).filter(part => part && !part.thought && typeof part.text === 'string').map(part => part.text).join('');
}
function checkGeminiParts(data) {
  const parts = geminiCandidate(data)?.content?.parts;
  if (parts !== undefined && (!Array.isArray(parts) || parts.some(part => !part || typeof part !== 'object' || Array.isArray(part) || (part.text !== undefined && typeof part.text !== 'string')))) {
    throw failure('供应商回复包含无效内容，已保留可恢复文字；请先核对供应商记录。', 'INVALID_RESPONSE', true);
  }
}
function incomplete() { return failure('供应商未完整完成回复，已保留部分内容；请先核对供应商记录。', 'INCOMPLETE_RESPONSE', true); }
function checkFinish(protocol, data) {
  if (protocol === 'openai-responses' && data.status !== 'completed') throw incomplete();
  if (protocol === 'anthropic' && !['end_turn', 'stop_sequence'].includes(data.stop_reason)) throw incomplete();
  if (protocol === 'gemini') {
    checkGeminiParts(data);
    if (data.promptFeedback?.blockReason || geminiCandidate(data)?.finishReason !== 'STOP') throw incomplete();
  }
}
function createProtocolStream({ protocol, apiKey, onDelta }) {
  const decoder = new TextDecoder();
  const text = textCollector(apiKey, onDelta);
  let buffer = '', done = false, terminalError, usage = {}, stopReason;
  const consume = block => {
    if (done || !block.trim()) return;
    const lines = block.split('\n');
    const payload = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!payload) return;
    let data;
    try { data = JSON.parse(payload); } catch { throw failure('无法解析供应商流式回复。', 'INVALID_STREAM', true); }
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw failure('无法解析供应商流式回复。', 'INVALID_STREAM', true);
    const type = data.type || lines.find(line => line.startsWith('event:'))?.slice(6).trim();
    if (data.error || type === 'error') { terminalError = failure('供应商未能完成流式回复，请核对供应商记录。', 'STREAM_ERROR', true); done = true; return; }
    if (protocol === 'openai-responses') {
      if (type === 'response.output_text.delta') text.append(data.delta);
      if (['response.completed', 'response.incomplete', 'response.failed'].includes(type)) {
        const finalText = data.response?.output ? responsesText(data.response) : '';
        if (finalText) text.replace(finalText);
        usage = data.response?.usage || {};
        if (type !== 'response.completed' || data.response?.status !== 'completed') terminalError = incomplete();
        done = true;
      }
    } else if (protocol === 'anthropic') {
      if (type === 'message_start') usage = { ...usage, ...data.message?.usage };
      if (type === 'content_block_start' && data.content_block?.type === 'text') text.append(data.content_block.text);
      if (type === 'content_block_delta' && data.delta?.type === 'text_delta') text.append(data.delta.text);
      if (type === 'message_delta') { usage = { ...usage, ...data.usage }; stopReason = data.delta?.stop_reason; }
      if (type === 'message_stop') {
        if (!['end_turn', 'stop_sequence'].includes(stopReason)) terminalError = incomplete();
        done = true;
      }
    } else {
      text.append(geminiText(data));
      try { checkGeminiParts(data); } catch (error) { terminalError = error; done = true; return; }
      if (data.usageMetadata) usage = data.usageMetadata;
      const candidate = geminiCandidate(data);
      if (candidate?.finishReason || data.promptFeedback?.blockReason) {
        if (candidate?.finishReason !== 'STOP' || data.promptFeedback?.blockReason) terminalError = incomplete();
        done = true;
      }
    }
  };
  const drain = () => {
    buffer = buffer.replace(/\r\n/g, '\n');
    let boundary;
    while ((boundary = buffer.indexOf('\n\n')) >= 0) {
      consume(buffer.slice(0, boundary)); buffer = buffer.slice(boundary + 2);
    }
    if (buffer.length > 16 * 1024 * 1024) throw failure('流式响应超过本地大小限制。', 'RESPONSE_TOO_LARGE', true);
  };
  return {
    push(chunk) { buffer += decoder.decode(chunk, { stream: true }); drain(); return done; },
    partial() { return text.partial(); },
    finish() {
      buffer += decoder.decode(); drain();
      if (buffer.trim()) consume(buffer);
      if (!done) throw failure('流式连接提前结束，已保留部分回复；请核对供应商记录。', 'INCOMPLETE_STREAM', true);
      if (terminalError) throw terminalError;
      const result = text.result();
      if (!result.trim()) throw failure('供应商返回空回复，请检查模型能力或内容限制。', 'EMPTY_RESPONSE', true);
      return { text: result, usage: normalizeUsage(usage, protocol) };
    },
  };
}

module.exports = { createProtocolStream, responsesText, anthropicText, geminiText, geminiCandidate, checkFinish };
