'use strict';

// Real renderer and IPC, isolated store, controlled image adapter; no paid calls.
module.exports = async function verifyVersionResults(context) {
  const { assert, service, calls, checks, evaluate, invoke, waitFor, check, click, screenshot, window, randomUUID } = context;
  const provider = await invoke('provider.save', { id: 'version-provider', name: '版本验证', baseUrl: 'https://verification.invalid/v1', apiKey: 'local-test-only' });
  const model = await invoke('model.save', { providerId: provider.id, name: '隔离图片模型', modelId: 'verify-image', kind: 'image', sizes: ['1024x1024'] });
  const project = await invoke('project.create', { title: '文档版本与补图验收' });
  const plan = { title: '角色界面素材', commonRequirements: '浅金描边，透明背景', expectedCount: 2, questions: [], items: [
    { itemId: 'frame', number: 1, name: '头像框', group: '角色', scene: '圆形头像框', finalPrompt: '第一版圆形头像框', size: '1024x1024', count: 1 },
    { itemId: 'panel', number: 2, name: '信息底板', group: '角色', scene: '长方形底板', finalPrompt: '第一版信息底板', size: '1024x1024', count: 1 },
  ] };
  await invoke('project.update', { id: project.id, expectedCount: 2 });
  const first = await invoke('plan.apply', { projectId: project.id, candidate: plan });
  await invoke('plan.confirm', { projectId: project.id, versionId: first.id, modelBindingId: model.id });
  const grant = await invoke('batch.pickDirectory', {});
  const config = { projectId: project.id, versionId: first.id, modelBindingId: model.id, batchSize: 4, mode: 'batch', outputDirectory: grant.directory, outputAuthorizationId: grant.authorizationId };
  await invoke('batch.start', { ...config, itemIds: ['frame'], requestId: randomUUID() }); await service.whenIdle();
  const second = await invoke('plan.update', { projectId: project.id, versionId: first.id, itemId: 'frame', changes: { finalPrompt: '第二版方形头像框' } });
  await invoke('plan.confirm', { projectId: project.id, versionId: second.id, modelBindingId: model.id });
  await evaluate(`refresh().then(()=>batchUI.open(${JSON.stringify(project.id)}))`);
  await click('[data-batch-action="tab"][data-tab="run"]');
  const selectVersion = async id => {
    await evaluate(`(() => { const el=document.querySelector('[data-batch-field="resultVersionId"]'); el.value=${JSON.stringify(id)}; el.dispatchEvent(new Event('change',{bubbles:true})); })()`);
    await waitFor(`batchUI.current().resultVersionId===${JSON.stringify(id)}`, 'selected result document');
  };
  await check('document.querySelectorAll("[data-batch-field=resultVersionId] option").length===2 && document.querySelectorAll(".batch-result-card").length===2', 'document picker shows both revisions and every item');
  await check('document.querySelector(".batch-result-counts").textContent.includes("已生成 0 项 · 未生成 2 项") && document.querySelectorAll(".batch-result-card img").length===0', 'new version does not inherit older same-item images');
  await screenshot('version-v2-empty');
  await click('[data-batch-action="clear-selection"]');
  await selectVersion(first.id);
  await check('document.querySelectorAll(".batch-result-card img").length===1 && document.querySelectorAll(".batch-image-empty").length===1 && document.querySelector(".batch-result-counts").textContent.includes("已生成 1 项 · 未生成 1 项")', 'old version displays generated image and ungenerated placeholder together');
  await screenshot('version-v1-partial');
  await check(`batchUI.current().runVersionId===${JSON.stringify(second.id)} && document.querySelectorAll('[data-batch-select]:checked').length===1`, 'browsing old version preserves handoff and selects its missing image');
  await click('[data-batch-action="pick-directory"]');
  await waitFor('!batchUI.current().busy && Boolean(batchUI.current().authorizationId)', 'output authorization');
  const beforeCalls = calls.length;
  await click('[data-batch-action="redo-selected"]');
  await waitFor('document.getElementById("confirm-dialog").open', 'supplement confirmation');
  await click('#confirm-ok');
  await waitFor('!batchUI.current().busy && data.batchRuns.length===2 && data.batchRuns.every(r=>r.status==="completed")', 'old revision supplement');
  assert.equal(calls.length, beforeCalls + 1);
  const after = await invoke('project.get', { id: project.id });
  assert.equal(after.generationVersionId, second.id);
  await check('document.querySelector(".batch-result-counts").textContent.includes("已生成 2 项 · 未生成 0 项")', 'supplement updates only the selected historical document');
  await selectVersion(second.id);
  await check('document.querySelectorAll("[data-batch-select]:checked").length===0 && document.querySelector(".batch-result-counts").textContent.includes("已生成 0 项 · 未生成 2 项")', 'returning to new version preserves manual selection and empty results');
  const runs = await evaluate('data.batchRuns.map(r=>({versionId:r.planVersionId,items:r.items.map(i=>i.itemId)}))');
  assert.deepEqual(runs.map(r=>r.versionId), [first.id, first.id]);
  assert.deepEqual(runs[1].items, ['panel']);
  window.setSize(900, 680); await waitFor('innerWidth===900', 'narrow desktop');
  await check('document.documentElement.scrollWidth<=innerWidth && document.querySelector("[data-batch-field=resultVersionId]").getBoundingClientRect().right<=innerWidth', 'version picker remains visible without horizontal page overflow at 900px');
  await screenshot('version-picker-900');
  await context.restart();
  const restored = await invoke('batch.results', { projectId: project.id, versionId: first.id });
  assert.equal(restored.items.filter(i=>i.currentOutputId).length, 2);
  assert.equal((await invoke('batch.results', { projectId: project.id, versionId: second.id })).items.filter(i=>i.currentOutputId).length, 0);
  assert.equal(calls.length, beforeCalls + 1);
  checks.push('restart preserves both document result sets without sending any request');
};
