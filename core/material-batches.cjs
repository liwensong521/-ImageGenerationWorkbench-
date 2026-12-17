'use strict';

const crypto = require('node:crypto');
const { nextSequenceNumber } = require('./sequence-numbers.cjs');
const { savedDescription } = require('./refinement-confirmation.cjs');
const now = () => new Date().toISOString();
const fail = message => { throw Object.assign(new Error(message), { safe: true }); };
const checkId = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) fail('素材批次或结果 ID 无效。'); return value; };
const DOCUMENT_FIELDS = ['draftVersionId', 'confirmedVersionId', 'generationVersionId'];
const documentFields = value => Object.fromEntries(DOCUMENT_FIELDS.map(key => [key, value[key] ?? null]));
const FIELDS = ['materialLists', 'activeMaterialListId', 'materials', 'materialsRevision', 'materialsConfirmedRevision', 'candidate',
  'referenceAssetIds', 'summary', 'expectedCount', 'sourceSnapshot', 'resultSelections', 'versionResultSelections', 'outputChoices', 'instructionOverrides'];
const fields = value => Object.fromEntries(FIELDS.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
function emptyBatch(number, name = `V${number}`) {
  return { id: crypto.randomUUID(), number, name, materialLists: [], activeMaterialListId: null, materials: [], materialsRevision: 0, materialsConfirmedRevision: null,
    draftVersionId: null, confirmedVersionId: null, candidate: null, referenceAssetIds: [], summary: '', expectedCount: null,
    sourceSnapshot: [], resultSelections: {}, versionResultSelections: {}, outputChoices: {}, createdAt: now() };
}
function withHistory(batch) {
  const lists = Array.isArray(batch.materialLists) ? batch.materialLists : [];
  if (lists.length || batch.materials?.length) batch = { ...batch, expectedCount: (batch.materials || []).filter(row => row.selected).length || null };
  if (lists.length || !batch.materials?.length) return { ...batch, materialLists: lists, activeMaterialListId: batch.activeMaterialListId || null };
  const first = { id: crypto.randomUUID(), number: 1, materials: structuredClone(batch.materials), sourceTaskId: null, createdAt: now() };
  return { ...batch, materialLists: [first], activeMaterialListId: first.id };
}
function projectProjection(project) {
  const active = project.materialBatches.find(batch => batch.id === project.activeBatchId && !batch.deleted);
  const owner = project.functionBatches.find(row => row.id === active?.functionBatchId && !row.deleted);
  if (!active || !owner) fail('素材清单或功能批次已删除或不存在，请刷新后重新选择。');
  const result = { ...project, ...fields(active), ...documentFields(owner), activeFunctionBatchId: owner.id,
    functionBatches: project.functionBatches.map(row => row.id === owner.id ? { ...row, activeMaterialBatchId: active.id } : row) };
  delete result.materialBatchId; delete result.functionBatchId;
  return result;
}
function withFunctions(project) {
  if (project.functionBatches?.length) return project;
  // Old V-tabs were independent conversations. Preserve that isolation on upgrade.
  const functionBatches = project.materialBatches.map((batch, index) => ({ id: crypto.randomUUID(), number: index + 1,
    name: `批次 ${index + 1}`, activeMaterialBatchId: batch.id, createdAt: batch.createdAt }));
  return { ...project, functionBatches, materialBatches: project.materialBatches.map((batch, index) => ({ ...batch, functionBatchId: functionBatches[index].id })) };
}

// The project row is the transaction boundary. Scoped copies carry an internal
// materialBatchId; saving them always merges into the latest row, not the active
// tab captured before an asynchronous request.
function createMaterialBatches({ store, changed, assetValid, assertIdle = () => {} }) {
  function get(projectId) {
    const project = store.get('projects', checkId(projectId));
    if (!project) fail('项目已不存在。');
    return project;
  }
  function migrateDocuments(project) {
    return { ...project, functionBatches: project.functionBatches.map(owner => {
      if (DOCUMENT_FIELDS.every(key => Object.hasOwn(owner, key))) return owner;
      const lists = project.materialBatches.filter(row => row.functionBatchId === owner.id);
      const versions = store.list('planVersions').filter(row => row.projectId === project.id && lists.some(list => list.id === (row.materialBatchId || project.materialBatches[0].id)) && !row.deletedAt && !row.supersededBy);
      const latest = key => versions.filter(row => lists.some(list => list[key] === row.id)).sort((a, b) => b.version - a.version)[0]?.id || null;
      return { ...owner, draftVersionId: Object.hasOwn(owner, 'draftVersionId') ? owner.draftVersionId : latest('draftVersionId'), confirmedVersionId: Object.hasOwn(owner, 'confirmedVersionId') ? owner.confirmedVersionId : latest('confirmedVersionId'),
        generationVersionId: Object.hasOwn(owner, 'generationVersionId') ? owner.generationVersionId : latest('confirmedVersionId') };
    }) };
  }
  function ensure(project) {
    if (Array.isArray(project.materialBatches) && project.materialBatches.length) {
      // Compatibility writers may still persist only the old active projection.
      const active = project.materialBatches.find(row => row.id === project.activeBatchId && !row.deleted);
      if (!active) fail('当前素材清单不存在。');
      const merged = { ...active, ...fields(project) };
      const next = projectProjection(migrateDocuments(withFunctions({ ...project, materialBatches: project.materialBatches.map(row => withHistory(row.id === active.id ? merged : row)) })));
      if (JSON.stringify(next) === JSON.stringify(project)) return project;
      return store.put('projects', next);
    }
    const first = { ...emptyBatch(1), ...fields(project), draftVersionId: project.draftVersionId || null, confirmedVersionId: project.confirmedVersionId || null };
    return store.put('projects', projectProjection(migrateDocuments(withFunctions({ ...project, materialBatches: [withHistory(first)], activeBatchId: first.id }))));
  }
  function scoped(projectId, batchId, allowDeleted = false) {
    const project = ensure(get(projectId));
    const targetId = batchId === undefined ? project.activeBatchId : checkId(batchId);
    const batch = project.materialBatches.find(row => row.id === targetId);
    const owner = project.functionBatches.find(row => row.id === batch?.functionBatchId);
    if (!batch || !owner) fail('素材清单不属于此项目。');
    if (owner.deleted || (!allowDeleted && batch.deleted)) fail('素材清单或功能批次已删除。');
    return { ...project, ...fields(batch), ...documentFields(owner), materialBatchId: batch.id, functionBatchId: owner.id };
  }
  function sameFunction(project, row) {
    if (row.projectId !== project.id && row.conversationId !== project.conversationId) return false;
    if (!project.functionBatchId) return true;
    const batchId = row.materialBatchId || project.materialBatches[0]?.id;
    return (row.functionBatchId || project.materialBatches.find(batch => batch.id === batchId)?.functionBatchId) === project.functionBatchId;
  }
  function save(value, allowDeleted = false) {
    if (!store.get('projects', value.id)) return ensure(value);
    const project = ensure(get(value.id));
    const batchId = value.materialBatchId || project.activeBatchId;
    const target = project.materialBatches.find(row => row.id === batchId);
    if (!target || (!allowDeleted && target.deleted) || project.functionBatches.find(row => row.id === target.functionBatchId)?.deleted) fail('素材清单已删除或不存在。');
    const metadata = Object.fromEntries(Object.entries(value).filter(([key]) => !FIELDS.includes(key) && !DOCUMENT_FIELDS.includes(key) && !['materialBatches', 'activeBatchId', 'materialBatchId', 'functionBatches', 'activeFunctionBatchId', 'functionBatchId'].includes(key)));
    const updated = withHistory({ ...target, ...fields(value) });
    updated.materialLists = updated.materialLists.map(list => list.id === updated.activeMaterialListId ? { ...list, materials: structuredClone(updated.materials) } : list);
    const materialBatches = project.materialBatches.map(row => row.id === batchId ? updated : row);
    const functionBatches = project.functionBatches.map(row => row.id === target.functionBatchId ? { ...row, ...documentFields(value) } : row);
    return store.put('projects', projectProjection({ ...project, ...metadata, materialBatches, functionBatches }));
  }
  function create(input) {
    checkId(input.requestId);
    const project = ensure(get(input.projectId));
    const source = scoped(project.id, input.materialBatchId || input.sourceBatchId);
    const existing = store.list('projects').flatMap(row => (row.materialBatches || []).map(batch => ({ projectId: row.id, ...batch }))).find(row => row.requestId === input.requestId);
    if (existing) {
      if (existing.projectId !== project.id || existing.functionBatchId !== source.functionBatchId) fail('请求标识已被其他功能批次使用。');
      return project;
    }
    if (project.archived) fail('请先恢复归档项目。');
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100)) fail('批次名称不能为空且最多 100 个字符。');
    const siblings = project.materialBatches.filter(row => row.functionBatchId === source.functionBatchId && !row.deleted && !row.deletedAt);
    const next = { ...emptyBatch(nextSequenceNumber(siblings.map(row => row.number)), input.name?.trim()), functionBatchId: source.functionBatchId, requestId: input.requestId };
    const saved = store.put('projects', projectProjection({ ...project, materialBatches: [...project.materialBatches, next], activeBatchId: next.id, updatedAt: now() }));
    changed(); return saved;
  }
  function select(input) {
    const project = ensure(get(input.projectId));
    scoped(project.id, input.batchId);
    const saved = store.put('projects', projectProjection({ ...project, activeBatchId: input.batchId, updatedAt: now() }));
    changed(); return saved;
  }
  function addFunction(project, requestId) {
    const number = nextSequenceNumber(project.functionBatches.filter(row => !row.deleted && !row.deletedAt).map(row => row.number));
    const owner = { id: crypto.randomUUID(), number, name: `批次 ${number}`, draftVersionId: null, confirmedVersionId: null, generationVersionId: null, createdAt: now(), ...(requestId ? { requestId } : {}) };
    const list = { ...emptyBatch(1), functionBatchId: owner.id };
    owner.activeMaterialBatchId = list.id;
    return projectProjection({ ...project, functionBatches: [...project.functionBatches, owner], materialBatches: [...project.materialBatches, list], activeBatchId: list.id, updatedAt: now() });
  }
  function createFunction(input) {
    checkId(input.requestId);
    const project = ensure(get(input.projectId));
    const previous = store.list('projects').flatMap(p => (p.functionBatches || []).map(row => ({ ...row, projectId: p.id }))).find(row => row.requestId === input.requestId);
    if (previous) { if (previous.projectId !== project.id) fail('请求标识已被其他项目使用。'); return project; }
    if (project.archived) fail('请先恢复归档项目。');
    const saved = store.put('projects', addFunction(project, input.requestId)); changed(); return saved;
  }
  function selectFunction(input) {
    const project = ensure(get(input.projectId));
    const owner = project.functionBatches.find(row => row.id === checkId(input.functionBatchId) && !row.deleted);
    if (!owner) fail('功能批次已删除或不存在。');
    return select({ projectId: project.id, batchId: owner.activeMaterialBatchId });
  }
  function remove(input, wholeFunction = false) {
    return store.transaction(() => {
      if (input.confirm !== true) fail('请明确确认删除。聊天与已生成图片历史仍保留。');
      const project = ensure(get(input.projectId));
      if (project.archived) fail('请先恢复归档项目。');
      const target = wholeFunction ? project.functionBatches.find(row => row.id === checkId(input.functionBatchId)) : project.materialBatches.find(row => row.id === checkId(input.batchId));
      if (!target) fail('批次已不存在。');
      if (target.deleted) return project;
      const ids = new Set(wholeFunction ? project.materialBatches.filter(row => row.functionBatchId === target.id).map(row => row.id) : [target.id]);
      if (store.list('tasks').some(row => ids.has(row.materialBatchId) && ['queued', 'running'].includes(row.status)) || store.list('batchRuns').some(row => ids.has(row.materialBatchId) && ['running', 'pausing'].includes(row.status))) fail('此批次还有活动请求，请结束后再删除。');
      assertIdle(project.id, ids);
      const deletedAt = now();
      let next = { ...project, materialBatches: project.materialBatches.map(row => ids.has(row.id) ? { ...row, deleted: true, deletedAt } : row),
        functionBatches: project.functionBatches.map(row => wholeFunction && row.id === target.id ? { ...row, deleted: true, deletedAt } : row), updatedAt: deletedAt };
      const ownerId = wholeFunction ? target.id : target.functionBatchId;
      if (!wholeFunction) {
        let remaining = next.materialBatches.filter(row => row.functionBatchId === ownerId && !row.deleted);
        if (!remaining.length) {
          const number = nextSequenceNumber(next.materialBatches.filter(row => row.functionBatchId === ownerId && !row.deleted && !row.deletedAt).map(row => row.number));
          const list = { ...emptyBatch(number), functionBatchId: ownerId }; next.materialBatches.push(list); remaining = [list];
        }
        next.functionBatches = next.functionBatches.map(row => row.id === ownerId && ids.has(row.activeMaterialBatchId) ? { ...row, activeMaterialBatchId: remaining.at(-1).id } : row);
      }
      const owners = next.functionBatches.filter(row => !row.deleted);
      if (!owners.length) next = addFunction(next);
      else if (ids.has(next.activeBatchId)) {
        const owner = owners.find(row => row.id === ownerId) || owners.at(-1);
        next.activeBatchId = owner.activeMaterialBatchId;
      }
      const saved = store.put('projects', projectProjection(next)); changed(); return saved;
    });
  }
  function migrate() {
    store.transaction(() => {
      for (const original of store.list('projects')) {
        const project = ensure(original), firstId = project.materialBatches[0].id;
        const conversationTasks = new Set(store.list('tasks').filter(row => row.projectId === project.id || row.conversationId === project.conversationId).map(row => row.id));
        for (const table of ['planVersions', 'batchRuns', 'batchOutputs', 'tasks', 'messages', 'assets']) {
          for (const row of store.list(table)) {
            if (row.projectId === project.id || row.conversationId === project.conversationId || conversationTasks.has(row.taskId)) {
              const parent = row.runId && store.get('batchRuns', row.runId) || row.taskId && store.get('tasks', row.taskId);
              const materialBatchId = row.materialBatchId || parent?.materialBatchId || firstId;
              const functionBatchId = project.materialBatches.find(batch => batch.id === materialBatchId)?.functionBatchId;
              const batch = project.materialBatches.find(list => list.id === materialBatchId);
              const materialSnapshot = table === 'planVersions' && !row.materialSnapshot ? { materialBatchId, functionBatchId, name: batch.name, number: batch.number,
                ...structuredClone(fields(batch)), expectedCount: row.expectedCount, materialsRevision: row.materialsRevision ?? batch.materialsRevision } : row.materialSnapshot;
              if (row.materialBatchId !== materialBatchId || row.functionBatchId !== functionBatchId || materialSnapshot !== row.materialSnapshot) store.put(table, { ...row, materialBatchId, functionBatchId, ...(materialSnapshot ? { materialSnapshot } : {}) });
            }
          }
        }
        // Only legacy records acquire initial result choices. Reopening modern
        // data must never resurrect a rejected candidate or change a pinned source.
        if (!original.materialBatches) {
          for (const output of store.list('batchOutputs').filter(row => row.projectId === project.id).reverse()) recordSuccess(output);
        }
      }
    });
  }
  function original(output) {
    const seen = new Set();
    while (output.reusedFrom) {
      if (seen.has(output.id)) fail('图片来源存在循环。');
      seen.add(output.id);
      output = store.get('batchOutputs', output.reusedFrom);
      if (!output) fail('图片原始输出不存在。');
    }
    const run = store.get('batchRuns', output.runId), item = run?.items?.find(row => row.itemId === output.itemId);
    if (!run || !item) fail('图片原始快照不存在。');
    return { output, run, item };
  }
  function snapshot(output) {
    const { run, item } = original(output);
    return { prompt: item.finalPrompt, size: item.size, quality: run.quality, referenceAssetIds: item.referenceAssetIds,
      referenceHashes: item.referenceHashes, modelBindingId: run.modelBindingId, modelId: run.modelSnapshot?.modelId,
      modelName: run.modelSnapshot?.name, providerId: run.providerSnapshot?.id, providerName: run.providerSnapshot?.name,
      baseUrl: run.providerSnapshot?.baseUrl, ...(run.providerSnapshot?.localOnly ? { localOnly: true } : {}),
      planVersionId: item.source?.planVersionId || run.planVersionId, planVersion: item.source?.planVersion || run.planVersion,
      materialBatchId: run.materialBatchId, runId: run.id, ...(item.source ? { source: item.source } : {}) };
  }
  function outputView(output) {
    return output ? { ...output, snapshot: snapshot(output), missing: !output.assetId || !assetValid(output.assetId) } : null;
  }
  const outputVersion = output => output?.planVersionId || (output && store.get('batchRuns', output.runId)?.planVersionId);
  function current(project, itemId, versionId) {
    let selection = versionId ? project.versionResultSelections?.[versionId]?.[itemId] : project.resultSelections?.[itemId];
    if (versionId && !selection && !Object.hasOwn(project.versionResultSelections || {}, versionId)) {
      const legacy = project.resultSelections?.[itemId], output = legacy && store.get('batchOutputs', legacy.outputId);
      if (legacy && (legacy.type === 'reuse' ? legacy.targetPlanVersionId === versionId : outputVersion(output) === versionId)) selection = legacy;
      // Old databases kept one pointer, but retained adoption evidence on outputs.
      if (!selection) {
        const adopted = store.list('batchOutputs').find(row => row.projectId === project.id && row.materialBatchId === project.materialBatchId &&
          row.itemId === itemId && outputVersion(row) === versionId && project.outputChoices?.[row.id] === 'adopt');
        if (adopted) selection = { outputId: adopted.id, type: 'generated', chosenAt: adopted.updatedAt || adopted.createdAt };
      }
    }
    const output = selection && store.get('batchOutputs', selection.outputId);
    return { selection, output, valid: Boolean(output?.generationStatus === 'succeeded' && output.assetId && assetValid(output.assetId)) };
  }
  function selectedResult(project, versionId, itemId, selection, updateLegacy = true) {
    const version = versionId && store.get('planVersions', versionId);
    // Legacy original-snapshot runs may point at a source document in another
    // list. Keep their legacy choice without inventing a target-version link.
    if (version?.materialBatchId !== project.materialBatchId || !version.items.some(item => item.itemId === itemId)) versionId = undefined;
    let selections = project.versionResultSelections?.[versionId];
    if (versionId && !Object.hasOwn(project.versionResultSelections || {}, versionId)) {
      selections = Object.fromEntries((store.get('planVersions', versionId)?.items || []).flatMap(item => {
        const prior = current(project, item.itemId, versionId).selection;
        return prior ? [[item.itemId, prior]] : [];
      }));
    }
    return { ...project, ...(updateLegacy ? { resultSelections: { ...project.resultSelections, [itemId]: selection } } : {}),
      ...(versionId ? { versionResultSelections: { ...project.versionResultSelections,
        [versionId]: { ...selections, [itemId]: selection } } } : {}) };
  }
  function recordSuccess(output) {
    if (output.generationStatus !== 'succeeded' || !output.assetId || !assetValid(output.assetId)) return;
    if (!store.get('projects', output.projectId)) return;
    const project = scoped(output.projectId, output.materialBatchId, true), versionId = outputVersion(output);
    const version = store.get('planVersions', versionId);
    if (version?.materialBatchId !== project.materialBatchId || !version.items.some(item => item.itemId === output.itemId)) {
      if (project.resultSelections?.[output.itemId]) return;
    }
    if (current(project, output.itemId, versionId).selection) return;
    const selection = { outputId: output.id, type: 'generated', chosenAt: now() };
    save({ ...selectedResult(project, versionId, output.itemId, selection, !project.resultSelections?.[output.itemId]),
      outputChoices: { ...project.outputChoices, [output.id]: 'adopt' } }, true);
  }
  function instructionOverride(project, versionId, itemId) {
    return (project.instructionOverrides || []).find(row => row.versionId === versionId && row.itemId === itemId) || null;
  }
  function effectiveItems(project, version) {
    return version.items.map(item => {
      const override = instructionOverride(project, version.id, item.itemId);
      return override ? { ...item, finalPrompt: override.finalPrompt } : item;
    });
  }
  function setInstructionOverride(project, record) {
    const instructionOverrides = (project.instructionOverrides || []).filter(row => row.versionId !== record.versionId || row.itemId !== record.itemId);
    instructionOverrides.push(record);
    return save({ ...project, instructionOverrides });
  }
  function sourceVersion(project) {
    return store.list('planVersions').filter(row => row.projectId === project.id && row.materialBatchId === project.materialBatchId && !row.deletedAt && !row.supersededBy).sort((a, b) => b.version - a.version)[0] || null;
  }
  function resultScope(input) {
    const selected = scoped(input.projectId, input.materialBatchId, true);
    if (!input.versionId) return { project: selected, version: sourceVersion(selected) };
    const version = store.get('planVersions', checkId(input.versionId));
    if (version?.supersededBy) fail('图片指令文档已更新，请使用当前内容。');
    if (!version || version.deletedAt || !sameFunction(selected, version)) fail('文档版本不属于此功能批次或已删除。');
    return { project: scoped(selected.id, version.materialBatchId, true), version };
  }
  function results(input) {
    const { project, version } = resultScope(input);
    // A retired composite still owns paid outputs in history. Do not append
    // it to the live inventory through the unscoped legacy results API.
    const versionId = input.versionId || (version?.supersedes ? version.id : undefined);
    const effective = version ? effectiveItems(project, version) : [];
    const outputs = store.list('batchOutputs').filter(row => row.projectId === project.id && row.materialBatchId === project.materialBatchId && (!versionId || outputVersion(row) === versionId));
    const ids = versionId ? effective.map(row => row.itemId) : [...new Set([...(project.materials || []).map(row => row.id), ...effective.map(row => row.itemId), ...outputs.map(row => row.itemId), ...Object.keys(project.resultSelections || {})])];
    const runs = store.list('batchRuns').filter(run => run.projectId === project.id && run.materialBatchId === project.materialBatchId && (!versionId || run.planVersionId === versionId));
    const items = ids.map(itemId => {
      const live = project.materials.find(row => row.id === itemId);
      const snapshot = versionId && version.materialSnapshot?.materials;
      const approved = live && snapshot && version.materialListId === project.activeMaterialListId &&
        !version.deletedAt && (project.draftVersionId || project.confirmedVersionId) === version.id &&
        savedDescription(project, version, live, { instructionOverride }, store);
      const material = snapshot && !approved ? snapshot.find(row => row.id === itemId) : live;
      const instruction = effective.find(row => row.itemId === itemId);
      const { selection, output, valid } = current(project, itemId, versionId);
      const history = outputs.filter(row => row.itemId === itemId).map(row => ({ ...outputView(row), choice: project.outputChoices?.[row.id] || null }));
      const candidates = history.filter(row => row.generationStatus === 'succeeded' && row.id !== output?.id && !row.reusedFrom && !row.choice);
      const latest = history.at(-1);
      const active = runs.flatMap(run => run.items || []).find(row => row.itemId === itemId && ['queued', 'running'].includes(row.status));
      return { itemId, name: instruction?.name || material?.name || itemId, material: material || null, instruction: instruction || null,
        currentOutputId: output?.id || null, currentAssetId: output?.assetId || null, currentOutput: outputView(output),
        source: selection ? { ...selection, projectId: output?.projectId, materialBatchId: output?.materialBatchId, itemId: output?.itemId } : null,
        status: active?.status || (valid ? 'succeeded' : latest?.generationStatus || 'pending'), missing: Boolean(output && !valid), candidates, history };
    });
    return { projectId: project.id, materialBatchId: project.materialBatchId, ...(versionId ? { versionId } : {}), items };
  }
  function editable(project) {
    if (project.archived) fail('请先恢复归档项目。');
    if (store.list('tasks').some(task => sameFunction(project, task) && ['queued', 'running'].includes(task.status)) ||
        store.list('batchRuns').some(run => sameFunction(project, run) && ['running', 'pausing'].includes(run.status))) fail('当前功能批次还有活动请求，请结束后再选择结果。');
  }
  function selectVersion(input) {
    const saved = store.transaction(() => {
      const project = scoped(input.projectId, input.materialBatchId); editable(project);
      if (input.revision !== project.materialsRevision) fail('素材清单已更新，请刷新后重新选择。');
      const list = project.materialLists.find(row => row.id === checkId(input.materialListId));
      if (!list) fail('素材清单版本不属于此批次。');
      const rows = list.materials.map(row => ({ ...structuredClone(row), selected: current(project, row.id).valid ? false : row.selected }));
      return save({ ...project, activeMaterialListId: list.id, materials: rows, materialsRevision: project.materialsRevision + 1,
        materialsConfirmedRevision: null, expectedCount: rows.filter(row => row.selected).length || null, updatedAt: now() });
    });
    changed(); return saved;
  }
  function choose(input) {
    const { project } = resultScope(input); editable(project);
    const versionId = input.versionId || outputVersion(store.get('batchOutputs', input.outputId));
    const output = store.get('batchOutputs', checkId(input.outputId));
    if (!output || output.projectId !== project.id || output.materialBatchId !== project.materialBatchId || output.itemId !== input.itemId || versionId && outputVersion(output) !== versionId) fail('输出不属于所选文档版本或素材批次。');
    if (!['adopt', 'keep'].includes(input.action)) fail('请选择采用或保留当前图片。');
    if (output.generationStatus !== 'succeeded' || !output.assetId || !assetValid(output.assetId)) fail('只能采用或拒绝成功且文件有效的图片。');
    if (input.action === 'keep' && project.outputChoices?.[output.id] === 'adopt') return results(input);
    const selection = { outputId: output.id, type: 'generated', chosenAt: now() };
    save({ ...(input.action === 'adopt' ? selectedResult(project, versionId, input.itemId, selection, !input.versionId || !project.resultSelections?.[input.itemId]) : project),
      outputChoices: { ...project.outputChoices, [output.id]: input.action } }, true);
    changed(); return results(input);
  }
  function reuse(input) {
    const { project, version: viewedVersion } = resultScope(input); editable(project); checkId(input.itemId);
    const source = store.get('batchOutputs', checkId(input.sourceOutputId));
    if (!source || source.projectId !== project.id || source.generationStatus !== 'succeeded' || !source.assetId || !assetValid(source.assetId)) fail('来源必须是本项目成功且有效的图片。');
    const origin = scoped(project.id, source.materialBatchId, true), sourceVersionId = outputVersion(source);
    const sourceSelection = current(origin, source.itemId, sourceVersionId).selection;
    if (sourceSelection?.outputId !== source.id || sourceSelection.type !== 'generated') fail('来源图片尚未在其文档版本中采用，请先采用。');
    const handedOff = project.generationVersionId && store.get('planVersions', project.generationVersionId);
    const version = input.versionId ? viewedVersion : handedOff && !handedOff.deletedAt && !handedOff.supersededBy && handedOff.materialBatchId === project.materialBatchId ? handedOff : sourceVersion(project);
    const item = version?.items?.find(row => row.itemId === input.itemId);
    if (!item) fail('目标素材需要已有指令以核对尺寸与关联。');
    if (snapshot(source)?.size !== item.size) fail('来源与目标素材尺寸不兼容。');
    const selection = { outputId: source.id, type: 'reuse', chosenAt: now(), targetPlanVersionId: version.id, targetSize: item.size };
    save(selectedResult(project, version.id, input.itemId, selection, !input.versionId || !project.resultSelections?.[input.itemId] || project.generationVersionId === version.id), true);
    changed(); return results(input);
  }
  return { ensure, scoped, sameFunction, editable, save, migrate, current, original, snapshot, recordSuccess, instructionOverride, effectiveItems, setInstructionOverride, results, handlers: {
    'project.materials.selectVersion': selectVersion,
    'project.batch.create': create, 'project.batch.select': select, 'project.batch.delete': input => remove(input),
    'project.functionBatch.create': createFunction, 'project.functionBatch.select': selectFunction, 'project.functionBatch.delete': input => remove(input, true),
    'batch.results': results, 'batch.output.choose': choose, 'project.material.reuse': reuse,
  } };
}
module.exports = { createMaterialBatches, FIELDS };
