'use strict';

module.exports = async function verifyMaterialRefinement(context, { projectId, materialBatchId, itemId, chatModelId }) {
  const { assert, calls, checks, evaluate, invoke, click, waitFor, check, screenshot, setChatResponse, window } = context;
  window.setSize(1440, 960); await waitFor('innerWidth===1440', 'refinement desktop viewport');
  await evaluate('refresh()');
  await click('[data-batch-action="tab"][data-tab="run"]');
  await click('[data-batch-action="select-all"]');
  await check('document.querySelectorAll("[data-batch-select]:checked").length===2', 'select all chooses both produced and unproduced materials');
  await click('[data-batch-action="clear-selection"]');
  await check('document.querySelectorAll("[data-batch-select]:checked").length===0', 'deselect all clears the current list');
  await click('[data-batch-action="select-new"]');
  await check('document.querySelectorAll("[data-batch-select]:checked").length===1', 'select ungenerated selects the unproduced item');
  const getProject = () => invoke('project.get', { id: projectId });
  const scope = { projectId, materialBatchId };
  // Reproduce the saved empty selection on a confirmed list, independently of
  // the execution grid. A local confirmation must authorize exactly this image.
  const batchList = p => p.materialBatches.find(b => b.id === materialBatchId);
  const active = batchList(await getProject());
  await invoke('project.materials.update', { ...scope, revision: active.materialsRevision, selectedIds: [] });
  await evaluate('refresh()');
  const before = await getProject(), versionId = before.generationVersionId;
  const docs = () => invoke('plan.list', scope);
  const results = () => invoke('batch.results', { ...scope, versionId });
  const visibleDocs = await docs();
  const version = await invoke('plan.get', { ...scope, versionId });
  assert.ok(batchList(before).materials.length && batchList(before).materials.every(m => m.selected === false));
  const pointers = p => ({
    activeBatchId: p.activeBatchId, activeFunctionBatchId: p.activeFunctionBatchId, draft: p.draftVersionId,
    confirmed: p.confirmedVersionId, sent: p.generationVersionId, listReply: batchList(p).activeMaterialListId,
    listIds: p.materialBatches.map(b => b.id), materials: batchList(p).materials, revision: batchList(p).materialsRevision
  });
  assert.ok(versionId && version.confirmedAt);
  assert.equal(version.materialListId, batchList(before).activeMaterialListId);
  assert.equal(await evaluate('document.querySelector("[data-batch-field=resultVersionId]").value'), versionId);
  const initial = await results();
  const original = initial.items.find(row => row.itemId === itemId);
  const source = original.currentOutputId;
  assert.ok(source && original.currentAssetId && original.currentOutput.snapshot.prompt);
  assert.equal(original.source.type, 'reuse');
  const images = () => calls.filter(c => c.kind === 'image');
  const imagesBefore = images().length;
  // A separate document's unsent draft is covered by the independent-document
  // scenario. Do not edit this logical document merely to set up a discussion.
  async function unchanged() {
    const project = await getProject();
    assert.deepEqual(pointers(project), pointers(before));
    assert.deepEqual(batchList(project).instructionOverrides, batchList(before).instructionOverrides);
    assert.deepEqual(await docs(), visibleDocs);
    assert.deepEqual(await results(), initial);
    assert.equal(images().length, imagesBefore);
  }
  await click(`[data-batch-action="result-detail"][data-item-id="${itemId}"]`);
  await waitFor('document.querySelector(".batch-detail-image img")?.naturalWidth > 0', 'detail image decoded');
  // Use temporary image sources, not generated assets or the grid thumbnails.
  await check(`(async () => {
    const frame = document.querySelector('.batch-detail-image'), img = frame.querySelector('img');
    const source = img.src, canvas = document.createElement('canvas');
    try {
      for (const [w,h] of [[1024,1024],[1536,384],[384,1536],[24,24]]) {
        canvas.width = w; canvas.height = h; img.src = canvas.toDataURL(); await img.decode();
        const box = frame.getBoundingClientRect(), rect = img.getBoundingClientRect();
        const title = frame.nextElementSibling.getBoundingClientRect();
        if (rect.width < 1 || rect.height < 1 || rect.width > w || rect.height > h ||
            rect.left < box.left - .5 || rect.top < box.top - .5 ||
            rect.right > box.right + .5 || rect.bottom > box.bottom + .5 ||
            Math.abs(rect.width / rect.height - w / h) > .01 ||
            title.top < box.bottom + 10) return false;
      }
      return true;
    } finally { img.src = source; await img.decode(); }
  })()`, 'detail fits square, landscape, portrait and small images without upscaling, cropping or covering the title');
  await screenshot('material-detail-fit');
  await click('[data-batch-action="refine-open"]');
  const input = async text => evaluate(`(() => { const el=document.querySelector('[data-batch-refine-field="prompt"]'); el.value=${JSON.stringify(text)}; el.dispatchEvent(new Event('input',{bubbles:true})); })()`);
  const waitTurn = () => waitFor('!batchUI.current().busy && data.tasks.filter(t=>t.purpose==="material-refine").length>0 && data.tasks.filter(t=>t.purpose==="material-refine").every(t=>t.status==="succeeded")', 'material refinement reply');
  setChatResponse({ reply: '我会减少装饰，保留整体轮廓。', finalPrompt: '浅金头像框，减少装饰，保持轮廓，透明背景。' });
  await input('这个头像框装饰少一点，整体形状保持。'); await click('[data-batch-action="refine-send"]'); await waitTurn();
  await check('document.querySelector(".refinement-suggestion").textContent.includes("减少装饰")', 'first AI suggestion is visible beside the original image');
  await check('/已完成|已回复/.test(document.getElementById("batch-notice").textContent) && !/正在整理/.test(document.getElementById("batch-notice").textContent)', 'request banner reflects the completed single-image reply');
  const turns = async () => (await invoke('state.get')).tasks.filter(t =>
    t.projectId === projectId && t.materialBatchId === materialBatchId && t.purpose === 'material-refine');
  const checkTurnScope = ({ snapshot: { refinement: r } }) => {
    assert.equal(r.versionId, versionId); assert.equal(r.versionChecksum, version.contentChecksum);
    assert.equal(r.draftVersionId, before.draftVersionId); assert.equal(r.itemId, itemId);
    assert.equal(r.outputId, source); assert.equal(r.assetId, original.currentAssetId);
    assert.equal(r.basePrompt, original.currentOutput.snapshot.prompt);
  };
  checkTurnScope((await turns())[0]); await unchanged();
  setChatResponse({ reply: '已保留减少装饰的要求，并把边框调细。', finalPrompt: '浅金头像框，减少装饰，边框极细，保持轮廓，透明背景。' });
  await input('边框再细一点。'); await click('[data-batch-action="refine-send"]');
  await waitFor('data.tasks.filter(t=>t.purpose==="material-refine").length===2 && data.tasks.filter(t=>t.purpose==="material-refine").every(t=>t.status==="succeeded") && !batchUI.current().busy', 'second refinement reply');
  await check('document.querySelectorAll(".refinement-message.user").length===2 && document.querySelector(".refinement-suggestion").textContent.includes("边框极细")', 'multiple turns remain bound to this material with a full latest instruction');
  const discussion = await turns();
  assert.equal(discussion.length, 2); discussion.forEach(checkTurnScope);
  await unchanged();
  checks.push('both turns use the exact confirmed document and pinned-image request; discussion changes neither document nor list nor images');
  const checkPanel = async label => check(`(() => {
    const panel = document.querySelector('.with-refinement .batch-settings');
    const body = panel.querySelector('.refinement-body'), header = panel.querySelector('.refinement-source');
    const area = panel.getBoundingClientRect();
    const inPanel = el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && r.top >= area.top && r.bottom <= Math.min(innerHeight, area.bottom) &&
        r.left >= area.left && r.right <= area.right;
    };
    const before = header.getBoundingClientRect().top, top = body.scrollTop;
    body.scrollTop = top ? 0 : body.scrollHeight;
    const pinned = header.getBoundingClientRect().top === before; body.scrollTop = top;
    return pinned && body.clientHeight >= 100 && panel.scrollWidth <= panel.clientWidth + 1 &&
      ['.refinement-source img','.refinement-directory span','.refinement-controls select',
        '[data-batch-action=refine-send]','[data-batch-action=refine-generate]'].every(s => inPanel(panel.querySelector(s))) &&
      Boolean(panel.querySelector('.refinement-card [data-batch-action=refine-send]')) &&
      Boolean(panel.querySelector('.refinement-footer [data-batch-action=refine-generate]'));
  })()`, label);
  await checkPanel('desktop pins the current asset and keeps send separate from paid generation');
  await click('.refinement-hint summary');
  await check('document.querySelector(".refinement-hint").open && !document.querySelector("#material-refine-prompt").value', 'disclosing a split example does not fill or submit a request');
  await click('.refinement-hint summary'); await unchanged();
  await screenshot('material-refinement-desktop');
  window.setSize(900, 680); await waitFor('innerWidth===900', 'refinement narrow viewport');
  await screenshot('material-refinement-900');
  await check('document.documentElement.scrollWidth<=innerWidth && document.querySelector(".refinement-body").clientHeight>=100 && document.querySelector("[data-batch-action=refine-generate]").getBoundingClientRect().bottom <= innerHeight && document.querySelector("[data-batch-action=refine-send]").getBoundingClientRect().bottom <= innerHeight', 'narrow refinement keeps readable discussion and send/generate controls accessible without page overflow');
  await checkPanel('900px window retains the directory and composer below a scrollable discussion');
  window.setSize(1280,680); await waitFor('innerWidth===1280', 'short desktop inspector');
  await checkPanel('short desktop sidebar keeps model, directory and actions visible');
  await screenshot('material-refinement-short');
  window.setSize(1440,960); await waitFor('innerWidth===1440', 'restore refinement viewport');
  await click('[data-batch-action="pick-directory"]'); await waitFor('Boolean(batchUI.current().authorizationId) && !batchUI.current().busy', 'refinement output directory');
  await check('document.querySelector("[data-batch-action=refine-generate]").disabled && document.querySelector(".refinement-gate").textContent.includes("请确认新指令") && !document.querySelector("[data-batch-action=refine-confirm]").disabled', 'reused image and no checked materials: the local action stays available while generation is blocked');
  // Simulate persisted data from older builds, which sent acknowledgements
  // to chat even when there was already a complete, visible suggestion.
  for (const prompt of ['确认', '确认新指令']) {
    setChatResponse({ reply: '已收到你的确认。' });
    const ack = await invoke('project.material.chat', { ...scope, itemId, versionId, outputId: source,
      prompt, modelBindingId: chatModelId, requestId: context.randomUUID() });
    await waitFor(`(async () => (await window.workbench.invoke('state.get', {})).tasks.some(t=>t.id===${JSON.stringify(ack.id)} && t.status==="succeeded"))()`, 'legacy acknowledgement');
  }
  await evaluate('refresh()');
  await check('document.querySelectorAll(".refinement-message.user").length===4 && document.querySelector(".refinement-suggestion")?.textContent.includes("边框极细")', 'old acknowledgement-only replies preserve the last complete suggestion for this exact image');
  await unchanged();
  const requestCount = calls.length;
  await click('[data-batch-action="refine-confirm"]');
  await waitFor('!batchUI.current().busy && document.querySelector(".refinement-suggestion")?.textContent.includes("已确认并保存")', 'confirmed suggestion receipt');
  await waitFor('!document.querySelector("[data-batch-action=refine-generate]").disabled', 'single-image preview ready');
  await check('/已同步.*未生图/.test(document.getElementById("batch-notice").textContent)', 'the local save receipt takes priority over the earlier request banner');
  const confirmed = await getProject(), saved = batchList(confirmed);
  const confirmedDocs = await docs(), confirmedResults = await results();
  const updated = confirmedResults.items.find(row => row.itemId === itemId);
  const { materials, revision, ...ids } = pointers(before);
  assert.equal(saved.materialsRevision, revision + 1);
  assert.deepEqual(pointers(confirmed), { ...ids, materials: saved.materials, revision: saved.materialsRevision });
  assert.deepEqual(confirmedDocs.map(v => v.id), visibleDocs.map(v => v.id));
  assert.deepEqual(saved.materials.map(m => m.id), materials.map(m => m.id));
  assert.deepEqual(saved.materials.filter(m => m.id !== itemId), materials.filter(m => m.id !== itemId));
  assert.ok(saved.materials.every(m => m.selected === false));
  assert.match(updated.instruction.finalPrompt, /边框极细/);
  assert.equal(saved.materials.find(m => m.id === itemId).description, updated.instruction.finalPrompt);
  assert.equal(saved.instructionOverrides.find(i => i.versionId === versionId && i.itemId === itemId).finalPrompt, updated.instruction.finalPrompt);
  assert.deepEqual(updated.currentOutput, original.currentOutput);
  assert.deepEqual(updated.candidates, original.candidates);
  assert.equal(calls.length, requestCount);
  await check('document.querySelectorAll(".refinement-original pre")[1].textContent.includes("边框极细")', 'confirmation updates the current prompt on screen without altering the original image');
  await screenshot('material-refinement-local-confirm');
  async function savedOnce() {
    const latestProject = await getProject();
    assert.deepEqual(pointers(latestProject), pointers(confirmed));
    assert.deepEqual(batchList(latestProject).instructionOverrides, saved.instructionOverrides);
    assert.deepEqual(await docs(), confirmedDocs);
    assert.deepEqual(await results(), confirmedResults);
    assert.equal((await turns()).length, 4);
    assert.equal(calls.length, requestCount);
  }
  await input('确认新指令'); await click('[data-batch-action="refine-send"]');
  await waitFor('!batchUI.current().busy && !document.querySelector("#material-refine-prompt").value', 'repeat local acknowledgement');
  await savedOnce();
  checks.push('repeat local confirmation: same document and list IDs, no selection changes, no extra chat or image call');
  await click('[data-batch-action="tab"][data-tab="materials"]');
  await check(`document.querySelector('[data-batch-material="${itemId}"]').closest('label').textContent.includes("边框极细") &&
    document.querySelector('.material-instruction-state').textContent.includes("单图指令已同步") &&
    !document.querySelector('[data-batch-material]:checked')`, 'current materials shows only the confirmed scope and preserves all unchecked rows');
  await click('[data-batch-action="tab"][data-tab="doc"]');
  await check(`document.querySelector('[data-batch-field="versionId"]').value===${JSON.stringify(versionId)} &&
    document.querySelector('[data-batch-item="${itemId}"][data-item-field="finalPrompt"]').value.includes("边框极细")`, 'same live document shows the revised instruction when reopened');
  await click('[data-batch-action="tab"][data-tab="run"]');
  await click(`[data-batch-action="result-detail"][data-item-id="${itemId}"]`);
  await click('[data-batch-action="refine-open"]');
  await waitFor('!document.querySelector("[data-batch-action=refine-generate]").disabled', 'return to the confirmed single-image preview');
  await check('document.querySelector(".refinement-directory span").title === batchUI.current().directory && document.querySelector(".refinement-suggestion").textContent.includes(batchUI.current().directory)', 'output path remains available in full alongside the single-image review');
  await click('[data-batch-action="refine-generate"]'); await waitFor('document.getElementById("confirm-dialog").open', 'refinement cost confirmation');
  await click('#confirm-cancel'); await waitFor('!batchUI.current().busy','cancel refinement generation');
  await savedOnce();
  await click('[data-batch-action="refine-generate"]'); await waitFor('document.getElementById("confirm-dialog").open', 'refinement confirmation again');
  await click('#confirm-ok');
  await waitFor('!batchUI.current().busy && data.batchRuns.some(r=>r.status==="completed" && r.items.some(i=>i.finalPrompt.includes("边框极细")))', 'one-image refinement finishes');
  assert.equal(images().length, imagesBefore + 1);
  assert.match(images().at(-1).prompt, /边框极细/);
  const after = await getProject();
  assert.deepEqual(pointers(after), pointers(confirmed));
  assert.deepEqual(await docs(), confirmedDocs, 'the logical document and its immutable base snapshot remain');
  const next = await results(), edited = next.items.find(row => row.itemId === itemId);
  assert.equal(next.versionId, versionId);
  assert.match(edited.instruction.finalPrompt, /边框极细/);
  assert.deepEqual(next.items.filter(i => i.itemId !== itemId), initial.items.filter(i => i.itemId !== itemId));
  assert.equal(edited.currentOutputId, source); assert.equal(edited.currentAssetId, original.currentAssetId);
  assert.deepEqual(edited.currentOutput, original.currentOutput);
  assert.equal(edited.candidates.length, original.candidates.length + 1);
  const candidate = edited.candidates.find(row => !original.candidates.some(old => old.id === row.id));
  const { batchRuns } = await invoke('state.get');
  const run = batchRuns.find(row => row.id === candidate.runId);
  assert.equal(run.planVersionId, versionId); assert.deepEqual(run.items.map(item => item.itemId), [itemId]);
  assert.equal(run.items[0].finalPrompt, edited.instruction.finalPrompt);
  checks.push('explicit confirmation sends one request using the revised instruction in the same version; old adopted image, request snapshot and other rows remain unchanged');
  await click('[data-batch-action="run-settings"]'); await click(`[data-batch-action="result-detail"][data-item-id="${itemId}"]`);
  await click(`[data-batch-action="compare"][data-item-id="${itemId}"]`);
  await check('document.querySelectorAll(".batch-compare-pair img").length===2', 'AI-refined candidate can be compared with its original');
  await screenshot('material-refinement-compare'); await click('[data-batch-action="close-compare"]');
};
