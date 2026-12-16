'use strict';

// The renderer only holds presentation state. Secrets, files and network requests
// stay behind the small preload API; no provider request originates in this page.
const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const data = { providers: [], models: [], protocols: [], conversations: [], messages: [], tasks: [], assets: [], documents: [], projects: [], planVersions: [], batchRuns: [], batchOutputs: [], settings: {} };
const ui = { view: 'studio', mode: 'chat', conversationId: null, modelId: '', reasoningChoice: null, requireModelSelection: false, referenceAssetIds: [], submitting: false, requestId: null, requestPayload: null, acceptedTasks: new Map(), submissionNotice: '', selectedAssetIds: new Set(), cancellingTaskIds: new Set(), dataOperation: '', dataOperationStatus: '', dataEpoch: 0, streams: new Map(), refreshPending: false };
let toastTimer;
let confirmResolve;
let refreshing = null;

const api = async (method, payload = {}) => {
  const result = await window.workbench.invoke(method, payload, { envelope: true });
  if (!result.ok) throw Object.assign(new Error(result.error), ['PROJECT_CONTEXT_LIMIT', 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED', 'MATERIAL_SPLIT_CONFLICT'].includes(result.code) ? { code: result.code } : {});
  return result.data;
};
const byId = (collection, id) => data[collection].find((item) => item.id === id);
const sortRecent = (collection) => [...collection].sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
const enabledModels = (kind = ui.mode) => data.models.filter((model) => model.kind === kind && model.enabled && byId('providers', model.providerId)?.enabled);
const selectedModel = () => enabledModels().find((model) => model.id === ui.modelId);
const isActive = (task) => ['queued', 'running'].includes(task.status);
const activeTask = () => data.tasks.find((task) => task.conversationId === ui.conversationId && isActive(task));
const formatTime = (value) => value ? new Intl.DateTimeFormat('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(new Date(value)) : '';

function toast(message) {
  $('toast').textContent = message;
  $('toast').classList.add('visible');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => $('toast').classList.remove('visible'), 4600);
}

function safeAssetUrl(asset) {
  // Local protocol URLs are issued by the main process, never by provider text.
  return asset && !asset.missing && /^asset:\/\/local\/[a-zA-Z0-9_-]+$/.test(asset.url || '') ? asset.url : '';
}

function confirmAction(title, message, label = '确认') {
  if (confirmResolve) confirmResolve(false);
  $('confirm-title').textContent = title;
  $('confirm-message').textContent = message;
  $('confirm-ok').textContent = label;
  if (!$('confirm-dialog').open) $('confirm-dialog').showModal();
  return new Promise((resolve) => { confirmResolve = resolve; });
}

function finishConfirm(result) {
  const resolve = confirmResolve;
  confirmResolve = null;
  $('confirm-dialog').close();
  if (resolve) resolve(result);
}

function showView(view) {
  ui.view = view;
  const mapping = { studio: 'studio-view', providers: 'providers-view', history: 'history-view', gallery: 'gallery-view', batch: 'batch-view', favorites: 'gallery-view', settings: 'settings-view' };
  Object.values(mapping).forEach((id) => { $(id).hidden = id !== mapping[view]; });
  document.querySelectorAll('.nav-item[data-view]').forEach((button) => {
    const active = button.dataset.view === view;
    button.classList.toggle('active', active);
    if (active) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  });
  $('page-title').textContent = { studio: '创作工作台', providers: '模型与供应商', history: '全部历史', gallery: '我的图片', batch: '批量创作', favorites: '我的收藏', settings: '通用设置' }[view];
  if (['gallery', 'favorites'].includes(view)) renderGallery();
  if (view === 'history') renderHistory();
  if (view === 'providers') renderProviders();
  const newLabel = view === 'batch' ? '新建创作项目' : '新建对话';
  $('new-work-button').title = newLabel;
  $('new-work-button').ariaLabel = newLabel;
  if (view === 'batch') batchUI.render();
}

async function refresh() {
  if (refreshing) { ui.refreshPending = true; return refreshing; }
  refreshing = (async () => {
    do {
      ui.refreshPending = false;
      const epoch = ui.dataEpoch;
      const next = await api('state.get');
      if (epoch !== ui.dataEpoch) { ui.refreshPending = true; continue; }
      for (const key of ['providers', 'models', 'protocols', 'conversations', 'messages', 'tasks', 'assets', 'documents', 'projects', 'planVersions', 'batchRuns', 'batchOutputs']) data[key] = Array.isArray(next[key]) ? [...next[key]] : [];
      data.settings = next.settings || {};
      batchUI.reconcile();
      // A state event may have started before task.submit returned. Keep each
      // accepted task until a snapshot actually contains it, even across failure.
      for (const [id, task] of ui.acceptedTasks) {
        if (data.tasks.some((item) => item.id === id)) ui.acceptedTasks.delete(id);
        else data.tasks.push(task);
      }
      if (!ui.acceptedTasks.size) ui.submissionNotice = '';
      if (ui.conversationId && !ui.submitting && !ui.requestId && !byId('conversations', ui.conversationId) && !data.tasks.some((task) => task.conversationId === ui.conversationId && isActive(task))) {
        ui.conversationId = null;
        ui.reasoningChoice = null;
      }
      for (const id of ui.selectedAssetIds) if (!byId('assets', id)) ui.selectedAssetIds.delete(id);
      for (const task of data.tasks) if (!isActive(task)) { ui.streams.delete(task.id); ui.cancellingTaskIds.delete(task.id); }
      renderAll();
    } while (ui.refreshPending);
  })();
  try { await refreshing; } finally { refreshing = null; }
}

function renderAll(reuseParams) {
  batchUI.render();
  renderRecent();
  renderComposer(reuseParams);
  renderMessages();
  if (ui.view === 'providers') renderProviders();
  if (ui.view === 'history') renderHistory();
  if (['gallery', 'favorites'].includes(ui.view)) renderGallery();
  $('data-directory').textContent = data.settings.dataDirectory || '应用默认数据目录';
  $('encryption-status').textContent = data.settings.credentialStorageAvailable === false ? '系统加密当前不可用，保存 API 密钥前请检查系统安全存储。' : '密钥通过系统安全存储加密后保存。';
  renderDataOperations();
}

function renderDataOperations() {
  const operation = ui.dataOperation || data.settings.maintenance;
  const busy = Boolean(operation);
  const blocked = busy || ui.submitting || data.tasks.some(isActive);
  $('backup-button').disabled = blocked;
  $('restore-button').disabled = blocked;
  $('backup-button').textContent = operation === 'backup' ? '正在备份…' : '备份工作空间';
  $('restore-button').textContent = operation === 'restore' ? '正在恢复…' : '从备份恢复';
  $('backup-status').textContent = busy ? (operation === 'backup' ? '请选择备份目录，正在等待备份完成。请勿关闭应用。' : '请选择完整备份目录，并在系统窗口确认恢复。请勿关闭应用。') : ui.dataOperationStatus || (data.tasks.some(isActive) ? '请先等待或取消活动任务，再备份或恢复。' : '备份与恢复由系统目录选择窗口完成。');
}

function renderRecent() {
  const conversations = sortRecent(data.conversations.filter(c => !c.projectId)).slice(0, 20);
  $('recent-conversations').innerHTML = conversations.map((conversation) => `<button type="button" class="recent-item ${conversation.id === ui.conversationId ? 'active' : ''}" data-conversation="${escapeHtml(conversation.id)}" title="${escapeHtml(conversation.title)}">${escapeHtml(conversation.title || '新的对话')}</button>`).join('') || '<p class="sidebar-empty">你的灵感将在这里留存</p>';
}

// A draft override is local to this conversation and this exact model target.
// The model's saved default is never mutated by changing a composer control.
function studioEffortContext(model) {
  if (model?.kind !== 'chat') return null;
  const protocol = !model.protocol || model.protocol === 'openai' ? 'openai-chat' : model.protocol;
  const info = data.protocols.find(p => p.id === protocol);
  if (!info || !providerReasoningLevels(info, model.modelId).length) return null;
  const provider = byId('providers', model.providerId);
  const scope = JSON.stringify([model.id, model.providerId, provider?.baseUrl, protocol, model.modelId]);
  return { scope, info, baseUrl: provider?.baseUrl, enabled: providerEnabledEfforts(info, model) };
}

function renderStudioEffort(model, locked) {
  const context = studioEffortContext(model);
  const control = $('reasoning-control'), select = $('reasoning-select');
  control.hidden = !context;
  select.disabled = locked || !context?.enabled.length;
  const choice = ui.reasoningChoice;
  if (choice && (!context || choice.scope !== context.scope ||
      (choice.value ? !context.enabled.includes(choice.value) : !model.reasoningEffort))) {
    ui.reasoningChoice = null;
  }
  control.title = context?.enabled.length ? '只影响当前文字对话，不修改模型设置' : '可在模型与供应商中勾选思考程度';
  select.innerHTML = context ? providerChatEffortOptions(context.info, model, ui.reasoningChoice?.value) : '';
}

function restoreStudioEffort(draft, model) {
  ui.reasoningChoice = null;
  const context = studioEffortContext(model);
  const value = draft.reasoningEffort ?? '';
  const protocol = draft.protocol === 'openai' ? 'openai-chat' : draft.protocol;
  if (!context) return !value;
  if ((draft.providerId && draft.providerId !== model.providerId) ||
      (draft.modelId && draft.modelId !== model.modelId) ||
      (draft.baseUrl && draft.baseUrl !== context.baseUrl) ||
      (protocol && protocol !== context.info.id) ||
      (value && !context.enabled.includes(value))) return false;
  if (value || model.reasoningEffort) ui.reasoningChoice = { scope: context.scope, value };
  return true;
}

function imageParameters(model) {
  const params = { size: $('image-size').value, n: Number($('image-count').value) };
  const quality = $('image-quality').value;
  if (quality && model.qualities?.includes(quality)) params.quality = quality;
  return params;
}

// One approval covers one draft and the exact displayed destination and parameters.
// Recompute on refresh and submission, never trusting a previous render or toast.
function imageReuseReview(model) {
  const reuse = ui.imageReuse;
  if (!reuse) return null;
  if (model?.kind !== 'image') { reuse.approved = null; return null; }
  const { original } = reuse;
  const provider = byId('providers', model.providerId);
  const params = imageParameters(model);
  const protocol = value => !value || value === 'openai' ? 'openai-images' : value;
  const signature = JSON.stringify([provider.id, provider.baseUrl, model.id, model.modelId, protocol(model.protocol),
    model.maxImages, model.sizes, model.qualities, params]);
  if (reuse.approved === signature) return null;
  reuse.approved = null;
  const changes = [];
  if (original.providerId !== provider.id) {
    const before = original.providerName || '原供应商';
    changes.push('供应商：' + before + ' → ' + provider.name + (before === provider.name ? '（不同供应商）' : ''));
  }
  if (original.baseUrl !== provider.baseUrl) changes.push('服务地址已变更，请在供应商设置中核对');
  if (original.modelId !== model.modelId || original.modelBindingId !== model.id) {
    changes.push('模型：' + (original.modelId || original.modelName || '原模型') + ' → ' + model.modelId +
      (original.modelId === model.modelId ? '（不同配置）' : ''));
  }
  const compare = (label, before, after) => { if (before !== after) changes.push(label + '：' + before + ' → ' + after); };
  compare('协议', protocol(original.protocol), protocol(model.protocol));
  compare('张数', original.params?.n ?? 1, params.n);
  compare('尺寸', original.params?.size || '未记录', params.size);
  compare('画质', original.params?.quality || '默认（不发送）', params.quality || '默认（不发送）');
  return changes.length ? { changes, signature } : null;
}

function renderComposer(reuseParams) {
  const models = enabledModels();
  if (ui.modelId && !models.some((model) => model.id === ui.modelId)) {
    ui.modelId = '';
    ui.requireModelSelection = true;
  }
  if (!ui.modelId && !ui.requireModelSelection) ui.modelId = models[0]?.id || '';
  const previousSize = reuseParams ? reuseParams.size : $('image-size').value;
  const previousCount = reuseParams ? (reuseParams.n ?? 1) : $('image-count').value;
  const previousQuality = reuseParams ? reuseParams.quality : $('image-quality').value;
  $('model-select').innerHTML = data.providers.filter((provider) => provider.enabled).map((provider) => {
    const items = models.filter((model) => model.providerId === provider.id);
    return items.length ? `<optgroup label="${escapeHtml(provider.name)}">${items.map((model) => `<option value="${escapeHtml(model.id)}">${escapeHtml(model.name)} · ${escapeHtml(provider.name)}</option>`).join('')}</optgroup>` : '';
  }).join('') || '<option value="">请先配置供应商与模型</option>';
  if (ui.requireModelSelection && models.length) {
    const placeholder = document.createElement('option');
    placeholder.value = '';
    placeholder.textContent = '原配置不可用，请重新选择模型';
    $('model-select').prepend(placeholder);
  }
  $('model-select').value = ui.modelId;
  const model = selectedModel();
  const provider = model && byId('providers', model.providerId);
  const image = ui.mode === 'image';
  const busy = ui.submitting || Boolean(ui.dataOperation || data.settings.maintenance) || Boolean(activeTask()) || [...ui.acceptedTasks.values()].some((task) => task.conversationId === ui.conversationId);
  $('submission-notice').hidden = !ui.submissionNotice;
  $('submission-notice-message').textContent = ui.submissionNotice;
  document.querySelectorAll('[data-mode]').forEach((button) => {
    const active = button.dataset.mode === ui.mode;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  });
  $('configuration-notice').hidden = Boolean(model && provider?.hasKey);
  $('configuration-notice').firstChild.textContent = ui.requireModelSelection ? '原模型配置已不可用，请在输入框中重新选择模型并检查参数。' : model && !provider?.hasKey ? '当前供应商还没有保存 API 密钥，请先完成配置。' : '先添加一个供应商和可用模型，即可开始创作。';
  $('reference-row').hidden = !model?.referenceImages && !ui.referenceAssetIds.length;
  $('reference-import-button').disabled = !model?.referenceImages || ui.referenceAssetIds.length >= 4;
  $('reference-hint').textContent = ui.referenceAssetIds.length && !model?.referenceImages ? '当前模型不支持这些参考图，请移除或切换支持参考图的模型。' : 'PNG、JPG、WebP · 最多 4 张';
  $('size-control').hidden = !image;
  $('count-control').hidden = !image;
  const qualities = Array.isArray(model?.qualities) ? model.qualities : [];
  $('quality-control').hidden = !image || !qualities.length;
  $('image-quality').innerHTML = '<option value="">默认（不发送）</option>' + qualities.map((quality) => `<option value="${escapeHtml(quality)}">${escapeHtml(quality)}</option>`).join('');
  if (qualities.includes(previousQuality)) $('image-quality').value = previousQuality;
  const sizes = model?.sizes?.length ? model.sizes : ['auto'];
  $('image-size').innerHTML = sizes.map((size) => `<option value="${escapeHtml(size)}">${size === 'auto' ? '自动' : escapeHtml(size)}</option>`).join('');
  if (sizes.includes(previousSize)) $('image-size').value = previousSize;
  const maxImages = Math.max(1, Math.min(10, Number(model?.maxImages) || 1));
  $('image-count').innerHTML = Array.from({ length: maxImages }, (_, index) => `<option value="${index + 1}">${index + 1}</option>`).join('');
  if (Number(previousCount) >= 1 && Number(previousCount) <= maxImages) $('image-count').value = String(previousCount);
  else if (reuseParams && Number(previousCount) > maxImages) $('image-count').value = String(maxImages);
  const review = imageReuseReview(model);
  if (review) {
    $('configuration-notice').hidden = false;
    $('configuration-notice').firstChild.textContent = '复用参数有变化（历史 → 当前）：' + review.changes.join('；') +
      (provider.hasKey ? '。请先核对参数，确认不会立即生成。' : '。请先配置供应商密钥。');
  } else if (image && model && previousSize && !sizes.includes(previousSize)) toast(`当前模型不支持 ${previousSize}，图片尺寸已调整为 ${$('image-size').value}。请检查生成参数。`);
  else if (image && model && Number(previousCount) > maxImages) toast(`当前模型最多支持 ${maxImages} 张，生成张数已调整为 1 张。`);
  $('send-button').disabled = !model || !provider?.hasKey || busy || !$('prompt').value.trim() || Boolean(ui.referenceAssetIds.length && !model.referenceImages);
  $('send-label').textContent = busy ? '任务处理中' : review ? '核对参数' : image ? '开始生成' : '发送消息';
  $('prompt').placeholder = image ? '描述你想生成的画面，越具体越接近心中的想象…' : '写下你的问题，或一起打磨下一个创作想法…';
  renderReferences();
  const locked = ui.submitting || Boolean(ui.dataOperation || data.settings.maintenance);
  $('prompt').disabled = locked;
  $('model-select').disabled = locked;
  renderStudioEffort(model, locked);
  $('image-size').disabled = locked;
  $('image-count').disabled = locked;
  $('image-quality').disabled = locked;
  for (const button of document.querySelectorAll('[data-mode], [data-remove-reference], [data-action="new-conversation"], [data-action="new-image"], [data-conversation], [data-prompt], [data-reuse-task], [data-open-task]')) button.disabled = locked;
  if (locked) $('reference-import-button').disabled = true;
}

function renderReferences() {
  $('reference-previews').innerHTML = ui.referenceAssetIds.map((id) => {
    const asset = byId('assets', id);
    if (!asset) return '';
    const url = safeAssetUrl(asset);
    return `<span class="reference-preview">${url ? `<img src="${escapeHtml(url)}" alt="参考图">` : ''}<span>${escapeHtml(asset.fileName || '参考图')}</span><button type="button" data-remove-reference="${escapeHtml(id)}" aria-label="移除参考图">×</button></span>`;
  }).join('');
}

async function selectModel(id) {
  if (ui.submitting) return;
  const next = data.models.find((model) => model.id === id);
  if (ui.referenceAssetIds.length && !next?.referenceImages) {
    if (!await confirmAction('移除不兼容的参考图？', '新模型不支持参考图。切换后会移除输入框中的参考图，已保存的历史素材仍然保留。', '切换模型')) {
      $('model-select').value = ui.modelId;
      return;
    }
    ui.referenceAssetIds = [];
  }
  if (ui.modelId !== id) ui.requestId = null;
  const restoreParams = ui.requireModelSelection && ui.mode === 'image' && ui.imageReuse?.original.params;
  ui.modelId = id;
  ui.requireModelSelection = false;
  renderComposer(restoreParams);
}

async function setMode(mode) {
  if (ui.submitting) return false;
  if (mode === ui.mode) return true;
  const next = enabledModels(mode)[0];
  if (ui.referenceAssetIds.length && !next?.referenceImages) {
    if (!await confirmAction('切换创作类型？', '当前参考图不适用于目标模型，切换后将从输入框移除。提示词会保留。', '切换')) return false;
    ui.referenceAssetIds = [];
  }
  ui.mode = mode;
  ui.modelId = next?.id || '';
  ui.requireModelSelection = false;
  ui.requestId = null;
  renderComposer();
  return true;
}

function taskStatus(task) {
  if (isActive(task) && (task.cancelRequested || ui.cancellingTaskIds.has(task.id))) return ['正在取消', 'unknown'];
  return ({ queued: ['等待中', ''], running: ['生成中', ''], succeeded: ['已完成', 'success'], failed: ['失败', 'error'], cancelled: ['已取消', ''], uncertain: ['状态待确认', 'unknown'] })[task.status] || ['状态待确认', 'unknown'];
}

function assetCard(asset, selectable = false) {
  const url = safeAssetUrl(asset);
  const task = byId('tasks', asset.taskId);
  const label = task?.snapshot?.prompt || asset.snapshot?.prompt || asset.fileName || '生成图片';
  const savedSnapshot = !task && asset.snapshot ? `<details class="task-details asset-snapshot"><summary>查看创作快照</summary><pre>${escapeHtml(JSON.stringify({ '提示词': asset.snapshot.prompt, '供应商': asset.snapshot.providerName, '模型': asset.snapshot.modelName, '实际模型 ID': asset.snapshot.modelId, '参数': asset.snapshot.params, '参考图 ID': asset.snapshot.referenceAssetIds || [], '创建时间': asset.createdAt }, null, 2))}</pre></details>` : '';
  return `<article class="asset-card">${selectable ? `<div class="asset-selection"><button type="button" class="text-button" data-select-asset="${escapeHtml(asset.id)}" aria-pressed="${ui.selectedAssetIds.has(asset.id)}" ${asset.missing ? 'disabled' : ''}>${ui.selectedAssetIds.has(asset.id) ? '☑ 已选择' : '☐ 选择'}</button><span class="muted">${asset.kind === 'reference' ? '导入素材' : '生成图片'}</span></div>` : ''}<button type="button" class="asset-preview" data-preview-asset="${escapeHtml(asset.id)}" ${url ? '' : 'disabled'} aria-label="预览图片">${url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}" loading="lazy">` : '<span class="missing-image">图片文件不可用</span>'}</button><div class="asset-footer"><span class="asset-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span><button type="button" class="favorite-button ${asset.favorite ? 'active' : ''}" data-favorite="${escapeHtml(asset.id)}" aria-label="${asset.favorite ? '取消收藏' : '收藏图片'}" aria-pressed="${Boolean(asset.favorite)}">${asset.favorite ? '♥' : '♡'}</button><button type="button" class="text-button" data-export-asset="${escapeHtml(asset.id)}" ${asset.missing ? 'disabled' : ''}>导出</button>${task ? `<button type="button" class="text-button" data-open-task="${escapeHtml(task.id)}">记录</button>` : ''}</div>${selectable ? `<div class="asset-management"><button type="button" class="text-button" data-asset-reference="${escapeHtml(asset.id)}" ${!url ? 'disabled' : ''}>用作参考图</button><button type="button" class="text-button danger" data-delete-asset="${escapeHtml(asset.id)}">删除图片</button></div>` : ''}${savedSnapshot}</article>`;
}

function renderTask(task, message) {
  const project = data.projects.find(p => p.id === (task.projectId || task.snapshot?.projectId));
  const trace = project ? `<p class="task-project"><button type="button" class="text-button" data-batch-project="${escapeHtml(project.id)}">${escapeHtml(project.name)}</button> · 条目 ${escapeHtml(task.itemId || task.snapshot?.itemId || '策划')} · 文档 v${escapeHtml(task.planVersion || task.snapshot?.planVersion || data.planVersions.find(v => v.id === task.planVersionId)?.version || '—')}</p>` : '';
  const snapshot = task.snapshot || {};
  const [status, statusClass] = taskStatus(task);
  const text = ui.streams.has(task.id) ? ui.streams.get(task.id) : message?.content || '';
  const assets = data.assets.filter((asset) => asset.taskId === task.id && asset.kind === 'generated');
  const details = { '供应商': snapshot.providerName, '模型': snapshot.modelName, '实际模型 ID': snapshot.modelId, '类型': snapshot.kind === 'image' ? '图片生成' : '文字对话', '提示词': snapshot.prompt, ...(snapshot.kind === 'chat' && snapshot.reasoningEffort ? { '思考程度': providerReasoningLabel(snapshot.reasoningEffort) } : {}), '参数': snapshot.params, '参考图': snapshot.referenceAssetIds?.length || 0, '创建时间': task.createdAt };
  return `<div class="task-card" data-task-card="${escapeHtml(task.id)}">${trace}<div class="task-meta"><span>${escapeHtml(snapshot.modelName || '模型')}</span><span>·</span><span>${escapeHtml(snapshot.providerName || '供应商')}</span><span class="status ${statusClass}">${isActive(task) ? '<span class="spinner"></span>' : ''}${status}</span></div>${text ? `<div class="task-response" data-task-response="${escapeHtml(task.id)}">${escapeHtml(text)}</div>` : `<div class="task-response" data-task-response="${escapeHtml(task.id)}"></div>`}${isActive(task) && !text ? '<p class="pending-text">请求正在处理中，请稍候。关闭应用不会自动重新提交。</p>' : ''}${assets.length ? `<div class="task-image-grid ${assets.length === 1 ? 'single' : ''}">${assets.map((asset) => assetCard(asset)).join('')}</div>` : ''}${task.error ? `<div class="task-error">${escapeHtml(task.error)}</div>` : ''}${task.status === 'uncertain' ? '<div class="task-error">请求可能已经在供应商处执行并计费，请先核对供应商记录。应用不会自动重试。</div>' : ''}${renderUsage(task.usage)}<div class="task-actions">${isActive(task) ? `<button type="button" class="text-button danger" data-cancel-task="${escapeHtml(task.id)}" ${task.cancelRequested || ui.cancellingTaskIds.has(task.id) ? 'disabled' : ''}>${task.cancelRequested || ui.cancellingTaskIds.has(task.id) ? '正在取消…' : task.status === 'queued' ? '取消排队' : '取消等待'}</button>` : ''}<button type="button" class="text-button" data-copy-prompt="${escapeHtml(task.id)}">复制提示词</button>${!isActive(task) && task.purpose !== 'batch' ? `<button type="button" class="text-button" data-reuse-task="${escapeHtml(task.id)}">${task.status === 'uncertain' ? '查看并复用参数' : '复用参数'}</button>` : ''}${text ? `<button type="button" class="text-button" data-copy-response="${escapeHtml(task.id)}">复制回复</button>` : ''}</div><details class="task-details"><summary>查看请求快照</summary><pre>${escapeHtml(JSON.stringify(details, null, 2))}</pre></details></div>`;
}

function renderMessages(forceBottom = false) {
  const scroller = $('message-scroll');
  const keepAtBottom = forceBottom || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  const previousScroll = scroller.scrollTop;
  const openDetails = new Set([...$('messages').querySelectorAll('details[open]')].map((element) => element.closest('[data-task-card]')?.dataset.taskCard));
  const conversation = byId('conversations', ui.conversationId);
  $('conversation-title').textContent = conversation?.title || '新对话';
  $('delete-conversation').hidden = !conversation;
  $('delete-conversation').disabled = Boolean(activeTask()) || Boolean(conversation?.projectId);
  $('source-project-button').hidden = !conversation || Boolean(conversation.projectId);
  $('delete-conversation').title = conversation?.projectId ? '项目对话请返回项目，使用“删除项目”' : '';
  const messages = data.messages.filter((message) => message.conversationId === ui.conversationId).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  $('welcome').hidden = messages.length > 0;
  $('messages').innerHTML = messages.map((message) => {
    const user = message.role === 'user';
    const task = byId('tasks', message.taskId);
    const references = (message.assetIds || []).map((id) => byId('assets', id)).filter(Boolean);
    return `<article class="message ${user ? 'user' : 'assistant'}"><div class="message-header"><span class="message-avatar" aria-hidden="true">${user ? '我' : '✦'}</span><span>${user ? '你' : '绘境'}</span><time class="message-time">${escapeHtml(formatTime(message.createdAt))}</time></div>${!user && task ? renderTask(task, message) : `<div class="message-body">${escapeHtml(message.content)}</div>${references.length ? `<div class="reference-previews message-body">${references.map((asset) => safeAssetUrl(asset) ? `<button type="button" class="reference-preview" data-preview-asset="${escapeHtml(asset.id)}"><img src="${escapeHtml(safeAssetUrl(asset))}" alt="参考图"></button>` : '').join('')}</div>` : ''}`}</article>`;
  }).join('');
  for (const element of $('messages').querySelectorAll('[data-task-card]')) if (openDetails.has(element.dataset.taskCard)) element.querySelector('details').open = true;
  scroller.scrollTop = keepAtBottom ? scroller.scrollHeight : previousScroll;
}

function modelReasoningSummary(model) {
  if (model.kind !== 'chat' || (!model.reasoningEffort && !Array.isArray(model.reasoningEfforts))) return '';
  const enabled = studioEffortContext(model)?.enabled || [];
  const options = enabled.length ? ' · 可选：' + enabled.map(providerReasoningLabel).join('、') : '';
  return '<small>默认思考程度：' + escapeHtml(providerReasoningLabel(model.reasoningEffort) + options) + '</small>';
}

function renderProviders() {
  const available = data.models.filter((model) => model.enabled && byId('providers', model.providerId)?.enabled).length;
  $('provider-stats').innerHTML = `<div class="stat"><small>已配置供应商</small><strong>${data.providers.length}</strong></div><div class="stat"><small>可选模型</small><strong>${available}</strong><span class="model-breakdown">对话 ${enabledModels('chat').length} · 生图 ${enabledModels('image').length}</span></div><div class="stat"><small>密钥保存方式</small><strong class="text">系统安全存储加密</strong></div>`;
  $('provider-list').innerHTML = data.providers.map((provider) => {
    const models = data.models.filter((model) => model.providerId === provider.id);
    return `<article class="provider-card ${provider.enabled ? '' : 'disabled'}"><div class="provider-heading"><div class="provider-mark" aria-hidden="true">${escapeHtml(Array.from(provider.name || '◇')[0])}</div><div><h2>${escapeHtml(provider.name)}</h2><small>${escapeHtml((data.protocols || []).find(p => p.id === provider.protocol)?.label || (provider.protocol && provider.protocol !== 'openai' ? provider.protocol : 'OpenAI Chat Completions'))}</small></div><span class="status ${provider.enabled ? 'success' : ''}">${provider.enabled ? '已启用' : '已停用'}</span></div><code class="provider-url">${escapeHtml(provider.baseUrl)}</code><div class="provider-key">密钥：${provider.hasKey ? '已加密保存 · 不回显' : '尚未配置'}</div><div class="provider-scope">模型配置 · ${models.length}</div><div class="models-list">${models.map((model) => `<div class="model-row ${model.enabled ? '' : 'disabled'}"><div class="model-row-content"><b>${escapeHtml(model.name)}</b><small>${escapeHtml(model.modelId)}</small>${modelReasoningSummary(model)}</div><span class="model-kind">${model.kind === 'image' ? '生图' : '对话'}${model.enabled ? '' : ' · 停用'} · ${escapeHtml((data.protocols || []).find(p => p.id === model.protocol)?.label || (model.protocol && model.protocol !== 'openai' ? model.protocol : model.kind === 'image' ? 'OpenAI Images' : 'OpenAI Chat Completions'))}</span><button type="button" class="text-button" data-edit-model="${escapeHtml(model.id)}">编辑</button><button type="button" class="text-button danger" data-delete-model="${escapeHtml(model.id)}">删除</button></div>`).join('') || '<div class="provider-empty-badge">待配置模型</div>'}</div><button type="button" class="text-button add-model" data-add-model="${escapeHtml(provider.id)}">＋ 手动添加模型</button><div class="provider-actions"><button type="button" class="button" data-test-provider="${escapeHtml(provider.id)}">测试连接</button><button type="button" class="button" data-edit-provider="${escapeHtml(provider.id)}">编辑</button><button type="button" class="button" data-toggle-provider="${escapeHtml(provider.id)}">${provider.enabled ? '停用' : '启用'}</button><button type="button" class="button danger" data-delete-provider="${escapeHtml(provider.id)}">删除</button></div></article>`;
  }).join('') || '<div class="empty-state"><h2>连接你的第一个供应商</h2><p>填写 API 地址与密钥，再添加你要使用的模型。</p><button type="button" class="button primary" data-action="add-provider">＋ 添加供应商</button></div>';
}

const usageKeys = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens'];
function usageEntries(usage) {
  return usageKeys.filter((key) => Number.isFinite(usage?.[key]) && usage[key] >= 0).map((key) => [key, usage[key]]);
}
function renderUsage(usage) {
  const entries = usageEntries(usage);
  return `<p class="task-usage">用量：${entries.length ? entries.map(([key, value]) => `${key}: ${value}`).join(' · ') : '未提供'}（仅供应商返回的 token 数；不估算费用）</p>`;
}

function renderHistory() {
  const query = $('history-search').value.trim().toLocaleLowerCase();
  // Project names can change independently of the original conversation title.
  const projectsByConversation = new Map(data.projects.map(project => [project.conversationId, project]));
  const conversations = sortRecent(data.conversations).filter((conversation) => {
    if (!query) return true;
    const messages = data.messages.filter((message) => message.conversationId === conversation.id).map((message) => message.content || '');
    const snapshots = data.tasks.filter((task) => task.conversationId === conversation.id).flatMap((task) => {
      const snapshot = task.snapshot || {};
      return [snapshot.providerName, snapshot.providerId, snapshot.modelName, snapshot.modelId, snapshot.modelBindingId, snapshot.prompt];
    });
    return [projectsByConversation.get(conversation.id)?.name, conversation.title, ...messages, ...snapshots].some((value) => String(value || '').toLocaleLowerCase().includes(query));
  });
  const totals = {};
  let reported = 0;
  for (const task of data.tasks) {
    const entries = usageEntries(task.usage);
    if (entries.length) reported++;
    for (const [key, value] of entries) totals[key] = (totals[key] || 0) + value;
  }
  $('history-usage').innerHTML = renderUsage(totals) + `<span class="muted">${reported} / ${data.tasks.length} 次请求提供用量，缺失项不计入汇总。</span>`;
  $('history-list').innerHTML = conversations.map((conversation) => {
    const tasks = data.tasks.filter((task) => task.conversationId === conversation.id);
    const project = projectsByConversation.get(conversation.id);
    return `<article class="history-card"><button type="button" class="history-card-main" data-conversation="${escapeHtml(conversation.id)}"><h2>${escapeHtml(project?.name || conversation.title || '新的对话')}</h2><p>${escapeHtml(formatTime(conversation.updatedAt || conversation.createdAt))} · ${tasks.length} 次请求${tasks.some(isActive) ? ' · 任务处理中' : ''}</p></button><button type="button" class="text-button danger" data-delete-conversation="${escapeHtml(conversation.id)}" ${tasks.some(isActive) || project ? 'disabled' : ''}>${project ? '请在项目中删除' : '删除'}</button>${project ? `<button type="button" class="text-button" data-batch-project="${escapeHtml(project.id)}">返回项目</button>` : ''}</article>`;
  }).join('') || (data.conversations.length && query ? '<div class="empty-state"><h2>没有匹配的对话</h2><p>试试标题、正文、回复、模型或供应商关键词。</p></div>' : '<div class="empty-state"><h2>这里还没有对话</h2><p>从一条消息开始，创作过程会自动保存。</p></div>');
}

function galleryAssets() {
  const query = $('gallery-search').value.trim().toLocaleLowerCase();
  const kind = $('gallery-kind').value || 'generated';
  return sortRecent(data.assets.filter((asset) => (!ui.galleryProjectId || (asset.projectId || byId('tasks', asset.taskId)?.projectId || asset.snapshot?.projectId) === ui.galleryProjectId) && (ui.view !== 'favorites' || asset.favorite) && (kind === 'all' || asset.kind === kind) && [asset.fileName, asset.snapshot?.prompt, byId('tasks', asset.taskId)?.snapshot?.prompt].some((value) => String(value || '').toLocaleLowerCase().includes(query))));
}

function renderGallery() {
  const favorites = ui.view === 'favorites';
  $('gallery-project').innerHTML = '<option value="">全部项目与普通图片</option>' + data.projects.map(p => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name)}</option>`).join('');
  $('gallery-project').value = ui.galleryProjectId || '';
  $('gallery-project-back').hidden = !ui.galleryProjectId;
  $('gallery-project-back').dataset.batchProject = ui.galleryProjectId || '';
  $('gallery-title').textContent = favorites ? '我的收藏' : '我的图片';
  const assets = galleryAssets();
  const selectable = assets.filter((asset) => !asset.missing);
  const visible = new Set(selectable.map(asset => asset.id));
  for (const id of ui.selectedAssetIds) if (!visible.has(id)) ui.selectedAssetIds.delete(id);
  $('gallery-selection-count').textContent = `已选 ${ui.selectedAssetIds.size} 张`;
  $('export-selected-button').disabled = !ui.selectedAssetIds.size || Boolean(ui.dataOperation);
  $('select-all-assets').disabled = !selectable.length || Boolean(ui.dataOperation);
  $('select-all-assets').textContent = selectable.length && selectable.every((asset) => ui.selectedAssetIds.has(asset.id)) ? '取消本页全选' : '全选当前结果';
  $('gallery-content').innerHTML = assets.map((asset) => assetCard(asset, true)).join('') || `<div class="empty-state"><h2>${$('gallery-search').value.trim() ? '没有匹配的图片' : favorites ? '收藏值得留住的画面' : $('gallery-kind').value === 'reference' ? '暂无导入素材' : '等待你的第一幅作品'}</h2><p>${favorites ? '点击图片下方的爱心，即可添加到这里。' : '可切换生成图片与导入素材，按提示词或文件名搜索。'}</p><button type="button" class="button" data-action="new-image">开始创作</button></div>`;
}

async function newConversation(mode) {
  if ($('prompt').value.trim() || ui.referenceAssetIds.length) {
    if (!await confirmAction('开始新对话？', '当前输入框中还有未发送的内容。开始新对话会清空这些草稿。', '新建对话')) return;
  }
  ui.conversationId = null;
  ui.reasoningChoice = null;
  ui.imageReuse = null;
  ui.requireModelSelection = false;
  ui.referenceAssetIds = [];
  ui.requestId = null;
  $('prompt').value = '';
  if (mode) await setMode(mode);
  showView('studio');
  renderAll();
  $('prompt').focus();
}

async function openConversation(id) {
  const project = data.projects.find(p => p.conversationId === id);
  if (project) { await batchUI.open(project.id); return; }
  if (id !== ui.conversationId && ($('prompt').value.trim() || ui.referenceAssetIds.length)) {
    if (!await confirmAction('切换对话？', '当前输入框中还有未发送的内容。切换对话会清空这些草稿。', '切换对话')) return;
    $('prompt').value = '';
    ui.referenceAssetIds = [];
  }
  if (ui.conversationId !== id) {
    ui.requestId = null;
    ui.reasoningChoice = null;
    ui.imageReuse = null;
  }
  ui.conversationId = id;
  const latest = sortRecent(data.tasks.filter((task) => task.conversationId === id))[0];
  if (latest?.snapshot) {
    ui.mode = latest.snapshot.kind;
    ui.modelId = latest.snapshot.modelBindingId;
    ui.requireModelSelection = false;
  }
  showView('studio');
  renderAll();
  renderMessages(true);
}

async function submitTask(event) {
  event.preventDefault();
  if (ui.imageReuse && ui.mode === 'image') renderComposer();
  const model = selectedModel();
  const prompt = $('prompt').value.trim();
  if (!model || !prompt || ui.submitting || ui.dataOperation || data.settings.maintenance || activeTask() || [...ui.acceptedTasks.values()].some((task) => task.conversationId === ui.conversationId)) return;
  if (ui.referenceAssetIds.length && !model.referenceImages) {
    toast('当前模型不支持参考图，请先移除参考图或选择兼容模型。');
    return;
  }
  const review = imageReuseReview(model);
  if (review) {
    const reuse = ui.imageReuse;
    const message = '历史 → 当前\n' + review.changes.join('\n') + '\n\n确认仅保留当前参数，不会发送请求。另点“开始生成”才会提交，可能产生费用。';
    if (await confirmAction('核对图片生成参数', message, '确认参数')) {
      if (reuse === ui.imageReuse && imageReuseReview(selectedModel())?.signature === review.signature) reuse.approved = review.signature;
      else toast('配置已变化，本次确认未生效。请重新核对。');
    }
    renderComposer();
    return;
  }
  ui.submitting = true;
  renderComposer();
  renderDataOperations();
  const effort = ui.reasoningChoice?.value;
  let submitted = false;
  let accepted = false;
  try {
    if (!ui.conversationId) {
      const conversation = await api('conversation.create', { title: prompt.slice(0, 40) });
      ui.conversationId = conversation.id;
      if (!byId('conversations', conversation.id)) data.conversations.push(conversation);
    }
    const params = ui.mode === 'image' ? imageParameters(model) : {};
    const payload = { conversationId: ui.conversationId, providerId: model.providerId, modelBindingId: model.id, kind: ui.mode, prompt, params, referenceAssetIds: [...ui.referenceAssetIds] };
    if (ui.mode === 'chat' && effort !== undefined) payload.reasoningEffort = effort;
    const fingerprint = JSON.stringify(payload);
    if (!ui.requestId || ui.requestPayload !== fingerprint) ui.requestId = crypto.randomUUID();
    ui.requestPayload = fingerprint;
    submitted = true;
    const task = await api('task.submit', { requestId: ui.requestId, ...payload });
    if (!task?.id) throw new Error('未收到有效任务记录。');
    accepted = true;
    ui.acceptedTasks.set(task.id, task);
    data.tasks = [...data.tasks.filter((item) => item.id !== task.id), task];
    ui.conversationId = task.conversationId || payload.conversationId;
    ui.submissionNotice = '任务已受理，可能产生费用，请勿重复发送。可刷新查看任务记录。';
    $('prompt').value = '';
    ui.referenceAssetIds = [];
    ui.imageReuse = null;
    ui.requestId = null;
    ui.requestPayload = null;
    renderComposer();
    try { await refresh(); renderMessages(true); }
    catch { toast('任务已受理，可能已执行并计费，请勿重发。记录刷新失败，请点击“刷新任务记录”。'); }
  } catch (error) {
    if (accepted) toast('任务已受理，可能已执行并计费，请勿重发。请刷新任务记录。');
    else toast(submitted ? `提交结果未确认：${error.message || '连接中断'}。草稿已保留；未修改内容时重试会使用同一请求标识，请勿另建重复请求。` : error.message || '创建对话失败，请重试。');
  } finally { ui.submitting = false; renderComposer(); renderDataOperations(); }
}

function openEditor(title, content) {
  $('editor-title').textContent = title;
  $('editor-content').innerHTML = content;
  $('editor-dialog').showModal();
}

function providerEditor(id) {
  providerUI?.open(id);
}

function modelEditor(providerId, id) {
  providerUI?.close();
  const model = id ? byId('models', id) : null;
  const provider = byId('providers', providerId || model?.providerId);
  if (!provider) return;
  const protocols = data.protocols?.length ? data.protocols : [
    { id: 'openai-chat', label: 'OpenAI Chat Completions', kinds: ['chat'] },
    { id: 'openai-responses', label: 'OpenAI Responses', kinds: ['chat'] },
    { id: 'anthropic', label: 'Anthropic Messages', kinds: ['chat'] },
    { id: 'gemini', label: 'Gemini API', kinds: ['chat', 'image'] },
    { id: 'openai-images', label: 'OpenAI Images', kinds: ['image'] },
  ];
  const legacyProtocol = kind => kind === 'image' ? 'openai-images' : 'openai-chat';
  const initialProtocol = model ? (!model.protocol || model.protocol === 'openai' ? legacyProtocol(model.kind) : model.protocol) : (provider.protocol && provider.protocol !== 'openai' ? provider.protocol : 'openai-chat');
  const initialKind = model?.kind || protocols.find(p => p.id === initialProtocol)?.kinds[0] || 'chat';
  const nativeImage = initialProtocol === 'gemini';
  const defaults = protocol => protocol === 'gemini' ? { sizes: ['1:1'], qualities: ['1K', '2K', '4K'], maxImages: 1 } : { sizes: ['1024x1024', '1536x1024', '1024x1536'], qualities: [], maxImages: 1 };
  const imageDefaults = defaults(initialProtocol);
  openEditor(model ? '编辑模型' : '手动添加模型', `<form id="model-form" class="modal-form"><p class="field-help">供应商：${escapeHtml(provider.name)}。实际模型 ID 请按供应商提供的名称填写。</p><label class="form-field"><span>显示名称</span><input name="name" required maxlength="80" value="${escapeHtml(model?.name || '')}" placeholder="例如：我的创作模型"></label><label class="form-field"><span>实际模型 ID</span><input name="modelId" id="model-id" required maxlength="200" value="${escapeHtml(model?.modelId || '')}" placeholder="填写供应商的 model 参数" autocomplete="off" spellcheck="false"></label><label class="form-field"><span>用途</span><select name="kind" id="model-kind"><option value="chat" ${initialKind === 'chat' ? 'selected' : ''}>文字对话</option><option value="image" ${initialKind === 'image' ? 'selected' : ''}>图片生成</option></select></label><label class="form-field"><span>调用协议</span><select name="protocol" id="model-protocol">${protocols.map(p => `<option value="${escapeHtml(p.id)}" ${p.id === initialProtocol ? 'selected' : ''}>${escapeHtml(p.label)}</option>`).join('')}</select></label><div id="model-reasoning-option" hidden><div id="model-reasoning-choices"></div><label class="form-field"><span>默认思考程度</span><select name="reasoningEffort" id="model-reasoning-select" disabled></select><small id="model-reasoning-help" class="field-help"></small></label></div><div id="model-image-options" ${initialKind === 'image' ? '' : 'hidden'}><label class="form-field"><span id="model-sizes-label">${nativeImage ? '支持的宽高比' : '支持的图片尺寸'}</span><input id="model-sizes" name="sizes" value="${escapeHtml((model?.sizes?.length ? model.sizes : imageDefaults.sizes).join(', '))}"><small id="model-sizes-help" class="field-help">${nativeImage ? '以逗号分隔，例如 1:1, 16:9, 9:16。' : '以逗号分隔，例如 1024x1024, 1536x1024, 1024x1536，也可填写 auto。'}</small></label><label class="form-field"><span id="model-qualities-label">${nativeImage ? '分辨率（1K、2K、4K）' : '支持的画质（可留空）'}</span><input id="model-qualities" name="qualities" value="${escapeHtml((model?.qualities || imageDefaults.qualities).join(', '))}"><small class="field-help">只填写供应商明确支持的值，以英文逗号分隔；留空不发送画质参数。</small></label><label class="form-field"><span>单次最多生成张数</span><input id="model-max-images" name="maxImages" type="number" min="1" max="${nativeImage ? 1 : 10}" ${nativeImage ? 'readonly' : ''} value="${Number(model?.maxImages) || 1}"></label></div><label class="form-field" id="model-token-option" ${initialProtocol === 'anthropic' ? '' : 'hidden'}><span>最大输出 Token 数</span><input name="maxOutputTokens" type="number" min="1" step="1" value="${Number(model?.maxOutputTokens) || 4096}"></label><label class="checkbox-field" id="model-vision-option" ${initialKind === 'image' ? 'hidden' : ''}><input name="vision" type="checkbox" ${model?.vision ? 'checked' : ''}>支持图片理解（用于截图分析；请按供应商能力开启）</label><label class="checkbox-field" id="model-stream-option" ${initialKind === 'image' ? 'hidden' : ''}><input name="stream" type="checkbox" ${model?.stream === false ? '' : 'checked'}>支持流式回复</label><label class="checkbox-field" id="model-stream-usage-option" ${initialKind === 'chat' && initialProtocol === 'openai-chat' ? '' : 'hidden'}><input name="streamUsage" type="checkbox" ${model?.streamUsage ? 'checked' : ''}>流式回复返回用量（需供应商支持）</label><label class="checkbox-field" id="model-reference-option" ${initialKind === 'image' ? '' : 'hidden'}><input name="referenceImages" type="checkbox" ${model?.referenceImages ? 'checked' : ''}>支持参考图编辑</label><label class="checkbox-field"><input name="enabled" type="checkbox" ${model?.enabled === false ? '' : 'checked'}>启用该模型</label><div id="form-error" class="form-error" hidden></div><div class="modal-footer"><button type="button" class="button" data-action="close-editor">取消</button><button type="submit" class="button primary">保存模型</button></div></form>`);
  function updateReasoning(kind, protocol, modelId, saved = {}) {
    const info = protocols.find(p => p.id === protocol);
    const levels = kind === 'chat' ? providerReasoningLevels(info, modelId) : [];
    const enabled = levels.length ? providerEnabledEfforts(info, { ...saved, kind, modelId, protocol }) : [];
    const select = $('model-reasoning-select');
    $('model-reasoning-option').hidden = !levels.length;
    $('model-reasoning-choices').innerHTML = levels.length ? providerEffortChoices(levels, enabled) : '';
    select.disabled = !enabled.length;
    select.innerHTML = providerReasoningOptions(enabled, saved?.reasoningEffort);
    $('model-reasoning-help').textContent = levels.length && providerReasoningManual(info, modelId)
      ? '请按供应商文档选择；不支持的参数可能导致请求失败。'
      : '选择供应商默认时，不发送思考程度参数。';
  }
  updateReasoning(initialKind, initialProtocol, model?.modelId || '', model);
  $('model-reasoning-choices').addEventListener('change', () => {
    const enabled = new FormData($('model-form')).getAll('reasoningEfforts');
    const select = $('model-reasoning-select');
    select.innerHTML = providerReasoningOptions(enabled, select.value);
    select.disabled = !enabled.length;
  });
  // A different model or protocol must not silently inherit the old setting.
  $('model-id').addEventListener('input', () => updateReasoning($('model-kind').value, $('model-protocol').value, $('model-id').value));
  function updateOptions(source) {
    const kindInput = $('model-kind'), protocolInput = $('model-protocol');
    if (source === 'kind' && !protocols.find(p => p.id === protocolInput.value)?.kinds.includes(kindInput.value)) protocolInput.value = legacyProtocol(kindInput.value);
    if (source === 'protocol' && !protocols.find(p => p.id === protocolInput.value)?.kinds.includes(kindInput.value)) kindInput.value = protocols.find(p => p.id === protocolInput.value)?.kinds[0] || 'chat';
    const image = kindInput.value === 'image', native = protocolInput.value === 'gemini';
    updateReasoning(kindInput.value, protocolInput.value, $('model-id').value);
    $('model-image-options').hidden = !image;
    $('model-vision-option').hidden = image;
    $('model-stream-option').hidden = image;
    $('model-stream-usage-option').hidden = image || protocolInput.value !== 'openai-chat';
    $('model-reference-option').hidden = !image;
    $('model-token-option').hidden = protocolInput.value !== 'anthropic';
    $('model-sizes-label').textContent = native ? '支持的宽高比' : '支持的图片尺寸';
    $('model-sizes-help').textContent = native ? '以逗号分隔，例如 1:1, 16:9, 9:16。' : '以逗号分隔，例如 1024x1024, 1536x1024, 1024x1536，也可填写 auto。';
    $('model-qualities-label').textContent = native ? '分辨率（1K、2K、4K）' : '支持的画质（可留空）';
    $('model-max-images').max = native ? '1' : '10'; $('model-max-images').readOnly = native;
    if (image) { const options = defaults(protocolInput.value); $('model-sizes').value = options.sizes.join(', '); $('model-qualities').value = options.qualities.join(', '); $('model-max-images').value = String(options.maxImages); }
  }
  $('model-kind').addEventListener('change', () => updateOptions('kind'));
  $('model-protocol').addEventListener('change', () => updateOptions('protocol'));
  $('model-form').addEventListener('submit', async event => {
    event.preventDefault();
    const form = event.currentTarget, values = new FormData(form), kind = values.get('kind');
    const protocol = values.get('protocol') || legacyProtocol(kind);
    const modelId = values.get('modelId').trim();
    const levels = kind === 'chat' ? providerReasoningLevels(protocols.find(p => p.id === protocol), modelId) : [];
    const checked = values.getAll('reasoningEfforts');
    const reasoningEfforts = levels.filter(level => checked.includes(level));
    const effort = values.get('reasoningEffort') || '';
    const payload = { ...(model ? { id: model.id } : {}), providerId: provider.id, name: values.get('name').trim(), modelId, kind, protocol,
      ...(levels.length ? { reasoningEfforts, reasoningEffort: reasoningEfforts.includes(effort) ? effort : '' } : {}),
      vision: kind === 'chat' && values.has('vision'), stream: kind === 'chat' && values.has('stream'), streamUsage: kind === 'chat' && protocol === 'openai-chat' && values.has('streamUsage'),
      qualities: kind === 'image' ? values.get('qualities').split(/[,，\n]/).map(v => v.trim()).filter(Boolean) : [], referenceImages: kind === 'image' && values.has('referenceImages'),
      sizes: kind === 'image' ? values.get('sizes').split(/[,，\n]/).map(v => v.trim()).filter(Boolean) : [], maxImages: kind === 'image' ? protocol === 'gemini' ? 1 : Number(values.get('maxImages')) : 1,
      ...(protocol === 'anthropic' ? { maxOutputTokens: Number(values.get('maxOutputTokens')) || 4096 } : {}), enabled: values.has('enabled') };
    await saveForm(form, 'model.save', payload, '模型已保存。');
  });
}

async function saveForm(form, method, payload, message) {
  const button = form.querySelector('[type="submit"]');
  button.disabled = true;
  $('form-error').hidden = true;
  try {
    await api(method, payload);
    const keyInput = form.querySelector('[name="apiKey"]');
    if (keyInput) keyInput.value = '';
    $('editor-dialog').close();
    await refresh();
    toast(message);
  } catch (error) {
    const errorElement = $('form-error');
    if (errorElement && $('editor-dialog').open) {
      errorElement.textContent = error.message || '保存失败，请检查输入。';
      errorElement.hidden = false;
    } else toast(error.message || '保存后刷新失败，请重新打开设置页面。');
  } finally { button.disabled = false; }
}

async function deleteConversation(id) {
  if (data.projects.some(p => p.conversationId === id) || byId('conversations', id)?.projectId) { toast('请返回项目后点击“删除项目”；已保存的图片仍会保留。'); return; }
  if (!id) return;
  if (data.tasks.some((task) => task.conversationId === id && isActive(task))) { toast('请等待当前任务结束后再删除对话。'); return; }
  if (!await confirmAction('删除这段对话？', '该对话及其任务记录将被删除，已保存的图片仍保留在“我的图片”中。此操作无法撤销。', '删除对话')) return;
  await api('conversation.delete', { id });
  if (ui.conversationId === id) { ui.conversationId = null; ui.reasoningChoice = null; ui.referenceAssetIds = []; }
  await refresh();
  toast('对话已删除。');
}

async function reuseTask(id) {
  const task = byId('tasks', id);
  if (!task || isActive(task)) return;
  if (task.status === 'uncertain' && !await confirmAction('先检查供应商执行记录', '该任务可能已经执行并计费。请先到供应商处核对状态。继续后只会把参数填入输入框，再次发送会创建新任务并可能再次计费。', '我已了解，填入参数')) return;
  if (($('prompt').value.trim() || ui.referenceAssetIds.length) && !await confirmAction('替换当前草稿？', '复用参数会替换当前输入框中的提示词和参考图。', '替换草稿')) return;
  const draft = await api('task.reuse', { id });
  const missingReferences = draft.missingReferenceAssetIds || [];
  if (missingReferences.length && !await confirmAction('原参考图已缺失', `有 ${missingReferences.length} 张参考图已删除或文件缺失。继续会将其移出草稿，历史快照不变；请补充参考图并检查参数后再发送。`, '了解并填入草稿')) return;
  ui.conversationId = draft.conversationId || task.conversationId;
  ui.mode = draft.kind || task.snapshot.kind;
  ui.imageReuse = ui.mode === 'image' ? { original: draft, approved: null } : null;
  ui.modelId = draft.modelBindingId || '';
  ui.referenceAssetIds = (draft.referenceAssetIds || []).filter((id) => !missingReferences.includes(id));
  ui.requestId = null;
  $('prompt').value = draft.prompt || '';
  const requested = byId('models', ui.modelId);
  const missing = Boolean(draft.configurationMissing) || !selectedModel() || Boolean(draft.providerId && draft.providerId !== requested?.providerId);
  ui.requireModelSelection = missing;
  if (missing) ui.modelId = '';
  const restored = restoreStudioEffort(draft, selectedModel());
  showView('studio');
  renderAll(ui.imageReuse ? draft.params || {} : undefined);
  if (missing) {
    // Preserve the prompt but require a deliberate model choice after a binding
    // disappeared. Do not silently route a historical request to a new provider.
    toast('原供应商或模型已删除、停用，请重新选择模型并检查参数。');
  } else if (imageReuseReview(selectedModel())) {
    toast('历史图片参数与当前配置不同，请核对差异。尚未发送请求。');
  } else if (!restored) {
    toast('原思考档位已不可用，已恢复模型设置。请检查思考程度后再发送。');
  } else toast('参数已填入。点击发送会创建新的请求，并可能产生费用。');
  $('prompt').focus();
}

async function cancelTask(id) {
  const task = byId('tasks', id);
  if (!task || !isActive(task) || task.cancelRequested || ui.cancellingTaskIds.has(id)) return;
  ui.cancellingTaskIds.add(id);
  renderMessages();
  try {
    const result = await api('task.cancel', { id });
    if (result?.id && (!byId('tasks', id) || isActive(byId('tasks', id)) || !isActive(result))) {
      data.tasks = data.tasks.map((item) => item.id === id ? result : item);
      if (ui.acceptedTasks.has(id)) ui.acceptedTasks.set(id, result);
    }
    if (!isActive(byId('tasks', id) || result || task)) ui.cancellingTaskIds.delete(id);
    toast(result?.status === 'cancelled' ? '已取消排队，此任务未向供应商发送。' : '已请求取消本地等待，上游可能继续执行并计费，请核对供应商记录。');
  } catch (error) {
    ui.cancellingTaskIds.delete(id);
    toast(`取消结果未确认：${error.message || '连接中断'}。请刷新检查任务状态，上游可能继续执行并计费。`);
  }
  renderAll();
}

async function deleteAsset(id) {
  if (!byId('assets', id)) return;
  if (!await confirmAction('删除这张图片？', '将永久删除本机图片文件和素材记录，无法撤销。历史请求快照保留，但其中的参考图引用可能缺失，复用时需重新导入；活动任务引用的素材不能删除。', '删除图片')) return;
  await api('asset.delete', { id });
  data.assets = data.assets.filter((asset) => asset.id !== id);
  ui.selectedAssetIds.delete(id);
  if (ui.referenceAssetIds.includes(id)) { ui.referenceAssetIds = ui.referenceAssetIds.filter((assetId) => assetId !== id); ui.requestId = null; }
  renderAll();
  try { await refresh(); toast('图片已删除。'); }
  catch { toast('图片已删除，列表刷新失败，请刷新查看。'); }
}

async function runDataOperation(operation) {
  if (ui.dataOperation || data.settings.maintenance || ui.submitting) return;
  if (data.tasks.some(isActive)) { toast('请先等待或取消活动任务，再备份或恢复。'); return; }
  ui.dataOperation = operation;
  ui.dataOperationStatus = '';
  renderAll();
  try {
    const result = await api(`settings.${operation}`);
    const restored = operation === 'restore' && result?.restored === true;
    const saved = operation === 'backup' && result?.saved === true;
    if (restored) {
      // Invalidate snapshots that were already in flight before restoration.
      ui.dataEpoch++;
      batchUI.reset();
      ui.galleryProjectId = '';
      for (const key of ['providers', 'models', 'conversations', 'messages', 'tasks', 'assets', 'documents', 'projects', 'planVersions', 'batchRuns', 'batchOutputs']) data[key] = [];
      data.settings = {};
      ui.conversationId = null;
      ui.reasoningChoice = null;
      ui.imageReuse = null;
      ui.modelId = '';
      ui.requireModelSelection = true;
      ui.referenceAssetIds = [];
      ui.selectedAssetIds.clear();
      ui.acceptedTasks.clear();
      ui.cancellingTaskIds.clear();
      ui.streams.clear();
      ui.requestId = null;
      ui.requestPayload = null;
      ui.submissionNotice = '';
      $('prompt').value = '';
      $('image-size').value = '';
      $('image-count').value = '';
      $('image-quality').value = '';
      $('history-search').value = '';
      $('gallery-search').value = '';
      $('editor-dialog').close();
      $('image-dialog').close();
      $('image-dialog-preview').src = '';
    }
    ui.dataOperationStatus = restored ? `恢复完成。${result.recoveryDirectory ? `原数据恢复点：${result.recoveryDirectory}。` : ''}请重新选择模型；跨机器或系统账户的加密密钥可能需要重新填写。` : saved ? `${result.complete === false ? `备份不完整：缺失 ${result.missingAssets?.length || 0} 张原图，仅保存可用数据；缺失图片无法从此备份恢复。` : '已备份。'}${result.directory ? `目录：${result.directory}。` : ''}请保留整个备份目录。` : '已取消，未执行数据操作。';
    try { await refresh(); }
    catch { ui.dataOperationStatus += '数据刷新失败，请点击刷新数据；恢复后请勿沿用旧草稿。'; }
    toast(ui.dataOperationStatus);
  } catch (error) {
    ui.dataOperationStatus = `${operation === 'backup' ? '备份' : '恢复'}未完成：${error.message || '操作失败'}。`;
    toast(ui.dataOperationStatus);
  } finally {
    ui.dataOperation = '';
    renderAll();
  }
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text || ''); toast('已复制。'); }
  catch { toast('复制失败，请选中文字后使用 Ctrl + C。'); }
}

async function handleClick(event) {
  const button = event.target.closest('button, summary[data-batch-action]');
  if (!button || button.disabled) return;
  const d = button.dataset;
  if (d.conversation || d.batchProject) $('recents').hidePopover?.();
  try {
    if ((ui.dataOperation || data.settings.maintenance) && !d.view && !['close-editor', 'close-image', 'refresh'].includes(d.action)) return;
    if (ui.submitting && (d.mode || d.assetReference || d.conversation || d.prompt || d.removeReference || d.reuseTask || d.openTask || ['new-conversation', 'new-image', 'import-reference'].includes(d.action))) return;
    if (d.batchAction || d.batchProject) { await batchUI.click(d); return; }
    if (d.view) { showView(d.view); return; }
    if (d.mode) { await setMode(d.mode); return; }
    if (d.conversation) { await openConversation(d.conversation); return; }
    if (d.prompt) { if (!await setMode(d.kind)) return; $('prompt').value = d.prompt; ui.requestId = null; renderComposer(); $('prompt').focus(); return; }
    if (d.providerAction) { await providerUI?.click(d); return; }
    if (d.editProvider) { providerEditor(d.editProvider); return; }
    if (d.addModel) { modelEditor(d.addModel); return; }
    if (d.editModel) { modelEditor(null, d.editModel); return; }
    if (d.deleteModel) {
      if (await confirmAction('删除模型？', '删除后不能再使用此模型发起请求，已有历史快照仍然保留。', '删除模型')) { await api('model.delete', { id: d.deleteModel }); await refresh(); }
      return;
    }
    if (d.deleteProvider) {
      const provider = byId('providers', d.deleteProvider);
      if (await confirmAction('删除供应商？', `将删除“${provider?.name || '此供应商'}”的配置、密钥和模型绑定，历史记录仍然保留。`, '删除供应商')) { await api('provider.delete', { id: d.deleteProvider }); await refresh(); }
      return;
    }
    if (d.toggleProvider) {
      const provider = byId('providers', d.toggleProvider);
      await api('provider.save', { id: provider.id, name: provider.name, baseUrl: provider.baseUrl, protocol: provider.protocol, enabled: !provider.enabled });
      await refresh();
      return;
    }
    if (d.testProvider) {
      button.disabled = true;
      button.textContent = '测试中…';
      try { const result = await api('provider.test', { id: d.testProvider }); toast(result?.message || '连接测试通过。此结果不代表具体模型已可生成。'); }
      finally { button.disabled = false; button.textContent = '测试连接'; }
      return;
    }
    if (d.deleteConversation) { await deleteConversation(d.deleteConversation); return; }
    if (d.removeReference) { ui.referenceAssetIds = ui.referenceAssetIds.filter((id) => id !== d.removeReference); ui.requestId = null; renderComposer(); return; }
    if (d.previewAsset) {
      const asset = byId('assets', d.previewAsset);
      const url = safeAssetUrl(asset);
      if (!url) { toast('图片文件不可用。'); return; }
      $('image-dialog-preview').src = url;
      $('image-dialog-title').textContent = asset.fileName || '图片预览';
      $('image-dialog').showModal();
      return;
    }
    if (d.assetReference) {
      // Attach locally to the existing draft. Never change the model or submit.
      const asset = byId('assets', d.assetReference);
      if (!safeAssetUrl(asset)) { toast('原图不可用，请刷新图片列表。'); return; }
      if (!ui.referenceAssetIds.includes(asset.id)) {
        if (ui.referenceAssetIds.length >= 4) { toast('每次最多 4 张参考图，请先移除部分图片。'); return; }
        ui.referenceAssetIds.push(asset.id);
        ui.requestId = null;
      }
      showView('studio');
      renderComposer();
      $('prompt').focus();
      return;
    }
    if (d.selectAsset) {
      const asset = byId('assets', d.selectAsset);
      if (asset && !asset.missing) { if (ui.selectedAssetIds.has(asset.id)) ui.selectedAssetIds.delete(asset.id); else ui.selectedAssetIds.add(asset.id); renderGallery(); }
      return;
    }
    if (d.deleteAsset) { await deleteAsset(d.deleteAsset); return; }
    if (d.cancelTask) { await cancelTask(d.cancelTask); return; }
    if (d.exportAsset) { const result = await api('asset.export', { id: d.exportAsset }); if (result?.saved === true && !result.canceled) toast('图片已导出。'); return; }
    if (d.favorite) { const asset = byId('assets', d.favorite); await api('asset.favorite', { id: d.favorite, favorite: !asset.favorite }); await refresh(); return; }
    if (d.openTask) { const task = byId('tasks', d.openTask); if (task) await openConversation(task.conversationId); return; }
    if (d.copyPrompt) { await copyText(byId('tasks', d.copyPrompt)?.snapshot?.prompt); return; }
    if (d.copyResponse) { await copyText(ui.streams.get(d.copyResponse) || data.messages.find((message) => message.taskId === d.copyResponse && message.role === 'assistant')?.content); return; }
    if (d.reuseTask) { await reuseTask(d.reuseTask); return; }
    switch (d.action) {
      case 'new-conversation': if (ui.view === 'batch') await batchUI.create(); else await newConversation(); break;
      case 'source-project': await batchUI.create(ui.conversationId); break;
      case 'new-image': await newConversation('image'); break;
      case 'open-providers': showView('providers'); break;
      case 'add-provider': providerEditor(); break;
      case 'close-editor': if (!providerUI?.current()?.saving) { providerUI?.close(); $('editor-dialog').close(); } break;
      case 'close-image': $('image-dialog').close(); break;
      case 'delete-conversation': await deleteConversation(ui.conversationId); break;
      case 'open-data-directory': await api('settings.openDataDirectory'); break;
      case 'refresh': await refresh(); toast(ui.acceptedTasks.size ? '任务已受理，记录尚未同步，请勿重发，请稍后刷新。' : '数据已刷新。'); break;
      case 'backup': await runDataOperation('backup'); break;
      case 'restore': await runDataOperation('restore'); break;
      case 'gallery-layout': {
        const rows = $('gallery-content').classList.toggle('gallery-rows');
        button.setAttribute('aria-pressed', String(rows));
        break;
      }
      case 'select-all-assets': {
        const assets = galleryAssets().filter((asset) => !asset.missing);
        const all = assets.length && assets.every((asset) => ui.selectedAssetIds.has(asset.id));
        for (const asset of assets) { if (all) ui.selectedAssetIds.delete(asset.id); else ui.selectedAssetIds.add(asset.id); }
        renderGallery();
        break;
      }
      case 'clear-asset-selection': ui.selectedAssetIds.clear(); renderGallery(); break;
      case 'export-selected-assets': {
        const ids = galleryAssets().filter(asset => !asset.missing && ui.selectedAssetIds.has(asset.id)).map(asset => asset.id);
        if (!ids.length) { toast('请先选择可用图片。'); break; }
        button.disabled = true;
        try { const result = await api('asset.exportMany', { ids }); if (result?.saved === true && !result.canceled) toast(`已导出 ${result.count ?? ids.length} 张图片到新子目录。`); }
        finally { renderGallery(); }
        break;
      }
      case 'reload': window.location.reload(); break;
      case 'import-reference': {
        if (ui.referenceAssetIds.length >= 4) { toast('每次请求最多支持 4 张参考图，请先移除部分图片。'); break; }
        const assets = await api('asset.import');
        if (Array.isArray(assets) && assets.length) {
          const combined = [...new Set([...ui.referenceAssetIds, ...assets.map((asset) => asset.id)])];
          ui.referenceAssetIds = combined.slice(0, 4);
          ui.requestId = null;
          await refresh();
          if (combined.length > 4) toast('本次仅添加前 4 张参考图；每次请求最多支持 4 张。');
        }
        break;
      }
    }
  } catch (error) { toast(error.message || '操作失败，请重试。'); }
}

function receiveEvent(event) {
  if (event.type === 'state.changed') refresh().catch((error) => { if (!ui.submitting && !ui.dataOperation) toast(ui.acceptedTasks.size ? '任务已受理，可能已计费，请勿重发；请刷新任务记录。' : error.message || '刷新失败。'); });
  if (event.type === 'task.delta') {
    ui.streams.set(event.taskId, event.text);
    const response = [...document.querySelectorAll('[data-task-response]')].find((element) => element.dataset.taskResponse === event.taskId);
    if (response) {
      const scroller = response.closest?.('#batch-messages, #message-scroll') || $('message-scroll');
      const atBottom = scroller.clientHeight > 0 && scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
      response.textContent = event.text;
      response.parentElement.querySelector('.pending-text')?.remove();
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    }
  }
}

const providerUI = typeof createProviderEditor === 'function' ? createProviderEditor({ $, data, api, refresh, openEditor, escapeHtml, toast, confirmAction }) : null;
const batchUI = createBatchUI({ $, data, ui, api, refresh, showView, escapeHtml, toast, confirmAction, renderTask, safeAssetUrl, formatTime });
document.addEventListener('click', handleClick);
document.addEventListener('input', event => { if (event.target.dataset?.providerField || event.target.dataset?.modelField) providerUI?.input(event.target); });
document.addEventListener('change', event => { if (event.target.tagName === 'SELECT' && (event.target.dataset?.providerField || event.target.dataset?.modelField)) providerUI?.input(event.target); });
$('editor-dialog').addEventListener('cancel', event => { if (providerUI?.current()?.saving) event.preventDefault(); else providerUI?.close(); });
document.addEventListener('input', event => { if (event.target.dataset && Object.keys(event.target.dataset).some(k => k.startsWith('batch'))) batchUI.input(event.target); });
document.addEventListener('change', event => { if (event.target.tagName === 'SELECT' && event.target.dataset && Object.keys(event.target.dataset).some(k => k.startsWith('batch'))) batchUI.input(event.target); });
document.addEventListener('keydown', event => { if (event.target.dataset?.batchField === 'chatPrompt' && event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); batchUI.click({ batchAction: 'send' }); } });
$('gallery-project').addEventListener('change', event => { ui.galleryProjectId = event.target.value; renderGallery(); });
$('composer-form').addEventListener('submit', submitTask);
$('model-select').addEventListener('change', (event) => selectModel(event.target.value).catch((error) => toast(error.message)));
$('reasoning-select').addEventListener('change', event => {
  if (event.target.disabled) return;
  const context = studioEffortContext(selectedModel());
  const value = event.target.value;
  ui.reasoningChoice = context && (value === '' || context.enabled.includes(value)) ? { scope: context.scope, value } : null;
});
$('prompt').addEventListener('input', () => { ui.requestId = null; renderComposer(); });
$('prompt').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!$('send-button').disabled) $('composer-form').requestSubmit(); } });
$('history-search').addEventListener('input', renderHistory);
$('gallery-search').addEventListener('input', renderGallery);
$('gallery-kind').addEventListener('change', renderGallery);
for (const id of ['image-size', 'image-count', 'image-quality']) {
  $(id).addEventListener('change', () => { ui.requestId = null; if (ui.imageReuse) renderComposer(); });
}
$('confirm-ok').addEventListener('click', () => finishConfirm(true));
$('confirm-cancel').addEventListener('click', () => finishConfirm(false));
$('confirm-dialog').addEventListener('cancel', (event) => { event.preventDefault(); finishConfirm(false); });
$('editor-dialog').addEventListener('close', () => {
  if (!$('editor-dialog').open) { providerUI?.close(); $('editor-content').replaceChildren(); }
});

(async () => {
  try {
    if (!window.workbench?.invoke || !window.workbench?.subscribe) throw new Error('请通过桌面应用启动工作台。直接在浏览器打开该页面无法访问本地数据库与系统密钥存储。');
    window.workbench.subscribe(receiveEvent);
    await refresh();
  } catch (error) {
    $('fatal-error-message').textContent = error.message || '本地服务启动失败。';
    $('fatal-error').hidden = false;
  }
})();
