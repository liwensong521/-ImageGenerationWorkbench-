'use strict';
const assert = require('node:assert/strict');

module.exports = async function verifyIndependentDocuments(context, { projectId, first, second, secondVersionId }) {
  const { evaluate, invoke, check, click, waitFor, screenshot, checks } = context;
  const q = JSON.stringify;
  // The scenario mounted an empty project, then handed off through IPC. The
  // renderer-local runVersionId is optional; check it and the authoritative
  // server handoff independently so an empty local value cannot mask a change.
  const snapshot = () => invoke('project.get', { id: projectId });
  const sent = (await snapshot()).generationVersionId;
  assert.ok(sent);
  const firstDoc = await invoke('plan.get', { projectId, materialBatchId: first, versionId: sent });
  assert.equal(firstDoc.materialBatchId, first); assert.ok(firstDoc.confirmedAt);
  const secondDoc = await invoke('plan.get', { projectId, materialBatchId: second, versionId: secondVersionId });
  assert.equal(secondDoc.materialBatchId, second); assert.ok(secondDoc.confirmedAt);
  assert.notEqual(sent, secondVersionId);
  const before = await evaluate(`(() => { const d=batchUI.current(); d.batchSize=7; return {versionId:d.runVersionId, selected:[...d.selected], runId:d.runId}; })()`);
  const setList = async id => {
    await click('[data-batch-action="tab"][data-tab="plan"]');
    await click('[data-batch-action="results-tab"][data-tab="materials"]');
    await evaluate(`(() => { const s=document.querySelector('[data-batch-field=materialBatchId]'); s.value=${q(id)}; s.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await waitFor(`data.projects.find(p=>p.id===${q(projectId)}).activeBatchId===${q(id)} && !batchUI.current().busy`, 'independent material navigation');
  };
  await setList(second);
  const after = await evaluate('(() => { const d=batchUI.current(); return {versionId:d.runVersionId, selected:[...d.selected], runId:d.runId, batchSize:d.batchSize}; })()');
  assert.deepEqual(after, { ...before, batchSize: 7 });
  assert.equal((await snapshot()).generationVersionId, sent);
  await click('[data-batch-action="tab"][data-tab="run"]');
  await check(`batchUI.current().runVersionId===${q(before.versionId)} && !document.querySelector('[data-batch-field=materialBatchId]')`, 'switching materials preserves sent revision, generation settings, manual selection and execution history');
  await screenshot('independent-generation');
  await evaluate(`batchUI.click({batchAction:'open-document',versionId:${q(secondVersionId)}})`);
  await check(`batchUI.state.batchId===${q(second)} && batchUI.current().runVersionId===${q(before.versionId)}`, 'opening another document keeps materials and pending generation unchanged');
  assert.equal((await snapshot()).generationVersionId, sent);
  await click('[data-batch-action="fork"]');
  await waitFor('!batchUI.current().busy', 'fork independent revision');
  const forked = await snapshot(), draft = forked.draftVersionId;
  assert.notEqual(draft, secondVersionId);
  assert.equal(forked.generationVersionId, sent);
  assert.equal(await evaluate('batchUI.current().runVersionId'), before.versionId);
  const editing = await invoke('plan.get', { projectId, materialBatchId: second, versionId: draft });
  assert.equal(editing.supersedes, secondVersionId); assert.equal(editing.version, secondDoc.version);
  assert.equal(editing.materialBatchId, second); assert.equal(editing.materialListId, secondDoc.materialListId);
  await evaluate(`(() => { const i=document.querySelector('[data-batch-field=commonRequirements]'); i.value+=' 独立编辑验证'; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await setList(first); await setList(second);
  await click('[data-batch-action="results-tab"][data-tab="document"]');
  await check(`batchUI.state.versionId===${q(draft)} && document.querySelector('[data-batch-field=commonRequirements]').value.includes('独立编辑验证')`, 'unsaved document editing survives switching both source lists');
  await click('[data-batch-action="save-document"]');
  await waitFor('!batchUI.current().busy', 'save independent revision');
  const saved = await snapshot();
  assert.equal(saved.generationVersionId, sent);
  await check(`batchUI.current().runVersionId===${q(before.versionId)}`, 'saving another revision does not send it to generation');
  // Manual edits replace the physical snapshot in place, not the logical
  // document. Confirm the saved revision, never its superseded source.
  const savedId = saved.draftVersionId;
  assert.ok(savedId); assert.notEqual(savedId, draft);
  const edited = await invoke('plan.get', { projectId, materialBatchId: second, versionId: savedId });
  assert.equal(edited.supersedes, draft); assert.equal(edited.version, secondDoc.version);
  assert.equal(edited.materialBatchId, second); assert.equal(edited.materialListId, secondDoc.materialListId);
  assert.match(edited.commonRequirements, /独立编辑验证/); assert.ok(!edited.confirmedAt);
  await evaluate(`batchUI.click({batchAction:'open-document',versionId:${q(savedId)}})`);
  await evaluate(`(() => { const model=document.querySelector('[data-batch-field=documentModel]');
    model.value=${q(secondDoc.confirmedModelBindingId)}; model.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  await check(`batchUI.state.versionId===${q(savedId)} && !document.querySelector('[data-batch-action=confirm]').disabled`, 'saved logical revision is ready for explicit confirmation');
  await click('[data-batch-action="confirm"]');
  await waitFor('!batchUI.current().busy', 'explicit handoff');
  assert.equal((await snapshot()).generationVersionId, savedId);
  const confirmed = await invoke('plan.get', { projectId, materialBatchId: second, versionId: savedId });
  assert.ok(confirmed.confirmedAt); assert.equal(confirmed.confirmedModelBindingId, secondDoc.confirmedModelBindingId);
  await check(`batchUI.current().runVersionId===${q(savedId)} && batchUI.current().batchSize===7`, 'only explicit send replaces generation revision and retains its settings');
  checks.push('independent document fork, editing, save and handoff verified through real renderer controls');
};
