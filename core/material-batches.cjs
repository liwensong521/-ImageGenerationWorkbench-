'use strict';

const crypto = require('node:crypto');
const now = () => new Date().toISOString();
const fail = message => { throw Object.assign(new Error(message), { safe: true }); };
const checkId = value => { if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) fail('素材批次或结果 ID 无效。'); return value; };
const FIELDS = ['materials', 'materialsRevision', 'materialsConfirmedRevision', 'materialLists', 'activeMaterialListId', 'draftVersionId', 'confirmedVersionId', 'candidate',
  'referenceAssetIds', 'summary', 'expectedCount', 'sourceSnapshot', 'resultSelections', 'outputChoices'];
const fields = value => Object.fromEntries(FIELDS.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
function emptyBatch(number, name = `V${number}`) {
  return { id: crypto.randomUUID(), number, name, materials: [], materialLists: [], activeMaterialListId: null, materialsRevision: 0, materialsConfirmedRevision: null,
    draftVersionId: null, confirmedVersionId: null, candidate: null, referenceAssetIds: [], summary: '', expectedCount: null,
    sourceSnapshot: [], resultSelections: {}, outputChoices: {}, createdAt: now() };
}
function projectProjection(project) {
  const active = project.materialBatches.find(batch => batch.id === project.activeBatchId);
  if (!active || active.deletedAt) fail('素材批次已删除或不存在，请刷新后重新选择。');
  const result = { ...project, ...fields(active) };
  delete result.materialBatchId;
  return result;
}

// The project row is the transaction boundary. Scoped copies carry an internal
// materialBatchId; saving them always merges into the latest row, not the active
// tab captured before an asynchronous request.
function createMaterialBatches({ store, changed, assetValid }) {
  function get(projectId) {
    const project = store.get('projects', checkId(projectId));
    if (!project) fail('项目已不存在。');
    return project;
  }
  function withHistory(batch) {
    let next = batch;
    if (!Array.isArray(batch.materialLists) || !batch.materialLists.length && batch.materials?.length) {
      const entry = batch.materials?.length ? { id: crypto.randomUUID(), number: 1, materials: structuredClone(batch.materials), sourceTaskId: null, createdAt: now() } : null;
      next = { ...batch, materialLists: entry ? [entry] : [], activeMaterialListId: entry?.id || null };
    }
    // A list owns its count; projects without a list still support manual planning.
    return next.materialLists.length ? { ...next, expectedCount: next.materials.filter(row => row.selected).length || null } : next;
  }
  function ensure(project) {
    if (Array.isArray(project.materialBatches) && project.materialBatches.length) {
      // Compatibility writers may still persist only the old active projection.
      const active = project.materialBatches.find(row => row.id === project.activeBatchId);
      if (!active) fail('当前素材批次不存在。');
      const materialBatches = project.materialBatches.map(row => withHistory(row.id === active.id ? { ...row, ...fields(project) } : row));
      const next = projectProjection({ ...project, materialBatches });
      if (JSON.stringify(next) === JSON.stringify(project)) return project;
      return store.put('projects', next);
    }
    const first = withHistory({ ...emptyBatch(1), ...fields(project) });
    return store.put('projects', projectProjection({ ...project, materialBatches: [first], activeBatchId: first.id }));
  }
  function scoped(projectId, batchId, allowDeleted = false) {
    const project = ensure(get(projectId));
    const targetId = batchId === undefined ? project.activeBatchId : checkId(batchId);
    const batch = project.materialBatches.find(row => row.id === targetId);
    if (!batch) fail('素材批次不属于此项目。');
    if (batch.deletedAt && !allowDeleted) fail('素材批次已删除。');
    return { ...project, ...fields(batch), materialBatchId: batch.id };
  }
  function save(value) {
    if (!store.get('projects', value.id)) return ensure(value);
    const project = ensure(get(value.id));
    const batchId = value.materialBatchId || project.activeBatchId;
    const target = project.materialBatches.find(row => row.id === batchId);
    if (!target || target.deletedAt) fail('素材批次已删除或不存在。');
    const metadata = Object.fromEntries(Object.entries(value).filter(([key]) => !FIELDS.includes(key) && !['materialBatches', 'activeBatchId', 'materialBatchId'].includes(key)));
    const materialBatches = project.materialBatches.map(row => {
      if (row.id !== batchId) return row;
      const next = withHistory({ ...row, ...fields(value) });
      return { ...next, materialLists: next.materialLists.map(list => list.id === next.activeMaterialListId ? { ...list, materials: structuredClone(next.materials) } : list) };
    });
    return store.put('projects', projectProjection({ ...project, ...metadata, materialBatches }));
  }
  function create(input) {
    checkId(input.requestId);
    const project = ensure(get(input.projectId));
    const existing = store.list('projects').flatMap(row => (row.materialBatches || []).map(batch => ({ projectId: row.id, ...batch }))).find(row => row.requestId === input.requestId);
    if (existing) {
      if (existing.projectId !== project.id) fail('请求标识已被其他项目使用。');
      return project;
    }
    if (project.archived) fail('请先恢复归档项目。');
    if (input.name !== undefined && (typeof input.name !== 'string' || !input.name.trim() || input.name.length > 100)) fail('批次名称不能为空且最多 100 个字符。');
    const next = { ...emptyBatch(Math.max(...project.materialBatches.map(row => row.number)) + 1, input.name?.trim()), requestId: input.requestId };
    const saved = store.put('projects', projectProjection({ ...project, materialBatches: [...project.materialBatches, next], activeBatchId: next.id, updatedAt: now() }));
    changed(); return saved;
  }
  function remove(input) {
    const saved = store.transaction(() => {
      const project = ensure(get(input.projectId));
      const batch = project.materialBatches.find(row => row.id === checkId(input.materialBatchId));
      if (!batch) fail('素材批次不属于此项目。');
      if (batch.deletedAt) return project;
      editable(project);
      const materialBatches = project.materialBatches.map(row => row.id === batch.id ? { ...row, deletedAt: now() } : row);
      let activeBatchId = project.activeBatchId;
      if (activeBatchId === batch.id) {
        let next = materialBatches.filter(row => !row.deletedAt).sort((a, b) => b.number - a.number)[0];
        if (!next) { next = emptyBatch(Math.max(...materialBatches.map(row => row.number)) + 1); materialBatches.push(next); }
        activeBatchId = next.id;
      }
      return store.put('projects', projectProjection({ ...project, materialBatches, activeBatchId, updatedAt: now() }));
    });
    changed(); return saved;
  }
  function select(input) {
    const project = ensure(get(input.projectId));
    checkId(input.batchId);
    const saved = store.put('projects', projectProjection({ ...project, activeBatchId: input.batchId, updatedAt: now() }));
    changed(); return saved;
  }
  function migrate() {
    store.transaction(() => {
      for (const original of store.list('projects')) {
        const project = ensure(original), firstId = project.materialBatches[0].id;
        const conversationTasks = new Set(store.list('tasks').filter(row => row.projectId === project.id || row.conversationId === project.conversationId).map(row => row.id));
        for (const table of ['planVersions', 'batchRuns', 'batchOutputs', 'tasks', 'messages', 'assets']) {
          for (const row of store.list(table)) {
            if (!row.materialBatchId && (row.projectId === project.id || row.conversationId === project.conversationId || conversationTasks.has(row.taskId))) {
              const parent = row.runId && store.get('batchRuns', row.runId) || row.taskId && store.get('tasks', row.taskId);
              store.put(table, { ...row, materialBatchId: parent?.materialBatchId || firstId });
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
      baseUrl: run.providerSnapshot?.baseUrl, planVersionId: item.source?.planVersionId || run.planVersionId, planVersion: item.source?.planVersion || run.planVersion,
      materialBatchId: run.materialBatchId, runId: run.id, ...(item.source ? { source: item.source } : {}) };
  }
  function outputView(output) {
    return output ? { ...output, snapshot: snapshot(output), missing: !output.assetId || !assetValid(output.assetId) } : null;
  }
  function current(project, itemId) {
    const selection = project.resultSelections?.[itemId];
    const output = selection && store.get('batchOutputs', selection.outputId);
    return { selection, output, valid: Boolean(output?.generationStatus === 'succeeded' && output.assetId && assetValid(output.assetId)) };
  }
  function recordSuccess(output) {
    if (output.generationStatus !== 'succeeded' || !output.assetId || !assetValid(output.assetId)) return;
    if (!store.get('projects', output.projectId)) return;
    const project = scoped(output.projectId, output.materialBatchId, true);
    const batch = project.materialBatches.find(row => row.id === project.materialBatchId);
    const run = store.get('batchRuns', output.runId), item = run?.items?.find(row => row.itemId === output.itemId);
    const version = store.get('planVersions', item?.source?.planVersionId || run?.planVersionId);
    if (batch.deletedAt || version?.deletedAt) return;
    if (project.resultSelections?.[output.itemId]) return;
    save({ ...project, resultSelections: { ...project.resultSelections, [output.itemId]: { outputId: output.id, type: 'generated', chosenAt: now() } },
      outputChoices: { ...project.outputChoices, [output.id]: 'adopt' } });
  }
  function results(input) {
    const project = scoped(input.projectId, input.materialBatchId, true);
    const versionId = project.draftVersionId || project.confirmedVersionId;
    const version = versionId && store.get('planVersions', versionId);
    const outputs = store.list('batchOutputs').filter(row => row.projectId === project.id && row.materialBatchId === project.materialBatchId);
    const ids = [...new Set([...(project.materials || []).map(row => row.id), ...(version?.items || []).map(row => row.itemId), ...outputs.map(row => row.itemId), ...Object.keys(project.resultSelections || {})])];
    const items = ids.map(itemId => {
      const material = project.materials.find(row => row.id === itemId), instruction = version?.items.find(row => row.itemId === itemId);
      const { selection, output, valid } = current(project, itemId);
      const history = outputs.filter(row => row.itemId === itemId).map(row => ({ ...outputView(row), choice: project.outputChoices?.[row.id] || null }));
      const candidates = history.filter(row => row.generationStatus === 'succeeded' && row.id !== output?.id && !row.reusedFrom && !row.choice);
      const latest = history.at(-1);
      const active = store.list('batchRuns').filter(run => run.projectId === project.id && run.materialBatchId === project.materialBatchId)
        .flatMap(run => run.items || []).find(row => row.itemId === itemId && ['queued', 'running'].includes(row.status));
      return { itemId, name: instruction?.name || material?.name || itemId, material: material || null, instruction: instruction || null,
        currentOutputId: output?.id || null, currentAssetId: output?.assetId || null, currentOutput: outputView(output),
        source: selection ? { ...selection, projectId: output?.projectId, materialBatchId: output?.materialBatchId, itemId: output?.itemId } : null,
        status: active?.status || (valid ? 'succeeded' : latest?.generationStatus || 'pending'), missing: Boolean(output && !valid), candidates, history };
    });
    return { projectId: project.id, materialBatchId: project.materialBatchId, items };
  }
  function editable(project) {
    if (project.archived) fail('请先恢复归档项目。');
    if (store.list('tasks').some(task => (task.projectId === project.id || task.conversationId === project.conversationId) && ['queued', 'running'].includes(task.status)) ||
        store.list('batchRuns').some(run => run.projectId === project.id && ['running', 'pausing'].includes(run.status))) fail('项目还有活动请求，请结束后再选择结果。');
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
    const project = scoped(input.projectId, input.materialBatchId); editable(project);
    const output = store.get('batchOutputs', checkId(input.outputId));
    if (!output || output.projectId !== project.id || output.materialBatchId !== project.materialBatchId || output.itemId !== input.itemId) fail('输出不属于此素材或批次。');
    if (!['adopt', 'keep'].includes(input.action)) fail('请选择采用或保留当前图片。');
    if (output.generationStatus !== 'succeeded' || !output.assetId || !assetValid(output.assetId)) fail('只能采用或拒绝成功且文件有效的图片。');
    // A previously adopted output may remain pinned by another batch. Keeping
    // the current result does not revoke that historical adoption.
    if (input.action === 'keep' && project.outputChoices?.[output.id] === 'adopt') return results(input);
    save({ ...project, outputChoices: { ...project.outputChoices, [output.id]: input.action },
      ...(input.action === 'adopt' ? { resultSelections: { ...project.resultSelections, [input.itemId]: { outputId: output.id, type: 'generated', chosenAt: now() } } } : {}) });
    changed(); return results(input);
  }
  function reuse(input) {
    const project = scoped(input.projectId, input.materialBatchId); editable(project); checkId(input.itemId);
    const source = store.get('batchOutputs', checkId(input.sourceOutputId));
    if (!source || source.projectId !== project.id || source.generationStatus !== 'succeeded' || !source.assetId || !assetValid(source.assetId)) fail('来源必须是本项目成功且有效的图片。');
    const origin = scoped(project.id, source.materialBatchId, true);
    if (origin.resultSelections?.[source.itemId]?.outputId !== source.id || origin.resultSelections[source.itemId].type !== 'generated') fail('来源图片尚未被采用，请先在来源批次采用。');
    const versionId = project.draftVersionId || project.confirmedVersionId;
    const version = versionId && store.get('planVersions', versionId);
    const item = version?.items?.find(row => row.itemId === input.itemId);
    if (!item) fail('目标素材需要已有指令以核对尺寸与关联。');
    if (snapshot(source)?.size !== item.size) fail('来源与目标素材尺寸不兼容。');
    save({ ...project, resultSelections: { ...project.resultSelections, [input.itemId]: { outputId: source.id, type: 'reuse', chosenAt: now(), targetPlanVersionId: version.id, targetSize: item.size } } });
    changed(); return results(input);
  }
  return { ensure, scoped, save, migrate, editable, current, original, snapshot, recordSuccess, results, handlers: {
    'project.materials.selectVersion': selectVersion,
    'project.batch.delete': remove, 'project.batch.create': create, 'project.batch.select': select, 'batch.results': results, 'batch.output.choose': choose, 'project.material.reuse': reuse,
  } };
}
module.exports = { createMaterialBatches, FIELDS };
