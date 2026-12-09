'use strict';

// Each draft and accepted request belongs to one material, even when navigation
// changes while IPC is pending. Suggestions remain separate from saved plans.
function createBatchRefinement({ data, project, current, versions, scope, results, image, api, submit, remember, patchProject, preparePayload, sync, notice, render, confirmAction, locked, taskBusy, maintenance, button, modelOptions, e, $ }) {
  const row = () => results().find(r => r.itemId === current().refineItemId);
  const modern = () => Boolean(project().functionBatches?.length);
  const draftKey = () => modern() ? preparePayload().versionId + ':' + current().refineItemId : current().refineItemId;
  const draft = () => {
    const d = current(); d.refinements ||= new Map();
    if (!d.refineItemId) return null;
    const key = draftKey();
    if (!d.refinements.has(key)) d.refinements.set(key, { prompt: '', modelId: d.chatModel });
    return d.refinements.get(key);
  };
  const tasks = () => data.tasks.filter(t => t.projectId === project().id && t.materialBatchId === project().materialBatchId && t.purpose === 'material-refine' && t.itemId === current().refineItemId && (!modern() || t.snapshot?.refinement?.versionId === preparePayload().versionId));
  const latest = () => tasks().at(-1);
  const suggestion = () => {
    const task = latest(), r = row();
    const message = task?.status === 'succeeded' && data.messages.find(m => m.taskId === task.id && m.role === 'assistant');
    const candidate = message?.refinement;
    return candidate?.finalPrompt && candidate.itemId === r?.itemId && candidate.outputId === r?.currentOutputId ? { task, candidate } : null;
  };
  const eligible = r => Boolean(r?.currentOutput && !r.missing && r.instruction);
  const blocked = () => current().busy || locked() || taskBusy() || project().archived || maintenance();
  function canSend() {
    const r = draft(), model = data.models.find(m => m.id === r?.modelId && m.enabled && m.kind === 'chat' && data.providers.some(p => p.id === m.providerId && p.enabled));
    return Boolean(r?.prompt.trim() && eligible(row()) && model?.vision && !blocked());
  }
  function generated(taskId) {
    if (current().requests.get('refine-start:' + taskId)?.accepted) return true;
    // Recover accepted generation from durable plan/run links after a lost IPC
    // receipt or renderer restart. A new session request ID must not rebill it.
    const appliedVersions = new Set(versions().filter(v => v.sourceTaskId === taskId).map(v => v.id)), p = project();
    return data.batchRuns.some(run => run.projectId === p.id && run.materialBatchId === p.materialBatchId && appliedVersions.has(run.planVersionId) && run.items.some(item => item.itemId === current().refineItemId));
  }
  function canGenerate() {
    const s = suggestion(), r = draft();
    return Boolean(s && !blocked() && !r?.prompt.trim() && !generated(s.task.id) && eligible(row()));
  }
  function recoverDraft() {
    const d = current(), r = draft();
    if (!r?.submitted) return;
    const request = d.requests.get('refine:' + draftKey());
    if (request?.accepted && request.requestId === r.submitted.requestId && r.prompt === r.submitted.prompt) r.prompt = '';
  }
  function renderPanel() {
    const r = row(), d = current(), edit = draft();
    if (!r || !edit) return '<p class="empty-state">请先选择一张素材图片。</p>';
    recoverDraft();
    const ownTasks = tasks(), ids = new Set(ownTasks.map(t => t.id));
    const messages = data.messages.filter(m => ids.has(m.taskId) && m.refinementItemId === r.itemId);
    const s = suggestion(), last = latest(), model = data.models.find(m => m.id === edit.modelId);
    const thread = messages.map(message => {
      const task = ownTasks.find(t => t.id === message.taskId), assistant = message.role === 'assistant';
      const failure = assistant && ['failed','uncertain','cancelled'].includes(task?.status) ? `<p class="chat-failure">${e(task.error || '本轮未完成，请先核对请求记录与费用，再重新发送。')}</p>` : '';
      return `<article class="refinement-message ${assistant ? 'assistant' : 'user'}"><b>${assistant ? 'AI' : '你'}</b><p>${e(message.content)}</p>${failure}</article>`;
    }).join('');
    const active = ownTasks.find(t => ['queued','running'].includes(t.status));
    return `<header class="batch-panel-heading"><h3>和 AI 讨论修改</h3>${button('run-settings', '返回设置')}</header><div class="refinement-body"><div class="refinement-source">${image(r.currentOutput, r.name)}<div><strong>${e(r.name)}</strong><small>仅修改这一张 · 原图保留</small></div></div><details class="refinement-original"><summary>原图实际生成指令</summary><pre>${e(r.currentOutput?.snapshot?.prompt || r.instruction?.finalPrompt || '')}</pre></details><div class="refinement-thread" aria-live="polite">${thread || '<p class="field-help">说说哪里不满意，例如“减少装饰、边框再细一点”。AI 会结合原图和原指令，与你讨论完整的新指令。</p>'}${active ? `<p role="status">AI 正在整理修改要求… ${button('refine-cancel', '取消等待', d.busy, 'data-task-id="' + e(active.id) + '"')}</p>` : ''}</div>${s ? `<section class="refinement-suggestion"><h4>最新建议指令</h4><pre>${e(s.candidate.finalPrompt)}</pre><p class="field-help">可以继续聊，满意后再生成。${generated(s.task.id) ? '本版已提交，请在图片中比较新旧结果。' : ''}</p></section>` : last && !active ? '<p class="field-help">本轮尚无可用的新指令，请继续说明修改要求。</p>' : ''}</div><div class="refinement-composer"><label class="sr-only" for="material-refine-prompt">描述这张图的修改要求</label><textarea id="material-refine-prompt" rows="3" maxlength="32000" data-batch-refine-field="prompt" placeholder="例如：装饰少一点，边框再细一点">${e(edit.prompt)}</textarea><div class="refinement-controls"><label><span class="sr-only">修改对话模型</span><select data-batch-refine-field="modelId" aria-label="修改对话模型">${modelOptions('chat', edit.modelId)}</select></label>${button('refine-send', '发送', !canSend(), '', true)}</div>${!model?.vision ? '<p class="chat-failure">请选择支持图片理解的聊天模型，才能结合原图讨论。</p>' : '<p class="field-help">对话按模型实际计费；讨论不会自动生成图片。</p>'}</div><footer class="batch-panel-footer refinement-footer"><p class="field-help">${e(d.directory || '生成前请选择输出目录')}</p>${button('pick-directory', '选择输出目录', d.busy || locked())}${r.candidates.length ? button('compare', '比较新旧结果', false, 'data-item-id="' + e(r.itemId) + '"') : ''}${button('refine-generate', '按这版指令生成', !canGenerate(), '', true)}</footer>`;
  }
  function input(target) {
    const key = target.dataset?.batchRefineField;
    if (!key) return false;
    const r = draft(); if (!r) return true;
    if (key === 'prompt') r.prompt = target.value;
    if (key === 'modelId') { r.modelId = target.value; render(); }
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="refine-send"]')) el.disabled = !canSend();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="refine-generate"]')) el.disabled = !canGenerate();
    return true;
  }
  async function send() {
    if (!canSend()) return;
    const d = current(), p = project(), r = row(), edit = draft(), prompt = edit.prompt;
    const payload = { projectId: p.id, ...scope(p), itemId: r.itemId, outputId: r.currentOutputId, versionId: p.functionBatches?.length ? preparePayload().versionId : p.draftVersionId || p.confirmedVersionId, modelBindingId: edit.modelId, prompt };
    const key = 'refine:' + draftKey();
    d.busy = true; render();
    try {
      const pending = submit('project.material.chat', payload, key, 'tasks');
      edit.submitted = { requestId: d.requests.get(key)?.requestId, prompt };
      const accepted = await pending;
      if (accepted && edit.prompt === prompt) edit.prompt = '';
    } finally { d.busy = false; render(); }
  }
  async function generate() {
    if (!canGenerate()) return;
    const d = current(), p = project(), r = row(), s = suggestion(), config = preparePayload();
    let viewVersionId = d.resultVersionId, viewEpoch = d.resultViewEpoch;
    const sameView = () => current() === d && d.resultVersionId === viewVersionId && d.resultViewEpoch === viewEpoch;
    if (!config.outputAuthorizationId || !config.outputDirectory || !config.modelBindingId) { notice('请先选择图片模型，并通过系统选择器选择输出目录。', d); return; }
    if (r.history.some(o => o.generationStatus === 'uncertain' && !o.resolution || o.saveStatus === 'failed')) { notice('请先在执行历史中核对未确定请求或补存失败图片。', d); return; }
    d.busy = true; render();
    try {
      if (!await confirmAction('按 AI 建议生成这一张', `仅重新生成“${r.name}”，使用图片模型 ${config.modelBindingId}，目录 ${config.outputDirectory}。将新增 1 个图片请求并按供应商实际计费。原图和旧指令保留，新图由你比较采用。`, '明确生成')) return;
      if (!sameView() || d.refineItemId !== r.itemId || latest()?.id !== s.task.id || row()?.currentOutputId !== r.currentOutputId) return;
      const version = await api('project.material.refinement.apply', { projectId: p.id, ...scope(p), taskId: s.task.id });
      remember('planVersions', version); patchProject(p, { draftVersionId: version.id });
      if (!sameView()) return;
      const confirmed = await api('plan.confirm', { projectId: p.id, ...scope(p), versionId: version.id, modelBindingId: config.modelBindingId });
      remember('planVersions', confirmed); patchProject(p, { confirmedVersionId: confirmed.id, generationVersionId: confirmed.id });
      if (!sameView()) return;
      d.runVersionId = confirmed.id; d.followResultVersion?.(confirmed.id);
      d.refineItemId = r.itemId; d.runPanel = 'refine'; d.runPanelOpen = true;
      viewVersionId = d.resultVersionId; viewEpoch = d.resultViewEpoch;
      const payload = { ...config, versionId: confirmed.id, itemIds: [r.itemId], forceItemIds: [r.itemId] };
      const prepared = await api('batch.prepare', payload);
      if (!sameView()) return;
      d.prepared = prepared;
      const accepted = await submit('batch.start', payload, 'refine-start:' + s.task.id, 'batchRuns');
      if (accepted) { d.runGrants.set(accepted.id, { directory: config.outputDirectory, authorizationId: config.outputAuthorizationId }); await sync('已提交这一张的修改指令，原图保留；完成后可比较新旧结果。', d); }
    } catch (error) { notice(error.message || '生成未完成，请核对请求记录。', d); }
    finally { d.busy = false; render(); }
  }
  const handles = name => ['refine-open','refine-selected','refine-send','refine-generate','refine-cancel'].includes(name);
  async function action(ds) {
    if (!handles(ds.batchAction)) return false;
    const d = current();
    if (ds.batchAction === 'refine-open' || ds.batchAction === 'refine-selected') {
      const selected = results().filter(r => d.selected.has(r.itemId));
      const target = ds.batchAction === 'refine-open' ? results().find(r => r.itemId === ds.itemId) : selected.length === 1 ? selected[0] : null;
      if (!eligible(target)) { notice('请选中一张具有可用原图和指令的素材，再和 AI 讨论修改。', d); return true; }
      d.refineItemId = target.itemId; d.runPanel = 'refine'; d.runPanelOpen = true; draft(); render(); return true;
    }
    if (ds.batchAction === 'refine-send') await send();
    if (ds.batchAction === 'refine-generate') await generate();
    if (ds.batchAction === 'refine-cancel' && !d.busy && !maintenance() && tasks().some(t => t.id === ds.taskId && ['queued','running'].includes(t.status))) {
      try { await api('task.cancel', { id: ds.taskId }); await sync('已取消本地等待；上游仍可能计费。', d); } catch (error) { notice(error.message, d); }
    }
    return true;
  }
  return { handles, action, input, renderPanel };
}
