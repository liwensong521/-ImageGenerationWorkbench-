'use strict';

// Shared with the standalone editor. The protocol registry, not a substring
// in a user-supplied model name, determines which options can be offered.
function providerReasoningProfile(info, modelId) {
  let id = String(modelId || '').trim();
  if (info?.id === 'gemini') id = id.replace(/^models\//, '');
  if (!id) return { levels: [] };
  return info?.reasoningProfiles?.find(profile => profile.models.includes(id));
}
function providerReasoningLevels(info, modelId) {
  return providerReasoningProfile(info, modelId)?.levels ?? info?.manualReasoningLevels ?? [];
}
function providerReasoningManual(info, modelId) {
  return !providerReasoningProfile(info, modelId) && Boolean(info?.manualReasoningLevels?.length);
}
function providerReasoningLabel(value) {
  return ({ none: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' })[value] || '供应商默认';
}
function providerReasoningOptions(levels, current) {
  return '<option value="">供应商默认（不发送）</option>' +
    levels.filter(level => /^[a-z]+$/.test(level)).map(level =>
      '<option value="' + level + '"' + (level === current ? ' selected' : '') + '>' + providerReasoningLabel(level) + ' · ' + level + '</option>').join('');
}

// Absence keeps all protocol choices available to legacy models. Only a
// separately chosen default or a per-message override is sent to the provider.
function providerEnabledEfforts(info, model) {
  if (model?.kind !== 'chat') return [];
  const levels = providerReasoningLevels(info, model.modelId);
  return Array.isArray(model.reasoningEfforts) ? levels.filter(level => model.reasoningEfforts.includes(level)) : levels;
}
function providerEffortChoices(levels, enabled, attrs = 'name="reasoningEfforts"') {
  if (!levels.length) return '';
  const chips = levels.filter(level => /^[a-z]+$/.test(level)).map(level =>
    '<label class="provider-effort-chip" title="' + level + '"><input type="checkbox" ' + attrs + ' value="' + level + '"' +
    (enabled.includes(level) ? ' checked' : '') + '><span>' + providerReasoningLabel(level) + '</span></label>');
  return '<fieldset class="provider-effort-choices"><legend>思考程度（可多选）</legend>' +
    '<div class="provider-effort-chips">' + chips.join('') + '</div>' +
    '<small class="field-help">勾选后可在对话中切换；不勾选则使用供应商默认。</small></fieldset>';
}
function providerChatEffortOptions(info, model, current) {
  const enabled = providerEnabledEfforts(info, model);
  const hasDefault = enabled.includes(model?.reasoningEffort);
  const selected = enabled.includes(current) || (current === '' && hasDefault) ? current : 'inherit';
  const option = (value, label) => '<option value="' + value + '"' + (selected === value ? ' selected' : '') + '>' + label + '</option>';
  return option('inherit', hasDefault ? '使用模型设置 · ' + providerReasoningLabel(model.reasoningEffort) : '供应商默认') +
    (hasDefault ? option('', '供应商默认') : '') +
    enabled.filter(level => /^[a-z]+$/.test(level)).map(level => option(level, providerReasoningLabel(level))).join('');
}

// Hint only. Match the literal spelling accepted by core/network.cjs, before
// URL normalization. The main process still validates every request.
function isLocalProviderAddress(value) {
  const raw = value.trim();
  const match = raw.length <= 2048 && /^http:\/\/(?:localhost|127\.0\.0\.1):([1-9][0-9]{0,4})((?:\/[a-z0-9._~-]+)*\/*)$/i.exec(raw);
  return Boolean(match && Number(match[1]) <= 65535 && !match[2].split('/').some(part => part === '.' || part === '..'));
}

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
  const protocolOptions = current => protocols().map(p => `<option value="${esc(p.id)}" ${p.id === current ? 'selected' : ''}>${esc(p.label)}</option>`).join('');
  const rowKey = () => `draft-model-${++sequence}`;
  const fields = (model, existing = false) => ({ ...model, protocol: existing ? resolvedProtocol(model) : model.protocol || draft.connection.protocol,
    sizes: list(model.sizes), qualities: list(model.qualities), enabled: model.enabled !== false,
    stream: model.kind !== 'image' && model.stream !== false, vision: model.vision === true, referenceImages: model.referenceImages === true,
    maxImages: model.maxImages || 1, maxOutputTokens: model.maxOutputTokens || 4096 });
  function close() {
    if (draft?.picker) dismissPicker();
    if (draft) { draft.connection.apiKey = ''; draft.revision++; }
    draft = null;
    $('editor-dialog').classList.remove('provider-editor-dialog');
  }
  function open(id) {
    close();
    const provider = data.providers.find(p => p.id === id);
    draft = { connection: { ...(provider ? { id: provider.id } : {}), name: provider?.name || '', baseUrl: provider?.baseUrl || protocolInfo('openai-chat')?.baseExample || 'https://api.openai.com/v1', protocol: provider?.protocol && provider.protocol !== 'openai' ? provider.protocol : 'openai-chat', apiKey: '', enabled: provider?.enabled !== false, ...(provider?.localOnly === true ? { localOnly: true } : {}) }, hasKey: Boolean(provider?.hasKey), originalProvider: provider, rows: [], removedModelIds: [], search: '', filter: '', activeKey: '', revision: 0, fetching: false, saving: false, notice: '', error: '' };
    draft.rows = (provider ? data.models.filter(m => m.providerId === provider.id) : []).map(m => ({ key: rowKey(), model: fields(m, true), existing: true, selected: true }));
    const c = draft.connection;
    openEditor(provider ? '编辑供应商及模型' : '添加供应商', `
      <form id="provider-form" class="provider-editor-form">
        <div class="provider-editor-columns">
          <section class="provider-connection" aria-labelledby="provider-connection-title">
            <div class="provider-models-heading">
              <h3 id="provider-connection-title">连接配置</h3>
              <span id="provider-key-state" class="provider-key-state"></span>
            </div>
            <label class="form-field"><span>显示名称 <b class="required-mark">*</b></span>
              <input data-provider-field="name" name="name" required maxlength="80" value="${esc(c.name)}" placeholder="例如：工作室专线">
            </label>
            <label class="form-field"><span>API 基础地址 <b class="required-mark">*</b></span>
              <input id="provider-base-url" data-provider-field="baseUrl" name="baseUrl" type="url" required maxlength="2048" value="${esc(c.baseUrl)}" spellcheck="false" aria-describedby="provider-base-help">
            </label>
            <small id="provider-base-help" class="field-help" aria-live="polite"></small>
            <div id="provider-local-scope">
              <label class="checkbox-field"><input id="provider-local-only" data-provider-field="localOnly" type="checkbox" ${c.localOnly === true ? 'checked' : ''} aria-describedby="provider-base-help provider-local-help">连接本机供应商（仅此电脑）</label>
              <small id="provider-local-help" class="field-help"></small>
            </div>
            <label class="form-field"><span>默认 API 协议</span>
              <select data-provider-field="protocol" name="protocol" aria-describedby="provider-protocol-help">${protocolOptions(c.protocol)}</select>
            </label>
            <small id="provider-protocol-help" class="field-help">只用于新模型，不会更改已有模型的协议。</small>
            <label class="form-field"><span>API 密钥 <b id="provider-key-required" class="required-mark">*</b></span>
              <input data-provider-field="apiKey" name="apiKey" type="password" autocomplete="new-password" spellcheck="false" aria-describedby="provider-key-help">
            </label>
            <small id="provider-key-help" class="field-help"></small>
            <label class="checkbox-field"><input data-provider-field="enabled" type="checkbox" ${c.enabled ? 'checked' : ''}>启用该供应商</label>
            ${provider ? `<small class="field-help provider-id">供应商 ID：${esc(provider.id)}</small>` : ''}
          </section>
          <section class="provider-models" aria-label="模型配置">
            <div id="provider-model-browser">
              <div class="provider-models-heading">
                <h3>选择模型</h3>
                <div>
                  <button type="button" id="provider-fetch" class="button small" data-provider-action="fetch">获取模型</button>
                  <button type="button" class="button small" data-provider-action="manual">＋ 手动添加</button>
                </div>
              </div>
              <p class="field-help">获取列表不会发起对话或生图请求，也不代表模型已通过调用验证。</p>
              <div class="provider-model-search">
                <label><span class="sr-only">搜索模型名称或 ID</span><input id="provider-model-search" type="search" data-provider-field="search" placeholder="搜索模型名称或 ID"></label>
                <select id="provider-model-filter" aria-label="筛选模型用途" data-provider-field="filter">
                  <option value="">全部模型</option><option value="chat">文字对话</option><option value="image">图片生成</option><option value="unknown">待确认</option><option value="selected">已选择</option>
                </select>
              </div>
              <div class="provider-model-selection">
                <button type="button" class="text-button" data-provider-action="select-visible">全选当前结果</button>
                <button type="button" class="text-button" data-provider-action="clear-visible">取消当前新增选择</button>
                <span id="provider-model-count" role="status"></span>
              </div>
              <div id="provider-fetch-notice" class="field-help" role="status"></div>
              <div class="provider-model-scroll"><div id="provider-model-list"></div></div>
            </div>
            <div id="provider-model-config"></div>
          </section>
        </div>
        <div class="provider-editor-bottom">
          <div id="provider-error" class="form-error" role="alert" hidden></div>
          <div class="modal-footer">
            <span class="field-help" id="provider-save-summary"></span>
            <button type="button" class="button" data-action="close-editor">取消</button>
            <button type="submit" id="provider-save" class="button primary">保存供应商及模型</button>
          </div>
        </div>
      </form>
      <dialog id="provider-model-picker" class="modal" aria-labelledby="provider-picker-title" aria-describedby="provider-picker-help">
        <header class="modal-header">
          <h2 id="provider-picker-title">选择模型</h2>
          <button type="button" class="icon-button" data-provider-action="picker-cancel" aria-label="关闭模型选择">×</button>
        </header>
        <div class="provider-picker-controls">
          <div class="provider-model-search">
            <label><span class="sr-only">搜索供应商模型</span><input type="search" id="provider-picker-search" data-provider-field="pickerSearch" placeholder="搜索模型名称或 ID" autofocus></label>
            <select id="provider-picker-filter" data-provider-field="pickerFilter" aria-label="筛选可添加的模型">
              <option value="">全部模型</option><option value="chat">文字对话</option><option value="image">图片生成</option><option value="unknown">待确认</option><option value="selected">本次已选</option>
            </select>
          </div>
          <div class="provider-model-selection">
            <button type="button" id="provider-picker-all" class="text-button" data-provider-action="picker-all">全选当前结果</button>
            <button type="button" id="provider-picker-clear" class="text-button" data-provider-action="picker-clear">取消当前选择</button>
            <span id="provider-picker-count" role="status"></span>
          </div>
        </div>
        <div id="provider-picker-list" role="group" aria-label="供应商提供的模型"></div>
        <footer class="modal-footer">
          <small id="provider-picker-help">只添加或重新匹配勾选的模型，保留原配置。更新后仍需保存供应商及模型。</small>
          <button type="button" class="button" data-provider-action="picker-cancel">取消</button>
          <button type="button" id="provider-picker-apply" class="button primary" data-provider-action="picker-apply">更新列表</button>
        </footer>
      </dialog>`);
    $('editor-dialog').classList.add('provider-editor-dialog');
    $('provider-form').addEventListener('submit', event => { event.preventDefault(); save(); });
    $('provider-model-picker').addEventListener('cancel', event => {
      event.preventDefault(); event.stopPropagation(); dismissPicker();
    });
    renderHelp(); renderList(); renderConfig(); renderStatus();
  }
  function visibleRows() {
    if (!draft) return [];
    const query = draft.search.trim().toLocaleLowerCase();
    return draft.rows.filter(r => (!query || `${r.model.name || ''} ${r.model.modelId || ''}`.toLocaleLowerCase().includes(query)) && (!draft.filter || (draft.filter === 'selected' ? r.selected : draft.filter === 'unknown' ? !r.model.kind : r.model.kind === draft.filter)));
  }
  function localSetupIssue({ baseUrl, localOnly }) {
    const localAddress = isLocalProviderAddress(baseUrl);
    if (localAddress && !localOnly) return 'provider-local-only';
    if (!localAddress && localOnly) return 'provider-base-url';
    return '';
  }
  function checkLocalSetup() {
    const issue = localSetupIssue(draft.connection);
    if (!issue) return true;
    draft.error = issue === 'provider-local-only'
      ? '这是本机地址。请先勾选「连接本机供应商（仅此电脑）」，再填写该服务的专用密钥。'
      : '请填入本机 HTTP 地址和端口，例如 http://localhost:3000/v1。使用公网 HTTPS 时请取消勾选本机选项。';
    renderStatus();
    $(issue).focus();
    $(issue).scrollIntoView?.({ block: 'center' });
    return false;
  }
  function renderHelp() {
    if (!draft) return;
    const { protocol, localOnly, apiKey } = draft.connection;
    const info = protocolInfo(protocol), issue = localSetupIssue(draft.connection);
    const pending = issue === 'provider-local-only';
    $('provider-base-help').textContent = pending ? '检测到本机地址。请先确认下方选项，再填密钥。'
      : localOnly ? '只支持 http://localhost:端口 或 http://127.0.0.1:端口，例如 http://localhost:3000/v1。'
      : `${info?.help || '填写协议的基础地址，不要填写完整调用路径。'} 示例：${info?.baseExample || ''}`;
    $('provider-local-scope').className = pending ? 'needs-opt-in' : '';
    $('provider-local-help').textContent = pending
      ? '仅在信任本机服务时勾选。' + (apiKey ? '勾选后将清空刚填的密钥。' : '勾选本身不会发起连接。')
      : localOnly ? '仅用于可信的本机服务。更换地址或切换模式会清空已填密钥。'
        : '仅用于可信的本机 HTTP 服务。公网须用 HTTPS，不支持局域网地址。';
    const canReuse = draft.hasKey && !issue && !needsFreshLocalKey(draft);
    $('provider-key-state').className = 'provider-key-state' + (canReuse ? ' saved' : '');
    $('provider-key-state').textContent = canReuse ? '已保存密钥' : '待配置密钥';
    $('provider-key-required').hidden = canReuse;
    $('provider-key-help').textContent = canReuse ? '输入新密钥并保存即可替换。已保存的密钥不会回显。'
      : draft.hasKey ? '目标已变更，请填写新服务的专用密钥。不会沿用原密钥。'
      : localOnly ? '不要使用公网供应商的密钥。保存时加密存储，之后不会回显。' : '保存时加密存储，之后不会回显。';
    const key = $('provider-form').querySelector('[data-provider-field="apiKey"]');
    if (key) {
      key.required = !canReuse;
      key.placeholder = pending ? '请先勾选「连接本机供应商」' : issue ? '请先填写正确的本机地址'
        : canReuse ? '留空沿用已保存密钥' : localOnly ? '输入本机服务的专用密钥' : '输入供应商提供的 API 密钥';
    }
  }
  const localBase = value => String(value || '').trim().replace(/\/+$/, '');
  function needsFreshLocalKey(session) {
    const original = session.originalProvider;
    if (!original || !session.hasKey) return false;
    const wasLocal = original.localOnly === true, isLocal = session.connection.localOnly === true;
    return wasLocal !== isLocal || wasLocal && localBase(original.baseUrl) !== localBase(session.connection.baseUrl);
  }
  function renderStatus() {
    if (!draft) return;
    $('provider-fetch').disabled = Boolean(draft.picker) || draft.saving;
    $('provider-fetch').textContent = draft.fetching ? '获取中…' : '获取模型';
    $('provider-save').disabled = Boolean(draft.picker) || draft.saving;
    $('provider-save').textContent = draft.saving ? '保存中…' : '保存供应商及模型';
    $('provider-fetch-notice').textContent = draft.notice;
    $('provider-error').hidden = !draft.error;
    $('provider-error').textContent = draft.error;
    const blockKey = Boolean(localSetupIssue(draft.connection));
    for (const control of $('provider-form').querySelectorAll('input, select, button')) {
      if (control.id !== 'provider-fetch' && control.id !== 'provider-save') control.disabled = draft.saving ||
        (control.dataset?.providerField === 'apiKey' && blockKey) ||
        (control.dataset?.modelField === 'selected' && draft.rows.find(r => r.key === control.dataset.modelKey)?.existing);
    }
  }
  function renderList() {
    if (!draft) return;
    const rows = visibleRows();
    const selected = draft.rows.filter(r => r.selected).length;
    const removed = draft.removedModelIds.length;
    $('provider-model-count').textContent = `已选择 ${selected} 个 · 当前 ${rows.length} 个`;
    $('provider-save-summary').textContent = removed
      ? `保存后将移除 ${removed} 个已有模型，保留历史记录。`
      : selected ? `供应商和 ${selected} 个已选模型将一起保存。` : '可只保存供应商，稍后再添加模型。';
    // Keep the list's scroll position and avoid rebuilding every row while typing in the inspector.
    if (draft.activeKey && draft.rows.some(row => row.key === draft.activeKey)) return;
    $('provider-model-list').innerHTML = rows.map(row => {
      const m = row.model, title = esc(m.name || m.modelId || '未命名模型');
      const kind = m.kind === 'chat' ? 'chat' : m.kind === 'image' ? 'image' : 'pending';
      return `<article class="provider-draft-row ${row.selected ? 'selected' : ''}">
        <label class="provider-draft-select">
          <input type="checkbox" data-model-key="${row.key}" data-model-field="selected" ${row.selected ? 'checked' : ''} ${row.existing ? 'disabled' : ''} aria-label="选择 ${title}">
          <span><b>${title}</b>
            <small>${esc(m.modelId || '请填写模型 ID')}</small>
            <small>${esc(label(m.protocol))}${row.existing ? ' · 已添加' : ''}${m.enabled ? '' : ' · 已停用'}${row.suggested ? ' · 建议配置，请核对' : ''}${row.stale ? ' · 来源已失效，请核对' : ''}</small>
          </span>
        </label>
        <span class="model-kind ${kind}">${kind === 'chat' ? '对话' : kind === 'image' ? '生图' : '待确认'}</span>
        <button type="button" class="text-button" data-provider-action="configure" data-model-key="${row.key}" aria-controls="provider-model-config" aria-label="配置 ${title}">配置</button>
        <button type="button" class="text-button danger" data-provider-action="remove" data-model-key="${row.key}" aria-label="${row.existing ? '移除' : '丢弃'} ${title}">${row.existing ? '移除' : '丢弃'}</button>
      </article>`;
    }).join('') || (draft.search || draft.filter
      ? '<div class="provider-model-empty"><b>没有匹配的模型</b><button type="button" class="text-button" data-provider-action="reset-filter">清除搜索与筛选</button></div>'
      : '<div class="provider-model-empty"><b>尚未添加模型</b>填好地址和密钥后获取列表，或用模型 ID 手动添加。</div>');
  }
  function reasoningControl(row) {
    const model = row.model, protocol = protocolInfo(model.protocol);
    const levels = providerReasoningLevels(protocol, model.modelId);
    if (model.kind !== 'chat' || !levels.length) return '';
    const enabled = providerEnabledEfforts(protocol, model);
    return providerEffortChoices(levels, enabled, 'data-model-key="' + row.key + '" data-model-field="reasoningEfforts"') +
      '<label class="form-field"><span>默认思考程度</span>' +
      '<select id="provider-reasoning-default" data-model-key="' + row.key + '" data-model-field="reasoningEffort">' +
      providerReasoningOptions(enabled, model.reasoningEffort) + '</select>' +
      (providerReasoningManual(protocol, model.modelId) ? '<small class="field-help">请按供应商文档选择；不支持的参数可能导致请求失败。</small>' : '') + '</label>';
  }
  function renderConfig() {
    if (!draft) return;
    const row = draft.rows.find(r => r.key === draft.activeKey);
    $('provider-model-browser').hidden = Boolean(row);
    $('provider-model-config').hidden = !row;
    if (!row) { draft.activeKey = ''; $('provider-model-config').innerHTML = ''; return; }
    const m = row.model, image = m.kind === 'image', gemini = m.protocol === 'gemini';
    const attr = field => `data-model-key="${row.key}" data-model-field="${field}"`;
    const input = (field, title, value, extra = '') => `<label class="form-field"><span>${title}</span><input ${attr(field)} value="${esc(value)}" ${extra}></label>`;
    const checkbox = (field, title) => `<label class="checkbox-field"><input type="checkbox" ${attr(field)} ${m[field] ? 'checked' : ''}>${title}</label>`;
    $('provider-model-config').innerHTML = `<section class="provider-model-details" aria-labelledby="provider-config-title">
      <div class="provider-models-heading">
        <h3 id="provider-config-title">配置模型 · ${row.existing ? '已添加' : '新增'}</h3>
        <button type="button" class="text-button" data-provider-action="collapse">返回模型列表</button>
      </div>
      <p class="field-help">修改暂存在草稿中。返回列表可继续配置其他模型，最后统一保存。</p>
      ${row.existing ? '' : `<label class="checkbox-field provider-include"><input type="checkbox" ${attr('selected')} ${row.selected ? 'checked' : ''}>选中此模型，随供应商一起保存</label>`}
      <div class="provider-config-grid">
        ${input('name', '显示名称 *', m.name || '', 'maxlength="80"')}
        ${input('modelId', '实际模型 ID *', m.modelId || '', 'maxlength="200" spellcheck="false"')}
        <label class="form-field"><span>用途 *</span>
          <select ${attr('kind')}><option value="">待确认，请选择</option><option value="chat" ${m.kind === 'chat' ? 'selected' : ''}>文字对话</option><option value="image" ${image ? 'selected' : ''}>图片生成</option></select>
        </label>
        <label class="form-field"><span>调用协议</span><select ${attr('protocol')}>${protocolOptions(m.protocol)}</select></label>
        ${image ? input('sizes', gemini ? '宽高比（逗号分隔）' : '图片尺寸（逗号分隔）', list(m.sizes).join(', '))
          + input('qualities', gemini ? '分辨率（1K、2K、4K）' : '画质（留空使用默认值）', list(m.qualities).join(', '))
          + input('maxImages', '单次最多生成张数', m.maxImages, `type="number" min="1" max="${gemini ? '1' : '10'}" ${gemini ? 'readonly' : ''}`)
          : m.protocol === 'anthropic' ? input('maxOutputTokens', '最大输出 Token 数', m.maxOutputTokens, 'type="number" min="1" step="1"') : ''}
        <div id="provider-reasoning">${reasoningControl(row)}</div>
      </div>
      <div class="provider-model-flags">
        ${image ? checkbox('referenceImages', '支持参考图') : m.kind === 'chat' ? checkbox('vision', '支持图片理解') + checkbox('stream', '启用流式回复') + (m.protocol === 'openai-chat' ? checkbox('streamUsage', '流式返回用量（需供应商支持）') : '') : ''}
        ${checkbox('enabled', '启用该模型')}
      </div>
      <p class="field-help">${m.kind ? '仅配置供应商明确支持的能力。' : '请选择模型用途，再核对支持的能力。'}${image && gemini ? 'Gemini 原生生图每次生成 1 张。' : ''}</p>
    </section>`;
  }
  function input(target) {
    if (!draft || draft.saving) return;
    const field = target.dataset.providerField;
    const picker = draft.picker;
    if (picker) {
      if (field === 'pickerSearch' || field === 'pickerFilter') {
        picker[field === 'pickerSearch' ? 'search' : 'filter'] = target.value;
        renderPicker(); $('provider-picker-list').scrollTop = 0; return;
      }
      if (field === 'pickerChoice') {
        const row = picker.rows.find(r => r.key === target.dataset.modelKey);
        if (row && !row.present) row.selected = target.checked;
        renderPicker(picker.filter === 'selected'); return;
      }
      if (!['baseUrl', 'protocol', 'apiKey', 'localOnly'].includes(field)) return;
    }
    if (field) {
      if (field === 'search' || field === 'filter') { draft[field] = target.value; renderList(); return; }
      if (!['name', 'baseUrl', 'protocol', 'apiKey', 'enabled', 'localOnly'].includes(field)) return;
      const value = target.type === 'checkbox' ? target.checked : target.value;
      if (draft.connection[field] === value) return;
      const oldBase = localBase(draft.connection.baseUrl);
      draft.connection[field] = value;
      const localTargetChanged = field === 'localOnly' || field === 'baseUrl' && draft.connection.localOnly === true && oldBase !== localBase(value);
      const clearedKey = localTargetChanged && Boolean(draft.connection.apiKey);
      if (localTargetChanged) {
        draft.connection.apiKey = '';
        const key = $('provider-form').querySelector('[data-provider-field="apiKey"]');
        if (key) key.value = '';
      }
      if (['baseUrl', 'protocol', 'apiKey', 'localOnly'].includes(field)) {
        draft.error = '';
        if (draft.picker) dismissPicker();
        draft.revision++; draft.fetching = false; draft.credentialTargetConfirmed = '';
        const hadResults = draft.rows.some(r => r.discovered);
        draft.rows = draft.rows.filter(r => !r.discovered || r.existing || r.selected);
        for (const row of draft.rows) if (row.discovered) row.stale = true;
        draft.notice = (clearedKey ? '连接模式或本机目标已变更，已清空刚填的密钥。' : '') +
          (hadResults ? '连接已修改，旧获取结果已失效。已选模型保留，请重新获取并核对。' : '');
        renderHelp(); renderList(); renderConfig(); renderStatus();
        if (field === 'localOnly' && value && !localSetupIssue(draft.connection)) {
          $('provider-form').querySelector('[data-provider-field="apiKey"]')?.scrollIntoView?.({ block: 'nearest' });
        }
      }
      return;
    }
    const row = draft.rows.find(r => r.key === target.dataset.modelKey), modelField = target.dataset.modelField;
    if (!row || !modelField) return;
    if (modelField === 'selected') {
      if (!row.existing) row.selected = target.checked;
      renderList();
      if (!draft.activeKey) {
        const choice = $('provider-model-list').querySelector(`[data-model-key="${row.key}"][data-model-field="selected"]`);
        (choice || $('provider-model-search')).focus();
      }
      return;
    }
    if (modelField === 'reasoningEfforts') {
      const m = row.model, info = protocolInfo(m.protocol);
      const levels = providerReasoningLevels(info, m.modelId);
      if (row.key !== draft.activeKey || m.kind !== 'chat' || !levels.includes(target.value)) return;
      const enabled = providerEnabledEfforts(info, m);
      m.reasoningEfforts = levels.filter(level => level === target.value ? target.checked : enabled.includes(level));
      if (!m.reasoningEfforts.includes(m.reasoningEffort)) m.reasoningEffort = '';
      // Replace only the options: the checkbox keeps native focus and keyboard behavior.
      $('provider-reasoning-default').innerHTML = providerReasoningOptions(m.reasoningEfforts, m.reasoningEffort);
      return;
    }
    if (modelField === 'reasoningEffort' && target.value && !providerEnabledEfforts(protocolInfo(row.model.protocol), row.model).includes(target.value)) return;
    const allowed = ['name', 'modelId', 'kind', 'protocol', 'sizes', 'qualities', 'maxImages', 'reasoningEffort', 'maxOutputTokens', 'vision', 'stream', 'streamUsage', 'referenceImages', 'enabled'];
    if (!allowed.includes(modelField)) return;
    const nextValue = target.type === 'checkbox' ? target.checked : target.value;
    if (row.model[modelField] === nextValue) return;
    row.model[modelField] = nextValue;
    if (['modelId', 'protocol', 'kind'].includes(modelField)) {
      const m = row.model;
      if (modelField === 'kind' && m.kind && !protocolInfo(m.protocol)?.kinds.includes(m.kind)) m.protocol = m.kind === 'image' ? 'openai-images' : 'openai-chat';
      if (modelField === 'protocol' && m.kind && !protocolInfo(m.protocol)?.kinds.includes(m.kind)) m.kind = protocolInfo(m.protocol)?.kinds[0] || '';
      m.reasoningEffort = '';
      // Match the checked boxes even when a user retypes the previous ID:
      // omitting the set on a same-ID save would silently revive old restrictions.
      const levels = m.kind === 'chat' ? providerReasoningLevels(protocolInfo(m.protocol), m.modelId) : [];
      if (levels.length) m.reasoningEfforts = [...levels];
      else delete m.reasoningEfforts;
      if (modelField === 'modelId') {
        if (row.key === draft.activeKey) $('provider-reasoning').innerHTML = reasoningControl(row);
      } else {
        if (m.kind === 'image') Object.assign(m, imageDefaults(m.protocol));
        if (m.protocol === 'anthropic') m.maxOutputTokens ||= 4096;
        renderConfig();
        $('provider-model-config').querySelector(`[data-model-field="${modelField}"]`)?.focus();
      }
    }
    renderList();
  }
  // The catalog is disposable. Neither search, selection nor cancellation
  // mutates a configured model. Apply only changes the outer draft.
  function pickerRows() {
    const { rows, search, filter } = draft.picker, term = search.trim().toLocaleLowerCase();
    return rows.filter(row => (!term || (row.model.name + ' ' + row.model.modelId).toLocaleLowerCase().includes(term)) &&
      (!filter || (filter === 'selected' ? row.selected : (row.model.kind || 'unknown') === filter)));
  }
  function renderPicker(redraw = true) {
    const { rows, truncated } = draft.picker, visible = pickerRows(), count = rows.filter(r => r.selected).length;
    $('provider-picker-count').textContent = draft.fetching ? '正在获取…' :
      '显示 ' + visible.length + ' / ' + rows.length + ' · 本次已选 ' + count + (truncated ? ' · 结果已截断' : '');
    $('provider-picker-all').disabled = !visible.some(r => !r.present && !r.selected);
    $('provider-picker-clear').disabled = !visible.some(r => r.selected);
    $('provider-picker-apply').disabled = !count || draft.fetching;
    if (!redraw) return;
    const list = $('provider-picker-list');
    list.innerHTML = visible.map(row => {
      const m = row.model, title = esc(m.name || m.modelId), kind = m.kind === 'chat' ? '对话' : m.kind === 'image' ? '生图' : '待确认';
      return '<label class="provider-picker-row">' +
        '<input type="checkbox" data-provider-field="pickerChoice" data-model-key="' + row.key + '"' +
        (row.selected || row.present ? ' checked' : '') + (row.present ? ' disabled' : '') + '>' +
        '<span><b>' + title + '</b><small>' + (m.modelId === m.name ? '' : esc(m.modelId) + ' · ') + esc(label(m.protocol)) + (row.rematchKey ? ' · ' + kind + ' · 保留原配置' : '') + '</small></span>' +
        '<span class="model-kind">' + (row.present ? '已在列表' : row.rematchKey ? '重新匹配' : kind) + '</span></label>';
    }).join('') || '<p class="provider-model-empty">' + (draft.fetching ? '正在获取模型列表…' :
      rows.length ? '没有匹配的模型，请调整搜索或筛选。' : '未获取到可选模型，可返回手动添加。') + '</p>';
  }
  function dismissPicker() {
    if (!draft?.picker) return;
    draft.picker = null;
    draft.revision++;
    draft.fetching = false;
    $('provider-model-picker').close();
    $('provider-picker-list').innerHTML = '';
    renderStatus(); $('provider-fetch').focus();
  }
  function pickerAction(action) {
    if (action === 'picker-cancel') return dismissPicker();
    if (draft.fetching) return;
    if (action === 'picker-all' || action === 'picker-clear') {
      for (const row of pickerRows()) if (!row.present) row.selected = action === 'picker-all';
      renderPicker(); return;
    }
    if (action !== 'picker-apply') return;
    const selected = draft.picker.rows.filter(row => row.selected && !row.present);
    if (!selected.length) return;
    const additions = selected.filter(row => !row.rematchKey);
    const rematched = new Set(selected.map(row => row.rematchKey).filter(Boolean));
    for (const row of draft.rows) {
      if (!rematched.has(row.key)) continue;
      row.stale = false;
      row.selected = true;
    }
    draft.rows.push(...additions);
    draft.notice = (additions.length ? '已添加 ' + additions.length + ' 个模型到草稿。' : '') +
      (rematched.size ? '已重新匹配 ' + rematched.size + ' 个模型，保留原配置。仅核对目录，未验证密钥或模型调用能力。' : '请核对用途和能力后保存。');
    draft.search = $('provider-model-search').value = '';
    draft.filter = $('provider-model-filter').value = '';
    dismissPicker(); renderList();
    $('provider-model-list').querySelector('[data-model-key="' + (selected[0].rematchKey || selected[0].key) + '"]')?.scrollIntoView({ block: 'nearest' });
  }
  function catalogRows(session, models) {
    // The same Gemini ID can legitimately have separate text and image bindings.
    const scope = m => JSON.stringify([m.modelId.trim(), m.protocol]);
    const present = new Map();
    for (const row of session.rows) {
      const key = scope(row.model);
      if (!present.has(key)) present.set(key, []);
      present.get(key).push(row);
    }
    const seen = new Set(), rows = [];
    for (const candidate of models) {
      const remote = typeof candidate === 'string' ? { modelId: candidate } : candidate;
      if (!remote || typeof remote.modelId !== 'string' || !remote.modelId.trim()) continue;
      const protocol = remote.protocol || session.connection.protocol;
      const kind = ['chat', 'image'].includes(remote.kind) ? remote.kind : '';
      const model = fields({ modelId: remote.modelId.trim(), name: remote.name || remote.modelId, kind, protocol, ...(kind === 'image' ? imageDefaults(protocol) : {}) });
      const key = JSON.stringify([model.modelId, protocol, kind]);
      if (seen.has(key)) continue;
      seen.add(key);
      const matches = (present.get(scope(model)) || []).filter(r => !kind || !r.model.kind || r.model.kind === kind);
      // Unknown uses block duplicates, but cannot certify a different binding.
      const match = matches.length === 1 && matches[0].stale && matches[0].model.kind === kind ? matches[0] : null;
      rows.push({ key: rowKey(), model, selected: false, existing: false, present: Boolean(matches.length && !match),
        rematchKey: match?.key, discovered: true, suggested: remote.suggested === true });
    }
    return rows;
  }
  async function fetchModels() {
    if (!draft || draft.picker || draft.saving || !checkLocalSetup()) return;
    const session = draft, revision = ++session.revision;
    const current = () => draft === session && session.revision === revision;
    session.error = ''; session.notice = '';
    const { id, baseUrl, protocol, apiKey, localOnly } = session.connection;
    if (!baseUrl.trim() || (!apiKey && (!session.hasKey || needsFreshLocalKey(session)))) { session.error = '请先填写 API 基础地址和当前服务的密钥。'; renderStatus(); return; }
    const payload = { ...(id ? { id } : {}), baseUrl: baseUrl.trim(), protocol, ...(localOnly !== undefined ? { localOnly } : {}), ...(apiKey ? { apiKey } : {}) };
    session.picker = { search: '', filter: '', rows: [] };
    $('provider-picker-search').value = $('provider-picker-filter').value = '';
    session.fetching = true; renderStatus();
    try {
      renderPicker(); $('provider-model-picker').showModal();
      let result;
      try { result = await api('provider.models', payload); }
      catch (error) {
        if (!current()) return;
        if (error.code !== 'CREDENTIAL_TARGET_CONFIRMATION_REQUIRED') throw error;
        const origin = new URL(payload.baseUrl).origin;
        const confirmed = await confirmAction('确认密钥发送目标', `将使用已保存的密钥连接 ${origin}。此站点与原配置不同，请确认这是你信任的供应商。`, '确认并获取');
        if (!current()) return;
        if (!confirmed) return dismissPicker();
        session.credentialTargetConfirmed = origin;
        result = await api('provider.models', { ...payload, credentialTargetConfirmed: origin });
      }
      if (!current()) return;
      if (!Array.isArray(result?.models)) throw Error('模型列表格式无法识别，仍可手动添加模型。');
      session.picker.rows = catalogRows(session, result.models);
      session.picker.truncated = Boolean(result.truncated);
      session.fetching = false;
      renderPicker();
    } catch (error) {
      if (!current()) return;
      session.error = error.message || '获取失败，请重试或手动添加。';
      dismissPicker();
    } finally { if (current()) renderStatus(); }
  }
  function payloadModel(row) {
    const m = row.model;
    if (!['chat', 'image'].includes(m.kind)) throw Error(`“${m.name || m.modelId || '未命名模型'}”用途待确认，请先配置用途。`);
    if (!m.name?.trim() || !m.modelId?.trim()) throw Error('请为所选模型填写显示名称和实际模型 ID。');
    if (!protocolInfo(m.protocol)?.kinds.includes(m.kind)) throw Error('模型协议不支持所选用途，请调整配置。');
    const image = m.kind === 'image';
    return { ...(m.id ? { id: m.id } : {}), ...(draft.connection.id ? { providerId: draft.connection.id } : {}), name: m.name.trim(), modelId: m.modelId.trim(), protocol: m.protocol, kind: m.kind,
      enabled: m.enabled !== false, vision: !image && Boolean(m.vision), stream: !image && Boolean(m.stream), streamUsage: !image && m.protocol === 'openai-chat' && Boolean(m.streamUsage),
      ...(!image && m.reasoningEffort !== undefined ? { reasoningEffort: m.reasoningEffort } : {}),
      ...(!image && Array.isArray(m.reasoningEfforts) ? { reasoningEfforts: providerEnabledEfforts(protocolInfo(m.protocol), m) } : {}),
      referenceImages: image && Boolean(m.referenceImages), sizes: image ? list(m.sizes) : [], qualities: image ? list(m.qualities) : [], maxImages: image ? (m.protocol === 'gemini' ? 1 : Number(m.maxImages)) : 1,
      ...(m.protocol === 'anthropic' ? { maxOutputTokens: Number(m.maxOutputTokens) || 4096 } : {}) };
  }
  async function save() {
    if (!draft || draft.picker || draft.saving || !checkLocalSetup()) return;
    const session = draft;
    session.error = '';
    try {
      if (!session.connection.name.trim() || !session.connection.baseUrl.trim() || ((!session.hasKey || needsFreshLocalKey(session)) && !session.connection.apiKey)) throw Error('请填写供应商名称、API 基础地址和当前服务的密钥。');
      const { apiKey, ...connection } = session.connection;
      const payload = { ...connection, name: connection.name.trim(), baseUrl: connection.baseUrl.trim(), ...(apiKey ? { apiKey } : {}), models: session.rows.filter(r => r.selected).map(payloadModel), removedModelIds: [...session.removedModelIds] };
      if (session.credentialTargetConfirmed) payload.credentialTargetConfirmed = session.credentialTargetConfirmed;
      session.saving = true; renderStatus();
      const staleCount = session.rows.filter(row => row.selected && row.stale).length;
      if (staleCount) {
        const keep = await confirmAction('保留未匹配的模型？', `有 ${staleCount} 个已选模型来自旧连接。可取消后重新获取并匹配，或将它们作为手动配置保存。新连接是否支持这些模型尚未验证。`, '作为手动配置保存');
        if (draft !== session) return;
        if (!keep) { session.saving = false; renderStatus(); return; }
      }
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
    if (draft.picker) return pickerAction(action);
    if (action === 'fetch') return fetchModels();
    if (action === 'save') return save();
    if (action === 'reset-filter') {
      draft.search = $('provider-model-search').value = '';
      draft.filter = $('provider-model-filter').value = '';
      renderList(); $('provider-model-search').focus(); return;
    }
    if (action === 'manual' || action === 'configure') {
      if (action === 'manual') {
        const row = { key: rowKey(), model: fields({ name: '', modelId: '', kind: '' }), selected: true, existing: false };
        draft.rows.push(row); modelKey = row.key;
      }
      draft.activeKey = modelKey;
      renderConfig(); renderList();
      $('provider-model-config').scrollIntoView?.({ block: 'nearest' });
      $('provider-model-config').querySelector('[data-model-field="name"]')?.focus();
      return;
    }
    if (action === 'collapse') {
      const key = draft.activeKey;
      draft.activeKey = ''; renderConfig(); renderList();
      const button = $('provider-model-list').querySelector(`[data-provider-action="configure"][data-model-key="${key}"]`);
      (button || $('provider-model-search')).focus();
      return;
    }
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
