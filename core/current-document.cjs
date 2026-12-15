'use strict';
const { contextChecksum, materialSignature } = require('./planning-chat.cjs');
const { stripCommonPrefix, buildFinalPrompt } = require('./plan.cjs');

// A document belongs to a list by identity, not its visible ordinal. The
// version ID is immutable execution evidence, not the logical document ID.
function currentDocument(project, versions) {
  if (!project.activeMaterialListId) return null;
  const rows = versions.filter(v => !v.deletedAt && !v.supersededBy && v.projectId === project.id &&
    v.materialBatchId === project.materialBatchId);
  const exact = rows.filter(v => v.materialListId === project.activeMaterialListId);
  const ids = items => JSON.stringify(items.map(row => row.id).sort());
  const candidates = exact.length ? exact : rows.filter(v => !v.materialListId && project.materialLists.length === 1 &&
    v.materialSnapshot?.materials?.length && ids(v.materialSnapshot.materials) === ids(project.materials));
  return candidates.find(v => v.id === project.draftVersionId) || candidates.find(v => v.id === project.confirmedVersionId)
    || candidates.sort((a, b) => b.version - a.version)[0] || null;
}

function binding(project, version, materials) {
  return { materialListId: project.activeMaterialListId || null, versionId: version?.id || null,
    contentChecksum: version?.contentChecksum || null, planningRevision: version?.planningRevision || null,
    signature: contextChecksum([version?.confirmedAt, version && materials.effectiveItems(project, version),
      project.summary, project.referenceAssetIds, project.materialsRevision, materialSignature(project.materials)]) };
}

function protectedPrompts(project, version, materials) {
  return new Set([...(version.manualItemIds || []),
    ...version.items.filter(item => materials.instructionOverride(project, version.id, item.itemId)).map(item => item.itemId)]);
}

// Selection changes alone never delete a saved prompt or force its regeneration.
// A locally edited prompt is authoritative even after its material is reworded.
function targets(project, version, materials, rewrite) {
  const saved = new Map(version.items.map(item => [item.itemId, item]));
  const rows = new Map((version.materialSnapshot?.materials || []).map(row => [row.id, row]));
  const manual = protectedPrompts(project, version, materials);
  const signature = row => row && materialSignature([{ ...row, selected: false }]);
  return project.materials.filter(row => {
    const prior = saved.get(row.id);
    if (rewrite) return prior || row.selected;
    if (!row.selected) return false;
    return !prior || !prior.finalPrompt.trim() || !manual.has(row.id) && signature(rows.get(row.id)) !== signature(row);
  }).map(row => row.id);
}

// Take only authorized changes, never the model's unrelated rows or numbering.
// Keep the original shared prefix; an incremental request is not a global edit.
function mergeChanges(project, version, materials, plan, ids) {
  const prior = materials.effectiveItems(project, version);
  const changed = new Map(plan.items.filter(item => ids.includes(item.itemId)).map(item => [item.itemId, item]));
  const prefix = item => ({ ...item, finalPrompt: buildFinalPrompt(version.commonRequirements,
    { finalPrompt: stripCommonPrefix(plan.commonRequirements, item.finalPrompt) }) });
  const items = prior.map(item => {
    const next = changed.get(item.itemId);
    changed.delete(item.itemId);
    return next ? { ...prefix(next), number: item.number } : item;
  });
  let number = Math.max(0, ...prior.map(item => item.number));
  for (const item of changed.values()) items.push({ ...prefix(item), number: ++number });
  return { ...plan, title: version.title, commonRequirements: version.commonRequirements, expectedCount: items.length, items };
}

function rewritePreview(project, version, materials, plan) {
  const before = new Map(materials.effectiveItems(project, version).map(item => [item.itemId, item]));
  const after = new Map(plan.items.map(item => [item.itemId, item]));
  const changes = [];
  const describe = row => row ? [row.number + '. ' + row.name, row.group, row.scene, row.size,
    row.referenceAssetIds?.join('、'), row.finalPrompt].filter(Boolean).join('\n') : '';
  const add = (itemId, name, before, after) => { if (before !== after) changes.push({ itemId, name, before, after }); };
  add('document', '文档标题与公共要求', version.title + '\n' + version.commonRequirements, plan.title + '\n' + plan.commonRequirements);
  add('questions', '待确认问题', version.questions.join('\n'), plan.questions.join('\n'));
  for (const itemId of new Set([...before.keys(), ...after.keys()])) {
    add(itemId, '「' + (after.get(itemId) || before.get(itemId)).name + '」', describe(before.get(itemId)), describe(after.get(itemId)));
  }
  return { ...binding(project, version, materials), materialsRevision: project.materialsRevision,
    checksum: contextChecksum(plan), changes };
}

module.exports = { currentDocument, binding, protectedPrompts, targets, mergeChanges, rewritePreview };
