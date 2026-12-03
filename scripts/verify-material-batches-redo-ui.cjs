// User-facing redo flows on the real renderer; invoked by the isolated lifecycle runner.
module.exports = async function verifyRedoUI(context, fixture) {
  const { assert, evaluate, invoke, click, waitFor, service, calls, checks, screenshot } = context;
  const { projectId, materialBatchId, itemId, adoptedOutputId, providerId } = fixture;
  const field = async (key, value) => evaluate(`(() => { const control=document.querySelector('[data-batch-field="'+${JSON.stringify(key)}+'"]'); if(!control) throw Error('Missing field '+${JSON.stringify(key)}); control.value=${JSON.stringify(value)}; control.dispatchEvent(new Event('change',{bubbles:true})); })()`);
  const readResults = () => invoke('batch.results', { projectId, materialBatchId });
  const alternate = await invoke('model.save', { providerId, name: '另一个当前模型（验证）', modelId: 'verify-alternate', kind: 'image', sizes: ['1024x1024'], referenceImages: true });
  await evaluate('refresh()');
  await click('[data-batch-action="run-settings"]');
  await field('imageModel', alternate.id);
  await click('[data-batch-action="pick-directory"]');
  await waitFor('!batchUI.current().busy && Boolean(batchUI.current().authorizationId)', 'native directory capability selected');
  const before = await readResults();
  const originalSnapshots = before.items.map(row => ({ itemId: row.itemId, outputId: row.currentOutputId, prompt: row.currentOutput.snapshot.prompt, modelId: row.currentOutput.snapshot.modelId }));
  for (const row of before.items) await click(`[data-batch-select="${row.itemId}"]`);
  const requestsBefore = calls.filter(call => call.kind === 'image').length;
  const runsBefore = await evaluate('data.batchRuns.length');
  await click('[data-batch-action="redo-original-selected"]');
  await waitFor('document.getElementById("confirm-dialog").open', 'original snapshot redo requires explicit cost confirmation');
  assert.equal(calls.filter(call => call.kind === 'image').length, requestsBefore);
  await click('#confirm-ok');
  await waitFor(`data.batchRuns.length>${runsBefore} && !batchUI.current().busy`, 'original snapshot run accepted');
  await service.whenIdle(); await evaluate('refresh()');
  const originalCalls = calls.filter(call => call.kind === 'image').slice(requestsBefore);
  assert.equal(originalCalls.length, originalSnapshots.length);
  assert.deepEqual(originalCalls.map(call => [call.modelId, call.prompt]).sort(), originalSnapshots.map(row => [row.modelId, row.prompt]).sort());
  const redone = await readResults();
  for (const row of redone.items) {
    assert.equal(row.currentOutputId, originalSnapshots.find(source => source.itemId === row.itemId).outputId);
    assert.equal(row.candidates.length, 1);
  }
  checks.push('multi-item original redo confirms cost and uses each original model and prompt despite changed current settings');
  await click(`[data-batch-action="result-detail"][data-item-id="${itemId}"]`);
  await click(`[data-batch-action="compare"][data-item-id="${itemId}"]`);
  await screenshot('original-redo-comparison');
  for (const row of redone.items) {
    await click(`[data-batch-action="compare-item"][data-item-id="${row.itemId}"]`);
    await click(`[data-batch-action="choose-output"][data-output-id="${row.candidates[0].id}"][data-choice="keep"]`);
    await waitFor('!batchUI.current().busy', 'keep original image completes');
  }
  await click('[data-batch-action="close-compare"]');
  assert.equal((await readResults()).items.find(row => row.itemId === itemId).currentOutputId, adoptedOutputId);
  checks.push('keep-original comparison resolves candidates without changing adopted outputs');

  const keptOutputId = redone.items.find(row => row.itemId === itemId).candidates[0].id;
  const callsBeforeHistory = calls.length;
  await click(`[data-batch-action="result-detail"][data-item-id="${itemId}"]`);
  await click('.batch-output-history > summary');
  await click(`.batch-output-history [data-batch-action="choose-output"][data-output-id="${keptOutputId}"][data-choice="adopt"]`);
  await waitFor('!batchUI.current().busy', 'previously rejected historical candidate can be adopted');
  assert.equal((await readResults()).items.find(row => row.itemId === itemId).currentOutputId, keptOutputId);
  await click('.batch-output-history > summary');
  await click(`.batch-output-history [data-batch-action="choose-output"][data-output-id="${adoptedOutputId}"][data-choice="adopt"]`);
  await waitFor('!batchUI.current().busy', 'earlier adopted image can be restored from history');
  assert.equal((await readResults()).items.find(row => row.itemId === itemId).currentOutputId, adoptedOutputId);
  assert.equal(calls.length, callsBeforeHistory);
  checks.push('history allows adopting a kept candidate and restoring the prior image without a model request');

  await click('[data-batch-action="clear-selection"]');
  await click(`[data-batch-select="${itemId}"]`);
  await click('[data-batch-action="edit-selected"]');
  const editedPrompt = '仅调整此头像框：银白细线、浅青中心，透明背景。';
  await evaluate(`(() => { const input=document.querySelector('[data-batch-edit-prompt="${itemId}"]'); input.value=${JSON.stringify(editedPrompt)}; input.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  const editRequestsBefore = calls.filter(call => call.kind === 'image').length;
  const editRunsBefore = await evaluate('data.batchRuns.length');
  await click('[data-batch-action="generate-edited"]');
  await waitFor('document.getElementById("confirm-dialog").open', 'edited redo requires explicit confirmation');
  assert.equal(calls.filter(call => call.kind === 'image').length, editRequestsBefore);
  await click('#confirm-ok');
  await waitFor(`data.batchRuns.length>${editRunsBefore} && !batchUI.current().busy`, 'edited single-item run accepted');
  await service.whenIdle(); await evaluate('refresh()');
  const editedCalls = calls.filter(call => call.kind === 'image').slice(editRequestsBefore);
  assert.equal(editedCalls.length, 1); assert.equal(editedCalls[0].prompt, editedPrompt); assert.equal(editedCalls[0].modelId, 'verify-alternate');
  const afterEdit = await readResults(), editedRow = afterEdit.items.find(row => row.itemId === itemId);
  assert.equal(editedRow.currentOutputId, adoptedOutputId); assert.equal(editedRow.candidates.length, 1);
  assert(afterEdit.items.filter(row => row.itemId !== itemId).every(row => row.candidates.length === 0));
  checks.push('edit-selected saves a new instruction revision and generates only that item with explicitly chosen current model');
  await click(`[data-batch-action="result-detail"][data-item-id="${itemId}"]`);
  await click(`[data-batch-action="compare"][data-item-id="${itemId}"]`);
  await click(`[data-batch-action="choose-output"][data-output-id="${editedRow.candidates[0].id}"][data-choice="keep"]`);
  await waitFor('!batchUI.current().busy', 'edited candidate keep completes');
  await click('[data-batch-action="close-compare"]');
};
