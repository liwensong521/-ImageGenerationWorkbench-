'use strict';
const assert = require('node:assert/strict');

module.exports = async function verifyIndependentDocuments(context, { projectId, first, second, secondVersionId }) {
  const { evaluate, invoke, check, click, waitFor, screenshot, checks } = context;
  const q = JSON.stringify;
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
  await click('[data-batch-action="tab"][data-tab="run"]');
  await check(`batchUI.current().runVersionId===${q(before.versionId)} && !document.querySelector('[data-batch-field=materialBatchId]')`, 'switching materials preserves sent revision, generation settings, manual selection and execution history');
  await screenshot('independent-generation');
  await evaluate(`batchUI.click({batchAction:'open-document',versionId:${q(secondVersionId)}})`);
  await check(`batchUI.state.batchId===${q(second)} && batchUI.current().runVersionId===${q(before.versionId)}`, 'opening another document keeps materials and pending generation unchanged');
  await click('[data-batch-action="fork"]');
  await waitFor('!batchUI.current().busy', 'fork independent revision');
  const draft = (await invoke('project.get', { id: projectId })).draftVersionId;
  assert.notEqual(draft, secondVersionId);
  assert.equal((await invoke('project.get', { id: projectId })).generationVersionId, before.versionId);
  await evaluate(`(() => { const i=document.querySelector('[data-batch-field=commonRequirements]'); i.value+=' 独立编辑验证'; i.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  await setList(first); await setList(second);
  await click('[data-batch-action="results-tab"][data-tab="document"]');
  await check(`batchUI.state.versionId===${q(draft)} && document.querySelector('[data-batch-field=commonRequirements]').value.includes('独立编辑验证')`, 'unsaved document editing survives switching both source lists');
  await click('[data-batch-action="save-document"]');
  await waitFor('!batchUI.current().busy', 'save independent revision');
  assert.equal((await invoke('project.get', { id: projectId })).generationVersionId, before.versionId);
  await check(`batchUI.current().runVersionId===${q(before.versionId)}`, 'saving another revision does not send it to generation');
  // Return to the existing confirmed revision and make the handoff explicit.
  await evaluate(`batchUI.click({batchAction:'open-document',versionId:${q(secondVersionId)}})`);
  await click('[data-batch-action="confirm"]');
  await waitFor('!batchUI.current().busy', 'explicit handoff');
  assert.equal((await invoke('project.get', { id: projectId })).generationVersionId, secondVersionId);
  await check(`batchUI.current().runVersionId===${q(secondVersionId)} && batchUI.current().batchSize===7`, 'only explicit send replaces generation revision and retains its settings');
  checks.push('independent document fork, editing, save and handoff verified through real renderer controls');
};
