'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const { validatePlan, planChecksum, planToMarkdown } = require('./plan.cjs');
const { revisionMatches, assertCurrentPromptRows, savePromptApproval } = require('./refinement-confirmation.cjs');
const { checkOutputDirectory, saveBatchAsset, writeRunDocuments } = require('./output.cjs');
const ACTIVE = new Set(['queued', 'running']);
const RUNNING = new Set(['running', 'pausing']);
const { modelProtocol, imageQualities } = require('./protocols.cjs');
const requestProtocol = (model, provider) => model.protocol && model.protocol !== 'openai' ? modelProtocol(model) : provider.protocol;
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = message => { throw Object.assign(new Error(message), { safe: true }); };
const checkId = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) fail('批次记录 ID 无效。'); return value; };

function createBatch({ store, native, materials, submit, cancelTask, changed, track, assetPath, apiKeyFor, isClosed, resolveRefinementPrompt, confirmRefinementForRun }) {
  // Capabilities never enter the database, task snapshots, or exported manifests.
  const authorizations = new Map();
  const locks = new Map();
  const starting = new Map();
  const safety = { dataDirectory: store.directory, assetsDirectory: store.assetsDirectory };
  const get = (table, id) => { const value = store.get(table, checkId(id)); if (!value) fail('批次关联记录不存在。'); return value; };
  const putRun = run => { const value = store.put('batchRuns', { ...run, updatedAt: now() }); changed(); return value; };
  const outputs = runId => store.list('batchOutputs').filter(output => output.runId === runId);
  const view = runId => ({ ...get('batchRuns', runId), outputs: outputs(runId) });
  function serial(runId, operation) {
    const previous = locks.get(runId) || Promise.resolve();
    const promise = previous.catch(() => {}).then(operation);
    locks.set(runId, promise);
    const monitored = promise.finally(() => { if (locks.get(runId) === promise) locks.delete(runId); });
    return track(monitored);
  }
  function busy(projectId, exceptId, materialBatchId) {
    const project = materials.scoped(projectId, materialBatchId, true);
    return store.list('batchRuns').some(run => materials.sameFunction(project, run) && run.id !== exceptId && RUNNING.has(run.status)) ||
      store.list('tasks').some(task => materials.sameFunction(project, task) && (!exceptId || task.runId !== exceptId) && ACTIVE.has(task.status));
  }
  function assertResolved(projectId, materialBatchId, itemIds) {
    if (store.list('batchOutputs').some(output => output.projectId === projectId && output.materialBatchId === materialBatchId &&
        itemIds.includes(output.itemId) && output.generationStatus === 'uncertain' && !output.resolution)) fail('所选素材有待核对请求，请先明确处理状态不明的结果。');
  }
  // Renderer request IDs are transient. Check persisted work after idempotency
  // and all asynchronous preparation, before any new run or prompt is saved.
  function assertNoPausedOverlap(project, next) {
    const paid = new Set(next.items.filter(item => !item.reusable).map(item => item.itemId));
    if (!paid.size) return;
    const paused = store.list('batchRuns').filter(run => run.status === 'paused' && run.projectId === project.id &&
      run.materialBatchId === next.materialBatchId && materials.sameFunction(project, run) &&
      run.items?.some(item => item.status === 'pending') &&
      run.items.some(item => item.status !== 'skipped' && paid.has(item.itemId)));
    if (!paused.length) return;
    // An in-place edit changes the physical version ID. Follow only reciprocal
    // links in the same list; unrelated documents may reuse ordinals and IDs.
    let version = get('planVersions', next.planVersionId);
    const ids = new Set([version.id]);
    while (version.supersedes && !ids.has(version.supersedes)) {
      const prior = store.get('planVersions', version.supersedes);
      if (!prior || prior.deletedAt || prior.supersededBy !== version.id || prior.projectId !== project.id ||
          prior.materialBatchId !== next.materialBatchId || prior.materialListId !== version.materialListId ||
          prior.version !== version.version || !materials.sameFunction(project, prior)) break;
      ids.add(prior.id);
      version = prior;
    }
    if (paused.some(run => ids.has(run.planVersionId))) {
      fail('所选素材与已暂停的任务重叠，请在「执行历史」中继续或处理原任务。未新建任务。');
    }
  }
  function refinementOverride(input, project, version) {
    if (input.refinementTaskId === undefined) return null;
    const taskId = checkId(input.refinementTaskId);
    if (!Array.isArray(input.itemIds) || input.itemIds.length !== 1 || !Array.isArray(input.forceItemIds) || input.forceItemIds.length !== 1 || input.forceItemIds[0] !== input.itemIds[0]) fail('修改建议只能用于重新生成对应的单张图片。');
    const itemId = checkId(input.itemIds[0]);
    if (typeof resolveRefinementPrompt !== 'function') fail('当前无法校验修改建议，请重新打开修改面板。');
    const suggestion = resolveRefinementPrompt({ projectId: project.id, materialBatchId: project.materialBatchId, taskId, versionId: version.id, itemId });
    if (!suggestion || suggestion.itemId !== itemId || typeof suggestion.finalPrompt !== 'string' || !suggestion.finalPrompt.trim() || suggestion.finalPrompt.length > 32000) fail('修改建议与所选图片不匹配，请重新讨论。');
    return { taskId, itemId, finalPrompt: suggestion.finalPrompt, confirmed: suggestion.confirmed === true };
  }
  function manualEdits(input, reviewed, version, effectiveItems, force) {
    if (input.manualPrompts === undefined) return null;
    if (!reviewed || !version.confirmedAt || input.versionId !== version.id || input.materialBatchId !== version.materialBatchId || input.refinementTaskId !== undefined ||
        !Array.isArray(input.manualPrompts) || input.manualPrompts.length !== input.itemIds.length || force.size !== input.itemIds.length) {
      fail('手动修改必须先审阅当前已确认文档和精确的重绘范围。');
    }
    const edits = new Map();
    for (const row of input.manualPrompts) {
      if (!row || !force.has(row.itemId) || edits.has(row.itemId) || typeof row.finalPrompt !== 'string' ||
          !row.finalPrompt.trim() || row.finalPrompt.length > 32000) fail('手动修改的图片范围或提示词无效。');
      if (effectiveItems.find(item => item.itemId === row.itemId)?.finalPrompt !== row.basePrompt) fail('当前提示词已变化，请重新打开修改面板。');
      edits.set(row.itemId, row.finalPrompt);
    }
    return edits;
  }
  function assetDigest(assetId) {
    const asset = get('assets', assetId);
    let bytes;
    try {
      const file = assetPath(asset), stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 20 * 1024 * 1024) fail('素材文件无效。');
      bytes = fs.readFileSync(file);
      if (!asset.sha256 || hash(bytes) !== asset.sha256) fail('素材内容校验失败。');
    } catch { fail('参考图或结果素材已丢失或内容变化，请重新导入。'); }
    return asset.sha256;
  }
  function executionKey(item, model, provider, quality, referenceHashes) {
    return hash(JSON.stringify([item.itemId, item.finalPrompt, provider.id, provider.baseUrl, requestProtocol(model, provider),
      model.id, model.modelId, item.size, quality || null, referenceHashes]));
  }
  async function authorize(directory, authorizationId) {
    if (!directory || !authorizationId || !native.validateOutputDirectory || !await native.validateOutputDirectory({ directory, authorizationId })) fail('输出目录需要通过系统选择器重新选择授权。');
    return checkOutputDirectory(directory, safety);
  }
  async function bind(run, input = {}) {
    const old = authorizations.get(run.id);
    const directory = input.outputDirectory ?? old?.directory ?? run.outputDirectory;
    const authorizationId = input.outputAuthorizationId ?? old?.authorizationId;
    const canonical = await authorize(directory, authorizationId);
    materials.scoped(run.projectId, run.materialBatchId, true);
    authorizations.set(run.id, { directory, authorizationId });
    return putRun({ ...get('batchRuns', run.id), outputDirectory: canonical, outputNeedsSelection: false });
  }
  async function validateRunDirectory(run) {
    const capability = authorizations.get(run.id);
    try { await authorize(capability?.directory ?? run.outputDirectory, capability?.authorizationId); }
    catch (error) { putRun({ ...get('batchRuns', run.id), outputNeedsSelection: true, status: run.status === 'cancelled' ? 'cancelled' : 'paused', pauseReason: 'output-authorization' }); throw error; }
  }
  async function prepare(input, reviewed = false) {
    const selected = materials.scoped(input.projectId, input.materialBatchId, true);
    if (selected.archived) fail('请先恢复已归档项目。');
    const emptySelection = p => p.activeMaterialListId && !p.materials?.some(row => row.selected !== false);
    // An explicitly confirmed single redraw is independent of the planning
    // checkboxes. Never fall back to a previous handoff or a broader batch.
    const explicitRedraw = reviewed && input.refinementTaskId && input.versionId && input.materialBatchId;
    if (emptySelection(selected) && !explicitRedraw) fail('本轮没有要制作的素材，不能回退到旧指令生成。');
    const versionId = input.versionId || selected.generationVersionId;
    if (!versionId) fail('请先确认并发送图片指令文档。');
    const version = get('planVersions', versionId);
    if (!materials.sameFunction(selected, version)) fail('文档版本不属于此功能批次。');
    const project = materials.scoped(selected.id, version.materialBatchId, true);
    if (version.supersededBy) fail('图片指令文档已更新，请重新准备图片生成。');
    if (version.deletedAt) fail('图片指令文档已删除。');
    if (!reviewed && input.versionMode !== 'selected' && versionId !== selected.generationVersionId) fail('请先确认并发送所选文档，再启动图片生成。');
    if (version.projectId !== project.id || (!reviewed && !version.confirmedAt) || planChecksum(version) !== version.contentChecksum) fail('请选择本项目内容完整的文档版本。');
    if (reviewed && (!version.confirmedAt && project.draftVersionId !== version.id ||
        !input.refinementTaskId && version.materialListId && Number.isInteger(version.materialsRevision) && !revisionMatches(project, version, materials, store) ||
        version.materialListId && project.activeMaterialListId !== version.materialListId)) fail('当前指令版本或图片模型已变化，或本轮没有要制作的素材。');
    if (input.manualPrompts !== undefined && input.refinementTaskId !== undefined) fail('手动修改与 AI 建议只能分别审阅，不能同时提交。');
    const override = refinementOverride(input, project, version);
    if ((emptySelection(selected) || emptySelection(project)) &&
        !(explicitRedraw && input.materialBatchId === project.materialBatchId && override?.confirmed)) {
      fail('本轮没有要制作的素材，不能回退到旧指令生成。请先确认这张图的新指令。');
    }
    const model = input.modelBindingId && store.get('models', checkId(input.modelBindingId));
    const provider = model && store.get('providers', checkId(model.providerId));
    if (!model?.enabled || !provider?.enabled || model.kind !== 'image') fail('请选择启用的图片模型和供应商。');
    if (busy(project.id, null, project.materialBatchId)) fail('项目已有活动批次或请求，请先暂停并等待当前请求结束。');
    const assets = store.list('assets');
    const checks = reviewed ? assets : assets.map(asset => ({ ...asset, missing: !fs.existsSync(assetPath(asset)) }));
    const check = validatePlan(version, { model, assets: checks, expectedCount: version.expectedCount, preserveFinalPrompts: true });
    if (reviewed && (!Array.isArray(input.itemIds) || !input.itemIds.length)) fail('请先明确本次范围，再审阅生成预览。');
    const errors = reviewed ? check.errors.filter(error => check.structuralErrors.includes(error) || error.itemIndex === null ||
      !['size', 'referenceAssetIds'].includes(error.field) || input.itemIds.includes(version.items[error.itemIndex]?.itemId)) : check.errors;
    if (errors.length) fail(errors.map(error => error.message).join('\n'));
    if (reviewed && version.items.some(item => (item.referenceAssetIds || []).some(id => !assets.some(asset => asset.id === id)))) fail('文档中存在无法关联的参考素材。');
    const quality = input.quality || null;
    if (quality && (!imageQualities(modelProtocol(model)).includes(quality) || (model.qualities?.length && !model.qualities.includes(quality)))) fail('所选画质不在模型配置的范围中。');
    const batchSize = input.batchSize ?? 4, mode = input.mode ?? 'batch';
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 200 || !['batch', 'continuous'].includes(mode)) fail('批次大小或运行模式无效。');
    for (const field of ['itemIds', 'forceItemIds']) if (input[field] !== undefined && (!Array.isArray(input[field]) || new Set(input[field]).size !== input[field].length || input[field].some(id => !version.items.some(item => item.itemId === id)))) fail('选择的图片条目无效。');
    if (reviewed && input.forceItemIds?.some(itemId => !input.itemIds.includes(itemId))) fail('强制重绘不能扩大已审阅的范围。');
    const effectiveItems = materials.effectiveItems(project, version);
    const force = new Set(input.forceItemIds || []);
    const edits = manualEdits(input, reviewed, version, effectiveItems, force);
    if (edits) assertCurrentPromptRows(project, version, [...edits.keys()], store, fail);
    const items = effectiveItems.map(item => {
      const prompt = edits?.get(item.itemId) ?? (override?.itemId === item.itemId ? override.finalPrompt : undefined);
      const executionItem = prompt === undefined ? item : { ...item, finalPrompt: prompt };
      // Pin the origin of an inherited prompt: later edits may replace the live override.
      const inherited = prompt === undefined && materials.instructionOverride(project, version.id, item.itemId);
      const promptSource = inherited && (inherited.sourceTaskId ? { sourceTaskId: inherited.sourceTaskId } : { sourceRunId: inherited.sourceRunId });
      const selectedForReview = !reviewed || input.itemIds.includes(item.itemId);
      const referenceHashes = selectedForReview ? executionItem.referenceAssetIds.map(assetDigest) : [];
      const executionChecksum = executionKey(executionItem, model, provider, quality, referenceHashes);
      const current = materials.current(project, item.itemId, version.id);
      const source = !force.has(item.itemId) && current.valid ? current.output : null;
      return { ...executionItem, ...(promptSource ? { promptSource } : {}), referenceHashes, executionKey: source?.executionKey || executionChecksum, currentOutputId: current.output?.id || null, currentAssetId: current.output?.assetId || null,
        settingsChanged: Boolean(current.output && current.output.executionKey !== executionChecksum), reusable: Boolean(source), sourceAssetId: source?.assetId || null,
        sourceTaskId: source?.taskId || null, sourceOutputId: source?.id || null, selectedByDefault: !current.valid,
        selected: input.itemIds ? input.itemIds.includes(item.itemId) || force.has(item.itemId) : !source || force.has(item.itemId) };
    });
    assertResolved(project.id, project.materialBatchId, items.filter(item => item.selected && !item.reusable).map(item => item.itemId));
    const directory = input.outputDirectory || reviewed ? await authorize(input.outputDirectory, input.outputAuthorizationId) : null;
    if (reviewed && reviewIdentity(project, version, model, provider) !== liveReviewIdentity(project.id, project.materialBatchId, version.id, model.id)) fail('预览期间指令或配置已变化，请重新审阅。');
    return { projectId: project.id, materialBatchId: project.materialBatchId, versionId: version.id, planVersion: version.version, planChecksum: version.contentChecksum,
      ...(override ? { refinementTaskId: override.taskId } : {}), ...(edits ? { manualPromptEdit: true } : {}), modelBindingId: model.id,
      batchSize, mode, quality, items, reusableCount: items.filter(i => i.reusable).length,
      generationCount: items.filter(i => i.selected && !i.reusable).length, requestCount: items.filter(i => i.selected && !i.reusable).length,
      selectedCount: items.filter(i => i.selected).length,
      ...(reviewed ? { outputDirectory: directory, modelLabel: model.name || model.modelId,
        previewKey: hash(JSON.stringify([reviewIdentity(project, version, model, provider), directory, input.outputAuthorizationId, quality, batchSize, mode, override?.taskId, ...(edits ? ['manual'] : []),
          items.filter(item => item.selected).map(item => [item.itemId, item.finalPrompt, item.executionKey, item.currentOutputId, item.reusable])])) } : {}) };
  }
  function reviewIdentity(project, version, model, provider) {
    return hash(JSON.stringify([project.id, project.materialBatchId, project.activeMaterialListId, project.materialsRevision, project.archived,
      project.draftVersionId, project.generationVersionId, project.resultSelections, project.versionResultSelections, project.instructionOverrides, version, model, provider.id, provider.baseUrl,
      provider.credentialRevision, provider.enabled, requestProtocol(model, provider)]));
  }
  function liveReviewIdentity(projectId, materialBatchId, versionId, modelId) {
    const project = materials.scoped(projectId, materialBatchId, true), version = get('planVersions', versionId), model = get('models', modelId);
    return reviewIdentity(project, version, model, get('providers', model.providerId));
  }
  function redoSelectionKey(projectId, materialBatchId, selections) {
    if (!Array.isArray(selections) || !selections.length || selections.length > 200 || selections.some(row => !row || typeof row !== 'object')) fail('请选择 1 到 200 个当前图片。');
    const pairs = selections.map(row => [checkId(row.itemId), checkId(row.currentOutputId)]).sort((a, b) => a[0].localeCompare(b[0]));
    if (new Set(pairs.map(row => row[0])).size !== pairs.length) fail('不能重复选择同一素材。');
    return hash(JSON.stringify([projectId, materialBatchId, pairs]));
  }
  function originalConfiguration(run) {
    const model = get('models', run.modelBindingId), provider = get('providers', run.providerSnapshot.id);
    if (!model.enabled || !provider.enabled || model.kind !== 'image' || model.providerId !== provider.id) fail('原图片的模型或供应商已停用、删除或归属改变。');
    if ((provider.credentialRevision || null) !== (run.providerSnapshot.credentialRevision || null)) fail('供应商凭证已更换，不能沿用原请求快照。');
    apiKeyFor(provider.id, run.providerSnapshot);
    return hash(JSON.stringify([run.providerSnapshot.id, run.providerSnapshot.baseUrl, requestProtocol(run.modelSnapshot, run.providerSnapshot),
      run.providerSnapshot.credentialRevision || null, run.modelBindingId, run.modelSnapshot.modelId, run.quality]));
  }
  function prepareOriginal(input) {
    const selected = materials.scoped(input.projectId, input.materialBatchId, true);
    const version = input.versionId && get('planVersions', input.versionId);
    if (version && (version.deletedAt || version.supersededBy || !version.confirmedAt || version.contentChecksum !== planChecksum(version) || !materials.sameFunction(selected, version))) fail('请选择此功能批次已确认且内容完整的文档版本。');
    const project = version ? materials.scoped(selected.id, version.materialBatchId, true) : selected;
    if (project.archived) fail('请先恢复已归档项目。');
    redoSelectionKey(project.id, project.materialBatchId, input.selections);
    assertResolved(project.id, project.materialBatchId, input.selections.map(row => row.itemId));
    if (busy(project.id, null, project.materialBatchId)) fail('项目已有活动批次或请求，请先暂停并等待当前请求结束。');
    const batchSize = input.batchSize ?? 4, mode = input.mode ?? 'batch';
    if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 200 || !['batch', 'continuous'].includes(mode)) fail('批次大小或运行模式无效。');
    const groups = new Map();
    const entries = input.selections.map(selected => {
      const current = materials.current(project, selected.itemId, version?.id);
      if (version && !version.items.some(item => item.itemId === selected.itemId)) fail('所选条目不属于此文档版本。');
      if (!current.valid || current.output.id !== selected.currentOutputId) fail('当前采用图片已变化或文件缺失，请刷新后重新选择。');
      const { output, run, item } = materials.original(current.output);
      if (output.projectId !== project.id || output.generationStatus !== 'succeeded') fail('原图片不属于此项目或尚未成功。');
      assetDigest(output.assetId);
      const referenceHashes = item.referenceAssetIds.map(assetDigest);
      if (JSON.stringify(referenceHashes) !== JSON.stringify(item.referenceHashes)) fail('参考图内容已变化，不能改变旧请求快照。');
      const groupKey = originalConfiguration(run);
      if (!groups.has(groupKey)) groups.set(groupKey, { key: groupKey,
        provider: { id: run.providerSnapshot.id, name: run.providerSnapshot.name, baseUrl: run.providerSnapshot.baseUrl, protocol: run.providerSnapshot.protocol },
        model: { id: run.modelBindingId, name: run.modelSnapshot.name, modelId: run.modelSnapshot.modelId }, quality: run.quality, itemIds: [] });
      groups.get(groupKey).itemIds.push(selected.itemId);
      const snapshot = materials.snapshot(output);
      const source = { currentOutputId: current.output.id, outputId: output.id, runId: run.id, itemId: output.itemId,
        materialBatchId: output.materialBatchId, planVersionId: snapshot.planVersionId, planVersion: snapshot.planVersion };
      const target = { ...item, itemId: selected.itemId, source, modelSnapshot: item.modelSnapshot || run.modelSnapshot, reusable: false, selected: true,
        executionKey: executionKey({ ...item, itemId: selected.itemId }, run.modelSnapshot, run.providerSnapshot, run.quality, referenceHashes) };
      // An old run's attempt, reuse and resolution fields must not leak into a new request.
      for (const field of ['resolution', 'sourceAssetId', 'sourceTaskId', 'sourceOutputId', 'promptSource']) delete target[field];
      return { target, run, view: { itemId: selected.itemId, name: item.name, currentOutputId: current.output.id, sourceOutputId: output.id, snapshot, groupKey } };
    });
    return { project, entries, batchSize, mode, preview: { projectId: project.id, materialBatchId: project.materialBatchId,
      selectedCount: entries.length, newImageCount: entries.length, canStart: groups.size === 1, groups: [...groups.values()], items: entries.map(entry => entry.view) } };
  }
  async function startOriginal(input) {
    checkId(input.requestId);
    const selected = materials.scoped(input.projectId, input.materialBatchId, true);
    const version = input.versionId && get('planVersions', input.versionId);
    if (version && !materials.sameFunction(selected, version)) fail('文档版本不属于此功能批次。');
    const project = version ? materials.scoped(selected.id, version.materialBatchId, true) : selected;
    const selectionKey = redoSelectionKey(project.id, project.materialBatchId, input.selections);
    const previous = store.list('batchRuns').find(run => run.requestId === input.requestId);
    if (previous) {
      if (previous.sourceMode !== 'original' || input.versionId !== undefined && previous.planVersionId !== input.versionId || redoSelectionKey(previous.projectId, previous.materialBatchId, previous.items.map(item => ({ itemId: item.itemId, currentOutputId: item.source.currentOutputId }))) !== selectionKey) fail('请求标识已被其他选择使用。');
      return view(previous.id);
    }
    const pending = starting.get(input.requestId);
    if (pending) { if (pending.selectionKey !== selectionKey || pending.versionId !== input.versionId) fail('请求标识已被其他选择使用。'); return pending.work; }
    const work = Promise.resolve().then(async () => {
      if (!prepareOriginal(input).preview.canStart) fail('原图片来自不同供应商、模型或画质，请按分组分别选择。');
      const directory = await authorize(input.outputDirectory, input.outputAuthorizationId);
      // Directory selection yields to other actions. Recheck selections/configuration
      // before persisting one run so an adopted image cannot change under confirmation.
      const prepared = prepareOriginal({ ...input, materialBatchId: project.materialBatchId });
      if (!prepared.preview.canStart) fail('原图片配置已变化，请按分组分别选择。');
      const first = prepared.entries[0];
      const targetVersionId = input.versionId || first.target.source.planVersionId;
      const run = { ...createRun({ ...input, outputDirectory: directory }, { projectId: project.id,
        versionId: targetVersionId, modelBindingId: first.run.modelBindingId, batchSize: prepared.batchSize,
        mode: prepared.mode, quality: first.run.quality, items: prepared.entries.map(entry => entry.target) }, first.run),
        materialBatchId: project.materialBatchId, functionBatchId: project.functionBatchId, sourceMode: 'original' };
      delete run.redoneFrom;
      assertNoPausedOverlap(project, run);
      store.put('batchRuns', run); authorizations.set(run.id, { directory: input.outputDirectory, authorizationId: input.outputAuthorizationId }); changed();
      await serial(run.id, async () => { await initialDocuments(run); await pump(run.id); }); return view(run.id);
    });
    starting.set(input.requestId, { projectId: project.id, materialBatchId: project.materialBatchId, versionId: input.versionId, selectionKey, work });
    try { return await work; } finally { starting.delete(input.requestId); }
  }
  function freshItem(item) {
    return { ...item, status: 'pending', attemptId: uid(), requestId: uid(), taskId: null, outputId: null };
  }
  function createRun(input, preview, original) {
    const project = get('projects', preview.projectId), version = get('planVersions', preview.versionId);
    const model = original?.modelSnapshot || get('models', preview.modelBindingId);
    const provider = original?.providerSnapshot || get('providers', model.providerId);
    const createdAt = now();
    return { id: uid(), requestId: input.requestId, projectId: project.id, conversationId: project.conversationId, projectName: original?.projectName || project.name,
      materialBatchId: original?.materialBatchId || version.materialBatchId, functionBatchId: project.materialBatches.find(b => b.id === (original?.materialBatchId || version.materialBatchId))?.functionBatchId, planVersionId: version.id, planVersion: version.version, planChecksum: version.contentChecksum,
      ...(input.refinementTaskId ? { refinementTaskId: checkId(input.refinementTaskId) } : {}),
      ...(preview.previewKey ? { reviewedPreviewKey: preview.previewKey } : {}),
      ...(preview.manualPromptEdit ? { manualPromptEdit: true } : {}),
       ...(original?.sourceMode === 'original' ? { sourceMode: 'original' } : {}),
      modelBindingId: model.id, modelSnapshot: model, providerSnapshot: provider,
      outputDirectory: input.outputDirectory || null, outputNeedsSelection: false,
      batchSize: preview.batchSize, mode: preview.mode, quality: preview.quality, status: 'running', pauseReason: null,
      items: preview.items.filter(i => i.selected).map(freshItem), completedSinceResume: 0, createdAt, updatedAt: createdAt,
      ...(original ? { redoneFrom: original.id } : {}) };
  }
  async function start(input) {
    checkId(input.requestId);
    const refinementTaskId = input.refinementTaskId === undefined ? undefined : checkId(input.refinementTaskId);
    const reviewed = input.previewKey !== undefined;
    if (reviewed && (typeof input.previewKey !== 'string' || !/^[0-9a-f]{64}$/.test(input.previewKey))) fail('生成预览已失效，请重新审阅。');
    const previous = store.list('batchRuns').find(run => run.requestId === input.requestId || reviewed && run.reviewedPreviewKey === input.previewKey);
    if (previous) { if (previous.projectId !== input.projectId || input.materialBatchId !== undefined && previous.materialBatchId !== input.materialBatchId || input.versionId !== undefined && previous.planVersionId !== input.versionId || previous.refinementTaskId !== refinementTaskId || reviewed && previous.reviewedPreviewKey !== input.previewKey) fail('请求标识已被其他项目使用。'); return view(previous.id); }
    const startKey = reviewed ? 'reviewed:' + input.previewKey : input.requestId;
    const pending = starting.get(startKey);
    if (pending) {
      const result = await pending.work;
      if (result.projectId !== input.projectId || input.materialBatchId !== undefined && result.materialBatchId !== input.materialBatchId || input.versionId !== undefined && result.planVersionId !== input.versionId || pending.refinementTaskId !== refinementTaskId) fail('请求标识已被其他项目使用。');
      return result;
    }
    const selected = materials.scoped(input.projectId, input.materialBatchId, true);
    const source = store.get('planVersions', input.versionId || selected.generationVersionId);
    const work = (async () => {
      const preview = await prepare(input, reviewed);
      if (!preview.selectedCount) fail('请明确选择至少一个条目；没有选择不会发送请求。');
      if (reviewed && (preview.previewKey !== input.previewKey || !preview.requestCount)) fail('预览已变化或没有新增图片请求，请重新审阅。');
      const directory = reviewed ? preview.outputDirectory : await authorize(input.outputDirectory, input.outputAuthorizationId);
      const project = materials.scoped(preview.projectId, preview.materialBatchId, true);
      const version = get('planVersions', preview.versionId);
      if (!reviewed && (input.versionMode !== 'selected' && project.generationVersionId !== preview.versionId || !version.confirmedAt) || version.deletedAt || version.supersededBy || version.contentChecksum !== planChecksum(version) || version.contentChecksum !== preview.planChecksum || !materials.sameFunction(project, version)) fail('文档交接已变化，请重新准备图片生成。');
      if (preview.refinementTaskId) {
        const override = refinementOverride(input, project, version), item = preview.items.find(row => row.itemId === override?.itemId);
        if (!item || item.finalPrompt !== override.finalPrompt || preview.refinementTaskId !== override.taskId) fail('修改建议已变化，请重新打开修改面板后提交。');
      }
      if (busy(input.projectId, null, preview.materialBatchId)) fail('项目已有活动请求。');
      const run = createRun({ ...input, outputDirectory: directory }, preview);
      assertNoPausedOverlap(project, run);
      apiKeyFor(get('models', input.modelBindingId).providerId);
      store.transaction(() => {
        if (reviewed && !version.confirmedAt) {
          if (project.draftVersionId !== version.id) fail('草稿已变化，请重新审阅。');
          store.put('planVersions', { ...version, validationErrors: [], confirmedAt: now(), confirmedModelBindingId: preview.modelBindingId });
          materials.save({ ...project, confirmedVersionId: version.id, generationVersionId: version.id, updatedAt: now() }, true);
        }
        if (preview.refinementTaskId) {
          const item = preview.items.find(row => row.itemId === input.itemIds?.[0]);
          confirmRefinementForRun(project, preview.refinementTaskId, version.id, item.itemId, item.finalPrompt);
        } else if (preview.manualPromptEdit) {
          const before = materials.effectiveItems(project, version);
          const edits = manualEdits(input, reviewed, version, before, new Set(input.forceItemIds));
          assertCurrentPromptRows(project, version, [...edits.keys()], store, fail);
          const changed = run.items.filter(item => before.find(row => row.itemId === item.itemId).finalPrompt !== item.finalPrompt);
          if (changed.length) {
            const proof = savePromptApproval(project, version, changed.map(item => ({
              itemId: item.itemId, finalPrompt: item.finalPrompt, sourceRunId: run.id,
            })), materials, store, now());
            run.manualPromptApproval = { ...proof, itemIds: changed.map(item => item.itemId) };
          }
        }
        store.put('batchRuns', run);
      }); authorizations.set(run.id, { directory: input.outputDirectory, authorizationId: input.outputAuthorizationId }); changed();
      await serial(run.id, async () => { await initialDocuments(run); await pump(run.id); }); return view(run.id);
    })();
    starting.set(startKey, { projectId: input.projectId, materialBatchId: source?.materialBatchId || selected.materialBatchId, versionId: input.versionId, refinementTaskId, work });
    try { return await work; } finally { starting.delete(startKey); }
  }
  function newOutput(run, item, extra = {}) {
    const createdAt = now();
    const output = { id: uid(), runId: run.id, projectId: run.projectId, materialBatchId: run.materialBatchId, functionBatchId: run.functionBatchId, planVersionId: run.planVersionId, itemId: item.itemId,
      attemptId: item.attemptId, requestId: item.requestId, taskId: null, assetId: null, executionKey: item.executionKey,
      generationStatus: 'pending', saveStatus: 'pending', outputDirectory: run.outputDirectory, plannedPath: null, actualPath: null, saveError: null, createdAt, updatedAt: createdAt, ...extra };
    store.put('batchOutputs', output); materials.recordSuccess(output); return output;
  }
  async function documents(run) {
    const version = get('planVersions', run.planVersionId);
    const executionVersion = run.sourceMode === 'original' ? { ...version, title: '原快照重做（逐项文档来源见清单）',
      commonRequirements: '每项完整提示词独立冻结，文档版本号仅作为首项来源索引。', expectedCount: run.items.length,
      questions: [], validationErrors: [], items: run.items } : { ...version, items: version.items.map(item => {
        const frozen = run.items.find(row => row.itemId === item.itemId);
        return frozen ? { ...item, finalPrompt: frozen.finalPrompt } : item;
      }) };
    const executionChecksum = planChecksum(executionVersion);
    const manifest = { runId: run.id, projectId: run.projectId, planVersionId: version.id, planVersion: version.version,
      ...(run.sourceMode === 'original' ? { sourceMode: 'original', materialBatchId: run.materialBatchId } : {}),
      ...(executionChecksum !== run.planChecksum || run.sourceMode === 'original' ? { executionChecksum } : {}),
      contentChecksum: run.planChecksum, model: { id: run.modelSnapshot.id, modelId: run.modelSnapshot.modelId },
      provider: { id: run.providerSnapshot.id, baseUrl: run.providerSnapshot.baseUrl }, status: run.status,
      items: run.items.map(i => ({ itemId: i.itemId, attemptId: i.attemptId, requestId: i.requestId, executionKey: i.executionKey, status: i.status,
        ...(run.sourceMode === 'original' ? { source: i.source, finalPrompt: i.finalPrompt, size: i.size, quality: run.quality, referenceAssetIds: i.referenceAssetIds, referenceHashes: i.referenceHashes } : {}) })),
      outputs: outputs(run.id).map(o => ({ id: o.id, itemId: o.itemId, attemptId: o.attemptId, requestId: o.requestId, taskId: o.taskId,
        assetId: o.assetId, generationStatus: o.generationStatus, saveStatus: o.saveStatus, outputDirectory: o.outputDirectory, actualPath: o.actualPath,
        saveHistory: o.saveHistory || [],
        sha256: o.sha256 || null, reusedFrom: o.reusedFrom || null, resolution: o.resolution || null })) };
    await validateRunDirectory(run);
    return writeRunDocuments({ directory: run.outputDirectory, projectName: run.projectName, runId: run.id, version: run.planVersion,
      markdown: planToMarkdown(executionVersion, { name: run.projectName }), manifest, safety });
  }
  async function initialDocuments(run) {
    try { await documents(run); }
    catch (error) {
      putRun({ ...get('batchRuns', run.id), status: 'paused', pauseReason: 'save-failed', error: error.safe ? error.message : '初始批次文档保存失败，此批次尚未发送。' });
      throw error;
    }
  }
  async function finish(runId) {
    const run = completed(runId);
    try { await documents(run); }
    catch (error) {
      const latest = get('batchRuns', runId), output = outputs(runId).findLast(o => o.saveStatus === 'saved');
      const saveError = error.safe ? error.message : '批次清单保存失败，请重试保存。';
      if (output) store.put('batchOutputs', { ...output, saveStatus: 'failed', saveError, updatedAt: now() });
      putRun({ ...latest, status: latest.status === 'cancelled' ? 'cancelled' : 'paused', pauseReason: 'save-failed', error: saveError });
    }
    return get('batchRuns', runId);
  }
  async function save(outputId) {
    let output = get('batchOutputs', outputId), run = get('batchRuns', output.runId);
    const item = run.items.find(i => i.itemId === output.itemId);
    try {
      await validateRunDirectory(run); assetDigest(output.assetId);
      store.put('batchOutputs', { ...output, saveStatus: 'saving', saveError: null, updatedAt: now() }); changed();
      const result = await saveBatchAsset({ directory: run.outputDirectory, projectName: run.projectName, runId: run.id,
        batchNumber: Math.floor(run.items.findIndex(i => i.itemId === item.itemId) / run.batchSize) + 1,
        number: item.number, name: item.name, attemptId: output.attemptId, asset: get('assets', output.assetId), assetsDirectory: store.assetsDirectory, safety });
      const saveHistory = [...(output.saveHistory || [])];
      if (output.actualPath && output.actualPath !== result.actualPath) saveHistory.push({ actualPath: output.actualPath, outputDirectory: output.outputDirectory, sha256: output.sha256 });
      output = { ...output, saveStatus: 'saved', outputDirectory: result.directory, actualPath: result.actualPath, plannedPath: result.actualPath, sha256: result.sha256, saveHistory, saveError: null, updatedAt: now() };
      store.put('batchOutputs', output);
      changed(); return true;
    } catch (error) {
      store.put('batchOutputs', { ...output, saveStatus: 'failed', saveError: error.safe ? error.message : '外部保存失败，请选择可用目录后重试保存。', updatedAt: now() });
      run = get('batchRuns', run.id);
      putRun({ ...run, status: run.status === 'cancelled' ? 'cancelled' : 'paused', pauseReason: run.outputNeedsSelection ? 'output-authorization' : 'save-failed' }); return false;
    }
  }
  function updateItem(runId, itemId, patch) {
    const run = get('batchRuns', runId); run.items = run.items.map(item => item.itemId === itemId ? { ...item, ...patch } : item); return putRun(run);
  }
  function hasUnsavedOutput(run) {
    return run.items.some(item => {
      if (item.status !== 'succeeded') return false;
      const output = item.outputId && store.get('batchOutputs', item.outputId);
      // Only the current attempt proves completion. A resolution records a
      // generation decision, not a successful copy; historical attempts are inert.
      return !output || output.generationStatus !== 'succeeded' || output.saveStatus !== 'saved' || !output.assetId || !output.actualPath;
    });
  }
  function completed(runId) {
    const run = get('batchRuns', runId);
    if (run.status === 'cancelled') return run;
    if (hasUnsavedOutput(run)) return putRun({ ...run, status: 'paused', pauseReason: 'save-failed' });
    if (run.items.every(item => ['succeeded', 'skipped'].includes(item.status))) return putRun({ ...run, status: 'completed', pauseReason: null });
    if (run.status === 'pausing') return putRun({ ...run, status: 'paused', pauseReason: 'user' });
    if (run.mode === 'batch' && run.completedSinceResume >= run.batchSize) return putRun({ ...run, status: 'paused', pauseReason: 'batch-complete' });
    return run;
  }
  async function pump(runId) {
    if (isClosed()) return;
    let run = get('batchRuns', runId);
    if (run.status !== 'running' || run.items.some(item => ACTIVE.has(item.status))) return;
    if (hasUnsavedOutput(run)) return putRun({ ...run, status: 'paused', pauseReason: 'save-failed' });
    if (run.items.some(item => ['failed', 'uncertain'].includes(item.status))) return putRun({ ...run, status: 'paused', pauseReason: 'needs-resolution' });
    const item = run.items.find(i => i.status === 'pending');
    if (!item) { await finish(runId); return; }
    const project = materials.scoped(run.projectId, run.materialBatchId, true);
    if (store.list('tasks').some(task => materials.sameFunction(project, task) && ACTIVE.has(task.status))) return;
    try {
      await validateRunDirectory(run);
      const current = get('batchRuns', runId); if (current.status !== 'running' || isClosed()) return;
      if (item.reusable) {
        assetDigest(item.sourceAssetId);
        const output = newOutput(run, item, { generationStatus: 'succeeded', assetId: item.sourceAssetId, taskId: item.sourceTaskId, reusedFrom: item.sourceOutputId });
        updateItem(runId, item.itemId, { status: 'succeeded', outputId: output.id });
        if (!await save(output.id)) return;
        run = get('batchRuns', runId); putRun({ ...run, completedSinceResume: run.completedSinceResume + 1 });
        await finish(runId); return pump(runId);
      }
      assertResolved(run.projectId, run.materialBatchId, [item.itemId]);
      const hashes = item.referenceAssetIds.map(assetDigest);
      if (JSON.stringify(hashes) !== JSON.stringify(item.referenceHashes)) fail('参考图内容已变化，不能改变旧请求快照。');
      const output = newOutput(run, item);
      updateItem(runId, item.itemId, { status: 'queued', outputId: output.id });
      const task = submit({ requestId: item.requestId, conversationId: run.conversationId, providerId: run.providerSnapshot.id,
        modelBindingId: run.modelBindingId, kind: 'image', prompt: item.finalPrompt, params: { n: 1, size: item.size, ...(run.quality ? { quality: run.quality } : {}) }, referenceAssetIds: item.referenceAssetIds },
      { purpose: 'batch', projectId: run.projectId, materialBatchId: run.materialBatchId, runId: run.id, itemId: item.itemId, attemptId: item.attemptId,
        planVersionId: run.planVersionId, planVersion: run.planVersion, model: run.sourceMode === 'original' ? item.modelSnapshot : run.modelSnapshot, provider: run.providerSnapshot, referenceHashes: item.referenceHashes });
      store.put('batchOutputs', { ...output, generationStatus: 'queued', taskId: task.id });
      updateItem(runId, item.itemId, { taskId: task.id });
    } catch (error) {
      run = get('batchRuns', runId);
      const latest = run.items.find(i => i.itemId === item.itemId);
      if (latest.status === 'queued' && !latest.taskId) {
        updateItem(runId, item.itemId, { status: 'failed' });
        const output = get('batchOutputs', latest.outputId);
        store.put('batchOutputs', { ...output, generationStatus: 'failed', saveStatus: 'skipped', saveError: error.safe ? error.message : '请求未发送。' });
      }
      putRun({ ...get('batchRuns', runId), status: 'paused', pauseReason: run.outputNeedsSelection ? 'output-authorization' : 'configuration', error: error.safe ? error.message : '批次未发送，请检查配置。' });
    }
  }
  async function settle(taskId) {
    const task = store.get('tasks', taskId);
    if (!task || task.purpose !== 'batch' || ACTIVE.has(task.status) || isClosed()) return;
    await serial(task.runId, async () => {
      let run = get('batchRuns', task.runId), item = run.items.find(i => i.attemptId === task.attemptId);
      if (!item || !ACTIVE.has(item.status)) return;
      const previous = get('batchOutputs', item.outputId);
      const asset = store.list('assets').find(asset => asset.taskId === task.id);
      const status = task.status === 'cancelled' ? 'skipped' : task.status;
      store.put('batchOutputs', { ...previous, generationStatus: task.status, assetId: asset?.id || null,
        saveStatus: asset && status === 'succeeded' ? 'pending' : 'skipped', updatedAt: now() });
      materials.recordSuccess(get('batchOutputs', previous.id));
      updateItem(run.id, item.itemId, { status });
      if (status === 'succeeded') {
        if (!await save(previous.id)) return;
        run = get('batchRuns', run.id); putRun({ ...run, completedSinceResume: run.completedSinceResume + 1 });
      } else if (status !== 'skipped') {
        run = get('batchRuns', run.id); putRun({ ...run, status: run.status === 'cancelled' ? 'cancelled' : 'paused', pauseReason: status }); await finish(run.id); return;
      }
      await finish(run.id); await pump(run.id);
    });
  }
  async function wake() {
    for (const run of store.list('batchRuns').filter(run => run.status === 'running' && Array.isArray(run.items))) await serial(run.id, () => pump(run.id));
  }
  function pause(input) {
    const run = get('batchRuns', input.runId);
    if (!RUNNING.has(run.status)) return view(run.id);
    putRun({ ...run, status: run.items.some(i => ACTIVE.has(i.status)) ? 'pausing' : 'paused', pauseReason: 'user' });
    if (!run.items.some(i => ACTIVE.has(i.status))) void serial(run.id, () => finish(run.id)).catch(() => {});
    return view(run.id);
  }
  async function resume(input) {
    return serial(input.runId, async () => {
      let run = get('batchRuns', input.runId);
      if (run.status === 'running') return view(run.id);
      if (run.status !== 'paused') fail('只有暂停批次可以继续。');
      if (busy(run.projectId, run.id, run.materialBatchId)) fail('项目已有活动请求。');
      if (run.items.some(i => ['failed', 'uncertain'].includes(i.status))) fail('请先处理失败或待核对条目。');
      if (hasUnsavedOutput(run)) fail('请先重试保存已生成的图片。');
      run = await bind(run, input);
      run = putRun({ ...run, status: 'running', pauseReason: null, completedSinceResume: 0 }); await initialDocuments(run); await pump(run.id); return view(run.id);
    });
  }
  async function cancel(input) {
    const run = get('batchRuns', input.runId);
    if (run.status === 'cancelled') return view(run.id);
    putRun({ ...run, status: 'cancelled', pauseReason: 'user', items: run.items.map(item => item.status === 'pending' ? { ...item, status: 'skipped', resolution: { action: 'cancel', at: now() } } : item) });
    for (const item of run.items.filter(i => ACTIVE.has(i.status) && i.taskId)) cancelTask({ id: item.taskId });
    if (!run.items.some(i => ACTIVE.has(i.status))) void serial(run.id, () => finish(run.id)).catch(() => {});
    return view(run.id);
  }
  async function skip(input) {
    return serial(input.runId, async () => {
      const run = get('batchRuns', input.runId), item = run.items.find(i => i.itemId === input.itemId);
      if (!item || !['failed', 'pending'].includes(item.status) || RUNNING.has(run.status)) fail('仅暂停后可跳过明确失败或未发送项；待核对项须先核对。');
      const resolution = { action: 'skip', at: now() };
      if (item.outputId) { const output = get('batchOutputs', item.outputId); store.put('batchOutputs', { ...output, resolution, saveStatus: 'skipped', updatedAt: now() }); }
      updateItem(run.id, item.itemId, { status: 'skipped', resolution }); await finish(run.id); return view(run.id);
    });
  }
  async function resolveUncertain(input) {
    return serial(input.runId, async () => {
      let run = get('batchRuns', input.runId), item = run.items.find(i => i.itemId === input.itemId);
      if (!item || item.status !== 'uncertain' || !['retry', 'skip', 'link'].includes(input.action) || RUNNING.has(run.status)) fail('请选择待核对条目和明确处理方式。');
      if (input.action === 'retry' && busy(run.projectId, run.id, run.materialBatchId)) fail('项目已有活动请求。');
      if (input.action === 'link') assetDigest(input.assetId);
      if (input.action !== 'skip') run = await bind(run, input);
      const resolution = { action: input.action, at: now(), ...(input.assetId ? { assetId: input.assetId } : {}) };
      const old = get('batchOutputs', item.outputId); store.put('batchOutputs', { ...old, resolution, updatedAt: now() });
      if (input.action === 'skip') { updateItem(run.id, item.itemId, { status: 'skipped', resolution }); await finish(run.id); }
      if (input.action === 'retry') {
        item = freshItem({ ...item, reusable: false, resolution }); updateItem(run.id, item.itemId, item);
        putRun({ ...get('batchRuns', run.id), status: 'running', pauseReason: null, completedSinceResume: 0 }); await pump(run.id);
      }
      if (input.action === 'link') {
        item = freshItem({ ...item, reusable: false, resolution });
        const output = newOutput(run, item, { assetId: input.assetId, generationStatus: 'succeeded', resolution });
        updateItem(run.id, item.itemId, { ...item, status: 'succeeded', outputId: output.id }); if (await save(output.id)) await finish(run.id);
      }
      return view(run.id);
    });
  }
  async function retrySave(input) {
    const output = get('batchOutputs', input.outputId);
    return serial(output.runId, async () => {
      const run = get('batchRuns', output.runId), latest = get('batchOutputs', output.id);
      if (latest.saveStatus === 'saved') return latest;
      if (RUNNING.has(run.status)) fail('请先暂停批次再补存。');
      if (output.generationStatus !== 'succeeded' || !output.assetId) fail('仅可补存已经生成的真实图片。');
      await bind(run, input); if (await save(output.id)) await finish(run.id); return get('batchOutputs', output.id);
    });
  }
  async function redo(input) {
    const old = get('batchRuns', input.runId);
    return serial(old.id, () => redoLocked(input));
  }
  async function redoLocked(input) {
    checkId(input.requestId);
    const old = get('batchRuns', input.runId), item = old.items.find(i => i.itemId === input.itemId);
    if (!item || item.status === 'uncertain') fail('请先核对状态不明的请求。');
    const previous = store.list('batchRuns').find(run => run.requestId === input.requestId);
    if (previous) { if (previous.redoneFrom !== old.id || previous.items[0]?.itemId !== input.itemId) fail('请求标识已被使用。'); return view(previous.id); }
    if (RUNNING.has(old.status) || busy(old.projectId, null, old.materialBatchId)) fail('请先暂停并等待活动请求结束。');
    assertResolved(old.projectId, old.materialBatchId, [input.itemId]);
    const capability = authorizations.get(old.id);
    const directory = input.outputDirectory || capability?.directory || old.outputDirectory;
    const authorizationId = input.outputAuthorizationId || capability?.authorizationId;
    await authorize(directory, authorizationId);
    const promptSource = old.manualPromptEdit ? { sourceRunId: old.id } : old.refinementTaskId ? { sourceTaskId: old.refinementTaskId } : item.promptSource;
    const run = createRun({ requestId: input.requestId, outputDirectory: directory }, { projectId: old.projectId, versionId: old.planVersionId,
      modelBindingId: old.modelBindingId, batchSize: 1, mode: 'batch', quality: old.quality, items: [{ ...item, ...(promptSource ? { promptSource } : {}), reusable: false, selected: true }] }, old);
    store.put('batchRuns', run); authorizations.set(run.id, { directory, authorizationId }); await serial(run.id, async () => { await initialDocuments(run); await pump(run.id); }); return view(run.id);
  }
  async function pickDirectory(input) {
    if (!native.pickOutputDirectory) fail('请在桌面应用中选择输出目录。');
    if (input.runId && RUNNING.has(get('batchRuns', input.runId).status)) fail('运行期间不能更换输出目录。');
    const picked = await native.pickOutputDirectory();
    if (!picked || picked.canceled) return picked;
    await authorize(picked.directory, picked.authorizationId);
    if (input.runId) await serial(input.runId, () => bind(get('batchRuns', input.runId), { outputDirectory: picked.directory, outputAuthorizationId: picked.authorizationId }));
    return picked;
  }
  function recover() {
    authorizations.clear();
    for (const run of store.list('batchRuns')) {
      const items = (run.items || []).map(item => {
        const task = item.taskId && store.get('tasks', item.taskId);
        return task && !ACTIVE.has(task.status) && ACTIVE.has(item.status) ? { ...item, status: task.status === 'cancelled' ? 'skipped' : task.status } : item;
      });
      store.put('batchRuns', { ...run, ...(run.items ? { items } : {}), outputNeedsSelection: Boolean(run.outputDirectory),
        ...(RUNNING.has(run.status) ? { status: 'paused', pauseReason: 'interrupted', interruptedAt: now() } : {}), updatedAt: now() });
    }
    for (const output of store.list('batchOutputs')) {
      const task = output.taskId && store.get('tasks', output.taskId);
      const interruptedGeneration = task && ACTIVE.has(output.generationStatus);
      const asset = interruptedGeneration && task.status === 'succeeded' ? store.list('assets').find(asset => asset.taskId === task.id) : null;
      const current = store.get('batchRuns', output.runId)?.items?.some(item => item.outputId === output.id && item.status === 'succeeded');
      const pendingSave = current && output.generationStatus === 'succeeded' && output.assetId && output.saveStatus === 'pending';
      const needsSave = pendingSave || output.saveStatus === 'saving' || (interruptedGeneration && task.status === 'succeeded' && output.saveStatus !== 'saved');
      store.put('batchOutputs', { ...output, ...(interruptedGeneration ? { generationStatus: task.status, ...(asset ? { assetId: asset.id } : {}) } : {}),
        ...(needsSave ? { saveStatus: 'failed', saveError: '应用在生成结果结算或保存期间退出，请核对并重试保存。' } : {}) });
    }
    for (const output of store.list('batchOutputs')) materials.recordSuccess(output);
  }
  function assertScopeIdle(projectId, ids) {
    if ([...starting.values()].some(entry => entry.projectId === projectId && ids.has(entry.materialBatchId)) || store.list('batchRuns').some(run => run.projectId === projectId && ids.has(run.materialBatchId) && locks.has(run.id))) fail('此批次操作仍在进行，请完成后再删除。');
  }
  function assertProjectIdle(projectId) {
    if ([...starting.values()].some(entry => entry.projectId === projectId)
        || store.list('batchRuns').some(run => run.projectId === projectId && locks.has(run.id))) {
      fail('项目批次操作仍在进行，请完成后再删除。');
    }
  }
  function forgetRuns(runIds) {
    for (const runId of runIds) authorizations.delete(runId);
  }
  return { settle, wake, recover, assertScopeIdle, assertProjectIdle, forgetRuns, handlers: {
    'batch.redoSelected.prepare': async input => prepareOriginal(input).preview, 'batch.redoSelected.start': startOriginal,
    'batch.prepare': prepare, 'batch.review': input => prepare(input, true), 'batch.start': start, 'batch.pause': async input => pause(input), 'batch.resume': resume, 'batch.cancel': cancel,
    'batch.skip': skip, 'batch.resolveUncertain': resolveUncertain, 'batch.redo': redo, 'batch.retrySave': retrySave,
    'batch.pickDirectory': pickDirectory, 'batch.get': input => view(input.runId),
    'batch.openOutputDirectory': async input => {
      if (!native.openOutputDirectory) fail('请在桌面应用中打开输出目录。');
      if (input.outputId) { get('batchOutputs', input.outputId); return native.openOutputDirectory({ outputId: input.outputId }); }
      get('batchRuns', input.runId); return native.openOutputDirectory({ runId: input.runId });
    },
    'batch.list': input => { const project = materials.scoped(input.projectId, input.materialBatchId); return store.list('batchRuns').filter(run => run.projectId === input.projectId && run.materialBatchId === project.materialBatchId).map(run => view(run.id)); },
  } };
}
module.exports = { createBatch };
