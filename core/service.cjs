const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { validateBaseUrl } = require('./network.cjs');
const { usageNumbers } = require('./openai.cjs');
const QUALITIES = ['auto', 'low', 'medium', 'high', 'standard', 'hd'];

const ACTIVE = new Set(['queued', 'running']);
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const now = () => new Date().toISOString();
const uid = () => crypto.randomUUID();
function fail(message) { throw Object.assign(new Error(message), { safe: true }); }
function text(value, label, max = 200, optional = false) {
  if (optional && (value === undefined || value === '')) return '';
  if (typeof value !== 'string' || !value.trim() || value.length > max) fail(`${label}不能为空，且最多 ${max} 个字符。`);
  return value.trim();
}
function id(value, label = '记录 ID') {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(value)) fail(`${label}无效。`);
  return value;
}
function imageType(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || bytes.length > MAX_IMAGE_BYTES) fail('图片为空、格式无效或超过 20 MB。');
  if (bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return { mimeType: 'image/png', ext: 'png' };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { mimeType: 'image/jpeg', ext: 'jpg' };
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return { mimeType: 'image/webp', ext: 'webp' };
  fail('仅支持 PNG、JPEG 和 WebP 图片。');
}

function createService({ store, vault, adapter, native = {}, emit = () => {} }) {
  let closed = false;
  let queue = Promise.resolve();
  const running = new Map();
  const pendingOperations = new Set();
  let maintenance = null;
  async function maintain(mode, operation) {
    if (maintenance || pendingOperations.size) fail('还有其他操作进行中，请完成后再进行备份或恢复。');
    if (running.size || store.list('tasks').some(task => ACTIVE.has(task.status))) fail('请先等待或取消所有任务，再进行备份或恢复。');
    maintenance = mode;
    changed();
    try { return await operation(); }
    finally { maintenance = null; changed(); }
  }
  const cancellation = () => Object.assign(new Error('已停止本地等待。供应商可能仍在执行或计费，请先核对上游记录。'), { safe: true, uncertain: true });
  const changed = () => { if (!closed) emit({ type: 'state.changed' }); };
  const get = (table, value) => {
    const record = store.get(table, id(value));
    if (!record) fail('记录已不存在，请刷新后重新选择。');
    return record;
  };
  const safeProvider = provider => ({ ...provider, hasKey: vault.has(provider.id) });
  const safeAsset = asset => ({ ...asset, url: `asset://local/${asset.id}`, missing: !fs.existsSync(assetPath(asset)) });
  function assetPath(asset) {
    if (typeof asset.fileName !== 'string' || !/^[a-zA-Z0-9_-]+\.(png|jpg|webp)$/.test(asset.fileName)) fail('本地素材路径无效。');
    return path.join(store.assetsDirectory, asset.fileName);
  }
  function apiKeyFor(providerId) {
    if (!vault.available()) fail('系统安全存储不可用，请检查系统账户后重试。');
    let key;
    try { key = vault.get(providerId); } catch { fail('密钥无法解密，请在供应商设置中重新填写。'); }
    if (!key) fail('请先为此供应商填写 API 密钥。');
    return key;
  }
  async function saveAsset(bytes, details) {
    const format = imageType(bytes);
    if (native.validateImage && !await native.validateImage(bytes)) fail('图片无法解码，请使用有效图片。');
    const assetId = uid();
    const asset = { id: assetId, fileName: `${assetId}.${format.ext}`, mimeType: format.mimeType,
      bytes: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      favorite: false, createdAt: now(), ...details };
    const target = assetPath(asset);
    fs.writeFileSync(target, bytes, { flag: 'wx', mode: 0o600 });
    try { store.put('assets', asset); } catch (error) { fs.rmSync(target, { force: true }); throw error; }
    return asset;
  }
  // A restart or restored snapshot is not evidence that an upstream request failed.
  function recoverInterruptedTasks() {
    store.transaction(() => {
      for (const task of store.list('tasks').filter(task => ACTIVE.has(task.status))) {
        const wasRunning = task.status === 'running';
        task.status = wasRunning ? 'uncertain' : 'failed';
        task.error = wasRunning ? '应用在请求期间退出。上游可能已处理或计费，请先核对供应商记录。' : '应用在发送前退出，此任务未发送。';
        task.updatedAt = now();
        store.put('tasks', task);
        // Corrupt or legacy orphan records must not prevent the workspace from opening.
        if (typeof task.assistantMessageId === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(task.assistantMessageId)) {
          const message = store.get('messages', task.assistantMessageId);
          if (message) store.put('messages', { ...message, status: task.status });
        }
      }
    });
  }
  recoverInterruptedTasks();

  function state() {
    return { providers: store.list('providers').map(safeProvider), models: store.list('models'),
      conversations: store.list('conversations').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      messages: store.list('messages'), tasks: store.list('tasks'), assets: store.list('assets').map(safeAsset),
      settings: { dataDirectory: store.directory, credentialStorageAvailable: vault.available(), maintenance } };
  }

  function saveProvider(input) {
    const providerId = input.id ? id(input.id, '供应商 ID') : uid();
    const old = store.get('providers', providerId);
    let baseUrl;
    try { baseUrl = validateBaseUrl(text(input.baseUrl, 'API 地址', 2048)); }
    catch { fail('API 地址必须是公开 HTTPS 基础地址，不能含凭证、查询参数或内部网络地址。'); }
    const provider = { id: providerId, name: text(input.name, '供应商名称', 80), baseUrl,
      protocol: 'openai', enabled: input.enabled !== false, createdAt: old?.createdAt || now(), updatedAt: now() };
    if (input.apiKey !== undefined && input.apiKey !== '') {
      if (typeof input.apiKey !== 'string' || input.apiKey.length > 8192 || /[\r\n]/.test(input.apiKey)) fail('API 密钥格式无效。');
      if (!vault.available()) fail('系统安全存储不可用，无法保存 API 密钥。');
      try { vault.set(providerId, input.apiKey); } catch { fail('无法安全保存密钥，请检查系统安全存储和数据目录。'); }
    }
    store.put('providers', provider);
    changed();
    return safeProvider(provider);
  }

  function saveModel(input) {
    const provider = get('providers', input.providerId);
    const modelBindingId = input.id ? id(input.id, '模型配置 ID') : uid();
    const old = store.get('models', modelBindingId);
    if (old && old.providerId !== provider.id) fail('模型的供应商归属不能更改，请新建模型配置。');
    if (!['chat', 'image'].includes(input.kind)) fail('请选择文字对话或图片生成能力。');
    const sizes = input.kind === 'image' ? (input.sizes || ['1024x1024', '1536x1024', '1024x1536']) : [];
    if (!Array.isArray(sizes) || sizes.length > 20 || sizes.some(size => typeof size !== 'string' || !/^(auto|[1-9]\d{1,4}x[1-9]\d{1,4})$/.test(size))) fail('尺寸请使用 1024x1024 格式或 auto。');
    if (input.kind === 'image' && !sizes.length) fail('请至少配置一种图片尺寸。');
    const maxImages = input.kind === 'image' ? (input.maxImages ?? 1) : 1;
    if (!Number.isInteger(maxImages) || maxImages < 1 || maxImages > 10) fail('单次张数上限应为 1 至 10。');
    const qualities = input.kind === 'image' ? (input.qualities ?? old?.qualities ?? []) : [];
    if (!Array.isArray(qualities) || qualities.length > QUALITIES.length || qualities.some(q => !QUALITIES.includes(q))) fail('画质列表只能使用 auto、low、medium、high、standard、hd。');
    const model = { id: modelBindingId, providerId: provider.id, name: text(input.name, '模型显示名称', 80),
      modelId: text(input.modelId, '上游模型 ID', 200), kind: input.kind, stream: input.kind === 'chat' && input.stream !== false,
      streamUsage: input.kind === 'chat' && input.streamUsage === true, qualities: [...new Set(qualities)],
      referenceImages: input.kind === 'image' && input.referenceImages === true, sizes: [...new Set(sizes)], maxImages,
      enabled: input.enabled !== false, createdAt: old?.createdAt || now(), updatedAt: now() };
    store.put('models', model); changed(); return model;
  }

  function createConversation(input) {
    const conversation = { id: uid(), title: input.title ? text(input.title, '对话标题', 100) : '新对话', createdAt: now(), updatedAt: now() };
    store.put('conversations', conversation); changed(); return conversation;
  }

  function submit(input) {
    const requestId = id(input.requestId, '请求标识');
    const previous = store.list('tasks').find(task => task.requestId === requestId);
    if (previous) return previous;
    const conversation = get('conversations', input.conversationId);
    if (store.list('tasks').some(task => task.conversationId === conversation.id && ACTIVE.has(task.status))) fail('这段对话已有任务进行中，请等待完成。');
    const provider = get('providers', input.providerId);
    const model = get('models', input.modelBindingId);
    if (!provider.enabled || !model.enabled || model.providerId !== provider.id) fail('供应商或模型已停用，或模型归属不匹配，请重新选择。');
    if (input.kind !== model.kind) fail('所选模型不支持当前创作类型。');
    const prompt = text(input.prompt, '提示词', 32000);
    const params = {};
    if (model.kind === 'image') {
      params.size = input.params?.size || model.sizes[0];
      params.n = input.params?.n ?? 1;
      if (!model.sizes.includes(params.size)) fail('所选尺寸不在模型支持的尺寸列表中。');
      if (!Number.isInteger(params.n) || params.n < 1 || params.n > model.maxImages) fail('图片张数超出模型配置的范围。');
      if (input.params?.quality) {
        if (!['auto', 'low', 'medium', 'high', 'standard', 'hd'].includes(input.params.quality)) fail('画质参数无效。');
        if (model.qualities?.length && !model.qualities.includes(input.params.quality)) fail('所选画质不在模型配置的范围中。');
        params.quality = input.params.quality;
      }
    }
    const referenceIds = input.referenceAssetIds || [];
    if (!Array.isArray(referenceIds) || referenceIds.length > 4 || new Set(referenceIds).size !== referenceIds.length) fail('最多选择 4 张不同的参考图。');
    if (referenceIds.length && !model.referenceImages) fail('当前模型不支持参考图，请移除参考图或更换模型。');
    const referenceImages = referenceIds.map(assetId => {
      const asset = get('assets', assetId);
      let bytes;
      try { bytes = fs.readFileSync(assetPath(asset)); } catch { fail('参考图文件已丢失，请重新导入。'); }
      imageType(bytes);
      return { bytes, mimeType: asset.mimeType, fileName: asset.fileName };
    });
    const apiKey = apiKeyFor(provider.id);
    const taskId = uid();
    const userMessageId = uid();
    const assistantMessageId = uid();
    const createdAt = now();
    const snapshot = { providerId: provider.id, providerName: provider.name, baseUrl: provider.baseUrl,
      modelBindingId: model.id, modelName: model.name, modelId: model.modelId, kind: model.kind,
      prompt, params, referenceAssetIds: [...referenceIds] };
    const task = { id: taskId, requestId, conversationId: conversation.id, userMessageId, assistantMessageId,
      status: 'queued', snapshot, createdAt, updatedAt: createdAt };
    // Only completed textual turns form context; image prompts and failed turns do not leak into chat history.
    const completedChatTasks = new Set(store.list('tasks').filter(t => t.conversationId === conversation.id && t.status === 'succeeded' && t.snapshot.kind === 'chat').map(t => t.id));
    const messages = store.list('messages').filter(m => m.conversationId === conversation.id && completedChatTasks.has(m.taskId))
      .map(m => ({ role: m.role, content: m.content }));
    messages.push({ role: 'user', content: prompt });
    store.transaction(() => {
      store.put('messages', { id: userMessageId, conversationId: conversation.id, role: 'user', content: prompt,
        taskId, assetIds: [...referenceIds], status: 'succeeded', createdAt });
      store.put('messages', { id: assistantMessageId, conversationId: conversation.id, role: 'assistant', content: '',
        taskId, assetIds: [], status: 'queued', createdAt });
      store.put('tasks', task);
      store.put('conversations', { ...conversation, title: conversation.title === '新对话' ? prompt.slice(0, 40) : conversation.title, updatedAt: createdAt });
    });
    changed();
    queue = queue.then(() => execute(task.id, { provider, model, apiKey, messages, referenceImages })).catch(() => {
      // Execution errors are recorded below; never write upstream exceptions or credentials to logs.
    });
    return task;
  }

  async function execute(taskId, request) {
    if (closed) return;
    let task = store.get('tasks', taskId);
    if (!task || task.status !== 'queued') return;
    let reply = get('messages', task.assistantMessageId);
    const currentProvider = store.get('providers', task.snapshot.providerId);
    const currentModel = store.get('models', task.snapshot.modelBindingId);
    if (!currentProvider?.enabled || !currentModel?.enabled || currentModel.providerId !== currentProvider.id) {
      store.transaction(() => {
        store.put('tasks', { ...task, status: 'failed', error: '等待期间供应商或模型被停用或删除，此任务未发送。', updatedAt: now() });
        store.put('messages', { ...reply, status: 'failed' });
      });
      changed();
      return;
    }
    task = { ...task, status: 'running', updatedAt: now() };
    store.transaction(() => { store.put('tasks', task); store.put('messages', { ...reply, status: 'running' }); });
    changed();
    const savedAssets = [];
    const controller = new AbortController();
    running.set(taskId, controller);
    request = { ...request, signal: controller.signal };
    try {
      let result;
      if (task.snapshot.kind === 'chat') {
        result = await adapter.chat({ ...request, onDelta: value => {
          if (closed || controller.signal.aborted) return;
          reply.content = String(value).slice(0, 2_000_000);
          store.put('messages', { ...reply, status: 'running' });
          emit({ type: 'task.delta', taskId, text: reply.content });
        } });
        if (closed) return;
        if (controller.signal.aborted) throw cancellation();
        reply.content = result.text;
      } else {
        result = await adapter.generate({ ...request, prompt: task.snapshot.prompt, params: task.snapshot.params });
        if (closed) return;
        if (!Array.isArray(result.images) || !result.images.length || result.images.length > 10) throw Object.assign(new Error('供应商未返回有效图片，请核对上游任务和费用。'), { safe: true, uncertain: true });
        let saveFailed = false;
        for (const image of result.images) {
          if (controller.signal.aborted) throw cancellation();
          try { savedAssets.push(await saveAsset(image.bytes, { kind: 'generated', taskId, conversationId: task.conversationId, snapshot: task.snapshot })); }
          catch { saveFailed = true; }
        }
        reply.assetIds = savedAssets.map(asset => asset.id);
        if (saveFailed) throw Object.assign(new Error('部分图片未能解码或保存，已保留可用结果。请核对供应商记录和本地存储。'), { safe: true, uncertain: true });
        if (savedAssets.length !== task.snapshot.params.n) throw Object.assign(new Error('已保存返回的图片，但数量与请求不同，请核对上游任务和费用。'), { safe: true, uncertain: true });
        reply.content = `已生成 ${savedAssets.length} 张图片`;
      }
      if (controller.signal.aborted) throw cancellation();
      store.transaction(() => {
        store.put('messages', { ...reply, status: 'succeeded' });
        store.put('tasks', { ...task, status: 'succeeded', usage: usageNumbers(result.usage), updatedAt: now() });
        const conversation = get('conversations', task.conversationId);
        store.put('conversations', { ...conversation, updatedAt: now() });
      });
    } catch (error) {
      if (closed) return;
      // A later image download can fail after earlier images succeeded. Keep
      // every recoverable paid result while leaving the overall task uncertain.
      if (Array.isArray(error.partialImages)) {
        for (const image of error.partialImages.slice(0, 10)) {
          try { savedAssets.push(await saveAsset(image.bytes, { kind: 'generated', taskId, conversationId: task.conversationId, snapshot: task.snapshot })); }
          catch { /* Keep processing the other returned images. */ }
        }
      }
      if (controller.signal.aborted) error = cancellation();
      const status = error.uncertain === false ? 'failed' : 'uncertain';
      const errorMessage = error.safe === true && !String(error.message).includes(request.apiKey)
        ? error.message : '请求未完成。请核对供应商任务记录和费用，再决定是否重新提交。';
      store.transaction(() => {
        store.put('tasks', { ...task, status, error: errorMessage, updatedAt: now() });
        store.put('messages', { ...reply, assetIds: savedAssets.map(asset => asset.id), status });
      });
    } finally { running.delete(taskId); changed(); }
  }

  const handlers = {
    'state.get': state,
    'provider.save': saveProvider,
    'provider.delete': input => {
      const provider = get('providers', input.id);
      vault.delete(provider.id);
      store.transaction(() => { store.delete('providers', provider.id); for (const model of store.list('models').filter(m => m.providerId === provider.id)) store.delete('models', model.id); });
      changed(); return { deleted: true };
    },
    'provider.test': async input => {
      const provider = get('providers', input.id);
      const apiKey = apiKeyFor(provider.id);
      try { return await adapter.testConnection({ provider, apiKey }); }
      catch (error) {
        if (error.safe === true && !String(error.message).includes(apiKey)) throw error;
        fail('连接检查未通过，请检查 API 地址、网络、密钥和模型列表接口权限。');
      }
    },
    'model.save': saveModel,
    'model.delete': input => { get('models', input.id); store.delete('models', input.id); changed(); return { deleted: true }; },
    'conversation.create': createConversation,
    'conversation.rename': input => { const c = get('conversations', input.id); const updated = { ...c, title: text(input.title, '对话标题', 100) }; store.put('conversations', updated); changed(); return updated; },
    'conversation.delete': input => {
      const conversation = get('conversations', input.id);
      if (store.list('tasks').some(t => t.conversationId === conversation.id && ACTIVE.has(t.status))) fail('请等待这段对话的任务结束后再删除。');
      store.transaction(() => {
        for (const table of ['messages', 'tasks']) for (const item of store.list(table).filter(item => item.conversationId === conversation.id)) store.delete(table, item.id);
        // Keep local artwork when deleting a conversation, with its immutable request details.
        for (const asset of store.list('assets').filter(asset => asset.conversationId === conversation.id)) store.put('assets', { ...asset, conversationId: null });
        store.delete('conversations', conversation.id);
      });
      changed(); return { deleted: true };
    },
    'task.submit': submit,
    'task.cancel': input => {
      const task = get('tasks', input.id);
      if (!ACTIVE.has(task.status)) return task;
      if (task.status === 'running') {
        running.get(task.id)?.abort();
        return { ...task, cancelRequested: true };
      }
      const cancelled = { ...task, status: 'cancelled', error: '已在排队期间取消，此任务未向供应商发送。', updatedAt: now() };
      store.transaction(() => { store.put('tasks', cancelled); const reply = store.get('messages', task.assistantMessageId); if (reply) store.put('messages', { ...reply, status: 'cancelled' }); });
      changed(); return cancelled;
    },
    'task.reuse': input => {
      const task = get('tasks', input.id);
      const { snapshot } = task;
      const provider = store.get('providers', snapshot.providerId);
      const model = store.get('models', snapshot.modelBindingId);
      return { ...snapshot, conversationId: task.conversationId,
        configurationMissing: !provider?.enabled || !model?.enabled || model.providerId !== provider.id,
        missingReferenceAssetIds: (snapshot.referenceAssetIds || []).filter(id => { const asset = store.get('assets', id); return !asset || !fs.existsSync(assetPath(asset)); }),
        requiresConfirmation: task.status === 'uncertain',
        warning: task.status === 'uncertain' ? '此请求可能已经计费，请先核对供应商记录；再次发送会创建新的计费任务。' : '' };
    },
    'asset.import': async () => {
      if (!native.importImages) fail('请在桌面应用中导入图片。');
      const images = await native.importImages();
      if (!Array.isArray(images) || images.length > 4) fail('单次最多导入 4 张图片。');
      const assets = [];
      for (const image of images) assets.push(await saveAsset(image.bytes, { kind: 'reference' }));
      changed(); return assets.map(safeAsset);
    },
    'asset.export': input => { get('assets', input.id); if (!native.exportAsset) fail('请在桌面应用中导出图片。'); return native.exportAsset(input.id); },
    'asset.delete': input => {
      const asset = get('assets', input.id);
      if (store.list('tasks').some(task => ACTIVE.has(task.status) && (task.id === asset.taskId || task.snapshot?.referenceAssetIds?.includes(asset.id)))) fail('任务正在使用此图片，请等待或取消任务后再删除。');
      const target = assetPath(asset);
      const tombstone = path.join(store.assetsDirectory, `.deleted-${uid()}`);
      let moved = false;
      try {
        let stat;
        try { stat = fs.lstatSync(target); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        if (stat) {
          const canonical = fs.realpathSync(target);
          const expected = path.resolve(target);
          if (!stat.isFile() || stat.isSymbolicLink() || (process.platform === 'win32' ? canonical.toLowerCase() !== expected.toLowerCase() : canonical !== expected)) fail('本地素材路径无效，无法安全删除。');
          fs.renameSync(target, tombstone); moved = true;
        }
        store.delete('assets', asset.id);
        if (moved) fs.unlinkSync(tombstone);
      } catch (error) {
        if (moved && fs.existsSync(tombstone)) { fs.renameSync(tombstone, target); store.put('assets', asset); }
        if (error.safe) throw error;
        fail('图片删除未完成，请检查本地数据目录。');
      }
      changed(); return { deleted: true };
    },
    'asset.exportMany': input => {
      if (!Array.isArray(input.ids) || !input.ids.length || input.ids.length > 1000) fail('请选择 1 至 1000 张图片。');
      const ids = [...new Set(input.ids)];
      for (const assetId of ids) { const asset = get('assets', assetId); if (!fs.existsSync(assetPath(asset))) fail('所选图片文件已丢失，请先刷新选择。'); }
      if (!native.exportAssets) fail('请在桌面应用中导出图片。');
      return native.exportAssets(ids);
    },
    'asset.favorite': input => { const asset = get('assets', input.id); const updated = { ...asset, favorite: input.favorite === true }; store.put('assets', updated); changed(); return safeAsset(updated); },
    'settings.backup': () => maintain('backup', () => { if (!native.backupData) fail('请在桌面应用中备份数据。'); return native.backupData(); }),
    'settings.restore': () => maintain('restore', async () => { if (!native.restoreData) fail('请在桌面应用中恢复数据。'); const result = await native.restoreData(); if (result?.restored) recoverInterruptedTasks(); return result; }),
    'settings.openDataDirectory': () => native.openDataDirectory?.(),
  };

  return {
    invoke(method, payload = {}) {
      if (closed) fail('应用正在关闭。');
      if (!Object.hasOwn(handlers, method)) fail('不支持此操作。');
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('操作参数无效。');
      if (maintenance && method !== 'state.get') fail('正在进行备份或恢复数据操作，请稍候。');
      const result = handlers[method](payload);
      if (!result || typeof result.then !== 'function') return result;
      const pending = Promise.resolve(result).finally(() => pendingOperations.delete(pending));
      pendingOperations.add(pending);
      return pending;
    },
    isMaintaining() { return Boolean(maintenance); },
    whenIdle() { return queue; },
    close() { closed = true; for (const controller of running.values()) controller.abort(); },
  };
}

module.exports = { createService, imageType };
