'use strict';

// A branch owns immutable, non-billable message pairs. The parent IDs describe
// provenance only: deleting the original conversation must not break a branch.
const crypto = require('node:crypto');
const fs = require('node:fs');
const { MAX_ATTACHMENTS } = require('./planning-chat.cjs');
const { MAX_DOCUMENTS } = require('./documents.cjs');
const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value);
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'uncertain']);
const hash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const scoped = row => row.projectId || row.purpose || row.runId || row.functionBatchId || row.materialBatchId ||
  row.refinementItemId || row.itemId || row.planVersionId || row.snapshot?.projectContext || row.snapshot?.planContext || row.snapshot?.refinement;
const unique = (rows, key) => [...new Set(rows.flatMap(row => row.role === 'user' ? row[key] || [] : []))];
const validIds = (values, limit) => Array.isArray(values) && values.length <= limit &&
  values.every(validId) && new Set(values).size === values.length;
const endpoint = snapshot => ({ providerId: snapshot.providerId, baseUrl: snapshot.baseUrl, ...(snapshot.localOnly ? { localOnly: true } : {}) });

function verifyTurn(task, user, assistant, fail) {
  const bad = (message, role) => !message || message.conversationId !== task.conversationId || message.role !== role ||
    message.taskId !== task.id || message.inherited || scoped(message) || typeof message.content !== 'string' ||
    !Number.isFinite(Date.parse(message.createdAt));
  if (scoped(task) || !['image', 'chat'].includes(task.snapshot?.kind) || !validId(task.snapshot.providerId) ||
      !task.snapshot.baseUrl || typeof task.snapshot.baseUrl !== 'string' || bad(user, 'user') || bad(assistant, 'assistant') ||
      task.userMessageId !== user.id || task.assistantMessageId !== assistant.id || user.status !== 'succeeded' ||
      assistant.status !== task.status || !user.content.trim() || user.content.length > 32000 || user.content !== task.snapshot.prompt ||
      task.snapshot.kind === 'image' && (user.documentIds?.length || !validIds(user.assetIds || [], 4) ||
        JSON.stringify(user.assetIds || []) !== JSON.stringify(task.snapshot.referenceAssetIds || [])) ||
      task.snapshot.kind === 'chat' && (assistant.assetIds?.length || assistant.documentIds?.length || task.snapshot.referenceAssetIds?.length) ||
      !validIds(user.assetIds || [], MAX_ATTACHMENTS) || !validIds(user.documentIds || [], MAX_DOCUMENTS)) {
    fail('原对话消息与任务不匹配，无法重新编辑。');
  }
}

// Track positions only for successful turns that attach something. A later
// revision may remove an ID's first occurrence, making its next occurrence
// authoritative. Text-only transcripts never rescan the accumulated history.
function attachmentHistory(prefix, field, fail) {
  const inherited = new Set(unique(prefix, field)), positions = new Map();
  return (at, current = [], sent = [], previous = [], succeeded) => {
    const first = [...positions.values()].map(entries => entries[0]).filter(entry => entry.at < at)
      .sort((a, b) => a.at - b.at || a.order - b.order);
    const expected = new Set([...inherited, ...first.map(entry => entry.id), ...current]);
    if (JSON.stringify([...expected]) !== JSON.stringify(sent)) fail('原对话附件与任务快照不匹配，无法重新编辑。');
    if (!succeeded) return;
    for (const id of previous) {
      const entries = positions.get(id);
      if (!entries) continue; // Inherited attachments always precede editable rows.
      entries.splice(entries.findIndex(entry => entry.at === at), 1);
      if (!entries.length) positions.delete(id);
    }
    current.forEach((id, order) => {
      if (inherited.has(id)) return;
      const entries = positions.get(id) || [];
      const entry = { id, at, order };
      if (!entries.length || entries.at(-1).at < at) entries.push(entry);
      else entries.splice(entries.findIndex(other => other.at > at), 0, entry);
      positions.set(id, entries);
    });
  };
}

function copyForHistory(row, snapshot) {
  return { role: row.role, content: row.content, createdAt: row.createdAt, status: 'succeeded', assetIds: row.assetIds || [],
    ...(row.role === 'user' ? { ...endpoint(snapshot), ...(row.documentIds?.length ? { documentIds: row.documentIds } : {}) } : {}) };
}

// The store returns insertion order (also preserved by backup), so equal times,
// clock changes and updates to an earlier reply cannot move the cut point.
function inheritedRows(conversation, rows, fail) {
  const inherited = rows.filter(row => Object.hasOwn(row, 'inherited'));
  if (!conversation.editFromTaskId && !inherited.length) return [];
  const invalid = () => fail('对话分支的历史上下文不完整，请检查备份或新建对话。');
  if (!validId(conversation.editFromTaskId) || !validId(conversation.editFromConversationId) ||
      conversation.editFromConversationId === conversation.id || scoped(conversation) ||
      !validId(conversation.editTaskId) || inherited.length % 2 || conversation.inheritedHash !== digest(inherited)) invalid();
  for (const [index, row] of inherited.entries()) {
    const user = index % 2 === 0;
    if (rows[index] !== row || row.inherited !== true || row.role !== (user ? 'user' : 'assistant') ||
        row.status !== 'succeeded' || typeof row.content !== 'string' || !Number.isFinite(Date.parse(row.createdAt)) ||
        !validIds(row.assetIds, user ? MAX_ATTACHMENTS : 0) || !validIds(row.documentIds || [], user ? MAX_DOCUMENTS : 0) ||
        user && (!row.content.trim() || row.content.length > 32000 || !validId(row.providerId) ||
          typeof row.baseUrl !== 'string' || !row.baseUrl) ||
        Object.keys(row).some(key => !['id', 'conversationId', 'inherited', 'role', 'content', 'createdAt', 'status', 'assetIds'].includes(key) &&
          !(user && ['documentIds', 'providerId', 'baseUrl', 'localOnly'].includes(key)))) invalid();
  }
  return inherited;
}

// All requests stay in billing/insertion order. Only a successful replacement
// advances a slot's head. Its old ID cannot be used to replace that slot again.
const replacement = task => Object.hasOwn(task, 'replaceTaskId');
const completedChat = task => task.status === 'succeeded' && task.snapshot.kind === 'chat';
function replay(tasks, byId, fail, beforeTurn) {
  const slots = [], heads = new Map();
  for (const task of tasks) {
    const replacing = replacement(task);
    const at = replacing ? heads.get(task.replaceTaskId) : slots.length;
    const target = slots[at]?.task;
    if (replacing && (!target || target.conversationId !== task.conversationId || !terminal.has(target.status) ||
        target.snapshot.kind !== task.snapshot.kind || scoped(task) || scoped(target) || !hash(task.replaceRequestHash) ||
        task.replaceLinkHash !== replacementLink(task, byId.get(task.userMessageId)))) fail('原位重发关联已变化，请检查对话记录。');
    beforeTurn?.(task, slots, at);
    if (replacing && task.status !== 'succeeded') continue;
    if (replacing) heads.delete(target.id);
    heads.set(task.id, at);
    slots[at] = { root: slots[at]?.root || task, task };
  }
  return { slots, heads };
}

// Keep stable row order even when timestamps collide or clocks move backwards.
// Never mutate the archived user/assistant records or alias their message IDs.
function visibleMessages(tasks, rows, fail) {
  const attempts = tasks.filter(replacement);
  if (!attempts.length) return rows;
  const affected = new Set(attempts.map(task => task.conversationId));
  const byId = new Map(rows.map(row => [row.id, row])), moved = new Map();
  const { slots } = replay(tasks.filter(task => affected.has(task.conversationId)), byId, fail);
  for (const { root, task } of slots) if (root !== task) {
    for (const key of ['userMessageId', 'assistantMessageId']) {
      const row = byId.get(task[key]);
      if (!row || row.taskId !== task.id || row.conversationId !== task.conversationId) fail('原位重发消息记录不完整。');
      moved.set(root[key], row);
    }
  }
  const hidden = new Set(attempts.flatMap(task => [task.userMessageId, task.assistantMessageId]));
  return rows.filter(row => !hidden.has(row.id)).map(row => moved.get(row.id) || row);
}

// Validate each snapshot against the visible prefix AT SUBMISSION, not the
// final projection: editing A later must not retroactively change what B sent.
function transcript(conversation, rows, tasks, fail) {
  const inherited = inheritedRows(conversation, rows, fail);
  const invalid = () => fail('原对话消息顺序或重发记录不完整，无法重新编辑。');
  if (rows.length !== inherited.length + tasks.length * 2) invalid();
  const byId = new Map(rows.map(row => [row.id, row]));
  const images = attachmentHistory(inherited, 'assetIds', fail), documents = attachmentHistory(inherited, 'documentIds', fail);
  let offset = inherited.length;
  const { slots, heads } = replay(tasks, byId, fail, (task, visible, at) => {
    const user = rows[offset++], reply = rows[offset++];
    if (!terminal.has(task.status) && !['queued', 'running'].includes(task.status)) invalid();
    verifyTurn(task, user, reply, fail);
    if (task.snapshot.kind !== 'chat') {
      if (replacement(task) && task.status === 'succeeded' && (!reply.assetIds?.length ||
          reply.assetIds.length !== task.snapshot.params?.n)) invalid();
      return;
    }
    const previous = visible[at]?.task;
    const old = previous && completedChat(previous) ? byId.get(previous.userMessageId) : null;
    if (replacement(task) && task.status === 'succeeded' && !reply.content.trim()) invalid();
    images(at, user.assetIds, task.snapshot.analysisAssetIds, old?.assetIds, completedChat(task));
    documents(at, user.documentIds, task.snapshot.documentIds, old?.documentIds, completedChat(task));
  });
  return { slots, heads, inherited, byId };
}

function prepareEdit({ store, assetPath, fail }, conversation, source, replace = false) {
  if (source.conversationId !== conversation.id || scoped(conversation) || scoped(source) ||
      store.list('projects').some(project => project.conversationId === conversation.id)) {
    fail('只能重新编辑当前创作工作台的普通对话消息。');
  }
  const tasks = store.list('tasks').filter(task => task.conversationId === conversation.id);
  if (tasks.some(task => ['queued', 'running'].includes(task.status))) fail('这段对话已有任务进行中，请等待完成。');
  if (!terminal.has(source.status)) fail('原任务状态不可用，无法重新编辑。');
  const rows = store.list('messages').filter(row => row.conversationId === conversation.id);
  const { slots, heads, inherited, byId } = transcript(conversation, rows, tasks, fail);
  const at = heads.get(source.id);
  if (at === undefined) fail('这条消息已被替换或重发未生效，请刷新后编辑当前消息。');
  const user = byId.get(source.userMessageId), reply = byId.get(source.assistantMessageId);
  if (!replace && source.snapshot.kind === 'image') return {};
  const prefix = [];
  if (source.snapshot.kind === 'chat') {
    for (const row of inherited) prefix.push(copyForHistory(row, row));
    for (const { task } of slots.slice(0, at)) if (completedChat(task)) {
      prefix.push(copyForHistory(byId.get(task.userMessageId), task.snapshot),
        copyForHistory(byId.get(task.assistantMessageId), task.snapshot));
    }
  }
  const attachmentAssetIds = unique(prefix, 'assetIds'), documentIds = unique(prefix, 'documentIds');
  const providers = new Map();
  for (const row of prefix) if (row.role === 'user') providers.set(JSON.stringify(endpoint(row)), endpoint(row));
  // Bind to current availability too. Deleted current-turn attachments may be
  // removed from the draft; immutable history must never be silently truncated.
  const images = unique([...prefix, user], 'assetIds').map(id => {
    const asset = store.get('assets', id);
    const available = asset && fs.existsSync(assetPath(asset));
    if (!available && attachmentAssetIds.includes(id)) fail('前文中的截图已删除或丢失，请恢复截图或新建对话。');
    return available ? [asset.id, asset.fileName, asset.sha256] : null;
  });
  const documents = unique([...prefix, user], 'documentIds').map(id => {
    const document = store.get('documents', id);
    if (!document && documentIds.includes(id)) fail('前文中的文档已删除，请恢复文档或新建对话。');
    return document ? digest(document) : null;
  });
  // New, even unsuccessful, attempts invalidate a stale replacement draft.
  // Replaying the original request ID is still safe and handled before this.
  const token = digest([source, user, reply, prefix, images, documents,
    ...(replace ? ['replace', tasks.map(task => task.id)] : [])]);
  return { prefix, editContext: { turnCount: prefix.length / 2, attachmentAssetIds, documentIds, providers: [...providers.values()], token } };
}

function requestHash(input) {
  return digest([input.conversationId, input.editFromTaskId, input.editContextToken, input.kind, input.prompt,
    input.providerId, input.modelBindingId, input.reasoningEffort, input.attachmentAssetIds, input.documentIds,
    input.confirmedProvider?.id, input.confirmedProvider?.baseUrl, input.confirmedProvider?.modelId, input.confirmedProvider?.protocol,
    input.confirmedProvider?.credentialRevision, input.confirmedProvider?.modelUpdatedAt]);
}

function replacementHash(input) {
  return digest([requestHash(input), input.replaceTaskId, input.referenceAssetIds,
    input.params?.size, input.params?.quality, input.params?.n]);
}

// Bind immutable links to the request. A damaged restore must not silently
// redirect a valid revision to another slot with the same attachment history.
// A cumulative snapshot alone cannot distinguish repeating an attachment
// on this turn from relying on an earlier turn that might later be replaced.
function replacementLink(task, user) {
  return digest([task.id, task.requestId, task.conversationId, task.userMessageId, task.assistantMessageId,
    task.replaceTaskId, task.replaceRequestHash, task.snapshot, user?.assetIds || [], user?.documentIds || []]);
}

function newBranch(input, prepared, taskId, prompt, createdAt, fail) {
  if (!prepared.editContext || input.editContextToken !== prepared.editContext.token) fail('原消息或附件已变化，请重新编辑并核对后再发送。');
  const id = crypto.randomUUID();
  const inherited = prepared.prefix.map(row => ({ ...row, id: crypto.randomUUID(), conversationId: id, inherited: true }));
  const origin = { editFromTaskId: input.editFromTaskId, editFromConversationId: input.conversationId };
  return { inherited, taskFields: { ...origin, editRequestHash: requestHash(input) },
    conversation: { id, title: '分支 · ' + prompt.slice(0, 40), createdAt, updatedAt: createdAt,
      ...origin, editTaskId: taskId, inheritedHash: digest(inherited) } };
}

function checkBranchBackup(maps, fail) {
  const branches = new Map(), replacementRequests = new Map();
  const invalid = () => fail('备份对话分支或原位重发关联无效。');
  for (const task of maps.tasks.values()) {
    if (['replaceTaskId', 'replaceRequestHash', 'replaceLinkHash'].some(key => Object.hasOwn(task, key))) {
      const conversation = maps.conversations.get(task.conversationId);
      if (!conversation || scoped(conversation) || !validId(task.replaceTaskId) ||
          Object.hasOwn(task, 'editFromTaskId') || !validId(task.requestId)) invalid();
      replacementRequests.set(task.requestId, task.id);
      if (task.snapshot.kind === 'image') {
        const reply = maps.messages.get(task.assistantMessageId);
        for (const id of reply?.assetIds || []) {
          const asset = maps.assets.get(id);
          // Explicitly deleted gallery images may be absent, never re-linked.
          if (asset && (asset.taskId !== task.id || asset.kind !== 'generated' ||
              asset.conversationId !== task.conversationId)) invalid();
        }
      }
      if (!branches.has(conversation.id)) branches.set(conversation.id, { conversation, rows: [], tasks: [] });
    }
  }
  for (const conversation of maps.conversations.values()) {
    if (['editFromTaskId', 'editFromConversationId', 'editTaskId', 'inheritedHash'].some(key => Object.hasOwn(conversation, key))) {
      if (!validId(conversation.editFromTaskId)) invalid();
      branches.set(conversation.id, { conversation, rows: [], tasks: [] });
    }
  }
  for (const row of maps.messages.values()) {
    const branch = branches.get(row.conversationId), owner = maps.tasks.get(row.taskId);
    if (owner && branches.has(owner.conversationId) && owner.conversationId !== row.conversationId) invalid();
    if (Object.hasOwn(row, 'inherited') && !branch) invalid();
    branch?.rows.push(row);
  }
  for (const task of maps.tasks.values()) {
    if (replacementRequests.has(task.requestId) && replacementRequests.get(task.requestId) !== task.id) invalid();
    const branch = branches.get(task.conversationId);
    if (['editFromTaskId', 'editFromConversationId', 'editRequestHash'].some(key => Object.hasOwn(task, key)) &&
        branch?.conversation.editTaskId !== task.id) invalid();
    branch?.tasks.push(task);
  }
  for (const { conversation, rows, tasks } of branches.values()) {
    transcript(conversation, rows, tasks, fail);
    if (!conversation.editFromTaskId) continue;
    const first = tasks[0], original = maps.tasks.get(conversation.editFromTaskId), parent = maps.conversations.get(conversation.editFromConversationId);
    if (first?.id !== conversation.editTaskId || first.snapshot.kind !== 'chat' || !hash(first.editRequestHash) ||
        first.editFromConversationId !== conversation.editFromConversationId || first.editFromTaskId !== conversation.editFromTaskId ||
        Boolean(parent) !== Boolean(original) || parent && (scoped(parent) || scoped(original) || original.conversationId !== parent.id ||
          original.snapshot.kind !== 'chat' || !terminal.has(original.status))) invalid();
  }
}

module.exports = { prepareEdit, newBranch, requestHash, inheritedRows, checkBranchBackup,
  visibleMessages, replacementHash, replacementLink };
