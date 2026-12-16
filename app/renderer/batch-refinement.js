'use strict';

// Each draft and accepted request belongs to one material, even when navigation
// changes while IPC is pending. Only explicit confirmation writes a saved suggestion.
function createBatchRefinement({ data, project, current, versions, scope, results, image, api, submit, remember, patchProject, preparePayload, sync, notice, render, confirmAction, locked, taskBusy, maintenance, button, modelOptions, effortField, chatSettings, e, $ }) {
  const row = () => results().find(r => r.itemId === current().refineItemId);
  const modern = () => Boolean(project().functionBatches?.length);
  const draftKey = () => modern() ? preparePayload().versionId + ':' + current().refineItemId : current().refineItemId;
  const draft = () => {
    const d = current(); d.refinements ||= new Map();
    if (!d.refineItemId) return null;
    const key = draftKey();
    if (!d.refinements.has(key)) d.refinements.set(key, { prompt: '', modelId: d.chatModel, reasoningEffort: d.chatEffort });
    return d.refinements.get(key);
  };
  const tasks = () => data.tasks.filter(t => t.projectId === project().id && t.materialBatchId === project().materialBatchId && t.purpose === 'material-refine' && t.itemId === current().refineItemId && (!modern() || t.snapshot?.refinement?.versionId === preparePayload().versionId));
  const latest = () => tasks().at(-1);
  // Only a standalone acknowledgement of a visible proposal is local.
  // Questions, edits, split requests, and explicit paid generation are distinct.
  const confirmationCommand = value => /^(?:我(?:已|已经)?|请)?(?:确认(?:(?:使用|采用|更新|应用|保存)?(?:这(?:个|版|份))?(?:新|最新|建议)?(?:指令|提示词)|这(?:个|版|份))?|(?:就)?按这(?:个|版|份)(?:新?指令|提示词)?|(?:使用|采用|应用|保存)(?:这(?:个|版|份))?(?:新|最新|建议)(?:指令|提示词))[。！!]?$/u.test((value || '').trim().replace(/\s+/gu, ''));
  const suggestion = () => {
    const r = row(), history = tasks();
    // Old builds sent “确认” to the model. Skip only successful, same-scope
    // acknowledgement turns with no proposal; never resurrect a superseded edit.
    const recent = history.at(-1), versionId = recent?.snapshot?.refinement?.versionId;
    for (let n = history.length - 1; n >= 0; n--) {
      const task = history[n], source = task.snapshot?.refinement;
      if (task.status !== 'succeeded' || task.conversationId !== recent.conversationId || !source || source.split || source.versionId !== versionId ||
          source.outputId !== r?.currentOutputId || source.itemId !== r?.itemId) return null;
      const message = data.messages.find(m => m.taskId === task.id && m.role === 'assistant' && m.refinementItemId === r.itemId);
      if (!message || message.status && message.status !== 'succeeded') return null;
      const candidate = message.refinement;
      if (candidate) {
        if (!candidate.finalPrompt || candidate.itemId !== r.itemId || candidate.outputId !== r.currentOutputId || candidate.versionId !== versionId) return null;
        const confirmed = Boolean(candidate.confirmedAt && project().instructionOverrides?.some(o =>
          o.versionId === versionId && o.itemId === r.itemId && o.sourceTaskId === task.id && o.finalPrompt === candidate.finalPrompt));
        return { task, candidate, confirmed };
      }
      if (!confirmationCommand(task.snapshot.prompt)) return null;
    }
    return null;
  };
  const confirmationKey = s => s && JSON.stringify([s.task.id, s.candidate.versionId, s.candidate.itemId, s.candidate.outputId, s.candidate.finalPrompt, current().resultViewEpoch]);
  const pendingEdits = s => Boolean(current().materialsDirty || current().documents?.get(s?.candidate.versionId)?.dirty);
  const sourceList = () => {
    const p = project();
    return p.materialBatches?.find(b => b.id === p.materialBatchId) || p;
  };
  const emptySelection = () => {
    const p = sourceList();
    return Boolean(p.activeMaterialListId && p.materials?.length && p.materials.every(item => item.selected === false));
  };
  const eligible = r => Boolean(r?.currentOutput && !r.missing && r.instruction);
  const blocked = () => current().busy || locked() || taskBusy() || project().archived || maintenance();
  const generationCommand = value => /^(?:请\s*)?(?:就)?按(?:这个|这版|这份)(?:指令)?生成[。！!]?$/u.test(value?.trim() || '');
  function canSend() {
    if (confirmationCommand(draft()?.prompt) || generationCommand(draft()?.prompt)) return !blocked();
    const r = draft(), model = data.models.find(m => m.id === r?.modelId && m.enabled && m.kind === 'chat' && data.providers.some(p => p.id === m.providerId && p.enabled));
    return Boolean(r?.prompt.trim() && eligible(row()) && model?.vision && !blocked());
  }
  function generated(taskId) {
    if (current().requests.get('refine-start:' + taskId)?.accepted) return true;
    const task = data.tasks.find(row => row.id === taskId), versionId = task?.snapshot?.refinement?.versionId, p = project();
    if (data.batchRuns.some(run => run.projectId === p.id && run.materialBatchId === p.materialBatchId && run.refinementTaskId === taskId && run.planVersionId === versionId && run.items.some(item => item.itemId === current().refineItemId))) return true;
    // Older accepted runs point to the applied suggestion version instead of the task.
    const appliedVersions = new Set(versions().filter(version => version.sourceTaskId === taskId).map(version => version.id));
    return data.batchRuns.some(run => run.projectId === p.id && run.materialBatchId === p.materialBatchId && appliedVersions.has(run.planVersionId) && run.items.some(item => item.itemId === current().refineItemId));
  }
  function generationBlock(s = suggestion()) {
    if (project().archived) return '项目已归档';
    if (maintenance()) return '正在备份或恢复';
    if (taskBusy()) return '正在讨论';
    if (current().busy || locked()) return '操作进行中';
    if (!s) return '等待完整指令';
    if (generated(s.task.id)) return '本版已提交';
    if (pendingEdits(s)) return '请先保存编辑';
    if (!eligible(row())) return '请先恢复原图';
    if (row().history.some(o => o.generationStatus === 'uncertain' && !o.resolution || o.saveStatus === 'failed')) return '先核对执行历史';
    if (draft()?.prompt.trim() && !generationCommand(draft().prompt)) return '先处理输入内容';
    if (!s.confirmed && emptySelection()) return '请确认新指令';
    const x = current().refineReview;
    if (!x) return '请核对当前版本';
    if (!x.payload.modelBindingId) return '请选择图片模型';
    if (!x.payload.outputDirectory || !x.payload.outputAuthorizationId) return '请授权目录';
    if (x.error) return '预览未通过';
    if (!reviewMatches(current())) return '正在核对预览';
    return '';
  }
  const canGenerate = () => !generationBlock();
  function recoverDraft() {
    const d = current(), r = draft();
    if (!r?.submitted) return;
    const request = d.requests.get('refine:' + draftKey());
    if (request?.accepted && request.requestId === r.submitted.requestId && r.prompt === r.submitted.prompt) r.prompt = '';
  }
  function reviewTarget() {
    const d = current(), p = project(), r = row(), s = suggestion();
    if (!s || !eligible(r) || generated(s.task.id)) return null;
    const v = versions().find(v => v.id === s.candidate.versionId && !v.deletedAt);
    if (!v) return null;
    const payload = { ...preparePayload(), projectId: p.id, ...scope(p), versionId: v.id, refinementTaskId: s.task.id, itemIds: [r.itemId], forceItemIds: [r.itemId] };
    return { payload, signature: JSON.stringify([payload, d.resultViewEpoch, r.currentOutputId, s.candidate.finalPrompt, v.contentChecksum, v.updatedAt, s.confirmed, emptySelection(), sourceList().materialsRevision, r.instruction.finalPrompt]), taskId: s.task.id, prompt: s.candidate.finalPrompt, confirmed: s.confirmed };
  }
  function reviewMatches(d) {
    const x = d?.refineReview;
    return Boolean(x?.result?.requestCount === 1 && x.visible && x.signature === reviewTarget()?.signature);
  }
  function ensureReview(d) {
    const target = reviewTarget();
    if (!target) { d.refineReview = null; return null; }
    if (d.refineReview?.signature === target.signature) return d.refineReview;
    const review = d.refineReview = { ...target, pending: true };
    const config = review.payload;
    if (!review.confirmed && emptySelection()) {
      review.pending = false; review.error = '清单没有勾选项。确认新指令后可单独生成此图，不改变清单勾选。'; return review;
    }
    if (!config.modelBindingId || !config.outputAuthorizationId || !config.outputDirectory) {
      review.pending = false; review.error = !config.modelBindingId ? '请在生成设置中选择图片模型。' : '请先选择并授权输出目录。'; return review;
    }
    void Promise.resolve().then(() => api('batch.review', config)).then(result => {
      if (current() !== d || d.refineReview !== review || reviewTarget()?.signature !== review.signature) return;
      const selected = result?.items?.filter(item => item.selected);
      if (!result?.previewKey || result.requestCount !== 1 || selected?.length !== 1 || selected[0].itemId !== config.itemIds[0] || selected[0].finalPrompt !== review.prompt) throw Error('修改建议与当前图片不匹配，请重新审阅。');
      review.result = result;
    }).catch(error => { if (d.refineReview === review) { review.error = error.message || '生成预览暂不可用。'; review.retryable = true; } }).finally(() => {
      review.pending = false;
      if (current() === d && d.refineReview === review) render();
    });
    return review;
  }
  const saveTarget = () => sourceList().materials?.length ? '当前素材清单和指令文档' : '当前指令文档';
  function renderReview(d) {
    const x = ensureReview(d);
    if (!x) return '';
    if (x.error) return '<p class="field-help">' + e(x.error) + '</p>' + (x.retryable ? button('refine-review', '重新核对预览', blocked()) : '');
    if (!x.result) return '<p class="field-help">正在核对单图生成范围，尚未生图。</p>';
    x.visible = true;
    return '<p class="field-help">仅此图，新增 1 次图片请求 · ' + e(x.result.modelLabel) + ' · ' + e(x.result.outputDirectory) + '。按供应商实际计费。' + (x.confirmed ? '已保存当前指令。' : '明确生成时也会同步保存' + saveTarget() + '。') + '如需生图，回复“就按这个生成”或点击生成按钮。</p>';
  }
  function renderPanel() {
    const r = row(), d = current(), edit = draft();
    if (!r || !edit) return '<p class="empty-state">请先选择一张素材图片。</p>';
    recoverDraft();
    const ownTasks = tasks(), ids = new Set(ownTasks.map(t => t.id));
    const messages = data.messages.filter(m => ids.has(m.taskId) && m.refinementItemId === r.itemId);
    const s = suggestion(), last = latest(), preview = renderReview(d), model = data.models.find(m => m.id === edit.modelId);
    const thread = messages.map(message => {
      const task = ownTasks.find(t => t.id === message.taskId), assistant = message.role === 'assistant';
      const failure = assistant && ['failed','uncertain','cancelled'].includes(task?.status) ? `<p class="chat-failure">${e(task.error || '本轮未完成，请先核对请求记录与费用，再重新发送。')}</p>` : '';
      return `<article class="refinement-message ${assistant ? 'assistant' : 'user'}"><b>${assistant ? 'AI' : '你'}</b><p>${e(message.content)}</p>${failure}</article>`;
    }).join('');
    const active = ownTasks.find(t => ['queued','running'].includes(t.status));
    const status = !active && last?.status === 'succeeded' && !last.snapshot?.refinement?.split && !s
      ? '<p class="refinement-status">本轮没有可用的新指令，可继续讨论。</p>' : '';
    const reason = generationBlock(s), confirmed = s?.confirmed;
    const directory = d.directory || '';
    const destination = directory ? directory.split(/[\\/]/).filter(Boolean).at(-1) || directory : '';
    const outputLabel = directory ? (d.authorizationId ? '输出到 ' : '待授权 · ') + destination : '未选择输出目录';
    return `<header class="batch-panel-heading refinement-source">
      ${image(r.currentOutput, r.name)}
      <div><h3>和 AI 讨论修改</h3><small title="${e(r.name)}">${e(r.name)} · 原图保留</small></div>
      ${button('run-settings', '返回设置')}
    </header>
    <div class="refinement-body" role="region" aria-label="指令和讨论记录" tabindex="0">
      <details class="refinement-original"><summary>原图实际生成指令</summary><pre>${e(r.currentOutput?.snapshot?.prompt || '本次历史记录未保留原始提示词。')}</pre></details>
      <details class="refinement-original"><summary>当前指令文档中的提示词</summary><pre>${e(r.instruction?.finalPrompt || '暂无当前指令')}</pre></details>
      <div class="refinement-thread" aria-live="polite">
        ${thread || '<p class="field-help">描述想调整的细节，AI 会结合原图和原指令给出建议。</p>'}
        ${active ? `<p role="status">AI 正在整理修改要求… ${button('refine-cancel', '取消等待', d.busy, 'data-task-id="' + e(active.id) + '"')}</p>` : ''}
        ${status}
      </div>
      ${s ? `<section class="refinement-suggestion">
        <h4>最新建议指令</h4><pre>${e(s.candidate.finalPrompt)}</pre>
        ${generated(s.task.id) ? '<p class="field-help">本版已提交，请在图片中比较新旧结果。</p>' :
          confirmed ? '<p class="field-help" role="status">已确认并保存 · 未自动生图</p>' :
          button('refine-confirm', '确认新指令', blocked() || pendingEdits(s), 'data-task-id="' + e(s.task.id) + '"') +
          '<p class="field-help">' + (pendingEdits(s) ? '请先保存清单或指令中的修改。' :
            sourceList().materials?.length ? '只更新当前素材和指令，不生图。' : '只保存当前指令，不生图。') + '</p>'}
        ${preview}
      </section>` : ''}
    </div>
    <div class="refinement-composer">
      <div class="refinement-card">
        <label class="sr-only" for="material-refine-prompt">描述这张图的修改要求</label>
        <textarea id="material-refine-prompt" rows="2" maxlength="32000" data-batch-refine-field="prompt" placeholder="例如：装饰少一点，边框再细一点">${e(edit.prompt)}</textarea>
        <div class="refinement-controls">
          <label class="refinement-model"><span>对话模型</span><select data-batch-refine-field="modelId" aria-label="修改对话模型">${modelOptions('chat', edit.modelId)}</select></label>
          ${effortField(edit, 'refine', d.busy || project().archived)}
          ${button('refine-send', '发送', !canSend(), '', true)}
        </div>
      </div>
      ${!model?.vision ? '<p class="chat-failure">请选择支持图片理解的聊天模型，才能结合原图讨论。</p>' : `
        <details class="refinement-hint">
          <summary><span>对话按模型计费，不自动出图</span><strong>拆分示例</strong></summary>
          <p>明确说“直接拆成 3 个素材条目”会直接更新已确认的清单和指令，不另建版本。</p>
        </details>`}
    </div>
    <footer class="batch-panel-footer refinement-footer">
      <div class="refinement-directory">
        <span title="${e(directory || outputLabel)}">${e(outputLabel)}</span>
        ${button('pick-directory', directory ? '更换目录' : '选择输出目录', d.busy || locked())}
      </div>
      <div class="refinement-actions">
        <span class="refinement-gate" role="status" title="${e(d.refineReview?.error || reason)}">${e(reason || '出图另计费')}</span>
        ${r.candidates.length ? button('compare', '比较新旧结果', false, 'data-item-id="' + e(r.itemId) + '"') : ''}
        ${button('refine-generate', '按这版指令生成', Boolean(reason))}
      </div>
    </footer>`;
  }
  function input(target) {
    const key = target.dataset?.batchRefineField;
    if (!key) return false;
    const r = draft(); if (!r) return true;
    if (key === 'prompt') {
      r.prompt = target.value;
      r.confirmTarget = confirmationCommand(r.prompt) ? confirmationKey(suggestion()) : null;
      r.visibleReviewAtInput = generationCommand(r.prompt) && reviewMatches(current()) ? current().refineReview.result.previewKey : null;
    }
    if (key === 'modelId' && r.modelId !== target.value) { r.modelId = target.value; r.reasoningEffort = 'inherit'; render(); }
    if (key === 'reasoningEffort') r.reasoningEffort = target.value;
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="refine-send"]')) el.disabled = !canSend();
    const reason = generationBlock();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="refine-generate"]')) el.disabled = Boolean(reason);
    for (const el of $('batch-content').querySelectorAll('.refinement-gate')) {
      el.textContent = reason || '出图另计费'; el.title = current().refineReview?.error || reason;
    }
    return true;
  }
  async function confirmProposal(taskId, typed = false) {
    const d = current(), edit = draft(), prompt = edit?.prompt, s = suggestion();
    if (blocked()) return;
    if (!s || !eligible(row()) || (typed ? edit.confirmTarget !== confirmationKey(s) : taskId !== s.task.id)) {
      notice('没有匹配的完整新指令。请先核对当前建议，未发送模型请求。', d); return;
    }
    if (pendingEdits(s)) { notice('清单或指令还有未保存的修改，请先保存再确认。', d); return; }
    if (s.confirmed || generated(s.task.id)) {
      if (typed) edit.prompt = '';
      notice(s.confirmed ? '本版指令已确认，没有重复保存或出图。' : '本版已提交过生成，请核对原结果。', d); render(); return;
    }
    const { versionId, itemId, outputId, finalPrompt } = s.candidate;
    const p = project(), key = confirmationKey(s), docOnly = !p.activeMaterialListId && !sourceList().materials?.length;
    const payload = { projectId: p.id, ...scope(p), taskId: s.task.id, versionId, itemId, outputId, expectedFinalPrompt: finalPrompt };
    d.busy = true; render();
    try {
      const saved = await api('project.material.refinement.apply', payload);
      if (saved?.id !== versionId) throw Error('未收到匹配的保存回执，请刷新核对。');
      if (edit.prompt === prompt && (typed || confirmationCommand(prompt))) edit.prompt = '';
      d.prepared = null; d.refineReview = null;
      await sync(docOnly ? '已保存当前指令，未生图。' : '已同步当前素材清单和指令文档，未生图。', d);
      if (current() === d && confirmationKey(suggestion()) === key && !suggestion()?.confirmed)
        notice('已收到保存回执，当前记录尚未刷新，请核对后再生成。', d);
    } catch (error) {
      notice('确认未完成：' + (error.message || '请刷新核对清单与指令。') + ' 未发送生图请求。', d);
    } finally { d.busy = false; render(); }
  }
  async function send() {
    if (!canSend()) return;
    const d = current(), p = project(), r = row(), edit = draft(), prompt = edit.prompt;
    if (confirmationCommand(prompt)) { await confirmProposal(null, true); return; }
    if (generationCommand(prompt)) {
      if (!reviewMatches(d) || edit.visibleReviewAtInput !== d.refineReview.result.previewKey) { ensureReview(d); notice('先核对当前图片的生成预览，再重新输入“就按这个生成”；尚未发送图片请求。', d); return; }
      if (await generate(true) && edit.prompt === prompt) { edit.prompt = ''; render(); }
      return;
    }
    let selectedChat;
    try { selectedChat = chatSettings(edit.modelId, edit.reasoningEffort); }
    catch (error) { notice(error.message, d); return; }
    const payload = { projectId: p.id, ...scope(p), itemId: r.itemId, outputId: r.currentOutputId, versionId: modern() ? preparePayload().versionId : p.draftVersionId || p.confirmedVersionId, ...selectedChat, prompt };
    const key = 'refine:' + draftKey();
    d.busy = true; render();
    try {
      const pending = submit('project.material.chat', payload, key, 'tasks');
      edit.submitted = { requestId: d.requests.get(key)?.requestId, prompt };
      const accepted = await pending;
      if (accepted && edit.prompt === prompt) edit.prompt = '';
    } finally { d.busy = false; render(); }
  }
  async function generate(fromChat = false) {
    if (!canGenerate()) return false;
    const d = current(), x = d.refineReview, r = row();
    if (r.history.some(o => o.generationStatus === 'uncertain' && !o.resolution || o.saveStatus === 'failed')) {
      notice('请先在执行历史中核对未确定请求或补存失败图片。', d); return false;
    }
    d.busy = true; render();
    try {
      if (!fromChat && !await confirmAction('按这版指令生成这一张', '仅重新生成“' + r.name + '”；图片模型 ' + x.result.modelLabel + '，目录 ' + x.result.outputDirectory + (x.confirmed ? '。使用已确认的指令。' : '。提交时会同步更新' + saveTarget() + '，不新建版本。') + '新增 1 次图片请求，按供应商实际计费。', '明确生成')) return false;
      if (current() !== d || d.refineReview !== x || !reviewMatches(d)) return false;
      const accepted = await submit('batch.start', { ...x.payload, previewKey: x.result.previewKey }, 'refine-start:' + x.taskId, 'batchRuns');
      if (accepted) {
        d.runGrants.set(accepted.id, { directory: x.payload.outputDirectory, authorizationId: x.payload.outputAuthorizationId });
        await sync((x.confirmed ? '已按保存的指令' : '已同步' + saveTarget() + '，并') + '提交这一张。原图和历史请求已保留，完成后可比较新旧结果。', d);
        return true;
      }
      if (d.refineReview === x) d.refineReview = null;
    } catch (error) {
      if (d.refineReview === x) d.refineReview = null;
      notice(error.message || '生成未完成，请核对请求记录。', d);
    } finally { d.busy = false; render(); }
    return false;
  }
  const handles = name => ['refine-open','refine-selected','refine-review','refine-confirm','refine-send','refine-generate','refine-cancel'].includes(name);
  async function action(ds) {
    if (!handles(ds.batchAction)) return false;
    const d = current();
    if (ds.batchAction === 'refine-open' || ds.batchAction === 'refine-selected') {
      const selected = results().filter(r => d.selected.has(r.itemId));
      const target = ds.batchAction === 'refine-open' ? results().find(r => r.itemId === ds.itemId) : selected.length === 1 ? selected[0] : null;
      if (!eligible(target)) { notice('请选中一张具有可用原图和指令的素材，再和 AI 讨论修改。', d); return true; }
      d.refineItemId = target.itemId; d.runPanel = 'refine'; d.runPanelOpen = true; draft(); render(); return true;
    }
    if (ds.batchAction === 'refine-review' && !blocked() && d.refineReview?.retryable) { d.refineReview = null; render(); }
    if (ds.batchAction === 'refine-confirm') await confirmProposal(ds.taskId);
    if (ds.batchAction === 'refine-send') await send();
    if (ds.batchAction === 'refine-generate') await generate();
    if (ds.batchAction === 'refine-cancel' && !d.busy && !maintenance() && tasks().some(t => t.id === ds.taskId && ['queued','running'].includes(t.status))) {
      try { await api('task.cancel', { id: ds.taskId }); await sync('已取消本地等待；上游仍可能计费。', d); } catch (error) { notice(error.message, d); }
    }
    return true;
  }
  return { handles, action, input, renderPanel };
}
