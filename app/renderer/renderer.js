'use strict';

// The renderer only holds presentation state. Secrets, files and network requests
// stay behind the small preload API; no provider request originates in this page.
const $ = (id) => document.getElementById(id);
const escapeHtml = (value) => String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const data = { providers: [], models: [], conversations: [], messages: [], tasks: [], assets: [], settings: {} };
const ui = { view: 'studio', mode: 'chat', conversationId: null, modelId: '', requireModelSelection: false, referenceAssetIds: [], submitting: false, requestId: null, streams: new Map(), refreshPending: false };
let toastTimer;
let confirmResolve;
let refreshing = null;

const api = (method, payload = {}) => window.workbench.invoke(method, payload);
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
  const mapping = { studio: 'studio-view', providers: 'providers-view', history: 'history-view', gallery: 'gallery-view', favorites: 'gallery-view', settings: 'settings-view' };
  Object.values(mapping).forEach((id) => { $(id).hidden = id !== mapping[view]; });
  document.querySelectorAll('.nav-item[data-view]').forEach((button) => button.classList.toggle('active', button.dataset.view === view));
  $('page-title').textContent = { studio: '创作工作台', providers: '模型与供应商', history: '全部历史', gallery: '我的图片', favorites: '我的收藏', settings: '通用设置' }[view];
  if (['gallery', 'favorites'].includes(view)) renderGallery();
  if (view === 'history') renderHistory();
  if (view === 'providers') renderProviders();
}

async function refresh() {
  if (refreshing) { ui.refreshPending = true; return refreshing; }
  refreshing = (async () => {
    do {
      ui.refreshPending = false;
      const next = await api('state.get');
      for (const key of ['providers', 'models', 'conversations', 'messages', 'tasks', 'assets']) data[key] = Array.isArray(next[key]) ? next[key] : [];
      data.settings = next.settings || {};
      if (ui.conversationId && !byId('conversations', ui.conversationId)) ui.conversationId = null;
      for (const task of data.tasks) if (!isActive(task)) ui.streams.delete(task.id);
      renderAll();
    } while (ui.refreshPending);
  })();
  try { await refreshing; } finally { refreshing = null; }
}

function renderAll() {
  renderRecent();
  renderComposer();
  renderMessages();
  if (ui.view === 'providers') renderProviders();
  if (ui.view === 'history') renderHistory();
  if (['gallery', 'favorites'].includes(ui.view)) renderGallery();
  $('data-directory').textContent = data.settings.dataDirectory || '应用默认数据目录';
  $('encryption-status').textContent = data.settings.credentialStorageAvailable === false ? '系统加密当前不可用，保存 API 密钥前请检查系统安全存储。' : '密钥通过系统安全存储加密后保存。';
}

function renderRecent() {
  const conversations = sortRecent(data.conversations).slice(0, 20);
  $('recent-conversations').innerHTML = conversations.map((conversation) => `<button type="button" class="recent-item ${conversation.id === ui.conversationId ? 'active' : ''}" data-conversation="${escapeHtml(conversation.id)}" title="${escapeHtml(conversation.title)}">${escapeHtml(conversation.title || '新的对话')}</button>`).join('') || '<p class="sidebar-empty">你的灵感将在这里留存</p>';
}

function renderComposer() {
  const models = enabledModels();
  if (ui.modelId && !models.some((model) => model.id === ui.modelId)) {
    ui.modelId = '';
    ui.requireModelSelection = true;
  }
  if (!ui.modelId && !ui.requireModelSelection) ui.modelId = models[0]?.id || '';
  const previousSize = $('image-size').value;
  const previousCount = $('image-count').value;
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
  const busy = ui.submitting || Boolean(activeTask());
  document.querySelectorAll('[data-mode]').forEach((button) => button.classList.toggle('active', button.dataset.mode === ui.mode));
  $('configuration-notice').hidden = Boolean(model && provider?.hasKey);
  $('configuration-notice').firstChild.textContent = ui.requireModelSelection ? '原模型配置已不可用，请在输入框中重新选择模型并检查参数。' : model && !provider?.hasKey ? '当前供应商还没有保存 API 密钥，请先完成配置。' : '先添加一个供应商和可用模型，即可开始创作。';
  $('reference-row').hidden = !model?.referenceImages && !ui.referenceAssetIds.length;
  $('reference-import-button').disabled = !model?.referenceImages || ui.referenceAssetIds.length >= 4;
  $('reference-hint').textContent = ui.referenceAssetIds.length && !model?.referenceImages ? '当前模型不支持这些参考图，请移除或切换支持参考图的模型。' : 'PNG、JPG、WebP · 最多 4 张';
  $('size-control').hidden = !image;
  $('count-control').hidden = !image;
  const sizes = model?.sizes?.length ? model.sizes : ['auto'];
  $('image-size').innerHTML = sizes.map((size) => `<option value="${escapeHtml(size)}">${size === 'auto' ? '自动' : escapeHtml(size)}</option>`).join('');
  if (sizes.includes(previousSize)) $('image-size').value = previousSize;
  const maxImages = Math.max(1, Math.min(10, Number(model?.maxImages) || 1));
  $('image-count').innerHTML = Array.from({ length: maxImages }, (_, index) => `<option value="${index + 1}">${index + 1}</option>`).join('');
  if (Number(previousCount) >= 1 && Number(previousCount) <= maxImages) $('image-count').value = previousCount;
  if (image && model && previousSize && !sizes.includes(previousSize)) toast(`当前模型不支持 ${previousSize}，图片尺寸已调整为 ${$('image-size').value}。请检查生成参数。`);
  else if (image && model && Number(previousCount) > maxImages) toast(`当前模型最多支持 ${maxImages} 张，生成张数已调整为 1 张。`);
  $('send-button').disabled = !model || !provider?.hasKey || busy || !$('prompt').value.trim() || Boolean(ui.referenceAssetIds.length && !model.referenceImages);
  $('send-label').textContent = busy ? '任务处理中' : image ? '开始生成' : '发送消息';
  $('prompt').placeholder = image ? '描述你想生成的画面，越具体越接近心中的想象…' : '写下你的问题，或一起打磨下一个创作想法…';
  renderReferences();
  $('prompt').disabled = ui.submitting;
  $('model-select').disabled = ui.submitting;
  $('image-size').disabled = ui.submitting;
  $('image-count').disabled = ui.submitting;
  for (const button of document.querySelectorAll('[data-mode], [data-remove-reference], [data-action="new-conversation"], [data-action="new-image"], [data-conversation], [data-prompt], [data-reuse-task], [data-open-task]')) button.disabled = ui.submitting;
  if (ui.submitting) $('reference-import-button').disabled = true;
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
  ui.modelId = id;
  ui.requireModelSelection = false;
  ui.requestId = null;
  renderComposer();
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
  return ({ queued: ['等待中', ''], running: ['生成中', ''], succeeded: ['已完成', 'success'], failed: ['失败', 'error'], uncertain: ['状态待确认', 'unknown'] })[task.status] || ['状态待确认', 'unknown'];
}

function assetCard(asset) {
  const url = safeAssetUrl(asset);
  const task = byId('tasks', asset.taskId);
  const label = task?.snapshot?.prompt || asset.snapshot?.prompt || asset.fileName || '生成图片';
  const savedSnapshot = !task && asset.snapshot ? `<details class="task-details asset-snapshot"><summary>查看创作快照</summary><pre>${escapeHtml(JSON.stringify({ '提示词': asset.snapshot.prompt, '供应商': asset.snapshot.providerName, '模型': asset.snapshot.modelName, '实际模型 ID': asset.snapshot.modelId, '参数': asset.snapshot.params, '参考图 ID': asset.snapshot.referenceAssetIds || [], '创建时间': asset.createdAt }, null, 2))}</pre></details>` : '';
  return `<article class="asset-card"><button type="button" class="asset-preview" data-preview-asset="${escapeHtml(asset.id)}" ${url ? '' : 'disabled'} aria-label="预览图片">${url ? `<img src="${escapeHtml(url)}" alt="${escapeHtml(label)}" loading="lazy">` : '<span class="missing-image">图片文件不可用</span>'}</button><div class="asset-footer"><span class="asset-label" title="${escapeHtml(label)}">${escapeHtml(label)}</span><button type="button" class="favorite-button ${asset.favorite ? 'active' : ''}" data-favorite="${escapeHtml(asset.id)}" aria-label="${asset.favorite ? '取消收藏' : '收藏图片'}" aria-pressed="${Boolean(asset.favorite)}">${asset.favorite ? '♥' : '♡'}</button><button type="button" class="text-button" data-export-asset="${escapeHtml(asset.id)}" ${asset.missing ? 'disabled' : ''}>导出</button>${task ? `<button type="button" class="text-button" data-open-task="${escapeHtml(task.id)}">记录</button>` : ''}</div>${savedSnapshot}</article>`;
}

function renderTask(task, message) {
  const snapshot = task.snapshot || {};
  const [status, statusClass] = taskStatus(task);
  const text = ui.streams.has(task.id) ? ui.streams.get(task.id) : message?.content || '';
  const assets = data.assets.filter((asset) => asset.taskId === task.id && asset.kind === 'generated');
  const details = { '供应商': snapshot.providerName, '模型': snapshot.modelName, '实际模型 ID': snapshot.modelId, '类型': snapshot.kind === 'image' ? '图片生成' : '文字对话', '提示词': snapshot.prompt, '参数': snapshot.params, '参考图': snapshot.referenceAssetIds?.length || 0, '创建时间': task.createdAt };
  return `<div class="task-card" data-task-card="${escapeHtml(task.id)}"><div class="task-meta"><span>${escapeHtml(snapshot.modelName || '模型')}</span><span>·</span><span>${escapeHtml(snapshot.providerName || '供应商')}</span><span class="status ${statusClass}">${isActive(task) ? '<span class="spinner"></span>' : ''}${status}</span></div>${text ? `<div class="task-response" data-task-response="${escapeHtml(task.id)}">${escapeHtml(text)}</div>` : `<div class="task-response" data-task-response="${escapeHtml(task.id)}"></div>`}${isActive(task) && !text ? '<p class="pending-text">请求正在处理中，请稍候。关闭应用不会自动重新提交。</p>' : ''}${assets.length ? `<div class="task-image-grid ${assets.length === 1 ? 'single' : ''}">${assets.map(assetCard).join('')}</div>` : ''}${task.error ? `<div class="task-error">${escapeHtml(task.error)}</div>` : ''}${task.status === 'uncertain' ? '<div class="task-error">请求可能已经在供应商处执行并计费，请先核对供应商记录。应用不会自动重试。</div>' : ''}<div class="task-actions"><button type="button" class="text-button" data-copy-prompt="${escapeHtml(task.id)}">复制提示词</button>${!isActive(task) ? `<button type="button" class="text-button" data-reuse-task="${escapeHtml(task.id)}">${task.status === 'uncertain' ? '查看并复用参数' : '复用参数'}</button>` : ''}${text ? `<button type="button" class="text-button" data-copy-response="${escapeHtml(task.id)}">复制回复</button>` : ''}</div><details class="task-details"><summary>查看请求快照</summary><pre>${escapeHtml(JSON.stringify(details, null, 2))}</pre></details></div>`;
}

function renderMessages(forceBottom = false) {
  const scroller = $('message-scroll');
  const keepAtBottom = forceBottom || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  const previousScroll = scroller.scrollTop;
  const openDetails = new Set([...$('messages').querySelectorAll('details[open]')].map((element) => element.closest('[data-task-card]')?.dataset.taskCard));
  const conversation = byId('conversations', ui.conversationId);
  $('conversation-title').textContent = conversation?.title || '新的灵感，从这里开始';
  $('delete-conversation').hidden = !conversation;
  $('delete-conversation').disabled = Boolean(activeTask());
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

function renderProviders() {
  const available = data.models.filter((model) => model.enabled && byId('providers', model.providerId)?.enabled).length;
  $('provider-stats').innerHTML = `<div class="stat"><small>已配置供应商</small><strong>${data.providers.length}</strong></div><div class="stat"><small>可选模型</small><strong>${available}</strong></div><div class="stat"><small>密钥保存方式</small><strong class="text">系统安全存储加密</strong></div>`;
  $('provider-list').innerHTML = data.providers.map((provider) => {
    const models = data.models.filter((model) => model.providerId === provider.id);
    return `<article class="provider-card ${provider.enabled ? '' : 'disabled'}"><div class="provider-heading"><div class="provider-mark" aria-hidden="true">◇</div><div><h2>${escapeHtml(provider.name)}</h2><small>OpenAI 兼容接口</small></div><span class="status ${provider.enabled ? 'success' : ''}">${provider.enabled ? '已启用' : '已停用'}</span></div><code class="provider-url">${escapeHtml(provider.baseUrl)}</code><div class="provider-key">密钥：${provider.hasKey ? '已加密保存 · 不回显' : '尚未配置'}</div><div class="models-list">${models.map((model) => `<div class="model-row ${model.enabled ? '' : 'disabled'}"><div class="model-row-content"><b>${escapeHtml(model.name)}</b><small>${escapeHtml(model.modelId)}</small></div><span class="model-kind">${model.kind === 'image' ? '生图' : '对话'}${model.enabled ? '' : ' · 停用'}</span><button type="button" class="text-button" data-edit-model="${escapeHtml(model.id)}">编辑</button><button type="button" class="text-button danger" data-delete-model="${escapeHtml(model.id)}">删除</button></div>`).join('') || '<div class="muted small">尚未添加模型</div>'}</div><button type="button" class="text-button add-model" data-add-model="${escapeHtml(provider.id)}">＋ 手动添加模型</button><div class="provider-actions"><button type="button" class="button" data-test-provider="${escapeHtml(provider.id)}">测试连接</button><button type="button" class="button" data-edit-provider="${escapeHtml(provider.id)}">编辑</button><button type="button" class="button" data-toggle-provider="${escapeHtml(provider.id)}">${provider.enabled ? '停用' : '启用'}</button><button type="button" class="button danger" data-delete-provider="${escapeHtml(provider.id)}">删除</button></div></article>`;
  }).join('') || '<div class="empty-state"><h2>连接你的第一个供应商</h2><p>填写 API 地址与密钥，再添加你要使用的模型。</p><button type="button" class="button primary" data-action="add-provider">＋ 添加供应商</button></div>';
}

function renderHistory() {
  const query = $('history-search').value.trim().toLocaleLowerCase();
  const conversations = sortRecent(data.conversations).filter((conversation) => (conversation.title || '').toLocaleLowerCase().includes(query));
  $('history-list').innerHTML = conversations.map((conversation) => {
    const tasks = data.tasks.filter((task) => task.conversationId === conversation.id);
    return `<article class="history-card"><button type="button" class="history-card-main" data-conversation="${escapeHtml(conversation.id)}"><h2>${escapeHtml(conversation.title || '新的对话')}</h2><p>${escapeHtml(formatTime(conversation.updatedAt || conversation.createdAt))} · ${tasks.length} 次请求${tasks.some(isActive) ? ' · 任务处理中' : ''}</p></button><button type="button" class="text-button danger" data-delete-conversation="${escapeHtml(conversation.id)}" ${tasks.some(isActive) ? 'disabled' : ''}>删除</button></article>`;
  }).join('') || '<div class="empty-state"><h2>这里还没有对话</h2><p>从一条消息开始，创作过程会自动保存。</p></div>';
}

function renderGallery() {
  const favorites = ui.view === 'favorites';
  $('gallery-title').textContent = favorites ? '我的收藏' : '我的图片';
  const assets = sortRecent(data.assets.filter((asset) => asset.kind === 'generated' && (!favorites || asset.favorite)));
  $('gallery-content').innerHTML = assets.map(assetCard).join('') || `<div class="empty-state"><h2>${favorites ? '收藏值得留住的画面' : '等待你的第一幅作品'}</h2><p>${favorites ? '点击图片下方的爱心，即可添加到这里。' : '完成图片生成后，结果会自动保存在这里。'}</p><button type="button" class="button" data-action="new-image">开始创作</button></div>`;
}

async function newConversation(mode) {
  if ($('prompt').value.trim() || ui.referenceAssetIds.length) {
    if (!await confirmAction('开始新对话？', '当前输入框中还有未发送的内容。开始新对话会清空这些草稿。', '新建对话')) return;
  }
  ui.conversationId = null;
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
  if (id !== ui.conversationId && ($('prompt').value.trim() || ui.referenceAssetIds.length)) {
    if (!await confirmAction('切换对话？', '当前输入框中还有未发送的内容。切换对话会清空这些草稿。', '切换对话')) return;
    $('prompt').value = '';
    ui.referenceAssetIds = [];
  }
  ui.conversationId = id;
  ui.requestId = null;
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
  const model = selectedModel();
  const prompt = $('prompt').value.trim();
  if (!model || !prompt || ui.submitting || activeTask()) return;
  if (ui.referenceAssetIds.length && !model.referenceImages) {
    toast('当前模型不支持参考图，请先移除参考图或选择兼容模型。');
    return;
  }
  ui.submitting = true;
  renderComposer();
  try {
    if (!ui.conversationId) {
      const conversation = await api('conversation.create', { title: prompt.slice(0, 40) });
      ui.conversationId = conversation.id;
    }
    ui.requestId ||= crypto.randomUUID();
    await api('task.submit', { requestId: ui.requestId, conversationId: ui.conversationId, providerId: model.providerId, modelBindingId: model.id, kind: ui.mode, prompt, params: ui.mode === 'image' ? { size: $('image-size').value, n: Number($('image-count').value) } : {}, referenceAssetIds: [...ui.referenceAssetIds] });
    $('prompt').value = '';
    ui.referenceAssetIds = [];
    ui.requestId = null;
    await refresh();
    renderMessages(true);
  } catch (error) { toast(error.message || '请求提交失败，请检查配置。'); }
  finally { ui.submitting = false; renderComposer(); }
}

function openEditor(title, content) {
  $('editor-title').textContent = title;
  $('editor-content').innerHTML = content;
  $('editor-dialog').showModal();
}

function providerEditor(id) {
  const provider = id ? byId('providers', id) : null;
  openEditor(provider ? '编辑供应商' : '添加供应商', `<form id="provider-form" class="modal-form"><label class="form-field"><span>显示名称</span><input name="name" required maxlength="80" value="${escapeHtml(provider?.name || '')}" placeholder="例如：我的 OpenAI"></label><label class="form-field"><span>API 基础地址</span><input name="baseUrl" type="url" required maxlength="2048" value="${escapeHtml(provider?.baseUrl || 'https://api.openai.com/v1')}" placeholder="https://api.openai.com/v1"><small class="field-help">填写包含 /v1 的基础地址；请勿填写完整的 /chat/completions 或 /images/generations 路径。</small></label><label class="form-field"><span>API 协议</span><select disabled><option>OpenAI 兼容 · 对话与图片接口</option></select></label><label class="form-field"><span>API 密钥${provider?.hasKey ? ' · 已保存' : ''}</span><input name="apiKey" type="password" autocomplete="new-password" spellcheck="false" ${provider?.hasKey ? '' : 'required'} placeholder="${provider?.hasKey ? '留空保留原密钥；输入内容将替换' : '输入供应商提供的 API 密钥'}"><small class="field-help">保存后通过系统安全存储加密，界面不会回显完整密钥。</small></label>${provider ? `<small class="field-help">供应商 ID：${escapeHtml(provider.id)}</small>` : ''}<label class="checkbox-field"><input name="enabled" type="checkbox" ${provider?.enabled === false ? '' : 'checked'}>启用该供应商</label><div id="form-error" class="form-error" hidden></div><div class="modal-footer"><button type="button" class="button" data-action="close-editor">取消</button><button type="submit" class="button primary">保存供应商</button></div></form>`);
  $('provider-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const payload = { ...(provider ? { id: provider.id } : {}), name: values.get('name').trim(), baseUrl: values.get('baseUrl').trim(), enabled: values.has('enabled') };
    if (values.get('apiKey')) payload.apiKey = values.get('apiKey');
    await saveForm(form, 'provider.save', payload, '供应商已保存，可以继续添加模型。');
  });
}

function modelEditor(providerId, id) {
  const model = id ? byId('models', id) : null;
  const provider = byId('providers', providerId || model?.providerId);
  if (!provider) return;
  openEditor(model ? '编辑模型' : '手动添加模型', `<form id="model-form" class="modal-form"><p class="field-help">供应商：${escapeHtml(provider.name)}。实际模型 ID 请按供应商提供的名称填写。</p><label class="form-field"><span>显示名称</span><input name="name" required maxlength="80" value="${escapeHtml(model?.name || '')}" placeholder="例如：我的创作模型"></label><label class="form-field"><span>实际模型 ID</span><input name="modelId" required maxlength="200" value="${escapeHtml(model?.modelId || '')}" placeholder="填写供应商的 model 参数" autocomplete="off" spellcheck="false"></label><label class="form-field"><span>请求类型</span><select name="kind" id="model-kind"><option value="chat" ${model?.kind !== 'image' ? 'selected' : ''}>文字对话 · Chat Completions</option><option value="image" ${model?.kind === 'image' ? 'selected' : ''}>图片生成 · Images</option></select></label><div id="model-image-options" ${model?.kind === 'image' ? '' : 'hidden'}><label class="form-field"><span>支持的图片尺寸</span><input name="sizes" value="${escapeHtml((model?.sizes?.length ? model.sizes : ['1024x1024', '1536x1024', '1024x1536']).join(', '))}" placeholder="1024x1024, 1536x1024, 1024x1536"><small class="field-help">使用英文逗号分隔；请只填写当前模型支持的尺寸。可填写 auto。</small></label><label class="form-field"><span>单次最多生成张数</span><input name="maxImages" type="number" min="1" max="10" value="${Number(model?.maxImages) || 1}"></label></div><label class="checkbox-field" id="model-stream-option" ${model?.kind === 'image' ? 'hidden' : ''}><input name="stream" type="checkbox" ${model?.stream === false ? '' : 'checked'}>支持流式文字回复</label><div id="model-reference-option" ${model?.kind === 'image' ? '' : 'hidden'}><label class="checkbox-field"><input name="referenceImages" type="checkbox" ${model?.referenceImages ? 'checked' : ''}>支持参考图输入</label><small class="field-help">仅对已确认支持图片编辑接口的模型启用参考图。</small></div><label class="checkbox-field"><input name="enabled" type="checkbox" ${model?.enabled === false ? '' : 'checked'}>启用该模型</label><div id="form-error" class="form-error" hidden></div><div class="modal-footer"><button type="button" class="button" data-action="close-editor">取消</button><button type="submit" class="button primary">保存模型</button></div></form>`);
  $('model-kind').addEventListener('change', () => {
    const image = $('model-kind').value === 'image';
    $('model-image-options').hidden = !image;
    $('model-stream-option').hidden = image;
    $('model-reference-option').hidden = !image;
  });
  $('model-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const values = new FormData(form);
    const kind = values.get('kind');
    const payload = { ...(model ? { id: model.id } : {}), providerId: provider.id, name: values.get('name').trim(), modelId: values.get('modelId').trim(), kind, stream: kind === 'chat' && values.has('stream'), referenceImages: kind === 'image' && values.has('referenceImages'), sizes: kind === 'image' ? values.get('sizes').split(/[,，\n]/).map((size) => size.trim()).filter(Boolean) : [], maxImages: kind === 'image' ? Number(values.get('maxImages')) : 1, enabled: values.has('enabled') };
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
  if (!id) return;
  if (data.tasks.some((task) => task.conversationId === id && isActive(task))) { toast('请等待当前任务结束后再删除对话。'); return; }
  if (!await confirmAction('删除这段对话？', '该对话及其任务记录将被删除，已保存的图片仍保留在“我的图片”中。此操作无法撤销。', '删除对话')) return;
  await api('conversation.delete', { id });
  if (ui.conversationId === id) { ui.conversationId = null; ui.referenceAssetIds = []; }
  await refresh();
  toast('对话已删除。');
}

async function reuseTask(id) {
  const task = byId('tasks', id);
  if (!task || isActive(task)) return;
  if (task.status === 'uncertain' && !await confirmAction('先检查供应商执行记录', '该任务可能已经执行并计费。请先到供应商处核对状态。继续后只会把参数填入输入框，再次发送会创建新任务并可能再次计费。', '我已了解，填入参数')) return;
  if (($('prompt').value.trim() || ui.referenceAssetIds.length) && !await confirmAction('替换当前草稿？', '复用参数会替换当前输入框中的提示词和参考图。', '替换草稿')) return;
  const draft = await api('task.reuse', { id });
  ui.conversationId = draft.conversationId || task.conversationId;
  ui.mode = draft.kind || task.snapshot.kind;
  ui.modelId = draft.modelBindingId || '';
  ui.referenceAssetIds = [...(draft.referenceAssetIds || [])];
  ui.requestId = null;
  $('prompt').value = draft.prompt || '';
  const requested = byId('models', ui.modelId);
  const missing = !requested?.enabled || !byId('providers', requested?.providerId)?.enabled;
  ui.requireModelSelection = missing;
  if (missing) ui.modelId = '';
  showView('studio');
  renderAll();
  if (draft.params?.size && [...$('image-size').options].some((option) => option.value === draft.params.size)) $('image-size').value = draft.params.size;
  if (draft.params?.n && [...$('image-count').options].some((option) => Number(option.value) === draft.params.n)) $('image-count').value = String(draft.params.n);
  if (missing) {
    // Preserve the prompt but require a deliberate model choice after a binding
    // disappeared. Do not silently route a historical request to a new provider.
    toast('原供应商或模型已删除、停用，请重新选择模型并检查参数。');
  } else toast('参数已填入。点击发送会创建新的请求，并可能产生费用。');
  $('prompt').focus();
}

async function copyText(text) {
  try { await navigator.clipboard.writeText(text || ''); toast('已复制。'); }
  catch { toast('复制失败，请选中文字后使用 Ctrl + C。'); }
}

async function handleClick(event) {
  const button = event.target.closest('button');
  if (!button || button.disabled) return;
  const d = button.dataset;
  try {
    if (ui.submitting && (d.mode || d.conversation || d.prompt || d.removeReference || d.reuseTask || d.openTask || ['new-conversation', 'new-image', 'import-reference'].includes(d.action))) return;
    if (d.view) { showView(d.view); return; }
    if (d.mode) { await setMode(d.mode); return; }
    if (d.conversation) { await openConversation(d.conversation); return; }
    if (d.prompt) { if (!await setMode(d.kind)) return; $('prompt').value = d.prompt; ui.requestId = null; renderComposer(); $('prompt').focus(); return; }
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
      await api('provider.save', { id: provider.id, name: provider.name, baseUrl: provider.baseUrl, enabled: !provider.enabled });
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
    if (d.exportAsset) { const result = await api('asset.export', { id: d.exportAsset }); if (result && !result.canceled) toast('图片已导出。'); return; }
    if (d.favorite) { const asset = byId('assets', d.favorite); await api('asset.favorite', { id: d.favorite, favorite: !asset.favorite }); await refresh(); return; }
    if (d.openTask) { const task = byId('tasks', d.openTask); if (task) await openConversation(task.conversationId); return; }
    if (d.copyPrompt) { await copyText(byId('tasks', d.copyPrompt)?.snapshot?.prompt); return; }
    if (d.copyResponse) { await copyText(ui.streams.get(d.copyResponse) || data.messages.find((message) => message.taskId === d.copyResponse && message.role === 'assistant')?.content); return; }
    if (d.reuseTask) { await reuseTask(d.reuseTask); return; }
    switch (d.action) {
      case 'new-conversation': await newConversation(); break;
      case 'new-image': await newConversation('image'); break;
      case 'open-providers': showView('providers'); break;
      case 'add-provider': providerEditor(); break;
      case 'close-editor': $('editor-dialog').close(); break;
      case 'close-image': $('image-dialog').close(); break;
      case 'delete-conversation': await deleteConversation(ui.conversationId); break;
      case 'open-data-directory': await api('settings.openDataDirectory'); break;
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
  if (event.type === 'state.changed') refresh().catch((error) => toast(error.message || '刷新失败。'));
  if (event.type === 'task.delta') {
    ui.streams.set(event.taskId, event.text);
    const response = [...document.querySelectorAll('[data-task-response]')].find((element) => element.dataset.taskResponse === event.taskId);
    if (response) {
      const scroller = $('message-scroll');
      const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
      response.textContent = event.text;
      response.parentElement.querySelector('.pending-text')?.remove();
      if (atBottom) scroller.scrollTop = scroller.scrollHeight;
    }
  }
}

document.addEventListener('click', handleClick);
$('composer-form').addEventListener('submit', submitTask);
$('model-select').addEventListener('change', (event) => selectModel(event.target.value).catch((error) => toast(error.message)));
$('prompt').addEventListener('input', () => { ui.requestId = null; const model = selectedModel(); $('send-button').disabled = !model || !byId('providers', model.providerId)?.hasKey || ui.submitting || Boolean(activeTask()) || !$('prompt').value.trim() || Boolean(ui.referenceAssetIds.length && !model.referenceImages); });
$('prompt').addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!$('send-button').disabled) $('composer-form').requestSubmit(); } });
$('history-search').addEventListener('input', renderHistory);
$('image-size').addEventListener('change', () => { ui.requestId = null; });
$('image-count').addEventListener('change', () => { ui.requestId = null; });
$('confirm-ok').addEventListener('click', () => finishConfirm(true));
$('confirm-cancel').addEventListener('click', () => finishConfirm(false));
$('confirm-dialog').addEventListener('cancel', (event) => { event.preventDefault(); finishConfirm(false); });
$('editor-dialog').addEventListener('close', () => {
  if (!$('editor-dialog').open) $('editor-content').replaceChildren();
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
