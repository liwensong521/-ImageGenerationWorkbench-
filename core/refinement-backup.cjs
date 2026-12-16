'use strict';

const { isDeepStrictEqual } = require('node:util');
const { validPrompt } = require('./material-refinement.cjs');
const { splitCount } = require('./material-split.cjs');

// Validate immutable refinement evidence; current selections and drafts may have
// legitimately changed since a conversation, including in deleted source lists.
function checkRefinementRelations(maps, { fail, checkId, object }) {
  const required = (table, id) => { checkId(id); const row = maps[table].get(id); if (!row) fail('备份素材修改关联记录不存在。'); return row; };
  const sameScope = (row, task) => row.projectId === task.projectId && row.materialBatchId === task.materialBatchId;
  const requests = new Map(), applied = new Set();
  for (const task of maps.tasks.values()) {
    const previous = requests.get(task.requestId);
    if (previous && (previous.purpose === 'material-refine' || task.purpose === 'material-refine')) fail('备份素材修改请求标识重复。');
    requests.set(task.requestId, task);
    if (task.purpose !== 'material-refine') {
      if (Object.hasOwn(task.snapshot, 'refinement')) fail('备份普通任务含有素材修改关联。');
      continue;
    }
    const details = task.snapshot.refinement;
    if (!object(details) || task.snapshot.kind !== 'chat' || !Number.isSafeInteger(task.materialsRevision) || task.materialsRevision < 0 || !validPrompt(details.basePrompt)) fail('备份素材修改快照无效。');
    for (const field of ['itemId', 'outputId', 'versionId', 'assetId']) checkId(details[field]);
    checkId(task.requestId);
    const project = required('projects', task.projectId), version = required('planVersions', details.versionId), output = required('batchOutputs', details.outputId);
    const batch = project.materialBatches?.find(row => row.id === task.materialBatchId);
    if (Object.hasOwn(details, 'confirmationSource') && !/^[0-9a-f]{64}$/.test(details.confirmationSource)) fail('备份单图确认来源无效。');
    if (!batch || task.conversationId !== project.conversationId || task.itemId !== details.itemId || !sameScope(version, task) || !version.items.some(row => row.itemId === task.itemId) || details.versionChecksum !== version.contentChecksum) fail('备份素材修改文档或条目关联无效。');
    const selection = details.selection, origin = project.materialBatches.find(row => row.id === output.materialBatchId);
    if (!object(selection) || !['generated', 'reuse'].includes(selection.type) || selection.outputId !== output.id || !Number.isFinite(Date.parse(selection.chosenAt)) || output.projectId !== project.id || output.generationStatus !== 'succeeded' || output.assetId !== details.assetId || origin?.outputChoices[output.id] !== 'adopt') fail('备份素材修改原图采用关联无效。');
    if (selection.type === 'generated' && (!sameScope(output, task) || output.itemId !== task.itemId)) fail('备份素材修改原图不属于当前条目。');
    let generated = output; const seen = new Set();
    while (generated.reusedFrom) {
      if (seen.has(generated.id)) fail('备份素材修改原图来源循环。');
      seen.add(generated.id); generated = required('batchOutputs', generated.reusedFrom);
    }
    const run = required('batchRuns', generated.runId), item = run.items.find(row => row.itemId === generated.itemId);
    if (run.projectId !== project.id || !item || item.finalPrompt !== details.basePrompt) fail('备份素材修改原图实际指令不一致。');
    if (selection.type === 'reuse') {
      const targets = selection.targetPlanVersionId ? [required('planVersions', selection.targetPlanVersionId)] : [...maps.planVersions.values()].filter(row => Date.parse(row.createdAt) <= Date.parse(selection.chosenAt));
      if (!targets.some(target => sameScope(target, task) && target.items.some(row => row.itemId === task.itemId && row.size === item.size)) || selection.targetSize !== undefined && selection.targetSize !== item.size) fail('备份素材修改复用原图接受关联无效。');
    }
    const analysis = task.snapshot.analysisAssetIds;
    const sourceIds = [version.materialSnapshot, batch, ...batch.materialLists || []].flatMap(list => list?.materials?.find(row => row.id === task.itemId)?.sourceAssetIds || []);
    if (!Array.isArray(analysis) || analysis[0] !== details.assetId || analysis.length > 4 ||
        analysis.slice(1).some(id => !sourceIds.includes(id) || !maps.assets.has(id))) fail('备份素材修改视觉上下文关联无效。');
    if (details.split) {
      const parent = version.items.find(row => row.itemId === task.itemId);
      if (!version.confirmedAt || !details.split.count || details.split.count !== splitCount(task.snapshot.prompt, parent.name) ||
          !/^[a-f0-9]{64}$/.test(details.split.guard)) fail('备份素材拆分授权无效。');
    }
    for (const [field, role] of [['userMessageId', 'user'], ['assistantMessageId', 'assistant']]) {
      const message = required('messages', task[field]);
      if (message.taskId !== task.id || message.role !== role || message.conversationId !== task.conversationId || message.materialBatchId !== task.materialBatchId || message.refinementItemId !== task.itemId) fail('备份素材修改对话条目关联无效。');
      if (role === 'user' && (!isDeepStrictEqual(message.assetIds, [details.assetId]) || message.content !== task.snapshot.prompt)) fail('备份素材修改用户消息上下文无效。');
    }
  }
  for (const message of maps.messages.values()) {
    const task = maps.tasks.get(message.taskId);
    if (message.refinementItemId === undefined && message.refinement === undefined && message.materialSplit === undefined && task?.purpose !== 'material-refine') continue;
    if (task?.purpose !== 'material-refine' || message.refinementItemId !== task.itemId || ![task.userMessageId, task.assistantMessageId].includes(message.id)) fail('备份素材修改消息任务关联无效。');
    const suggestion = message.refinement, details = task.snapshot.refinement;
    if (suggestion && ['confirmedAt', 'confirmedRevision', 'confirmedListId', 'confirmedScope', 'alignedBeforeConfirm'].some(k => Object.hasOwn(suggestion, k))) {
      const version = required('planVersions', details.versionId);
      const owner = required('projects', task.projectId).materialBatches.find(b => b.id === task.materialBatchId);
      if (message.planVersionId || !version.confirmedAt || typeof suggestion.confirmedAt !== 'string' ||
          !Number.isFinite(Date.parse(suggestion.confirmedAt)) || !Number.isSafeInteger(suggestion.confirmedRevision) ||
          suggestion.confirmedRevision < 0 || !/^[0-9a-f]{64}$/.test(suggestion.confirmedScope) ||
          typeof suggestion.alignedBeforeConfirm !== 'boolean' ||
          version.materialListId && version.materialListId !== suggestion.confirmedListId ||
          suggestion.confirmedListId !== null && !owner?.materialLists?.some(list => list.id === suggestion.confirmedListId)) {
        fail('备份单图确认回执无效。');
      }
    }
    if (suggestion !== undefined && (details.split || !object(suggestion) || task.status !== 'succeeded' || message.status !== 'succeeded' || message.role !== 'assistant' || !validPrompt(suggestion.finalPrompt) || ['itemId', 'outputId', 'versionId'].some(field => suggestion[field] !== details[field]))) fail('备份素材修改建议关联或完整指令无效。');
    if (message.materialSplit !== undefined && (!details.split || !message.planVersionId || message.role !== 'assistant' ||
        message.status !== 'succeeded' || !Array.isArray(message.materialSplit?.itemIds))) fail('备份素材拆分回执无效。');
    if (message.planVersionId) {
      const version = required('planVersions', message.planVersionId);
      if ((!suggestion && !message.materialSplit) || version.sourceTaskId !== task.id) fail('备份素材修改应用文档关联无效。');
    }
  }
  for (const run of maps.batchRuns.values()) {
    if (run.refinementTaskId === undefined) continue;
    const task = required('tasks', run.refinementTaskId), details = task.snapshot?.refinement, message = maps.messages.get(task.assistantMessageId), suggestion = message?.refinement;
    if (task.purpose !== 'material-refine' || task.status !== 'succeeded' || run.projectId !== task.projectId || run.materialBatchId !== task.materialBatchId || run.planVersionId !== details?.versionId || !sameScope(run, task) || run.items.length !== 1 || run.items[0].itemId !== details.itemId || run.items[0].finalPrompt !== suggestion?.finalPrompt) fail('备份素材修改生成运行与任务关联无效。');
  }
  // Generic document revisions (unlike splits) may retain the item count.
  // Validate both directions and detect cycles in linear time.
  const checked = new Set();
  for (const version of maps.planVersions.values()) {
    const path = new Set();
    let cursor = version;
    while (cursor && !checked.has(cursor.id)) {
      if (path.has(cursor.id)) fail('备份原位修订历史存在循环。');
      path.add(cursor.id);
      cursor = cursor.supersededBy ? required('planVersions', cursor.supersededBy) : null;
    }
    for (const id of path) checked.add(id);
    if (version.revisionKind !== undefined && !version.supersedes) fail('备份原位修订缺少前序文档。');
    if (version.manualItemIds !== undefined && (!Array.isArray(version.manualItemIds) ||
        new Set(version.manualItemIds).size !== version.manualItemIds.length ||
        version.manualItemIds.some(id => !version.items.some(row => row.itemId === id)))) fail('备份手动指令条目无效。');
    if (Object.hasOwn(version, 'supersededBy') || Object.hasOwn(version, 'supersededAt')) {
      const successor = required('planVersions', version.supersededBy);
      if (version.deletedAt || successor.supersedes !== version.id || !sameScope(successor, version) ||
          version.functionBatchId !== successor.functionBatchId || successor.version !== version.version ||
          !Number.isFinite(Date.parse(version.supersededAt))) fail('备份原位修订历史关联无效。');
      const kind = successor.revisionKind;
      if (kind !== undefined) {
        if (!['manual', 'planning', 'refine', 'update', 'rewrite'].includes(kind) ||
            version.supersededAt !== successor.revisionAt || version.materialListId && successor.materialListId !== version.materialListId) fail('备份原位修订清单或时间无效。');
        if (kind === 'manual') {
          if (successor.sourceTaskId) fail('备份手动修订不应包含任务。');
        } else {
          const source = required('tasks', successor.sourceTaskId), context = source.snapshot?.planContext;
          if (!sameScope(successor, source) || source.status !== 'succeeded' ||
              (kind === 'refine' ? source.purpose !== 'material-refine' || source.snapshot.refinement.versionId !== version.id :
               kind === 'planning' ? source.purpose !== 'planning-chat' || !context?.planningDelta :
               !['plan', 'planning-chat'].includes(source.purpose) || context?.documentBinding?.versionId !== version.id ||
               (kind === 'rewrite') !== (context?.freshDocument === true))) fail('备份原位修订任务关联无效。');
        }
      } else {
        const source = required('tasks', successor.sourceTaskId);
        if (!version.confirmedAt || !successor.confirmedAt || version.supersededAt !== successor.confirmedAt ||
            successor.items.length <= version.items.length || source.purpose !== 'material-refine' ||
            source.snapshot?.refinement?.versionId !== version.id || source.snapshot.refinement.split?.inPlace !== true ||
            !required('messages', source.assistantMessageId).materialSplit?.inPlace) fail('备份原位拆分历史关联无效。');
      }
    }
    if (Object.hasOwn(version, 'supersedes') && required('planVersions', version.supersedes).supersededBy !== version.id) {
      fail('备份原位修订的前序文档无效。');
    }
    const task = maps.tasks.get(version.sourceTaskId);
    if (task?.purpose !== 'material-refine') continue;
    const message = required('messages', task.assistantMessageId), base = required('planVersions', task.snapshot.refinement.versionId);
    if (task.status !== 'succeeded' || (!message.refinement && !message.materialSplit) || message.planVersionId !== version.id || !sameScope(version, task) || applied.has(task.id)) fail('备份素材修改应用版本或幂等关联无效。');
    applied.add(task.id);
    if (message.materialSplit) {
      const ids = message.materialSplit.itemIds, parent = base.items.find(row => row.itemId === task.itemId);
      const proof = task.snapshot.refinement, split = proof.split;
      // Earlier packages created a separate numbered document and inventory.
      // Keep those backups readable without accepting half-linked successors.
      if (split.inPlace !== undefined || message.materialSplit.inPlace !== undefined || version.version === base.version) {
        if (split.inPlace !== true || message.materialSplit.inPlace !== true || base.supersededBy !== version.id ||
            base.version !== version.version || base.supersededAt !== version.confirmedAt ||
            !version.materialListId || message.materialSplit.materialListId !== version.materialListId ||
            split.materialListId !== null && split.materialListId !== version.materialListId ||
            message.materialSplit.originalAssetId !== proof.assetId || message.materialSplit.originalOutputId !== proof.outputId) {
          fail('备份原位拆分版本、素材清单或原图证据无效。');
        }
      }
      const rows = version.materialSnapshot?.materials || [], children = version.items.filter(row => ids.includes(row.itemId));
      const expectedIds = base.items.flatMap(row => row.itemId === parent.itemId ? ids : [row.itemId]);
      if (!version.confirmedAt || version.confirmedModelBindingId !== base.confirmedModelBindingId ||
          version.materialsRevision !== task.materialsRevision + 1 || version.materialSnapshot?.materialsConfirmedRevision !== version.materialsRevision ||
          !isDeepStrictEqual(version.items.map(row => row.itemId), expectedIds) || !isDeepStrictEqual(children.map(row => row.itemId), ids) ||
          task.snapshot.refinement.split.count !== ids.length || ids.includes(parent.itemId) || rows.some(row => row.id === parent.itemId) ||
          children.some(child => child.size !== parent.size || !isDeepStrictEqual(child.referenceAssetIds, parent.referenceAssetIds) ||
            !rows.some(row => row.selected && row.id === child.itemId && row.name === child.name && row.description === child.scene)) ||
          rows.filter(row => row.selected).length !== version.items.length || version.items.some(item => !rows.some(row => row.selected && row.id === item.itemId))) {
        fail('备份拆分指令、清单与原条目关联无效。');
      }
      continue;
    }
    const overrides = version.supersedes === base.id
      ? required('projects', task.projectId).materialBatches.find(row => row.id === task.materialBatchId)?.instructionOverrides || [] : [];
    const expectedItems = base.items.map(item => {
      const override = overrides.find(row => row.versionId === base.id && row.itemId === item.itemId);
      return { ...item, finalPrompt: item.itemId === task.itemId ? message.refinement.finalPrompt : override?.finalPrompt ?? item.finalPrompt };
    });
    if (!isDeepStrictEqual(version.items, expectedItems) || ['schemaVersion', 'title', 'commonRequirements', 'expectedCount', 'questions', 'materialsRevision'].some(field => !isDeepStrictEqual(version[field], base[field]))) fail('备份素材修改版本必须仅替换一个条目的完整指令。');
  }
}
module.exports = { checkRefinementRelations };
