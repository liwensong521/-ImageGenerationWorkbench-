'use strict';

const { contextChecksum, materialSignature } = require('./planning-chat.cjs');
const { currentDocument } = require('./current-document.cjs');

// The inventory description has a 4000 UTF-16 unit limit, unlike the full
// prompt (32000). Never silently break a surrogate pair or truncate the prompt.
function materialDescription(prompt) {
  if (prompt.length <= 4000) return prompt;
  const suffix = '…（完整内容见图片指令文档）';
  return prompt.slice(0, 4000 - suffix.length).replace(/[\uD800-\uDBFF]$/, '') + suffix;
}

function currentBinding(project, version, details, materials) {
  const row = project.materials?.find(row => row.id === details.itemId);
  return contextChecksum([project.id, project.materialBatchId, project.activeBatchId, project.activeMaterialListId,
    project.draftVersionId, project.confirmedVersionId, project.generationVersionId, version.id, version.contentChecksum,
    details.itemId, details.outputId, details.assetId, row && materialSignature([row]),
    materials.instructionOverride(project, version.id, details.itemId)]);
}

function assertCurrentPromptRows(project, version, itemIds, store, fail) {
  const owner = project.materialBatches.find(b => b.id === project.materialBatchId);
  if (!owner || owner.deleted || project.activeBatchId !== project.materialBatchId || !version.confirmedAt ||
      version.supersededBy || version.deletedAt || (project.draftVersionId || project.confirmedVersionId) !== version.id) {
    fail('只能确认当前批次已确认文档中的新指令，请刷新后核对。');
  }
  if (!project.activeMaterialListId && !project.materials.length && !version.materialListId) return;
  if (currentDocument(project, store.list('planVersions'))?.id !== version.id ||
      itemIds.some(itemId => !project.materials.some(row => row.id === itemId))) {
    fail('当前素材清单或对应条目已变化，请重新核对。');
  }
}

// The caller owns the transaction containing the matching approval evidence.
// Keep the current logical document/list IDs, immutable snapshots and selections.
function savePromptApproval(project, version, approvals, materials, store, stamp) {
  const byItem = new Map(approvals.map(row => [row.itemId, row]));
  const rows = project.materials.map(row => {
    const edit = byItem.get(row.id);
    return edit ? { ...row, description: materialDescription(edit.finalPrompt) } : row;
  });
  const proof = {
    confirmedListId: project.activeMaterialListId || null,
    confirmedRevision: project.materialsRevision + (rows.some((row, i) => row.description !== project.materials[i].description) ? 1 : 0),
    alignedBeforeConfirm: revisionMatches(project, version, materials, store),
  };
  const instructionOverrides = (project.instructionOverrides || []).filter(row => row.versionId !== version.id || !byItem.has(row.itemId));
  instructionOverrides.push(...approvals.map(row => ({ ...row, versionId: version.id, updatedAt: stamp })));
  materials.save({ ...project, instructionOverrides, updatedAt: stamp, materials: rows, materialsRevision: proof.confirmedRevision,
    materialsConfirmedRevision: project.materialsConfirmedRevision === project.materialsRevision ? proof.confirmedRevision : null });
  return proof;
}

// Accept only the corresponding saved approval evidence, not a legacy run
// whose prompt override did not also update the live material description.
function savedDescription(project, version, row, materials, store) {
  const override = materials.instructionOverride(project, version.id, row.id);
  if (!override || row.description !== materialDescription(override.finalPrompt)) return null;
  if (override.sourceRunId) {
    const run = store.get('batchRuns', override.sourceRunId), proof = run?.manualPromptApproval;
    return run?.manualPromptEdit === true && run.projectId === project.id && run.materialBatchId === project.materialBatchId &&
      run.planVersionId === version.id && proof?.confirmedListId === project.activeMaterialListId &&
      proof.itemIds?.includes(row.id) && run.items.some(item => item.itemId === row.id && item.finalPrompt === override.finalPrompt)
      ? proof : null;
  }
  if (!override.sourceTaskId) return null;
  const task = store.get('tasks', override.sourceTaskId);
  const message = task?.assistantMessageId && store.get('messages', task.assistantMessageId);
  const proof = message?.refinement;
  return task?.status === 'succeeded' && task.projectId === project.id && task.materialBatchId === project.materialBatchId &&
    message?.taskId === task.id && proof?.confirmedAt && proof.versionId === version.id && proof.itemId === row.id &&
    proof.confirmedListId === project.activeMaterialListId && proof.finalPrompt === override.finalPrompt ? proof : null;
}

// Bridge an immutable plan snapshot to its saved, same-document prompt edits.
// A selection, rename, reorder, new reference, or later list-only edit must
// still invalidate normal planning/review, even if some other row was confirmed.
function revisionMatches(project, version, materials, store) {
  if (version.materialsRevision === project.materialsRevision) return true;
  const prior = version.materialSnapshot?.materials;
  if (!version.confirmedAt || !project.activeMaterialListId || version.materialListId !== project.activeMaterialListId ||
      !prior?.length || prior.length !== project.materials?.length) return false;
  let last = false;
  for (const [i, row] of project.materials.entries()) {
    const old = prior[i];
    if (materialSignature([{ ...row, description: old.description }]) !== materialSignature([old])) return false;
    const proof = savedDescription(project, version, row, materials, store);
    if (row.description !== old.description && !proof) return false;
    if (proof?.confirmedRevision === project.materialsRevision && proof.alignedBeforeConfirm === true) last = true;
  }
  return last;
}

module.exports = { materialDescription, currentBinding, savedDescription, revisionMatches, assertCurrentPromptRows, savePromptApproval };
