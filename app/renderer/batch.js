'use strict';

// Plain-JS feature boundary: IPC and shared presentation helpers are injected.
// Drafts, picker capabilities and uncertain submission IDs stay in session memory.
function createBatchUI({ $, data, ui, api, refresh, showView, escapeHtml: e, toast, confirmAction, renderTask, safeAssetUrl, formatTime }) {
  const state = { projectId: null, batchId: null, switching: false, tab: 'plan', versionId: null, archived: false, drafts: new Map(), createIds: new Map(), pending: new Map(), deleted: new Map(), notice: '' };
  const removedVersions = new Map(), removedBatches = new Map();
  let renderedProjectId = null;
  const projects = () => data.projects || [];
  const rootProject = () => projects().find(p => p.id === state.projectId);
  const visibleBatches = p => (p?.materialBatches || []).filter(b => !b.deletedAt);
  const project = () => {
    const p = rootProject(); if (!p?.materialBatches?.length) return p;
    const batches = visibleBatches(p), b = batches.find(b => b.id === state.batchId) || batches.find(b => b.id === p.activeBatchId) || batches[0];
    if (!b) return null;
    return { ...p, ...b, id: p.id, name: p.name, materialBatchId: b.id, batchName: b.name };
  };
  const scope = (p = project()) => p?.materialBatchId ? { materialBatchId: p.materialBatchId } : {};
  const draftKey = () => project()?.materialBatchId ? state.projectId + ':' + project().materialBatchId : state.projectId;
  const sameBatch = row => !project()?.materialBatches?.length || (row.materialBatchId || rootProject().materialBatches[0].id) === project().materialBatchId;
  function patchProject(p, patch) {
    const root = projects().find(row => row.id === p.id); if (!root) return;
    const b = root.materialBatches?.find(b => b.id === p.materialBatchId);
    if (b) Object.assign(b, patch);
    if (!b || root.activeBatchId === b.id) Object.assign(root, patch);
    Object.assign(p, patch);
  }
  const versions = () => (data.planVersions || []).filter(v => !v.deletedAt && !removedVersions.has(v.id) && v.projectId === state.projectId && sameBatch(v)).sort((a, b) => b.version - a.version);
  const runs = () => (data.batchRuns || []).filter(r => r.projectId === state.projectId && sameBatch(r)).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const models = kind => data.models.filter(m => m.kind === kind && m.enabled && data.providers.some(p => p.id === m.providerId && p.enabled));
  const version = () => versions().find(v => v.id === state.versionId) || versions().find(v => v.id === project()?.draftVersionId) || versions()[0];
  const active = task => ['queued', 'running'].includes(task.status);
  const locked = () => runs().some(r => ['running', 'pausing'].includes(r.status));
  const taskBusy = () => data.tasks.some(t => t.conversationId === project()?.conversationId && sameBatch(t) && active(t) && t.purpose !== 'batch');
  const projectActive = p => data.tasks.some(t => (t.projectId === p.id || t.conversationId === p.conversationId) && active(t)) || (data.batchRuns || []).some(r => r.projectId === p.id && ['running', 'pausing'].includes(r.status));
  const maintenance = () => Boolean(ui.dataOperation || data.settings.maintenance);
  const clone = value => JSON.parse(JSON.stringify(value));
  const button = (action, label, disabled = false, extra = '', primary = false) => `<button type="button" class="button ${primary ? 'primary' : 'small'}" data-batch-action="${action}" ${extra} ${disabled ? 'disabled' : ''}>${label}</button>`;
  const field = (label, key, value, options = '') => `<label class="batch-field"><span>${label}</span><input data-batch-field="${key}" value="${e(value)}" ${options}></label>`;
  const area = (label, key, value, options = '') => `<label class="batch-field"><span>${label}</span><textarea rows="3" data-batch-field="${key}" ${options}>${e(value)}</textarea></label>`;
  const options = (rows, selected, label = r => r.name) => rows.map(row => `<option value="${e(row.id)}" ${row.id === selected ? 'selected' : ''}>${e(label(row))}</option>`).join('');
  const modelOptions = (kind, selected) => '<option value="">请选择模型</option>' + options(models(kind), selected, m => `${m.name} · ${data.providers.find(p => p.id === m.providerId)?.name || ''}`);
  function current() {
    const p = project(); if (!p) return null;
    if (!state.drafts.has(draftKey())) {
      const confirmed = versions().find(v => v.id === p.confirmedVersionId);
      state.drafts.set(draftKey(), { summary: p.summary || '', expectedCount: p.expectedCount ?? '', references: [...(p.referenceAssetIds || [])], chatPrompt: '', attachmentMode: 'new', selectionChoices: new Map(), materialSearch: '', materialGroup: '', materialOnlySelected: false, mobileResults: false, attachments: [], documentIds: [], chatModel: models('chat').find(m => m.vision)?.id || models('chat')[0]?.id || '', sidebarOpen: true, sidebar: p.draftVersionId || p.confirmedVersionId ? 'document' : 'materials', seenVersionId: p.draftVersionId || p.confirmedVersionId || null, seenMaterialsRevision: p.materialsRevision || 0, materialSelected: new Set((p.materials || []).filter(m => m.selected !== false).map(m => m.id)), materialsDirty: false, imageModel: confirmed?.confirmedModelBindingId || '', runVersionId: confirmed?.id || '', quality: '', batchSize: 4, mode: 'batch', directory: '', authorizationId: '', documents: new Map(), requests: new Map(), runGrants: new Map(), selected: new Set(), force: new Set(), links: {}, prepared: null, runId: null, busy: false, notice: '', summaryDirty: false, candidateText: null });
    }
    return state.drafts.get(draftKey());
  }
  const selectedRun = () => runs().find(r => r.id === current()?.runId) || runs()[0];
  const runGrant = (run, d = current()) => d?.runGrants.get(run?.id);
  const runGrantPayload = (run, d = current()) => { const grant = runGrant(run, d); return grant ? { outputDirectory: grant.directory, outputAuthorizationId: grant.authorizationId } : {}; };
  const documentDraft = () => {
    const d = current(), v = version(); if (!d || !v) return null;
    if (!d.documents.has(v.id)) d.documents.set(v.id, { commonRequirements: v.commonRequirements, items: clone(v.items), dirty: false });
    return d.documents.get(v.id);
  };
  function remember(table, row) {
    if (!row?.id) return;
    data[table] = [...(data[table] || []).filter(r => r.id !== row.id), row];
    state.pending.set(`${table}:${row.id}`, { table, row });
  }
  function purgeDeleted() {
    for (const [id, removed] of state.deleted) {
      const belongs = (table, row) => (table === 'projects' && row.id === id) || row.projectId === id || row.conversationId === removed.conversationId || (table === 'conversations' && row.id === removed.conversationId) || removed.taskIds.has(row.taskId) || (table === 'tasks' && removed.taskIds.has(row.id)) || removed.runIds.has(row.runId) || (table === 'batchRuns' && removed.runIds.has(row.id));
      for (const table of ['projects', 'conversations', 'messages', 'tasks', 'planVersions', 'batchRuns', 'batchOutputs']) data[table] = (data[table] || []).filter(row => !belongs(table, row));
      for (const [key, entry] of state.pending) if (belongs(entry.table, entry.row)) state.pending.delete(key);
      for (const [key, task] of ui.acceptedTasks) if (belongs('tasks', task)) ui.acceptedTasks.delete(key);
      for (const taskId of removed.taskIds) { ui.streams?.delete(taskId); ui.cancellingTaskIds?.delete(taskId); }
      if (ui.conversationId === removed.conversationId) ui.conversationId = null;
      if (ui.galleryProjectId === id) ui.galleryProjectId = null;
    }
  }
  // Deletion acknowledgements outrank late refreshes and locally remembered rows.
  function pruneHistory() {
    for (const p of projects()) {
      for (const b of p.materialBatches || []) {
        const key = p.id + ':' + b.id;
        if (b.deletedAt) removedBatches.set(key, b.deletedAt);
        if (removedBatches.has(key)) b.deletedAt = removedBatches.get(key);
      }
      if (p.materialBatches?.find(b => b.id === p.activeBatchId)?.deletedAt) {
        const next = visibleBatches(p)[0];
        if (next) { const { id, name } = p; Object.assign(p, next, { id, name, activeBatchId: next.id }); }
      }
    }
    for (const v of data.planVersions || []) {
      if (v.deletedAt) removedVersions.set(v.id, v.deletedAt);
      if (removedVersions.has(v.id)) v.deletedAt = removedVersions.get(v.id);
    }
    for (const [key, { table, row }] of state.pending) {
      if ((table === 'planVersions' && (removedVersions.has(row.id) || row.deletedAt)) || removedBatches.has(row.projectId + ':' + row.materialBatchId)) state.pending.delete(key);
    }
    for (const [key, d] of state.drafts) {
      if (removedBatches.has(key)) { state.drafts.delete(key); continue; }
      for (const id of d.documents.keys()) if (removedVersions.has(id)) d.documents.delete(id);
      if (removedVersions.has(d.versionId)) d.versionId = null;
      if (removedVersions.has(d.runVersionId)) { d.runVersionId = ''; d.prepared = null; }
    }
    if (removedBatches.has(state.projectId + ':' + state.batchId)) {
      state.batchId = rootProject()?.activeBatchId || visibleBatches(rootProject())[0]?.id || null;
      state.versionId = null;
    }
    if (removedVersions.has(state.versionId)) state.versionId = null;
  }
  function reconcile({ snapshot = true } = {}) {
    purgeDeleted(); pruneHistory();
    for (const [key, { table, row }] of state.pending) {
      const found = (data[table] || []).find(r => r.id === row.id);
      if (!found) data[table].push(row);
      else if (row.updatedAt && (!found.updatedAt || found.updatedAt < row.updatedAt)) data[table] = data[table].map(r => r.id === row.id ? row : r);
      // Local reconciliation sees remembered rows too; only a fresh snapshot can acknowledge them.
      else if (snapshot) state.pending.delete(key);
    }
    pruneHistory();
    for (const d of state.drafts.values()) {
      for (const request of d.requests.values()) {
        const rows = data[request.table] || [];
        const row = rows.find(r => r.requestId === request.requestId) || rows.find(r => r.id === request.accepted);
        if (!row) continue;
        if (!request.accepted) {
          request.accepted = row.id;
          request.recovered = true;
          d.notice = '已按请求标识找回已受理记录；请核对原结果，未新增请求。';
          if (request.table === 'batchRuns') d.runId = row.id;
          if (request.draftAttachments) clearAcceptedChat(d, request);
          clearAcceptedRetry(d, request);
        }
        request.finished = !['queued', 'running', 'pausing', 'paused'].includes(row.status);
        if (request.followNewBatch && row.materialBatchId && current() === d && rootProject()?.materialBatches?.some(b => b.id === row.materialBatchId)) {
          request.followNewBatch = false; state.batchId = row.materialBatchId;
          state.versionId = current().versionId || project().draftVersionId || project().confirmedVersionId;
        }
      }
    }
  }
  function notice(message, d = current()) {
    if (d) d.notice = message; else state.notice = message;
    if (d === current()) { $('batch-notice').textContent = message; toast(message); }
  }
  async function sync(message, d = current()) {
    if (message) notice(message, d);
    try { await refresh(); } catch { notice(`${message || '操作已受理'}；记录刷新失败，请刷新核对，勿重复提交。`, d); }
  }
  async function create(sourceConversationId) {
    const key = sourceConversationId ? `${sourceConversationId}:${JSON.stringify(data.messages.filter(m => m.conversationId === sourceConversationId).map(m => [m.role, m.content]))}` : 'new';
    if (!state.createIds.has(key)) state.createIds.set(key, crypto.randomUUID());
    try {
      const p = await api('project.create', { requestId: state.createIds.get(key), ...(sourceConversationId ? { sourceConversationId } : {}) });
      remember('projects', p); if (!sourceConversationId) state.createIds.delete(key);
      await open(p.id); await sync('创作项目已建立，来源快照独立保存。');
    } catch (error) { notice(`创建结果未确认：${error.message}；重试沿用同一请求标识。`); }
  }
  function cancelPendingBatchFollow() {
    for (const d of state.drafts.values()) for (const request of d.requests.values()) request.followNewBatch = false;
  }
  async function open(id) {
    const p = projects().find(p => p.id === id); if (!p) return;
    cancelPendingBatchFollow();
    state.projectId = id; state.batchId = p.activeBatchId || null;
    const d = current(), scoped = project();
    state.tab = (d.tab || p.lastTab) === 'run' ? 'run' : 'plan';
    state.versionId = d.versionId || scoped.draftVersionId || scoped.confirmedVersionId;
    current(); showView('batch'); render();
  }
  async function saveSummary(p = project(), d = current()) {
    const updated = await api('project.update', { id: p.id, ...scope(p), summary: d.summary, referenceAssetIds: d.references });
    remember('projects', updated); d.summaryDirty = false;
  }
  function planFingerprint(payload) {
    const p = project();
    // Match the core's requirement history: only completed ordinary discussion.
    // A plan's own request/reply and streaming progress are not a new user intent.
    const discussions = new Set(data.tasks.filter(t => t.conversationId === p.conversationId && sameBatch(t) && t.status === 'succeeded' && t.snapshot?.kind === 'chat' && (t.purpose === 'planning-chat' || !t.purpose)).map(t => t.id));
    return JSON.stringify({ payload, materialsRevision: p.materialsRevision || 0, summary: p.summary, expectedCount: p.expectedCount, referenceAssetIds: p.referenceAssetIds, messages: data.messages.filter(m => discussions.has(m.taskId)).map(m => [m.role, m.content]) });
  }
  async function submit(method, payload, key, table, newIntent = false) {
    const d = current();
    reconcile({ snapshot: false });
    const fingerprint = key === 'plan' ? planFingerprint(payload) : JSON.stringify(payload);
    let request = d.requests.get(key);
    if (request?.accepted && !request.finished) { notice('请求已受理，可能产生费用，请勿重复发送；请刷新任务记录。'); return null; }
    if ((key === 'plan' || request?.recovered) && request?.accepted && request.fingerprint === fingerprint && !newIntent) {
      notice(key === 'plan' ? '已找回本次生成记录，请核对原结果；如需再次生成，请选择“重新生成文档”并确认费用。' : '已找回原请求记录，未新增请求；请核对原结果，修改需求后可提交新意图。'); return null;
    }
    if (request?.accepted && key.startsWith('retry:')) { notice('本次重新发送已受理，请核对结果，勿重复发送。', d); return null; }
    if (!request || request.fingerprint !== fingerprint || request.finished || newIntent) {
      request = { fingerprint, requestId: crypto.randomUUID(), table, ...(key === 'chat' ? { followNewBatch: payload.attachmentMode === 'new' && d.attachments.length > 0, draftPrompt: d.chatPrompt, draftAttachments: [...d.attachments], draftDocumentIds: [...d.documentIds] } : key.startsWith('retry:') ? { retryDraft: d.retry, retryKey: d.retry.key, retrySnapshot: retryFingerprint(d.retry) } : {}) }; d.requests.set(key, request);
    }
    try {
      const row = await api(method, { ...payload, requestId: request.requestId });
      if (!row?.id) throw new Error('未收到有效受理记录');
      request.accepted = row.id; remember(table, row);
      if (table === 'tasks') ui.acceptedTasks.set(row.id, row);
      else { d.runId = row.id; if (key === 'start' && d.authorizationId) d.runGrants.set(row.id, { directory: d.directory, authorizationId: d.authorizationId }); }
      if (key === 'chat') clearAcceptedChat(d, request);
      clearAcceptedRetry(d, request);
      await sync('请求已受理，正在整理你的需求。', d); return row;
    } catch (error) {
      const message = request.accepted ? '已确认受理，请核对聊天结果，勿重复发送。'
        : error.code === 'PROJECT_CONTEXT_LIMIT' ? `未提交：${error.message} 本次未发送给模型，草稿已保留，可继续编辑。`
          : `提交结果未确认：${error.message}。草稿已保留，未改内容时重试会核对原请求。`;
      notice(message, d); return null;
    }
  }
  const retryFingerprint = r => JSON.stringify([r.prompt, r.modelId, r.attachments, r.documentIds]);
  function clearAcceptedRetry(d, request) {
    const r = request.retryDraft;
    if (!r || r.key !== request.retryKey) return;
    if (retryFingerprint(r) === request.retrySnapshot) { if (d.retry === r) d.retry = null; }
    else r.key = 'retry:' + crypto.randomUUID(); // Later unsent edits are a distinct explicit attempt.
  }
  function clearAcceptedChat(d, request) {
    if (d.chatPrompt === request.draftPrompt && JSON.stringify(d.attachments) === JSON.stringify(request.draftAttachments) && JSON.stringify(d.documentIds) === JSON.stringify(request.draftDocumentIds)) {
      d.chatPrompt = ''; d.attachments = []; d.documentIds = []; d.attachmentMode = 'new';
    }
  }
  const materialsReady = () => {
    const p = project(), d = current();
    return Boolean(p?.materials?.length && d.materialSelected.size && !d.materialsDirty);
  };
  // Mirror core/planning-chat.cjs documentCommand: questions and negations remain discussion.
  const requestsDocument = prompt => /^(?:(?:请你|你帮我|帮我|给我|请|现在|直接)\s*)*(?:(?:根据|依据)(?:以上|上述|当前|这些)(?:需求|讨论|内容|素材清单)\s*)?(?:生成|整理|输出|编写|写出)\s*(?:一份\s*)?(?:可(?:供)?审阅的\s*)?(?:图片指令文档|生图指令文档|提示词文档|指令文档|图片指令|生图指令|文档)\s*(?:吧|把|谢谢|好吗)?[。.!！]?$/.test(prompt.trim());
  const canSend = () => {
    const d = current(), m = models('chat').find(m => m.id === d?.chatModel);
    return Boolean(d && !d.busy && !taskBusy() && !project().archived && m && (d.chatPrompt.trim() || d.attachments.length || d.documentIds.length) && (!d.attachments.length || m.vision));
  };
  const canGenerate = () => Boolean(current()?.materialSelected.size && !current().busy && !taskBusy() && !locked() && !project().archived && models('chat').some(m => m.id === current().chatModel));
  async function persistMaterials(p, d) {
    if (!d.materialsDirty) return;
    const updated = await api('project.materials.update', { projectId: p.id, ...scope(p), revision: d.seenMaterialsRevision, selectedIds: [...d.materialSelected] });
    remember('projects', updated); const saved = updated.materialBatches?.find(b => b.id === p.materialBatchId) || updated;
    d.materialsDirty = false; d.seenMaterialsRevision = saved.materialsRevision || 0;
    d.materialSelected = new Set((saved.materials || []).filter(m => m.selected !== false).map(m => m.id));
  }
  function materialIssue(v, d = current()) {
    if (d.materialsDirty) return '素材选择尚未保存，请先保存选择';
    if (!d.materialSelected.size && !(v && v.materialsRevision == null && !(project().materials || []).length)) return '请至少选择一项素材';
    if (v?.materialsRevision != null && v.materialsRevision !== (project().materialsRevision || 0)) return '这是历史清单对应的文档，请从当前清单新建或生成文档';
    return '';
  }
  function handoffIssue(v, d = current()) {
    const issue = materialIssue(v, d); if (issue) return issue;
    if (d.documents.get(v?.id)?.dirty) return '修改尚未保存，请先保存文档，再送入批量生成。';
    return validation(v, d.imageModel).join(' ');
  }
  function syncResults() {
    const p = project(), d = current(), revision = p.materialsRevision || 0, latest = p.draftVersionId || p.confirmedVersionId || null;
    if (d.seenMaterialsRevision !== revision) {
      d.seenMaterialsRevision = revision; d.materialSelected = new Set((p.materials || []).filter(m => m.selected !== false).map(m => m.id));
      d.materialsDirty = false; d.sidebarOpen = true; d.sidebar = 'materials';
    }
    if (d.seenVersionId !== latest) {
      d.seenVersionId = latest;
      if (latest) { state.versionId = latest; d.versionId = latest; d.sidebarOpen = true; d.sidebar = 'document'; }
    }
  }
  function preparePayload() {
    const d = current();
    return { projectId: state.projectId, ...scope(), versionId: d.runVersionId || project()?.confirmedVersionId, modelBindingId: d.imageModel, quality: d.quality || undefined, batchSize: Number(d.batchSize), mode: d.mode, ...(d.directory && d.authorizationId ? { outputDirectory: d.directory, outputAuthorizationId: d.authorizationId } : {}) };
  }
  function latestOutput(run, item) {
    const outputs = (data.batchOutputs || []).filter(o => o.runId === run.id && o.itemId === item.itemId);
    if (item.outputId) return outputs.find(o => o.id === item.outputId && (!item.attemptId || o.attemptId === item.attemptId));
    if (item.attemptId) return outputs.find(o => o.attemptId === item.attemptId);
    return outputs.slice(-1)[0]; // Older records lack attempt links.
  }
  function itemStatus(run, item) {
    const output = latestOutput(run, item);
    let generationStatus = output?.generationStatus || item.generationStatus || item.status || 'queued';
    const taskId = item.taskId || output?.taskId;
    const task = data.tasks.find(t => t.id === taskId && (!t.attemptId || !item.attemptId || t.attemptId === item.attemptId));
    // The executor advances tasks before batch settlement advances outputs.
    // Settled output/resolution (including reuse) remains authoritative.
    if (task && ['pending', 'queued', 'running'].includes(generationStatus)) generationStatus = task.status;
    return { ...item, ...output, generationStatus, saveStatus: output?.saveStatus || item.saveStatus || 'pending' };
  }
  function blockedRun(run) {
    if (!run) return true;
    return (run.items || []).some(item => { const s = itemStatus(run, item); return (['failed', 'uncertain'].includes(s.generationStatus) && !s.resolution && !s.skipped) || s.saveStatus === 'failed'; });
  }
  function validation(v, modelId) {
    const issue = materialIssue(v); if (issue) return [issue];
    if (!v) return ['请先生成并应用图片指令文档。'];
    const errors = [], m = models('image').find(m => m.id === modelId);
    if (!m) errors.push('请选择可用图片模型。');
    const labels = { scene: '画面要求', finalPrompt: '图片提示词', name: '名称' };
    if (!Number.isInteger(v.expectedCount) || v.expectedCount < 1 || v.expectedCount > 200 || v.items.length !== v.expectedCount) errors.push('图片数量必须明确，且与条目数一致（1–200）。');
    errors.push(...(v.questions || []).map(q => `待澄清：${typeof q === 'string' ? q : JSON.stringify(q)}`));
    v.items.forEach((item, index) => {
      for (const key of ['scene', 'finalPrompt', 'name']) if (!String(item[key] || '').trim()) errors.push(`第 ${index + 1} 项 ${labels[key]}不能为空。`);
      if (item.count !== 1) errors.push(`第 ${index + 1} 项张数必须为 1。`);
      if (m && !m.sizes?.includes(item.size)) errors.push(`第 ${index + 1} 项尺寸：模型不支持 ${item.size}，请明确编辑实际尺寸。`);
      const refs = item.referenceAssetIds || [];
      if (refs.length > 4 || (refs.length && m && !m.referenceImages)) errors.push(`第 ${index + 1} 项参考图不受当前模型支持（最多 4 张）。`);
      if (refs.some(id => !data.assets.some(a => a.id === id && !a.missing))) errors.push(`第 ${index + 1} 项参考图缺失。`);
    });
    return errors;
  }
  function renderList() {
    $('batch-project-header').hidden = true;
    const rows = projects().filter(p => Boolean(p.archived) === state.archived).sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    $('batch-content').innerHTML = `<div class="page-heading"><h1>${state.archived ? '归档项目' : '批量创作'}</h1>${button('new', '＋ 新建创作项目', maintenance(), '', true)}</div><p class="page-description">先讨论需求，再审阅图片指令文档，确认后分批生成。项目与图片保存在本机。</p><div class="batch-toolbar">${button('list-active', '最近项目', !state.archived)}${button('list-archived', '归档项目', state.archived)}</div><div class="batch-project-grid">${rows.map(p => {
      const v = data.planVersions.find(v => v.id === (p.draftVersionId || p.confirmedVersionId));
      const run = data.batchRuns.filter(r => r.projectId === p.id).slice(-1)[0];
      const saved = run ? data.batchOutputs.filter(o => o.runId === run.id && o.saveStatus === 'saved').length : 0;
      return `<article class="batch-project-card"><button type="button" class="batch-project-link" data-batch-project="${e(p.id)}"><h2>${e(p.name)}</h2><p>${p.instructionCount ?? v?.items?.length ?? 0} 条指令 · ${v ? `v${v.version}` : '暂无文档'}</p><p>${run ? `${e(run.status)} · 已保存 ${saved} / ${run.items?.length || 0}` : '尚未开始生成'}</p><time>${e(formatTime(p.updatedAt || p.createdAt))}</time></button></article>`;
    }).join('') || '<div class="empty-state"><h2>这里还没有创作项目</h2><p>新建一个项目，或从工作台对话整理图片指令文档。</p></div>'}</div>`;
  }
  function chatText(message) {
    const text = String(message.content || '');
    if (message.role !== 'assistant') return text;
    const raw = text.trim().replace(/^\x60\x60\x60(?:json)?\s*/i, '').replace(/\s*\x60\x60\x60$/, '');
    if (/^[{[]/.test(raw)) {
      try { const parsed = JSON.parse(raw); return typeof parsed.reply === 'string' ? parsed.reply : message.planVersionId ? '图片指令文档已整理，打开后即可查看。' : '需求已整理，请查看当前素材卡。'; }
      catch { return message.planVersionId ? '图片指令文档已整理。' : '正在整理需求…'; }
    }
    return text;
  }
  function attachmentCards(ids, removable = false, retry = false) {
    return ids.map(id => {
      const a = data.assets.find(a => a.id === id), url = safeAssetUrl(a), name = a?.fileName || '截图';
      return '<div class="chat-attachment"><button type="button" class="chat-attachment-preview" data-preview-asset="' + e(id) + '" ' + (url ? '' : 'disabled') + ' aria-label="预览' + e(name) + '">' + (url ? '<img src="' + e(url) + '" alt="' + e(name) + '">' : '<span>图片缺失</span>') + '<span>' + e(name) + '</span></button>' + (removable ? button(retry ? 'retry-remove-attachment' : 'remove-attachment', '移除', current().busy, 'data-asset-id="' + e(id) + '" aria-label="移除' + e(name) + '"') : '') + '</div>';
    }).join('');
  }
  function documentCards(ids, removable = false, retry = false) {
    return ids.map(id => {
      const doc = (data.documents || []).find(item => item.id === id), name = doc?.fileName || '文档不可用';
      return '<div class="chat-document"><button type="button" class="chat-document-preview" data-batch-action="preview-document" data-document-id="' + e(id) + '" ' + (doc ? '' : 'disabled') + ' aria-label="预览' + e(name) + '"><span aria-hidden="true">▤</span><span><strong>' + e(name) + '</strong><small>' + (doc ? e(String(doc.format || '').toUpperCase()) + ' · ' + e(doc.charCount) + ' 字符' : '文档缺失') + '</small></span></button>' + (removable ? button(retry ? 'retry-remove-document' : 'remove-document', '移除', current().busy, 'data-document-id="' + e(id) + '" aria-label="移除' + e(name) + '"') : '') + '</div>';
    }).join('');
  }
  async function previewDocument(id) {
    const d = current();
    try {
      const doc = await api('document.get', { id });
      if (!doc || typeof doc.text !== 'string') throw new Error('文档内容不可用。');
      $('editor-title').textContent = doc.fileName || '文档预览';
      $('editor-content').innerHTML = '<p class="field-help">' + e(String(doc.format || '').toUpperCase()) + ' · ' + e(doc.charCount) + ' 字符 · 只读预览</p><pre class="chat-document-text" tabindex="0" aria-label="文档正文（只读）">' + e(doc.text) + '</pre>';
      if (!$('editor-dialog').open) $('editor-dialog').showModal();
    } catch (error) { notice(error.message || '无法读取文档。', d); }
  }
  function retrySource(id) {
    const t = data.tasks.find(t => t.id === id && t.conversationId === project()?.conversationId && sameBatch(t) && t.purpose !== 'batch' && t.snapshot?.kind === 'chat' && ['succeeded', 'failed', 'cancelled', 'uncertain'].includes(t.status));
    const message = t && data.messages.find(m => m.taskId === t.id && m.conversationId === t.conversationId && m.role === 'user');
    return message ? { task: t, message } : null;
  }
  function retryIssue(r) {
    if (!r) return '请先打开重新发送编辑器。';
    const m = models('chat').find(m => m.id === r.modelId);
    if (!m) return '请选择当前可用的对话模型。';
    if (r.attachments.some(id => !data.assets.some(a => a.id === id && !a.missing))) return '原图片附件缺失，请移除缺失附件后再重新发送。';
    if (r.documentIds.some(id => !(data.documents || []).some(doc => doc.id === id))) return '原文档附件不可用，请移除缺失附件后再重新发送。';
    if (r.attachments.length && !m.vision) return '请选择支持图片理解的当前模型，或移除截图。';
    if (!r.prompt.trim() && !r.attachments.length && !r.documentIds.length) return '请填写需求或保留附件。';
    return '';
  }
  const canRetry = () => Boolean(current()?.retry && !current().busy && !maintenance() && !project().archived && !projectActive(project()) && !retryIssue(current().retry));
  function renderRetry(taskId) {
    const d = current(), r = d.retry;
    if (!r || r.taskId !== taskId) return '';
    const disabled = d.busy ? 'disabled' : '';
    return '<section class="chat-retry-editor" aria-label="编辑并重新发送"><h3>编辑并重新发送</h3><p class="field-help">将在当前讨论中新增一次请求，可能产生费用；原操作不会撤销，原消息和成果保留。</p>' +
      '<div class="chat-retry-body"><label class="batch-field"><span>重新发送的需求</span><textarea rows="4" maxlength="32000" data-batch-retry-field="prompt" ' + disabled + '>' + e(r.prompt) + '</textarea></label>' +
      '<div class="chat-attachments">' + attachmentCards(r.attachments, true, true) + '</div><div class="chat-documents">' + documentCards(r.documentIds, true, true) + '</div></div>' +
      '<div class="chat-retry-controls"><label class="chat-model"><span class="sr-only">重新发送使用的模型</span><select data-batch-retry-field="modelId" aria-label="重新发送使用的模型" ' + disabled + '>' + modelOptions('chat', r.modelId) + '</select></label>' + button('retry-cancel', '取消', d.busy) + button('retry-send', '重新发送', !canRetry(), '', true) + '</div>' +
      (retryIssue(r) ? '<p class="chat-failure" role="status">' + e(retryIssue(r)) + '</p>' : '') + '<p class="chat-composer-help">Ctrl / ⌘ + Enter 重新发送 · Esc 取消 · 不影响下方输入草稿</p></section>';
  }
  function renderMaterials() {
    const p = project(), d = current(), rows = p.materials || [], readonly = d.busy || p.archived || locked() || taskBusy();
    const generated = new Set(workspace.results().filter(row => row.currentOutput?.generationStatus === 'succeeded' && !row.currentOutput.missing).map(row => row.itemId));
    const groups = [...new Set(rows.map(m => m.group || '未分组'))];
    const filtered = rows.filter(m => (!d.materialGroup || (m.group || '未分组') === d.materialGroup) && (!d.materialOnlySelected || d.materialSelected.has(m.id)) && (!d.materialSearch || (m.name + (m.description || '')).toLowerCase().includes(d.materialSearch.toLowerCase())));
    const list = groups.map(group => {
      const items = filtered.filter(m => (m.group || '未分组') === group); if (!items.length) return '';
      return '<div class="material-group-heading">' + e(group) + '<small>' + items.length + ' 项</small></div>' + items.map(m => '<label class="material-row"><input type="checkbox" aria-label="选择' + e(m.name) + '" data-batch-material="' + e(m.id) + '" ' + (d.materialSelected.has(m.id) ? 'checked' : '') + ' ' + (readonly ? 'disabled' : '') + '><span class="material-symbol" aria-hidden="true">▧</span><span><strong>' + e(m.name) + '</strong>' + (generated.has(m.id) ? '<small class="status success">已生成</small>' : '') + '<p>' + e(m.description || '') + '</p>' + (m.sourceAssetIds?.length ? '<small>来自 ' + m.sourceAssetIds.length + ' 张截图</small>' : '') + '</span></label>').join('');
    }).join('');
    const v = versions().find(row => row.id === (p.draftVersionId || p.confirmedVersionId));
    const stale = v?.materialsRevision != null && (d.materialsDirty || v.materialsRevision !== (p.materialsRevision || 0));
    const history = '<label class="batch-field"><span>素材清单</span><select data-batch-field="materialListId" aria-label="素材清单版本" ' + (readonly || !(p.materialLists || []).length ? 'disabled' : '') + '>' + options(p.materialLists || [], p.activeMaterialListId, row => 'V' + row.number) + '</select></label>';
    return '<article class="material-current-card" aria-label="当前素材与指令"><div class="material-tools"><div class="materials-heading"><h3>这次，要做哪些素材？</h3><small>' + rows.length + ' 项</small></div>' + history + '<label class="batch-field"><span class="sr-only">搜索素材</span><input type="search" data-batch-field="materialSearch" value="' + e(d.materialSearch) + '" placeholder="搜索素材名称、描述…"></label><div class="material-filters"><label><span class="sr-only">素材分类</span><select data-batch-field="materialGroup"><option value="">全部分类</option>' + groups.map(g => '<option value="' + e(g) + '" ' + (d.materialGroup === g ? 'selected' : '') + '>' + e(g) + '</option>').join('') + '</select></label><label><input type="checkbox" data-batch-only-selected="true" ' + (d.materialOnlySelected ? 'checked' : '') + '> 仅已选</label></div></div><div class="material-list">' + (list || '<p class="field-help">' + (rows.length ? '没有匹配的素材，试试其他关键词。' : '上传截图，列出素材或直接生成图片提示词。') + '</p>') + (v ? '<p class="material-style"><strong>当前风格</strong> ' + e(v.commonRequirements || '未指定') + '</p><p class="material-instruction-state">指令修订 ' + v.version + ' · ' + (stale ? '素材已变化，请重新生成' : v.confirmedAt ? '已送入批量生成' : '草稿，待审阅') + '</p>' : '') + '</div><footer class="materials-footer"><span>已选 <b>' + d.materialSelected.size + '</b> / ' + rows.length + ' 项<small>' + (d.materialsDirty ? '选择尚未保存' : '选择已保存') + '</small></span>' + button('save-materials', '保存选择', readonly || !d.materialsDirty) + button('generate', '生成图片指令', !canGenerate(), '', true) + (d.requests.get('plan')?.finished ? button('generate-new', '重新生成文档', !canGenerate()) : '') + '</footer></article>';
  }
  function renderSidebar() {
    const d = current();
    return '<aside class="chat-results" aria-label="项目工作区"' + (d.sidebarOpen ? '' : ' hidden') + '><header class="chat-results-heading"><div role="tablist" aria-label="工作区内容">' + [['materials', '当前素材'], ['document', '指令文档']].map(([tab, label]) => button('results-tab', label, false, 'data-tab="' + tab + '" role="tab" aria-selected="' + (d.sidebar === tab) + '"')).join('') + '</div><div>' + button('expand-results', d.sidebarWide ? '恢复' : '展开', false, 'aria-pressed="' + Boolean(d.sidebarWide) + '" aria-label="展开工作区"') + button('toggle-results', '收起', false, 'aria-label="收起工作区"') + '</div></header>' + (d.sidebar === 'document' ? '<section class="material-document-panel" aria-label="指令文档详情">' + renderDocument() + '</section>' : renderMaterials()) + '</aside>';
  }
  function renderPlan() {
    const p = project(), d = current(), messages = data.messages.filter(m => m.conversationId === p.conversationId && sameBatch(m)), m = models('chat').find(m => m.id === d.chatModel);
    const visionMissing = Boolean(d.attachments.length && !m?.vision), busyTasks = data.tasks.filter(t => t.conversationId === p.conversationId && sameBatch(t) && t.purpose !== 'batch' && active(t));
    const welcome = '<div class="chat-welcome"><div class="chat-welcome-icon" aria-hidden="true">✦</div><h2>素材助手</h2><p>上传游戏截图或需求文档，或直接告诉我你的想法。<br>可以先列出素材，也可以直接生成图片提示词。</p><div class="chat-starters">' + button('import-attachments', '＋ 上传截图，帮我分析', d.busy || p.archived) + button('starter-idea', '从一个想法开始', p.archived) + '</div></div>';
    const thread = messages.map(message => {
      const task = data.tasks.find(t => t.id === message.taskId), status = task?.status || message.status;
      const retry = message.role === 'assistant' && retrySource(message.taskId);
      const failure = message.role === 'assistant' && ['uncertain', 'failed', 'cancelled'].includes(status) ? '<p class="chat-failure" role="status">' + (status === 'uncertain' ? '本次请求结果待核对，请先检查供应商记录与费用，再决定是否重新发送。' : status === 'cancelled' ? '本次整理已取消。已发出的请求仍可能计费。' : '本次整理未完成，请检查模型设置后重试。') + (task?.error ? '<br><span class="chat-task-error">' + e(task.error) + '</span>' : '') + '</p>' : '';
      const partial = message.role === 'assistant' && ['uncertain', 'failed', 'cancelled'].includes(status) && message.rawReply ? '<details><summary>查看已收到的部分回复（未完成）</summary><pre>' + e(message.rawReply) + '</pre></details>' : '';
      const artifact = message.role === 'assistant' && message.planVersionId ? versions().find(v => v.id === message.planVersionId) : null;
      return '<article class="message ' + (message.role === 'user' ? 'user' : 'assistant') + '"><b>' + (message.role === 'user' ? '你' : '绘境') + '</b>' + (message.assetIds?.length ? '<div class="chat-attachments">' + attachmentCards(message.assetIds) + '</div>' : '') + (message.documentIds?.length ? '<div class="chat-documents">' + documentCards(message.documentIds) + '</div>' : '') + '<div class="message-body">' + e(chatText(message)) + '</div>' + failure + partial + (message.role === 'assistant' && message.taskId === p.candidate?.taskId ? renderCandidate() : '') + (artifact ? '<button type="button" class="chat-artifact" data-batch-action="open-document" data-version-id="' + e(artifact.id) + '"><span aria-hidden="true">▤</span><span><strong>' + e(artifact.title || '图片指令文档') + '</strong><small>v' + artifact.version + ' · ' + (artifact.items?.length || 0) + ' 项 · 点击查看</small></span><span aria-hidden="true">↗</span></button>' : '') + (retry ? '<div class="chat-message-actions">' + button('retry-chat', '重试 / 编辑并重新发送', d.busy || p.archived || maintenance() || projectActive(p), 'data-task-id="' + e(task.id) + '"') + '</div>' + renderRetry(task.id) : '') + '</article>';
    }).join('');
    return '<div class="chat-workspace ' + (d.sidebarOpen ? 'with-results ' : 'results-closed ') + (d.sidebarWide ? 'wide-results ' : '') + (d.mobileResults ? 'mobile-results' : '') + '"><section class="chat-main" aria-label="素材助手"><div class="chat-heading"><span>素材助手</span>' + button('mobile-results', d.mobileResults ? '返回对话' : '查看素材 / 指令', false, 'data-mobile-toggle="true"') + button('toggle-results', d.sidebarOpen ? '收起工作区' : '打开工作区') + '</div><div class="batch-messages" id="batch-messages" aria-live="polite">' + (messages.length ? thread : welcome) + (busyTasks.length ? '<p class="chat-progress" role="status">正在整理你的需求…</p>' : '') + '</div>' + (d.retry ? '<p class="chat-composer-retained" role="status">主输入草稿已保留 · 结束重新发送编辑后恢复</p>' : '') + '<div class="chat-composer"' + (d.retry ? ' hidden' : '') + '>' + (d.attachments.length ? '<div class="chat-attachments">' + attachmentCards(d.attachments, true) + '</div>' : '') + (d.documentIds.length ? '<div class="chat-documents">' + documentCards(d.documentIds, true) + '</div>' : '') + '<div class="chat-context-line">当前素材批次 · ' + d.materialSelected.size + ' 项已选素材' + (version() ? ' · 指令修订 ' + version().version : '') + '</div>' + area('继续讨论需求', 'chatPrompt', d.chatPrompt, 'maxlength="32000" placeholder="例如：按钮不要，晶石改成紫色，整理成重绘指令"') + (d.attachments.length ? '<label class="attachment-mode"><span>这些截图用于</span><select data-batch-field="attachmentMode"><option value="new" ' + (d.attachmentMode === 'new' ? 'selected' : '') + '>新素材批次（默认）</option><option value="current" ' + (d.attachmentMode === 'current' ? 'selected' : '') + '>补充当前批次</option></select></label>' : '') + '<div class="chat-composer-controls">' + button('import-attachments', '＋ 截图', d.busy || p.archived || d.attachments.length >= 12) + button('import-documents', '＋ 文档', d.busy || p.archived || d.documentIds.length >= 6, 'title="TXT、MD、DOCX、PDF，最多 6 份"') + '<label class="chat-model"><span class="sr-only">对话模型</span><select data-batch-field="chatModel" aria-label="对话模型">' + modelOptions('chat', d.chatModel) + '</select></label>' + button('send', '发送 ↑', !canSend(), '', true) + '</div>' + (visionMissing ? '<p class="chat-vision-hint" role="status">请选择支持图片理解的模型。<button type="button" class="link-button" data-view="providers">去设置中开启图片理解</button>；移除截图后可继续文字对话。</p>' : '<p class="chat-composer-help">截图最多 12 张 · 文档最多 6 份（TXT / MD / DOCX / PDF） · Enter 发送，Shift + Enter 换行 · 按供应商实际计费</p>') + '</div></section>' + renderSidebar() + '</div>';
  }
  function failedCandidate() {
    const p = project(), c = p?.candidate;
    if (!c || c.plan || c.appliedVersionId || data.planVersions.some(v => v.projectId === p.id && v.sourceTaskId === c.taskId) || data.messages.some(m => m.taskId === c.taskId && m.planVersionId)) return null;
    return c;
  }
  function recoveryIssue(taskId) {
    const p = project(), c = failedCandidate(), task = data.tasks.find(t => t.id === taskId);
    if (!c || c.taskId !== taskId || !c.rawReply || task?.purpose !== 'plan' || task.status !== 'succeeded' || task.projectId !== p.id || task.conversationId !== p.conversationId) return '只有当前已成功收到的完整回复可以恢复，请刷新核对任务。';
    if (p.archived) return '请先恢复归档项目。';
    if (projectActive(p)) return '项目仍有活动任务，请等待任务结束后恢复。';
    if (!materialsReady()) return '请先保存素材选择，再恢复已有回复。';
    if (task.materialsRevision !== p.materialsRevision) return '素材清单已变化，已有回复已过期，请重新生成。';
    return '';
  }
  function renderQuestions(questions = []) {
    return questions.length ? '<section class="plan-questions"><h3>待确认问题</h3>' + renderErrors(questions) + '<p class="field-help">请在聊天中回答以上问题，然后重新生成文档；问题解决前不能确认或批量生成。</p></section>' : '';
  }
  function renderCandidate() {
    const c = failedCandidate(); if (!c) return '';
    const task = data.tasks.find(t => t.id === c.taskId && t.projectId === project().id && t.conversationId === project().conversationId);
    const recoverable = Boolean(c.rawReply && task?.purpose === 'plan' && task.status === 'succeeded');
    return '<section class="plan-candidate" aria-label="已有回复诊断"><h3>已有回复尚未建立草稿</h3>' + renderErrors(c.errors) + renderQuestions(c.questions) + (recoverable ? '<p class="field-help">可尝试重新解析已收到的回复，不会发送新的模型请求。</p>' + button('recover-plan', '恢复已有回复为草稿', current().busy || maintenance() || Boolean(recoveryIssue(c.taskId)), 'data-task-id="' + e(c.taskId) + '"') + (recoveryIssue(c.taskId) ? '<p class="field-help">' + e(recoveryIssue(c.taskId)) + '</p>' : '') : '') + '</section>';
  }
  function renderErrors(errors = []) { return errors.length ? `<ul class="batch-errors">${errors.map(error => `<li>${e(typeof error === 'string' ? error : `${error.itemIndex == null ? '文档' : `第 ${error.itemIndex + 1} 项`} ${error.field || ''}：${error.message}`)}</li>`).join('')}</ul>` : ''; }
  function renderDocument() {
    const v = version(), d = current(), candidate = renderCandidate();
    const controls = '<div class="batch-toolbar">' + button('new-document', '新建文档', d.busy || locked() || taskBusy() || project().archived || !materialsReady(), 'title="从已保存的素材选择建立空指令草稿，不调用模型"') + button('delete-document', '删除文档', !v || d.busy || locked() || taskBusy() || project().archived) + '</div>';
    if (!v) return controls + candidate + '<div class="empty-state"><h2>还没有图片指令文档</h2><p>上传截图，告诉我需要列出素材还是直接生成图片指令。</p></div>';
    const draft = documentDraft(), readonly = Boolean(v.confirmedAt || locked() || project().archived || d.busy);
    const errors = validation({ ...v, ...draft }, d.imageModel);
    const itemField = (item, label, key, multiline = false) => `<label class="batch-field"><span>${label}</span>${multiline ? `<textarea rows="3" data-batch-item="${e(item.itemId)}" data-item-field="${key}" ${readonly ? 'readonly' : ''}>${e(item[key])}</textarea>` : `<input data-batch-item="${e(item.itemId)}" data-item-field="${key}" value="${e(item[key])}" ${readonly ? 'readonly' : ''}>`}</label>`;
    return '<div class="document-scroll">' + controls + candidate + renderQuestions(v.questions) + `<div class="batch-toolbar"><label class="batch-field"><span>指令修订</span><select data-batch-field="versionId">${options(versions(), v.id, v => `v${v.version} · ${v.confirmedAt ? '已确认' : '草稿'}`)}</select></label><span class="status ${v.confirmedAt ? 'success' : 'unknown'}">${v.confirmedAt ? '已确认 · 只读' : errors.length ? '草稿 · 待完善' : '草稿 · 可确认'}</span>${button('export', '导出此版本 Markdown')}${v.confirmedAt ? button('fork', '以此版本创建新草稿', locked() || d.busy || project().archived) : ''}</div><p id="batch-dirty" class="field-help">${draft.dirty ? '修改尚未保存。切换页面会保留本次会话草稿；导出仍是已保存版本。' : '每次保存创建新版本，旧版本与请求快照保持不变。'}</p><div class="batch-doc-layout"><aside class="batch-summary"><h2>公共要求与目录</h2>${area('公共要求', 'commonRequirements', draft.commonRequirements, readonly ? 'readonly' : '')}<ol>${draft.items.map(i => `<li>${e(i.group || '未分组')} · #${e(i.number)} ${e(i.name)}</li>`).join('')}</ol></aside><section><h2>${e(v.title)} · v${v.version}</h2><p>${draft.items.length} 张图片 · 每项 1 张 · 完整最终提示词见下方</p>${draft.items.map((item, index) => `<article class="batch-item"><div class="batch-item-heading"><h3>#${e(item.number)} ${e(item.name)}</h3></div><div class="batch-item-grid">${itemField(item, '名称', 'name')}${itemField(item, '分组', 'group')}${itemField(item, '图片尺寸', 'size')}<label class="batch-field"><span>张数</span><input value="1" readonly></label></div>${itemField(item, '画面要求', 'scene', true)}${itemField(item, '完整图片提示词', 'finalPrompt', true)}<div class="chat-attachments">${attachmentCards(item.referenceAssetIds || [])}</div><div class="batch-toolbar">${button('move-up', '上移', readonly || index === 0, `data-item-id="${e(item.itemId)}"`)}${button('move-down', '下移', readonly || index === draft.items.length - 1, `data-item-id="${e(item.itemId)}"`)}</div></article>`).join('')}</section></div>
</div><div class="batch-confirm"><label class="batch-field"><span>确认使用的图片模型</span><select data-batch-field="imageModel" ${v.confirmedAt || locked() ? 'disabled' : ''}>${modelOptions('image', v.confirmedModelBindingId || d.imageModel)}</select></label><p>实际尺寸：${e([...new Set(draft.items.map(i => i.size))].join('、'))}。不支持的尺寸需在条目中明确修改。</p>${renderErrors(errors)}${renderErrors(v.validationErrors)}<div class="batch-toolbar">${button('save-document', draft.dirty ? '保存为新版本' : v.confirmedAt ? '已确认 · 只读' : '已自动保存', readonly || !draft.dirty, '', true)}${button('confirm', '送入批量生成', locked() || project().archived || d.busy || draft.dirty || errors.length > 0)}</div></div>`;
  }
  function renderRunItems(run) {
    const d = current();
    const genLabel = { pending: '等待生成', queued: '等待生成', running: '生成中', succeeded: '已生成', failed: '明确失败', uncertain: '待核对：上游仍可能生成或计费', cancelled: '已取消', skipped: '已跳过' };
    const saveLabel = { pending: '等待保存', saving: '保存中', saved: '已保存', failed: '已生成，保存待处理', skipped: '保存已跳过' };
    return (run.items || []).map((item, index) => {
      const o = itemStatus(run, item), args = `data-item-id="${e(item.itemId)}"`, outArgs = `data-output-id="${e(o.id || '')}"`;
      const blocked = ['running', 'pausing'].includes(run.status) || d.busy;
      return `<article class="batch-item"><h3>#${e(item.number || index + 1)} ${e(item.name || item.itemId)}</h3><p class="status ${o.generationStatus === 'uncertain' ? 'unknown' : ''}">${e(genLabel[o.generationStatus] || o.generationStatus)} · ${e(saveLabel[o.saveStatus] || o.saveStatus)}</p>${o.saveError ? `<p class="batch-errors">${e(o.saveError)}</p>` : ''}<p class="batch-path">${e(o.actualPath || o.plannedPath || '尚无保存路径')}</p><details><summary>查看本次提示词与请求</summary><pre>${e(item.finalPrompt || item.snapshot?.prompt || '')}</pre><p>requestId：${e(o.requestId || item.requestId)} · attemptId：${e(o.attemptId || item.attemptId)}</p></details><div class="batch-toolbar">${o.assetId ? `<button type="button" class="button small" data-preview-asset="${e(o.assetId)}">看图</button>` : ''}${o.saveStatus === 'failed' ? button('retry-save', '重试保存（不生图）', blocked, outArgs) + button('relocate-save', '更换目录补存', blocked, outArgs) : ''}${o.actualPath ? button('open-folder', '打开文件夹', false, outArgs) : ''}${['failed', 'pending', 'queued'].includes(o.generationStatus) ? button('skip', '明确跳过', blocked, args) : ''}${o.generationStatus === 'failed' ? button('redo', '明确新尝试', blocked, args) : ''}${o.generationStatus === 'succeeded' ? button('redo', '单张重做', blocked || o.saveStatus === 'failed', args) : ''}</div>${o.generationStatus === 'uncertain' && !o.resolution ? `<div class="batch-uncertain"><p>先核对供应商记录。普通继续不会重发此项；新尝试可能重复计费，旧记录和图片保留。</p><label class="batch-field"><span>关联已导入或已保存的可用图片</span><select data-batch-link="${e(item.itemId)}"><option value="">请选择已有图片</option>${options(data.assets.filter(a => !a.missing), d.links[item.itemId], a => a.fileName || a.id)}</select></label><div class="batch-toolbar">${button('resolve', '关联已有图并补存', blocked, `${args} data-resolution="link"`)}${button('resolve', '保留待核对并跳过', blocked, `${args} data-resolution="skip"`)}${button('resolve', '明确新尝试（可能重复计费）', blocked, `${args} data-resolution="retry"`)}</div></div>` : ''}</article>`;
    }).join('');
  }
  const workspace = createBatchWorkspace({ data, project, rootProject, current, versions, runs, sameBatch, scope, patchProject, api, remember, sync, notice, render, preparePayload, submit, confirmAction, locked, maintenance, $, e, button, modelOptions, safeAssetUrl, renderRunItems, selectedRun, blockedRun, runGrant });
  const renderRun = () => workspace.renderRun();
  async function selectMaterialList(materialListId) {
    const p = project(), d = current();
    if (!p || !d || d.busy || state.switching || maintenance() || locked() || taskBusy() || p.archived || materialListId === p.activeMaterialListId || !(p.materialLists || []).some(list => list.id === materialListId)) return;
    d.busy = true; render();
    try {
      const dirty = d.materialsDirty || [...d.documents.values()].some(doc => doc.dirty);
      if (dirty && !await confirmAction('切换素材清单', '当前素材选择和文档有未保存修改，切换将放弃这些本地修改；已保存文档、图片与历史保留。', '放弃修改并切换')) return;
      if (current() !== d || locked() || taskBusy()) return;
      const next = await api('project.materials.selectVersion', { projectId: p.id, ...scope(p), materialListId, revision: d.seenMaterialsRevision });
      remember('projects', next);
      d.materialsDirty = false; d.seenMaterialsRevision = null; d.localCreateRequestId = null;
      for (const [id, doc] of d.documents) if (doc.dirty) d.documents.delete(id);
      d.prepared = null; d.notice = '素材清单已切换；已生成项默认未选，可手动重新勾选。';
      await refresh();
    } catch (error) { notice(error.message, d); }
    finally { d.busy = false; render(); }
  }
  async function manageHistory(action) {
    const p = project(), d = current(), v = version();
    if (!p || !d || d.busy || state.switching || maintenance() || p.archived || projectActive(p) || locked()) return;
    if (action === 'new-document' && !materialsReady()) { notice(materialIssue(null, d), d); return; }
    if (action === 'delete-document' && !v) return;
    d.busy = true; render();
    try {
      if (action === 'new-document') {
        d.localCreateRequestId ||= crypto.randomUUID();
        const next = await api('plan.create', { projectId: p.id, ...scope(p), requestId: d.localCreateRequestId });
        remember('planVersions', next); patchProject(p, { draftVersionId: next.id });
        d.localCreateRequestId = null; d.versionId = next.id; d.sidebar = 'document'; d.sidebarOpen = true;
        if (current() === d) { state.versionId = next.id; state.tab = 'plan'; }
        await sync('已新建本地文档草稿，请编辑指令后保存；未发送模型请求。', d);
      } else {
        const deletingBatch = action === 'delete-batch';
        if (!await confirmAction(deletingBatch ? '删除当前批次' : '删除文档', deletingBatch ? '此批次将从列表移除，相关文档不再显示；保留已生成图片、输出选择和完整历史记录。' : '此文档将从列表移除，未保存修改将丢弃；保留已生成图片和完整历史记录。', '确认删除')) return;
        if (current() !== d || projectActive(p) || locked()) return;
        const next = await api(deletingBatch ? 'project.batch.delete' : 'plan.delete', { projectId: p.id, ...scope(p), ...(deletingBatch ? {} : { versionId: v.id }) });
        const wasCurrent = current() === d;
        if (deletingBatch) removedBatches.set(p.id + ':' + p.materialBatchId, new Date().toISOString());
        else removedVersions.set(v.id, new Date().toISOString());
        remember('projects', next); pruneHistory();
        if (wasCurrent) {
          if (deletingBatch) state.batchId = next.activeBatchId;
          const nextDraft = current(), scoped = project();
          state.versionId = nextDraft?.versionId || scoped?.draftVersionId || scoped?.confirmedVersionId || null;
        }
        await sync(deletingBatch ? '批次已从列表移除，图片与历史保留。' : '文档已从列表移除，图片与历史保留。', deletingBatch ? null : d);
      }
    } catch (error) { notice(error.message || '操作未完成，请刷新核对。', d); }
    finally { d.busy = false; render(); }
  }
  async function selectBatch(ds, createNew) {
    if (state.switching || maintenance()) return;
    const p = rootProject(), old = current(), originProjectId = p.id;
    if (createNew && p.archived) return;
    cancelPendingBatchFollow();
    state.switching = true;
    try {
      if (createNew) old.createBatchRequestId ||= crypto.randomUUID();
      const next = await api(createNew ? 'project.batch.create' : 'project.batch.select', createNew ? { projectId: p.id, requestId: old.createBatchRequestId } : { projectId: p.id, batchId: ds.batchId });
      remember('projects', next);
      if (createNew) old.createBatchRequestId = null;
      if (state.projectId !== originProjectId) return;
      state.batchId = next.activeBatchId;
      const d = current(), scoped = project();
      state.versionId = d.versionId || scoped.draftVersionId || scoped.confirmedVersionId;
      $('batch-compare-dialog').close();
    } catch (error) { notice(error.message, old); }
    finally { state.switching = false; render(); }
  }
  function renderBatchNavigation() {
    const p = project(), root = rootProject(), batches = root.materialBatches?.length ? visibleBatches(root) : [{ id: '', number: 1, name: '初始素材' }];
    $('material-batch-tabs').innerHTML = '<span class="batch-nav-label">功能批次</span>' + batches.map(b => button('select-batch', '批次 ' + b.number + (b.name && b.name !== 'V' + b.number ? ' · ' + e(b.name) : ''), state.switching || !b.id, 'data-batch-id="' + e(b.id) + '" role="tab" aria-selected="' + ((p.materialBatchId || '') === b.id) + '"')).join('') + button('new-batch', '新建功能批次', state.switching || p.archived) + button('delete-batch', '删除当前批次', state.switching || Boolean(current()?.busy) || p.archived || projectActive(p)) + '<small>指令修订 ' + (version()?.version || '—') + '</small>';
  }
  function render() {
    $('recent-projects').innerHTML = projects().filter(p => !p.archived).slice(-5).reverse().map(p => `<button type="button" class="recent-item" data-batch-project="${e(p.id)}">${e(p.name)}</button>`).join('');
    if (ui.view !== 'batch') return;
    const previousMessages = $('batch-content').querySelector('#batch-messages');
    const previousDraft = state.drafts.get(renderedProjectId);
    const scrollPanes = ['.material-list', '.document-scroll', '.batch-grid-scroll', '.batch-settings-body'];
    if (previousDraft) for (const selector of scrollPanes) { const pane = $('batch-content').querySelector(selector); if (pane) { previousDraft.paneScroll ||= {}; previousDraft.paneScroll[selector] = pane.scrollTop; } }
    if (previousMessages?.clientHeight > 0 && previousDraft) previousDraft.messageScroll = {
      top: previousMessages.scrollTop,
      follow: previousMessages.scrollHeight - previousMessages.scrollTop - previousMessages.clientHeight < 90,
    };
    renderedProjectId = draftKey();
    const p = project(); $('batch-notice').textContent = current()?.notice || state.notice;
    if (!p) { renderList(); return; }
    const d = current(); syncResults(); renderBatchNavigation(); $('batch-project-header').hidden = false;
    $('batch-project-title').textContent = p.name;
    $('batch-project-state').textContent = p.archived ? '已归档 · 图片和历史保留' : locked() ? '运行中：请暂停并等待当前请求终态后修改文档' : '草稿保存在当前会话；离开页面不会清空';
    $('batch-project-actions').innerHTML = button('rename', '重命名', d.busy || p.archived) + (p.archived ? button('restore-project', '恢复项目', d.busy || maintenance() || projectActive(p)) : '') + button('delete-project', '删除项目', d.busy || maintenance() || projectActive(p));
    $('batch-tabs').innerHTML = [['plan', '素材助手'], ['run', '批量生成']].map(([tab, label]) => `<button type="button" role="tab" aria-selected="${state.tab === tab}" class="${state.tab === tab ? 'active' : ''}" data-batch-action="tab" data-tab="${tab}">${label}</button>`).join('');
    // Keep a focused input and its caret stable through state/stream refreshes.
    const focused = document.activeElement;
    const focusData = focused?.dataset && Object.keys(focused.dataset).some(k => k.startsWith('batch')) ? { dataset: { ...focused.dataset }, start: focused.selectionStart, end: focused.selectionEnd } : null;
    const scroll = $('batch-view').scrollTop;
    const content = state.tab === 'run' ? renderRun() : renderPlan();
    $('batch-content').innerHTML = content;
    for (const selector of scrollPanes) { const pane = $('batch-content').querySelector(selector); if (pane) pane.scrollTop = d.paneScroll?.[selector] || 0; }
    if (focusData && previousDraft === d) {
      const control = [...$('batch-content').querySelectorAll('input,textarea,select')].find(el => Object.entries(focusData.dataset).every(([k, v]) => el.dataset[k] === v));
      if (control) { control.focus({ preventScroll: true }); if (typeof focusData.start === 'number' && control.setSelectionRange) control.setSelectionRange(focusData.start, focusData.end); }
    }
    const messages = $('batch-content').querySelector('#batch-messages');
    if (messages) messages.scrollTop = !d.messageScroll || d.messageScroll.follow ? messages.scrollHeight : d.messageScroll.top;
    $('batch-view').scrollTop = scroll;
  }
  function input(target) {
    const d = current(); if (!d) return; const ds = target.dataset || {};
    if (ds.batchRetryField && d.retry && ['prompt', 'modelId'].includes(ds.batchRetryField)) { d.retry[ds.batchRetryField] = target.value; if (ds.batchRetryField === 'modelId') render(); }
    if (ds.batchField) {
      const key = ds.batchField;
      if (key === 'materialListId') return selectMaterialList(target.value);
      if (key === 'commonRequirements') { const doc = documentDraft(); if (doc && !d.busy && !version().confirmedAt && !locked() && !project().archived) { doc.commonRequirements = target.value; doc.dirty = true; } }
      else if (key === 'runId') { d.runId = target.value; render(); }
      else if (key === 'versionId') { state.versionId = target.value; d.versionId = target.value; d.sidebar = 'document'; d.sidebarOpen = true; render(); }
      else {
        d[key] = target.value;
        if (key === 'imageModel') d.quality = '';
        if (['chatModel', 'materialSearch', 'materialGroup', 'resultSearch'].includes(key)) render();
        if (['summary', 'expectedCount'].includes(key)) d.summaryDirty = true;
        if (['imageModel', 'quality', 'runVersionId', 'batchSize', 'mode'].includes(key)) { d.prepared = null; render(); }
      }
    }
    if (ds.batchItem && !d.busy && !locked() && !version()?.confirmedAt && !project().archived) {
      const doc = documentDraft(), item = doc?.items.find(i => i.itemId === ds.batchItem);
      if (item) { item[ds.itemField] = ds.itemField === 'referenceAssetIds' ? target.value.split(/[,，]/).map(s => s.trim()).filter(Boolean) : target.value; doc.dirty = true; }
    }
    if (ds.batchMaterial && !d.busy && !locked() && !project().archived && !taskBusy()) {
      if (target.checked) d.materialSelected.add(ds.batchMaterial); else d.materialSelected.delete(ds.batchMaterial);
      d.materialsDirty = true; render();
    }
    if (ds.batchEditPrompt && d.edit) { const item = d.edit.items.find(i => i.itemId === ds.batchEditPrompt); if (item) item.finalPrompt = target.value; }
    if (ds.batchOnlySelected) { d.materialOnlySelected = target.checked; render(); }
    if (ds.batchSelect && !locked() && !d.busy) { d.selectionChoices.set(ds.batchSelect, target.checked); if (target.checked) d.selected.add(ds.batchSelect); else { d.selected.delete(ds.batchSelect); d.force.delete(ds.batchSelect); } render(); }
    if (ds.batchForce && !locked() && !d.busy) { if (target.checked) { d.selectionChoices.set(ds.batchForce, true); d.force.add(ds.batchForce); d.selected.add(ds.batchForce); } else d.force.delete(ds.batchForce); render(); }
    if (ds.batchLink) d.links[ds.batchLink] = target.value;
    const dirty = $('batch-dirty'); if (dirty && documentDraft()?.dirty) dirty.textContent = '修改尚未保存；切换页面会保留当前会话草稿。';
    // Button state can update without replacing the input being typed into.
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="retry-send"]')) el.disabled = !canRetry();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="send"]')) el.disabled = !canSend();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="generate"]')) el.disabled = !canGenerate();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="apply"]')) el.disabled = d.busy || locked() || project().archived || (!project().candidate?.plan && !d.candidateText);
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="confirm"]')) el.disabled = d.busy || locked() || project().archived || Boolean(documentDraft()?.dirty) || validation(version(), d.imageModel).length > 0;
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="save-document"]')) {
      el.disabled = d.busy || locked() || Boolean(version()?.confirmedAt) || !documentDraft()?.dirty;
      el.textContent = documentDraft()?.dirty ? '保存为新版本' : version()?.confirmedAt ? '已确认 · 只读' : '已自动保存';
    }
  }
  async function click(ds) {
    if (ds.batchProject) { await open(ds.batchProject); return; }
    const action = ds.batchAction;
    if (!action) return;
    if (action === 'new') { await create(); return; }
    if (['list', 'list-active', 'list-archived'].includes(action)) { cancelPendingBatchFollow(); state.projectId = null; state.archived = action === 'list-archived'; showView('batch'); render(); return; }
    const d = current(), p = project(); if (!d) return;
    if (action === 'tab') { state.tab = ds.tab === 'run' ? 'run' : 'plan'; d.tab = state.tab; if (ds.tab === 'doc') { d.sidebar = 'document'; d.sidebarOpen = true; } render(); api('project.update', { id: p.id, lastTab: state.tab }).catch(() => {}); return; }
    if (workspace.handles(action)) { await workspace.action(ds); return; }
    if (action === 'select-batch' || action === 'new-batch') { await selectBatch(ds, action === 'new-batch'); return; }
    if (['new-document', 'delete-document', 'delete-batch'].includes(action)) { await manageHistory(action); return; }
    if (action === 'expand-results') { d.sidebarWide = !d.sidebarWide; render(); return; }
    if (action === 'mobile-results') { d.mobileResults = !d.mobileResults; d.sidebarOpen = true; render(); return; }
    if (action === 'toggle-results') { d.sidebarOpen = !d.sidebarOpen; d.mobileResults = d.sidebarOpen; render(); return; }
    if (action === 'results-tab') { d.sidebar = ds.tab === 'document' ? 'document' : 'materials'; d.sidebarOpen = true; render(); return; }
    if (action === 'open-document') { if (!versions().some(v => v.id === ds.versionId)) return; state.versionId = ds.versionId; d.versionId = ds.versionId; state.tab = 'plan'; d.sidebar = 'document'; d.sidebarOpen = true; d.mobileResults = true; render(); return; }
    if (action === 'preview-document') { await previewDocument(ds.documentId); return; }
    if (action === 'starter-idea') { if (!d.chatPrompt && !p.archived) d.chatPrompt = '我想制作一套'; render(); $('batch-content').querySelector('[data-batch-field="chatPrompt"]')?.focus(); return; }
    if (action === 'gallery') { cancelPendingBatchFollow(); ui.galleryProjectId = p.id; showView('gallery'); return; }
    if (action === 'export') { try { const result = await api('plan.exportMarkdown', { projectId: p.id, ...scope(p), versionId: version()?.id }); if (result?.saved) notice('此版本 Markdown 已导出。'); } catch (error) { notice(error.message); } return; }
    if (d.busy || maintenance()) return;
    if (['apply', 'save-document', 'confirm', 'fork', 'archive', 'save-summary', 'import-reference', 'add-reference', 'remove-reference', 'move-up', 'move-down'].includes(action) && (locked() || p.archived)) { notice('请先暂停并等待当前请求终态，或恢复归档项目，再修改文档。'); return; }
    const generateAllowed = canGenerate(), recoverIssue = action === 'recover-plan' ? recoveryIssue(ds.taskId) : '';
    if (recoverIssue) { notice(recoverIssue, d); return; }
    d.busy = true;
    try {
      switch (action) {
        case 'retry-chat': {
          const source = retrySource(ds.taskId); if (!source || p.archived || projectActive(p)) break;
          d.retryDrafts ||= new Map();
          let r = d.retryDrafts.get(ds.taskId);
          if (!r || d.requests.get(r.key)?.accepted) {
            const attachments = [...(source.message.assetIds || [])];
            const viable = models('chat').filter(m => !attachments.length || m.vision);
            r = { taskId: ds.taskId, key: 'retry:' + crypto.randomUUID(), prompt: source.message.content || '', attachments, documentIds: [...(source.message.documentIds || [])], modelId: viable.find(m => m.id === source.task.snapshot.modelBindingId)?.id || viable.find(m => m.id === d.chatModel)?.id || viable[0]?.id || '' };
            d.retryDrafts.set(ds.taskId, r);
          }
          d.retry = r; break;
        }
        case 'retry-cancel': d.retry = null; break;
        case 'retry-remove-attachment': if (d.retry) d.retry.attachments = d.retry.attachments.filter(id => id !== ds.assetId); break;
        case 'retry-remove-document': if (d.retry) d.retry.documentIds = d.retry.documentIds.filter(id => id !== ds.documentId); break;
        case 'retry-send': {
          const r = d.retry, source = r && retrySource(r.taskId); if (!source || p.archived || projectActive(p)) break;
          const issue = retryIssue(r); if (issue) { notice(issue, d); break; }
          const documentRetry = source.task.purpose === 'plan' && !r.attachments.length && !r.documentIds.length && (r.prompt === source.message.content || requestsDocument(r.prompt));
          if (d.materialsDirty) { await persistMaterials(p, d); if (current() !== d) break; }
          const previous = d.requests.get(r.key);
          if (previous && previous.retrySnapshot !== retryFingerprint(r)) r.key = 'retry:' + crypto.randomUUID();
          if (documentRetry) await submit('plan.generate', { projectId: p.id, ...scope(p), modelBindingId: r.modelId, prompt: r.prompt, autoApply: true }, r.key, 'tasks');
          else await submit('project.chat', { projectId: p.id, ...scope(p), modelBindingId: r.modelId, prompt: r.prompt.trim() || (r.documentIds.length ? '请阅读这些文档，分析需要制作的素材。' : '请分析这些截图，识别需要制作的素材，并整理素材清单。'), attachmentMode: 'current', attachmentAssetIds: [...r.attachments], documentIds: [...r.documentIds] }, r.key, 'tasks'); break;
        }
        case 'save-summary': await saveSummary(p, d); await sync('共享需求已保存。', d); break;
        case 'send': {
          if (taskBusy() || p.archived || (!d.chatPrompt.trim() && !d.attachments.length && !d.documentIds.length)) break;
          const model = models('chat').find(m => m.id === d.chatModel); if (!model) { notice('请先在设置中添加对话模型。', d); break; }
          if (d.attachments.length && !model.vision) { notice('截图分析需要支持图片理解的模型，请到设置中开启图片理解；普通文字对话仍可使用。', d); break; }
          if (d.materialsDirty) { await persistMaterials(p, d); if (current() !== d) break; }
          await submit('project.chat', { projectId: p.id, ...scope(p), modelBindingId: model.id, prompt: d.chatPrompt.trim() || (d.documentIds.length ? '请阅读这些文档，分析需要制作的素材。' : '请分析这些截图，识别需要制作的素材，并整理素材清单。'), attachmentMode: d.attachmentMode, attachmentAssetIds: [...d.attachments], documentIds: [...d.documentIds] }, 'chat', 'tasks'); break;
        }
        case 'generate': case 'generate-new':
          if (!generateAllowed) { notice(taskBusy() ? '请求已受理，正在整理需求，请勿重复发送。' : !materialsReady() ? '请先选择需要制作的素材。' : locked() ? '请先暂停批量生成，再生成新文档。' : p.archived ? '请先恢复归档项目。' : '请选择可用的对话模型。', d); break; }
          if (action === 'generate-new' && (!d.requests.get('plan')?.finished || !await confirmAction('重新生成文档', '这将新增一次文字请求，可能产生费用；旧文档与图片保留。', '确认新请求'))) break;
          if (d.materialsDirty) { await persistMaterials(p, d); if (current() !== d) break; }
          if (d.summaryDirty) { await saveSummary(p, d); if (current() !== d) break; }
          await submit('plan.generate', { projectId: p.id, ...scope(p), modelBindingId: d.chatModel, autoApply: true }, 'plan', 'tasks', action === 'generate-new'); break;
        case 'import-attachments': {
          if (p.archived || d.attachments.length >= 12) break;
          const assets = await api('asset.import', { purpose: 'analysis', limit: 12 - d.attachments.length });
          for (const a of assets || []) remember('assets', a);
          d.attachments = [...new Set([...d.attachments, ...(assets || []).map(a => a.id)])].slice(0, 12); break;
        }
        case 'import-documents': {
          if (p.archived || d.documentIds.length >= 6) break;
          const documents = await api('document.import', { limit: 6 - d.documentIds.length });
          for (const doc of documents || []) remember('documents', doc);
          d.documentIds = [...new Set([...d.documentIds, ...(documents || []).map(doc => doc.id)])].slice(0, 6); break;
        }
        case 'remove-document': if (!p.archived) d.documentIds = d.documentIds.filter(id => id !== ds.documentId); break;
        case 'remove-attachment': d.attachments = d.attachments.filter(id => id !== ds.assetId); break;
        case 'save-materials': {
          if (locked() || p.archived || taskBusy()) break;
          await persistMaterials(p, d); await sync('素材选择已保存。', d); break;
        }
        case 'recover-plan': {
          const v = await api('plan.apply', { projectId: p.id, ...scope(p), recover: true, taskId: ds.taskId });
          remember('planVersions', v);
          if (p.candidate?.taskId === ds.taskId) p.candidate.appliedVersionId = v.id;
          if (!p.draftVersionId || !data.planVersions.some(row => row.id === p.draftVersionId && row.version > v.version)) patchProject(p, { draftVersionId: v.id });
          d.versionId = v.id; d.sidebar = 'document'; d.sidebarOpen = true;
          if (current() === d) { state.versionId = v.id; state.tab = 'plan'; }
          await sync('已有回复已恢复为草稿，未新增模型请求；请审阅待确认问题。', d); break;
        }
        case 'apply': {
          const payload = { projectId: p.id, ...scope(p) }; if (d.candidateText != null) payload.candidate = JSON.parse(d.candidateText);
          const v = await api('plan.apply', payload); remember('planVersions', v); patchProject(p, { draftVersionId: v.id }); if (current() === d) { state.versionId = v.id; state.tab = 'plan'; } d.versionId = v.id; d.sidebar = 'document'; d.sidebarOpen = true; d.candidateText = null; await sync('候选已应用为新草稿，请审阅后确认。'); break;
        }
        case 'save-document': case 'fork': {
          const v = version(), doc = documentDraft(); if (!v || (v.confirmedAt && action !== 'fork') || (!doc.dirty && action !== 'fork')) break;
          const next = await api('plan.update', { projectId: p.id, ...scope(p), versionId: v.id, commonRequirements: doc.commonRequirements, items: doc.items }); remember('planVersions', next); if (current() === d) state.versionId = next.id; d.versionId = next.id; patchProject(p, { draftVersionId: next.id }); d.documents.delete(v.id); await sync('已保存为新版本，旧版本保留。'); break;
        }
        case 'confirm': {
          const v = version(); if (!v) break;
          const issue = handoffIssue(v, d); if (issue) { notice(issue, d); break; }
          const next = await api('plan.confirm', { projectId: p.id, ...scope(p), versionId: v.id, modelBindingId: d.imageModel });
          remember('planVersions', next); patchProject(p, { confirmedVersionId: next.id });
          if (d.runVersionId !== next.id) d.prepared = null;
          d.runVersionId = next.id; d.tab = 'run'; if (current() === d) state.tab = 'run';
          await sync('已将 v' + next.version + ' 送入批量生成，请检查配置后主动开始；尚未发送图片请求。', d); break;
        }
        case 'move-up': case 'move-down': {
          if (version()?.confirmedAt) break; const doc = documentDraft(); const from = doc.items.findIndex(i => i.itemId === ds.itemId), to = from + (action === 'move-up' ? -1 : 1);
          if (from >= 0 && to >= 0 && to < doc.items.length) { const [item] = doc.items.splice(from, 1); doc.items.splice(to, 0, item); doc.dirty = true; } break;
        }
        case 'import-reference': {
          const assets = await api('asset.import'); for (const a of assets || []) remember('assets', a); d.references = [...new Set([...d.references, ...(assets || []).map(a => a.id)])].slice(0, 4); d.summaryDirty = true; await saveSummary(p, d); await sync('共享参考图已保存。', d); break;
        }
        case 'add-reference': if (d.referenceToAdd && d.references.length < 4) { d.references = [...new Set([...d.references, d.referenceToAdd])]; await saveSummary(p, d); await sync('共享参考图已保存。', d); } break;
        case 'remove-reference': d.references = d.references.filter(id => id !== ds.assetId); await saveSummary(p, d); await sync('已移除共享引用；旧文档引用保持不变。'); break;
        case 'rename': {
          $('editor-title').textContent = '重命名创作项目'; $('editor-content').innerHTML = `<label class="batch-field"><span>项目名称</span><input id="batch-project-name" maxlength="80" value="${e(p.name)}"></label>${button('save-name', '保存名称', false, '', true)}`; $('editor-dialog').showModal(); break;
        }
        case 'save-name': remember('projects', await api('project.rename', { id: p.id, title: $('batch-project-name').value })); $('editor-dialog').close(); await sync('项目名称已保存。'); break;
        case 'delete-project': {
          if (projectActive(p) || !await confirmAction('永久删除项目', '将永久删除此项目及其对话、消息、任务、图片指令文档、批次与运行记录，无法恢复。保留已生成图片、导入的图片和文档资源，以及磁盘上已导出的文件。', '永久删除')) break;
          if (projectActive(p)) { notice('项目仍有活动任务，请等待任务结束后删除。', d); break; }
          const removed = { conversationId: p.conversationId, taskIds: new Set(data.tasks.filter(t => t.projectId === p.id || t.conversationId === p.conversationId).map(t => t.id)), runIds: new Set(data.batchRuns.filter(r => r.projectId === p.id).map(r => r.id)) };
          const result = await api('project.delete', { id: p.id, confirm: true });
          if (!result?.deleted || result.id !== p.id) throw Error('未收到删除确认，请刷新核对项目状态。');
          state.deleted.set(p.id, removed);
          for (const key of state.drafts.keys()) if (key === p.id || key.startsWith(p.id + ':')) state.drafts.delete(key); if (state.projectId === p.id) { state.projectId = null; state.versionId = null; }
          purgeDeleted(); render(); await sync('项目已永久删除；图片、导入资源和已导出文件保留。', null); break;
        }
        case 'restore-project': remember('projects', await api('project.restore', { id: p.id })); await sync('项目已恢复。'); break;
        case 'pick-directory': case 'pick-run-directory': {
          if (locked()) break; const run = action === 'pick-run-directory' ? selectedRun() : null;
          const grant = await api('batch.pickDirectory', run ? { runId: run.id } : {});
          if (grant?.authorizationId) {
            if (run) { d.runGrants.set(run.id, grant); await sync('此批次目录已重新授权。'); }
            else { d.directory = grant.directory; d.authorizationId = grant.authorizationId; }
          } break;
        }
        case 'prepare': {
          if (locked()) break; await workspace.prepare(d); break;
        }
        case 'start': {
          const v = versions().find(v => v.id === (d.runVersionId || p.confirmedVersionId));
          if (locked() || !v?.confirmedAt || !d.prepared || !d.selected.size || !d.authorizationId || !d.imageModel) break;
          const count = d.prepared.items.filter(i => d.selected.has(i.itemId) && (!i.reusable || d.force.has(i.itemId))).length;
          if (!await confirmAction('授权本次批量生成', `版本 v${v.version}；模型 ${models('image').find(m => m.id === d.imageModel)?.name || d.imageModel}；选中 ${d.selected.size} 项，新增 ${count} 个请求；目录 ${d.directory}。供应商实际计费，旧图保留。`, '开始本次生成')) break;
          await submit('batch.start', { ...preparePayload(), itemIds: [...d.selected], forceItemIds: [...d.force] }, 'start', 'batchRuns'); break;
        }
        case 'pause': case 'resume': case 'cancel': {
          const run = selectedRun(); if (!run) break;
          if (action === 'resume' && (run.status !== 'paused' || blockedRun(run) || (run.outputNeedsSelection && !runGrant(run)))) { notice('请先核对失败或待核对项、补存图片，并重新选择需要授权的目录。'); break; }
          if (action === 'cancel' && !await confirmAction('取消批次本地等待', '上游可能继续执行并计费；已发送请求保留待核对记录，未发送项停止。', '取消运行')) break;
          const next = await api(`batch.${action}`, { runId: run.id, ...(action === 'resume' ? runGrantPayload(run) : {}) }); remember('batchRuns', next); await sync('批次操作已记录，请检查逐项状态。'); break;
        }
        case 'resolve': {
          const run = selectedRun(); const item = run?.items.find(i => i.itemId === ds.itemId);
          if (!run || !item || ['running', 'pausing'].includes(run.status) || itemStatus(run, item).generationStatus !== 'uncertain') break;
          if (ds.resolution === 'link' && !data.assets.some(a => a.id === d.links[ds.itemId] && !a.missing)) { notice('请先选择真实可用的已有图片。'); break; }
          if (!await confirmAction('先核对供应商记录', `请先核对供应商记录，上游仍可能生成或计费。${ds.resolution === 'retry' ? '明确新尝试可能重复计费，旧记录保留。' : ds.resolution === 'skip' ? '保留待核对痕迹并跳过，不宣称未计费。' : '关联所选已有图片并仅补存。'}`, '记录我的选择')) break;
          const next = await api('batch.resolveUncertain', { runId: run.id, itemId: ds.itemId, action: ds.resolution, ...(ds.resolution === 'link' ? { assetId: d.links[ds.itemId] } : {}) });
          remember('batchRuns', next); for (const output of next?.outputs || []) remember('batchOutputs', output);
          await sync('核对处理已记录。'); break;
        }
        case 'skip': await api('batch.skip', { runId: selectedRun().id, itemId: ds.itemId }); await sync('已明确跳过此项。'); break;
        case 'redo': {
          const run = selectedRun(); const item = run?.items.find(i => i.itemId === ds.itemId); if (!run || !item || itemStatus(run, item).generationStatus === 'uncertain') break;
          if (!await confirmAction('单张新尝试', '将保留旧图和记录，新增一次请求，可能产生新费用。请核对原结果和保存目录。', '明确新尝试')) break;
          await submit('batch.redo', { runId: run.id, itemId: ds.itemId, ...runGrantPayload(run) }, `redo:${run.id}:${ds.itemId}`, 'batchRuns'); break;
        }
        case 'retry-save': case 'relocate-save': {
          const run = selectedRun(); if (!run) break;
          if (action === 'relocate-save') { const grant = await api('batch.pickDirectory', { runId: run.id }); if (!grant?.authorizationId) break; d.runGrants.set(run.id, grant); }
          const output = await api('batch.retrySave', { outputId: ds.outputId, ...runGrantPayload(run, d) });
          remember('batchOutputs', output);
          await sync(output?.saveStatus === 'saved' ? '图片已补存；没有新增生成请求。' : `保存仍待处理：${output?.saveError || '请检查逐项状态'}；没有新增生成请求。`); break;
        }
        case 'open-folder': await api('batch.openOutputDirectory', ds.outputId ? { outputId: ds.outputId } : { runId: selectedRun().id }); break;
      }
    } catch (error) { notice(error.message || '操作未完成，请检查状态。', d); }
    finally {
      d.busy = false; render();
      if (action === 'retry-chat' && current() === d && d.retry) {
        const editor = $('batch-content').querySelector?.('[data-batch-retry-field="prompt"]');
        editor?.focus({ preventScroll: true }); editor?.closest('.chat-retry-editor')?.scrollIntoView({ block: 'end' });
      }
    }
  }
  function reset() { state.projectId = null; state.batchId = null; state.versionId = null; state.drafts.clear(); state.createIds.clear(); state.pending.clear(); state.deleted.clear(); removedVersions.clear(); removedBatches.clear(); state.notice = ''; }
  document.addEventListener('keydown', event => {
    if (ui.view !== 'batch' || !event.target.dataset?.batchRetryField || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); return click({ batchAction: 'retry-cancel' }); }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); return click({ batchAction: 'retry-send' }); }
  });
  return { state, current, create, open, render, input, click, reconcile, reset };
}
