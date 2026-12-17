'use strict';

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const crypto = require('node:crypto');
const { TextDecoder } = require('node:util');
const { validatePlan, planChecksum } = require('./plan.cjs');
const { validateProviderBaseUrl } = require('./network.cjs');
const { FIELDS: MATERIAL_FIELDS } = require('./material-batches.cjs');
const { checkRefinementRelations } = require('./refinement-backup.cjs');
const { checkBranchBackup } = require('./studio-branch.cjs');
const validPrompt = value => typeof value === 'string' && Boolean(value.trim()) && value.length <= 32000;

const FORMAT = 'imagine-workbench-backup';
const VERSION = 1;
// Table order follows the store. Backups from before batch creation lack the
// OPTIONAL tables; those restore as empty, while unknown names are rejected.
const TABLES = ['providers', 'models', 'conversations', 'messages', 'tasks', 'assets', 'projects', 'planVersions', 'batchRuns', 'batchOutputs', 'documents'];
const OPTIONAL_TABLES = new Set(['projects', 'planVersions', 'batchRuns', 'batchOutputs', 'documents']);
const RUN_STATUSES = ['running', 'pausing', 'paused', 'completed', 'cancelled'];
const SAVE_STATUSES = ['pending', 'saving', 'saved', 'failed', 'skipped'];
const { normalizeProtocol, modelProtocol, validateModelProtocol, validateReasoningEffort, imageQualities, isImageSize } = require('./protocols.cjs');
const requestProtocol = (model, provider) => model.protocol && model.protocol !== 'openai' ? modelProtocol(model) : provider.protocol;
const MAX_IMAGE = 20 * 1024 * 1024;
const MAX_CREDENTIAL = 32 * 1024;
const MAX_MANIFEST = 8 * 1024 * 1024;
const MAX_DATA = 64 * 1024 * 1024;
const MAX_RECORD = 8 * 1024 * 1024;
const MAX_ENTRIES = 100000;
const MAX_RECORDS = 200000;
const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const HASH = /^[a-f0-9]{64}$/;
const IMAGE_NAME = /^[a-zA-Z0-9_-]{1,128}\.(png|jpg|webp)$/;
const CREDENTIAL_NAME = /^[a-zA-Z0-9_-]{1,128}\.enc$/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])\./i;
const SECRET_FIELDS = new Set(['apikey', 'authorization', 'password', 'secretkey', 'clientsecret', 'accesstoken', 'refreshtoken', 'privatekey', 'encryptionkey', 'credentials', 'outputauthorizationid', 'authorizationid']);
const own = (object, key) => Object.hasOwn(object, key);

function fail(message, code = 'INVALID_BACKUP') {
  throw Object.assign(new Error(message), { safe: true, code });
}
function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value));
}
function keys(value, allowed, required = allowed) {
  if (!object(value) || Object.keys(value).some(key => !allowed.includes(key)) || required.some(key => !own(value, key))) {
    fail('备份元数据结构无效。');
  }
}
function checkId(value) {
  if (typeof value !== 'string' || !ID.test(value)) fail('备份记录 ID 无效。');
}
function checkName(value, pattern) {
  if (typeof value !== 'string' || !pattern.test(value) || RESERVED.test(value)) fail('备份文件名或路径无效。');
  return value;
}
function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') ||
      (process.platform === 'win32' && (value.startsWith('\\\\') || value.slice(2).includes(':')))) {
    fail('备份目录必须是普通本地绝对路径。');
  }
  return path.resolve(value);
}
function samePath(first, second) {
  const normalize = value => process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
  return normalize(first) === normalize(second);
}
function inside(parent, child) {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}
function disjoint(value, live) {
  if ([live.assets, live.credentials].some(directory => inside(directory, value) || inside(value, directory))) {
    fail('备份目录不能与当前图片或凭证目录重叠。');
  }
}
async function statOrNull(file) {
  try { return await fsp.lstat(file); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
// Check every ancestor: a safe basename alone does not exclude a junction or
// symlink in a parent directory. No recursive mkdir follows caller input.
async function directory(directoryPath, optional = false) {
  const current = await statOrNull(directoryPath);
  if (!current) {
    if (!optional) fail('备份所需目录不存在。');
    await directory(path.dirname(directoryPath));
    return false;
  }
  if (current.isSymbolicLink() || !current.isDirectory() || !samePath(await fsp.realpath(directoryPath), directoryPath)) {
    fail('备份路径不能包含符号链接、junction 或异常目录。');
  }
  const parent = path.dirname(directoryPath);
  if (parent !== directoryPath) await directory(parent);
  return true;
}
async function livePaths(store, restoring = false) {
  if (!store || typeof store.exportData !== 'function' || (restoring && typeof store.replaceData !== 'function')) {
    fail('存储缺少同步备份快照接口。', 'BACKUP_STORE_UNAVAILABLE');
  }
  const root = absolute(store.directory);
  const assets = absolute(store.assetsDirectory);
  const credentials = path.join(root, 'credentials');
  if (!inside(root, assets) || assets === root || inside(assets, credentials) || inside(credentials, assets)) {
    fail('当前存储目录结构无效。');
  }
  await directory(root);
  await directory(assets);
  const hasCredentials = await directory(credentials, true);
  return { root, assets, credentials, hasCredentials };
}
function checkTree(value) {
  const pending = [{ value, depth: 0 }];
  let nodes = 0;
  while (pending.length) {
    const { value: item, depth } = pending.pop();
    if (++nodes > 1000000 || depth > 64) fail('备份记录结构超过安全上限。');
    if (item === null || typeof item === 'string' || typeof item === 'boolean') continue;
    if (typeof item === 'number' && Number.isFinite(item)) continue;
    if (!Array.isArray(item) && !object(item)) fail('备份包含无效 JSON 值。');
    for (const [key, child] of Object.entries(item)) {
      if (['__proto__', 'prototype', 'constructor'].includes(key) || SECRET_FIELDS.has(key.replace(/[_-]/g, '').toLowerCase())) {
        fail('备份数据库不能包含敏感字段。');
      }
      if (key === 'baseUrl') {
        if (typeof child !== 'string' || child.length > 2048) fail('备份供应商地址无效。');
        try { validateProviderBaseUrl(item, true); } catch { fail('备份供应商地址必须是公开 HTTPS 或明确标记的本机服务基础地址。'); }
      }
      pending.push({ value: child, depth: depth + 1 });
    }
  }
}
function optionalType(record, key, type, max = 2000000) {
  if (!own(record, key)) return;
  if (typeof record[key] !== type || (type === 'string' && record[key].length > max)) fail('备份记录字段类型无效。');
}
function idArray(value) {
  if (!Array.isArray(value) || value.length > MAX_ENTRIES) fail('备份记录数组无效。');
  const seen = new Set();
  for (const item of value) {
    checkId(item);
    if (seen.has(item)) fail('备份包含重复记录引用。');
    seen.add(item);
  }
}
function checkMaterials(record) {
  if (own(record, 'materials')) {
    if (!Array.isArray(record.materials) || record.materials.length > 200 || !Number.isSafeInteger(record.materialsRevision) || record.materialsRevision < 0 || record.materialsConfirmedRevision !== null && record.materialsConfirmedRevision !== record.materialsRevision) fail('备份素材清单修订无效。');
    const ids = new Set();
    for (const row of record.materials) {
      if (!object(row)) fail('备份素材项格式无效。');
      checkId(row.id); if (ids.has(row.id)) fail('备份素材 ID 重复。'); ids.add(row.id);
      if (typeof row.name !== 'string' || !row.name.trim() || row.name.length > 200 || typeof row.description !== 'string' || row.description.length > 4000 || typeof row.group !== 'string' || row.group.length > 200 || typeof row.selected !== 'boolean') fail('备份素材字段无效。');
      idArray(row.sourceAssetIds); if (row.sourceAssetIds.length > 12) fail('备份素材来源截图数量无效。');
    }
  }
}
function checkRecord(record, table) {
  if (!object(record)) fail('备份记录必须是对象。');
  checkId(record.id);
  for (const key of ['providerId', 'modelBindingId', 'conversationId', 'taskId', 'refinementTaskId', 'requestId', 'userMessageId', 'assistantMessageId', 'materialBatchId', 'requestedMaterialBatchId', 'functionBatchId']) {
    if (own(record, key) && record[key] !== null) checkId(record[key]);
  }
  for (const key of ['name', 'title', 'modelId', 'upstreamModel', 'content', 'error', 'prompt', 'protocol', 'status', 'createdAt', 'updatedAt']) optionalType(record, key, 'string');
  for (const key of ['createdAt', 'updatedAt']) {
    if (record[key] && !Number.isFinite(Date.parse(record[key]))) fail('备份记录时间无效。');
  }
  for (const key of ['enabled', 'favorite', 'stream', 'streamUsage', 'referenceImages', 'vision']) optionalType(record, key, 'boolean');
  // These fields existed before the optional model additions and are read without
  // fallbacks by service.state(), conversation opening, and task reuse.
  if (table === 'conversations' && (typeof record.updatedAt !== 'string' || !record.updatedAt)) fail('备份会话缺少更新时间。');
  if (table === 'tasks' && !object(record.snapshot)) fail('备份任务缺少历史快照。');
  if (table === 'tasks' && ['queued', 'running'].includes(record.status)) checkId(record.assistantMessageId);
  for (const key of ['assetIds', 'referenceAssetIds']) if (own(record, key)) idArray(record[key]);
  if (own(record, 'documentIds')) { idArray(record.documentIds); if (record.documentIds.length > 6) fail('备份单条消息文档数量无效。'); }
  if (own(record, 'snapshot')) {
    if (!object(record.snapshot)) fail('历史快照结构无效。');
    for (const key of ['providerName', 'modelName', 'modelId', 'prompt']) optionalType(record.snapshot, key, 'string');
    if (own(record.snapshot, 'reasoningEfforts')) fail('历史快照不能包含模型思考程度列表。');
    if (own(record.snapshot, 'reasoningEffort')) validateReasoningEffort(record.snapshot);
    if (own(record.snapshot, 'params') && !object(record.snapshot.params)) fail('历史快照参数无效。');
    if (own(record.snapshot, 'documentIds')) idArray(record.snapshot.documentIds);
    if (own(record.snapshot, 'referenceAssetIds')) idArray(record.snapshot.referenceAssetIds);
    if (own(record.snapshot, 'analysisAssetIds')) { idArray(record.snapshot.analysisAssetIds); if (record.snapshot.analysisAssetIds.length > 48) fail('备份对话截图数量无效。'); }
    for (const key of ['providerId', 'modelBindingId']) if (own(record.snapshot, key)) checkId(record.snapshot[key]);
    if (own(record.snapshot, 'kind') && !['chat', 'image'].includes(record.snapshot.kind)) fail('历史快照类型无效。');
  }
  if (table === 'providers') {
    optionalType(record, 'localOnly', 'boolean');
    if (record.localOnly && !record.baseUrl) fail('备份本机服务缺少地址。');
    if (record.protocol) normalizeProtocol(record.protocol);
  }
  if (table === 'models') {
    if (record.protocol && record.kind) validateModelProtocol(record.protocol, record.kind);
    if (own(record, 'reasoningEffort') || own(record, 'reasoningEfforts')) validateReasoningEffort(record);
    if (own(record, 'maxOutputTokens') && (!Number.isSafeInteger(record.maxOutputTokens) || record.maxOutputTokens < 1 || record.maxOutputTokens > 1048576)) fail('备份模型输出上限无效。');
    if (own(record, 'kind') && !['chat', 'image'].includes(record.kind)) fail('备份模型类型无效。');
    if (own(record, 'sizes') && (!Array.isArray(record.sizes) || record.sizes.length > 20 || record.sizes.some(size => !isImageSize(size, modelProtocol(record))))) fail('备份模型图片尺寸无效。');
    if (own(record, 'maxImages') && (!Number.isInteger(record.maxImages) || record.maxImages < 1 || record.maxImages > (modelProtocol(record) === 'gemini' ? 1 : 10))) fail('备份模型图片数量无效。');
    if (own(record, 'qualities')) {
      const qualities = record.qualities;
      if (!Array.isArray(qualities) || qualities.length > imageQualities(modelProtocol(record)).length ||
          qualities.some(quality => typeof quality !== 'string' || !imageQualities(modelProtocol(record)).includes(quality)) ||
          new Set(qualities).size !== qualities.length) fail('备份模型画质列表无效。');
    }
  }
  if (table === 'messages' && own(record, 'role') && !['user', 'assistant', 'system'].includes(record.role)) fail('备份消息角色无效。');
  if (table === 'documents') {
    if (typeof record.fileName !== 'string' || !record.fileName.trim() || record.fileName.length > 255 || /[\\/\x00-\x1f]/.test(record.fileName)
        || !['txt', 'md', 'docx', 'pdf'].includes(record.format) || !Number.isSafeInteger(record.bytes) || record.bytes < 1 || record.bytes > 10 * 1024 * 1024
        || typeof record.text !== 'string' || !record.text.trim() || record.text.length > 100000 || record.charCount !== record.text.length) fail('备份文档内容或元数据无效。');
  }
  if (table === 'assets') {
    checkName(record.fileName, IMAGE_NAME);
    const mime = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp' }[path.extname(record.fileName).slice(1)];
    if (own(record, 'mimeType') && record.mimeType !== mime) fail('图片扩展名与元数据不符。');
    if (own(record, 'bytes') && (!Number.isSafeInteger(record.bytes) || record.bytes < 12 || record.bytes > MAX_IMAGE)) fail('图片大小元数据无效或超过 20 MB。');
    if (own(record, 'sha256') && (typeof record.sha256 !== 'string' || !HASH.test(record.sha256))) fail('图片校验元数据无效。');
  }
  // Minimal shape checks for the batch creation tables: only the fields later
  // tasks read without a fallback are required here. Status strings are fixed
  // contracts shared with core/service.cjs recovery.
  if (table === 'projects') {
    if (typeof record.name !== 'string') fail('备份项目缺少名称。');
    if (typeof record.updatedAt !== 'string' || !record.updatedAt) fail('备份项目缺少更新时间。');
    checkMaterials(record);
  }
  if (table === 'planVersions') {
    if (own(record, 'materialsRevision') && (!Number.isSafeInteger(record.materialsRevision) || record.materialsRevision < 0)) fail('备份文档素材修订无效。');
    checkId(record.projectId);
    if (!Number.isInteger(record.version) || record.version < 1) fail('备份计划版本号无效。');
    if (!Array.isArray(record.items)) fail('备份计划条目无效。');
  }
  if (table === 'batchRuns') {
    checkId(record.projectId);
    if (!Number.isInteger(record.planVersion) || record.planVersion < 1) fail('备份批次计划版本号无效。');
    if (typeof record.status !== 'string' || !RUN_STATUSES.includes(record.status)) fail('备份批次状态无效。');
  }
  if (table === 'batchOutputs') {
    checkId(record.runId);
    if (typeof record.itemId !== 'string' || !record.itemId) fail('备份批次输出条目无效。');
    if (typeof record.saveStatus !== 'string' || !SAVE_STATUSES.includes(record.saveStatus)) fail('备份批次输出保存状态无效。');
  }
  if (Buffer.byteLength(JSON.stringify(record)) > MAX_RECORD) fail('备份单条记录超过 8 MB 上限。');
}
// A current instruction and a later redraw both point to immutable evidence,
// not to whichever prompt happens to be displayed at restore time.
function checkPromptSource(maps, project, batchId, version, itemId, prompt, source) {
  const inScope = record => record?.projectId === project.id && (record.materialBatchId || project.materialBatches?.[0]?.id) === batchId;
  if (own(source, 'sourceRunId')) {
    checkId(source.sourceRunId);
    const run = maps.batchRuns.get(source.sourceRunId);
    if (!inScope(run) || run.planVersionId !== version.id || run.manualPromptEdit !== true ||
        !Array.isArray(run.items) || !run.items.some(row => row.itemId === itemId && row.finalPrompt === prompt)) fail('备份手动指令覆盖与已审阅的请求不匹配。');
    return;
  }
  checkId(source.sourceTaskId);
  const task = maps.tasks.get(source.sourceTaskId), details = task?.snapshot?.refinement;
  const message = task?.assistantMessageId && maps.messages.get(task.assistantMessageId), suggestion = message?.refinement;
  if (!inScope(task) || task.purpose !== 'material-refine' || task.status !== 'succeeded' || task.itemId !== itemId || details?.versionId !== version.id ||
      details?.itemId !== itemId || !message || message.taskId !== task.id || message.role !== 'assistant' || message.status !== 'succeeded' ||
      suggestion?.versionId !== version.id || suggestion?.itemId !== itemId || suggestion?.finalPrompt !== prompt) fail('备份素材批次指令覆盖修改建议关联无效。');
}
function checkMaterialBatchRelations(maps) {
  const required = (table, id) => { checkId(id); const row = maps[table].get(id); if (!row) fail('备份素材批次关联不存在。'); return row; };
  const batchOf = (record, project) => {
    if (!project.materialBatches) {
      if (record.materialBatchId || record.functionBatchId) fail('备份记录引用了不存在的素材批次。');
      return null;
    }
    const batchId = record.materialBatchId || project.materialBatches[0].id;
    const batch = project.materialBatches.find(row => row.id === batchId);
    if (!batch) fail('备份素材批次不属于此项目。');
    if (record.functionBatchId != null && (!project.functionBatches || record.functionBatchId !== batch.functionBatchId)) fail('备份功能批次归属不一致。');
    return batch;
  };
  const sameBatch = (record, other, project) => {
    if (batchOf(record, project)?.id !== batchOf(other, project)?.id) fail('备份记录素材批次关联不一致。');
  };
  const listIds = new Set();
  const allIds = new Set(), requests = new Set(), functionRequests = new Set();
  for (const project of maps.projects.values()) {
    if (!own(project, 'materialBatches')) {
      if (project.activeBatchId || project.resultSelections || project.outputChoices || own(project, 'functionBatches') || own(project, 'activeFunctionBatchId')) fail('备份项目缺少素材批次。');
      continue;
    }
    if (!Array.isArray(project.materialBatches) || !project.materialBatches.length || project.materialBatches.length > MAX_ENTRIES) fail('备份素材批次列表无效。');
    const owners = new Map();
    if (own(project, 'functionBatches')) {
      if (!Array.isArray(project.functionBatches) || !project.functionBatches.length || project.functionBatches.length > MAX_ENTRIES) fail('备份功能批次列表无效。');
      const functionNumbers = new Map();
      for (const owner of project.functionBatches) {
        if (!object(owner)) fail('备份功能批次格式无效。');
        checkId(owner.id); checkId(owner.activeMaterialBatchId);
        const deleted = owner.deleted === true || Boolean(owner.deletedAt), activeNumber = functionNumbers.get(owner.number) === true;
        if (allIds.has(owner.id) || owners.has(owner.id) || !Number.isSafeInteger(owner.number) || owner.number < 1 || !deleted && activeNumber) fail('备份功能批次标识或编号重复无效。');
        if (typeof owner.name !== 'string' || !owner.name.trim() || owner.name.length > 100 || !Number.isFinite(Date.parse(owner.createdAt))) fail('备份功能批次名称或时间无效。');
        if (owner.deleted !== undefined && typeof owner.deleted !== 'boolean' || (owner.deleted || owner.deletedAt) && !Number.isFinite(Date.parse(owner.deletedAt))) fail('备份功能批次删除状态无效。');
        if (owner.requestId !== undefined) { checkId(owner.requestId); if (functionRequests.has(owner.requestId)) fail('备份功能批次请求标识重复。'); functionRequests.add(owner.requestId); }
        owners.set(owner.id, owner); allIds.add(owner.id); functionNumbers.set(owner.number, activeNumber || !deleted);
      }
      if (!owners.has(project.activeFunctionBatchId) || owners.get(project.activeFunctionBatchId).deleted) fail('备份当前功能批次不存在。');
    } else if (own(project, 'activeFunctionBatchId')) fail('备份当前功能批次不存在。');
    const activeNumbers = new Map();
    for (const batch of project.materialBatches) {
      if (!object(batch)) fail('备份素材批次格式无效。');
      checkId(batch.id);
      const numberKey = owners.size ? `${batch.functionBatchId}:${batch.number}` : batch.number, deleted = batch.deleted === true || Boolean(batch.deletedAt);
      if (owners.size && !owners.has(batch.functionBatchId) || !owners.size && batch.functionBatchId) fail('备份素材清单功能批次归属无效。');
      if (batch.deleted !== undefined && typeof batch.deleted !== 'boolean' || (batch.deleted || batch.deletedAt) && !Number.isFinite(Date.parse(batch.deletedAt))) fail('备份素材清单删除状态无效。');
      if (allIds.has(batch.id) || !Number.isSafeInteger(batch.number) || batch.number < 1 || !deleted && activeNumbers.get(numberKey) === true) fail('备份素材批次标识或编号重复无效。');
      allIds.add(batch.id); activeNumbers.set(numberKey, activeNumbers.get(numberKey) === true || !deleted);
      if (typeof batch.name !== 'string' || !batch.name.trim() || batch.name.length > 100 || !Number.isFinite(Date.parse(batch.createdAt))) fail('备份素材批次名称或时间无效。');
      if (batch.requestId !== undefined) { checkId(batch.requestId); if (requests.has(batch.requestId)) fail('备份素材批次请求标识重复。'); requests.add(batch.requestId); }
      if (!Array.isArray(batch.materials)) fail('备份素材清单缺失。');
      checkMaterials(batch);
      if (own(batch, 'materialLists') || own(batch, 'activeMaterialListId')) {
        if (!Array.isArray(batch.materialLists) || batch.materialLists.length > MAX_ENTRIES) fail('备份素材清单历史无效。');
        const listNumbers = new Set();
        for (const list of batch.materialLists) {
          if (!object(list)) fail('备份素材清单版本格式无效。');
          checkId(list.id);
          if (listIds.has(list.id) || !Number.isSafeInteger(list.number) || list.number < 1 || listNumbers.has(list.number) || listNumbers.size === 0 && list.number !== 1) fail('备份素材清单标识或编号重复无效。');
          listIds.add(list.id); listNumbers.add(list.number);
          if (typeof list.createdAt !== 'string' || !Number.isFinite(Date.parse(list.createdAt)) || !Array.isArray(list.materials)) fail('备份素材清单版本字段无效。');
          checkMaterials({ materials: list.materials, materialsRevision: 0, materialsConfirmedRevision: null });
          if (list.sourceTaskId !== null) {
            const source = required('tasks', list.sourceTaskId);
            if (source.projectId !== project.id || batchOf(source, project)?.id !== batch.id) fail('备份素材清单来源任务不属于此批次。');
          }
        }
        const activeList = batch.materialLists.find(list => list.id === batch.activeMaterialListId);
        if (batch.materialLists.length ? !activeList || JSON.stringify(activeList.materials) !== JSON.stringify(batch.materials)
          : batch.activeMaterialListId !== null || batch.materials.length) fail('备份素材清单当前版本投影不一致。');
        const selectedCount = batch.materials.filter(row => row.selected).length || null;
        if (batch.materialLists.length && batch.expectedCount !== selectedCount) fail('备份素材清单选择数量与预期数量不一致。');
      }
      if (!(batch.expectedCount === null || Number.isInteger(batch.expectedCount) && batch.expectedCount >= 1 && batch.expectedCount <= 200) || typeof batch.summary !== 'string') fail('备份素材批次数量或摘要无效。');
      idArray(batch.referenceAssetIds);
      if (batch.referenceAssetIds.length > 4 || !Array.isArray(batch.sourceSnapshot)) fail('备份素材批次来源无效。');
      for (const message of batch.sourceSnapshot) {
        if (!object(message) || !['user', 'assistant', 'system'].includes(message.role) || typeof message.content !== 'string') fail('备份素材批次来源快照无效。');
        for (const key of ['assetIds', 'documentIds']) if (own(message, key)) idArray(message[key]);
      }
      for (const field of ['draftVersionId', 'confirmedVersionId']) if (batch[field] !== null) {
        const version = required('planVersions', batch[field]);
        if (version.projectId !== project.id || batchOf(version, project).id !== batch.id || field === 'confirmedVersionId' && !version.confirmedAt) fail('备份素材批次文档关联无效。');
      }
      if (batch.candidate !== null) {
        if (!object(batch.candidate)) fail('备份素材批次候选格式无效。');
        const task = required('tasks', batch.candidate.taskId);
        if (task.projectId !== project.id || batchOf(task, project).id !== batch.id) fail('备份素材批次候选任务关联无效。');
        if (batch.candidate.appliedVersionId) {
          const version = required('planVersions', batch.candidate.appliedVersionId);
          if (version.projectId !== project.id || batchOf(version, project).id !== batch.id) fail('备份素材批次候选文档关联无效。');
        }
      }
      if (own(batch, 'instructionOverrides')) {
        if (!Array.isArray(batch.instructionOverrides) || batch.instructionOverrides.length > MAX_ENTRIES) fail('备份素材批次指令覆盖列表无效。');
        const overrideKeys = new Set();
        for (const override of batch.instructionOverrides) {
          keys(override, ['versionId', 'itemId', 'finalPrompt', object(override) && own(override, 'sourceRunId') ? 'sourceRunId' : 'sourceTaskId', 'updatedAt']);
          checkId(override.versionId); checkId(override.itemId);
          if (!validPrompt(override.finalPrompt) || typeof override.updatedAt !== 'string' || !Number.isFinite(Date.parse(override.updatedAt))) fail('备份素材批次指令覆盖字段无效。');
          const key = `${override.versionId}\0${override.itemId}`;
          if (overrideKeys.has(key)) fail('备份素材批次指令覆盖重复。');
          overrideKeys.add(key);
          const version = required('planVersions', override.versionId);
          if (version.projectId !== project.id || batchOf(version, project)?.id !== batch.id || !version.items.some(item => item.itemId === override.itemId)) fail('备份素材批次指令覆盖文档或条目关联无效。');
          checkPromptSource(maps, project, batch.id, version, override.itemId, override.finalPrompt, override);
        }
      }
      if (!object(batch.resultSelections) || !object(batch.outputChoices)) fail('备份素材批次结果选择格式无效。');
      for (const [outputId, action] of Object.entries(batch.outputChoices)) {
        const output = required('batchOutputs', outputId);
        if (!['adopt', 'keep'].includes(action) || output.projectId !== project.id || batchOf(output, project).id !== batch.id || output.generationStatus !== 'succeeded' || !output.assetId) fail('备份素材批次输出选择无效。');
      }
      if (batch.versionResultSelections !== undefined && !object(batch.versionResultSelections)) fail('备份文档版本结果选择格式无效。');
      const validateSelection = (itemId, selection, version) => {
        checkId(itemId);
        if (!object(selection) || !['generated', 'reuse'].includes(selection.type) || !Number.isFinite(Date.parse(selection.chosenAt))) fail('备份素材批次结果指针无效。');
        const output = required('batchOutputs', selection.outputId), origin = batchOf(output, project);
        if (output.projectId !== project.id || output.generationStatus !== 'succeeded' || !output.assetId) fail('备份素材批次采用结果无效。');
        if (version && !version.items.some(item => item.itemId === itemId)) fail('备份文档版本结果条目无效。');
        if (selection.type === 'generated') {
          if (origin.id !== batch.id || output.itemId !== itemId || batch.outputChoices[output.id] !== 'adopt') fail('备份素材批次当前输出关联无效。');
          if (version && (output.planVersionId || required('batchRuns', output.runId).planVersionId) !== version.id) fail('备份输出不属于所选文档版本。');
        } else {
          if (origin.outputChoices[output.id] !== 'adopt') fail('备份素材复用来源尚未采用。');
          let generated = output; const seen = new Set();
          while (generated.reusedFrom) {
            if (seen.has(generated.id)) fail('备份素材复用来源循环。'); seen.add(generated.id);
            generated = required('batchOutputs', generated.reusedFrom);
          }
          const originRun = required('batchRuns', generated.runId), originItem = originRun.items.find(row => row.itemId === generated.itemId);
          const targetVersions = selection.targetPlanVersionId ? [required('planVersions', selection.targetPlanVersionId)] : [...maps.planVersions.values()].filter(v => Date.parse(v.createdAt) <= Date.parse(selection.chosenAt));
          const target = targetVersions.find(v => v.projectId === project.id && batchOf(v, project).id === batch.id && v.items.some(row => row.itemId === itemId && row.size === originItem?.size));
          if (!target || selection.targetPlanVersionId && selection.targetSize !== originItem?.size || selection.targetSize !== undefined && selection.targetSize !== originItem?.size) fail('备份素材复用接受时的目标尺寸不兼容或关联无效。');
          if (version && (selection.targetPlanVersionId !== version.id || selection.targetSize !== version.items.find(item => item.itemId === itemId)?.size)) fail('备份复用结果的目标文档版本无效。');
        }
      };
      for (const [itemId, selection] of Object.entries(batch.resultSelections)) validateSelection(itemId, selection);
      for (const [versionId, selections] of Object.entries(batch.versionResultSelections || {})) {
        const version = required('planVersions', versionId);
        if (version.projectId !== project.id || batchOf(version, project).id !== batch.id || !object(selections)) fail('备份文档版本结果关联无效。');
        for (const [itemId, selection] of Object.entries(selections)) validateSelection(itemId, selection, version);
      }
    }
    for (const owner of owners.values()) {
      const chosen = project.materialBatches.find(batch => batch.id === owner.activeMaterialBatchId);
      if (!chosen || chosen.functionBatchId !== owner.id || !owner.deleted && chosen.deleted || owner.deleted && project.materialBatches.some(batch => batch.functionBatchId === owner.id && !batch.deleted)) fail('备份功能批次当前清单关联无效。');
      for (const field of ['draftVersionId', 'confirmedVersionId', 'generationVersionId']) if (own(owner, field) && owner[field] !== null) {
        const version = required('planVersions', owner[field]);
        if (version.projectId !== project.id || batchOf(version, project).functionBatchId !== owner.id || version.deletedAt || version.supersededBy || field !== 'draftVersionId' && !version.confirmedAt) fail('备份功能批次文档关联无效。');
      }
    }
    const active = project.materialBatches.find(batch => batch.id === project.activeBatchId);
    if (!active || active.deleted || owners.size && active.functionBatchId !== project.activeFunctionBatchId) fail('备份当前素材批次不存在。');
    if (MATERIAL_FIELDS.some(field => JSON.stringify(project[field]) !== JSON.stringify(active[field]))) fail('备份当前素材批次投影不一致。');
    const activeOwner = owners.get(project.activeFunctionBatchId);
    if (activeOwner && ['draftVersionId', 'confirmedVersionId', 'generationVersionId'].some(field => own(activeOwner, field) && project[field] !== activeOwner[field])) fail('备份当前文档投影不一致。');
  }
  for (const table of ['planVersions', 'batchRuns', 'batchOutputs', 'tasks', 'messages', 'assets']) for (const row of maps[table].values()) {
    const conversation = row.conversationId && maps.conversations.get(row.conversationId);
    const projectId = row.projectId || conversation?.projectId;
    if (!projectId) { if (row.materialBatchId) fail('备份素材批次缺少项目关联。'); continue; }
    const project = required('projects', projectId);
    batchOf(row, project);
    if (row.requestedMaterialBatchId) batchOf({ materialBatchId: row.requestedMaterialBatchId }, project);
    for (const [field, parentTable] of [['runId', 'batchRuns'], ['planVersionId', 'planVersions'], ['taskId', 'tasks']]) {
      // Copy-only outputs refer to the source generation task, possibly from another batch.
      if (row[field] && !(field === 'taskId' && row.reusedFrom)) {
        const parent = required(parentTable, row[field]);
        const parentProject = parent.projectId || maps.conversations.get(parent.conversationId)?.projectId;
        if (parentProject !== projectId) fail('备份素材批次父记录项目关联无效。');
        const originalRun = row.sourceMode === 'original' ? row : row.runId && maps.batchRuns.get(row.runId);
        if (!(field === 'planVersionId' && originalRun?.sourceMode === 'original')) sameBatch(row, parent, project);
      }
    }
    for (const context of [row.snapshot?.planContext, row.snapshot?.projectContext]) if (context?.materialBatchId) sameBatch(row, context, project);
    if (row.reusedFrom) {
      const seen = new Set([row.id]); let output = row;
      while (output.reusedFrom) {
        output = required('batchOutputs', output.reusedFrom);
        if (seen.has(output.id) || output.projectId !== projectId) fail('备份素材输出复用循环或跨项目关联。');
        seen.add(output.id);
      }
    }
  }
}
function checkBatchRelations(tables) {
  const maps = Object.fromEntries(TABLES.map(table => [table, new Map((tables[table] || []).map(row => [row.id, row]))]));
  require('./planning-answers.cjs').checkPlanningBackup(maps);
  const required = (table, id) => { checkId(id); const row = maps[table].get(id); if (!row) fail('备份批量创作记录关联不存在。'); return row; };
  const validHash = value => typeof value === 'string' && HASH.test(value);
  const quantity = value => value === null || Number.isInteger(value) && value >= 1 && value <= 200;
  const optionalId = value => { if (value !== null && value !== undefined) checkId(value); };
  const status = value => ['pending', 'queued', 'running', 'succeeded', 'failed', 'uncertain', 'skipped', 'cancelled'].includes(value);
  for (const project of maps.projects.values()) {
    const conversation = required('conversations', project.conversationId);
    if (conversation.projectId !== project.id || !quantity(project.expectedCount) || typeof project.summary !== 'string' || typeof project.archived !== 'boolean' || !['plan', 'doc', 'run'].includes(project.lastTab)) fail('备份项目字段或对话关联无效。');
    optionalId(project.sourceConversationId); idArray(project.referenceAssetIds);
    if (project.referenceAssetIds.length > 4 || !Array.isArray(project.sourceSnapshot) || project.sourceSnapshot.some(message => !object(message) || !['user', 'assistant', 'system'].includes(message.role) || typeof message.content !== 'string')) fail('备份来源快照或参考图字段无效。');
    if (project.sourceChecksum !== null && !validHash(project.sourceChecksum)) fail('备份来源校验值无效。');
    for (const field of ['draftVersionId', 'confirmedVersionId']) if (project[field] !== null) {
      const version = required('planVersions', project[field]);
      if (version.projectId !== project.id || version.supersededBy || field === 'confirmedVersionId' && !version.confirmedAt) fail('备份项目文档关联无效。');
    }
  }
  const versions = new Map(), planRequests = new Set();
  for (const version of maps.planVersions.values()) {
    required('projects', version.projectId);
    if (version.requestId !== undefined) { checkId(version.requestId); if (planRequests.has(version.requestId)) fail('备份文档请求标识重复。'); planRequests.add(version.requestId); }
    const check = validatePlan(version, { preserveFinalPrompts: true, allowIncomplete: !version.confirmedAt });
    if (version.materialListId != null) {
      checkId(version.materialListId);
      const source = required('projects', version.projectId).materialBatches?.find(row => row.id === version.materialBatchId);
      if (!source?.materialLists?.some(list => list.id === version.materialListId)) fail('备份文档素材清单版本不属于此批次。');
    }
    if (version.schemaVersion !== 1 || check.structuralErrors.length || version.items.some(item => !item.itemId) || !validHash(version.contentChecksum) || planChecksum(version) !== version.contentChecksum || !Array.isArray(version.validationErrors)) fail('备份计划结构或内容校验无效。');
    if (own(version, 'materialSnapshot')) {
      const snapshot = version.materialSnapshot, project = required('projects', version.projectId), source = project.materialBatches?.find(batch => batch.id === version.materialBatchId);
      if (!object(snapshot) || !source || snapshot.materialBatchId !== source.id || snapshot.functionBatchId !== source.functionBatchId || typeof snapshot.name !== 'string' || !snapshot.name.trim() || snapshot.number !== source.number || typeof snapshot.summary !== 'string' || !quantity(snapshot.expectedCount) || !Array.isArray(snapshot.sourceSnapshot)) fail('备份文档素材快照来源无效。');
      checkMaterials(snapshot); idArray(snapshot.referenceAssetIds);
      if (snapshot.referenceAssetIds.length > 4 || snapshot.sourceSnapshot.some(message => !object(message) || !['user', 'assistant', 'system'].includes(message.role) || typeof message.content !== 'string')) fail('备份文档素材快照内容无效。');
      for (const assetId of snapshot.referenceAssetIds) required('assets', assetId);
      if (version.materialsRevision !== undefined && snapshot.materialsRevision !== version.materialsRevision) fail('备份文档素材快照版本无效。');
    }
    const key = `${version.projectId}:${version.version}`, deleted = Boolean(version.deletedAt || version.supersededBy), activeVersion = versions.get(key) === true;
    if (!deleted && activeVersion) fail('备份包含重复文档版本。'); versions.set(key, activeVersion || !deleted);
    if (version.deletedAt !== undefined && (typeof version.deletedAt !== 'string' || !Number.isFinite(Date.parse(version.deletedAt)))) fail('备份计划删除时间无效。');
    if (version.confirmedAt !== null && (typeof version.confirmedAt !== 'string' || !Number.isFinite(Date.parse(version.confirmedAt)))) fail('备份计划确认时间无效。');
    if (version.confirmedAt) { checkId(version.confirmedModelBindingId); if (version.questions.length || !Number.isInteger(version.expectedCount)) fail('备份已确认计划仍有待澄清项。'); }
  }
  const sourceEdges = new Map();
  function originalItem(run, item) {
    if (!object(item.source)) fail('备份原快照重做缺少逐项来源。');
    const source = item.source, output = required('batchOutputs', source.outputId), origin = required('batchRuns', source.runId);
    const original = origin.items.find(row => row.itemId === source.itemId);
    const current = required('batchOutputs', source.currentOutputId);
    let generated = current; const seen = new Set();
    while (generated.reusedFrom) {
      if (seen.has(generated.id)) fail('备份原快照来源循环。'); seen.add(generated.id);
      generated = required('batchOutputs', generated.reusedFrom);
    }
    const version = required('planVersions', source.planVersionId);
    if (origin.id === run.id || generated.id !== output.id || output.reusedFrom || output.runId !== origin.id || output.itemId !== source.itemId ||
        output.materialBatchId !== source.materialBatchId || output.projectId !== run.projectId || current.projectId !== run.projectId ||
        output.generationStatus !== 'succeeded' || current.generationStatus !== 'succeeded' || !original ||
        source.planVersionId !== (original.source?.planVersionId || origin.planVersionId) || source.planVersion !== version.version) fail('备份原快照逐项来源关联无效。');
    const project = required('projects', run.projectId), batch = project.materialBatches?.find(row => row.id === run.materialBatchId);
    if (!batch || !batch.materials.some(row => row.id === item.itemId) && ![...maps.planVersions.values()].some(v => v.projectId === project.id && v.materialBatchId === batch.id && v.items.some(row => row.itemId === item.itemId))) fail('备份原快照目标素材关联无效。');
    const originBatch = project.materialBatches.find(row => row.id === current.materialBatchId);
    if (originBatch?.outputChoices[current.id] !== 'adopt') fail('备份原快照来源从未采用。');
    const configuration = value => [value.providerSnapshot.id, value.providerSnapshot.baseUrl, requestProtocol(value.modelSnapshot, value.providerSnapshot),
      value.providerSnapshot.credentialRevision || null, value.modelBindingId, value.modelSnapshot.modelId, value.quality];
    if (JSON.stringify(configuration(run)) !== JSON.stringify(configuration(origin)) || JSON.stringify(item.referenceHashes) !== JSON.stringify(original.referenceHashes) || item.reusable) fail('备份原快照请求参数不一致。');
    if (JSON.stringify(item.modelSnapshot) !== JSON.stringify(original.modelSnapshot || origin.modelSnapshot)) fail('备份原快照逐项模型能力不一致。');
    if (item.executionKey !== executionKey(run, item)) fail('备份原快照执行校验无效。');
    sourceEdges.set(run.id, [...(sourceEdges.get(run.id) || []), origin.id]);
    return original;
  }
  function executionKey(run, item) {
    return crypto.createHash('sha256').update(JSON.stringify([item.itemId, item.finalPrompt, run.providerSnapshot.id,
      run.providerSnapshot.baseUrl, requestProtocol(run.modelSnapshot, run.providerSnapshot), run.modelBindingId, run.modelSnapshot.modelId, item.size, run.quality || null, item.referenceHashes])).digest('hex');
  }
  for (const run of maps.batchRuns.values()) {
    if (run.sourceMode !== undefined && run.sourceMode !== 'original') fail('备份批次来源模式无效。');
    const project = required('projects', run.projectId), version = required('planVersions', run.planVersionId);
    checkId(run.requestId); checkId(run.modelBindingId);
    if (run.conversationId !== project.conversationId || version.projectId !== project.id || !version.confirmedAt || run.planVersion !== version.version || run.planChecksum !== version.contentChecksum) fail('备份批次版本或项目关联无效。');
    if (!object(run.modelSnapshot) || !object(run.providerSnapshot) || run.modelSnapshot.id !== run.modelBindingId || run.modelSnapshot.providerId !== run.providerSnapshot.id || run.modelSnapshot.kind !== 'image') fail('备份批次模型快照无效。');
    checkId(run.providerSnapshot.id); checkRecord(run.modelSnapshot, 'models'); checkRecord(run.providerSnapshot, 'providers');
    if (!Array.isArray(run.modelSnapshot.sizes) || !run.modelSnapshot.sizes.length || typeof run.modelSnapshot.modelId !== 'string' || typeof run.providerSnapshot.baseUrl !== 'string' || typeof run.projectName !== 'string' || !Number.isInteger(run.batchSize) || run.batchSize < 1 || run.batchSize > 200 || !['batch', 'continuous'].includes(run.mode) || run.quality !== null && !imageQualities(modelProtocol(run.modelSnapshot)).includes(run.quality)) fail('备份批次请求配置无效。');
    if (run.outputDirectory !== null && typeof run.outputDirectory !== 'string' || typeof run.outputNeedsSelection !== 'boolean' || !Array.isArray(run.items) || !run.items.length || run.items.length > 200) fail('备份批次目录或条目无效。');
    if (own(run, 'manualPromptEdit') && (run.manualPromptEdit !== true || !validHash(run.reviewedPreviewKey) || run.refinementTaskId !== undefined || run.sourceMode || run.redoneFrom)) fail('备份手动指令缺少独立的审阅授权。');
    if (own(run, 'manualPromptApproval')) {
      const proof = run.manualPromptApproval;
      keys(proof, ['confirmedListId', 'confirmedRevision', 'alignedBeforeConfirm', 'itemIds']);
      idArray(proof.itemIds);
      const owner = project.materialBatches?.find(batch => batch.id === run.materialBatchId);
      if (!run.manualPromptEdit || !Number.isSafeInteger(proof.confirmedRevision) || proof.confirmedRevision < 0 ||
          typeof proof.alignedBeforeConfirm !== 'boolean' || version.materialListId && version.materialListId !== proof.confirmedListId ||
          proof.confirmedListId !== null && !owner?.materialLists?.some(list => list.id === proof.confirmedListId) ||
          !proof.itemIds.length ||
          proof.itemIds.some(id => !run.items.some(item => item.itemId === id))) fail('备份手动指令清单确认回执无效。');
    }
    let refinementTask = null, refinementSuggestion = null;
    if (run.refinementTaskId !== undefined) {
      refinementTask = required('tasks', run.refinementTaskId);
      const refinementDetails = refinementTask.snapshot?.refinement, refinementMessage = maps.messages.get(refinementTask.assistantMessageId);
      refinementSuggestion = refinementMessage?.refinement;
      if (refinementTask.purpose !== 'material-refine' || refinementTask.status !== 'succeeded' || refinementTask.projectId !== run.projectId || refinementTask.materialBatchId !== run.materialBatchId || refinementDetails?.versionId !== version.id || run.items.length !== 1 || run.items[0].itemId !== refinementDetails.itemId || !refinementSuggestion || !validPrompt(refinementSuggestion.finalPrompt) || refinementSuggestion.itemId !== refinementDetails.itemId || refinementSuggestion.outputId !== refinementDetails.outputId || refinementSuggestion.versionId !== refinementDetails.versionId) fail('备份单图修改生成任务关联无效。');
    }
    const itemIds = new Set(), attempts = new Set(), requests = new Set();
    for (const item of run.items) {
      checkId(item.itemId); checkId(item.attemptId); checkId(item.requestId); optionalId(item.taskId); optionalId(item.outputId);
      const source = run.sourceMode === 'original' ? originalItem(run, item) : version.items.find(row => row.itemId === item.itemId);
      let expectedPrompt = refinementTask ? refinementSuggestion.finalPrompt : source?.finalPrompt;
      if (run.manualPromptEdit) {
        if (item.reusable || !validPrompt(item.finalPrompt) || item.executionKey !== executionKey(run, item)) fail('备份手动指令执行校验无效。');
        expectedPrompt = item.finalPrompt;
      }
      if (own(item, 'promptSource')) {
        if (run.sourceMode || refinementTask || run.manualPromptEdit || !object(item.promptSource)) fail('备份批次提示词来源冲突。');
        keys(item.promptSource, [own(item.promptSource, 'sourceRunId') ? 'sourceRunId' : 'sourceTaskId']);
        checkPromptSource(maps, project, run.materialBatchId, version, item.itemId, item.finalPrompt, item.promptSource);
        expectedPrompt = item.finalPrompt;
      }
      if (!source || item.finalPrompt !== expectedPrompt || item.size !== source.size || item.count !== 1 || JSON.stringify(item.referenceAssetIds) !== JSON.stringify(source.referenceAssetIds) || !status(item.status) || !validHash(item.executionKey) || !Array.isArray(item.referenceHashes) || item.referenceHashes.length !== item.referenceAssetIds.length || item.referenceHashes.some(hash => !validHash(hash))) fail('备份批次条目快照无效。');
      if (itemIds.has(item.itemId) || attempts.has(item.attemptId) || requests.has(item.requestId)) fail('备份批次条目或尝试标识重复。');
      itemIds.add(item.itemId); attempts.add(item.attemptId); requests.add(item.requestId);
      if (item.outputId) { const output = required('batchOutputs', item.outputId); if (output.runId !== run.id || output.itemId !== item.itemId || output.attemptId !== item.attemptId) fail('备份当前输出关联无效。'); }
      if (item.taskId) required('tasks', item.taskId);
    }
  }
  const checked = new Set(), visiting = new Set();
  function checkSources(runId) {
    if (visiting.has(runId)) fail('备份原快照来源循环。');
    if (checked.has(runId)) return;
    visiting.add(runId);
    for (const sourceId of sourceEdges.get(runId) || []) checkSources(sourceId);
    visiting.delete(runId); checked.add(runId);
  }
  for (const runId of sourceEdges.keys()) checkSources(runId);
  for (const output of maps.batchOutputs.values()) {
    const run = required('batchRuns', output.runId);
    checkId(output.itemId); checkId(output.attemptId); checkId(output.requestId); optionalId(output.taskId); optionalId(output.assetId);
    if (output.projectId !== run.projectId || output.planVersionId !== run.planVersionId || !run.items.some(item => item.itemId === output.itemId) || !status(output.generationStatus) || !validHash(output.executionKey)) fail('备份输出项目、版本或状态无效。');
    for (const field of ['plannedPath', 'actualPath', 'saveError']) if (output[field] !== null && typeof output[field] !== 'string') fail('备份输出路径或错误无效。');
    if (output.outputDirectory !== undefined && output.outputDirectory !== null && (typeof output.outputDirectory !== 'string' || !path.isAbsolute(output.outputDirectory))) fail('备份输出原始目录无效。');
    if (output.actualPath && output.outputDirectory) {
      const relative = path.relative(output.outputDirectory, output.actualPath);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) fail('备份输出路径不在原始目录内。');
    }
    if (output.saveHistory !== undefined && (!Array.isArray(output.saveHistory) || output.saveHistory.some(entry => entry === null || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.actualPath !== 'string' || typeof entry.outputDirectory !== 'string' || !validHash(entry.sha256)))) fail('备份输出保存历史无效。');
    if (output.saveStatus === 'saved' && (!output.actualPath || !output.assetId || output.generationStatus !== 'succeeded')) fail('备份已保存输出缺少真实素材记录。');
    // Assets and reference images can legitimately be deleted from the gallery;
    // their historical IDs remain, while restore never grants external write access.
    if (output.taskId) {
      const task = required('tasks', output.taskId);
      if (!output.reusedFrom && (task.runId !== run.id || task.itemId !== output.itemId || task.attemptId !== output.attemptId || task.requestId !== output.requestId)) fail('备份输出任务关联无效。');
    }
    if (output.reusedFrom) { const source = required('batchOutputs', output.reusedFrom); if (source.assetId !== output.assetId || source.executionKey !== output.executionKey || source.generationStatus !== 'succeeded') fail('备份复用来源无效。'); }
  }
}
function checkSnapshot(snapshot) {
  keys(snapshot, ['tables', 'settings']);
  // No key outside TABLES; every pre-batch table must be present.
  keys(snapshot.tables, TABLES, TABLES.filter(table => !OPTIONAL_TABLES.has(table)));
  checkTree(snapshot);
  let count = 0;
  const assetNames = new Set();
  for (const table of TABLES) {
    // A pre-batch backup omits the new tables; they restore as empty.
    const rows = OPTIONAL_TABLES.has(table) && !Object.hasOwn(snapshot.tables, table) ? [] : snapshot.tables[table];
    if (!Array.isArray(rows) || rows.length > MAX_ENTRIES) fail('备份数据表无效或记录过多。');
    const ids = new Set();
    for (const row of rows) {
      checkRecord(row, table);
      if (ids.has(row.id)) fail('备份包含重复记录 ID。');
      ids.add(row.id);
      if (table === 'assets') {
        const name = row.fileName.toLowerCase();
        if (assetNames.has(name)) fail('备份包含重复图片文件名。');
        assetNames.add(name);
      }
    }
    count += rows.length;
  }
  if (!Array.isArray(snapshot.settings) || snapshot.settings.length > 10000 || count + snapshot.settings.length > MAX_RECORDS) fail('备份记录总数超过上限。');
  const settings = new Set();
  for (const setting of snapshot.settings) {
    keys(setting, ['id', 'value']);
    checkId(setting.id);
    if (SECRET_FIELDS.has(setting.id.replace(/[_-]/g, '').toLowerCase())) fail('备份设置不能包含敏感凭证。');
    if (settings.has(setting.id)) fail('备份包含重复设置。');
    settings.add(setting.id);
    if (Buffer.byteLength(JSON.stringify(setting)) > MAX_RECORD) fail('备份单条设置超过 8 MB 上限。');
  }
  const documentIds = new Set((snapshot.tables.documents || []).map(document => document.id));
  for (const row of [...snapshot.tables.messages, ...snapshot.tables.tasks]) {
    for (const documentId of [...(row.documentIds || []), ...(row.snapshot?.documentIds || [])]) {
      if (!documentIds.has(documentId)) fail('备份引用的文档不存在。');
    }
  }
  checkBatchRelations(snapshot.tables);
  const maps = Object.fromEntries(TABLES.map(table => [table, new Map((snapshot.tables[table] || []).map(row => [row.id, row]))]));
  checkMaterialBatchRelations(maps);
  checkRefinementRelations(maps, { fail, checkId, object });
  checkBranchBackup(maps, fail);
  if (Buffer.byteLength(JSON.stringify(snapshot)) > MAX_DATA) fail('备份数据库超过 64 MB 上限。');
}
// JSON.parse silently accepts duplicate object keys. Check lexical object keys
// before parsing; JSON.parse remains the authority for the JSON grammar.
function parseJson(buffer) {
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer); }
  catch { fail('备份 JSON 不是有效 UTF-8。'); }
  const stack = [];
  try {
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (char === '"') {
        const start = index;
        let escaped = false;
        while (++index < text.length) {
          if (escaped) { escaped = false; continue; }
          if (text[index] === '\\') { escaped = true; continue; }
          if (text[index] === '"') break;
        }
        const frame = stack[stack.length - 1];
        if (frame?.keys && frame.expectKey) {
          const key = JSON.parse(text.slice(start, index + 1));
          if (frame.keys.has(key)) fail('备份 JSON 包含重复字段。');
          frame.keys.add(key);
          frame.expectKey = false;
        }
      } else if (char === '{' || char === '[') {
        stack.push(char === '{' ? { keys: new Set(), expectKey: true } : {});
        if (stack.length > 64) fail('备份 JSON 嵌套超过上限。');
      } else if (char === '}' || char === ']') stack.pop();
      else if (char === ',' && stack[stack.length - 1]?.keys) stack[stack.length - 1].expectKey = true;
    }
    return JSON.parse(text);
  } catch (error) {
    if (error.safe) throw error;
    fail('备份 JSON 格式无效。');
  }
}
function regular(stat, max) {
  if (stat.isSymbolicLink() || !stat.isFile() || stat.nlink !== 1 || stat.size < 1 || stat.size > max) {
    fail('备份文件异常、为空或超过大小上限。');
  }
}
function sameFile(first, second) { return first.dev === second.dev && first.ino === second.ino; }
function imageHeader(head, fileName) {
  const extension = path.extname(fileName);
  const valid = head.length >= 12 && (
    (extension === '.png' && head.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (extension === '.jpg' && head[0] === 255 && head[1] === 216 && head[2] === 255) ||
    (extension === '.webp' && head.toString('ascii', 0, 4) === 'RIFF' && head.toString('ascii', 8, 12) === 'WEBP')
  );
  if (!valid) fail('备份图片格式与扩展名不符。');
}
// One 64 KiB chunk per file, with backpressure and partial-write handling.
// Only bounded JSON uses collect; ciphertext is never decrypted.
async function streamFile(file, { max, destination, expected, image = false, collect = false }) {
  await directory(path.dirname(file));
  const before = await fsp.lstat(file);
  regular(before, max);
  if (!samePath(await fsp.realpath(file), file)) fail('备份文件不能是链接或路径别名。');
  let input;
  let output;
  try {
    input = await fsp.open(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const opened = await input.stat();
    regular(opened, max);
    if (!sameFile(before, opened)) fail('备份输入文件在读取前发生变化。');
    if (destination) output = await fsp.open(destination, 'wx', 0o600);
    const hash = crypto.createHash('sha256');
    const chunks = [];
    let bytes = 0;
    let head = Buffer.alloc(0);
    for await (const chunk of input.createReadStream({ highWaterMark: 64 * 1024, autoClose: false })) {
      bytes += chunk.length;
      if (bytes > max) fail('备份文件读取超过大小上限。');
      if (image && head.length < 12) head = Buffer.concat([head, chunk.subarray(0, 12 - head.length)]);
      hash.update(chunk);
      if (collect) chunks.push(chunk);
      if (output) {
        let offset = 0;
        while (offset < chunk.length) {
          const result = await output.write(chunk, offset, chunk.length - offset);
          if (!result.bytesWritten) fail('备份文件写入失败。');
          offset += result.bytesWritten;
        }
      }
    }
    const after = await input.stat();
    const current = await fsp.lstat(file);
    regular(current, max);
    if (!sameFile(opened, current) || bytes !== opened.size || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs) {
      fail('备份输入文件在读取期间发生变化。');
    }
    const sha256 = hash.digest('hex');
    if (expected && (expected.bytes !== bytes || expected.sha256 !== sha256)) fail('备份 SHA256 或文件大小校验失败。');
    if (image) imageHeader(head, path.basename(file));
    if (output) await output.sync();
    return { bytes, sha256, ...(collect ? { buffer: Buffer.concat(chunks, bytes) } : {}) };
  } finally {
    await input?.close();
    await output?.close();
  }
}
async function writeJson(file, value, max) {
  const bytes = Buffer.from(JSON.stringify(value));
  if (bytes.length > max) fail('备份 JSON 超过大小上限。');
  const handle = await fsp.open(file, 'wx', 0o600);
  try { await handle.writeFile(bytes); await handle.sync(); }
  finally { await handle.close(); }
  return { fileName: path.basename(file), bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex') };
}
async function entries(directoryPath, pattern, optional = false) {
  if (!await directory(directoryPath, optional)) return [];
  const result = [];
  const seen = new Set();
  const handle = await fsp.opendir(directoryPath);
  for await (const entry of handle) {
    if (result.length >= MAX_ENTRIES) fail('备份目录文件数量超过上限。');
    checkName(entry.name, pattern);
    if (!entry.isFile() || entry.isSymbolicLink() || seen.has(entry.name.toLowerCase())) fail('备份包含异常文件或重复文件名。');
    seen.add(entry.name.toLowerCase());
    result.push(entry.name);
  }
  return result.sort();
}
function descriptor(entry, max, missingAllowed = false) {
  if (missingAllowed && entry?.status === 'missing') {
    keys(entry, ['fileName', 'status']);
    return;
  }
  keys(entry, missingAllowed ? ['fileName', 'status', 'bytes', 'sha256'] : ['fileName', 'bytes', 'sha256']);
  if ((missingAllowed && entry.status !== 'present') || !Number.isSafeInteger(entry.bytes) || entry.bytes < 1 || entry.bytes > max || !HASH.test(entry.sha256)) {
    fail('备份文件清单大小或校验值无效。');
  }
}
function metadataMatches(snapshot, assetEntries) {
  const byName = new Map(assetEntries.map(entry => [entry.fileName, entry]));
  for (const asset of snapshot.tables.assets) {
    const entry = byName.get(asset.fileName);
    if (!entry) fail('备份未列出记录引用的图片。');
    if (entry.status === 'present' && ((own(asset, 'bytes') && asset.bytes !== entry.bytes) || (own(asset, 'sha256') && asset.sha256 !== entry.sha256))) {
      fail('图片清单与资产元数据不一致。');
    }
  }
  const referenced = new Set(snapshot.tables.assets.map(asset => asset.fileName));
  if (assetEntries.some(entry => entry.status === 'missing' && !referenced.has(entry.fileName))) fail('备份包含无来源的缺失图片记录。');
}
async function validateBackup(source) {
  await directory(source);
  const rootEntries = await fsp.readdir(source, { withFileTypes: true });
  const wanted = ['manifest.json', 'data.json', 'assets', 'credentials'];
  if (rootEntries.length !== wanted.length || rootEntries.some(entry => !wanted.includes(entry.name) || entry.isSymbolicLink() || (['assets', 'credentials'].includes(entry.name) ? !entry.isDirectory() : !entry.isFile()))) {
    fail('备份根目录包含未声明文件或缺少必要文件。');
  }
  const manifestFile = await streamFile(path.join(source, 'manifest.json'), { max: MAX_MANIFEST, collect: true });
  const manifest = parseJson(manifestFile.buffer);
  keys(manifest, ['format', 'version', 'createdAt', 'data', 'assets', 'credentials']);
  if (manifest.format !== FORMAT || manifest.version !== VERSION || typeof manifest.createdAt !== 'string' || manifest.createdAt.length > 64 || !Number.isFinite(Date.parse(manifest.createdAt))) fail('不支持此备份格式或版本。');
  descriptor(manifest.data, MAX_DATA);
  if (manifest.data.fileName !== 'data.json') fail('备份数据库文件名无效。');
  const data = await streamFile(path.join(source, 'data.json'), { max: MAX_DATA, expected: manifest.data, collect: true });
  const snapshot = parseJson(data.buffer);
  checkSnapshot(snapshot);
  for (const [kind, pattern, max] of [['assets', IMAGE_NAME, MAX_IMAGE], ['credentials', CREDENTIAL_NAME, MAX_CREDENTIAL]]) {
    const list = manifest[kind];
    if (!Array.isArray(list) || list.length > MAX_ENTRIES) fail('备份文件清单无效或过大。');
    const seen = new Set();
    const present = new Set();
    for (const entry of list) {
      checkName(entry?.fileName, pattern);
      descriptor(entry, max, kind === 'assets');
      const folded = entry.fileName.toLowerCase();
      if (seen.has(folded)) fail('备份文件清单包含重复项。');
      seen.add(folded);
      if (entry.status !== 'missing') present.add(entry.fileName);
    }
    const actual = await entries(path.join(source, kind), pattern);
    if (actual.length !== present.size || actual.some(file => !present.has(file))) fail('备份文件清单与实际文件不一致。');
    for (const entry of list) {
      if (entry.status === 'missing') continue;
      await streamFile(path.join(source, kind, entry.fileName), { max, expected: entry, image: kind === 'assets' });
    }
  }
  metadataMatches(snapshot, manifest.assets);
  return { snapshot, manifest };
}
async function removeOwned(directoryPath, identity) {
  const current = await statOrNull(directoryPath);
  if (!current) return;
  if (current.isSymbolicLink() || !current.isDirectory() || !sameFile(current, identity)) fail('备份临时目录身份发生变化，已停止清理。', 'BACKUP_CLEANUP_FAILED');
  await fsp.rm(directoryPath, { recursive: true, force: true });
}

async function createBackup({ store, destination } = {}) {
  let owned;
  let target;
  try {
    const live = await livePaths(store);
    target = absolute(destination);
    disjoint(target, live);
    await directory(path.dirname(target));
    // mkdir, not exists+mkdir: even a racing existing directory is never owned.
    await fsp.mkdir(target, { mode: 0o700 });
    owned = await fsp.lstat(target);
    const snapshot = store.exportData();
    checkSnapshot(snapshot);
    await fsp.mkdir(path.join(target, 'assets'), { mode: 0o700 });
    await fsp.mkdir(path.join(target, 'credentials'), { mode: 0o700 });
    const data = await writeJson(path.join(target, 'data.json'), snapshot, MAX_DATA);
    const assets = [];
    const assetFiles = await entries(live.assets, IMAGE_NAME);
    const fileSet = new Set(assetFiles);
    const names = new Map(assetFiles.map(file => [file.toLowerCase(), file]));
    for (const asset of snapshot.tables.assets) {
      if (names.has(asset.fileName.toLowerCase()) && !fileSet.has(asset.fileName)) fail('资产元数据与磁盘文件名大小写不一致。');
      if (!fileSet.has(asset.fileName)) assets.push({ fileName: asset.fileName, status: 'missing' });
    }
    for (const fileName of assetFiles) {
      const result = await streamFile(path.join(live.assets, fileName), { max: MAX_IMAGE, destination: path.join(target, 'assets', fileName), image: true });
      assets.push({ fileName, status: 'present', ...result });
    }
    assets.sort((a, b) => a.fileName.localeCompare(b.fileName));
    metadataMatches(snapshot, assets);
    const credentials = [];
    for (const fileName of await entries(live.credentials, CREDENTIAL_NAME, true)) {
      const result = await streamFile(path.join(live.credentials, fileName), { max: MAX_CREDENTIAL, destination: path.join(target, 'credentials', fileName) });
      credentials.push({ fileName, ...result });
    }
    await writeJson(path.join(target, 'manifest.json'), { format: FORMAT, version: VERSION, createdAt: new Date().toISOString(), data, assets, credentials }, MAX_MANIFEST);
    const missingAssets = assets.filter(entry => entry.status === 'missing').map(entry => entry.fileName);
    return { saved: true, directory: target, complete: missingAssets.length === 0, missingAssets };
  } catch (error) {
    if (owned) {
      try { await removeOwned(target, owned); }
      catch { fail('备份失败，无法清理本次创建的目标目录。', 'BACKUP_CLEANUP_FAILED'); }
    }
    if (error.safe) throw error;
    fail(error.code === 'EEXIST' ? '备份目标已经存在，请选择新的目录。' : '无法创建备份，请检查目录和可用空间。', 'BACKUP_CREATE_FAILED');
  }
}

async function restoreBackup({ store, source } = {}) {
  let stage;
  let stageIdentity;
  let recoveryDirectory;
  const journal = [];
  let committed = false;
  try {
    const live = await livePaths(store, true);
    const origin = absolute(source);
    disjoint(origin, live);
    // Every source file is read and checked before stage/recovery/live writes.
    const { snapshot, manifest } = await validateBackup(origin);
    stage = path.join(live.root, `.backup-stage-${crypto.randomUUID()}`);
    await fsp.mkdir(stage, { mode: 0o700 });
    stageIdentity = await fsp.lstat(stage);
    for (const kind of ['assets', 'credentials']) {
      await fsp.mkdir(path.join(stage, kind), { mode: 0o700 });
      for (const entry of manifest[kind]) {
        if (entry.status === 'missing') continue;
        // Recheck while copying so changed source files cannot bypass validation.
        await streamFile(path.join(origin, kind, entry.fileName), { max: kind === 'assets' ? MAX_IMAGE : MAX_CREDENTIAL,
          expected: entry, image: kind === 'assets', destination: path.join(stage, kind, entry.fileName) });
      }
    }
    const recovery = path.join(live.root, `recovery-${crypto.randomUUID()}`);
    await createBackup({ store, destination: recovery });
    recoveryDirectory = recovery;
    for (const [kind, current, exists] of [['assets', live.assets, true], ['credentials', live.credentials, live.hasCredentials]]) {
      const previous = path.join(stage, `previous-${kind}`);
      if (exists) {
        await fsp.rename(current, previous);
        journal.push({ from: previous, to: current });
      }
      const prepared = path.join(stage, kind);
      await fsp.rename(prepared, current);
      journal.push({ from: current, to: prepared });
    }
    // This is the final fallible state mutation. The store contract guarantees
    // a synchronous, single-transaction replace, including rollback on error.
    // A restored loopback address may point at a different machine/service.
    // Preserve history and encrypted files, but never import permission to use it.
    for (const provider of snapshot.tables.providers) {
      if (provider.localOnly === true) {
        provider.enabled = false;
        provider.localAuthorizationRequired = true;
      }
    }
    store.replaceData(snapshot);
    committed = true;
  } catch (error) {
    const failures = [];
    for (const undo of journal.reverse()) {
      try { await fsp.rename(undo.from, undo.to); }
      catch (rollbackError) { failures.push(rollbackError); }
    }
    if (stageIdentity && failures.length === 0) {
      try { await removeOwned(stage, stageIdentity); } catch (cleanupError) { failures.push(cleanupError); }
    }
    const result = Object.assign(new Error(failures.length
      ? '恢复未完成，回滚或清理受阻；请保留自动恢复点和暂存目录后重试。'
      : '恢复未完成，原有数据已保留。'), {
      safe: true, code: failures.length ? 'BACKUP_ROLLBACK_FAILED' : 'BACKUP_RESTORE_FAILED',
      ...(recoveryDirectory ? { recoveryDirectory } : {}),
      ...(failures.length && stage ? { stageDirectory: stage } : {}),
    });
    // Validation errors have useful, safe diagnostics and no live side effects.
    if (!recoveryDirectory && !failures.length && error.safe) throw error;
    throw result;
  }
  if (committed && stageIdentity) {
    // A cleanup failure after commit must not report a failed restore: both live
    // generations already agree. The recovery folder remains independently usable.
    try { await removeOwned(stage, stageIdentity); } catch { /* Retain stage on disk. */ }
  }
  return { restored: true, recoveryDirectory };
}

module.exports = { createBackup, restoreBackup };
