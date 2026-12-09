'use strict';

// One disposable editing session owns both connection and model drafts. Only save
// persists; asynchronous discovery is scoped to the exact connection revision.
function createProviderEditor({ $, data, api, refresh, openEditor, escapeHtml: esc, toast, confirmAction }) {
  let draft = null, sequence = 0;
  const list = value => Array.isArray(value) ? [...value] : String(value || '').split(/[,，\n]/).map(v => v.trim()).filter(Boolean);
  const protocols = () => data.protocols || [];
  const protocolInfo = id => protocols().find(p => p.id === id);
  const resolvedProtocol = model => !model.protocol || model.protocol === 'openai' ? (model.kind === 'image' ? 'openai-images' : 'openai-chat') : model.protocol;
  const imageDefaults = protocol => protocol === 'gemini' ? { sizes: ['1:1'], qualities: ['1K', '2K', '4K'], maxImages: 1 } : { sizes: ['1024x1024', '1536x1024', '1024x1536'], qualities: [], maxImages: 1 };
  const label = id => protocolInfo(id)?.label || id;
  const rowKey = () => `draft-model-${++sequence}`;
  const fields = (model, existing = false) => ({ ...model, protocol: existing ? resolvedProtocol(model) : model.protocol || draft.connection.protocol,
    sizes: list(model.sizes), qualities: list(model.qualities), enabled: model.enabled !== false,
    stream: model.kind !== 'image' && model.stream !== false, vision: model.vision === true, referenceImages: model.referenceImages === true,
    maxImages: model.maxImages || 1, maxOutputTokens: model.maxOutputTokens || 4096 });
  function close() {
    if (draft) { draft.connection.apiKey = ''; draft.revision++; }
    draft = null;
    $('editor-dialog').classList.remove('provider-editor-dialog');
  }
  function open(id) {
    close();
    const provider = data.providers.find(p => p.id === id);
    draft = { connection: { ...(provider ? { id: provider.id } : {}), name: provider?.name || '', baseUrl: provider?.baseUrl || protocolInfo('openai-chat')?.baseExample || 'https://api.openai.com/v1', protocol: provider?.protocol && provider.protocol !== 'openai' ? provider.protocol : 'openai-chat', apiKey: '', enabled: provider?.enabled !== false }, hasKey: Boolean(provider?.hasKey), rows: [], removedModelIds: [], search: '', filter: '', activeKey: '', revision: 0, fetching: false, saving: false, notice: '', error: '' };
    draft.rows = (provider ? data.models.filter(m => m.providerId === provider.id) : []).map(m => ({ key: rowKey(), model: fields(m, true), existing: true, selected: true }));
    const c = draft.connection;
    openEditor(provider ? '编辑供应商及模型' : '添加供应商', `<form id="provider-form" class="provider-editor-form"><div class="provider-editor-columns"><section class="provider-connection"><h3>连接配置</h3><p class="field-help">填写连接信息后，即可获取并选择模型。</p><label class="form-field"><span>显示名称 <b class="required-mark">*</b></span><input data-provider-field="name" name="name" required maxlength="80" value="${esc(c.name)}" placeholder="例如：我的供应商"></label><label class="form-field"><span>API 基础地址 <b class="required-mark">*</b></span><input data-provider-field="baseUrl" name="baseUrl" type="url" required maxlength="2048" value="${esc(c.baseUrl)}"><small id="provider-base-help" class="field-help"></small></label><label class="form-field"><span>默认 API 协议</span><select data-provider-field="protocol" name="protocol">${protocols().map(p => `<option value="${esc(p.id)}" ${p.id === c.protocol ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select><small class="field-help">用于新模型的初始配置，不会修改已有模型的协议。</small></label><label class="form-field"><span>API 密钥${draft.hasKey ? ' · 已保存' : ' *'}</span><input data-provider-field="apiKey" name="apiKey" type="password" autocomplete="new-password" spellcheck="false" ${draft.hasKey ? '' : 'required'} placeholder="${draft.hasKey ? '留空使用已保存密钥' : '输入供应商提供的 API 密钥'}"><small class="field-help">仅保存时加密存储，已保存密钥不会回显。</small></label><label class="checkbox-field"><input data-provider-field="enabled" type="checkbox" ${c.enabled ? 'checked' : ''}>启用该供应商</label>${provider ? `<small class="field-help provider-id">供应商 ID：${esc(provider.id)}</small>` : ''}</section><section class="provider-models"><div class="provider-models-heading"><h3>模型配置</h3><div><button type="button" id="provider-fetch" class="button small" data-provider-action="fetch">获取模型</button><button type="button" class="button small" data-provider-action="manual">＋ 手动添加</button></div></div><p class="field-help">获取列表不会发起生成请求；列表可用不代表模型已通过调用验证。</p><div class="provider-model-search"><label><span class="sr-only">搜索模型名称或 ID</span><input type="search" data-provider-field="search" placeholder="搜索模型名称或 ID…"></label><select aria-label="筛选模型用途" data-provider-field="filter"><option value="">全部模型</option><option value="chat">对话</option><option value="image">生图</option><option value="unknown">待确认</option><option value="selected">已选择</option></select></div><div class="provider-model-selection"><button type="button" class="text-button" data-provider-action="select-visible">全选当前结果</button><button type="button" class="text-button" data-provider-action="clear-visible">取消当前新增选择</button><span id="provider-model-count"></span></div><div id="provider-fetch-notice" class="field-help" role="status" aria-live="polite"></div><div class="provider-model-scroll"><div id="provider-model-list"></div><div id="provider-model-config"></div></div></section></div><div class="provider-editor-bottom"><div id="provider-error" class="form-error" role="alert" hidden></div><div class="modal-footer"><span class="field-help">可只保存供应商，稍后继续配置模型</span><button type="button" class="button" data-action="close-editor">取消</button><button type="submit" id="provider-save" class="button primary">保存供应商及模型</button></div></div></form>`);
    $('editor-dialog').classList.add('provider-editor-dialog');
    $('provider-form').addEventListener('submit', event => { event.preventDefault(); save(); });
    renderHelp(); renderList(); renderConfig(); renderStatus();
  }
  function visibleRows() {
    if (!draft) return [];
    const query = draft.search.trim().toLocaleLowerCase();
    return draft.rows.filter(r => (!query || `${r.model.name || ''} ${r.model.modelId || ''}`.toLocaleLowerCase().includes(query)) && (!draft.filter || (draft.filter === 'selected' ? r.selected : draft.filter === 'unknown' ? !r.model.kind : r.model.kind === draft.filter)));
  }
  function renderHelp() {
    if (!draft) return;
    const info = protocolInfo(draft.connection.protocol);
    $('provider-base-help').textContent = `${info?.help || '填写协议的基础地址，不要填写完整调用路径。'} 示例：${info?.baseExample || ''}`;
  }
  function renderStatus() {
    if (!draft) return;
    $('provider-fetch').disabled = draft.fetching || draft.saving;
    $('provider-fetch').textContent = draft.fetching ? '获取中…' : '获取模型';
    $('provider-save').disabled = draft.saving;
    $('provider-save').textContent = draft.saving ? '保存中…' : '保存供应商及模型';
    $('provider-fetch-notice').textContent = draft.notice;
    $('provider-error').hidden = !draft.error;
    $('provider-error').textContent = draft.error;
    for (const control of $('provider-form').querySelectorAll('input, select, button')) {
      if (control.id !== 'provider-fetch' && control.id !== 'provider-save') control.disabled = draft.saving || (control.dataset?.modelField === 'selected' && draft.rows.find(r => r.key === control.dataset.modelKey)?.existing);
    }
  }
  function renderList() {
    if (!draft) return;
    const rows = visibleRows();
    $('provider-model-count').textContent = `已选择 ${draft.rows.filter(r => r.selected).length} 个 · 当前 ${rows.length} 个${draft.removedModelIds.length ? ` · 待移除 ${draft.removedModelIds.length} 个` : ''}`;
    $('provider-model-list').innerHTML = rows.map(row => `<article class="provider-draft-row ${row.selected ? 'selected' : ''}"><label class="provider-draft-select"><input type="checkbox" data-model-key="${row.key}" data-model-field="selected" ${row.selected ? 'checked' : ''} ${row.existing ? 'disabled' : ''} aria-label="选择 ${esc(row.model.name || row.model.modelId)}"><span><b>${esc(row.model.name || row.model.modelId || '未命名模型')}</b><small>${esc(row.model.modelId || '请填写模型 ID')}</small><small>${esc(label(row.model.protocol))}${row.existing ? ' · 已添加' : ''}${row.suggested ? ' · 建议配置，请核对' : ''}${row.stale ? ' · 来源已失效，请核对' : ''}</small></span></label><span class="model-kind ${!row.model.kind ? 'pending' : ''}">${row.model.kind === 'chat' ? '对话' : row.model.kind === 'image' ? '生图' : '待确认'}</span><button type="button" class="text-button" data-provider-action="configure" data-model-key="${row.key}" aria-expanded="${draft.activeKey === row.key}">配置</button><button type="button" class="text-button danger" data-provider-action="remove" data-model-key="${row.key}">${row.existing ? '移除' : '取消'}</button></article>`).join('') || '<div class="provider-model-empty">没有匹配的模型。可获取列表或手动添加模型。</div>';
  }
  function renderConfig() {
    if (!draft) return;
    const row = draft.rows.find(r => r.key === draft.activeKey);
    if (!row) { $('provider-model-config').innerHTML = ''; return; }
    const m = row.model, image = m.kind === 'image', gemini = m.protocol === 'gemini';
    const attr = field => `data-model-key="${row.key}" data-model-field="${field}"`;
    const input = (field, title, value, extra = '') => `<label class="form-field"><span>${title}</span><input ${attr(field)} value="${esc(value)}" ${extra}></label>`;
    const checkbox = (field, title) => `<label class="checkbox-field"><input type="checkbox" ${attr(field)} ${m[field] ? 'checked' : ''}>${title}</label>`;
    $('provider-model-config').innerHTML = `<section class="provider-model-details"><div class="provider-models-heading"><h4>配置模型</h4><button type="button" class="text-button" data-provider-action="collapse">收起</button></div><div class="provider-config-grid">${input('name', '显示名称 *', m.name || '', 'maxlength="80"')}${input('modelId', '实际模型 ID *', m.modelId || '', 'maxlength="200" spellcheck="false"')}<label class="form-field"><span>用途 *</span><select ${attr('kind')}><option value="">待确认，请选择</option><option value="chat" ${m.kind === 'chat' ? 'selected' : ''}>文字对话</option><option value="image" ${image ? 'selected' : ''}>图片生成</option></select></label><label class="form-field"><span>调用协议</span><select ${attr('protocol')}>${protocols().map(p => `<option value="${esc(p.id)}" ${p.id === m.protocol ? 'selected' : ''}>${esc(p.label)}</option>`).join('')}</select></label>${image ? input('sizes', gemini ? '支持的宽高比（逗号分隔）' : '支持的图片尺寸（逗号分隔）', list(m.sizes).join(', ')) + input('qualities', gemini ? '分辨率（1K、2K、4K）' : '画质（可留空）', list(m.qualities).join(', ')) + input('maxImages', '单次最多生成张数', m.maxImages, `type="number" min="1" max="${gemini ? '1' : '10'}" ${gemini ? 'readonly' : ''}`) : m.protocol === 'anthropic' ? input('maxOutputTokens', '最大输出 Token 数', m.maxOutputTokens, 'type="number" min="1" step="1"') : ''}</div><div class="provider-model-flags">${image ? checkbox('referenceImages', '支持参考图') : m.kind === 'chat' ? checkbox('vision', '支持图片理解') + checkbox('stream', '启用流式回复') + (m.protocol === 'openai-chat' ? checkbox('streamUsage', '流式返回用量（需供应商支持）') : '') : ''}${checkbox('enabled', '启用该模型')}</div><p class="field-help">仅配置供应商明确支持的能力。${image && gemini ? 'Gemini 原生生图每次生成 1 张。' : ''}</p></section>`;
  }
  function input(target) {
    if (!draft || draft.saving) return;
    const field = target.dataset.providerField;
    if (field) {
      if (field === 'search' || field === 'filter') { draft[field] = target.value; renderList(); return; }
      if (!['name', 'baseUrl', 'protocol', 'apiKey', 'enabled'].includes(field)) return;
      const value = target.type === 'checkbox' ? target.checked : target.value;
      if (draft.connection[field] === value) return;
      draft.connection[field] = value;
      if (['baseUrl', 'protocol', 'apiKey'].includes(field)) {
        draft.revision++; draft.fetching = false; draft.credentialTargetConfirmed = '';
        const hadResults = draft.rows.some(r => r.discovered);
        draft.rows = draft.rows.filter(r => !r.discovered || r.existing || r.selected);
        for (const row of draft.rows) if (row.discovered) row.stale = true;
        draft.notice = hadResults ? '连接已修改，旧获取结果已失效。已选模型保留，请重新获取并核对。' : '';
        renderHelp(); renderList(); renderConfig(); renderStatus();
      }
      return;
    }
    const row = draft.rows.find(r => r.key === target.dataset.modelKey), modelField = target.dataset.modelField;
    if (!row || !modelField) return;
    if (modelField === 'selected') { if (!row.existing) row.selected = target.checked; renderList(); return; }
    const allowed = ['name', 'modelId', 'kind', 'protocol', 'sizes', 'qualities', 'maxImages', 'maxOutputTokens', 'vision', 'stream', 'streamUsage', 'referenceImages', 'enabled'];
    if (!allowed.includes(modelField)) return;
    const nextValue = target.type === 'checkbox' ? target.checked : target.value;
    if (row.model[modelField] === nextValue) return;
    row.model[modelField] = nextValue;
    if (modelField === 'kind' || modelField === 'protocol') {
      const m = row.model;
      if (modelField === 'kind' && m.kind && !protocolInfo(m.protocol)?.kinds.includes(m.kind)) m.protocol = m.kind === 'image' ? 'openai-images' : 'openai-chat';
      if (modelField === 'protocol' && m.kind && !protocolInfo(m.protocol)?.kinds.includes(m.kind)) m.kind = protocolInfo(m.protocol)?.kinds[0] || '';
      if (m.kind === 'image') Object.assign(m, imageDefaults(m.protocol));
      if (m.protocol === 'anthropic') m.maxOutputTokens ||= 4096;
      renderConfig();
    }
    renderList();
  }
  async function fetchModels() {
    if (!draft || draft.fetching || draft.saving) return;
    const session = draft, revision = ++session.revision;
    const current = () => draft === session && session.revision === revision;
    session.error = ''; session.notice = '';
    const { id, baseUrl, protocol, apiKey } = session.connection;
    if (!baseUrl.trim() || (!apiKey && !session.hasKey)) { session.error = '请先填写 API 基础地址和密钥。'; renderStatus(); return; }
    const payload = { ...(id ? { id } : {}), baseUrl: baseUrl.trim(), protocol, ...(apiKey ? { apiKey } : {}) };
    session.fetching = true; renderStatus();
    try {
      let result;
      try { result = await api('provider.models', payload); }
      catch (error) {
        if (!current()) return;
        if (error.code !== 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED') throw error;
        const origin = new URL(payload.baseUrl).origin;
        const confirmed = await confirmAction('确认密钥发送目标', `将使用已保存的密钥连接 ${origin}。此站点与原配置不同，请确认这是你信任的供应商。`, '确认并获取');
        if (!current() || !confirmed) return;
        session.credentialTargetConfirmed = origin;
        result = await api('provider.models', { ...payload, credentialTargetConfirmed: origin });
      }
      if (!current()) return;
      if (!Array.isArray(result?.models)) throw Error('模型列表格式无法识别，仍可手动添加模型。');
      for (const candidate of result.models) {
        const remote = typeof candidate === 'string' ? { modelId: candidate } : candidate;
        if (!remote || typeof remote.modelId !== 'string' || !remote.modelId.trim()) continue;
        const protocol = remote.protocol || session.connection.protocol;
        const existing = session.rows.find(r => r.model.modelId === remote.modelId && r.model.protocol === protocol);
        if (existing) { existing.stale = false; continue; }
        const kind = ['chat', 'image'].includes(remote.kind) ? remote.kind : '';
        const model = fields({ modelId: remote.modelId, name: remote.name || remote.modelId, kind, protocol, ...(kind === 'image' ? imageDefaults(protocol) : {}) });
        session.rows.push({ key: rowKey(), model, selected: false, existing: false, discovered: true, suggested: remote.suggested === true });
      }
      session.notice = `获取到 ${result.models.length} 个模型${result.truncated ? '（列表已截断，可手动补充）' : ''}。请选择所需模型，并核对用途和能力。`;
      renderList();
    } catch (error) { if (current()) session.error = error.message || '获取失败，请重试或手动添加。'; }
    finally { if (current()) { session.fetching = false; renderStatus(); } }
  }
  function payloadModel(row) {
    const m = row.model;
    if (!['chat', 'image'].includes(m.kind)) throw Error(`“${m.name || m.modelId || '未命名模型'}”用途待确认，请先配置用途。`);
    if (!m.name?.trim() || !m.modelId?.trim()) throw Error('请为所选模型填写显示名称和实际模型 ID。');
    if (!protocolInfo(m.protocol)?.kinds.includes(m.kind)) throw Error('模型协议不支持所选用途，请调整配置。');
    const image = m.kind === 'image';
    return { ...(m.id ? { id: m.id } : {}), ...(draft.connection.id ? { providerId: draft.connection.id } : {}), name: m.name.trim(), modelId: m.modelId.trim(), protocol: m.protocol, kind: m.kind,
      enabled: m.enabled !== false, vision: !image && Boolean(m.vision), stream: !image && Boolean(m.stream), streamUsage: !image && m.protocol === 'openai-chat' && Boolean(m.streamUsage),
      referenceImages: image && Boolean(m.referenceImages), sizes: image ? list(m.sizes) : [], qualities: image ? list(m.qualities) : [], maxImages: image ? (m.protocol === 'gemini' ? 1 : Number(m.maxImages)) : 1,
      ...(m.protocol === 'anthropic' ? { maxOutputTokens: Number(m.maxOutputTokens) || 4096 } : {}) };
  }
  async function save() {
    if (!draft || draft.saving) return;
    const session = draft;
    session.error = '';
    try {
      if (!session.connection.name.trim() || !session.connection.baseUrl.trim() || (!session.hasKey && !session.connection.apiKey)) throw Error('请填写供应商名称、API 基础地址和密钥。');
      const { apiKey, ...connection } = session.connection;
      const payload = { ...connection, name: connection.name.trim(), baseUrl: connection.baseUrl.trim(), ...(apiKey ? { apiKey } : {}), models: session.rows.filter(r => r.selected).map(payloadModel), removedModelIds: [...session.removedModelIds] };
      if (session.credentialTargetConfirmed) payload.credentialTargetConfirmed = session.credentialTargetConfirmed;
      session.saving = true; renderStatus();
      try { await api('provider.saveBundle', payload); }
      catch (error) {
        if (draft !== session || error.code !== 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED') throw error;
        const origin = new URL(payload.baseUrl).origin;
        const confirmed = await confirmAction('确认密钥发送目标', `保存后将使用已保存的密钥连接 ${origin}。此站点与原配置不同，请确认这是你信任的供应商。`, '确认并保存');
        if (draft !== session) return;
        if (!confirmed) { session.saving = false; renderStatus(); return; }
        session.credentialTargetConfirmed = origin;
        await api('provider.saveBundle', { ...payload, credentialTargetConfirmed: origin });
      }
      if (draft !== session) return;
      close(); $('editor-dialog').close();
      try { await refresh(); toast('供应商及模型已保存。'); } catch { toast('配置已保存，界面刷新失败，请点击刷新数据。'); }
    } catch (error) { if (draft === session) { session.error = error.message || '保存失败，草稿已保留。'; session.saving = false; renderStatus(); } }
  }
  async function click({ providerAction: action, modelKey }) {
    if (!draft || draft.saving) return;
    if (action === 'fetch') return fetchModels();
    if (action === 'save') return save();
    if (action === 'manual') {
      const row = { key: rowKey(), model: fields({ name: '', modelId: '', kind: '' }), selected: true, existing: false };
      draft.rows.push(row); draft.activeKey = row.key; renderList(); renderConfig(); $('provider-model-config').scrollIntoView?.({ block: 'nearest' }); return;
    }
    if (action === 'configure') { draft.activeKey = modelKey; renderConfig(); renderList(); $('provider-model-config').scrollIntoView?.({ block: 'nearest' }); return; }
    if (action === 'collapse') { draft.activeKey = ''; renderConfig(); renderList(); return; }
    if (action === 'select-visible' || action === 'clear-visible') { for (const row of visibleRows()) if (!row.existing) row.selected = action === 'select-visible'; renderList(); return; }
    if (action === 'remove') {
      const session = draft, row = session.rows.find(r => r.key === modelKey);
      if (!row) return;
      if (row.existing && !await confirmAction('移除已有模型？', `保存后将移除“${row.model.name}”的配置。历史记录保留，取消本次编辑可放弃移除。`, '标记移除')) return;
      if (draft !== session) return;
      if (row.existing && !session.removedModelIds.includes(row.model.id)) session.removedModelIds.push(row.model.id);
      session.rows = session.rows.filter(r => r !== row); renderList(); renderConfig();
    }
  }
  return { open, close, input, click, current: () => draft };
}
