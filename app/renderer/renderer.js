'use strict';

// The renderer only holds presentation state. Secrets, files and network requests
// stay behind the small preload API; no provider request originates in this page.
const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const data = { providers: [], models: [], protocols: [], conversations: [], messages: [], tasks: [], assets: [], documents: [], projects: [], planVersions: [], batchRuns: [], batchOutputs: [], settings: {} };
const ui = { view: 'studio', mode: 'chat', conversationId: null, modelId: '', reasoningChoice: null, requireModelSelection: false, referenceAssetIds: [], attachmentAssetIds: [], documentIds: [], chatImport: null, submitting: false, requestId: null, requestPayload: null, acceptedTasks: new Map(), submissionNotice: '', selectedAssetIds: new Set(), cancellingTaskIds: new Set(), dataOperation: '', dataOperationStatus: '', dataEpoch: 0, streams: new Map(), refreshPending: false };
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

function clearToast() {
  clearTimeout(toastTimer);
  $('toast').classList.remove('visible');
}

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
      // The state event can beat the submit acknowledgement (or the latter
      // may be lost). Never leave an editor attached to a superseded pair.
      for (const [key, row] of pendingStudioSends) {
        if (data.tasks.some(task => task.requestId === row.id)) pendingStudioSends.delete(key);
      }
      let restoredParams;
      if (ui.edit && (!data.messages.some(row => row.role === 'user' && row.taskId === ui.edit.taskId) ||
          (ui.edit.requestId && data.tasks.some(t => t.replaceTaskId === ui.edit.taskId && t.requestId === ui.edit.requestId)))) {
        restoredParams = leaveInlineEdit();
      }
      if (ui.conversationId && !ui.submitting && !ui.requestId && !byId('conversations', ui.conversationId) && !data.tasks.some((task) => task.conversationId === ui.conversationId && isActive(task))) {
        clearChatFiles();
        ui.conversationId = null;
        ui.reasoningChoice = null;
      }
      for (const id of ui.selectedAssetIds) if (!byId('assets', id)) ui.selectedAssetIds.delete(id);
      for (const task of data.tasks) if (!isActive(task)) { ui.streams.delete(task.id); ui.cancellingTaskIds.delete(task.id); }
      renderAll(restoredParams);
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

// Ordinary chat only: screenshot analysis is not a generation reference or a project write.
const CHAT_IMAGE_LIMIT = 12, CHAT_DOCUMENT_LIMIT = 6;
const chatHasFiles = () => Boolean(ui.attachmentAssetIds.length || ui.documentIds.length);
const hasStudioDraft = () => Boolean($('prompt').value.trim() || ui.referenceAssetIds.length || chatHasFiles());
function clearChatFiles() {
  ui.attachmentAssetIds = [];
  ui.documentIds = [];
  ui.chatImport = null;
}
function chatFileCard(id, image, removable) {
  const file = byId(image ? 'assets' : 'documents', id);
  const url = image ? safeAssetUrl(file) : '';
  const available = image ? Boolean(url) : Boolean(file && !file.missing);
  const name = escapeHtml(file?.fileName || (image ? '截图' : '文档'));
  const key = escapeHtml(id);
  const badge = url ? '<img src="' + escapeHtml(url) + '" alt="">' : '<b>' + escapeHtml(image ? '图片' : (file?.format || '文档').toUpperCase()) + '</b>';
  const preview = image ? 'data-preview-asset' : 'data-preview-chat-document';
  const remove = image ? 'data-remove-chat-image' : 'data-remove-chat-document';
  return '<div class="studio-file"><button type="button" class="studio-file-view" ' + preview + '="' + key + '" title="' + name +
    '" aria-label="预览' + name + '" ' + (available ? '' : 'disabled') + '>' + badge + '<span>' + (available ? '' : '已缺失 · ') + name + '</span></button>' +
    (removable ? '<button type="button" class="studio-file-remove" ' + remove + '="' + key + '" aria-label="移除' + name + '"' +
      (ui.submitting || ui.dataOperation || data.settings.maintenance ? ' disabled' : '') + '>×</button>' : '') + '</div>';
}
function chatCards(images, docs, removable = false) {
  return images.map(id => chatFileCard(id, true, removable)).join('') + docs.map(id => chatFileCard(id, false, removable)).join('');
}
function chatHistoryCards(message) {
  const markup = chatCards(message.assetIds || [], message.documentIds || []);
  return markup ? '<div class="studio-chat-files">' + markup + '</div>' : '';
}
// A transport failure may hide an accepted request. Keep every unresolved
// identity for this session, even if the editor is cancelled or A → B → A.
const pendingStudioSends = new Map();
function pendingStudioSend(sourceTaskId = ui.edit?.taskId) {
  return [...pendingStudioSends.values()].some(row =>
    row.conversationId === ui.conversationId && row.sourceTaskId === sourceTaskId);
}

function captureStudioDraft() {
  const { mode, modelId, reasoningChoice, requireModelSelection, requestId, requestPayload, imageReuse } = ui;
  return { mode, modelId, reasoningChoice, requireModelSelection, requestId, requestPayload, imageReuse,
    referenceAssetIds: [...ui.referenceAssetIds], attachmentAssetIds: [...ui.attachmentAssetIds], documentIds: [...ui.documentIds],
    text: $('prompt').value, params: imageParameters(selectedModel() || {}) };
}

// The original unsent draft (including any in-flight recovery identity) never
// becomes a part of this request. Reuse the actual form and all its guards.
function leaveInlineEdit() {
  const { text, params, ...fields } = ui.edit.previous;
  ui.returnToTask = ui.edit.taskId;
  ui.edit = null;
  clearChatFiles();
  Object.assign(ui, fields);
  $('prompt').value = text;
  return params;
}

function cancelInlineEdit() {
  if (!ui.edit || ui.submitting || ui.reviewPending || confirmResolve || ui.dataOperation || data.settings.maintenance) return;
  renderAll(leaveInlineEdit());
}

function editableStudioTask(task) {
  return task && task.conversationId === ui.conversationId && !task.projectId && !task.materialBatchId && !task.purpose &&
    !task.runId && !task.functionBatchId && !task.snapshot?.projectContext && !task.snapshot?.planContext && !task.snapshot?.refinement &&
    ['chat', 'image'].includes(task.snapshot?.kind) && ['succeeded', 'failed', 'cancelled', 'uncertain'].includes(task.status) &&
    !byId('conversations', task.conversationId)?.projectId;
}

function renderEditBanner(locked, model, fileIssue) {
  const edit = ui.edit;
  const source = byId('conversations', ui.conversationId)?.editFromConversationId;
  const origin = $('studio-edit-origin'), settings = $('studio-edit-settings');
  origin.hidden = Boolean(edit) || !source || !byId('conversations', source);
  if (origin.hidden) delete origin.dataset.conversation;
  else origin.dataset.conversation = source;
  $('studio-edit').hidden = !edit && !source;
  $('studio-edit-cancel').hidden = settings.hidden = !edit;
  $('studio-edit-cancel').disabled = settings.disabled = locked;
  const title = $('studio-edit-title'), detail = $('studio-edit-detail');
  if (edit) {
    const image = ui.mode === 'image', prefix = edit.original.editContext;
    const provider = byId('providers', model?.providerId);
    if (!model || !provider?.hasKey || fileIssue) edit.expanded = true;
    const params = image && imageParameters(model || {});
    const effort = ui.reasoningChoice?.value ?? model?.reasoningEffort;
    title.textContent = model ? model.name + ' · ' + provider.name : '重新编辑';
    detail.textContent = (image
      ? [params.size, params.quality || '默认画质', params.n + ' 张'].join(' · ')
      : (effort ? providerReasoningLabel(effort) : '供应商默认') + ' · 带入前 ' + prefix.turnCount +
        ' 轮（截图 ' + prefix.attachmentAssetIds.length + ' 张、文档 ' + prefix.documentIds.length + ' 份）') +
      (pendingStudioSend() ? '　上次提交状态未确认，请先核对供应商记录，避免重复计费。' : '');
    settings.textContent = edit.expanded ? '收起设置' : image ? '调整生成参数' : '模型与附件';
    settings.setAttribute('aria-expanded', String(Boolean(edit.expanded)));
  } else if (source) {
    title.textContent = '历史分支';
    detail.textContent = '后续消息仅在此分支继续。';
  }
  $('studio-controls').hidden = Boolean(edit && !edit.expanded);
}

// Editing uses the verified prefix. On continuation, an old snapshot may
// still contain attachments from a turn that has since been replaced. Only
// use visible user messages, never the superseded request or failed retries.
function hasChatReplacement() {
  return data.tasks.some(t => t.conversationId === ui.conversationId && t.replaceTaskId &&
    t.snapshot?.kind === 'chat' && t.status === 'succeeded');
}
function studioHistory() {
  if (ui.edit) return ui.edit.original.editContext;
  const images = new Set(), docs = new Set(), providers = [];
  const branch = byId('conversations', ui.conversationId)?.editFromConversationId;
  const replaced = hasChatReplacement();
  const tasks = data.tasks.filter(t => t.conversationId === ui.conversationId && t.snapshot?.kind === 'chat' && !t.purpose);
  const completed = new Map(tasks.filter(t => t.status === 'succeeded').map(t => [t.id, t.snapshot]));
  if (!replaced) for (const snapshot of completed.values()) {
    for (const id of snapshot.analysisAssetIds || []) images.add(id);
    for (const id of snapshot.documentIds || []) docs.add(id);
  }
  if (branch || replaced) for (const row of data.messages) {
    if (row.role !== 'user' || row.conversationId !== ui.conversationId) continue;
    const source = row.inherited ? row : completed.get(row.taskId);
    if (!source) continue;
    if (replaced) providers.push(source);
    for (const id of row.assetIds || []) images.add(id);
    for (const id of row.documentIds || []) docs.add(id);
  }
  if (branch && !replaced && tasks.length) providers.push([...completed.values()].at(-1) || tasks[0].snapshot);
  return { attachmentAssetIds: [...images], documentIds: [...docs], providers };
}

function chatContext(model) {
  const history = { images:false, documents:false };
  if (ui.mode !== 'chat') return history;
  const prefix = studioHistory();
  history.images = prefix.attachmentAssetIds.length > 0;
  history.documents = prefix.documentIds.length > 0;
  if ((ui.attachmentAssetIds.length || history.images) && !model?.vision) {
    history.issue = history.images ? '本对话含历史截图，请选择支持图片理解的对话模型，或新建对话。' : '请选择支持图片理解的对话模型，或移除截图。';
  } else if (prefix.attachmentAssetIds.some(id => !safeAssetUrl(byId('assets', id))) || prefix.documentIds.some(id => !byId('documents', id) || byId('documents', id).missing)) {
    history.issue = '历史附件已缺失，请新建对话或从更早的消息重新编辑。';
  } else if (ui.attachmentAssetIds.some(id => !safeAssetUrl(byId('assets', id))) || ui.documentIds.some(id => !byId('documents', id) || byId('documents', id).missing)) {
    history.issue = '有附件已缺失，请移除或重新添加后再发送。';
  }
  return history;
}
function renderChatFiles(model, locked) {
  const visible = ui.mode === 'chat' && !byId('conversations', ui.conversationId)?.projectId;
  $('chat-attachment-row').hidden = !visible;
  $('chat-image-button').disabled = !visible || locked || Boolean(ui.chatImport) || ui.attachmentAssetIds.length >= CHAT_IMAGE_LIMIT;
  $('chat-document-button').disabled = !visible || locked || Boolean(ui.chatImport) || ui.documentIds.length >= CHAT_DOCUMENT_LIMIT;
  const files = $('chat-attachments');
  files.hidden = !visible || !chatHasFiles();
  const html = files.hidden ? '' : chatCards(ui.attachmentAssetIds, ui.documentIds, true);
  if (files.innerHTML !== html) files.innerHTML = html;
  const context = chatContext(model), hint = $('chat-attachment-hint');
  const summary = [];
  if (ui.chatImport) summary.push('正在导入…');
  if (chatHasFiles()) summary.push('本轮截图 ' + ui.attachmentAssetIds.length + '/12 · 文档 ' + ui.documentIds.length + '/6');
  if (context.issue) summary.push(context.issue);
  else if (context.images || context.documents) summary.push('本次会将历史附件上下文发给所选供应商；如不需要，请新建对话。');
  else if (chatHasFiles()) summary.push('发送时会将截图或提取的文档文本交给所选供应商。');
  hint.hidden = !visible || !summary.length;
  hint.classList.toggle('warning', Boolean(context.issue));
  hint.textContent = summary.join('　');
  return context.issue;
}
async function importChatFiles(image) {
  if (ui.mode !== 'chat' || ui.chatImport || ui.submitting || ui.dataOperation || data.settings.maintenance || byId('conversations', ui.conversationId)?.projectId) return;
  const limit = image ? CHAT_IMAGE_LIMIT - ui.attachmentAssetIds.length : CHAT_DOCUMENT_LIMIT - ui.documentIds.length;
  if (limit <= 0) return;
  const request = ui.chatImport = { conversationId: ui.conversationId, epoch: ui.dataEpoch };
  renderComposer();
  try {
    const files = await api(image ? 'asset.import' : 'document.import', image ? { purpose:'analysis', limit } : { limit });
    if (!files?.length || ui.chatImport !== request || ui.mode !== 'chat' || ui.conversationId !== request.conversationId || ui.dataEpoch !== request.epoch) return;
    const ids = image ? ui.attachmentAssetIds : ui.documentIds;
    const collection = image ? 'assets' : 'documents';
    for (const file of files.slice(0, limit)) {
      if (!byId(collection, file.id)) data[collection].push(file);
      if (!ids.includes(file.id)) ids.push(file.id);
    }
    ui.requestId = null;
  } finally {
    if (ui.chatImport === request) { ui.chatImport = null; renderComposer(); }
  }
}
async function previewChatDocument(id) {
  const epoch = ui.dataEpoch, conversationId = ui.conversationId;
  const doc = await api('document.get', { id });
  if (ui.dataEpoch !== epoch || ui.conversationId !== conversationId || ui.view !== 'studio' || $('editor-dialog').open) return;
  if (typeof doc?.text !== 'string') throw new Error('文档内容不可用。');
  openEditor(doc.fileName || '文档预览', '<p class="field-help">提取文本 · 只读预览</p><pre class="chat-document-text" tabindex="0" aria-label="文档正文（只读）">' + escapeHtml(doc.text) + '</pre>');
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
    $('configuration-notice').firstChild.textContent = (ui.edit ? '生成参数变化' : '复用参数有变化') + '（历史 → 当前）：' + review.changes.join('；') +
      (!provider.hasKey ? '。请先配置供应商密钥。' : ui.edit ? '。请在生成前仔细核对。' : '。请先核对参数，确认不会立即生成。');
  } else if (image && model && previousSize && !sizes.includes(previousSize)) toast(`当前模型不支持 ${previousSize}，图片尺寸已调整为 ${$('image-size').value}。请检查生成参数。`);
  else if (image && model && Number(previousCount) > maxImages) toast(`当前模型最多支持 ${maxImages} 张，生成张数已调整为 1 张。`);
  const locked = ui.submitting || Boolean(ui.dataOperation || data.settings.maintenance || ui.loadingDraft);
  const fileIssue = renderChatFiles(model, locked);
  const missingReference = ui.referenceAssetIds.some(id => !safeAssetUrl(byId('assets', id)));
  if (missingReference) $('reference-hint').textContent = '参考图已缺失，请移除或重新添加。';
  renderStudioEffort(model, locked);
  renderEditBanner(locked, model, fileIssue || missingReference);
  $('send-button').disabled = !model || !provider?.hasKey || busy || locked || missingReference || Boolean(ui.chatImport || ui.referenceImport || fileIssue) ||
    (!$('prompt').value.trim() && (image || !chatHasFiles())) || Boolean(ui.referenceAssetIds.length && !model.referenceImages);
  $('send-label').textContent = busy ? '任务处理中' : ui.edit ? '发送' : review ? '核对参数' : image ? '开始生成' : '发送消息';
  $('composer-footnote').textContent = ui.edit
    ? (image ? '确认生成后才会发送。' : '') + '成功后只替换这条消息和回复，后续消息不变。可能产生费用。'
    : 'Enter 发送 · Shift + Enter 换行 · 请求由你配置的供应商处理，可能产生费用';
  $('prompt').placeholder = image ? '描述你想生成的画面，越具体越接近心中的想象…' : chatHasFiles() ? '写下你的问题；留空发送会请助手分析附件并概括内容。' : '写下你的问题，或一起打磨下一个创作想法…';
  renderReferences();
  $('prompt').disabled = locked;
  $('model-select').disabled = locked;
  $('image-size').disabled = locked;
  $('image-count').disabled = locked;
  $('image-quality').disabled = locked;
  for (const button of document.querySelectorAll('[data-mode], [data-remove-reference], [data-action="new-conversation"], [data-action="new-image"], [data-conversation], [data-prompt], [data-reuse-task], [data-open-task]')) button.disabled = locked;
  if (locked || ui.referenceImport) $('reference-import-button').disabled = true;
  if (ui.reviewPending && ($('send-button').disabled || studioReview(model, review)?.signature !== ui.reviewPending.signature)) {
    ui.reviewPending.stale = true;
  }
  if (ui.edit) {
    for (const button of document.querySelectorAll('[data-mode]')) button.disabled = true;
  }
}

function renderReferences() {
  $('reference-previews').innerHTML = ui.referenceAssetIds.map((id) => {
    const asset = byId('assets', id);
    const url = safeAssetUrl(asset);
    return `<span class="reference-preview">${url ? `<img src="${escapeHtml(url)}" alt="参考图">` : ''}<span>${escapeHtml(url ? asset.fileName || '参考图' : '已缺失 · ' + (asset?.fileName || '参考图'))}</span><button type="button" data-remove-reference="${escapeHtml(id)}" aria-label="移除参考图">×</button></span>`;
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
  if (ui.submitting || ui.edit) return false;
  if (mode === ui.mode) return true;
  if (chatHasFiles() && !await confirmAction('切换到图片生成？', '截图和文档只用于文字对话。切换后会移除本轮附件，保留输入文字。', '移除并切换')) return false;
  const next = enabledModels(mode)[0];
  if (ui.referenceAssetIds.length && !next?.referenceImages) {
    if (!await confirmAction('切换创作类型？', '当前参考图不适用于目标模型，切换后将从输入框移除。提示词会保留。', '切换')) return false;
    ui.referenceAssetIds = [];
  }
  clearChatFiles();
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

// Keep raw billing records, but do not navigate from an old picture to a
// different request. Its immutable original snapshot stays in the gallery.
function archivedStudioTaskIds() {
  const ids = new Set();
  for (const t of data.tasks) if (t.replaceTaskId) ids.add(t.status === 'succeeded' ? t.replaceTaskId : t.id);
  return ids;
}

function assetCard(asset, selectable = false, archived = false) {
  const url = safeAssetUrl(asset);
  const task = byId('tasks', asset.taskId);
  const label = task?.snapshot?.prompt || asset.snapshot?.prompt || asset.fileName || '生成图片';
  const snapshot = archived ? task?.snapshot || asset.snapshot : !task && asset.snapshot;
  const savedSnapshot = snapshot ? `<details class="task-details asset-snapshot"><summary>查看创作快照</summary><pre>${escapeHtml(JSON.stringify({ '提示词': snapshot.prompt, '供应商': snapshot.providerName, '模型': snapshot.modelName, '实际模型 ID': snapshot.modelId, '参数': snapshot.params, '参考图 ID': snapshot.referenceAssetIds || [], '创建时间': asset.createdAt }, null, 2))}</pre></details>` : '';
  return `<article class="asset-card">${selectable ? `<div class="asset-selection"><button type="button" class="text-button" data-select-asset="${escapeHtml(asset.id)}" aria-pressed="${ui.selectedAssetIds.has(asset.id)}" ${asset.missing ? 'disabled' : ''}>${ui.selectedAssetIds.has(asset.id) ? '☑ 已选择' : '☐ 选择'}</button><span class="muted">${asset.kind === 'reference' ? '导入素材' : '生成图片'}</span></div>` : ''}<button type="button" class="asset-preview" data-preview-asset="${escapeHtml(asset.id)}" ${url ? '' : 'disabled'} aria-label="预览图片">${url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}" loading="lazy">` : '<span class="missing-image">图片文件不可用</span>'}</button><div class="asset-footer"><span class="asset-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span><button type="button" class="favorite-button ${asset.favorite ? 'active' : ''}" data-favorite="${escapeHtml(asset.id)}" aria-label="${asset.favorite ? '取消收藏' : '收藏图片'}" aria-pressed="${Boolean(asset.favorite)}">${asset.favorite ? '♥' : '♡'}</button><button type="button" class="text-button" data-export-asset="${escapeHtml(asset.id)}" ${asset.missing ? 'disabled' : ''}>导出</button>${task && !archived ? `<button type="button" class="text-button" data-open-task="${escapeHtml(task.id)}">记录</button>` : ''}</div>${selectable ? `<div class="asset-management"><button type="button" class="text-button" data-asset-reference="${escapeHtml(asset.id)}" ${!url ? 'disabled' : ''}>用作参考图</button><button type="button" class="text-button danger" data-delete-asset="${escapeHtml(asset.id)}">删除图片</button></div>` : ''}${savedSnapshot}</article>`;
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

// Replacement attempts have task records but no extra bubbles. Keep the
// original answer visible until core projects the successful pair.
function resendStatus(attempt) {
  if (!attempt || attempt.status === 'succeeded') return '';
  const pending = isActive(attempt);
  const uncertain = attempt.status === 'uncertain';
  const cancelling = attempt.cancelRequested || ui.cancellingTaskIds.has(attempt.id);
  const action = '<button type="button" class="text-button" data-action="refresh">刷新任务记录</button>';
  const message = pending
    ? '正在重发，成功后才会替换原回复。请勿重复发送。'
    : '重发' + taskStatus(attempt)[0] + '，原回复已保留。' +
      (uncertain || attempt.status === 'cancelled' ? '可能已计费，请先核对供应商记录。' : '可重新编辑后发送。') +
      (attempt.error ? ' ' + escapeHtml(attempt.error) : '');
  return '<div class="studio-resend-status' + (pending ? '' : ' warning') + '" role="status"><span>' + message +
    '</span>' + action + (pending ? '<button type="button" class="text-button danger" data-cancel-task="' +
      escapeHtml(attempt.id) + '"' + (cancelling ? ' disabled' : '') + '>' +
      (cancelling ? '正在取消…' : attempt.status === 'queued' ? '取消排队' : '取消等待') + '</button>' : '') + '</div>';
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
  const messages = data.messages.filter(message => message.conversationId === ui.conversationId);
  // state.get returns logical transcript order. Sorting by the new request
  // timestamp would move an edited earlier message to the end.
  const attempts = new Map();
  for (const task of data.tasks) {
    if (task.replaceTaskId && task.conversationId === ui.conversationId) attempts.set(task.replaceTaskId, task);
  }
  if (!attempts.size && !conversation?.editFromConversationId) messages.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const blocked = Boolean(activeTask() || ui.edit || ui.submitting || ui.dataOperation || data.settings.maintenance || ui.loadingDraft);
  $('welcome').hidden = messages.length > 0;
  const markup = messages.map((message) => {
    const user = message.role === 'user';
    const task = byId('tasks', message.taskId);
    const references = (message.assetIds || []).map((id) => byId('assets', id)).filter(Boolean);
    const editing = user && ui.edit && task?.id === ui.edit.taskId;
    const edit = user && !message.inherited && editableStudioTask(task) && task.userMessageId === message.id
      ? '<button type="button" class="text-button studio-edit-link" data-edit-task="' + escapeHtml(task.id) + '" aria-controls="composer-form"' + (blocked ? ' disabled' : '') +
        (editing ? ' aria-current="true">正在编辑' : '>重新编辑') + '</button>' : '';
    const body = editing ? '<div class="studio-inline-editor"></div>' : !user && task ? renderTask(task, message)
      : `<div class="message-body">${escapeHtml(message.content)}</div>${user && (message.inherited || task?.snapshot?.kind === 'chat') ? chatHistoryCards(message) : references.length ? `<div class="reference-previews message-body">${references.map((asset) => safeAssetUrl(asset) ? `<button type="button" class="reference-preview" data-preview-asset="${escapeHtml(asset.id)}"><img src="${escapeHtml(safeAssetUrl(asset))}" alt="参考图"></button>` : '').join('')}</div>` : ''}`;
    return `<article class="message ${user ? 'user' : 'assistant'}"><div class="message-header"><span class="message-avatar" aria-hidden="true">${user ? '我' : '✦'}</span><span>${user ? '你' : '绘境'}</span>${message.inherited ? '<span>继承记录 · 只读</span>' : edit}<time class="message-time">${escapeHtml(formatTime(message.createdAt))}</time></div>${body}${user ? resendStatus(attempts.get(task?.id)) : ''}</article>`;
  }).join('');
  // Leave the live form alone during unrelated refreshes (selection, IME,
  // keyboard focus). Always reattach before replacing the old message DOM.
  if (ui.edit && ui.edit.transcript === markup) return;
  const form = $('composer-form'), focused = document.activeElement;
  const restoreFocus = form.contains(focused);
  if ($('messages').contains(form)) $('studio-view').append(form);
  $('messages').innerHTML = markup;
  const slot = $('messages').querySelector('.studio-inline-editor');
  if (slot && ui.edit) {
    slot.append(form);
    ui.edit.transcript = markup;
    if (restoreFocus) focused.focus({ preventScroll: true });
  }
  for (const element of $('messages').querySelectorAll('[data-task-card]')) if (openDetails.has(element.dataset.taskCard)) element.querySelector('details').open = true;
  scroller.scrollTop = keepAtBottom && !ui.edit ? scroller.scrollHeight : previousScroll;
  if (ui.returnToTask) {
    const id = attempts.get(ui.returnToTask)?.status === 'succeeded' ? attempts.get(ui.returnToTask).id : ui.returnToTask;
    const link = [...$('messages').querySelectorAll('[data-edit-task]')].find(el => el.dataset.editTask === id);
    link?.scrollIntoView({ block: 'start' });
    if (!ui.submitting && ui.view === 'studio') link?.focus({ preventScroll: true });
    ui.returnToTask = null;
  }
}

function modelReasoningSummary(model) {
  if (model.kind !== 'chat' || (!model.reasoningEffort && !Array.isArray(model.reasoningEfforts))) return '';
  const enabled = studioEffortContext(model)?.enabled || [];
  const options = enabled.length ? ' · 可选：' + enabled.map(providerReasoningLabel).join('、') : '';
  return '<small>默认思考程度：' + escapeHtml(providerReasoningLabel(model.reasoningEffort) + options) + '</small>';
}

function renderProviders() {
  const list = $('provider-list');
  // Rebuilding cards after a refresh must keep each provider's own disclosure state.
  const expanded = new Set([...list.querySelectorAll('[data-provider-model-details][open]')].map(el => el.dataset.providerModelDetails));
  const focused = list.contains(document.activeElement) && document.activeElement.matches('.provider-scope')
    ? document.activeElement.parentElement.dataset.providerModelDetails : null;
  const available = data.models.filter((model) => model.enabled && byId('providers', model.providerId)?.enabled).length;
  $('provider-stats').innerHTML = `<div class="stat"><small>已配置供应商</small><strong>${data.providers.length}</strong></div><div class="stat"><small>可选模型</small><strong>${available}</strong><span class="model-breakdown">对话 ${enabledModels('chat').length} · 生图 ${enabledModels('image').length}</span></div><div class="stat"><small>密钥保存方式</small><strong class="text">系统安全存储加密</strong></div>`;
  list.innerHTML = data.providers.map((provider) => {
    const models = data.models.filter((model) => model.providerId === provider.id);
    const id = escapeHtml(provider.id);
    const chatCount = models.filter(model => model.kind === 'chat').length;
    const imageCount = models.filter(model => model.kind === 'image').length;
    return `<article class="provider-card ${provider.enabled ? '' : 'disabled'}" data-provider-card="${id}"><div class="provider-heading"><div class="provider-mark" aria-hidden="true">${escapeHtml(Array.from(provider.name || '◇')[0])}</div><div><h2>${escapeHtml(provider.name)}</h2><small>${escapeHtml((data.protocols || []).find(p => p.id === provider.protocol)?.label || (provider.protocol && provider.protocol !== 'openai' ? provider.protocol : 'OpenAI Chat Completions'))}</small></div><span class="status ${provider.enabled ? 'success' : ''}">${provider.enabled ? '已启用' : '已停用'}</span></div><code class="provider-url">${escapeHtml(provider.baseUrl)}</code><div class="provider-key">密钥：${provider.hasKey ? '已加密保存 · 不回显' : '尚未配置'}</div><details class="provider-model-fold" data-provider-model-details="${id}"${expanded.has(provider.id) ? ' open' : ''}><summary class="provider-scope"><span>模型配置 · ${models.length}</span><span class="provider-model-counts">对话 ${chatCount} · 生图 ${imageCount}</span><span class="provider-model-toggle"><span class="provider-model-expand">展开明细</span><span class="provider-model-collapse">收起明细</span></span></summary><div class="models-list">${models.map((model) => `<div class="model-row ${model.enabled ? '' : 'disabled'}"><div class="model-row-content"><b>${escapeHtml(model.name)}</b><small>${escapeHtml(model.modelId)}</small>${modelReasoningSummary(model)}</div><span class="model-kind">${model.kind === 'image' ? '生图' : '对话'}${model.enabled ? '' : ' · 停用'} · ${escapeHtml((data.protocols || []).find(p => p.id === model.protocol)?.label || (model.protocol && model.protocol !== 'openai' ? model.protocol : model.kind === 'image' ? 'OpenAI Images' : 'OpenAI Chat Completions'))}</span><button type="button" class="text-button" data-edit-model="${escapeHtml(model.id)}">编辑</button><button type="button" class="text-button danger" data-delete-model="${escapeHtml(model.id)}">删除</button></div>`).join('') || '<div class="provider-empty-badge">待配置模型</div>'}</div></details><button type="button" class="text-button add-model" data-add-model="${id}">＋ 手动添加模型</button><div class="provider-actions"><button type="button" class="button" data-test-provider="${id}">测试连接</button><button type="button" class="button" data-edit-provider="${id}">编辑</button><button type="button" class="button" data-toggle-provider="${id}">${provider.enabled ? '停用' : '启用'}</button><button type="button" class="button danger" data-delete-provider="${id}">删除</button></div></article>`;
  }).join('') || '<div class="empty-state"><h2>连接你的第一个供应商</h2><p>填写 API 地址与密钥，再添加你要使用的模型。</p><button type="button" class="button primary" data-action="add-provider">＋ 添加供应商</button></div>';
  if (focused) list.querySelector(`[data-provider-model-details="${CSS.escape(focused)}"] > summary`)?.focus({ preventScroll: true });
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
  const archived = archivedStudioTaskIds();
  // Project names can change independently of the original conversation title.
  const projectsByConversation = new Map(data.projects.map(project => [project.conversationId, project]));
  const conversations = sortRecent(data.conversations).filter((conversation) => {
    if (!query) return true;
    const messages = data.messages.filter((message) => message.conversationId === conversation.id).map((message) => message.content || '');
    const snapshots = data.tasks.filter((task) => task.conversationId === conversation.id && !archived.has(task.id)).flatMap((task) => {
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
  const archived = archivedStudioTaskIds();
  $('gallery-content').innerHTML = assets.map((asset) => assetCard(asset, true, archived.has(asset.taskId))).join('') || `<div class="empty-state"><h2>${$('gallery-search').value.trim() ? '没有匹配的图片' : favorites ? '收藏值得留住的画面' : $('gallery-kind').value === 'reference' ? '暂无导入素材' : '等待你的第一幅作品'}</h2><p>${favorites ? '点击图片下方的爱心，即可添加到这里。' : '可切换生成图片与导入素材，按提示词或文件名搜索。'}</p><button type="button" class="button" data-action="new-image">开始创作</button></div>`;
}

async function newConversation(mode) {
  if (hasStudioDraft()) {
    if (!await confirmAction('开始新对话？', '当前输入框中还有未发送的内容。开始新对话会清空这些草稿。', '新建对话')) return;
  }
  ui.conversationId = null;
  ui.reasoningChoice = null;
  ui.imageReuse = null;
  ui.requireModelSelection = false;
  ui.referenceAssetIds = [];
  clearChatFiles();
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
  if (id === ui.conversationId && (ui.edit || hasStudioDraft())) { showView('studio'); return; }
  if (id !== ui.conversationId && hasStudioDraft()) {
    if (!await confirmAction('切换对话？', '当前输入框中还有未发送的内容。切换对话会清空这些草稿。', '切换对话')) return;
    $('prompt').value = '';
    ui.referenceAssetIds = [];
  }
  if (ui.conversationId !== id) {
    clearChatFiles();
    ui.requestId = null;
    ui.reasoningChoice = null;
    ui.imageReuse = null;
  }
  ui.conversationId = id;
  const latest = sortRecent(data.tasks.filter((task) => task.conversationId === id && (!task.replaceTaskId || task.status === 'succeeded')))[0];
  if (latest?.snapshot && !chatHasFiles() && !ui.chatImport) {
    ui.mode = latest.snapshot.kind;
    ui.modelId = latest.snapshot.modelBindingId;
    ui.requireModelSelection = false;
  }
  showView('studio');
  renderAll();
  renderMessages(true);
}

// One-use review. Never carry consent from a historical parameter review to
// a paid action, or re-use it for a changed target, set of files or prompt.
function studioReview(model, review) {
  const edit = ui.edit, image = ui.mode === 'image';
  if (!edit && (image || (!byId('conversations', ui.conversationId)?.editFromConversationId && !hasChatReplacement()))) return null;
  if (!model) return null;
  const provider = byId('providers', model.providerId);
  const destination = { id: provider.id, baseUrl: provider.baseUrl, modelId: model.modelId, protocol: model.protocol,
    credentialRevision: provider.credentialRevision || null, modelUpdatedAt: model.updatedAt || null };
  const prefix = image ? null : studioHistory();
  const sources = [...(prefix?.providers || [])];
  if (edit) sources.push(edit.original);
  const changed = sources.some(s => s.providerId !== provider.id || s.baseUrl !== provider.baseUrl || Boolean(s.localOnly) !== Boolean(provider.localOnly));
  const target = provider.name + ' · ' + model.name + '（' + model.modelId + '）\n服务地址：' + provider.baseUrl;
  const warnings = [];
  if (pendingStudioSend()) warnings.push('上次提交结果未确认，可能已计费。请先核对供应商记录；即使文字相同，配置或上下文变化也会产生新请求。');
  if (edit && data.tasks.some(t => t.replaceTaskId === edit.taskId && ['uncertain', 'cancelled'].includes(t.status))) {
    warnings.push('此条消息有未确认或取消的重发记录，可能已计费。请先核对供应商记录。');
  }
  if (changed) warnings.push('供应商或服务地址与原记录不同。请确认允许把下列内容发送到新的服务。');
  const payload = { confirmedProvider: destination };
  if (edit) {
    payload.replaceTaskId = edit.taskId;
    payload.editContextToken = edit.original.editContext.token;
  }
  const lines = [target];
  const params = image ? imageParameters(model) : null;
  if (image) {
    lines.push('尺寸：' + params.size + '　画质：' + (params.quality || '默认') + '　张数：' + params.n,
      '参考图 ' + ui.referenceAssetIds.length + ' 张' + (ui.referenceAssetIds.length ? '：' + ui.referenceAssetIds.map(id => byId('assets', id)?.fileName || '参考图').join('、') : ''));
    if (review) lines.push('历史 → 当前：' + review.changes.join('；'));
    lines.push('生成成功后将替换这条消息和原图，原图仍保留在“我的图片”。请求可能产生费用。', '提示词：\n' + $('prompt').value.trim());
  } else {
    if (edit) {
      if (edit.original.modelId !== model.modelId || edit.original.protocol !== model.protocol ||
          (edit.original.reasoningEffort || '') !== (ui.reasoningChoice?.value ?? model.reasoningEffort ?? '')) {
        warnings.push('模型、协议或思考程度与原记录不同。请检查当前设置。');
      }
    }
    lines.push('思考程度：' + ((ui.reasoningChoice?.value ?? model.reasoningEffort) || '供应商默认'),
      (edit ? '成功后替换这条消息和回复，只带入前 ' + prefix.turnCount + ' 轮已完成对话' : '继续发送本对话的历史消息') +
      '（截图 ' + prefix.attachmentAssetIds.length + ' 张、文档 ' + prefix.documentIds.length + ' 份）。',
      '本轮：当前消息、截图 ' + ui.attachmentAssetIds.length + ' 张、文档 ' + ui.documentIds.length + ' 份。文档以提取的文字发送。请求可能产生费用。');
  }
  const files = [...ui.referenceAssetIds, ...ui.attachmentAssetIds, ...(prefix?.attachmentAssetIds || [])].map(id => {
    const asset = byId('assets', id);
    return [id, asset?.fileName, asset?.sha256, asset?.bytes, asset?.missing];
  });
  const docs = [...ui.documentIds, ...(prefix?.documentIds || [])].map(id => byId('documents', id));
  const signature = JSON.stringify([ui.dataEpoch, ui.conversationId, ui.mode, model, provider, params, ui.reasoningChoice,
    $('prompt').value, ui.referenceAssetIds, ui.attachmentAssetIds, ui.documentIds, files, docs, payload, warnings, lines]);
  return { payload, signature, confirm: image || warnings.length > 0,
    title: image ? '确认重新生成图片？' : changed ? '确认发送给不同的服务？' : '核对后发送？',
    label: image ? '生成 ' + params.n + ' 张' : '确认发送',
    message: [...warnings, ...lines].join('\n') };
}

async function submitTask(event) {
  event.preventDefault();
  if (ui.submitting || ui.loadingDraft || ui.reviewPending || ui.referenceImport || confirmResolve) return;
  const edit = ui.edit;
  if (edit && (ui.view !== 'studio' || edit.original.kind !== ui.mode || !edit.original.editContext?.token ||
    !editableStudioTask(byId('tasks', edit.taskId)) || !data.messages.some(m => m.role === 'user' && m.taskId === edit.taskId))) return;
  if (ui.imageReuse && ui.mode === 'image') renderComposer();
  const model = selectedModel();
  const prompt = $('prompt').value.trim() || (ui.mode === 'chat' && chatHasFiles() ? '请分析所附资料，概括主要内容。' : '');
  if (ui.chatImport || chatContext(model).issue || (ui.mode !== 'chat' && chatHasFiles())) return;
  if (!model || !byId('providers', model.providerId)?.hasKey || !prompt || ui.submitting || ui.dataOperation || data.settings.maintenance || activeTask() || [...ui.acceptedTasks.values()].some((task) => task.conversationId === ui.conversationId)) return;
  if (ui.referenceAssetIds.some(id => !safeAssetUrl(byId('assets', id)))) { toast('参考图已缺失，请移除或重新添加。'); return; }
  if (ui.referenceAssetIds.length && !model.referenceImages) {
    toast('当前模型不支持参考图，请先移除参考图或选择兼容模型。');
    return;
  }
  const review = imageReuseReview(model);
  if (review && !edit) {
    const reuse = ui.imageReuse;
    const message = '历史 → 当前\n' + review.changes.join('\n') + '\n\n确认仅保留当前参数，不会发送请求。另点“开始生成”才会提交，可能产生费用。';
    if (await confirmAction('核对图片生成参数', message, '确认参数')) {
      if (reuse === ui.imageReuse && imageReuseReview(selectedModel())?.signature === review.signature) reuse.approved = review.signature;
      else toast('配置已变化，本次确认未生效。请重新核对。');
    }
    renderComposer();
    return;
  }
  const approval = studioReview(model, review);
  if (approval?.confirm) {
    ui.reviewPending = approval;
    try {
      if (!await confirmAction(approval.title, approval.message, approval.label)) return;
      renderComposer();
      if (approval.stale || edit !== ui.edit || ui.view !== 'studio') {
        toast('内容或配置已变化。未发送，请重新核对。');
        return;
      }
    } finally { ui.reviewPending = null; }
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
    if (ui.mode === 'chat' && chatHasFiles()) {
      payload.attachmentAssetIds = [...ui.attachmentAssetIds];
      payload.documentIds = [...ui.documentIds];
    }
    if (ui.mode === 'chat' && effort !== undefined) payload.reasoningEffort = effort;
    if (approval) Object.assign(payload, approval.payload);
    const fingerprint = JSON.stringify(payload);
    const key = JSON.stringify([edit?.taskId, fingerprint]);
    const unresolved = pendingStudioSends.get(key);
    if (unresolved) ui.requestId = unresolved.id;
    else if (!ui.requestId || ui.requestPayload !== fingerprint) ui.requestId = crypto.randomUUID();
    ui.requestPayload = fingerprint;
    if (edit) edit.requestId = ui.requestId;
    submitted = true;
    if (approval) pendingStudioSends.set(key, { id: ui.requestId, conversationId: payload.conversationId, sourceTaskId: edit?.taskId });
    const observed = unresolved && data.tasks.find(t => t.requestId === unresolved.id);
    const task = observed || await api('task.submit', { requestId: ui.requestId, ...payload });
    if (!task?.id) throw new Error('未收到有效任务记录。');
    if (edit && (task.conversationId !== payload.conversationId || task.replaceTaskId !== edit.taskId)) {
      throw new Error('重发回执与原消息不匹配，请先刷新任务记录。');
    }
    accepted = true;
    if (approval) clearToast();
    pendingStudioSends.delete(key);
    const known = byId('tasks', task.id);
    if (!known) {
      ui.acceptedTasks.set(task.id, task);
      data.tasks.push(task);
    }
    ui.submissionNotice = '任务已受理，可能产生费用，请勿重复发送。可刷新查看任务记录。';
    if (edit) {
      if (ui.edit === edit) renderAll(leaveInlineEdit());
    } else {
      ui.conversationId = task.conversationId || payload.conversationId;
      $('prompt').value = '';
      ui.referenceAssetIds = [];
      clearChatFiles();
      ui.imageReuse = null;
      ui.requestId = null;
      ui.requestPayload = null;
      renderComposer();
    }
    try { await refresh(); if (!edit) renderMessages(true); }
    catch { toast('任务已受理，可能已执行并计费，请勿重发。记录刷新失败，请点击“刷新任务记录”。'); }
  } catch (error) {
    if (accepted) toast('任务已受理，可能已执行并计费，请勿重发。请刷新任务记录。');
    else {
      const observed = edit && data.tasks.some(t => t.replaceTaskId === edit.taskId && t.requestId === edit.requestId);
      if (observed) {
        if (ui.edit === edit) renderAll(leaveInlineEdit());
        toast('已在记录中找到本次重发，请查看任务状态，不要重复发送。');
      } else {
        toast(submitted ? `提交结果未确认：${error.message || '连接中断'}。草稿已保留；请先刷新任务记录并核对供应商记录，避免重复计费。` : error.message || '创建对话失败，请重试。');
      }
    }
  } finally { ui.submitting = false; renderComposer(); renderDataOperations(); renderMessages(); }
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
  for (const [key, row] of pendingStudioSends) if (row.conversationId === id) pendingStudioSends.delete(key);
  if (ui.conversationId === id) { ui.conversationId = null; ui.reasoningChoice = null; ui.referenceAssetIds = []; clearChatFiles(); }
  await refresh();
  toast('对话已删除。');
}

async function reuseTask(id, forEdit = false) {
  const task = byId('tasks', id);
  if (!task || isActive(task) || ui.edit || ui.loadingDraft || ui.chatImport || ui.referenceImport || ui.submitting) return;
  if (forEdit && (ui.view !== 'studio' || !editableStudioTask(task) || activeTask())) return;
  ui.loadingDraft = true;
  renderComposer();
  try {
    // A lost acknowledgement and a missed state event can coincide. Check
    // persisted attempts before requesting a new edit token for this slot.
    if (forEdit && pendingStudioSend(id)) {
      await refresh();
      if (activeTask() || !data.messages.some(row => row.taskId === id && row.role === 'user')) {
        toast('已找到任务更新，请查看当前记录，不要重复发送。');
        return;
      }
    }
    await fillStudioDraft(task, forEdit);
  }
  finally {
    ui.loadingDraft = false;
    renderComposer();
    renderMessages();
    if (ui.edit) {
      $('messages').querySelector('.studio-inline-editor')?.scrollIntoView({ block: 'center' });
      $('prompt').focus({ preventScroll: true });
      $('prompt').setSelectionRange($('prompt').value.length, $('prompt').value.length);
    } else if (!forEdit) $('prompt').focus();
  }
}

async function fillStudioDraft(task, forEdit) {
  const id = task.id;
  if (task.status === 'uncertain' && !await confirmAction('先检查供应商执行记录', '该任务可能已经执行并计费。请先到供应商处核对状态。继续后只会把参数填入输入框，再次发送会创建新任务并可能再次计费。', '我已了解，填入参数')) return;
  if (!forEdit && hasStudioDraft() && !await confirmAction('替换当前草稿？', '复用参数会替换当前输入框中的提示词、参考图和附件。', '替换草稿')) return;
  const draft = await api('task.reuse', forEdit ? { id, forEdit: true, replace: true, conversationId: ui.conversationId, userMessageId: task.userMessageId } : { id });
  if (forEdit && (draft.conversationId !== ui.conversationId || draft.kind !== task.snapshot.kind ||
      !draft.editContext?.token)) throw new Error('无法确认原消息上下文，请先刷新任务记录。');
  const missingReferences = draft.missingReferenceAssetIds || [];
  if (missingReferences.length && !await confirmAction('原参考图已缺失', `有 ${missingReferences.length} 张参考图已删除或文件缺失。继续会将其移出草稿，历史快照不变；请补充参考图并检查参数后再发送。`, '了解并填入草稿')) return;
  const missingImages = draft.missingAttachmentAssetIds || [], missingDocs = draft.missingDocumentIds || [];
  if ((missingImages.length || missingDocs.length) && !await confirmAction('部分附件已缺失', '有 ' + missingImages.length + ' 张截图、' + missingDocs.length + ' 份文档不可用。仅填入可用附件，请核对并补充后再发送。', '填入草稿')) return;
  if (forEdit) {
    if (!editableStudioTask(byId('tasks', id)) || activeTask() || !data.messages.some(m => m.id === task.userMessageId && m.taskId === id)) return;
    clearToast();
    ui.edit = { taskId: id, original: draft, previous: captureStudioDraft() };
  }
  clearChatFiles();
  ui.conversationId = draft.conversationId || task.conversationId;
  ui.mode = draft.kind || task.snapshot.kind;
  if (ui.mode === 'chat') {
    ui.attachmentAssetIds = (draft.attachmentAssetIds || []).filter(id => !missingImages.includes(id));
    ui.documentIds = (draft.documentIds || []).filter(id => !missingDocs.includes(id));
  }
  ui.imageReuse = ui.mode === 'image' ? { original: draft, approved: null } : null;
  ui.modelId = draft.modelBindingId || '';
  ui.referenceAssetIds = (draft.referenceAssetIds || []).filter((id) => !missingReferences.includes(id));
  ui.requestId = null;
  ui.requestPayload = null;
  $('prompt').value = draft.prompt || '';
  const requested = byId('models', ui.modelId);
  const missing = Boolean(draft.configurationMissing) || !selectedModel() || Boolean(draft.providerId && draft.providerId !== requested?.providerId) ||
    (forEdit && (draft.modelId !== requested.modelId || draft.baseUrl !== byId('providers', requested.providerId)?.baseUrl ||
      (draft.protocol || 'openai') !== (requested.protocol || 'openai')));
  ui.requireModelSelection = missing;
  if (missing) ui.modelId = '';
  const restored = restoreStudioEffort(draft, selectedModel());
  if (forEdit) ui.edit.expanded = missing || !restored || Boolean(missingReferences.length || missingImages.length || missingDocs.length);
  showView('studio');
  renderAll(ui.imageReuse ? draft.params || {} : undefined);
  if (missing) {
    // Preserve the prompt but require a deliberate model choice after a binding
    // disappeared. Do not silently route a historical request to a new provider.
    toast('原供应商或模型已变更、删除或停用，请重新选择模型并检查参数。');
  } else if (forEdit) {
    if (!restored) toast('原思考程度已不可用，发送前请核对当前思考程度。');
  } else if (imageReuseReview(selectedModel())) {
    toast('历史图片参数与当前配置不同，请核对差异。尚未发送请求。');
  } else if (!restored) {
    toast('原思考档位已不可用，已恢复模型设置。请检查思考程度后再发送。');
  } else toast('参数已填入。点击发送会创建新的请求，并可能产生费用。');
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
      pendingStudioSends.clear();
      ui.edit = null;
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
      clearChatFiles();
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
    if (ui.loadingDraft || ui.reviewPending) return;
    if (ui.edit && !ui.submitting && (d.mode || d.prompt || d.reuseTask || d.editTask ||
        (d.assetReference && ui.mode !== 'image') || (d.conversation && d.conversation !== ui.conversationId) ||
        (d.openTask && byId('tasks', d.openTask)?.conversationId !== ui.conversationId) || d.deleteConversation === ui.conversationId ||
        ['new-conversation', 'new-image', 'delete-conversation', 'restore'].includes(d.action))) {
      showView('studio');
      toast('当前正在重新编辑。请先发送或取消编辑，原草稿会保留。');
      return;
    }
    if (ui.submitting && (d.editTask || d.deleteConversation || d.mode || d.assetReference || d.conversation || d.prompt || d.removeReference || d.reuseTask || d.openTask || ['new-conversation', 'new-image', 'import-reference', 'cancel-edit', 'edit-settings', 'delete-conversation'].includes(d.action))) return;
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
      if (provider.localOnly === true && !provider.enabled && !provider.hasKey) {
        toast('请在编辑供应商中填写本机服务密钥，再启用。');
        providerEditor(provider.id);
        return;
      }
      await api('provider.save', { id: provider.id, name: provider.name, baseUrl: provider.baseUrl, protocol: provider.protocol, enabled: !provider.enabled, ...(provider.localOnly === true ? { localOnly: true } : {}) });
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
    if (d.removeChatImage || d.removeChatDocument) {
      if (ui.mode !== 'chat' || ui.submitting) return;
      if (d.removeChatImage) ui.attachmentAssetIds = ui.attachmentAssetIds.filter(id => id !== d.removeChatImage);
      if (d.removeChatDocument) ui.documentIds = ui.documentIds.filter(id => id !== d.removeChatDocument);
      ui.requestId = null; renderComposer(); return;
    }
    if (d.previewChatDocument) { await previewChatDocument(d.previewChatDocument); return; }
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
    if (d.editTask) { await reuseTask(d.editTask, true); return; }
    if (d.reuseTask) { await reuseTask(d.reuseTask); return; }
    switch (d.action) {
      case 'new-conversation': if (ui.view === 'batch') await batchUI.create(); else await newConversation(); break;
      case 'cancel-edit': cancelInlineEdit(); break;
      case 'edit-settings':
        if (ui.edit) {
          ui.edit.expanded = !ui.edit.expanded;
          renderComposer();
          $('composer-form').scrollIntoView({ block: 'nearest' });
        }
        break;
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
      case 'import-chat-image': await importChatFiles(true); break;
      case 'import-chat-document': await importChatFiles(false); break;
      case 'import-reference': {
        if (ui.referenceAssetIds.length >= 4) { toast('每次请求最多支持 4 张参考图，请先移除部分图片。'); break; }
        if (ui.referenceImport) return;
        const { conversationId, dataEpoch, edit, mode } = ui;
        ui.referenceImport = true;
        renderComposer();
        let assets;
        try { assets = await api('asset.import'); }
        finally { ui.referenceImport = false; renderComposer(); }
        if (conversationId !== ui.conversationId || dataEpoch !== ui.dataEpoch || edit !== ui.edit || mode !== ui.mode) break;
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
  if (ui.edit) renderComposer();
});
$('prompt').addEventListener('input', () => { ui.requestId = null; renderComposer(); });
$('prompt').addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (!event.repeat && !$('send-button').disabled) $('composer-form').requestSubmit();
  }
});
$('composer-form').addEventListener('keydown', event => {
  if (ui.edit && event.key === 'Escape' && !event.isComposing && !event.repeat && !confirmResolve) {
    event.preventDefault();
    cancelInlineEdit();
  }
});
$('history-search').addEventListener('input', renderHistory);
$('gallery-search').addEventListener('input', renderGallery);
$('gallery-kind').addEventListener('change', renderGallery);
for (const id of ['image-size', 'image-count', 'image-quality']) {
  $(id).addEventListener('change', () => { ui.requestId = null; if (ui.imageReuse) renderComposer(); });
}
$('confirm-dialog').addEventListener('keydown', event => {
  if (event.repeat && ['Enter', ' '].includes(event.key)) event.preventDefault();
});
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
