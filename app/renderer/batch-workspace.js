'use strict';

// Batch result presentation is derived from persisted selections, never the last
// image to finish. A reused result stays pinned until an explicit user action.
function createBatchWorkspace({ data, project, rootProject, current, versions, runs, sameBatch, scope, patchProject, api, remember, sync, notice, render, preparePayload, submit, confirmAction, locked, taskBusy, maintenance, $, e, button, modelOptions, effortField, chatSettings, safeAssetUrl, runLabels, renderRunItems, selectedRun, blockedRun, runGrant }) {
  const independent = () => Boolean(rootProject()?.functionBatches?.length);
  const generationId = () => preparePayload().versionId;
  const outputVersion = o => o?.planVersionId || data.batchRuns.find(r => r.id === o?.runId)?.planVersionId;
  const asset = id => data.assets.find(a => a.id === id);
  const outputView = output => {
    if (!output) return null;
    let original = output;
    const seen = new Set();
    while (original.reusedFrom && !seen.has(original.id)) { seen.add(original.id); original = data.batchOutputs.find(o => o.id === original.reusedFrom) || original; }
    const run = data.batchRuns.find(r => r.id === original.runId), item = run?.items?.find(i => i.itemId === original.itemId);
    return { ...output, missing: !safeAssetUrl(asset(output.assetId)), snapshot: output.snapshot || { prompt: item?.finalPrompt, size: item?.size, quality: run?.quality, modelName: run?.modelSnapshot?.name, modelBindingId: run?.modelBindingId, providerName: run?.providerSnapshot?.name, planVersion: item?.source?.planVersion || run?.planVersion, planVersionId: item?.source?.planVersionId || run?.planVersionId, materialBatchId: run?.materialBatchId } };
  };
  const unresolved = output => output.generationStatus === 'uncertain' && !output.resolution;
  const needsResolution = row => row.history.some(unresolved);
  function syncSelection(d, items, selectedByDefault) {
    d.selected = new Set(items.filter(item => d.selectionChoices.has(item.itemId) ? d.selectionChoices.get(item.itemId) : selectedByDefault(item)).map(item => item.itemId));
  }
  function selectItems(ids) {
    const d = current(), chosen = new Set(ids);
    for (const row of results()) d.selectionChoices.set(row.itemId, chosen.has(row.itemId));
    d.selected = chosen;
  }
  function results() {
    const p = project(), d = current();
    const v = versions().find(v => v.id === generationId()) || (!independent() && (versions().find(v => v.id === p.draftVersionId) || versions()[0]));
    const outputs = data.batchOutputs.filter(o => (o.projectId === p.id || runs().some(r => r.id === o.runId)) && sameBatch(o) && outputVersion(o) === v?.id);
    const ids = independent() ? (v?.items || []).map(i => i.itemId) : [...new Set([...(v?.items || []).map(i => i.itemId), ...(p.materials || []).map(m => m.id), ...outputs.map(o => o.itemId), ...Object.keys(p.resultSelections || {})])];
    return ids.map(itemId => {
      const instruction = v?.items.find(i => i.itemId === itemId), override = (p.instructionOverrides || []).find(row => row.versionId === v?.id && row.itemId === itemId), material = p.materials?.find(m => m.id === itemId);
      const effectiveInstruction = instruction && override ? { ...instruction, finalPrompt: override.finalPrompt } : instruction;
      const history = outputs.filter(o => o.itemId === itemId).map(o => ({ ...outputView(o), choice: p.outputChoices?.[o.id] || null }));
      const legacy = p.resultSelections?.[itemId], legacyOutput = data.batchOutputs.find(o => o.id === legacy?.outputId);
      const hasVersionSelections = Object.hasOwn(p.versionResultSelections || {}, v?.id);
      let selection = hasVersionSelections ? p.versionResultSelections[v.id]?.[itemId] : legacy && (legacy.type === 'reuse' ? legacy.targetPlanVersionId === v?.id : outputVersion(legacyOutput) === v?.id) ? legacy : null;
      if (!hasVersionSelections && !selection) {
        const adopted = history.find(o => o.choice === 'adopt');
        if (adopted) selection = { type: 'generated', outputId: adopted.id };
      }
      const chosen = selection && data.batchOutputs.find(o => o.id === selection.outputId && (selection.type === 'reuse' || outputVersion(o) === v?.id));
      const output = outputView(chosen || (!hasVersionSelections && !selection && !p.materialBatches?.length ? history.find(o => o.generationStatus === 'succeeded') : null));
      const candidates = history.filter(o => o.generationStatus === 'succeeded' && o.id !== output?.id && !o.reusedFrom && !o.choice);
      const latest = history.at(-1), task = data.tasks.find(t => t.id === latest?.taskId);
      const resolvedStatus = latest?.generationStatus === 'uncertain' && latest.resolution ? (latest.resolution.action === 'skip' ? 'skipped' : output ? 'succeeded' : 'pending') : latest?.generationStatus;
      const status = history.some(unresolved) ? 'uncertain' : task && ['queued', 'running'].includes(resolvedStatus) ? task.status : resolvedStatus || (output ? 'succeeded' : 'pending');
      return { itemId, name: effectiveInstruction?.name || material?.name || itemId, instruction: effectiveInstruction, material, currentOutput: output, currentOutputId: output?.id, currentAssetId: output?.assetId, source: selection, candidates, history, status, missing: Boolean(output?.missing) };
    });
  }
  const refinement = createBatchRefinement({ data, project, current, versions, scope, results, image, api, submit, remember, patchProject, preparePayload, sync, notice, render, confirmAction, locked, taskBusy, maintenance, button, modelOptions, effortField, chatSettings, e, $ });
  const visibleRows = rows => rows.filter(row => (!current().resultSearch || (row.name + (row.material?.group || '')).toLowerCase().includes(current().resultSearch.toLowerCase())) && (!current().resultFilter || current().resultFilter === 'all' || current().resultFilter === 'new' && !row.currentOutput || current().resultFilter === 'done' && row.currentOutput || current().resultFilter === 'pending' && (row.candidates.length || ['failed', 'uncertain'].includes(row.status))));
  const currentRows = () => results().filter(row => current().selected.has(row.itemId));
  const statusText = row => row.missing ? '图片缺失' : needsResolution(row) ? '待人工核对' : ['queued', 'running'].includes(row.status) ? (row.status === 'running' ? '生成中' : '等待生成') : row.candidates.length ? '待比较' : row.source?.type === 'reuse' ? '复用图片' : row.currentOutput ? '已生成' : ({ failed: '生成失败', uncertain: '待人工核对', cancelled: '已取消' }[row.status] || '未生成');
  function image(output, name) {
    const url = safeAssetUrl(asset(output?.assetId));
    return url ? `<img src="${e(url)}" alt="${e(name)}" loading="lazy">` : `<span class="batch-image-empty">▧<small>${output ? '图片缺失' : '等待生成'}</small></span>`;
  }
  // A manual revision can keep the visible document number while replacing its
  // physical ID. The pinned picture stays immutable: only offer a manual update
  // if an unbroken, reciprocal chain leads to an actual adopted same-size result.
  function revisedSource(row, origin, pinned, first) {
    const size = row.instruction?.size, id = pinned.itemId;
    if (!size || !id || origin.id === project().materialBatchId || pinned.projectId !== rootProject().id) return null;
    const lineage = new Set();
    let doc = first;
    for (;;) {
      if (lineage.has(doc.id) || doc.deletedAt || doc.projectId !== pinned.projectId || doc.materialBatchId !== origin.id ||
          doc.materialListId !== first.materialListId || doc.version !== first.version ||
          !doc.items?.some(item => item.itemId === id && item.size === size)) return null;
      lineage.add(doc.id);
      if (!doc.supersededBy) break;
      const next = data.planVersions.find(v => v.id === doc.supersededBy);
      if (!next || next.supersedes !== doc.id) return null;
      doc = next;
    }
    const selections = origin.versionResultSelections;
    const choice = selections?.[doc.id]?.[id];
    if (!choice || choice.outputId === pinned.id) return null;
    const candidate = data.batchOutputs.find(o => o.id === choice.outputId);
    if (!candidate || candidate.projectId !== pinned.projectId || candidate.materialBatchId !== origin.id ||
        candidate.itemId !== id || candidate.generationStatus !== 'succeeded' || !safeAssetUrl(asset(candidate.assetId))) return null;
    const versionId = outputVersion(candidate), adopted = selections[versionId]?.[id];
    if (!lineage.has(versionId) || adopted?.type !== 'generated' || adopted.outputId !== candidate.id) return null;
    // The latest revision may itself have carried that earlier adoption forward.
    if (choice.type !== 'generated' && !(choice.type === 'reuse' && choice.targetPlanVersionId === doc.id && choice.targetSize === size)) return null;
    return outputView(candidate).snapshot?.size === size ? candidate : null;
  }
  function sourceUpdate(row) {
    if (row.source?.type !== 'reuse') return null;
    const output = data.batchOutputs.find(o => o.id === row.source.outputId);
    const origin = rootProject().materialBatches?.find(b => b.id === output?.materialBatchId);
    if (!origin || origin.deleted || !output) return null;
    const sourceVersionId = outputVersion(output);
    const doc = sourceVersionId && data.planVersions.find(v => v.id === sourceVersionId);
    if (doc?.deletedAt) return null;
    if (doc?.supersededBy) return revisedSource(row, origin, output, doc);
    const next = Object.hasOwn(origin.versionResultSelections || {}, sourceVersionId)
      ? origin.versionResultSelections[sourceVersionId]?.[output.itemId] : origin.resultSelections?.[output.itemId];
    return next?.type === 'generated' && next.outputId !== output.id ? data.batchOutputs.find(o => o.id === next.outputId && o.generationStatus === 'succeeded' && safeAssetUrl(asset(o.assetId))) : null;
  }
  function reusableSources(row) {
    return (rootProject().materialBatches || []).filter(b => !b.deleted && b.id !== project().materialBatchId).flatMap(b => {
      const legacy = Object.entries(b.resultSelections || {}).filter(([, choice]) => {
        const output = data.batchOutputs.find(o => o.id === choice.outputId);
        return !Object.hasOwn(b.versionResultSelections || {}, outputVersion(output));
      });
      const choices = [...Object.values(b.versionResultSelections || {}).flatMap(Object.entries), ...legacy], seen = new Set();
      return choices.flatMap(([itemId, choice]) => {
        const output = outputView(data.batchOutputs.find(o => o.id === choice.outputId));
        if (choice.type !== 'generated' || !output || seen.has(output.id) || output.missing || output.generationStatus !== 'succeeded' || output.snapshot.size !== row.instruction?.size) return [];
        seen.add(output.id);
        return [{ output, label: `V${b.number} · ${b.name} · ${b.materials?.find(m => m.id === itemId)?.name || itemId} · 指令 v${data.planVersions.find(v => v.id === outputVersion(output))?.version || '—'}` }];
      });
    });
  }
  function renderCard(row) {
    const d = current(), selected = d.selected.has(row.itemId), args = `data-item-id="${e(row.itemId)}"`;
    const source = row.source?.type === 'reuse' && data.batchOutputs.find(o => o.id === row.source.outputId);
    const origin = source && rootProject().materialBatches?.find(b => b.id === source.materialBatchId);
    return `<article class="batch-result-card ${selected ? 'selected' : ''}" data-status="${e(row.status)}" data-focused="${['detail', 'refine'].includes(d.runPanel) && row.itemId === (d.runPanel === 'refine' ? d.refineItemId : d.detailId)}"><label class="batch-card-check"><input type="checkbox" data-batch-select="${e(row.itemId)}" aria-label="选择${e(row.name)}" ${selected ? 'checked' : ''} ${locked() || d.busy ? 'disabled' : ''}></label><button type="button" class="batch-card-image" data-batch-action="result-detail" ${args} aria-label="查看${e(row.name)}详情">${image(row.currentOutput, row.name)}</button><span class="batch-card-status">${e(statusText(row))}</span><div class="batch-card-meta"><strong>${e(row.name)}</strong><small>${e(row.instruction?.size || row.currentOutput?.snapshot?.size || '暂无指令')} · ${origin ? '复用 V' + origin.number : row.currentOutput ? '当前采用' : '每项 1 张'}</small>${sourceUpdate(row) ? '<small class="batch-source-update">来源有新图 · 可明确更新</small>' : ''}</div></article>`;
  }
  const availableImageModel = id => data.models.find(model => model.id === id && model.kind === 'image' &&
    model.enabled && data.providers.some(provider => provider.id === model.providerId && provider.enabled));
  function renderSettings() {
    const d = current(), p = project(), disabled = locked() || d.busy || p.archived, v = versions().find(v => v.id === generationId());
    const m = availableImageModel(d.imageModel);
    const select = (label, key, values) => `<label class="batch-field"><span>${label}</span><select data-batch-field="${key}" ${disabled ? 'disabled' : ''}>${values}</select></label>`;
    const revision = `<div class="batch-field"><span>当前浏览的指令</span><strong>${v ? '修订 ' + e(v.version) + ' · ' + v.items.length + ' 张' : '尚未送入指令文档'}</strong><p class="field-help">按此版本补生成；浏览版本不改变已交接指令与运行任务。</p></div>`;
    return `<header class="batch-panel-heading"><h3>生成设置</h3><small>当前批次</small></header><div class="batch-settings-body">${revision}${select('图片模型', 'imageModel', modelOptions('image', d.imageModel))}${select('画质', 'quality', '<option value="">默认（不发送）</option>' + (m?.qualities || []).map(q => `<option value="${e(q)}" ${q === d.quality ? 'selected' : ''}>${e(q)}</option>`).join(''))}<div class="batch-setting-pair"><label class="batch-field"><span>每批张数</span><input type="number" min="1" max="200" data-batch-field="batchSize" value="${e(d.batchSize)}" ${disabled ? 'disabled' : ''}></label><label class="batch-field"><span>同时请求</span><input value="1（固定）" readonly></label></div>${select('执行方式', 'mode', `<option value="batch" ${d.mode === 'batch' ? 'selected' : ''}>逐批暂停检查</option><option value="continuous" ${d.mode === 'continuous' ? 'selected' : ''}>连续执行</option>`)}<div class="batch-directory"><span>保存位置</span><p>${e(d.directory || '请选择输出目录')}</p>${button('pick-directory', '选择输出目录', disabled)}</div><p class="field-help">已有图片默认不选中。修改模型或画质不会自动选择。重做保留原图，新结果由你决定是否采用。</p>${!v?.confirmedAt ? '<p class="batch-errors">请先确认版本，再配置批量生成。</p>' : ''}${button('prepare', '检查条目与复用来源', disabled || !v?.confirmedAt || !m)}</div>`;
  }
  function renderOutputHistory(row) {
    const history = row.history.filter(output => output.generationStatus === 'succeeded');
    if (!history.length) return '';
    return `<details class="batch-output-history"><summary>历史图片 · ${history.length} 张</summary>${history.map(output => `<article><div class="batch-history-image">${image(output, row.name)}</div><p>指令修订 ${e(output.snapshot.planVersion || '—')} · ${output.id === row.currentOutputId ? '当前采用' : output.choice === 'keep' ? '曾保留原图' : '历史结果'}${output.missing ? ' · 文件缺失' : ''}</p><pre>${e(output.snapshot.prompt || '')}</pre>${output.assetId ? `<button type="button" class="button small" data-preview-asset="${e(output.assetId)}" ${output.missing ? 'disabled' : ''}>查看历史图片</button>` : ''}${button('choose-output', output.id === row.currentOutputId ? '当前采用' : '采用这张历史图片', current().busy || locked() || project().archived || output.missing || output.id === row.currentOutputId, `data-item-id="${e(row.itemId)}" data-output-id="${e(output.id)}" data-choice="adopt"`)}</article>`).join('')}</details>`;
  }
  function renderDetail(row) {
    if (!row) return renderSettings();
    const d = current(), next = sourceUpdate(row), sources = reusableSources(row), output = row.currentOutput;
    return `<header class="batch-panel-heading"><h3>素材详情</h3>${button('run-settings', '返回设置')}</header><div class="batch-settings-body"><div class="batch-detail-image">${image(output, row.name)}</div><h3>${e(row.name)}</h3><p>${e(statusText(row))} · ${e(row.instruction?.size || '')}</p>${output?.assetId ? `<button type="button" class="button small" data-preview-asset="${e(output.assetId)}" ${output.missing ? 'disabled' : ''}>放大图片</button>` : ''}${button('refine-open', '和 AI 讨论修改', d.busy || locked() || project().archived || !output || output.missing || !row.instruction, `data-item-id="${e(row.itemId)}"`, true)}<h4>当前指令</h4><pre>${e(row.instruction?.finalPrompt || '请先生成图片指令')}</pre>${output ? `<details><summary>当前图片的请求快照</summary><p>${e(output.snapshot.modelName || output.snapshot.modelBindingId || '')} · 指令修订 ${e(output.snapshot.planVersion || '')}</p><pre>${e(output.snapshot.prompt || '')}</pre></details>` : ''}${row.candidates.length ? button('compare', '比较新旧结果', false, `data-item-id="${e(row.itemId)}"`, true) : ''}${row.source?.type === 'reuse' ? '<p class="field-help">已绑定来源图片。来源的新结果不会自动替换当前图片。</p>' : ''}${next ? button('update-reuse', '来源有新图 · 更新复用', d.busy || locked(), `data-item-id="${e(row.itemId)}"`) : ''}${renderOutputHistory(row)}<h4>复用其他批次已采用图片</h4><label class="batch-field"><span>同尺寸的可用来源</span><select data-batch-field="reuseOutputId"><option value="">请选择来源</option>${sources.map(s => `<option value="${e(s.output.id)}" ${d.reuseOutputId === s.output.id ? 'selected' : ''}>${e(s.label)}</option>`).join('')}</select></label>${button('reuse-output', '明确绑定此来源', !sources.length || d.busy || locked(), `data-item-id="${e(row.itemId)}"`)}${!sources.length ? '<p class="field-help">其他批次暂无同尺寸的已采用图片。</p>' : ''}</div>`;
  }
  function renderEdit() {
    const d = current();
    return `<header class="batch-panel-heading"><h3>修改选中提示词</h3>${button('run-settings', '返回设置')}</header><div class="batch-settings-body"><p class="field-help">仅修改这 ${d.edit.items.length} 项，原位同步当前清单中的对应条目与指令，不新建版本。明确确认后才会提交生成，保留旧图和历史请求。</p>${d.edit.items.map(i => `<label class="batch-field"><span>${e(i.name)}</span><textarea rows="5" data-batch-edit-prompt="${e(i.itemId)}">${e(i.finalPrompt)}</textarea></label>`).join('')}<p>${e(d.directory || '尚未选择输出目录')}</p>${button('pick-directory', '选择输出目录', d.busy || locked())}</div><footer class="batch-panel-footer">${button('generate-edited', '保存修改并明确生成', d.busy || locked(), '', true)}</footer>`;
  }
  function renderOriginalGroups() {
    const d = current();
    // Labels can be identical across providers. Identify each choice by its
    // actual target items; never infer membership from a model's display name.
    const labels = new Map(results().map((row, i) => [row.itemId, '#' + (i + 1) + ' ' + row.name]));
    const groups = (d.originalGroups || []).map((group, i) => {
      const members = group.itemIds.map(id => e(labels.get(id) || id)).join('、');
      return `<article class="batch-original-group">
        <strong>第 ${i + 1} 组 · ${e(group.model.name || group.model.id)}</strong>
        <p>${e(group.provider.name || group.provider.id)} · ${e(group.quality || '默认画质')} · ${group.itemIds.length} 项</p>
        <p>本组素材：${members}</p>
        ${button('select-original-group', '仅选择这一组', d.busy || locked(), `data-group-key="${e(group.key)}" aria-label="仅选择第 ${i + 1} 组"`)}
      </article>`;
    }).join('');
    return `<header class="batch-panel-heading"><h3>按原图配置分组</h3>${button('run-settings', '返回设置')}</header><div class="batch-settings-body"><p>所选原图来自不同模型、供应商或画质。请明确选择一组，再点击“沿用原图快照”；此处不会发送请求。</p>${groups}</div>`;
  }
  // Only the immutable run snapshot knows what to process next. The grid's
  // checked rows, current model and selected history record may all differ.
  function pausedRuns(versionId = generationId()) {
    const version = versions().find(v => v.id === versionId);
    return !version ? [] : runs().filter(run => run.status === 'paused' &&
      run.planVersionId === version.id && run.materialBatchId === version.materialBatchId);
  }
  function overlapsPaused(ids, versionId = generationId()) {
    const selected = new Set(ids);
    return pausedRuns(versionId).some(run => run.items?.some(i => i.status === 'pending') &&
      run.items.some(i => i.status !== 'skipped' && selected.has(i.itemId)));
  }
  function continuation() {
    const paused = pausedRuns();
    if (!paused.length) return null;
    if (paused.length !== 1) return { issue: '有多条暂停记录，请核对后选择原任务' };
    const run = paused[0], remaining = run.items?.filter(i => i.status === 'pending').length || 0;
    if (blockedRun(run)) return { run, issue: '请先处理失败、待核对或未保存的图片' };
    if (!remaining || run.mode !== 'batch' || run.pauseReason !== 'batch-complete' ||
        !Number.isInteger(run.batchSize) || run.batchSize < 1) return { run, issue: '原任务已暂停，请查看执行状态' };
    return { run, remaining, next: Math.min(run.batchSize, remaining), needsDirectory: run.outputNeedsSelection && !runGrant(run) };
  }
  function guide(topic, label) {
    return '<button type="button" class="text-button guide-link" data-project-guide="' + e(topic) +
      '" aria-haspopup="dialog" aria-controls="projectGuide">' + e(label) + '</button>';
  }
  function renderContinuation(info, disabled) {
    if (!info) return '';
    const { run, issue, remaining, next, needsDirectory } = info;
    const target = run ? 'data-run-id="' + e(run.id) + '"' : '';
    if (issue) return '<div><strong>' + issue + '</strong>' +
      button('tab', '查看执行历史', false, 'data-tab="history" ' + target, true) + guide('paused', '如何继续？') + '</div>';
    const scope = target + ' data-pending-count="' + remaining + '"';
    const action = needsDirectory
      ? button('pick-run-directory', '重新选择此批次目录', disabled, scope + ' data-resume-source="grid"', true)
      : button('resume-next', '继续下一批 · ' + next + ' 项', disabled, scope, true);
    return '<div class="batch-production-actions"><strong>已暂停 · 已处理 ' + (run.items.length - remaining) +
      ' / ' + run.items.length + ' 项</strong><small>' +
      (needsDirectory ? '请先授权原任务目录，选好后再继续。' : '沿用原任务，不按当前勾选。新增请求可能计费。') +
      '</small>' + (needsDirectory ? guide('reauthorize', '为何要授权？') : guide('paused', '如何继续？')) + action + '</div>';
  }
  function renderHistory(full = false, deferred = false) {
    const d = current(), run = selectedRun();
    if (!run) return full ? '<section class="empty-state"><h2>尚无执行记录</h2><p>本功能批次提交生图后，逐项请求、保存状态与核对操作会出现在这里。</p>' +
      guide('no-images', '送入批量生成后为什么还没有图？') + '</section>' :
      '<details class="batch-execution-history"><summary>执行历史 · 0 次</summary><p>尚无执行记录</p></details>';
    const readOnly = deferred || rootProject().archived;
    if (run.status === 'paused' && pausedRuns(run.planVersionId).length > 1 && d.chosenHistoryId !== run.id) {
      const picker = '<label class="batch-field"><span>有多条暂停记录，请先选择要查看的任务</span>' +
        '<select data-batch-field="runId"><option value="" disabled selected>选择执行记录</option>' +
        runs().map(r => '<option value="' + e(r.id) + '">' + e(r.createdAt || r.id) + ' · ' +
          e(runLabels[r.status] || r.status) + ' · ' + e(r.id) + '</option>').join('') + '</select></label>';
      return full ? picker : '<details class="batch-execution-history"><summary>执行历史 · 请选择记录</summary>' + picker + '</details>';
    }
    const controls = `<label class="batch-field"><span>执行记录</span><select data-batch-field="runId">${runs().map(r => `<option value="${e(r.id)}" ${r.id === run.id ? 'selected' : ''}>${e(r.createdAt || r.id)} · ${e(runLabels[r.status] || r.status)}</option>`).join('')}</select></label><div class="batch-toolbar">${button('pause', '暂停', !['running', 'pausing'].includes(run.status) || readOnly || d.busy)}${button('resume', '继续', run.status !== 'paused' || blockedRun(run) || readOnly || d.busy || (run.outputNeedsSelection && !runGrant(run)))}${button('cancel', '取消运行', !['running', 'pausing', 'paused'].includes(run.status) || readOnly || d.busy)}${button('pick-run-directory', '重新选择此批次目录', locked() || readOnly || d.busy)}${button('open-folder', '打开文件夹', !run.outputDirectory)}</div>${run.status === 'cancelled' ? '<p class="notice">本地等待已取消；上游仍可能生成或计费。</p>' : ''}`;
    const items = renderRunItems(run, readOnly);
    const heading = '执行历史 · ' + runs().length + ' 次 · ' + e(runLabels[run.status] || run.status);
    if (!full) return `<details class="batch-execution-history" ${d.historyOpen ? 'open' : ''}>
      <summary data-batch-action="toggle-history">${heading}</summary>
      <div class="batch-history-body">${controls}${items}</div></details>`;
    const source = data.planVersions.find(v => v.projectId === run.projectId && v.id === run.planVersionId);
    const number = source?.materialSnapshot?.number ?? rootProject().materialBatches?.find(b => b.id === run.materialBatchId)?.number;
    const model = run.modelSnapshot?.name || run.modelBindingId || '未记录';
    return `<section class="batch-history-page" data-run-id="${e(run.id)}" data-run-document-id="${e(run.planVersionId || '')}">
      <section class="batch-history-items" aria-label="逐项执行记录">
        <h2>${heading}</h2>
        ${items || '<p class="field-help">本次没有图片条目。</p>'}
      </section>
      <aside class="batch-history-body" aria-label="本次执行">
        <h2>本次执行</h2>${controls}
        <dl>
          <dt>执行时的版本</dt><dd>清单 V${e(number ?? '—')} · 指令 v${e(run.planVersion ?? source?.version ?? '—')}</dd>
          <dt>图片模型</dt><dd>${e(model)}</dd>
          <dt>输出目录</dt><dd>${e(runGrant(run)?.directory || run.outputDirectory || '未记录')}</dd>
          <dt>执行 ID</dt><dd>${e(run.id)}</dd>
        </dl>
        <p class="field-help">${readOnly ? '当前仅供查阅。' : '补存不会重复出图。发起新尝试前，请先核对供应商记录，以免重复计费。'}</p>
        ${guide('uncertain', '请求已受理但没图？')}${guide('save', '如何补存？')}
      </aside>
    </section>`;
  }
  function renderSplit(version, rows) {
    const message = data.messages.find(m => m.planVersionId === version?.id && m.taskId === version?.sourceTaskId && m.materialSplit);
    if (!message) return renderSettings();
    const children = rows.filter(row => message.materialSplit.itemIds.includes(row.itemId));
    const original = message.materialSplit.originalAssetId ||
      data.tasks.find(t => t.id === message.taskId)?.snapshot?.refinement?.assetId;
    const originalLink = original && safeAssetUrl(asset(original))
      ? '<button type="button" class="button small" data-preview-asset="' + e(original) + '">查看拆分前的原图</button>' : '';
    return '<header class="batch-panel-heading"><h3>已同步素材和指令</h3>' + button('run-settings', '返回设置') +
      '</header><div class="batch-settings-body"><p>' + e(message.content) + '</p>' + originalLink +
      (availableImageModel(current().imageModel) ? '' : '<p class="field-help">可以继续讨论。需要出图时，请点「返回设置」选择可用的图片模型。</p>') +
      children.map(row => '<details class="refinement-original"><summary>' + e(row.name) +
        ' · 完整指令</summary><pre>' + e(row.instruction.finalPrompt) + '</pre></details>').join('') +
      button('open-document', '查看文档并继续讨论', false, 'data-version-id="' + e(version.id) + '"') + '</div>';
  }
  function renderRun() {
    const d = current(), rows = results(), visible = visibleRows(rows);
    const confirmed = versions().find(v => v.id === generationId());
    syncSelection(d, rows, row => Boolean(confirmed?.confirmedAt && row.instruction && !row.currentOutput));
    const disabled = d.busy || locked() || project().archived, selected = currentRows();
    const done = rows.filter(row => row.currentOutput).length;
    const info = continuation(), overlap = info && overlapsPaused(d.selected);
    const generate = overlap ? '' : button('redo-selected', info ? '新建生成任务' : '按当前指令生成',
      disabled || !selected.length, 'title="核对后提交，可能产生费用"', !info);
    const revisionPicker = `<label class="batch-result-version"><span>指令文档版本</span><select data-batch-field="resultVersionId" aria-label="浏览指令文档版本">${versions().map(v => `<option value="${e(v.id)}" ${v.id === confirmed?.id ? 'selected' : ''}>v${e(v.version)} · ${v.items.length} 项${v.confirmedAt ? ' · 已确认' : ' · 未确认'}</option>`).join('') || '<option value="">暂无指令文档</option>'}</select></label>`;
    return `<div class="batch-run-workspace ${d.runPanelOpen ? 'show-run-panel' : ''} ${d.runPanel === 'refine' ? 'with-refinement' : ''}"><section class="batch-results-panel" aria-label="当前批次图片"><header class="batch-result-heading"><h2>素材图片 <small>${rows.length} 项${confirmed ? ' · 指令修订 ' + e(confirmed.version) : ''}</small></h2>${revisionPicker}<small class="batch-result-counts">已生成 ${done} 项 · 未生成 ${rows.length - done} 项</small>${button('gallery', '项目图库')}${button('toggle-run-panel', '生成设置 / 详情', false, 'data-mobile-toggle="true"')}<label class="batch-result-search"><span class="sr-only">搜索图片素材</span><input type="search" data-batch-field="resultSearch" value="${e(d.resultSearch || '')}" placeholder="搜索素材名称…"></label></header><nav class="batch-result-filters" aria-label="图片状态">${[['all', '全部'], ['new', '未生成'], ['done', '已有图'], ['pending', '待处理']].map(([key, label]) => button('result-filter', label, false, `data-filter="${key}" aria-pressed="${(d.resultFilter || 'all') === key}"`)).join('')}<progress max="${Math.max(rows.length, 1)}" value="${done}" aria-label="已有图进度"></progress></nav><div class="batch-grid-scroll"><div class="batch-result-grid">${visible.map(renderCard).join('') || '<p class="empty-state">没有匹配的素材</p>'}</div></div><footer class="batch-selection-bar"><div><strong>已选 ${d.selected.size} 项</strong>${button('select-new', '选择未生成', disabled)}${button('select-all', d.resultSearch || d.resultFilter && d.resultFilter !== 'all' ? '全选当前结果' : '全选', disabled)}${button('clear-selection', '全部取消', disabled)}</div><div class="batch-export-actions">${button('select-existing', '只选已有图', disabled || !done, 'title="选择本页版本中所有可导出图片，忽略当前筛选，不会生成图片"')}${button('export-selected', '导出所选', !selected.length || d.busy)}${button('export-batch', '导出整批', !rows.length || d.busy)}</div><div class="batch-production-actions">${button('refine-selected', '和 AI 讨论修改', disabled || selected.length !== 1 || !selected[0]?.currentOutput || selected[0]?.missing)}${button('edit-selected', '手动修改指令', disabled || !selected.length)}${button('redo-original-selected', '沿用原图快照', disabled || !selected.length || selected.some(r => !r.currentOutput))}${generate}</div>${renderContinuation(info, disabled || taskBusy() || maintenance())}</footer></section><aside class="batch-run-side">${button('toggle-run-panel', '返回图片', false, 'data-mobile-toggle="true"')}<section class="batch-settings">${d.runPanel === 'split' ? renderSplit(confirmed, rows) : d.runPanel === 'refine' ? refinement.renderPanel() : d.runPanel === 'original-groups' ? renderOriginalGroups() : d.runPanel === 'edit' && d.edit ? renderEdit() : d.runPanel === 'detail' ? renderDetail(rows.find(r => r.itemId === d.detailId)) : renderSettings()}</section>${renderHistory()}</aside></div>`;
  }
  function renderCompare() {
    const d = current(), rows = results().filter(r => r.candidates.length), row = rows.find(r => r.itemId === d.compareId) || rows[0];
    $('batch-compare-content').innerHTML = row ? `<nav class="batch-compare-list" aria-label="待比较素材">${rows.map(r => button('compare-item', e(r.name), false, `data-item-id="${e(r.itemId)}" aria-pressed="${r.itemId === row.itemId}"`)).join('')}</nav><section class="batch-compare-main"><h3>${e(row.name)}</h3><p>采用新图只更新当前批次；其他批次的复用保持绑定。</p>${row.candidates.map(candidate => `<div class="batch-compare-choice"><div class="batch-compare-pair"><article><h4>当前采用</h4>${image(row.currentOutput, row.name)}<pre>${e(row.currentOutput?.snapshot?.prompt || '暂无原图')}</pre></article><article><h4>新结果 · 指令修订 ${e(candidate.snapshot.planVersion || '')}</h4>${image(candidate, row.name)}<pre>${e(candidate.snapshot.prompt || '')}</pre></article></div><div class="batch-compare-actions">${button('choose-output', '保留原图', d.busy || candidate.missing, `data-item-id="${e(row.itemId)}" data-output-id="${e(candidate.id)}" data-choice="keep"`)}${button('choose-output', '采用新图', d.busy || candidate.missing, `data-item-id="${e(row.itemId)}" data-output-id="${e(candidate.id)}" data-choice="adopt"`, true)}</div></div>`).join('')}</section>` : '<p class="empty-state">当前批次的比较已处理。可在素材详情的历史图片中查看和重新采用。</p>';
  }
  function applyResults(result, p, versionId) {
    if (result?.projectId !== p.id || result.materialBatchId !== p.materialBatchId) throw Error('返回的结果不属于此素材批次，请刷新核对。');
    const selections = { ...p.resultSelections }, versionSelections = { ...p.versionResultSelections?.[versionId] }, choices = { ...p.outputChoices };
    for (const row of result.items || []) {
      if (row.source) { const choice = { ...row.source, outputId: row.currentOutputId || row.source.outputId }; if (choice.type === 'reuse') choice.targetPlanVersionId = versionId; selections[row.itemId] = choice; versionSelections[row.itemId] = choice; }
      for (const output of row.history || []) if (output.choice) choices[output.id] = output.choice;
    }
    patchProject(p, { resultSelections: selections, versionResultSelections: { ...p.versionResultSelections, [versionId]: versionSelections }, outputChoices: choices });
  }
  async function prepare(d = current()) {
    const payload = preparePayload(), epoch = d.resultViewEpoch;
    const prepared = await api('batch.prepare', payload);
    if (current() !== d || d.resultViewEpoch !== epoch || generationId() !== payload.versionId) return null;
    d.prepared = prepared;
    syncSelection(d, prepared.items, item => item.selectedByDefault && !item.currentOutputId && !item.reusable);
    return prepared;
  }
  // A chat reply can only spend from the exact, already rendered review.
  function planningReviewState(input, d) {
    const root = rootProject(), v = versions().find(row => row.id === input.versionId && !row.deletedAt);
    const batch = root?.materialBatches?.find(row => row.id === input.materialBatchId && !row.deleted) || (!independent() ? root : null);
    if (!v || !batch || root?.id !== input.projectId || (input.materialBatchId && v.materialBatchId !== input.materialBatchId)) return null;
    if (input.materialListId && (batch.activeMaterialListId !== input.materialListId || v.materialListId !== input.materialListId)) return null;
    const chosen = new Set(input.itemIds);
    const itemIds = v.items.filter(item => chosen.has(item.itemId)).map(item => item.itemId);
    if (!itemIds.length || itemIds.length !== chosen.size || v.questions?.length || root.archived) return null;
    const config = { ...preparePayload(), projectId: input.projectId, materialBatchId: input.materialBatchId,
      versionId: v.id, modelBindingId: input.modelBindingId || d.documentModel || d.imageModel, itemIds };
    return { config, signature: JSON.stringify([input.receiptTaskId, batch.activeMaterialListId, batch.materialsRevision, v.updatedAt,
      v.confirmedAt, v.questions, v.planningRevision, v.planningQuestions, v.items, v.commonRequirements, v.contentChecksum, config]) };
  }
  async function planPreview(input, d = current()) {
    const target = planningReviewState(input, d);
    if (!target) { if (d) d.planningPreview = null; return null; }
    if (d.planningPreview?.signature === target.signature) return d.planningPreview;
    const review = d.planningPreview = { input, ...target, pending: true };
    const config = target.config;
    try {
      if (!config.modelBindingId || !config.outputAuthorizationId || !config.outputDirectory)
        throw Error('请选择图片模型和授权输出目录；尚未发送图片请求。');
      const result = await api('batch.review', config);
      if (current() !== d || d.planningPreview !== review || planningReviewState(input, d)?.signature !== review.signature) return null;
      if (!result?.previewKey || result.versionId !== config.versionId || config.materialBatchId && result.materialBatchId !== config.materialBatchId ||
          result.items.filter(item => item.selected).map(item => item.itemId).join(',') !== config.itemIds.join(','))
        throw Error('预览与当前选中的条目不一致，请重新审阅。');
      review.result = result;
    } catch (error) {
      if (d.planningPreview === review) review.error = error.message || '无法准备生成预览。';
    } finally {
      review.pending = false;
      if (current() === d && d.planningPreview === review) void Promise.resolve().then(render);
    }
    return review;
  }
  function renderPlanPreview(d = current()) {
    const x = d?.planningPreview;
    if (d) d.visiblePlanPreviewKey = null;
    if (!x || planningReviewState(x.input, d)?.signature !== x.signature) return '';
    if (x.pending) return '<p role="status">正在核对生成范围，尚未生图。</p>';
    if (x.error) return '<p class="field-help">' + e(x.error) + '</p>';
    if (!x.result || x.accepted) return '';
    const p = x.result, names = p.items.filter(row => row.selected).map(row => row.name).join('、');
    d.visiblePlanPreviewKey = p.previewKey;
    return `<section class="batch-directory"><strong>批量生成预览 · 尚未生图</strong><p>${e(names)}</p><p>新增 ${p.requestCount} 次图片请求 · ${e(p.modelLabel)} · ${e(p.outputDirectory)}</p><p>已有可复用图片仍保留。新增请求按供应商实际计费。${p.requestCount ? ' 确认范围后可回复“就按这个生成”。' : ' 当前没有新增图片请求。'}</p></section>`;
  }
  function canPlanPreview(d, input) {
    const x = d?.planningPreview;
    return Boolean(x?.result?.requestCount && !x.pending && !x.accepted && !d.busy && current() === d && !maintenance() &&
      d.visiblePlanPreviewKey === x.result.previewKey && input && planningReviewState(input, d)?.signature === x.signature);
  }
  async function submitPlanPreview(d = current(), input = d?.planningPreview?.input) {
    if (!canPlanPreview(d, input)) return false;
    const x = d.planningPreview;
    d.busy = true; render();
    try {
      const accepted = await submit('batch.start', { ...x.config, previewKey: x.result.previewKey }, 'planning-generate:' + x.result.previewKey, 'batchRuns');
      if (!accepted) { if (d.planningPreview === x) d.planningPreview = null; return false; }
      x.accepted = true;
      d.runGrants.set(accepted.id, { directory: x.config.outputDirectory, authorizationId: x.config.outputAuthorizationId });
      await sync('已按审阅范围提交图片请求。', d);
      return true;
    } finally { d.busy = false; render(); }
  }
  async function startSelected(edited) {
    const d = current(), p = project(), edit = edited ? d.edit : null;
    const selected = edited ? edit?.items.map(item => ({ ...item })) : currentRows();
    const config = preparePayload(), epoch = d.resultViewEpoch, editFingerprint = edit && JSON.stringify([selected, config]);
    if (locked() || p.archived || !selected?.length) return;
    if (overlapsPaused(selected.map(row => row.itemId), edited ? edit.versionId : config.versionId)) {
      notice('所选素材属于已暂停的任务。请在「执行历史」中继续或处理原任务，未新建任务。', d); return;
    }
    if (!edited && selected.some(row => !row.instruction)) { notice('以下素材尚无图片指令：' + selected.filter(row => !row.instruction).map(row => row.name).join('、') + '。请回到素材助手补齐指令，再生成。', d); return; }
    if (!d.authorizationId || !d.directory) { notice('请先通过系统选择器选择输出目录。', d); return; }
    const v = versions().find(v => v.id === (edited ? edit.versionId : generationId()));
    if (!v?.confirmedAt || !availableImageModel(d.imageModel)) { notice('请先确认指令修订并选择可用的图片模型。', d); return; }
    if (edited && selected.some(i => !i.finalPrompt.trim())) { notice('选中项的图片提示词不能为空。', d); return; }
    if (results().filter(row => selected.some(item => item.itemId === row.itemId)).some(row => needsResolution(row) || row.history.some(o => o.saveStatus === 'failed'))) { notice('请先在执行历史中人工核对 uncertain 或补存失败的图片；补存不会生成新图。', d); return; }
    const ids = selected.map(i => i.itemId);
    const payload = { ...config, itemIds: ids, forceItemIds: ids };
    const stillCurrent = () => current() === d && d.resultViewEpoch === epoch && (!edit ||
      d.edit === edit && edit.versionId === config.versionId && JSON.stringify([edit.items, preparePayload()]) === editFingerprint);
    let prepared;
    if (edited) {
      if (!stillCurrent()) { notice('指令版本已变化，请重新打开修改面板。', d); return; }
      payload.manualPrompts = selected.map(({ itemId, finalPrompt, basePrompt }) => ({ itemId, finalPrompt, basePrompt }));
      prepared = await api('batch.review', payload);
      if (!stillCurrent()) { notice('修改内容或配置已变化，请重新审阅。尚未保存或生成。', d); return; }
      const reviewed = prepared?.items?.filter(item => item.selected);
      if (!prepared?.previewKey || prepared.versionId !== v.id || prepared.materialBatchId !== config.materialBatchId ||
          prepared.requestCount !== ids.length || reviewed?.length !== ids.length ||
          selected.some(item => !reviewed.some(row => row.itemId === item.itemId && !row.reusable && row.finalPrompt === item.finalPrompt))) {
        notice('生成预览与所选指令不符，请重新审阅。尚未保存或生成。', d); return;
      }
      payload.previewKey = prepared.previewKey;
    }
    const description = edited ? '同步当前清单中的对应条目与指令，不新建版本；' : '';
    if (!await confirmAction('授权本次批量生成', `${description}使用当前指令修订 ${v.version}、当前图片模型 ${prepared?.modelLabel || d.imageModel}（不是原图请求快照）；选中 ${selected.length} 项；目录 ${d.directory}。将新增 ${selected.length} 个图片请求，按供应商实际计费。旧图保留，新图逐项比较。`, '明确生成')) return;
    if (!stillCurrent()) { notice('内容或配置已变化，请重新审阅。尚未保存或生成。', d); return; }
    if (!edited) prepared = await api('batch.prepare', payload);
    if (!stillCurrent()) return;
    d.prepared = prepared;
    const accepted = await submit('batch.start', payload, 'start', 'batchRuns');
    if (accepted && (!edit || stillCurrent())) { d.runPanel = 'settings'; d.edit = null; }
    else if (accepted && d.edit === edit) {
      for (const item of edit.items) item.basePrompt = selected.find(row => row.itemId === item.itemId).finalPrompt;
      d.runPanel = 'edit'; notice('已提交保存时的提示词；期间输入的修改仍保留，尚未发送。', d);
    }
  }
  async function startOriginalSelected() {
    const d = current(), p = project(), rows = currentRows(), epoch = d.resultViewEpoch;
    if (locked() || p.archived || !rows.length) return;
    if (overlapsPaused(rows.map(row => row.itemId))) {
      notice('所选素材属于已暂停的任务。请在「执行历史」中继续或处理原任务，未新建任务。', d); return;
    }
    if (!d.directory || !d.authorizationId) { notice('请先通过系统选择器选择输出目录。', d); return; }
    if (rows.some(row => !row.currentOutput || row.missing)) { notice('请选择具有可用当前图片的素材；未生成素材请使用“按当前指令生成”。', d); return; }
    if (rows.some(row => needsResolution(row) || row.history.some(o => o.saveStatus === 'failed'))) { notice('请先在执行历史中人工核对 uncertain 或补存失败的图片。', d); return; }
    const payload = { projectId: p.id, ...scope(p), versionId: generationId(), selections: rows.map(row => ({ itemId: row.itemId, currentOutputId: row.currentOutputId })), batchSize: Number(d.batchSize), mode: d.mode, outputDirectory: d.directory, outputAuthorizationId: d.authorizationId };
    const preview = await api('batch.redoSelected.prepare', payload);
    if (current() !== d || d.resultViewEpoch !== epoch) return;
    if (preview.projectId !== p.id || preview.materialBatchId !== p.materialBatchId) throw Error('原图预览不属于当前批次，请刷新核对。');
    if (!preview.canStart) { d.originalGroups = preview.groups; d.runPanel = 'original-groups'; d.runPanelOpen = true; notice('原图配置不同，请按组明确选择后再生成；尚未发送图片请求。', d); return; }
    const group = preview.groups[0];
    if (!await confirmAction('沿用原图请求快照', `${preview.newImageCount} 张图片；${group.provider.name || group.provider.id || '原供应商'} / ${group.model.name || group.model.id || '原模型'} / ${group.quality || '默认画质'}。沿用各张原图的提示词、尺寸和参考图，不使用当前指令与模型。固定复用图也沿用绑定来源；新结果归当前批次。目录 ${d.directory}。将新增付费请求，旧图保留。`, '明确按原图重做')) return;
    if (current() !== d || d.resultViewEpoch !== epoch) return;
    const accepted = await submit('batch.redoSelected.start', payload, 'original-start', 'batchRuns');
    if (accepted) { d.runGrants.set(accepted.id, { directory: payload.outputDirectory, authorizationId: payload.outputAuthorizationId }); d.runPanel = 'settings'; }
  }
  const actions = new Set(['select-original-group', 'redo-original-selected', 'result-detail', 'run-settings', 'toggle-run-panel', 'result-filter', 'select-existing', 'select-new', 'select-all', 'clear-selection', 'compare', 'compare-item', 'close-compare', 'choose-output', 'reuse-output', 'update-reuse', 'export-selected', 'export-batch', 'redo-selected', 'edit-selected', 'generate-edited', 'toggle-history']);
  async function action(ds) {
    const name = ds.batchAction; if (refinement.handles(name)) return refinement.action(ds); if (!actions.has(name)) return false;
    const d = current(), p = project(), viewVersionId = generationId();
    if (name === 'close-compare') { $('batch-compare-dialog').close(); return true; }
    if (name === 'toggle-history') { d.historyOpen = !d.historyOpen; return true; }
    if (name === 'toggle-run-panel') { d.runPanelOpen = !d.runPanelOpen; render(); return true; }
    if (name === 'result-filter') { d.resultFilter = ds.filter; render(); return true; }
    if (name === 'result-detail') { d.detailId = ds.itemId; d.runPanel = 'detail'; d.runPanelOpen = true; d.reuseOutputId = ''; render(); return true; }
    if (name === 'run-settings') { d.runPanel = 'settings'; render(); return true; }
    if (name === 'compare' || name === 'compare-item') { d.compareId = ds.itemId; renderCompare(); if (!$('batch-compare-dialog').open) $('batch-compare-dialog').showModal(); return true; }
    if (d.busy || maintenance()) return true;
    if (name === 'select-original-group') {
      const group = d.originalGroups?.find(g => g.key === ds.groupKey);
      if (group && !locked() && !p.archived) { selectItems(group.itemIds); d.runPanel = 'settings'; d.runPanelOpen = false; render(); }
      return true;
    }
    if (['select-existing', 'select-new', 'select-all', 'clear-selection', 'edit-selected'].includes(name)) {
      if (locked() || p.archived) return true;
      if (name === 'edit-selected') {
        const v = versions().find(v => v.id === generationId());
        if (!v?.confirmedAt) { notice('请先确认当前指令修订。'); return true; }
        const rows = currentRows();
        if (!rows.length || rows.some(row => !row.instruction)) { notice('请选择已有图片指令的素材。', d); return true; }
        d.edit = { versionId: v.id, items: rows.map(({ instruction }) => ({ ...instruction, basePrompt: instruction.finalPrompt })) };
        d.runPanel = 'edit'; d.runPanelOpen = true;
      } else {
        const chosen = name === 'select-existing' ? results().filter(r => r.currentAssetId && !r.missing) :
          name === 'select-new' ? results().filter(r => !r.currentOutput) : name === 'select-all' ? visibleRows(results()) : [];
        selectItems(chosen.map(r => r.itemId));
        if (name === 'select-existing') {
          d.resultSearch = ''; d.resultFilter = 'done';
          notice(chosen.length ? '已选择 ' + chosen.length + ' 项可用图片，点击「导出所选」即可导出，不会生成新图。' : '没有可导出的图片，请检查图片文件。', d);
          render(); return true;
        }
        const missing = chosen.filter(r => !r.instruction).length;
        notice(name === 'clear-selection' ? '已取消当前清单的全部选择。' : chosen.length ? '已选择 ' + chosen.length + ' 项' + (missing ? '，其中 ' + missing + ' 项尚无指令，请在素材助手中补齐后生成。' : '。') : name === 'select-new' ? '当前清单没有未生成的素材。' : '当前筛选没有可选择的素材。', d);
      }
      render(); return true;
    }
    d.busy = true;
    try {
      if (name === 'redo-original-selected') await startOriginalSelected();
      if (name === 'redo-selected' || name === 'generate-edited') await startSelected(name === 'generate-edited');
      if (name === 'export-selected' || name === 'export-batch') {
        const rows = name === 'export-batch' ? results().filter(row => row.material?.selected !== false || row.instruction || row.currentOutput || row.source || row.history.length) : currentRows();
        const missing = rows.filter(r => !r.currentAssetId || r.missing);
        if (missing.length) notice(`以下素材缺少当前可用图片：${missing.map(r => r.name).join('、')}。可点「只选已有图」再导出所选，或重新绑定、补齐文件后导出。`, d);
        else if (rows.length) { const result = await api('asset.exportMany', { ids: [...new Set(rows.map(r => r.currentAssetId))] }); if (result?.saved) notice('当前采用 / 复用图片已导出。', d); }
      }
      if (name === 'choose-output') {
        const row = results().find(r => r.itemId === ds.itemId), output = row?.history.find(o => o.id === ds.outputId && o.generationStatus === 'succeeded');
        if (output && !output.missing && !locked() && !p.archived && ['adopt', 'keep'].includes(ds.choice)) {
          applyResults(await api('batch.output.choose', { projectId: p.id, ...scope(p), versionId: viewVersionId, itemId: ds.itemId, outputId: ds.outputId, action: ds.choice }), p, viewVersionId);
          await sync(ds.choice === 'adopt' ? '已采用所选图片，其他结果保留在历史中。' : '已保留原图，新结果留在历史中。', d);
        }
      }
      if (name === 'reuse-output' || name === 'update-reuse') {
        const row = results().find(r => r.itemId === ds.itemId), outputId = name === 'update-reuse' ? row && sourceUpdate(row)?.id : d.reuseOutputId;
        if (row && outputId && !locked() && !p.archived && reusableSources(row).some(s => s.output.id === outputId)) {
          applyResults(await api('project.material.reuse', { projectId: p.id, ...scope(p), versionId: viewVersionId, itemId: row.itemId, sourceOutputId: outputId }), p, viewVersionId);
          d.prepared = null; await sync('已明确绑定来源图片；来源后续更新不会自动替换。', d);
        } else notice('请选择其他批次已采用、同尺寸且可用的图片。', d);
      }
    } catch (error) { notice(error.message || '操作未完成，请刷新核对。', d); }
    finally { d.busy = false; render(); if ($('batch-compare-dialog').open && current() === d) renderCompare(); }
    return true;
  }
  return { handles: name => actions.has(name) || refinement.handles(name), input: refinement.input, results, pausedRuns, overlapsPaused, continuation, renderHistory, renderRun, renderCompare, action, prepare, planPreview, renderPlanPreview, canPlanPreview, submitPlanPreview };
}
