'use strict';

const { isDeepStrictEqual } = require('node:util');
const { validPrompt } = require('./material-refinement.cjs');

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
    if (!isDeepStrictEqual(task.snapshot.analysisAssetIds, [details.assetId])) fail('备份素材修改视觉上下文关联无效。');
    for (const [field, role] of [['userMessageId', 'user'], ['assistantMessageId', 'assistant']]) {
      const message = required('messages', task[field]);
      if (message.taskId !== task.id || message.role !== role || message.conversationId !== task.conversationId || message.materialBatchId !== task.materialBatchId || message.refinementItemId !== task.itemId) fail('备份素材修改对话条目关联无效。');
      if (role === 'user' && (!isDeepStrictEqual(message.assetIds, [details.assetId]) || message.content !== task.snapshot.prompt)) fail('备份素材修改用户消息上下文无效。');
    }
  }
  for (const message of maps.messages.values()) {
    const task = maps.tasks.get(message.taskId);
    if (message.refinementItemId === undefined && message.refinement === undefined && task?.purpose !== 'material-refine') continue;
    if (task?.purpose !== 'material-refine' || message.refinementItemId !== task.itemId || ![task.userMessageId, task.assistantMessageId].includes(message.id)) fail('备份素材修改消息任务关联无效。');
    const suggestion = message.refinement, details = task.snapshot.refinement;
    if (suggestion !== undefined && (!object(suggestion) || task.status !== 'succeeded' || message.status !== 'succeeded' || message.role !== 'assistant' || !validPrompt(suggestion.finalPrompt) || ['itemId', 'outputId', 'versionId'].some(field => suggestion[field] !== details[field]))) fail('备份素材修改建议关联或完整指令无效。');
    if (message.planVersionId) {
      const version = required('planVersions', message.planVersionId);
      if (!suggestion || version.sourceTaskId !== task.id) fail('备份素材修改应用文档关联无效。');
    }
  }
  for (const version of maps.planVersions.values()) {
    const task = maps.tasks.get(version.sourceTaskId);
    if (task?.purpose !== 'material-refine') continue;
    const message = required('messages', task.assistantMessageId), base = required('planVersions', task.snapshot.refinement.versionId);
    if (task.status !== 'succeeded' || !message.refinement || message.planVersionId !== version.id || !sameScope(version, task) || applied.has(task.id) || version.version <= base.version) fail('备份素材修改应用版本或幂等关联无效。');
    applied.add(task.id);
    const expectedItems = base.items.map(item => item.itemId === task.itemId ? { ...item, finalPrompt: message.refinement.finalPrompt } : item);
    if (!isDeepStrictEqual(version.items, expectedItems) || ['schemaVersion', 'title', 'commonRequirements', 'expectedCount', 'questions', 'materialsRevision'].some(field => !isDeepStrictEqual(version[field], base[field]))) fail('备份素材修改版本必须仅替换一个条目的完整指令。');
  }
}
module.exports = { checkRefinementRelations };
