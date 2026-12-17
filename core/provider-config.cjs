'use strict';
const crypto = require('node:crypto');
const { validateProviderBaseUrl } = require('./network.cjs');
const { normalizeProtocol, modelProtocol, validateModelProtocol, validateReasoningEffort, imageOptions, imageQualities, isImageSize } = require('./protocols.cjs');
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const fail = (message, code) => { throw Object.assign(new Error(message), { safe: true, ...(code ? { code } : {}) }); };
function text(value, label, max) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) fail(`${label}不能为空、包含控制字符或超过 ${max} 个字符。`);
  return value.trim();
}
function identifier(value) { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) fail('配置 ID 无效。'); return value; }
function baseUrl(value, localOnly, allowLocalProviders) {
  try { return validateProviderBaseUrl({ baseUrl: text(value, 'API 地址', 2048), localOnly }, allowLocalProviders); }
  catch (error) {
    if (localOnly && error.safe) throw error;
    fail('API 地址必须是公开 HTTPS 基础地址。如需本机 HTTP，请确认本机服务选项；禁止凭证、查询参数或内部网络地址。');
  }
}
function keyInput(value) {
  if (value === undefined || value === '') return null;
  if (typeof value !== 'string' || !value.trim() || value.length > 8192 || /[\r\n]/.test(value)) fail('API 密钥格式无效。');
  return value.trim();
}
function createProviderConfig({ store, vault, adapter, changed, apiKeyFor, allowLocalProviders = false }) {
  const get = (table, value) => { const record = store.get(table, identifier(value)); if (!record) fail('配置已不存在，请刷新后重试。'); return record; };
  const safeProvider = provider => ({ ...provider, protocol: normalizeProtocol(provider.protocol), hasKey: !provider.localAuthorizationRequired && vault.has(provider.id) });
  function confirmTarget(old, target, input, key) {
    if (old && !key && vault.has(old.id) && new URL(old.baseUrl).origin !== new URL(target).origin && input.credentialTargetConfirmed !== new URL(target).origin) {
      fail(`将向 ${new URL(target).origin} 发送已保存的密钥，请确认此站点可信。`, 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED');
    }
  }
  function draftProvider(input, requireName = true) {
    const old = input.id ? store.get('providers', identifier(input.id)) : null;
    const localOnly = input.localOnly === true;
    const key = keyInput(input.apiKey), target = baseUrl(input.baseUrl, localOnly, allowLocalProviders);
    // An origin confirmation for HTTPS is NOT permission to transfer a key
    // across trust modes, between local services, or from a restored backup.
    if (!key && (localOnly || old?.localOnly) &&
        (!old || old.localOnly !== localOnly || old.baseUrl !== target || old.localAuthorizationRequired || !vault.has(old.id))) {
      fail('请核对本机服务地址，并重新填写目标服务的专用密钥。不会沿用其他地址或备份中的密钥。', 'LOCAL_KEY_REQUIRED');
    }
    if (!old && !key && input.id && vault.has(input.id)) fail('请重新填写目标供应商的密钥。', 'MISSING_API_KEY');
    confirmTarget(old, target, input, key);
    const provider = { id: old?.id || input.id || uid(), name: requireName ? text(input.name, '供应商名称', 80) : old?.name || '未保存供应商', baseUrl: target,
      ...(localOnly ? { localOnly: true } : {}), protocol: normalizeProtocol(input.protocol ?? old?.protocol), enabled: input.enabled !== false,
      credentialRevision: key ? uid() : old?.credentialRevision || null, createdAt: old?.createdAt || now(), updatedAt: now() };
    return { old, provider, key };
  }
  function modelRecord(input, provider) {
    const modelId = input.id ? identifier(input.id) : uid(), old = store.get('models', modelId);
    if (old && old.providerId !== provider.id || input.providerId && input.providerId !== provider.id) fail('模型的供应商归属不能更改，请新建模型配置。');
    if (!['chat', 'image'].includes(input.kind)) fail('请选择文字对话或图片生成能力。');
    // Old model edits retain the old protocol; only new drafts inherit a provider default.
    let selected = input.protocol ?? (old ? modelProtocol(old) : provider.protocol);
    if (!old && input.protocol === undefined && input.kind === 'image' && ['openai', 'openai-chat', 'openai-responses'].includes(selected)) selected = 'openai-images';
    const protocol = validateModelProtocol(selected, input.kind), options = imageOptions(protocol);
    const sizes = input.kind === 'image' ? (input.sizes ?? options.sizes) : [];
    if (!Array.isArray(sizes) || sizes.length > 20 || sizes.some(size => !isImageSize(size, protocol)) || input.kind === 'image' && !sizes.length) fail(protocol === 'gemini' ? '请选择有效图片比例，如 1:1、16:9 或 auto。' : '尺寸请使用 1024x1024 格式或 auto，至少配置一种尺寸。');
    const maxImages = input.kind === 'image' ? (input.maxImages ?? 1) : 1;
    if (!Number.isInteger(maxImages) || maxImages < 1 || maxImages > options.maxImages) fail(`单次张数上限应为 1 至 ${options.maxImages}。`);
    const qualities = input.kind === 'image' ? (input.qualities ?? old?.qualities ?? []) : [], allowed = imageQualities(protocol);
    if (!Array.isArray(qualities) || qualities.length > allowed.length || qualities.some(q => !allowed.includes(q))) fail(`画质列表只能使用 ${allowed.join('、')}。`);
    const maxOutputTokens = input.maxOutputTokens ?? old?.maxOutputTokens ?? 4096;
    if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 1048576) fail('输出 token 上限应为 1 至 1048576 的整数。');
    const upstream = text(input.modelId, '上游模型 ID', 200);
    // Retain a level for partial edits of this binding, never for a new target.
    const sameTarget = old && old.kind === input.kind && old.modelId === upstream && modelProtocol(old) === protocol;
    const effort = input.reasoningEffort === undefined && sameTarget ? old.reasoningEffort : input.reasoningEffort;
    const reasoningEfforts = input.reasoningEfforts === undefined && sameTarget ? old.reasoningEfforts : input.reasoningEfforts;
    const reasoningEffort = validateReasoningEffort({ kind: input.kind, protocol, modelId: upstream, reasoningEffort: effort, reasoningEfforts });
    return { id: modelId, providerId: provider.id, name: text(input.name, '模型显示名称', 80), modelId: upstream, kind: input.kind, protocol,
      ...(reasoningEfforts !== undefined ? { reasoningEfforts: [...reasoningEfforts] } : {}),
      ...(reasoningEffort ? { reasoningEffort } : {}),
      stream: input.kind === 'chat' && input.stream !== false, streamUsage: input.kind === 'chat' && input.streamUsage === true,
      vision: input.kind === 'chat' && (input.vision ?? old?.vision) === true, ...(input.kind === 'chat' ? { maxOutputTokens } : {}),
      qualities: [...new Set(qualities)], referenceImages: input.kind === 'image' && input.referenceImages === true, sizes: [...new Set(sizes)], maxImages,
      enabled: input.enabled !== false, createdAt: old?.createdAt || now(), updatedAt: now() };
  }
  function withKey(provider, key, operation) {
    if (!key) return operation();
    const providerId = provider.id, localAddress = provider.localOnly ? provider.baseUrl : undefined;
    if (!vault.available()) fail('系统安全存储不可用，无法保存 API 密钥。');
    if (vault.withKeyUpdate) return vault.withKeyUpdate(providerId, key, operation, localAddress);
    // Injectable vaults can supply the same transaction hook; preserve their old value on failure.
    const old = store.get('providers', providerId), previousAddress = old?.localOnly ? old.baseUrl : undefined;
    const previous = vault.has(providerId) ? vault.get(providerId, previousAddress) : null;
    try { vault.set(providerId, key, localAddress); return operation(); }
    catch (error) { if (previous === null) vault.delete(providerId); else vault.set(providerId, previous, previousAddress); throw error; }
  }
  function persist(input, bundle) {
    const { provider, key } = draftProvider(input);
    const existing = store.list('models').filter(m => m.providerId === provider.id);
    const rows = bundle ? input.models ?? [] : [], removals = bundle ? input.removedModelIds ?? [] : [];
    if (!Array.isArray(rows) || rows.length > 1000 || !Array.isArray(removals) || removals.length > 1000 || new Set(removals).size !== removals.length) fail('模型配置列表无效或超过 1000 项。');
    for (const removeId of removals) if (get('models', removeId).providerId !== provider.id) fail('移除的模型不属于此供应商。');
    const models = rows.map(row => { if (!row || typeof row !== 'object') fail('模型配置无效。'); if (row.id && !store.get('models', identifier(row.id))) fail('模型已不存在，请刷新后重试。'); return modelRecord(row, provider); });
    if (new Set(models.map(m => m.id)).size !== models.length || models.some(m => removals.includes(m.id))) fail('模型配置重复或同时被保存和移除。');
    const identityOf = row => JSON.stringify([row.modelId, row.kind, modelProtocol(row)]);
    const originalIdentities = new Map(existing.map(row => [row.id, identityOf(row)]));
    const savedIds = new Set(models.map(row => row.id)), identities = new Map();
    for (const row of existing.filter(m => !removals.includes(m.id) && !savedIds.has(m.id)).concat(models)) {
      const identity = identityOf(row), group = identities.get(identity) || [];
      group.push(row); identities.set(identity, group);
    }
    for (const [identity, group] of identities) {
      if (group.length > 1 && group.some(row => originalIdentities.get(row.id) !== identity)) fail('相同模型、用途和协议的配置重复，请编辑已添加的模型。');
    }
    withKey(provider, key, () => store.transaction(() => {
      store.put('providers', provider);
      for (const old of existing) if (!old.protocol || old.protocol === 'openai') store.put('models', { ...old, protocol: modelProtocol(old) });
      for (const removeId of removals) store.delete('models', removeId);
      for (const model of models) store.put('models', model);
    }));
    changed(); return safeProvider(provider);
  }
  async function discover(input) {
    const { provider, key } = draftProvider(input, false);
    const apiKey = key || apiKeyFor(provider.id);
    try {
      const result = await adapter.testConnection({ provider, apiKey });
      if (!Array.isArray(result.models)) fail('模型列表接口未返回可识别的列表，仍可手动添加模型。');
      const seen = new Set(), models = [];
      for (const entry of result.models.slice(0, 1000)) {
        const row = typeof entry === 'string' ? { modelId: entry, name: entry } : entry;
        if (!row || typeof row.modelId !== 'string' || !row.modelId.trim() || row.modelId.length > 200 || /[\x00-\x1f]/.test(row.modelId) || row.modelId.includes(apiKey) || seen.has(row.modelId)) continue;
        seen.add(row.modelId);
        const name = String(row.name || row.modelId).split(apiKey).join('[密钥已隐藏]').replace(/[\x00-\x1f]/g, '').slice(0, 80);
        const protocol = row.protocol ? normalizeProtocol(row.protocol) : provider.protocol;
        models.push({ modelId: row.modelId, name, protocol, ...(['chat', 'image'].includes(row.kind) ? { kind: row.kind } : {}), ...(row.suggested ? { suggested: true } : {}) });
      }
      return { models, message: '模型列表获取成功；这不代表具体模型已经通过调用验证。', truncated: Boolean(result.truncated || result.models.length > 1000) };
    } catch (error) {
      if (error.safe === true && !String(error.message).includes(apiKey)) throw error;
      fail('模型列表获取失败，请检查地址、网络、密钥和接口权限；仍可手动添加模型。');
    }
  }
  return { saveProvider: input => persist(input, false), saveBundle: input => persist(input, true), discover,
    saveModel(input) { const model = modelRecord(input, get('providers', input.providerId)); store.put('models', model); changed(); return model; } };
}
module.exports = { createProviderConfig };
