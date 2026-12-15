'use strict';

const crypto = require('node:crypto');
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_REPLY = 2_000_000;
const MAX_ITEMS = 200;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const clean = value => typeof value === 'string' ? value.trim() : '';
function fail(message) { throw Object.assign(new Error(message), { safe: true }); }

function parsePlanReply(text) {
  if (typeof text !== 'string' || text.length > MAX_REPLY) fail('计划回复为空或超过 2000000 字符上限。');
  let source = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(source);
  if (fenced) source = fenced[1];
  let value;
  try { value = JSON.parse(source); } catch { fail('计划回复必须是 JSON 对象，可使用一层 json 代码围栏。'); }
  if (!object(value)) fail('计划回复必须是 JSON 对象。');
  if (Array.isArray(value.commonRequirements) && value.commonRequirements.every(line => typeof line === 'string')) {
    value.commonRequirements = value.commonRequirements.join('\n');
  }
  if (Array.isArray(value.items)) value.items = value.items.map(item => {
    if (!object(item) || typeof item.number !== 'string' || !/^[0-9]+$/.test(item.number)) return item;
    const number = Number(item.number);
    return Number.isSafeInteger(number) && number > 0 ? { ...item, number } : item;
  });
  return value;
}

function commonPrefixLength(common, prompt) {
  const prefix = clean(common);
  if (!prefix) return -1;
  const escaped = prefix.replace(/\r\n/g, '\n').split('\n').map(line => line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\r?\\n');
  const match = new RegExp(`^${escaped}(?:\\r?\\n\\r?\\n|$)`).exec(prompt);
  return match ? match[0].length : -1;
}
function stripCommonPrefix(common, prompt) {
  const length = commonPrefixLength(common, prompt);
  return length < 0 ? prompt : prompt.slice(length);
}
function buildFinalPrompt(common, item) {
  const prefix = clean(common), prompt = clean(item.finalPrompt);
  return !prefix || commonPrefixLength(prefix, prompt) >= 0 ? prompt : !prompt ? prefix : `${prefix}\n\n${prompt}`;
}

// No I/O or ID generation here. The service assigns IDs when accepting a candidate.
// structuralErrors reject draft writes; capability/completeness errors stay visible on drafts.
function validatePlan(candidate, { model, models = [], assets = [], expectedCount, sharedReferenceAssetIds = [], preserveFinalPrompts = false, allowIncomplete = false, checkImageCapabilities = true } = {}) {
  const errors = [], structuralErrors = [];
  const add = (itemIndex, field, message, structural = true) => {
    const error = { itemIndex, field, message };
    errors.push(error); if (structural) structuralErrors.push(error);
  };
  if (!object(candidate)) {
    add(null, 'plan', '计划必须是 JSON 对象。');
    return { ok: false, errors, structuralErrors, questions: [], plan: null };
  }
  const stringField = (value, field, index, max, allowEmpty = false) => {
    if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > max) add(index, field, `${field} 必须${allowEmpty ? '' : '非空且'}为不超过 ${max} 字符的文本。`);
    return clean(value);
  };
  const title = stringField(candidate.title, 'title', null, 200);
  const commonRequirements = stringField(candidate.commonRequirements, 'commonRequirements', null, 16000, true);
  let count = candidate.expectedCount;
  if (count === null) add(null, 'expectedCount', '图片数量尚未明确，请确认数量。', false);
  else if (!Number.isInteger(count) || count < 1 || count > MAX_ITEMS) add(null, 'expectedCount', '图片数量必须是 1 至 200 的整数。');
  if (expectedCount === null) add(null, 'expectedCount', '项目图片数量尚未明确，请确认数量。', false);
  else if (expectedCount !== undefined && count !== expectedCount) add(null, 'expectedCount', '候选数量与项目要求数量不符。');
  const questions = [];
  if (!Array.isArray(candidate.questions) || candidate.questions.length > 200) add(null, 'questions', '待确认问题必须是文本数组，最多 200 条。');
  else for (const question of candidate.questions) {
    const value = stringField(question, 'questions', null, 2000);
    if (value) questions.push(value);
  }
  if (questions.length) add(null, 'questions', '请先解决所有待确认问题。', false);
  const rows = Array.isArray(candidate.items) ? candidate.items : [];
  if (!Array.isArray(candidate.items) || rows.length < 1 || rows.length > MAX_ITEMS) add(null, 'items', '计划必须包含 1 至 200 条图片指令。');
  if (Number.isInteger(count) && rows.length !== count) add(null, 'expectedCount', '图片指令条数与要求数量不符。');
  const numbers = new Set(), ids = new Set();
  const assetMap = new Map(assets.map(asset => [asset.id, asset]));
  const capableModels = (model ? [model] : models).filter(value => value.kind === 'image' && value.enabled !== false);
  if (model && !capableModels.length) add(null, 'model', '请选择启用的图片模型。', false);
  const items = rows.slice(0, MAX_ITEMS).map((row, index) => {
    if (!object(row)) { add(index, 'item', '图片指令必须是对象。'); row = {}; }
    if (row.itemId !== undefined) {
      if (typeof row.itemId !== 'string' || !ID.test(row.itemId) || ids.has(row.itemId)) add(index, 'itemId', '条目 ID 无效或重复。');
      ids.add(row.itemId);
    }
    if (!Number.isSafeInteger(row.number) || row.number < 1 || numbers.has(row.number)) add(index, 'number', '显示编号必须是不同的正整数。');
    numbers.add(row.number);
    const name = stringField(row.name, 'name', index, 200);
    const group = stringField(row.group ?? '', 'group', index, 200, true);
    const scene = stringField(row.scene, 'scene', index, 32000, allowIncomplete);
    const prompt = stringField(row.finalPrompt, 'finalPrompt', index, 32000, allowIncomplete);
    if (allowIncomplete && !scene) add(index, 'scene', '请完善画面要求。', false);
    if (allowIncomplete && !prompt) add(index, 'finalPrompt', '请完善最终提示词。', false);
    const metadata = {};
    for (const key of ['description', 'baseInstruction']) if (Object.hasOwn(row, key)) metadata[key] = stringField(row[key], key, index, 32000, true);
    const finalPrompt = preserveFinalPrompts ? prompt : buildFinalPrompt(commonRequirements, { finalPrompt: prompt });
    if (finalPrompt.length > 32000) add(index, 'finalPrompt', '合成后的完整提示词最多 32000 字符，请缩小范围。');
    const size = stringField(row.size, 'size', index, 100);
    if (checkImageCapabilities && !capableModels.some(value => value.sizes?.includes(size))) add(index, 'size', '尺寸尚未映射到可用图片模型支持的尺寸。', false);
    if (row.count !== 1) add(index, 'count', '每条指令的 count 必须为 1。');
    const refs = row.referenceAssetIds === undefined ? sharedReferenceAssetIds : row.referenceAssetIds;
    const validRefs = Array.isArray(refs) && refs.length <= 4 && new Set(refs).size === refs.length && refs.every(ref => typeof ref === 'string' && ID.test(ref));
    if (!validRefs) add(index, 'referenceAssetIds', '每条指令最多引用 4 张不同的参考图，引用 ID 必须有效。');
    else {
      if (refs.some(ref => !assetMap.has(ref) || assetMap.get(ref).missing)) add(index, 'referenceAssetIds', '参考素材不存在或文件已丢失。', false);
      if (checkImageCapabilities && refs.length && !capableModels.some(value => value.referenceImages && value.sizes?.includes(size))) add(index, 'referenceAssetIds', '所选尺寸的图片模型不支持参考图。', false);
    }
    return { ...(typeof row.itemId === 'string' ? { itemId: row.itemId } : {}), number: row.number, name, group, scene, ...metadata,
      finalPrompt, size, count: row.count, referenceAssetIds: validRefs ? [...refs] : [] };
  });
  const plan = { schemaVersion: 1, title, commonRequirements, expectedCount: count ?? null, items, questions };
  return { ok: errors.length === 0, errors, structuralErrors, questions, plan };
}

function planChecksum(plan) {
  // Metadata is intentionally excluded; finalPrompt is the execution authority.
  const content = { schemaVersion: plan.schemaVersion ?? 1, items: plan.items.map(item => ({
    itemId: item.itemId, finalPrompt: item.finalPrompt, size: item.size, count: item.count, referenceAssetIds: item.referenceAssetIds || [],
  })) };
  return crypto.createHash('sha256').update(JSON.stringify(content)).digest('hex');
}

function planToMarkdown(plan, project = {}) {
  const literal = value => {
    const text = String(value ?? '');
    const longest = Math.max(2, ...(text.match(/`+/g) || []).map(run => run.length));
    const fence = '`'.repeat(longest + 1);
    return `${fence}text\n${text}\n${fence}`;
  };
  const label = value => String(value ?? '').replace(/[\r\n]/g, ' ').replace(/[\\`*_{}\[\]<>#]/g, '\\$&');
  const lines = [`# ${label(plan.title || project.name)} — v${plan.version ?? 0}`, '', `项目：${label(project.name)}`, `总张数：${plan.expectedCount ?? '待确认'}`, '', '## 公共要求', '', literal(plan.commonRequirements)];
  for (const item of plan.items) lines.push('', `## ${item.number}. ${label(item.name)}`, '', `条目 ID：${label(item.itemId)}  分组：${label(item.group)}`, `尺寸：${label(item.size)}  张数：${item.count}`, `参考素材 ID：${(item.referenceAssetIds || []).map(label).join(', ') || '无'}`, '', '画面要求：', literal(item.scene), '', '完整最终提示词：', literal(item.finalPrompt));
  if (plan.questions?.length) lines.push('', '## 待确认问题', '', ...plan.questions.map(question => `- ${label(question)}`));
  if (plan.validationErrors?.length) lines.push('', '## 待完善项', '', ...plan.validationErrors.map(error => `- ${error.itemIndex === null ? '文档' : `第 ${error.itemIndex + 1} 条`} ${label(error.field)}：${label(error.message)}`));
  return `${lines.join('\n')}\n`;
}

module.exports = { parsePlanReply, validatePlan, buildFinalPrompt, stripCommonPrefix, planChecksum, planToMarkdown };
