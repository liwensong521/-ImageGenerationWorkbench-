'use strict';

// Plain-JS feature boundary: IPC and shared presentation helpers are injected.
// Drafts, picker capabilities and uncertain submission IDs stay in session memory.
function createBatchUI({ $, data, ui, api, refresh, showView, escapeHtml: e, toast, confirmAction, renderTask, safeAssetUrl, formatTime }) {
  const state = { projectId: null, batchId: null, switching: false, tab: 'plan', versionId: null, archived: false, projectSearch: '', drafts: new Map(), conversations: new Map(), createIds: new Map(), pending: new Map(), deleted: new Map(), notice: '' };
  let renderedProjectId = null;
  const projects = () => data.projects || [];
  const rootProject = () => projects().find(p => p.id === state.projectId);
  const liveLists = () => (rootProject()?.materialBatches || []).filter(b => !b.deleted);
  const documentFields = ['draftVersionId', 'confirmedVersionId', 'generationVersionId'];
  const independent = () => Boolean(rootProject()?.functionBatches?.length);
  const project = () => {
    const p = rootProject(); if (!p?.materialBatches?.length) return p;
    const b = liveLists().find(b => b.id === state.batchId) || liveLists().find(b => b.id === p.activeBatchId) || liveLists()[0];
    if (!b) return p;
    const owner = p.functionBatches?.find(f => f.id === b.functionBatchId);
    const docs = owner ? Object.fromEntries(documentFields.map(key => [key, owner[key] ?? null])) : {};
    return { ...p, ...b, ...docs, id: p.id, name: p.name, materialBatchId: b.id, batchName: b.name };
  };
  const functionId = (p = project()) => p?.functionBatchId || p?.materialBatchId;
  const sameFunction = row => {
    if (!rootProject()?.functionBatches?.length) return sameBatch(row);
    const owner = row.functionBatchId || rootProject().materialBatches.find(b => b.id === row.materialBatchId)?.functionBatchId;
    return owner === functionId();
  };
  const functionLists = () => liveLists().filter(b => !rootProject()?.functionBatches?.length || b.functionBatchId === functionId());
  const scope = (p = project()) => p?.materialBatchId ? { materialBatchId: p.materialBatchId } : {};
  const draftKey = () => project()?.materialBatchId ? state.projectId + ':' + project().materialBatchId : state.projectId;
  const sameBatch = row => !project()?.materialBatches?.length || (row.materialBatchId || rootProject().materialBatches[0].id) === project().materialBatchId;
  function patchProject(p, patch) {
    const root = projects().find(row => row.id === p.id); if (!root) return;
    const b = root.materialBatches?.find(b => b.id === p.materialBatchId);
    const owner = root.functionBatches?.find(f => f.id === p.functionBatchId);
    if (owner) for (const key of documentFields) if (key in patch) owner[key] = patch[key];
    if (b) Object.assign(b, Object.fromEntries(Object.entries(patch).filter(([key]) => !owner || !documentFields.includes(key))));
    if (!b || root.activeBatchId === b.id) Object.assign(root, patch);
    Object.assign(p, patch);
  }
  const liveDocument = v => !v.deletedAt && !v.supersededBy;
  const versions = () => (data.planVersions || []).filter(v => v.projectId === state.projectId && sameFunction(v) && liveDocument(v)).sort((a, b) => b.version - a.version);
  // The document picker spans a whole function, but generation belongs to this list only.
  function currentInstruction(p = project()) {
    if (!p) return null;
    const rows = versions().filter(v => v.materialBatchId === p.materialBatchId);
    // Legacy non-list projects still display their selected document.
    if (!p.activeMaterialListId) return !p.materialLists && rows.find(v => v.id === (p.draftVersionId || p.confirmedVersionId));
    const exact = rows.filter(v => v.materialListId === p.activeMaterialListId);
    const ids = materials => JSON.stringify(materials.map(m => m.id).sort());
    const scoped = exact.length ? exact : rows.filter(v => !v.materialListId && p.materialLists?.length === 1 &&
      v.materialSnapshot?.materials?.length && ids(v.materialSnapshot.materials) === ids(p.materials || []));
    return scoped.find(v => v.id === p.draftVersionId) || scoped.find(v => v.id === p.confirmedVersionId) || scoped[0];
  }
  const unsavedInstruction = () => Boolean(current()?.documents.get(currentInstruction()?.id)?.dirty);
  const saveFirst = '指令文档还有未保存的修改，请先保存再更新。';
  // A split updates the same numbered document. Old chat links should open
  // its current contents, not expose the snapshots retained for past runs.
  function linkedDocument(id) {
    const rows = data.planVersions || [], seen = new Set();
    let row = rows.find(v => v.id === id);
    while (row && !row.deletedAt && row.projectId === state.projectId && sameFunction(row) && !seen.has(row.id)) {
      if (!row.supersededBy) return row;
      seen.add(row.id);
      row = rows.find(v => v.id === row.supersededBy && v.materialBatchId === row.materialBatchId && v.version === row.version);
    }
    return null;
  }
  const runs = () => (data.batchRuns || []).filter(r => r.projectId === state.projectId && sameFunction(r)).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  const models = kind => data.models.filter(m => m.kind === kind && m.enabled && data.providers.some(p => p.id === m.providerId && p.enabled));
  const version = () => allDeferred() ? null : versions().find(v => v.id === state.versionId) || versions().find(v => v.id === project()?.draftVersionId) || versions()[0];
  const active = task => ['queued', 'running'].includes(task.status);
  const locked = () => runs().some(r => ['running', 'pausing'].includes(r.status));
  const taskBusy = () => data.tasks.some(t => t.conversationId === project()?.conversationId && sameFunction(t) && active(t) && t.purpose !== 'batch');
  const projectActive = p => data.tasks.some(t => (t.projectId === p.id || t.conversationId === p.conversationId) && active(t)) || (data.batchRuns || []).some(r => r.projectId === p.id && ['running', 'pausing'].includes(r.status));
  const functionActive = () => data.tasks.some(t => (t.projectId === state.projectId || t.conversationId === project()?.conversationId) && sameFunction(t) && active(t)) || (data.batchRuns || []).some(r => r.projectId === state.projectId && sameFunction(r) && ['running', 'pausing'].includes(r.status));
  const maintenance = () => Boolean(ui.dataOperation || data.settings.maintenance);
  const clone = value => JSON.parse(JSON.stringify(value));
  const button = (action, label, disabled = false, extra = '', primary = false) => `<button type="button" class="button ${primary ? 'primary' : 'small'}" data-batch-action="${action}" ${extra} ${disabled ? 'disabled' : ''}>${label}</button>`;
  const field = (label, key, value, options = '') => `<label class="batch-field"><span>${label}</span><input data-batch-field="${key}" value="${e(value)}" ${options}></label>`;
  const area = (label, key, value, options = '') => `<label class="batch-field"><span>${label}</span><textarea rows="3" data-batch-field="${key}" ${options}>${e(value)}</textarea></label>`;
  const options = (rows, selected, label = r => r.name) => rows.map(row => `<option value="${e(row.id)}" ${row.id === selected ? 'selected' : ''}>${e(label(row))}</option>`).join('');
  function modelOptions(kind, selected) {
    const available = models(kind);
    const unavailable = selected && !available.some(m => m.id === selected);
    const prompt = unavailable ? '原模型不可用，请重新选择' : '请选择模型';
    return '<option value="">' + prompt + '</option>' + data.providers.filter(p => p.enabled).map(provider => {
      const rows = available.filter(m => m.providerId === provider.id);
      return rows.length ? '<optgroup label="' + e(provider.name) + '">' +
        options(rows, selected, m => m.name + ' · ' + provider.name) + '</optgroup>' : '';
    }).join('');
  }
  // Conversation, retry and item discussions have separate drafts. Only the
  // concrete selection goes to core; "inherit" is a UI-only value.
  function effortSettings(id) {
    const model = models('chat').find(m => m.id === id);
    const protocol = !model?.protocol || model.protocol === 'openai' ? 'openai-chat' : model.protocol;
    const info = model && typeof providerEnabledEfforts === 'function' && data.protocols?.find(p => p.id === protocol);
    const levels = info ? providerEnabledEfforts(info, model) : [];
    return { model, info, levels };
  }
  function effortAvailable(id, value) {
    return !value || value === 'inherit' || effortSettings(id).levels.includes(value);
  }
  function chatSettings(modelBindingId, value) {
    if (!effortAvailable(modelBindingId, value)) throw Error('原思考程度已不可用，请重新选择后发送。');
    return { modelBindingId, ...(value == null || value === 'inherit' ? {} : { reasoningEffort: value }) };
  }
  function effortField(draft, place, disabled) {
    const retry = place === 'retry', refine = place === 'refine';
    const id = retry || refine ? draft.modelId : draft.chatModel;
    const field = retry || refine ? 'reasoningEffort' : 'chatEffort';
    const { model, info, levels } = effortSettings(id);
    const stale = draft[field] && draft[field] !== 'inherit' && !levels.includes(draft[field]);
    if (!stale && (!info || !providerReasoningLevels(info, model.modelId).length)) return '';
    const attr = retry ? 'data-batch-retry-field' : refine ? 'data-batch-refine-field' : 'data-batch-field';
    const label = (retry ? '重新发送' : refine ? '单图讨论' : '项目对话') + '思考程度';
    const choices = info ? providerChatEffortOptions(info, model, draft[field]) : '<option value="inherit">供应商默认</option>';
    const invalid = stale ? '<option disabled selected>请重选档位</option>' : '';
    return '<label class="batch-chat-effort"><span>思考程度</span><select ' + attr + '="' + field + '" aria-label="' + label + '" ' +
      (disabled || (!levels.length && !invalid) ? 'disabled' : '') + '>' + choices + invalid + '</select></label>';
  }
  function current() {
    const p = project(); if (!p) return null;
    if (!state.drafts.has(draftKey())) {
      const confirmed = versions().find(v => v.id === (independent() ? p.generationVersionId : p.confirmedVersionId));
      state.drafts.set(draftKey(), { summary: p.summary || '', expectedCount: p.expectedCount ?? '', references: [...(p.referenceAssetIds || [])], chatPrompt: '', chatEffort: 'inherit', attachmentMode: 'new', selectionChoices: new Map(), materialSearch: '', materialGroup: '', materialOnlySelected: false, mobileResults: false, attachments: [], documentIds: [], chatModel: models('chat').find(m => m.vision)?.id || models('chat')[0]?.id || '', sidebarOpen: true, sidebar: p.draftVersionId || p.confirmedVersionId ? 'document' : 'materials', seenVersionId: p.draftVersionId || p.confirmedVersionId || null, seenMaterialsRevision: p.materialsRevision || 0, materialSelected: new Set((p.materials || []).filter(m => m.selected !== false).map(m => m.id)), materialsDirty: false, imageModel: confirmed?.confirmedModelBindingId || '', runVersionId: confirmed?.id || '', resultVersionId: confirmed?.id || '', resultVersionStates: new Map(), resultViewEpoch: 0, quality: '', batchSize: 4, mode: 'batch', directory: '', authorizationId: '', documentModel: confirmed?.confirmedModelBindingId || '', versionId: p.draftVersionId || p.confirmedVersionId || null, documents: new Map(), requests: new Map(), runGrants: new Map(), selected: new Set(), force: new Set(), links: {}, prepared: null, runId: null, busy: false, notice: '', summaryDirty: false, candidateText: null });
    }
    const draft = state.drafts.get(draftKey());
    if (p.functionBatchId && !draft.sharedConversation) {
      const key = p.id + ':' + p.functionBatchId;
      // Material selection stays with the list; documents and execution belong to its function.
      const fields = ['chatPrompt', 'planningOrigin', 'attachmentMode', 'attachments', 'documentIds', 'chatModel', 'chatEffort', 'messageScroll', 'busy', 'chatRequest', 'retry', 'retryDrafts', 'requests', 'versionId', 'documents', 'documentModel', 'seenVersionId', 'sidebar', 'focusPage', 'sidebarOpen', 'sidebarWide', 'mobileResults', 'tab', 'runVersionId', 'resultVersionId', 'resultVersionStates', 'resultViewEpoch', 'imageModel', 'quality', 'batchSize', 'mode', 'directory', 'authorizationId', 'runGrants', 'runId', 'prepared', 'selectionChoices', 'selected', 'force', 'links', 'runPanel', 'runPanelOpen', 'resultSearch', 'resultFilter', 'detailId', 'compareId', 'reuseOutputId', 'refineItemId', 'refinements', 'refinementFollow', 'edit', 'originalGroups', 'historyOpen'];
      if (!state.conversations.has(key)) state.conversations.set(key, Object.fromEntries(fields.map(field => [field, draft[field]])));
      const conversation = state.conversations.get(key);
      for (const field of fields) Object.defineProperty(draft, field, { enumerable: true, configurable: true, get: () => conversation[field], set: value => { conversation[field] = value; } });
      draft.sharedConversation = key;
    }
    draft.followResultVersion = id => switchResultVersion(draft, id, true);
    return draft;
  }
  function switchResultVersion(d, id, preserveEdit = false) {
    if (d.resultVersionId === id) return;
    d.resultVersionStates ||= new Map();
    if (d.resultVersionId) d.resultVersionStates.set(d.resultVersionId, { selected: d.selected, selectionChoices: d.selectionChoices });
    const saved = d.resultVersionStates.get(id);
    d.resultVersionId = id; d.resultViewEpoch = (d.resultViewEpoch || 0) + 1;
    d.selected = saved?.selected || new Set(); d.selectionChoices = saved?.selectionChoices || new Map();
    d.prepared = null; d.force.clear(); d.detailId = ''; d.compareId = ''; d.reuseOutputId = ''; d.refineItemId = ''; if (!preserveEdit) d.edit = null; d.originalGroups = null; d.runPanel = 'settings';
    if ($('batch-compare-dialog').open) $('batch-compare-dialog').close();
  }
  const selectedRun = () => runs().find(r => r.id === current()?.runId) || runs()[0];
  const runGrant = (run, d = current()) => d?.runGrants.get(run?.id);
  const runGrantPayload = (run, d = current()) => { const grant = runGrant(run, d); return grant ? { outputDirectory: grant.directory, outputAuthorizationId: grant.authorizationId } : {}; };
  const overridesFor = v => {
    const root = rootProject(), batches = root?.materialBatches || [];
    const batch = batches.find(row => row.id === (v.materialBatchId || batches[0]?.id));
    return batch?.instructionOverrides || (!batches.length ? project()?.instructionOverrides || [] : []);
  };
  const effectiveItems = v => {
    const overrides = new Map(overridesFor(v).filter(row => row.versionId === v.id).map(row => [row.itemId, row.finalPrompt]));
    return v.items.map(item => overrides.has(item.itemId) ? { ...item, finalPrompt: overrides.get(item.itemId) } : item);
  };
  const documentRevision = v => JSON.stringify([v.contentChecksum || '', v.updatedAt || '', v.planningRevision, v.questions, v.planningQuestions, v.commonRequirements, v.items, overridesFor(v).filter(row => row.versionId === v.id)]);
  const documentDraft = () => {
    const d = current(), v = version(); if (!d || !v) return null;
    const revision = documentRevision(v), cached = d.documents.get(v.id);
    if (!cached || (!cached.dirty && cached.sourceRevision !== revision)) d.documents.set(v.id, { commonRequirements: v.commonRequirements, items: clone(effectiveItems(v)), dirty: false, sourceRevision: revision });
    const draft = d.documents.get(v.id);
    draft.serverChanged = draft.sourceRevision !== revision;
    return draft;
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
  // A successful model reply is not proof of a saved edit or a generated image.
  function taskNotice(row) {
    switch (row.status) {
      case 'succeeded': return row.localPlanning ? '本地答复已处理，请核对下方回执。' : '本轮请求已完成，请查看回复和处理结果。';
      case 'failed': return '本轮请求失败，请查看对话中的错误详情。';
      case 'uncertain': return '本轮结果待核对，请先检查供应商记录与费用，请勿重复发送。';
      case 'cancelled': return '已取消本轮请求。已发出的请求仍可能计费，请核对供应商记录。';
      case 'queued': case 'running': return '请求已受理，正在整理你的需求。';
      default: return '请求状态待核对，请刷新记录，勿重复发送。';
    }
  }
  function setNotice(d, message, requestId = '') {
    d.notice = message;
    d.noticeRequestId = requestId;
  }
  function reconcile() {
    purgeDeleted();
    for (const [key, { table, row }] of state.pending) {
      const found = (data[table] || []).find(r => r.id === row.id);
      if (!found) data[table].push(row);
      else if (row.updatedAt && (!found.updatedAt || found.updatedAt < row.updatedAt)) data[table] = data[table].map(r => r.id === row.id ? row : r);
      else state.pending.delete(key);
    }
    const activeDraft = current(), processed = new Set();
    for (const d of state.drafts.values()) {
      // Lists in a function share requests, but not their local save receipts.
      // Resolve the banner per draft, before de-duplicating shared requests.
      if (d.noticeRequestId) {
        const task = data.tasks.find(t => t.requestId === d.noticeRequestId);
        if (task) setNotice(d, taskNotice(task), active(task) ? task.requestId : '');
      }
      for (const request of new Set([...d.requests.values(), d.chatRequest].filter(Boolean))) {
        if (processed.has(request)) continue;
        processed.add(request);
        const rows = data[request.table] || [];
        const row = rows.find(r => r.requestId === request.requestId) ||
          rows.find(r => r.id === request.accepted && (request.table === 'batchRuns' || !r.requestId));
        if (!row) continue;
        if (!request.accepted) {
          request.accepted = row.id;
          request.recovered = true;
          if (request.table === 'batchRuns') {
            d.runId = row.id;
            setNotice(d, '已按请求标识找回已受理记录；请核对原结果，未新增请求。');
          }
          if (request.draftAttachments) clearAcceptedChat(d, request);
          clearAcceptedRetry(d, request);
        }
        request.finished = !['queued', 'running', 'pausing', 'paused'].includes(row.status);
        const activeConversation = activeDraft === d || (activeDraft?.sharedConversation && activeDraft.sharedConversation === d.sharedConversation);
        if (request.followNewBatch && row.materialBatchId && row.materialBatchId !== request.payload?.materialBatchId && activeConversation && rootProject()?.materialBatches?.some(b => b.id === row.materialBatchId)) {
          request.followNewBatch = false; state.batchId = row.materialBatchId;
          state.versionId = current().versionId || project().draftVersionId || project().confirmedVersionId;
        }
      }
    }
  }
  function notice(message, d = current(), requestId = '') {
    if (d) setNotice(d, message, requestId); else state.notice = message;
    if (d === current()) { $('batch-notice').textContent = message; toast(message); }
  }
  async function sync(message, d = current(), inline = false, requestId = '') {
    // Keep the grid's next action clickable, including immediately after a folder grant.
    const ownsNotice = () => !requestId || d?.noticeRequestId === requestId;
    if (message && ownsNotice()) {
      if (inline && d) setNotice(d, message, requestId);
      else notice(message, d, requestId);
    }
    try { await refresh(); } catch {
      if (ownsNotice()) notice(`${message || '操作已受理'}；记录刷新失败，请刷新核对，勿重复提交。`, d, requestId);
    }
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
    for (const d of state.drafts.values()) {
      d.typedPreviewKey = null; d.planningPreview = null; d.visiblePlanPreviewKey = null;
      for (const request of d.requests.values()) request.followNewBatch = false;
    }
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
    const updated = await api('project.update', { id: p.id, ...scope(p), summary: d.summary, expectedCount: d.expectedCount === '' ? null : Number(d.expectedCount), referenceAssetIds: d.references });
    remember('projects', updated); d.summaryDirty = false;
  }
  function planFingerprint(payload) {
    const p = project();
    // Match the core's requirement history: only completed ordinary discussion.
    // A plan's own request/reply and streaming progress are not a new user intent.
    const discussions = new Set(data.tasks.filter(t => t.conversationId === p.conversationId && sameBatch(t) && t.status === 'succeeded' && t.snapshot?.kind === 'chat' && (t.purpose === 'planning-chat' || !t.purpose)).map(t => t.id));
    return JSON.stringify({ payload, materialListId: p.activeMaterialListId, materialsRevision: p.materialsRevision || 0, summary: p.summary, expectedCount: p.expectedCount, referenceAssetIds: p.referenceAssetIds, messages: data.messages.filter(m => discussions.has(m.taskId)).map(m => [m.role, m.content]) });
  }
  // Scope markers belong to the original answer, not to a later transport retry.
  function planningContext(p) {
    const draft = versions().find(v => v.id === (p.draftVersionId || p.confirmedVersionId));
    return { expectedMaterialsRevision: p.materialsRevision || 0, expectedListId: p.activeMaterialListId || null,
      expectedDraftId: p.draftVersionId || null, expectedPlanningRevision: draft?.planningRevision || null };
  }
  function planningOrigin(p) {
    const draft = versions().find(v => v.id === (p.draftVersionId || p.confirmedVersionId));
    return JSON.stringify([p.id, functionId(p), p.materialBatchId, planningContext(p), draft?.questions, draft?.planningQuestions, draft?.contentChecksum]);
  }
  function chatFingerprint(payload) {
    const { materialBatchId, expectedListId, expectedDraftId, expectedPlanningRevision, expectedMaterialsRevision, ...intent } = payload;
    return JSON.stringify(intent);
  }
  async function submit(method, payload, key, table, newIntent = false) {
    const d = current();
    reconcile();
    const fingerprint = key === 'plan' ? planFingerprint(payload) : key === 'chat' ? chatFingerprint(payload) : JSON.stringify(payload);
    let request = key === 'chat' ? d.chatRequest : d.requests.get(key);
    // A paused start is durable, not an in-flight transport retry. It still
    // owns its items; a separately confirmed, disjoint selection is new work.
    if (request?.accepted && !request.finished && ['start', 'original-start'].includes(key)) {
      const previous = runs().find(run => run.id === request.accepted);
      const ids = payload.itemIds || payload.selections?.map(row => row.itemId);
      if (previous?.status === 'paused' && ids?.length && request.fingerprint !== fingerprint &&
          !workspace.overlapsPaused(ids, payload.versionId)) request = null;
    }
    if (request?.accepted && !request.finished) { notice('请求已受理，可能产生费用，请勿重复发送；请刷新任务记录。'); return null; }
    if ((key === 'plan' || request?.recovered) && request?.accepted && request.fingerprint === fingerprint && !newIntent) {
      notice(key === 'plan' ? '已找回本次生成记录，请核对原结果；未新增模型请求。' : '已找回原请求记录，未新增请求；请核对原结果，修改需求后可提交新意图。'); return null;
    }
    if (request?.accepted && key.startsWith('retry:')) { notice('本次重新发送已受理，请核对结果，勿重复发送。', d); return null; }
    if (!request || request.fingerprint !== fingerprint || request.finished || (newIntent && request.accepted)) {
      request = { fingerprint, requestId: crypto.randomUUID(), table, ...(key === 'chat' ? { payload: clone(payload), followNewBatch: payload.attachmentMode === 'new' && Boolean(d.attachments.length || d.documentIds.length), draftPrompt: d.chatPrompt, draftAttachments: [...d.attachments], draftDocumentIds: [...d.documentIds] } : key.startsWith('retry:') ? { retryDraft: d.retry, retryKey: d.retry.key, retrySnapshot: retryFingerprint(d.retry) } : {}) }; d.requests.set(key, request);
      if (key === 'chat') d.chatRequest = request;
      if (method === 'project.material.chat') request.refineEpoch = d.resultViewEpoch;
    }
    if (table === 'tasks') d.noticeRequestId = request.requestId;
    try {
      // A transport retry follows the original list, not whichever list is now selected.
      const row = await api(method, { ...(key === 'chat' ? request.payload : payload), requestId: request.requestId });
      // A local no-op references the document, not a task: never enqueue or poll it.
      if (row?.unchanged) {
        d.requests.delete(key);
        if (key === 'chat') { clearAcceptedChat(d, request); d.chatRequest = null; }
        clearAcceptedRetry(d, request);
        await sync(row.notice || '当前指令已是最新，未发送模型请求。', d);
        return row;
      }
      if (!row?.id || (table === 'tasks' && row.requestId && row.requestId !== request.requestId)) throw new Error('未收到匹配的受理记录');
      request.accepted = row.id; remember(table, row);
      if (table === 'tasks') ui.acceptedTasks.set(row.id, row);
      else { d.runId = row.id; if (key === 'start' && d.authorizationId) d.runGrants.set(row.id, { directory: d.directory, authorizationId: d.authorizationId }); }
      if (key === 'chat') { clearAcceptedChat(d, request); d.typedPreviewKey = null; d.planningPreview = null; }
      clearAcceptedRetry(d, request);
      if (table === 'batchRuns') await sync('生成请求已受理，可在「执行历史」中查看进度', d, true);
      else if (row.localPlanning) await sync(taskNotice(row), d);
      else await sync(taskNotice(row), d, true, request.requestId);
      return row;
    } catch (error) {
      if (!request.accepted && table === 'batchRuns' && error.message?.startsWith('所选素材与已暂停的任务重叠')) {
        notice(error.message, d); return null;
      }
      const message = request.accepted ? '已确认受理，请核对聊天结果，勿重复发送。'
        : error.code === 'MATERIAL_SPLIT_CONFLICT' ? '未提交拆分：' + error.message + ' 本次未发送给模型，输入已保留。'
        : error.code === 'PROJECT_CONTEXT_LIMIT' ? `未提交：${error.message} 本次未发送给模型，草稿已保留，可继续编辑。`
          : `提交结果未确认：${error.message}。草稿已保留，未改内容时重试会核对原请求。`;
      if (table !== 'tasks') notice(message, d);
      else if (d.noticeRequestId === request.requestId) notice(message, d, request.requestId);
      return null;
    }
  }
  const retryFingerprint = r => JSON.stringify([r.prompt, r.modelId, r.reasoningEffort, r.attachments, r.documentIds]);
  function clearAcceptedRetry(d, request) {
    const r = request.retryDraft;
    if (!r || r.key !== request.retryKey) return;
    if (retryFingerprint(r) === request.retrySnapshot) { if (d.retry === r) d.retry = null; }
    else r.key = 'retry:' + crypto.randomUUID(); // Later unsent edits are a distinct explicit attempt.
  }
  function clearAcceptedChat(d, request) {
    if (d.chatPrompt === request.draftPrompt && JSON.stringify(d.attachments) === JSON.stringify(request.draftAttachments) && JSON.stringify(d.documentIds) === JSON.stringify(request.draftDocumentIds)) {
      d.chatPrompt = ''; d.planningOrigin = null; d.attachments = []; d.documentIds = []; d.attachmentMode = 'new';
    }
  }
  const materialsReady = () => {
    const p = project(), d = current();
    return Boolean(p?.materials?.length && d.materialSelected.size && !d.materialsDirty);
  };
  // Mirror core/planning-chat.cjs documentCommand: questions and negations remain discussion.
  const requestsDocument = prompt => /^(?:(?:请你|你帮我|帮我|给我|请|现在|直接)\s*)*(?:(?:根据|依据)(?:以上|上述|当前|这些)(?:需求|讨论|内容|素材清单)\s*)?(?:生成|整理|输出|编写|写出)\s*(?:一份\s*)?(?:可(?:供)?审阅的\s*)?(?:图片指令文档|生图指令文档|提示词文档|指令文档|图片指令|生图指令|文档)\s*(?:吧|把|谢谢|好吗)?[。.!！]?$/.test(prompt.trim());
  // Only a direct statement typed in this composer can spend; never a retry, attachment, or assistant response.
  const confirmsBatch = prompt => /^就按这个生成[。!！]?$/.test(prompt.trim());
  const localAnswer = (prompt, attachments, docs) => !attachments.length && !docs.length && /^(?:确认|就这样|按建议来|可以)[。!！]?$/.test(prompt.trim());
  const canSend = () => {
    const d = current(), m = models('chat').find(m => m.id === d?.chatModel);
    if (!d || d.busy || taskBusy() || project().archived || maintenance() || state.switching) return false;
    if (confirmsBatch(d.chatPrompt)) return !d.attachments.length && !d.documentIds.length;
    return localAnswer(d.chatPrompt, d.attachments, d.documentIds) ||
      Boolean(m && (d.chatPrompt.trim() || d.attachments.length || d.documentIds.length) && (!d.attachments.length || m.vision));
  };
  const canGenerate = () => Boolean(current()?.materialSelected.size && !current().busy && !unsavedInstruction() && !taskBusy() && !locked() && !project().archived && models('chat').some(m => m.id === current().chatModel));
  async function persistMaterials(p, d) {
    if (!d.materialsDirty) return;
    const updated = await api('project.materials.update', { projectId: p.id, ...scope(p), revision: d.seenMaterialsRevision, selectedIds: [...d.materialSelected] });
    remember('projects', updated); const saved = updated.materialBatches?.find(b => b.id === p.materialBatchId) || updated;
    d.materialsDirty = false; d.seenMaterialsRevision = saved.materialsRevision || 0;
    d.materialSelected = new Set((saved.materials || []).filter(m => m.selected !== false).map(m => m.id));
  }
  function handoffIssue(v, d = current()) {
    if (d.documents.get(v?.id)?.dirty) return '修改尚未保存，请先保存文档，再送入批量生成。';
    return validation(v, v.confirmedModelBindingId || (independent() ? d.documentModel : d.imageModel)).join(' ');
  }
  function syncResults() {
    const p = project(), d = current(), revision = p.materialsRevision || 0, latest = allDeferred() ? null : p.draftVersionId || p.confirmedVersionId || null;
    if (d.seenMaterialsRevision !== revision) {
      d.seenMaterialsRevision = revision; d.materialSelected = new Set((p.materials || []).filter(m => m.selected !== false).map(m => m.id));
      d.materialsDirty = false; d.sidebarOpen = true; d.sidebar = 'materials';
    }
    if (d.seenVersionId !== latest) {
      // Check the originating request before replacing a superseded result.
      // Browsing another document during the request must not steal focus.
      const next = latest && versions().find(v => v.id === latest && v.confirmedAt && v.sourceTaskId);
      const receipt = next && data.messages.find(m => m.taskId === next.sourceTaskId && m.planVersionId === next.id && m.materialSplit);
      const request = d.requests.get('refine:' + d.resultVersionId + ':' + d.refineItemId);
      if (receipt && state.tab === 'run' && d.runPanel === 'refine' && d.resultViewEpoch === request?.refineEpoch &&
          data.tasks.some(t => t.id === next.sourceTaskId && t.requestId === request?.requestId && t.status === 'succeeded')) {
        switchResultVersion(d, next.id);
        d.runVersionId = next.id; d.runPanel = 'split'; d.runPanelOpen = true;
        d.resultSearch = ''; d.resultFilter = 'all'; d.refineReview = null;
        setNotice(d, receipt.content); $('batch-notice').textContent = receipt.content;
      }
      d.seenVersionId = latest;
      if (allDeferred()) {
        state.versionId = null; d.versionId = null; d.prepared = null; d.sidebarOpen = true; d.sidebar = 'materials';
      } else if (latest) { state.versionId = latest; d.versionId = latest; d.sidebarOpen = true; d.sidebar = 'document'; }
    }
    if (allDeferred()) {
      d.runVersionId = ''; d.prepared = null;
      if (d.resultVersionId) switchResultVersion(d, '');
    } else if (independent() && state.tab === 'run') {
      const available = versions();
      if (!available.some(v => v.id === d.resultVersionId)) {
        const replacement = linkedDocument(d.resultVersionId);
        const fallback = [replacement?.id, p.generationVersionId, p.confirmedVersionId, p.draftVersionId]
          .find(id => available.some(v => v.id === id));
        switchResultVersion(d, fallback || available[0]?.id || '');
      }
    }
  }
  const generationId = () => allDeferred() ? null : current()?.resultVersionId || current()?.runVersionId || (independent() ? project()?.generationVersionId : project()?.confirmedVersionId);
  function executionProject() {
    const p = project(); if (!independent()) return p;
    const v = versions().find(v => v.id === generationId());
    const source = p.materialBatches.find(b => b.id === v?.materialBatchId);
    return { ...p, ...(source || {}), ...Object.fromEntries(documentFields.map(key => [key, p[key]])), id: p.id, name: p.name, materialBatchId: source?.id, batchName: source?.name, materials: v?.materialSnapshot?.materials || [], resultSelections: source?.resultSelections || {}, versionResultSelections: source?.versionResultSelections || {}, outputChoices: source?.outputChoices || {} };
  }
  const executionScope = (p = executionProject()) => scope(p);
  const executionSameBatch = row => !independent() ? sameBatch(row) : Boolean(executionProject()?.materialBatchId && (row.materialBatchId || rootProject().materialBatches[0]?.id) === executionProject().materialBatchId);
  function preparePayload() {
    const d = current();
    return { projectId: state.projectId, ...executionScope(), versionId: generationId(), versionMode: 'selected', modelBindingId: d.imageModel, quality: d.quality || undefined, batchSize: Number(d.batchSize), mode: d.mode, ...(d.directory && d.authorizationId ? { outputDirectory: d.directory, outputAuthorizationId: d.authorizationId } : {}) };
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
    return (run.items || []).some(item => {
      const s = itemStatus(run, item);
      return (['failed', 'uncertain'].includes(s.generationStatus) && !s.resolution && !s.skipped) ||
        s.saveStatus === 'failed' || (item.status === 'succeeded' && s.saveStatus !== 'saved');
    });
  }
  function validation(v, modelId) {
    if (!v) return ['请先生成并应用图片指令文档。'];
    const errors = [], m = models('image').find(m => m.id === modelId);
    if (!independent() && v.materialsRevision != null && (!materialsReady() || !v.materialsRevisionAligned && v.materialsRevision !== (project().materialsRevision || 0))) errors.push('素材清单已变化或选择尚未保存，请重新生成文档后送入批量生成。');
    if (!m) errors.push('请选择可用图片模型。');
    const labels = { scene: '画面要求', finalPrompt: '图片提示词', name: '名称' };
    if (!Number.isInteger(v.expectedCount) || v.expectedCount < 1 || v.expectedCount > 200 || v.items.length !== v.expectedCount) errors.push('图片数量必须明确，且与条目数一致（1–200）。');
    for (const q of questionRows(v.questions, v.planningQuestions)) errors.push('待澄清：' + q.number + '. ' + q.text);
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
  const runLabels = { queued: '排队中', running: '运行中', pausing: '暂停中', paused: '已暂停', completed: '已完成', cancelled: '已取消', failed: '失败' };
  function renderList() {
    const field = 'input[data-batch-field="projectSearch"]';
    const search = $('batch-content').querySelector(field);
    const focused = search && document.activeElement === search;
    const query = state.projectSearch.trim().toLowerCase();
    $('batch-project-header').hidden = true;
    const rows = projects().filter(p => Boolean(p.archived) === state.archived && (!query || p.name.toLowerCase().includes(query))).sort((a, b) => String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt)));
    $('batch-content').innerHTML = `<div class="r2-projects">
      <div class="page-heading"><h1>${state.archived ? '归档项目' : '聊天策划'}</h1>${button('new', '＋ 新建创作项目', maintenance(), '', true)}</div>
      <p class="page-description">从截图或需求文档开始，整理素材、审阅指令，再分批生成图片。</p>
      <div class="batch-toolbar">
        ${button('list-active', '最近项目', !state.archived, 'aria-pressed="' + !state.archived + '"')}
        ${button('list-archived', '归档项目', state.archived, 'aria-pressed="' + state.archived + '"')}
        <label class="batch-result-search"><span class="sr-only">搜索项目</span><input type="search" data-batch-field="projectSearch" placeholder="搜索项目名称…" value="${e(state.projectSearch)}"></label>
      </div><div class="batch-project-grid">${rows.map(p => {
      const v = data.planVersions.find(v => v.id === (p.draftVersionId || p.confirmedVersionId));
      const run = data.batchRuns.filter(r => r.projectId === p.id).slice(-1)[0];
      const saved = run ? data.batchOutputs.filter(o => o.runId === run.id && o.saveStatus === 'saved').length : 0;
      return `<article class="batch-project-card"><button type="button" class="batch-project-link" data-batch-project="${e(p.id)}"><h2>${e(p.name)}</h2><p>${p.instructionCount ?? v?.items?.length ?? 0} 条指令 · ${v ? `v${v.version}` : '暂无文档'}</p><p>${run ? `${e(runLabels[run.status] || run.status)} · 已保存 ${saved} / ${run.items?.length || 0}` : '尚未开始生成'}</p><time>${e(formatTime(p.updatedAt || p.createdAt))}</time></button>
        ${p.archived ? '' : button('archive', '归档', maintenance() || projectActive(p) || state.archivingId === p.id,
          'data-project-id="' + e(p.id) + '" aria-label="归档项目 ' + e(p.name) + '"')}</article>`;
    }).join('') || (query ? '<div class="empty-state">没有匹配的项目，请换个关键词。</div>' : '<div class="empty-state"><h2>这里还没有创作项目</h2><p>新建一个项目，或从工作台对话整理图片指令文档。</p></div>')}</div></div>`;
    if (focused) {
      const next = $('batch-content').querySelector(field);
      next?.focus({ preventScroll: true });
      next?.setSelectionRange(search.selectionStart, search.selectionEnd);
    }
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
    if (!m && !localAnswer(r.prompt, r.attachments, r.documentIds)) return '请选择当前可用的对话模型。';
    if (!effortAvailable(r.modelId, r.reasoningEffort)) return '原思考程度已不可用，请重新选择后发送。';
    if (r.attachments.some(id => !data.assets.some(a => a.id === id && !a.missing))) return '原图片附件缺失，请移除缺失附件后再重新发送。';
    if (r.documentIds.some(id => !(data.documents || []).some(doc => doc.id === id))) return '原文档附件不可用，请移除缺失附件后再重新发送。';
    if (r.attachments.length && !m.vision) return '请选择支持图片理解的当前模型，或移除截图。';
    if (!r.prompt.trim() && !r.attachments.length && !r.documentIds.length) return '请填写需求或保留附件。';
    return '';
  }
  const canRetry = () => Boolean(current()?.retry && !current().busy && !maintenance() && !project().archived && !functionActive() && !retryIssue(current().retry));
  function renderRetry(taskId) {
    const d = current(), r = d.retry;
    if (!r || r.taskId !== taskId) return '';
    const disabled = d.busy ? 'disabled' : '';
    return '<section class="chat-retry-editor" aria-label="编辑并重新发送"><h3>编辑并重新发送</h3><p class="field-help">将在当前讨论中新增一次请求，可能产生费用；原操作不会撤销，原消息和成果保留。</p>' +
      '<div class="chat-retry-body"><label class="batch-field"><span>重新发送的需求</span><textarea rows="4" maxlength="32000" data-batch-retry-field="prompt" ' + disabled + '>' + e(r.prompt) + '</textarea></label>' +
      '<div class="chat-attachments">' + attachmentCards(r.attachments, true, true) + '</div><div class="chat-documents">' + documentCards(r.documentIds, true, true) + '</div></div>' +
      '<div class="chat-retry-controls"><label class="chat-model"><span class="sr-only">重新发送使用的模型</span><select data-batch-retry-field="modelId" aria-label="重新发送使用的模型" ' + disabled + '>' + modelOptions('chat', r.modelId) + '</select></label>' + effortField(r, 'retry', d.busy) + button('retry-cancel', '取消', d.busy) + button('retry-send', '重新发送', !canRetry(), '', true) + '</div>' +
      (retryIssue(r) ? '<p class="chat-failure" role="status">' + e(retryIssue(r)) + '</p>' : '') + '<p class="chat-composer-help">Ctrl / ⌘ + Enter 重新发送 · Esc 取消 · 不影响下方输入草稿</p></section>';
  }
  function instructionState(p, d, v) {
    const stale = v.materialsRevision != null && (d.materialsDirty ||
      !v.materialsRevisionAligned && v.materialsRevision !== (p.materialsRevision || 0));
    if (!d.materialsDirty && v.confirmedAt && !d.materialSelected.size && p.activeMaterialListId) {
      // No inventory checkboxes were changed by confirming a single image.
      // Describe that scoped receipt without claiming the batch is ready.
      const receipt = data.messages.findLast(m => m.refinement?.confirmedAt && m.refinement.versionId === v.id &&
        m.refinement.confirmedRevision === p.materialsRevision && m.refinement.confirmedListId === p.activeMaterialListId);
      if (receipt && overridesFor(v).some(o => o.versionId === v.id && o.sourceTaskId === receipt.taskId &&
          o.itemId === receipt.refinement.itemId && o.finalPrompt === receipt.refinement.finalPrompt))
        return '单图指令已同步 · 清单未勾选素材';
    }
    return stale ? '素材已变化，请更新当前指令' : v.confirmedAt ? '已送入批量生成' : '草稿，待审阅';
  }
  function renderMaterials(full = false) {
    const p = project(), d = current(), rows = p.materials || [], readonly = d.busy || p.archived || locked() || taskBusy();
    const history = p.materialLists?.length ? '<label class="batch-field"><span>清单回复历史</span><select data-batch-field="materialListId" ' + (readonly || d.materialsDirty ? 'disabled' : '') + '>' + options(p.materialLists, p.activeMaterialListId, list => '回复 ' + list.number + ' · ' + list.materials.length + ' 项') + '</select></label>' : '';
    const groups = [...new Set(rows.map(m => m.group || '未分组'))];
    const filtered = rows.filter(m => (!d.materialGroup || (m.group || '未分组') === d.materialGroup) && (!d.materialOnlySelected || d.materialSelected.has(m.id)) && (!d.materialSearch || (m.name + (m.description || '')).toLowerCase().includes(d.materialSearch.toLowerCase())));
    const list = groups.map(group => {
      const items = filtered.filter(m => (m.group || '未分组') === group); if (!items.length) return '';
      return '<div class="material-group-heading">' + e(group) + '<small>' + items.length + ' 项</small></div>' + items.map(m => '<label class="material-row"><input type="checkbox" aria-label="选择' + e(m.name) + '" data-batch-material="' + e(m.id) + '" ' + (d.materialSelected.has(m.id) ? 'checked' : '') + ' ' + (readonly ? 'disabled' : '') + '><span class="material-symbol" aria-hidden="true">▧</span><span><strong>' + e(m.name) + '</strong><p>' + e(m.description || '') + '</p>' + (m.sourceAssetIds?.length ? '<small>来自 ' + m.sourceAssetIds.length + ' 张截图</small>' : '') + '</span></label>').join('');
    }).join('');
    const v = !allDeferred() && currentInstruction(p);
    const content = '<div class="material-tools">' + (full ? '' : history) + '<div class="materials-heading"><h3>这次，要做哪些素材？</h3><small>' + rows.length + ' 项</small></div><label class="batch-field"><span class="sr-only">搜索素材</span><input type="search" data-batch-field="materialSearch" value="' + e(d.materialSearch) + '" placeholder="搜索素材名称、描述…"></label><div class="material-filters"><label><span class="sr-only">素材分类</span><select data-batch-field="materialGroup"><option value="">全部分类</option>' + groups.map(g => '<option value="' + e(g) + '" ' + (d.materialGroup === g ? 'selected' : '') + '>' + e(g) + '</option>').join('') + '</select></label><label><input type="checkbox" data-batch-only-selected="true" ' + (d.materialOnlySelected ? 'checked' : '') + '> 仅已选</label></div></div><div class="material-list">' + (list || '<p class="field-help">' + (rows.length ? '没有匹配的素材，试试其他关键词。' : '上传截图，列出素材或直接生成图片提示词。') + '</p>') + (v ? '<p class="material-style"><strong>当前风格</strong> ' + e(v.commonRequirements || '未指定') + '</p><p class="material-instruction-state">指令修订 ' + v.version + ' · ' + instructionState(p, d, v) + '</p>' : '') + '</div>';
    const actions = '<footer class="materials-footer"><span>已选 <b>' + d.materialSelected.size + '</b> / ' + rows.length + ' 项<small>' + (d.materialsDirty ? '选择尚未保存' : '选择已保存') + '</small></span>' + button('save-materials', '保存选择', readonly || !d.materialsDirty) + button('generate', v ? '更新当前指令' : '生成图片指令', !canGenerate(), v ? 'title="只更新需要变更的条目，保留手动修改和已有图片"' : '', true) + (v ? button('generate-new', '整份重写（先预览）', !canGenerate()) : d.requests.get('plan')?.finished ? button('generate-new', '重试生成', !canGenerate()) : '') + '</footer>' + (unsavedInstruction() ? '<p class="field-help">' + saveFirst + '</p>' : '');
    if (!full) return '<article class="material-current-card" aria-label="当前素材与指令">' + content + actions + '</article>';
    return `<section class="material-stage" aria-label="当前素材与指令">
      <article class="material-current-card">${content}</article>
      <aside class="material-context" aria-label="清单与指令">
        <h2>清单与指令</h2>${renderMaterialPicker()}${history}
        <p class="field-help">此处勾选的素材用于整理指令，不会改变素材图片页的生图选择。</p>
        <label class="batch-field"><span>整理指令的对话模型</span>
          <select data-batch-field="chatModel" ${readonly ? 'disabled' : ''}>${modelOptions('chat', d.chatModel)}</select>
        </label>
        ${effortField(d, 'plan', readonly)}
        <p class="field-help">${v ? '更新保留已手改的条目。整份重写先看差异，应用前不覆盖。' : '首次整理会为本清单创建指令文档。'}整理可能产生对话费用，不会自动出图。</p>
        ${actions}
      </aside>
    </section>`;
  }
  function renderRequirements() {
    const p = project(), d = current();
    const readonly = d.busy || p.archived || maintenance() || taskBusy() || locked();
    const blocked = readonly || d.references.length >= 4;
    const choices = data.assets.filter(a => !a.missing && !d.references.includes(a.id));
    const calculated = Boolean(p.materialLists?.length);
    const count = calculated ? (p.materials || []).filter(m => m.selected !== false).length : d.expectedCount;
    const refs = d.references.map(id => `<div class="shared-reference">${attachmentCards([id])}
      ${button('remove-reference', '移除引用', readonly, 'data-asset-id="' + e(id) + '"')}</div>`).join('');
    return `<section class="shared-requirements" aria-label="共享需求">
      <h3>素材清单 V${e(p.number || 1)} 的共享需求</h3>
      ${area('需求摘要', 'summary', d.summary, 'maxlength="32000" ' + (readonly ? 'readonly' : ''))}
      ${field(calculated ? '预计数量（按已保存的选择计算）' : '预计数量（可选，1–200）', 'expectedCount', count,
        'type="number" min="1" max="200" ' + (calculated || readonly ? 'readonly' : ''))}
      ${button('save-summary', '保存共享需求', readonly, '', true)}
      <h3>共享生成参考图 · ${d.references.length} / 4</h3>
      <p class="field-help">分析截图不会自动用于出图。明确添加的参考图可供图片模型使用；添加或移除时会同时保存本页需求，不修改已有文档的引用。</p>
      <div class="shared-reference-list">${refs}</div>
      <label class="batch-field"><span>从我的图片中选择</span><select data-batch-field="referenceToAdd" ${blocked ? 'disabled' : ''}>
        <option value="">选择可用图片</option>${options(choices, d.referenceToAdd, a => a.fileName || a.id)}
      </select></label>
      <div class="batch-toolbar">${button('add-reference', '添加所选参考图', blocked || !choices.length)}
        ${button('import-reference', '导入并添加参考图', blocked)}</div>
    </section>`;
  }
  function renderSidebar() {
    const d = current();
    return '<aside class="chat-results" aria-label="项目工作区"' + (d.sidebarOpen ? '' : ' hidden') + '><header class="chat-results-heading"><div role="tablist" aria-label="工作区内容">' + [['materials', '当前素材'], ['document', '指令文档'], ['summary', '共享需求']].map(([tab, label]) => button('results-tab', label, false, 'data-tab="' + tab + '" role="tab" aria-selected="' + (d.sidebar === tab) + '"')).join('') + '</div><div>' + button('expand-results', d.sidebarWide ? '恢复' : '展开', false, 'aria-pressed="' + Boolean(d.sidebarWide) + '" aria-label="展开工作区"') + button('toggle-results', '收起', false, 'aria-label="收起工作区"') + '</div></header>' + (d.sidebar === 'summary' ? renderRequirements() : d.sidebar === 'document' ? '<section class="material-document-panel" aria-label="指令文档详情">' + renderDocument() + '</section>' : renderMaterialPicker() + renderMaterials()) + '</aside>';
  }
  function lastPlanningChange() {
    const p = project();
    return p && data.messages.findLast(m => m.conversationId === p.conversationId && m.role === 'assistant' &&
      sameBatch(m) && sameFunction(m) && !m.refinementItemId && ['saved', 'undone'].includes(m.planningReceipt?.status));
  }
  function allDeferred() {
    const p = project();
    if (!p || p.draftVersionId || !p.materials?.length || p.materials.some(m => m.selected !== false)) return false;
    const r = lastPlanningChange()?.planningReceipt;
    return r?.status === 'saved' && r.afterCount === 0;
  }
  function canUndoPlanning(taskId, d) {
    const item = lastPlanningChange(), p = project();
    const v = versions().find(row => row.id === item?.planningReceipt?.versionId);
    if (item?.planningReceipt?.versionId && (!v || v.confirmedAt || v.id !== p.draftVersionId ||
        (item.presentedPlanningRevision && item.presentedPlanningRevision !== v.planningRevision) ||
        (v.materialListId && v.materialListId !== p.activeMaterialListId) ||
        (v.materialsRevision != null && v.materialsRevision !== (p.materialsRevision || 0)) || runs().some(run => run.planVersionId === v.id))) return false;
    return Boolean(taskId && item?.taskId === taskId && item.planningReceipt?.status === 'saved' && item.planningReceipt.canUndo &&
      !p.archived && !maintenance() && !state.switching && !functionActive() && !d.materialsDirty && !d.documents.get(p.draftVersionId)?.dirty);
  }
  function receiptMarkup(message, d) {
    const r = message.role === 'assistant' && message.planningReceipt;
    if (!r) return '';
    const label = { saved: '变更已保存', 'not-applied': '未更新，保留原稿', noop: '未修改', undone: '已撤销' }[r.status];
    if (!label) return '';
    const facts = [label];
    if (r.status === 'saved') {
      if (r.afterCount === 0) facts.push('本轮没有要制作的素材');
      else if (r.ready && !r.pendingCount) facts.push('指令已就绪，尚未生图');
      else if (r.pendingCount) facts.push('剩余 ' + r.pendingCount + ' 题');
    }
    const undo = canUndoPlanning(message.taskId, d) ? button('undo-planning', '撤销本次修改', d.busy, 'data-task-id="' + e(message.taskId) + '"') : '';
    return '<div class="planning-receipt' + (r.status === 'not-applied' ? ' not-applied' : '') + '"><strong>' + e(facts.join(' · ')) + '</strong>' + undo + '</div>';
  }
  function planningPreviewInput(d, p) {
    if (p.archived || maintenance() || state.switching || functionActive() || d.materialsDirty || d.retry || d.attachments.length || d.documentIds.length) return null;
    const message = data.messages.findLast(m => m.conversationId === p.conversationId && sameFunction(m) && !m.refinementItemId);
    const receipt = message?.planningReceipt, v = version();
    if (!v || !message?.taskId || message.role !== 'assistant' || !sameBatch(message) || (message.status && message.status !== 'succeeded')) return null;
    const presented = message.planVersionId === v.id && v.planningRevision && message.presentedPlanningRevision === v.planningRevision;
    if (receipt ? receipt.status !== 'saved' || !receipt.ready || receipt.pendingCount || receipt.versionId !== v.id : !presented || v.validationErrors?.length) return null;
    if (message.presentedPlanningRevision && !presented) return null;
    if (p.draftVersionId !== v.id ||
        v.questions?.length || v.planningQuestions?.length || d.documents.get(v.id)?.dirty || !sameBatch(v) ||
        (v.materialListId && v.materialListId !== p.activeMaterialListId) ||
        (v.materialsRevision != null && v.materialsRevision !== (p.materialsRevision || 0))) return null;
    const itemIds = v.items.filter(i => d.materialSelected.has(i.itemId)).map(i => i.itemId);
    if (!itemIds.length || itemIds.length !== v.items.length || itemIds.length !== d.materialSelected.size || new Set(itemIds).size !== itemIds.length) return null;
    return { projectId: p.id, ...scope(p), materialListId: v.materialListId, versionId: v.id, itemIds,
      receiptTaskId: message.taskId, modelBindingId: d.documentModel || d.imageModel };
  }
  function planningPreviewMarkup(d, p) {
    const input = planningPreviewInput(d, p);
    if (!input) { d.planningPreview = null; d.visiblePlanPreviewKey = null; d.typedPreviewKey = null; return ''; }
    // The workspace helper is read-only and deduplicates identical reviews through every render.
    void workspace.planPreview(input, d);
    if (d.planningPreview?.accepted) { d.visiblePlanPreviewKey = null; return ''; }
    return '<section class="planning-review" aria-label="批量生成预览设置"><div class="batch-toolbar">' +
      '<label class="batch-field"><span>图片模型</span><select data-batch-field="documentModel" ' + (d.busy ? 'disabled' : '') + '>' + modelOptions('image', input.modelBindingId) + '</select></label>' +
      button('pick-directory', d.directory ? '更换输出目录' : '选择输出目录', d.busy || locked()) +
      '</div>' + workspace.renderPlanPreview(d) + '</section>';
  }
  async function sendPlanAuthorization(d, p) {
    const input = planningPreviewInput(d, p);
    if (!input || state.tab !== 'plan' || !d.planningOrigin || d.planningOrigin !== planningOrigin(p)) {
      notice('没有与当前清单匹配的可提交预览。请先核对选中范围、待答问题和最新指令；未发送图片请求。', d); return;
    }
    if (!d.typedPreviewKey || d.typedPreviewKey !== d.visiblePlanPreviewKey || !workspace.canPlanPreview(d, input)) {
      await workspace.planPreview(input, d);
      notice('尚未生图。请先核对当前范围、模型和输出目录，预览就绪后重新输入“就按这个生成”。', d); return;
    }
    const prompt = d.chatPrompt;
    d.typedPreviewKey = null;
    const accepted = await workspace.submitPlanPreview(d, input);
    if (accepted && d.chatPrompt === prompt) { d.chatPrompt = ''; d.planningOrigin = null; }
    render();
  }
  function renderPlan() {
    const p = project(), d = current(), messages = data.messages.filter(m => m.conversationId === p.conversationId && sameFunction(m) && !m.refinementItemId), m = models('chat').find(m => m.id === d.chatModel);
    const visionMissing = Boolean(d.attachments.length && !m?.vision), busyTasks = data.tasks.filter(t => t.conversationId === p.conversationId && sameFunction(t) && t.purpose !== 'batch' && active(t));
    const welcome = '<div class="chat-welcome"><div class="chat-welcome-icon" aria-hidden="true">✦</div><h2>素材助手</h2><p>上传游戏截图或需求文档，或直接告诉我你的想法。<br>可以先列出素材，也可以直接生成图片提示词。</p><div class="chat-starters">' + button('import-attachments', '＋ 上传截图，帮我分析', d.busy || p.archived) + button('starter-idea', '从一个想法开始', p.archived) + '</div></div>';
    const thread = messages.map(message => {
      const task = data.tasks.find(t => t.id === message.taskId), status = task?.status || message.status;
      const retry = message.role === 'assistant' && (!message.planningReceipt || message.planningReceipt.status === 'not-applied') && retrySource(message.taskId);
      const failure = message.role === 'assistant' && ['uncertain', 'failed', 'cancelled'].includes(status) ? '<p class="chat-failure" role="status">' + (status === 'uncertain' ? '本次请求结果待核对，请先检查供应商记录与费用，再决定是否重新发送。' : status === 'cancelled' ? '本次整理已取消。已发出的请求仍可能计费。' : '本次整理未完成，请检查模型设置后重试。') + (task?.error ? '<br><span class="chat-task-error">' + e(task.error) + '</span>' : '') + '</p>' : '';
      const partial = message.role === 'assistant' && ['uncertain', 'failed', 'cancelled'].includes(status) && message.rawReply ? '<details><summary>查看已收到的部分回复（未完成）</summary><pre>' + e(message.rawReply) + '</pre></details>' : '';
      const linked = message.role === 'assistant' && message.planVersionId ? linkedDocument(message.planVersionId) : null;
      const artifact = linked && (independent() || !linked.materialBatchId || liveLists().some(b => b.id === linked.materialBatchId)) ? linked : null;
      return '<article class="message ' + (message.role === 'user' ? 'user' : 'assistant') + '"><b>' + (message.role === 'user' ? '你' : '绘境') + '</b>' + (message.assetIds?.length ? '<div class="chat-attachments">' + attachmentCards(message.assetIds) + '</div>' : '') + (message.documentIds?.length ? '<div class="chat-documents">' + documentCards(message.documentIds) + '</div>' : '') + receiptMarkup(message, d) + '<div class="message-body">' + e(chatText(message)) + '</div>' + failure + partial + (message.role === 'assistant' && message.taskId === p.candidate?.taskId ? renderCandidate() : '') + (artifact ? '<button type="button" class="chat-artifact" data-batch-action="open-document" data-version-id="' + e(artifact.id) + '"><span aria-hidden="true">▤</span><span><strong>' + e(artifact.title || '图片指令文档') + '</strong><small>v' + artifact.version + ' · ' + (artifact.items?.length || 0) + ' 项 · 点击查看</small></span><span aria-hidden="true">↗</span></button>' : '') + (retry ? '<div class="chat-message-actions">' + button('retry-chat', '重试 / 编辑并重新发送', d.busy || p.archived || maintenance() || functionActive(), 'data-task-id="' + e(task.id) + '"') + '</div>' + renderRetry(task.id) : '') + '</article>';
    }).join('');
    return '<div class="chat-workspace ' + (d.sidebarOpen ? 'with-results ' : 'results-closed ') + (d.sidebarWide ? 'wide-results ' : '') + (d.mobileResults ? 'mobile-results' : '') + '"><section class="chat-main" aria-label="素材助手"><div class="chat-heading"><span>素材助手</span>' + button('mobile-results', d.mobileResults ? '返回对话' : '查看素材 / 指令', false, 'data-mobile-toggle="true"') + button('toggle-results', d.sidebarOpen ? '收起工作区' : '打开工作区') + '</div><div class="batch-messages" id="batch-messages" aria-live="polite">' + (messages.length ? thread : welcome) + planningPreviewMarkup(d, p) + (busyTasks.length ? '<p class="chat-progress" role="status">正在整理你的需求…</p>' : '') + '</div>' + (d.retry ? '<p class="chat-composer-retained" role="status">主输入草稿已保留 · 结束重新发送编辑后恢复</p>' : '') + '<div class="chat-composer"' + (d.retry ? ' hidden' : '') + '>' + (d.attachments.length ? '<div class="chat-attachments">' + attachmentCards(d.attachments, true) + '</div>' : '') + (d.documentIds.length ? '<div class="chat-documents">' + documentCards(d.documentIds, true) + '</div>' : '') + '<div class="chat-context-line">当前素材清单 V' + (p.number || 1) + ' · ' + d.materialSelected.size + ' 项已选素材' + (currentInstruction(p) ? ' · 指令修订 ' + currentInstruction(p).version : '') + '</div>' + area('继续讨论需求', 'chatPrompt', d.chatPrompt, 'maxlength="32000" placeholder="例如：按钮不要，晶石改成紫色，整理成重绘指令"') + (d.attachments.length || d.documentIds.length ? '<label class="attachment-mode"><span>这些附件用于</span><select data-batch-field="attachmentMode"><option value="new" ' + (d.attachmentMode === 'new' ? 'selected' : '') + '>新素材（默认，新建清单）</option><option value="current" ' + (d.attachmentMode === 'current' ? 'selected' : '') + '>补充当前批次（当前清单）</option></select></label>' : '') + '<div class="chat-composer-controls">' + button('import-attachments', '＋ 截图', d.busy || p.archived || d.attachments.length >= 12) + button('import-documents', '＋ 文档', d.busy || p.archived || d.documentIds.length >= 6, 'title="TXT、MD、DOCX、PDF，最多 6 份"') + '<label class="chat-model"><span class="sr-only">对话模型</span><select data-batch-field="chatModel" aria-label="对话模型">' + modelOptions('chat', d.chatModel) + '</select></label>' + effortField(d, 'chat', d.busy || p.archived) + button('send', '发送 ↑', !canSend(), '', true) + '</div>' + (visionMissing ? '<p class="chat-vision-hint" role="status">请选择支持图片理解的模型。<button type="button" class="link-button" data-view="providers">去设置中开启图片理解</button>；移除截图后可继续文字对话。</p>' : '<p class="chat-composer-help">截图最多 12 张 · 文档最多 6 份（TXT / MD / DOCX / PDF） · Enter 发送，Shift + Enter 换行 · 按供应商实际计费</p>') + '</div></section>' + renderSidebar() + '</div>';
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
    if (functionActive()) return '当前功能批次仍有活动任务，请等待任务结束后恢复。';
    if (!materialsReady()) return '请先保存素材选择，再恢复已有回复。';
    if (task.materialsRevision !== p.materialsRevision) return '素材清单已变化，已有回复已过期，请重新生成。';
    return '';
  }
  function questionRows(questions = [], structured = []) {
    if (structured?.length) return structured;
    return (questions || []).map((text, i) => ({ number: i + 1, text }));
  }
  function renderQuestions(questions, structured, draft = false) {
    const rows = questionRows(questions, structured);
    if (!rows.length) return '';
    const hint = draft ? '在聊天中按原编号回答，不必重新生成文档。“确认”仅接受已展示的明确建议，不会生图。' : '此回复还不是草稿，请先核对上方问题与错误。';
    return '<section class="plan-questions"><h3>待确认问题</h3><ol>' + rows.map(q =>
      '<li value="' + e(q.number) + '">' + e(q.text) + (q.recommendation?.text ? '<p>建议：' + e(q.recommendation.text) + '</p>' : '') + '</li>'
    ).join('') + '</ol><p class="field-help">' + hint + '</p></section>';
  }
  function rewriteIssue(taskId) {
    const p = project(), d = current(), c = p.candidate, preview = c?.rewritePreview;
    const v = currentInstruction(p);
    if (!preview || c.appliedVersionId || !taskId || c.taskId !== taskId || !v || v.id !== preview.versionId ||
        (preview.materialListId || null) !== (p.activeMaterialListId || null) ||
        (preview.materialsRevision || 0) !== (p.materialsRevision || 0) ||
        (preview.planningRevision || null) !== (v.planningRevision || null) ||
        (preview.contentChecksum || '') !== (v.contentChecksum || '')) return '清单或指令已变化，不能应用旧预览。';
    if (p.archived || functionActive() || maintenance()) return '请恢复项目并等待当前任务结束后再应用。';
    if (unsavedInstruction()) return saveFirst;
    if (d.materialsDirty || d.summaryDirty) return '有未保存的素材选择或需求，请先保存再核对预览。';
    return '';
  }
  function renderRewrite(c) {
    const preview = c.rewritePreview, v = versions().find(row => row.id === preview.versionId);
    const issue = rewriteIssue(c.taskId), changes = preview.changes || [];
    const diff = changes.map(change => '<details><summary>' + e(change.name || change.itemId || '通用要求') +
      '</summary><b>原指令</b><div class="message-body">' + e(change.before || '（无）') +
      '</div><b>新指令</b><div class="message-body">' + e(change.after || '（无）') + '</div></details>').join('');
    return '<section class="plan-candidate" aria-label="整份重写预览"><h3>整份重写预览' +
      (v ? ' · 指令 v' + e(v.version) : '') + '</h3><p class="field-help">' + changes.length +
      ' 处变化。展开查看原文和新文。应用会覆盖当前指令中的对应内容，包括手动修改；不会另建版本或生成图片。</p>' +
      diff +
      (issue ? '<p class="field-help">' + e(issue) + '</p>' : '') +
      button('apply-rewrite', '应用到当前指令', current().busy || Boolean(issue), 'data-task-id="' + e(c.taskId) + '"', true) + '</section>';
  }
  function renderCandidate() {
    const pending = project()?.candidate;
    if (pending?.rewritePreview && !pending.appliedVersionId) return renderRewrite(pending);
    const c = failedCandidate(); if (!c) return '';
    const task = data.tasks.find(t => t.id === c.taskId && t.projectId === project().id && t.conversationId === project().conversationId);
    const recoverable = Boolean(c.rawReply && task?.purpose === 'plan' && task.status === 'succeeded');
    return '<section class="plan-candidate" aria-label="已有回复诊断"><h3>已有回复尚未建立草稿</h3>' + renderErrors(c.errors) + renderQuestions(c.questions) + (recoverable ? '<p class="field-help">可尝试重新解析已收到的回复，不会发送新的模型请求。</p>' + button('recover-plan', '恢复已有回复为草稿', current().busy || maintenance() || Boolean(recoveryIssue(c.taskId)), 'data-task-id="' + e(c.taskId) + '"') + (recoveryIssue(c.taskId) ? '<p class="field-help">' + e(recoveryIssue(c.taskId)) + '</p>' : '') : '') + '</section>';
  }
  function renderErrors(errors = []) { return errors.length ? `<ul class="batch-errors">${errors.map(error => `<li>${e(typeof error === 'string' ? error : `${error.itemIndex == null ? '文档' : `第 ${error.itemIndex + 1} 项`} ${error.field || ''}：${error.message}`)}</li>`).join('')}</ul>` : ''; }
  function renderDocument(full = false) {
    const v = version(), d = current(), candidate = renderCandidate();
    const createButton = currentInstruction() ? '' : button('new-document', '新建空白指令文档', d.busy || functionActive() || project().archived || maintenance() || !d.materialSelected.size, 'title="从已选素材创建，不调用模型"');
    if (!v && allDeferred()) return deferredHistory();
    if (!v) return createButton + candidate + '<div class="empty-state"><h2>还没有图片指令文档</h2><p>上传截图，告诉我需要列出素材还是直接生成图片指令。</p></div>';
    const draft = documentDraft(), readonly = Boolean(v.confirmedAt || locked() || project().archived || d.busy);
    const docModel = v.confirmedModelBindingId || (independent() ? d.documentModel : d.imageModel);
    const errors = validation({ ...v, ...draft }, docModel);
    const source = v.materialSnapshot || project().materialBatches?.find(b => b.id === v.materialBatchId);
    const provenance = independent() && source ? '<p class="field-help">来源：素材清单 V' + e(source.number || '—') + ' · 保存生成时的素材内容</p>' : '';
    const draftMessage = draft.serverChanged && draft.dirty ? '助手已更新此草稿；你的未保存修改已保留，保存前请核对最新内容。' : draft.dirty ? '修改尚未保存。切换页面会保留本次会话草稿；导出仍是已保存版本。' : (v.materialListId ? '手动保存会更新当前指令，保留原版本号和历史图片。' : '在聊天中回答问题后，清单和草稿会同步更新。');
    const itemField = (item, label, key, multiline = false) => `<label class="batch-field"><span>${label}</span>${multiline ? `<textarea rows="3" data-batch-item="${e(item.itemId)}" data-item-field="${key}" ${readonly ? 'readonly' : ''}>${e(item[key])}</textarea>` : `<input data-batch-item="${e(item.itemId)}" data-item-field="${key}" value="${e(item[key])}" ${readonly ? 'readonly' : ''}>`}</label>`;
    return '<div class="document-scroll">' + provenance + candidate + renderQuestions(v.questions, v.planningQuestions, true) + `<div class="batch-toolbar"><label class="batch-field"><span>指令修订</span><select data-batch-field="versionId">${options(versions(), v.id, v => `v${v.version} · ${v.confirmedAt ? '已确认' : '草稿'}`)}</select></label><span class="status ${v.confirmedAt ? 'success' : 'unknown'}">${v.confirmedAt ? '已确认 · 只读' : errors.length ? '草稿 · 待完善' : '草稿 · 可确认'}</span>${createButton}${button('delete-document', '删除此版本', d.busy || functionActive() || project().archived || maintenance(), 'aria-label="删除当前指令版本"')}${button('export', '导出此版本 Markdown')}${v.confirmedAt ? button('fork', v.materialListId ? '修改当前指令' : '以此版本创建新草稿', locked() || d.busy || project().archived) : ''}</div><p id="batch-dirty" class="field-help">${draftMessage}</p><div class="batch-doc-layout"><aside class="batch-summary"><h2>公共要求与目录</h2>${area('公共要求', 'commonRequirements', draft.commonRequirements, readonly ? 'readonly' : '')}<ol>${draft.items.map((i, index) => {
      const title = e(i.group || '未分组') + ' · #' + e(i.number) + ' ' + e(i.name);
      return '<li>' + (full ? button('document-jump', title, false, 'data-item-index="' + index + '"') : title) + '</li>';
    }).join('')}</ol></aside><section><h2>${e(v.title)} · v${v.version}</h2><p>${draft.items.length} 张图片 · 每项 1 张 · 完整最终提示词见下方</p>${draft.items.map((item, index) => `<article class="batch-item" tabindex="-1"><div class="batch-item-heading"><h3>#${e(item.number)} ${e(item.name)}</h3></div><div class="batch-item-grid">${itemField(item, '名称', 'name')}${itemField(item, '分组', 'group')}${itemField(item, '图片尺寸', 'size')}<label class="batch-field"><span>张数</span><input value="1" readonly></label></div>${itemField(item, '画面要求', 'scene', true)}${itemField(item, '完整图片提示词', 'finalPrompt', true)}<div class="chat-attachments">${attachmentCards(item.referenceAssetIds || [])}</div><div class="batch-toolbar">${button('move-up', '上移', readonly || index === 0, `data-item-id="${e(item.itemId)}"`)}${button('move-down', '下移', readonly || index === draft.items.length - 1, `data-item-id="${e(item.itemId)}"`)}</div></article>`).join('')}</section></div>
</div><div class="batch-confirm"><label class="batch-field"><span>确认使用的图片模型</span><select data-batch-field="${independent() ? 'documentModel' : 'imageModel'}" ${v.confirmedAt || locked() ? 'disabled' : ''}>${modelOptions('image', docModel)}</select></label><p>确认仅交接，不自动出图。实际尺寸：${e([...new Set(draft.items.map(i => i.size))].join('、'))}。不支持的尺寸需在条目中明确修改。</p>${renderErrors(errors)}${renderErrors(v.validationErrors)}<div class="batch-toolbar">${button('save-document', v.materialListId ? '保存当前指令' : '保存修改', readonly || !draft.dirty, '', true)}${button('confirm', '送入批量生成', locked() || project().archived || d.busy || draft.dirty || errors.length > 0)}</div></div>`;
  }
  function renderRunItems(run, readOnly = false) {
    const d = current();
    const genLabel = { pending: '等待生成', queued: '等待生成', running: '生成中', succeeded: '已生成', failed: '明确失败', uncertain: '待核对：上游仍可能生成或计费', cancelled: '已取消', skipped: '已跳过' };
    const saveLabel = { pending: '等待保存', saving: '保存中', saved: '已保存', failed: '已生成，保存待处理', skipped: '保存已跳过' };
    return (run.items || []).map((item, index) => {
      const o = itemStatus(run, item), args = `data-item-id="${e(item.itemId)}"`, outArgs = `data-output-id="${e(o.id || '')}"`;
      const blocked = readOnly || ['running', 'pausing'].includes(run.status) || d.busy;
      return `<article class="batch-item"><h3>#${e(item.number || index + 1)} ${e(item.name || item.itemId)}</h3><p class="status ${o.generationStatus === 'uncertain' ? 'unknown' : ''}">${e(genLabel[o.generationStatus] || o.generationStatus)} · ${e(saveLabel[o.saveStatus] || o.saveStatus)}</p>${o.saveError ? `<p class="batch-errors">${e(o.saveError)}</p>` : ''}<p class="batch-path">${e(o.actualPath || o.plannedPath || '尚无保存路径')}</p><details><summary>查看本次提示词与请求</summary><pre>${e(item.finalPrompt || item.snapshot?.prompt || '')}</pre><p>requestId：${e(o.requestId || item.requestId)} · attemptId：${e(o.attemptId || item.attemptId)}</p></details><div class="batch-toolbar">${o.assetId ? `<button type="button" class="button small" data-preview-asset="${e(o.assetId)}">看图</button>` : ''}${o.saveStatus === 'failed' ? button('retry-save', '重试保存（不生图）', blocked, outArgs) + button('relocate-save', '更换目录补存', blocked, outArgs) : ''}${o.actualPath ? button('open-folder', '打开文件夹', false, outArgs) : ''}${['failed', 'pending', 'queued'].includes(o.generationStatus) ? button('skip', '明确跳过', blocked, args) : ''}${o.generationStatus === 'failed' ? button('redo', '明确新尝试', blocked, args) : ''}${o.generationStatus === 'succeeded' ? button('redo', '单张重做', blocked || o.saveStatus === 'failed', args) : ''}</div>${o.generationStatus === 'uncertain' && !o.resolution ? `<div class="batch-uncertain"><p>先核对供应商记录。普通继续不会重发此项；新尝试可能重复计费，旧记录和图片保留。</p><label class="batch-field"><span>关联已导入或已保存的可用图片</span><select data-batch-link="${e(item.itemId)}" ${readOnly ? 'disabled' : ''}><option value="">请选择已有图片</option>${options(data.assets.filter(a => !a.missing), d.links[item.itemId], a => a.fileName || a.id)}</select></label><div class="batch-toolbar">${button('resolve', '关联已有图并补存', blocked, `${args} data-resolution="link"`)}${button('resolve', '保留待核对并跳过', blocked, `${args} data-resolution="skip"`)}${button('resolve', '明确新尝试（可能重复计费）', blocked, `${args} data-resolution="retry"`)}</div></div>` : ''}</article>`;
    }).join('');
  }
  const workspace = createBatchWorkspace({ data, project: executionProject, rootProject, current, versions, runs, sameBatch: executionSameBatch, scope: executionScope, patchProject, api, remember, sync, notice, render, preparePayload, submit, confirmAction, locked, taskBusy, maintenance, $, e, button, modelOptions, effortField, chatSettings, safeAssetUrl, runLabels, renderRunItems, selectedRun, blockedRun, runGrant });
  function deferredHistory() {
    const history = versions().map(v => '<details><summary>' + e(v.title) + ' · v' + e(v.version) + '（历史，只读）</summary><ol>' +
      effectiveItems(v).map(item => '<li><strong>' + e(item.name) + '</strong><p>' + e(item.finalPrompt) + '</p></li>').join('') + '</ol></details>').join('');
    return '<section class="document-scroll"><h2>本轮没有要制作的素材</h2><p>清单仍保留。可重新选择素材，或在对话中撤销本次修改。</p>' +
      button('gallery', '项目图库') + history + '</section>';
  }
  const renderRun = () => allDeferred() ? deferredHistory() : workspace.renderRun();
  function restoreWorkspace() {
    const d = current(), p = project();
    state.versionId = d.versionId || p.draftVersionId || p.confirmedVersionId;
    $('batch-compare-dialog').close();
  }
  async function selectBatch(ds, createNew) {
    if (state.switching || maintenance()) return;
    const p = rootProject(), old = current(), originProjectId = p.id;
    if (createNew && p.archived || !createNew && !liveLists().some(b => b.id === ds.batchId)) return;
    cancelPendingBatchFollow(); state.switching = true;
    try {
      if (createNew) old.createBatchRequestId ||= crypto.randomUUID();
      const next = await api(createNew ? 'project.batch.create' : 'project.batch.select', createNew ? { projectId: p.id, materialBatchId: project().materialBatchId, requestId: old.createBatchRequestId } : { projectId: p.id, batchId: ds.batchId });
      remember('projects', next);
      if (createNew) old.createBatchRequestId = null;
      if (state.projectId !== originProjectId) return;
      state.batchId = next.activeBatchId; restoreWorkspace();
    } catch (error) { notice(error.message, old); }
    finally { state.switching = false; render(); }
  }
  async function manageFunction(ds, createNew) {
    if (state.switching || maintenance()) return;
    const p = rootProject(), old = current();
    if (createNew && p.archived) return;
    cancelPendingBatchFollow(); state.switching = true;
    try {
      if (createNew) old.createFunctionRequestId ||= crypto.randomUUID();
      const next = await api(createNew ? 'project.functionBatch.create' : 'project.functionBatch.select', createNew ? { projectId: p.id, requestId: old.createFunctionRequestId } : { projectId: p.id, functionBatchId: ds.functionBatchId });
      remember('projects', next);
      if (createNew) old.createFunctionRequestId = null;
      if (state.projectId !== p.id) return;
      state.batchId = next.activeBatchId; restoreWorkspace();
      state.tab = createNew ? 'plan' : current().tab || 'plan';
    } catch (error) { notice(error.message, old); }
    finally { state.switching = false; render(); }
  }
  async function deleteScope(isFunction) {
    const p = project(), d = current(), owner = functionId(p), batchId = p.materialBatchId;
    if (state.switching || d.busy || maintenance() || p.archived || (isFunction ? functionActive() : taskBusy() || locked())) return;
    const label = isFunction ? '当前功能批次' : '素材清单 V' + p.number;
    if (!await confirmAction('删除' + label, isFunction ? '此功能批次将从工作区移除，其中的对话和素材清单不再显示。已生成图片和历史请求快照保留。' : '此素材清单将从当前素材移除；指令文档、对话记录、已生成图片和执行历史保留。若没有其他清单，将创建一个空清单。', '删除')) return;
    state.switching = true; cancelPendingBatchFollow();
    try {
      const next = await api(isFunction ? 'project.functionBatch.delete' : 'project.batch.delete', { projectId: p.id, ...(isFunction ? { functionBatchId: owner } : { batchId }), confirm: true });
      remember('projects', next);
      for (const b of p.materialBatches || []) if (isFunction ? b.functionBatchId === owner : b.id === batchId) state.drafts.delete(p.id + ':' + b.id);
      if (isFunction) state.conversations.delete(p.id + ':' + owner);
      if (state.projectId === p.id && (isFunction ? p.materialBatches.some(b => b.id === state.batchId && b.functionBatchId === owner) : state.batchId === batchId)) { state.batchId = next.activeBatchId; restoreWorkspace(); }
      await sync(label + '已删除。', current());
    } catch (error) { notice(error.message, d); }
    finally { state.switching = false; render(); }
  }
  function renderMaterialPicker() {
    const p = project(), d = current();
    return '<div class="material-list-picker"><label class="batch-field"><span>素材清单</span><select data-batch-field="materialBatchId" aria-label="素材清单" ' + (state.switching ? 'disabled' : '') + '>' + options(functionLists(), p.materialBatchId, b => 'V' + b.number) + '</select></label>' + button('delete-material-list', '删除 V' + (p.number || 1), state.switching || d.busy || p.archived || taskBusy() || locked(), 'aria-label="删除当前素材清单"') + '</div>';
  }
  function renderBatchNavigation() {
    const p = project(), root = rootProject();
    const batches = root.functionBatches?.filter(b => !b.deleted);
    $('material-batch-tabs').innerHTML = '<span class="batch-nav-label">功能批次</span>' + (batches ? batches.map(b => button('select-function-batch', e(b.name || '批次 ' + b.number), state.switching, 'data-function-batch-id="' + e(b.id) + '" role="tab" aria-selected="' + (functionId() === b.id) + '"')).join('') : liveLists().map(b => button('select-batch', '批次 ' + b.number, state.switching, 'data-batch-id="' + e(b.id) + '" role="tab" aria-selected="' + (p.materialBatchId === b.id) + '"')).join('')) + button('new-function-batch', '新建功能批次', state.switching || p.archived) + button('delete-function-batch', '删除当前批次', state.switching || p.archived || functionActive());
  }
  // Navigation is presentation-only. Persist the existing plan/run contract,
  // never use a tab or a display number to change the selected document.
  function projectPage(d) {
    if (state.tab === 'run') return d.focusPage === 'history' ? 'history' : 'run';
    return d.focusPage === 'results' ? (d.sidebar === 'document' ? 'doc' : 'materials') : 'plan';
  }
  function renderProjectContext(p, d, page) {
    const active = rootProject().functionBatches?.find(f => f.id === functionId());
    const reply = p.materialLists?.find(row => row.id === p.activeMaterialListId);
    const bound = !allDeferred() && currentInstruction(p);
    const viewed = page === 'run' ? versions().find(v => v.id === generationId()) :
      page === 'doc' || (page === 'plan' && d.sidebarOpen && d.sidebar === 'document') ? version() : null;
    const status = p.archived ? '已归档 · 图片和历史保留' : locked() ? '运行中：请暂停并等待当前请求终态后修改文档' :
      d.materialsDirty || d.summaryDirty || d.documents.get(bound?.id)?.dirty ? '有未保存的修改' : '会话内保留草稿';
    const name = active ? active.name || '批次 ' + active.number : '批次 ' + (p.number || 1);
    const other = viewed && viewed.id !== bound?.id;
    const context = $('batch-project-state');
    context.innerHTML = `<span class="batch-scope-name" title="${e(name)}" data-function-id="${e(functionId() || '')}">${e(name)}</span>
      <span data-list-id="${e(p.materialBatchId || '')}" data-reply-id="${e(reply?.id || '')}">清单 V${e(p.number || 1)}${reply ? ' · 回复 ' + e(reply.number) : ''}</span>
      <span data-document-id="${e(bound?.id || '')}">${bound ? '指令 v' + e(bound.version) + (bound.confirmedAt ? ' · 已确认' : ' · 草稿') : '未绑定指令'}</span>
      ${other ? `<strong data-viewed-document-id="${e(viewed.id)}">正在浏览另一份指令 v${e(viewed.version)}</strong>` : ''}
      <small>${e(status)}</small>`;
    const tabs = [['plan', '素材助手'], ['materials', '当前素材'], ['doc', '指令文档'], ['run', '素材图片'], ['history', '执行历史']];
    $('batch-tabs').innerHTML = tabs.map(([tab, label]) =>
      `<button type="button" role="tab" aria-selected="${page === tab}" class="${page === tab ? 'active' : ''}" data-batch-action="tab" data-tab="${tab}">${label}</button>`).join('');
  }
  function renderPage(page) {
    if (page === 'history') return workspace.renderHistory(true, allDeferred());
    if (page === 'run') return renderRun();
    if (page === 'materials') return renderMaterials(true);
    if (page === 'doc') return '<section class="material-document-panel document-page" aria-label="指令文档详情">' + renderDocument(true) + '</section>';
    return renderPlan();
  }
  function render() {
    $('recent-projects').innerHTML = projects().filter(p => !p.archived).slice(-5).reverse().map(p => `<button type="button" class="recent-item" data-batch-project="${e(p.id)}">${e(p.name)}</button>`).join('');
    if (ui.view !== 'batch') return;
    const previousMessages = $('batch-content').querySelector('#batch-messages');
    const previousDraft = state.drafts.get(renderedProjectId);
    const scrollPanes = ['.material-list', '.document-scroll', '.batch-grid-scroll', '.batch-settings-body', '.refinement-body', '.batch-history-items', '.batch-summary', '.material-context', '.shared-requirements'];
    if (previousDraft) for (const selector of scrollPanes) { const pane = $('batch-content').querySelector(selector); if (pane) { previousDraft.paneScroll ||= {}; previousDraft.paneScroll[selector] = pane.scrollTop; if (selector === '.refinement-body') previousDraft.refinementFollow = pane.scrollHeight - pane.scrollTop - pane.clientHeight < 90; } }
    if (previousMessages?.clientHeight > 0 && previousDraft) previousDraft.messageScroll = {
      top: previousMessages.scrollTop,
      follow: previousMessages.scrollHeight - previousMessages.scrollTop - previousMessages.clientHeight < 90,
    };
    renderedProjectId = draftKey();
    const p = project(); $('batch-notice').textContent = current()?.notice || state.notice;
    if (!p) { renderList(); return; }
    const d = current(); syncResults(); renderBatchNavigation(); $('batch-project-header').hidden = false;
    $('batch-project-title').textContent = p.name;
    const page = projectPage(d);
    $('batch-project-actions').innerHTML = button('rename', '重命名', d.busy || p.archived) + (p.archived ? button('restore-project', '恢复项目', d.busy || maintenance() || projectActive(p)) : '') + button('delete-project', '删除项目', d.busy || maintenance() || projectActive(p));
    renderProjectContext(p, d, page);
    // Keep a focused input and its caret stable through state/stream refreshes.
    const focused = document.activeElement;
    const focusData = focused?.dataset && Object.keys(focused.dataset).some(k => k.startsWith('batch')) ? { dataset: { ...focused.dataset }, start: focused.selectionStart, end: focused.selectionEnd } : null;
    const scroll = $('batch-view').scrollTop;
    const content = renderPage(page);
    $('batch-content').innerHTML = content;
    for (const selector of scrollPanes) { const pane = $('batch-content').querySelector(selector); if (pane) pane.scrollTop = selector === '.refinement-body' && d.refinementFollow !== false ? pane.scrollHeight : d.paneScroll?.[selector] || 0; }
    if (focusData && previousDraft === d) {
      const control = [...$('batch-content').querySelectorAll('input,textarea,select')].find(el => Object.entries(focusData.dataset).every(([k, v]) => el.dataset[k] === v));
      if (control) { control.focus({ preventScroll: true }); if (typeof focusData.start === 'number' && control.setSelectionRange) control.setSelectionRange(focusData.start, focusData.end); }
    }
    const messages = $('batch-content').querySelector('#batch-messages');
    if (messages) messages.scrollTop = !d.messageScroll || d.messageScroll.follow ? messages.scrollHeight : d.messageScroll.top;
    $('batch-view').scrollTop = scroll;
  }
  function input(target) {
    if (target.dataset?.batchField === 'projectSearch' && !project()) {
      state.projectSearch = target.value; renderList(); return;
    }
    const d = current(); if (!d) return; const ds = target.dataset || {};
    if (workspace.input(target)) return;
    if (target.dataset.batchField === 'resultVersionId') { if (versions().some(v => v.id === target.value)) switchResultVersion(current(), target.value); render(); return; }
    if (ds.batchField === 'materialListId') return click({ batchAction: 'select-material-history', materialListId: target.value });
    if (ds.batchField === 'materialBatchId') return selectBatch({ batchId: target.value }, false);
    if (ds.batchRetryField && d.retry && ['prompt', 'modelId', 'reasoningEffort'].includes(ds.batchRetryField)) {
      if (ds.batchRetryField === 'modelId' && d.retry.modelId !== target.value) d.retry.reasoningEffort = 'inherit';
      d.retry[ds.batchRetryField] = target.value;
      if (ds.batchRetryField !== 'prompt') render();
    }
    if (ds.batchField) {
      const key = ds.batchField;
      if (key === 'runVersionId' && independent()) return;
      if (key === 'commonRequirements') { const doc = documentDraft(); if (doc && !version().confirmedAt && !locked() && !project().archived) { doc.commonRequirements = target.value; doc.dirty = true; } }
      else if (key === 'runId') { d.runId = d.chosenHistoryId = target.value; render(); const items = $('batch-content').querySelector('.batch-history-items'); if (items) items.scrollTop = 0; }
      else if (key === 'versionId') { state.versionId = target.value; d.versionId = target.value; d.sidebar = 'document'; d.sidebarOpen = true; render(); }
      else {
        if (key === 'chatModel' && d.chatModel !== target.value) d.chatEffort = 'inherit';
        d[key] = target.value;
        if (key === 'chatPrompt') {
          d.planningOrigin = target.value.trim() ? planningOrigin(project()) : null;
          d.typedPreviewKey = confirmsBatch(target.value) ? d.visiblePlanPreviewKey : null;
        }
        if (['documentModel', 'imageModel', 'quality', 'batchSize', 'mode'].includes(key)) d.typedPreviewKey = null;
        if (key === 'imageModel') { d.quality = ''; d.documentModel = d.imageModel; }
        if (key === 'documentModel' && !independent()) d.imageModel = d.documentModel;
        if (['chatModel', 'documentModel', 'materialSearch', 'materialGroup', 'resultSearch'].includes(key)) render();
        if (['summary', 'expectedCount'].includes(key)) d.summaryDirty = true;
        if (['imageModel', 'quality', 'runVersionId', 'batchSize', 'mode'].includes(key)) { d.prepared = null; render(); }
      }
    }
    if (ds.batchItem && !locked() && !version()?.confirmedAt && !project().archived) {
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
    const dirty = $('batch-dirty'), editedDocument = documentDraft();
    if (dirty && editedDocument?.dirty) dirty.textContent = editedDocument.serverChanged ? '助手已更新此草稿；你的未保存修改已保留，保存前请核对最新内容。' : '修改尚未保存；切换页面会保留当前会话草稿。';
    // Button state can update without replacing the input being typed into.
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="retry-send"]')) el.disabled = !canRetry();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="send"]')) el.disabled = !canSend();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="generate"], [data-batch-action="generate-new"]')) el.disabled = !canGenerate();
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="apply-rewrite"]')) el.disabled = d.busy || Boolean(rewriteIssue(el.dataset.taskId));
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="apply"]')) el.disabled = d.busy || locked() || project().archived || (!project().candidate?.plan && !d.candidateText);
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="confirm"]')) el.disabled = d.busy || locked() || project().archived || Boolean(documentDraft()?.dirty) || validation(version(), version()?.confirmedModelBindingId || (independent() ? d.documentModel : d.imageModel)).length > 0;
    for (const el of $('batch-content').querySelectorAll('[data-batch-action="save-document"]')) el.disabled = d.busy || locked() || Boolean(version()?.confirmedAt) || !documentDraft()?.dirty;
  }
  async function click(ds) {
    if (ds.batchProject) { await open(ds.batchProject); return; }
    const action = ds.batchAction;
    if (!action) return;
    if (action === 'new') { await create(); return; }
    if (['list', 'list-active', 'list-archived'].includes(action)) { cancelPendingBatchFollow(); state.projectId = null; state.archived = action === 'list-archived'; showView('batch'); render(); return; }
    if (action === 'archive') {
      const row = projects().find(p => p.id === ds.projectId);
      if (project() || !row || row.archived || maintenance() || projectActive(row) || state.archivingId) return;
      state.archivingId = row.id;
      try {
        if (!await confirmAction('归档项目', '归档「' + row.name + '」？保留图片、文档与执行记录。需要编辑时可在归档项目里恢复。', '归档')) return;
        if (project() || maintenance() || projectActive(row)) return;
        remember('projects', await api('project.archive', { id: row.id }));
        await sync('项目已归档，可在归档项目中恢复。', null);
      } catch (error) { notice(error.message || '归档未完成，请刷新后核对。', null); }
      finally { state.archivingId = ''; render(); }
      return;
    }
    const d = current(), p = project(); if (!d) return;
    if (action === 'tab') {
      d.typedPreviewKey = null; d.visiblePlanPreviewKey = null;
      state.tab = ['run', 'history'].includes(ds.tab) ? 'run' : 'plan';
      d.tab = state.tab;
      d.focusPage = ds.tab === 'history' ? 'history' : ['doc', 'materials'].includes(ds.tab) ? 'results' : null;
      if (ds.tab === 'history' && ds.runId && runs().some(r => r.id === ds.runId)) d.runId = ds.runId;
      if (d.focusPage === 'results') { d.sidebar = ds.tab === 'doc' ? 'document' : 'materials'; d.sidebarOpen = true; }
      if (ds.tab === 'plan') d.mobileResults = false;
      if (ds.tab === 'run') d.runPanelOpen = false;
      render(); api('project.update', { id: p.id, lastTab: state.tab }).catch(() => {}); return;
    }
    if (action === 'document-jump') {
      const item = $('batch-content').querySelectorAll('.batch-doc-layout article')[Number(ds.itemIndex)];
      item?.scrollIntoView({ block: 'start' });
      item?.focus({ preventScroll: true }); return;
    }
    if (allDeferred() && (workspace.handles(action) || ['prepare', 'start', 'redo', 'confirm'].includes(action))) {
      notice('本轮没有要制作的素材，不能提交历史版本。', d); return;
    }
    if (workspace.handles(action)) { await workspace.action(ds); return; }
    if (action === 'select-function-batch' || action === 'new-function-batch') { await manageFunction(ds, action === 'new-function-batch'); return; }
    if (action === 'delete-material-list' || action === 'delete-function-batch') { await deleteScope(action === 'delete-function-batch'); return; }
    if (action === 'select-batch' || action === 'new-batch') { await selectBatch(ds, action === 'new-batch'); return; }
    if (action === 'expand-results') { d.sidebarWide = !d.sidebarWide; render(); return; }
    if (action === 'mobile-results') { d.mobileResults = !d.mobileResults; d.sidebarOpen = true; render(); return; }
    if (action === 'toggle-results') { d.sidebarOpen = !d.sidebarOpen; d.mobileResults = d.sidebarOpen; render(); return; }
    if (action === 'results-tab') { d.sidebar = ['document', 'summary'].includes(ds.tab) ? ds.tab : 'materials'; d.sidebarOpen = true; render(); return; }
    if (action === 'open-document') {
      const artifact = (data.planVersions || []).find(v => v.id === ds.versionId && liveDocument(v) && v.projectId === p.id && sameFunction(v));
      if (!artifact) return;
      if (!independent()) {
        if (artifact.materialBatchId && !liveLists().some(b => b.id === artifact.materialBatchId)) return;
        if (!sameBatch(artifact)) await selectBatch({ batchId: artifact.materialBatchId }, false);
        if (!sameBatch(artifact)) return;
      }
      state.versionId = artifact.id; const target = current(); target.versionId = artifact.id; target.tab = 'plan'; target.focusPage = null; state.tab = 'plan'; target.sidebar = 'document'; target.sidebarOpen = true; target.mobileResults = true; render(); return;
    }
    if (action === 'preview-document') { await previewDocument(ds.documentId); return; }
    if (action === 'starter-idea') { if (!d.chatPrompt && !p.archived) d.chatPrompt = '我想制作一套'; render(); $('batch-content').querySelector('[data-batch-field="chatPrompt"]')?.focus(); return; }
    if (action === 'gallery') { cancelPendingBatchFollow(); ui.galleryProjectId = p.id; showView('gallery'); return; }
    if (action === 'export') { try { const result = await api('plan.exportMarkdown', { projectId: p.id, ...scope(p), versionId: version()?.id }); if (result?.saved) notice('此版本 Markdown 已导出。'); } catch (error) { notice(error.message); } return; }
    if (d.busy || maintenance()) return;
    const fromGrid = action === 'resume-next' || (action === 'pick-run-directory' && ds.resumeSource === 'grid');
    if (fromGrid) {
      const info = workspace.continuation();
      if (projectPage(d) !== 'run' || allDeferred() || p.archived || state.switching || functionActive() ||
          !info?.run || info.issue || info.run.id !== ds.runId || String(info.remaining) !== ds.pendingCount ||
          Boolean(info.needsDirectory) !== (action === 'pick-run-directory')) {
        notice('原任务状态或范围已变化，请在「执行历史」中核对。未发送新的图片请求。', d); return;
      }
      d.runId = info.run.id;
    }
    if (['apply', 'save-document', 'confirm', 'fork', 'archive', 'save-summary', 'import-reference', 'add-reference', 'remove-reference', 'move-up', 'move-down'].includes(action) && (locked() || p.archived)) { notice('请先暂停并等待当前请求终态，或恢复归档项目，再修改文档。'); return; }
    if (action === 'send' && confirmsBatch(d.chatPrompt)) {
      try { await sendPlanAuthorization(d, p); } catch (error) { notice(error.message || '提交状态未确认，请先检查已有记录。', d); }
      return;
    }
    const generateAllowed = canGenerate(), recoverIssue = action === 'recover-plan' ? recoveryIssue(ds.taskId) : '';
    if (recoverIssue) { notice(recoverIssue, d); return; }
    if (action === 'apply-rewrite') {
      const issue = rewriteIssue(ds.taskId);
      if (issue) { notice(issue, d); return; }
    }
    d.busy = true;
    try {
      switch (action) {
        case 'undo-planning': {
          if (!canUndoPlanning(ds.taskId, d)) { notice('本次修改不能撤销。请检查后续修改、未保存内容或执行状态。', d); break; }
          const next = await api('project.chat.undo', { projectId: p.id, ...scope(p), taskId: ds.taskId });
          if (next?.id !== p.id) throw Error('未收到撤销回执，请刷新后核对。');
          remember('projects', next); d.prepared = null;
          await sync('已撤销最近的自动修改，未发送图片请求。', d); break;
        }
        case 'retry-chat': {
          const source = retrySource(ds.taskId); if (!source || p.archived || functionActive()) break;
          d.retryDrafts ||= new Map();
          let r = d.retryDrafts.get(ds.taskId);
          if (!r || d.requests.get(r.key)?.accepted) {
            const attachments = [...(source.message.assetIds || [])];
            const viable = models('chat').filter(m => !attachments.length || m.vision);
            r = { taskId: ds.taskId, key: 'retry:' + crypto.randomUUID(), prompt: source.message.content || '', attachments, documentIds: [...(source.message.documentIds || [])], modelId: viable.find(m => m.id === source.task.snapshot.modelBindingId)?.id || viable.find(m => m.id === d.chatModel)?.id || viable[0]?.id || '' };
            // Preserve the original request, including a provider-default request
            // if a model default has been configured since it was sent.
            const model = viable.find(m => m.id === r.modelId);
            r.reasoningEffort = source.task.snapshot.reasoningEffort || (model?.reasoningEffort ? '' : 'inherit');
            d.retryDrafts.set(ds.taskId, r);
          }
          d.retry = r; break;
        }
        case 'retry-cancel': d.retry = null; break;
        case 'retry-remove-attachment': if (d.retry) d.retry.attachments = d.retry.attachments.filter(id => id !== ds.assetId); break;
        case 'retry-remove-document': if (d.retry) d.retry.documentIds = d.retry.documentIds.filter(id => id !== ds.documentId); break;
        case 'retry-send': {
          const r = d.retry, source = r && retrySource(r.taskId); if (!source || p.archived || functionActive()) break;
          const issue = retryIssue(r); if (issue) { notice(issue, d); break; }
          const documentRetry = source.task.purpose === 'plan' && !r.attachments.length && !r.documentIds.length && (r.prompt === source.message.content || requestsDocument(r.prompt));
          if ((documentRetry || requestsDocument(r.prompt)) && unsavedInstruction()) { notice(saveFirst, d); break; }
          const retryModel = chatSettings(r.modelId, r.reasoningEffort);
          if (d.materialsDirty) { await persistMaterials(p, d); if (current() !== d) break; }
          const previous = d.requests.get(r.key);
          if (previous && previous.retrySnapshot !== retryFingerprint(r)) r.key = 'retry:' + crypto.randomUUID();
          if (documentRetry) await submit('plan.generate', { projectId: p.id, ...scope(p), ...retryModel, prompt: r.prompt, autoApply: true, ...(source.task.snapshot?.planContext?.freshDocument ? { freshDocument: true } : {}) }, r.key, 'tasks');
          else await submit('project.chat', { projectId: p.id, ...scope(p), ...planningContext(project()), ...retryModel, prompt: r.prompt.trim() || (r.documentIds.length ? '请阅读这些文档，分析需要制作的素材。' : '请分析这些截图，识别需要制作的素材，并整理素材清单。'), attachmentMode: 'current', attachmentAssetIds: [...r.attachments], documentIds: [...r.documentIds] }, r.key, 'tasks'); break;
        }
        case 'delete-document': {
          const v = version();
          if (!v || p.archived || functionActive()) break;
          if (!await confirmAction('删除指令文档', '确定删除指令修订 v' + v.version + '？该版本的未保存修改也会移除；已生成图片与历史请求快照保留。', '删除此版本')) break;
          const saved = await api('plan.delete', { projectId: p.id, ...scope(p), versionId: v.id, confirm: true });
          const deletedAt = saved.updatedAt || new Date().toISOString();
          if (currentInstruction(p)?.id === v.id && d.requests.get('plan')?.finished) d.requests.delete('plan');
          remember('planVersions', { ...v, deletedAt, updatedAt: deletedAt });
          remember('projects', saved);
          const list = (independent() ? saved.functionBatches?.find(f => f.id === p.functionBatchId) : saved.materialBatches?.find(b => b.id === p.materialBatchId)) || saved;
          d.documents.delete(v.id); d.prepared = null;
          d.versionId = list.draftVersionId || list.confirmedVersionId || null;
          if (d.runVersionId === v.id) d.runVersionId = independent() ? '' : list.confirmedVersionId || '';
          if (d.resultVersionId === v.id) switchResultVersion(d, list.generationVersionId || list.confirmedVersionId || list.draftVersionId || '');
          d.resultVersionStates.delete(v.id);
          if (current() === d) state.versionId = d.versionId;
          await sync('指令修订 v' + v.version + ' 已删除，已生成图片与历史记录保留。', d);
          break;
        }
        case 'save-summary': await saveSummary(p, d); await sync('共享需求已保存。', d); break;
        case 'send': {
          if (taskBusy() || p.archived || state.switching || (!d.chatPrompt.trim() && !d.attachments.length && !d.documentIds.length)) break;
          const retryUnknown = d.chatRequest && !d.chatRequest.accepted && d.chatRequest.draftPrompt === d.chatPrompt;
          if (!retryUnknown && d.planningOrigin && d.planningOrigin !== planningOrigin(p)) {
            notice('清单或待答问题已变化。请按当前问题核对并编辑答案后重新发送；本次未更新。', d); break;
          }
          const model = models('chat').find(m => m.id === d.chatModel);
          if (!model && !localAnswer(d.chatPrompt, d.attachments, d.documentIds)) { notice('请先在设置中添加对话模型。', d); break; }
          if (d.attachments.length && !model.vision) { notice('截图分析需要支持图片理解的模型，请到设置中开启图片理解；普通文字对话仍可使用。', d); break; }
          const prompt = d.chatPrompt;
          const selectedChat = chatSettings(model?.id || '', d.chatEffort);
          if (requestsDocument(prompt) && unsavedInstruction() && !(d.attachmentMode === 'new' && (d.attachments.length || d.documentIds.length))) { notice(saveFirst, d); break; }
          if (d.materialsDirty) {
            await persistMaterials(p, d); if (current() !== d || d.chatPrompt !== prompt) break;
            d.planningOrigin = planningOrigin(project());
          }
          await submit('project.chat', { projectId: p.id, ...scope(p), ...planningContext(project()), ...selectedChat, prompt: d.chatPrompt.trim() || (d.documentIds.length ? '请阅读这些文档，分析需要制作的素材。' : '请分析这些截图，识别需要制作的素材，并整理素材清单。'), attachmentMode: d.attachmentMode, attachmentAssetIds: [...d.attachments], documentIds: [...d.documentIds] }, 'chat', 'tasks'); break;
        }
        case 'generate': case 'generate-new': {
          const planModel = chatSettings(d.chatModel, d.chatEffort);
          if (!generateAllowed) { notice(unsavedInstruction() ? saveFirst : taskBusy() ? '请求已受理，正在整理需求，请勿重复发送。' : !materialsReady() ? '请先选择需要制作的素材。' : locked() ? '请先暂停批量生成，再更新指令。' : p.archived ? '请先恢复归档项目。' : '请选择可用的对话模型。', d); break; }
          if (action === 'generate-new') {
            const target = currentInstruction(p);
            if (!target && !d.requests.get('plan')?.finished) break;
            if (!await confirmAction(target ? '整份重写预览' : '重试生成',
              target ? '将新增一次文字请求，可能产生费用。先预览差异，确认应用后才会覆盖当前指令 v' + target.version + '（包括手动修改）。保留已有图片，不会另建版本或生图。' :
                '这将新增一次文字请求，可能产生费用，不会生成图片。', target ? '生成预览' : '确认重试')) break;
            if (current() !== d || currentInstruction()?.id !== target?.id || unsavedInstruction() || functionActive()) break;
          }
          if (d.materialsDirty) { await persistMaterials(p, d); if (current() !== d) break; }
          if (d.summaryDirty) { await saveSummary(p, d); if (current() !== d) break; }
          await submit('plan.generate', { projectId: p.id, ...scope(p), ...planModel, autoApply: true, ...(action === 'generate-new' && currentInstruction() ? { freshDocument: true } : {}) }, 'plan', 'tasks', action === 'generate-new'); break;
        }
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
        case 'select-material-history': {
          if (locked() || p.archived || taskBusy() || d.materialsDirty) break;
          const saved = await api('project.materials.selectVersion', { projectId: p.id, ...scope(p), revision: p.materialsRevision, materialListId: ds.materialListId });
          remember('projects', saved); await sync('已切换清单回复历史；已有文档保持不变。', d); break;
        }
        case 'new-document': {
          if (currentInstruction(p) || locked() || p.archived || taskBusy() || !d.materialSelected.size) break;
          if (d.materialsDirty) await persistMaterials(p, d);
          d.createDocumentRequestId ||= crypto.randomUUID();
          const v = await api('plan.create', { projectId: p.id, ...scope(p), requestId: d.createDocumentRequestId });
          d.createDocumentRequestId = null; remember('planVersions', v); patchProject(p, { draftVersionId: v.id });
          d.versionId = v.id; d.sidebar = 'document'; d.sidebarOpen = true;
          if (current() === d) { state.versionId = v.id; state.tab = 'plan'; }
          await sync('已创建空白指令文档，未调用模型；请填写提示词后确认。', d); break;
        }
        case 'save-materials': {
          if (locked() || p.archived || taskBusy()) break;
          await persistMaterials(p, d); await sync('素材选择已保存。', d); break;
        }
        case 'recover-plan': case 'apply-rewrite': {
          const v = await api('plan.apply', { projectId: p.id, ...scope(p), recover: true, taskId: ds.taskId });
          remember('planVersions', v);
          if (p.candidate?.taskId === ds.taskId) p.candidate.appliedVersionId = v.id;
          if (!p.draftVersionId || !data.planVersions.some(row => row.id === p.draftVersionId && row.version > v.version)) patchProject(p, { draftVersionId: v.id });
          d.versionId = v.id; d.sidebar = 'document'; d.sidebarOpen = true;
          if (current() === d) { state.versionId = v.id; state.tab = 'plan'; }
          await sync(action === 'apply-rewrite' ? '已应用到当前指令 v' + v.version + '，保留已有图片，未新增模型请求。' : '已有回复已恢复为草稿，未新增模型请求；请审阅待确认问题。', d); break;
        }
        case 'apply': {
          if (p.candidate?.rewritePreview || unsavedInstruction()) break;
          const payload = { projectId: p.id, ...scope(p) }; if (d.candidateText != null) payload.candidate = JSON.parse(d.candidateText);
          const v = await api('plan.apply', payload); remember('planVersions', v); patchProject(p, { draftVersionId: v.id }); if (current() === d) { state.versionId = v.id; state.tab = 'plan'; } d.versionId = v.id; d.sidebar = 'document'; d.sidebarOpen = true; d.candidateText = null; await sync('候选已应用为新草稿，请审阅后确认。'); break;
        }
        case 'save-document': case 'fork': {
          const v = version(), doc = documentDraft(); if (!v || (v.confirmedAt && action !== 'fork') || (!doc.dirty && action !== 'fork')) break;
          if (doc.serverChanged && !await confirmAction('草稿已有新内容', '助手已更新当前草稿。你的本地修改基于更新前的内容，继续保存将以本地内容为准。', '保存本地修改')) break;
          const submitted = { commonRequirements: doc.commonRequirements, items: clone(doc.items) }, snapshot = JSON.stringify(submitted);
          const next = await api('plan.update', { projectId: p.id, ...scope(p), versionId: v.id, ...submitted });
          remember('planVersions', next); patchProject(p, { draftVersionId: next.id }); d.seenVersionId = next.id;
          const unchanged = d.documents.get(v.id) === doc && JSON.stringify({ commonRequirements: doc.commonRequirements, items: doc.items }) === snapshot;
          if (unchanged) {
            d.documents.delete(v.id);
            if (d.versionId === v.id) { d.versionId = next.id; if (current()?.documents === d.documents) state.versionId = next.id; }
          }
          await sync(next.version === v.version ? '已更新当前指令 v' + v.version + '，保留已有图片。' : '已保存为新版本，旧版本保留。', d); break;
        }
        case 'confirm': {
          const v = version(); if (!v) break;
          const issue = handoffIssue(v, d); if (issue) { notice(issue, d); break; }
          const viewEpoch = d.resultViewEpoch;
          const next = await api('plan.confirm', { projectId: p.id, ...scope(p), versionId: v.id, modelBindingId: v.confirmedModelBindingId || (independent() ? d.documentModel : d.imageModel) });
          remember('planVersions', next); patchProject(p, { confirmedVersionId: next.id, generationVersionId: next.id });
          if (!d.imageModel) d.imageModel = next.confirmedModelBindingId || d.documentModel || '';
          d.runVersionId = next.id;
          if (d.resultViewEpoch === viewEpoch) { switchResultVersion(d, next.id); d.tab = 'run'; d.focusPage = null; if (current() === d) state.tab = 'run'; }
          await sync('已将 v' + next.version + ' 送入批量生成，请检查配置后主动开始；尚未发送图片请求。', d); break;
        }
        case 'move-up': case 'move-down': {
          if (version()?.confirmedAt) break; const doc = documentDraft(); const from = doc.items.findIndex(i => i.itemId === ds.itemId), to = from + (action === 'move-up' ? -1 : 1);
          if (from >= 0 && to >= 0 && to < doc.items.length) { const [item] = doc.items.splice(from, 1); doc.items.splice(to, 0, item); doc.dirty = true; } break;
        }
        case 'import-reference': {
          if (d.references.length >= 4 || taskBusy()) break;
          const assets = await api('asset.import');
          if (!assets?.length) break;
          for (const a of assets) remember('assets', a);
          const next = [...new Set([...d.references, ...assets.map(a => a.id)])];
          if (next.length > 4) { notice('已导入图库，未添加引用。请从我的图片中选择，最多 4 张。', d); break; }
          d.references = next; d.summaryDirty = true; await saveSummary(p, d); await sync('共享参考图已保存。', d); break;
        }
        case 'add-reference': {
          if (taskBusy() || d.references.length >= 4) break;
          const asset = data.assets.find(a => a.id === d.referenceToAdd && !a.missing && !d.references.includes(a.id));
          if (!asset) { notice('请选择一张尚未引用的可用图片。', d); break; }
          d.references = [...d.references, asset.id]; d.referenceToAdd = ''; d.summaryDirty = true;
          await saveSummary(p, d); await sync('共享参考图已保存。', d); break;
        }
        case 'remove-reference': if (taskBusy() || !d.references.includes(ds.assetId)) break; d.summaryDirty = true; d.references = d.references.filter(id => id !== ds.assetId); await saveSummary(p, d); await sync('已移除共享引用；旧文档引用保持不变。'); break;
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
          if (action === 'pick-run-directory' && (!run || (ds.runId && ds.runId !== run.id))) break;
          const grant = await api('batch.pickDirectory', run ? { runId: run.id } : {});
          if (grant?.authorizationId) {
            if (run) { d.runGrants.set(run.id, grant); await sync('此批次目录已重新授权，未自动继续。', d, fromGrid); }
            else { d.typedPreviewKey = null; d.directory = grant.directory; d.authorizationId = grant.authorizationId; }
          } break;
        }
        case 'prepare': {
          if (locked()) break; await workspace.prepare(d); break;
        }
        case 'start': {
          const v = versions().find(v => v.id === generationId());
          if (locked() || !v?.confirmedAt || !d.prepared || !d.selected.size || !d.authorizationId || !d.imageModel) break;
          const viewEpoch = d.resultViewEpoch, payload = { ...preparePayload(), itemIds: [...d.selected], forceItemIds: [...d.force] };
          const count = d.prepared.items.filter(i => d.selected.has(i.itemId) && (!i.reusable || d.force.has(i.itemId))).length;
          if (!await confirmAction('授权本次批量生成', `版本 v${v.version}；模型 ${models('image').find(m => m.id === d.imageModel)?.name || d.imageModel}；选中 ${d.selected.size} 项，新增 ${count} 个请求；目录 ${d.directory}。供应商实际计费，旧图保留。`, '开始本次生成')) break;
          if (current() !== d || d.resultViewEpoch !== viewEpoch) break;
          await submit('batch.start', payload, 'start', 'batchRuns'); break;
        }
        case 'pause': case 'resume': case 'resume-next': case 'cancel': {
          const run = selectedRun(); if (!run) break;
          const operation = action === 'resume-next' ? 'resume' : action;
          if (operation === 'resume') {
            if (p.archived || allDeferred() || functionActive() || run.status !== 'paused' ||
                (ds.runId && ds.runId !== run.id) ||
                (workspace.pausedRuns(run.planVersionId).length > 1 && d.chosenHistoryId !== run.id)) {
              notice('请先在「执行历史」中选择并核对要继续的暂停记录。未发送新的图片请求。', d); break;
            }
            if (blockedRun(run)) { notice('请先处理失败或待核对项，并补存未保存的图片。', d); break; }
            if (run.outputNeedsSelection && !runGrant(run)) { notice('请先点击「重新选择此批次目录」为原任务授权。', d); break; }
          }
          if (action === 'cancel' && !await confirmAction('取消批次本地等待', '上游可能继续执行并计费；已发送请求保留待核对记录，未发送项停止。', '取消运行')) break;
          const next = await api('batch.' + operation, { runId: run.id, ...(operation === 'resume' ? runGrantPayload(run, d) : {}) });
          remember('batchRuns', next); await sync(operation === 'resume' ? '已继续原任务，请查看执行进度。' : '批次操作已记录，请检查逐项状态。', d, fromGrid); break;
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
  function reset() { state.projectSearch = ''; state.projectId = null; state.batchId = null; state.versionId = null; state.drafts.clear(); state.conversations.clear(); state.createIds.clear(); state.pending.clear(); state.deleted.clear(); state.notice = ''; }
  document.addEventListener('keydown', event => {
    if (ui.view !== 'batch' || !event.target.dataset?.batchRetryField || event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Escape') { event.preventDefault(); return click({ batchAction: 'retry-cancel' }); }
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) { event.preventDefault(); return click({ batchAction: 'retry-send' }); }
  });
  return { state, current, create, open, render, input, click, reconcile, reset };
}
