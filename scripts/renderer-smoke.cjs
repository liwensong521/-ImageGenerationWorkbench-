'use strict';

// Runs inside the hidden --smoke-test Electron window with an isolated data
// directory. Fixtures never call a provider or submit a billable request.
async function runRendererSmoke(window, store) {
  const checks = [];
  const evaluate = async expression => {
    const result = await window.webContents.executeJavaScript(`(async () => {
      try { return { ok: true, value: await (${expression}) }; }
      catch (error) { return { ok: false, message: String(error && error.message || error) }; }
    })()`, true).catch(error => { throw new Error(`Renderer evaluation failed for ${expression.slice(0, 220)}: ${error.message}`); });
    if (!result?.ok) throw new Error(`Renderer smoke script error: ${result?.message || 'unknown renderer error'}`);
    return result.value;
  };
  const waitFor = async (expression, label) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await evaluate(`Boolean(${expression})`)) { checks.push(label); return; }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(`Renderer smoke failed: ${label}`);
  };
  const assert = async (expression, label) => {
    if (!await evaluate(`Boolean(${expression})`)) throw new Error(`Renderer smoke failed: ${label}`);
    checks.push(label);
  };
  const click = async selector => {
    const deadline = Date.now() + 10000;
    while (!await evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`)) {
      if (Date.now() > deadline) throw new Error(`Renderer smoke missing element: ${selector}`);
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    return evaluate(`document.querySelector(${JSON.stringify(selector)}).click()`);
  };
  const state = () => evaluate("window.workbench.invoke('state.get')");
  const invoke = (method, payload = {}) => evaluate(`window.workbench.invoke(${JSON.stringify(method)}, ${JSON.stringify(payload)})`);
  const setFields = (selector, fields) => evaluate(`(() => {
    const form = document.querySelector(${JSON.stringify(selector)});
    const fields = ${JSON.stringify(fields)};
    for (const [name, value] of Object.entries(fields)) {
      const input = form.elements.namedItem(name) || form.querySelector('[data-provider-field="' + name + '"]');
      if (!input) throw new Error('Missing smoke form field: ' + name);
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    form.requestSubmit();
  })()`);
  const evidenceDirectory = process.env.WORKBENCH_SMOKE_DIR || require('node:path').join(__dirname, '..', 'test-results');
  require('node:fs').mkdirSync(evidenceDirectory, { recursive: true });
  const screenshot = async name => {
    if (name.startsWith('chat-retry-editor')) {
      await evaluate('document.querySelector(".chat-retry-editor").scrollIntoView({block:"end"})');
      await assert('(() => { const pane=document.getElementById("batch-messages").getBoundingClientRect(), editor=document.querySelector(".chat-retry-editor").getBoundingClientRect(), text=document.querySelector("[data-batch-retry-field=prompt]").getBoundingClientRect(), send=document.querySelector("[data-batch-action=retry-send]").getBoundingClientRect(); return pane.height>=300 && editor.top>=pane.top-1 && editor.bottom<=pane.bottom+1 && text.top>=pane.top && text.bottom<=pane.bottom && send.top>=pane.top && send.bottom<=pane.bottom && send.bottom<=innerHeight && document.querySelector(".chat-composer").hidden; })()', name + ': editor textarea and resend controls are visible inside the chat pane while primary draft is collapsed');
    }
    // DOM changes are synchronous, but capturePage can still return the previous
    // compositor frame. Wait for the selected page to be painted before capture.
    await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
    await assert("document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('#batch-content input,#batch-content textarea,#batch-content select')].filter(el => el.getClientRects().length).every(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth + 1; })", `${name}: no horizontal overflow or clipped form fields`);
    if (name.startsWith('chat-')) await assert("(() => { const send = document.querySelector(document.querySelector('.chat-retry-editor') ? '[data-batch-action=retry-send]' : '[data-batch-action=send]').getBoundingClientRect(); return send.top >= 0 && send.bottom <= innerHeight; })()", `${name}: send button stays inside the viewport`);
    require('node:fs').writeFileSync(require('node:path').join(evidenceDirectory, `${name}.png`), (await window.webContents.capturePage(undefined, {stayHidden:true})).toPNG());
  };
  const fakeKey = 'smoke-test-key-not-valid-do-not-call';

  await waitFor("document.getElementById('fatal-error').hidden && Boolean(window.workbench)", 'desktop bridge available');
  // Only remove records owned by this harness. The caller runs this in its
  // dedicated --smoke-test data directory; a previous interrupted run may remain.
  const initial = await state();
  for (const conversation of initial.conversations.filter(item => item.title.startsWith('Smoke ') && !item.projectId)) await invoke('conversation.delete', { id: conversation.id });
  for (const provider of initial.providers.filter(item => item.name.startsWith('Smoke '))) await invoke('provider.delete', { id: provider.id });
  await waitFor("document.getElementById('model-select').options.length > 0", 'initial state loaded');
  await assert("(await navigator.permissions.query({name: 'clipboard-write'})).state === 'granted'", 'trusted renderer can write copied text without reading the clipboard');
  await assert("document.getElementById('send-button').disabled", 'empty workspace cannot submit');
  await assert("!document.getElementById('configuration-notice').hidden", 'empty workspace explains configuration');

  await click('[data-view="providers"]');
  await click('[data-action="add-provider"]');
  await waitFor("document.getElementById('provider-form') !== null", 'provider form opens');
  await evaluate(`new Promise(resolve => {
    const dialog = document.getElementById('editor-dialog');
    dialog.addEventListener('close', () => resolve(true), { once: true });
    dialog.close();
    document.querySelector('[data-action="add-provider"]').click();
  })`);
  await assert("document.getElementById('editor-dialog').open && Boolean(document.getElementById('provider-form'))", 'delayed close event preserves a reopened editor');
  await setFields('#provider-form', { name: 'Smoke 渠道 A', baseUrl: 'https://api.openai.com/v1', apiKey: fakeKey, enabled: true });
  await waitFor("!document.getElementById('editor-dialog').open", 'provider form saves');
  let snapshot = await state();
  const providerA = snapshot.providers.find(provider => provider.name === 'Smoke 渠道 A');
  if (!providerA?.hasKey) throw new Error('Renderer smoke failed: encrypted provider credential state');
  checks.push('encrypted provider credential state');
  await assert(`!JSON.stringify(await window.workbench.invoke('state.get')).includes(${JSON.stringify(fakeKey)})`, 'state never returns raw API key');

  await click(`[data-add-model="${providerA.id}"]`);
  await setFields('#model-form', { name: '同名对话模型', modelId: 'smoke-chat-a', kind: 'chat', vision: true, stream: true, streamUsage: true, enabled: true });
  await waitFor("!document.getElementById('editor-dialog').open", 'chat model form saves');
  await click(`[data-edit-provider="${providerA.id}"]`);
  await assert("document.querySelector('#provider-form [name=apiKey]').value === ''", 'editing provider never displays saved secret');
  await setFields('#provider-form', { name: 'Smoke 渠道 A 已编辑', baseUrl: 'https://api.openai.com/v1', apiKey: '', enabled: true });
  await waitFor("!document.getElementById('editor-dialog').open", 'provider metadata edits without key re-entry');
  snapshot = await state();
  if (!snapshot.providers.find(provider => provider.id === providerA.id)?.hasKey) throw new Error('Renderer smoke failed: editing retains encrypted credential');
  checks.push('editing retains encrypted credential');

  await click('[data-action="add-provider"]');
  await setFields('#provider-form', { name: 'Smoke 渠道 B', baseUrl: 'https://api.openai.com/v1', apiKey: fakeKey, enabled: true });
  await waitFor("!document.getElementById('editor-dialog').open", 'second provider saves');
  snapshot = await state();
  const providerB = snapshot.providers.find(provider => provider.name === 'Smoke 渠道 B');
  await click(`[data-add-model="${providerB.id}"]`);
  await setFields('#model-form', { name: '同名对话模型', modelId: 'smoke-chat-b', kind: 'chat', stream: false, enabled: true });
  await waitFor("!document.getElementById('editor-dialog').open", 'same display name model saves on second provider');
  snapshot = await state();
  const modelA = snapshot.models.find(model => model.providerId === providerA.id && model.kind === 'chat');
  const modelB = snapshot.models.find(model => model.providerId === providerB.id && model.kind === 'chat');
  if (modelA.streamUsage !== true || modelB.streamUsage !== false) throw new Error('Renderer smoke failed: stream usage capability must be opt-in');
  checks.push('stream usage capability saves without enabling it for other models');
  if (modelA.vision !== true || modelB.vision === true) throw new Error('Renderer smoke failed: vision capability must be opt-in');
  checks.push('vision checkbox persists only for explicitly enabled chat model');
  await click('[data-view="studio"]');
  await waitFor("document.querySelectorAll('#model-select optgroup').length === 2", 'model selector groups by provider');
  await assert(`document.querySelector('#model-select option[value="${modelA.id}"]').textContent.includes('渠道 A') && document.querySelector('#model-select option[value="${modelB.id}"]').textContent.includes('渠道 B')`, 'same name models show distinct provider names');
  await evaluate(`(() => { document.getElementById('model-select').value = ${JSON.stringify(modelA.id)}; document.getElementById('model-select').dispatchEvent(new Event('change', {bubbles:true})); document.getElementById('prompt').value = '这是一条不会发送的测试草稿'; document.getElementById('prompt').dispatchEvent(new Event('input', {bubbles:true})); })()`);
  await assert("!document.getElementById('send-button').disabled", 'valid configured text draft is submittable');

  await click('[data-view="providers"]');
  await click(`[data-toggle-provider="${providerA.id}"]`);
  await waitFor(`!document.querySelector('#model-select option[value="${modelA.id}"]')`, 'disabled provider removed from selector');
  await assert("document.getElementById('send-button').disabled && document.getElementById('model-select').value === ''", 'disabled selected binding requires explicit model selection');
  await invoke('conversation.create', { title: 'Smoke 历史记录' });
  await waitFor("document.getElementById('recent-conversations').textContent.includes('Smoke 历史记录')", 'conversation persists and appears in recent list');
  await assert("document.getElementById('send-button').disabled && document.getElementById('model-select').value === ''", 'state refresh does not silently select replacement binding');
  await assert("document.getElementById('prompt').value === '这是一条不会发送的测试草稿'", 'provider changes preserve prompt');
  await click(`[data-toggle-provider="${providerA.id}"]`);
  await waitFor(`Boolean(document.querySelector('#model-select option[value="${modelA.id}"]'))`, 'provider re-enable restores selector entry');

  await click(`[data-add-model="${providerB.id}"]`);
  await setFields('#model-form', { name: 'Smoke 图片模型', modelId: 'smoke-image', kind: 'image', sizes: '1024x1024, 1536x1024', qualities: 'standard, hd', maxImages: 2, referenceImages: true, enabled: true });
  await waitFor("!document.getElementById('editor-dialog').open", 'image capabilities save');
  await click('[data-view="studio"]');
  await click('[data-mode="image"]');
  await assert("!document.getElementById('size-control').hidden && document.getElementById('image-size').options.length === 2 && document.getElementById('image-count').options.length === 2", 'image controls reflect model constraints');
  await assert("!document.getElementById('reference-row').hidden", 'reference-capable image model exposes import');
  await assert("!document.getElementById('quality-control').hidden && [...document.getElementById('image-quality').options].map(option => option.value).join(',') === ',standard,hd' && document.getElementById('image-quality').value === ''", 'quality control reflects model capabilities and defaults to omitting the parameter');
  await evaluate("(() => { document.getElementById('image-quality').value = 'hd'; document.getElementById('image-quality').dispatchEvent(new Event('change', {bubbles:true})); })()");
  await invoke('conversation.create', { title: 'Smoke 参数保留' });
  await waitFor("document.getElementById('recent-conversations').textContent.includes('Smoke 参数保留')", 'capability draft receives an asynchronous state refresh');
  await assert("document.getElementById('image-quality').value === 'hd'", 'state refresh preserves a valid selected image quality');
  await assert("document.getElementById('prompt').value === '这是一条不会发送的测试草稿'", 'mode switch preserves draft');
  await click('[data-mode="chat"]');
  await assert("document.getElementById('size-control').hidden && document.getElementById('reference-row').hidden && document.getElementById('quality-control').hidden", 'text mode hides image-only controls');

  await click('[data-view="history"]');
  await assert("document.getElementById('history-list').textContent.includes('Smoke 历史记录')", 'history page lists persisted conversation');
  await evaluate("(() => { document.getElementById('history-search').value='不存在的搜索结果'; document.getElementById('history-search').dispatchEvent(new Event('input', {bubbles:true})); })()");
  await assert("document.querySelectorAll('#history-list .history-card').length === 0", 'history search filters titles');
  await click('[data-view="gallery"]');
  await assert("document.getElementById('gallery-content').textContent.includes('等待你的第一幅作品')", 'gallery has honest empty state');
  await assert("document.getElementById('gallery-kind').options.length === 3 && document.getElementById('export-selected-button').disabled && document.getElementById('gallery-selection-count').textContent.includes('0')", 'gallery exposes reference cleanup and disables batch export for an empty selection');
  await click('[data-view="favorites"]');
  await assert("document.getElementById('gallery-title').textContent === '我的收藏'", 'favorites navigation renders');

  const imageModel = (await state()).models.find(model => model.providerId === providerB.id && model.kind === 'image');
  await click('[data-view="batch"]');
  await click('[data-batch-action="new"]');
  await waitFor("!document.getElementById('batch-project-header').hidden", 'batch project created without a model request');
  const project = (await state()).projects.slice(-1)[0];
  await invoke('project.rename', { id: project.id, title: 'Smoke 批量创作' });

  await evaluate('refresh()');
  await waitFor("document.querySelector('.chat-welcome') && document.querySelector('.chat-composer') && !document.querySelector('#batch-messages .material-row')", 'new project opens welcome and composer with no materials inside chat');
  await screenshot('chat-welcome');
  // Presentation-only data exercises Chromium layout; no task is sent or stored.
  const preview = 'data:image/svg+xml,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="560" height="340"><rect width="560" height="340" fill="#192a53"/><rect x="22" y="22" width="516" height="62" rx="14" fill="#354e86"/><rect x="22" y="110" width="240" height="206" rx="16" fill="#637ee4"/><rect x="286" y="110" width="252" height="90" rx="14" fill="#f1b970"/><rect x="286" y="224" width="252" height="92" rx="14" fill="#6bc9bb"/></svg>');
  const paintPreviews = async () => {
    await evaluate('(() => { for (const image of document.querySelectorAll(".chat-attachment-preview img")) image.src = ' + JSON.stringify(preview) + '; })()');
    await waitFor("[...document.querySelectorAll('.chat-attachment-preview img')].every(image => image.complete && image.naturalWidth > 0)", 'presentation thumbnails decode in Chromium');
  };
  const presentationSize = window.getSize();
  try {
    await evaluate('(() => { const p = data.projects.find(p => p.id === ' + JSON.stringify(project.id) + ');' +
      "data.assets.push({id:'smoke-shot-one',url:'asset://local/smoke-shot-one',fileName:'游戏首页.png'}, {id:'smoke-shot-two',url:'asset://local/smoke-shot-two',fileName:'背包界面.png'});" +
      "p.materials = [{id:'ui-cover',name:'游戏首页背景',description:'保留清晰的操作区，统一蓝紫色调。',group:'场景',sourceAssetIds:['smoke-shot-one'],selected:true}, {id:'ui-button',name:'开始游戏按钮',description:'圆角主按钮，强调可点击状态。',group:'界面',sourceAssetIds:['smoke-shot-one','smoke-shot-two'],selected:true}];" +
      "p.materialsRevision=1; p.materialsConfirmedRevision=null; const materialBatch=p.materialBatches?.find(b=>b.id===p.activeBatchId); if(materialBatch) Object.assign(materialBatch,{materials:p.materials,materialsRevision:1,materialsConfirmedRevision:null});" +
      "data.messages.push({id:'smoke-chat-user',materialBatchId:p.activeBatchId,conversationId:p.conversationId,role:'user',content:'请分析这两张截图，整理需要制作的游戏素材。',assetIds:['smoke-shot-one','smoke-shot-two']},{id:'smoke-chat-assistant',materialBatchId:p.activeBatchId,conversationId:p.conversationId,role:'assistant',content:'我整理了场景背景和主要界面按钮。可在侧栏查看当前素材，直接继续修改或生成图片指令。'});" +
      "batchUI.current().attachments=['smoke-shot-one','smoke-shot-two']; batchUI.current().chatPrompt='背景更柔和，按钮保留明亮的重点色。'; batchUI.render(); })()");
    await paintPreviews();
    await assert("document.querySelectorAll('.chat-composer .chat-attachment').length === 2 && document.querySelectorAll('.message.user .chat-attachment').length === 2", 'multiple thumbnails appear in history and unsent composer');
    await assert("document.querySelectorAll('.chat-results .material-row').length === 2 && !document.querySelector('[data-batch-action=generate]').disabled && !document.querySelector('#batch-messages .material-row') && !document.querySelector('[data-batch-action=confirm-materials]')", 'sidebar lists materials and allows generation while chat contains no material cards');
    await screenshot('chat-discussion');
    await screenshot('chat-materials');
    // Match post-acceptance shape: attachments live in message.assetIds once the composer clears.
    await evaluate("(() => { batchUI.current().attachments=[]; batchUI.current().chatPrompt=''; batchUI.render(); })()");
    await paintPreviews();
    await assert("document.querySelectorAll('.chat-composer .chat-attachment').length === 0 && document.querySelectorAll('.message.user .chat-attachment img').length === 2", 'accepted message shape retains both images after composer clears');
    await screenshot('chat-accepted-images');
    window.setSize(900,680);
    await waitFor('innerWidth === 900', 'chat narrow desktop viewport applied');
    await assert("!document.querySelector('#batch-messages .material-row') && document.querySelector('.chat-main').getBoundingClientRect().width <= innerWidth && document.documentElement.scrollWidth <= innerWidth", 'narrow chat has no embedded material cards or horizontal overflow');
    await screenshot('chat-discussion-900');
    await assert("document.querySelector('.chat-results') && document.querySelector('.chat-composer').getBoundingClientRect().bottom <= innerHeight", 'separate material workspace preserves the visible composer at minimum desktop size');
  } finally {
    window.setSize(...presentationSize);
    await waitFor('innerWidth === ' + presentationSize[0], 'chat desktop viewport restored');
    await evaluate("(async () => { batchUI.current().attachments=[]; batchUI.current().chatPrompt=''; await refresh(); batchUI.render(); })()");
  }
  // Seed only this isolated smoke store; preview still crosses the real IPC bridge.
  if (!store) throw new Error('Renderer smoke requires its isolated store for document fixtures');
  const documentText = '<script>window.smokeDocumentExecuted = true</script>\n# 需求原文\n' + '超长原始文本'.repeat(100);
  const smokeDocument = { id: 'smoke-upload-document', fileName: 'Smoke 游戏素材需求与交互说明'.repeat(5) + '.md', format: 'md', bytes: Buffer.byteLength(documentText), charCount: documentText.length, text: documentText, createdAt: new Date().toISOString() };
  const smokeMessage = { id: 'smoke-upload-message', materialBatchId: project.activeBatchId, conversationId: project.conversationId, role: 'user', content: '请阅读需求文档。', documentIds: [smokeDocument.id], createdAt: smokeDocument.createdAt };
  store.put('documents', smokeDocument); store.put('messages', smokeMessage);
  const documentSize = window.getSize();
  try {
    await evaluate('refresh()');
    await assert("data.documents.some(doc => doc.id === 'smoke-upload-document') && data.documents.every(doc => !Object.hasOwn(doc, 'text'))", 'state refresh loads document metadata without raw text');
    await evaluate('(() => { batchUI.current().attachments=[]; batchUI.current().documentIds=["smoke-upload-document"]; batchUI.current().chatPrompt=""; batchUI.current().chatModel=' + JSON.stringify(modelB.id) + '; batchUI.render(); })()');
    await assert("document.querySelectorAll('.chat-composer .chat-document').length === 1 && document.querySelectorAll('.message.user .chat-document').length === 1 && !document.querySelector('[data-batch-action=send]').disabled", 'document-only draft and persisted history render with non-vision model');
    await assert("document.querySelector('.chat-document-preview').textContent.includes('MD') && document.querySelector('.chat-document-preview').textContent.includes('字符') && document.querySelector('[data-batch-action=import-documents]')", 'document cards expose filename type character count and import button');
    await screenshot('chat-uploaded-documents');
    await click('.chat-composer [data-batch-action="preview-document"]');
    await waitFor("document.getElementById('editor-dialog').open && document.querySelector('.chat-document-text')", 'document preview opens through actual document.get IPC');
    await assert("document.querySelector('.chat-document-text').textContent.includes('<script>window.smokeDocumentExecuted = true</script>') && !document.querySelector('#editor-content script') && !window.smokeDocumentExecuted && !document.querySelector('#editor-content textarea,#editor-content input,[contenteditable=true]')", 'document preview shows read-only plain text and never executes document markup');
    await screenshot('uploaded-document-preview');
    await click('[data-action="close-editor"]');
    await click('.chat-composer [data-batch-action="remove-document"]');
    await assert("document.querySelectorAll('.chat-composer .chat-document').length === 0 && document.querySelectorAll('.message.user .chat-document').length === 1", 'removing draft document preserves history attachment');
    window.setSize(900, 680); await waitFor('innerWidth === 900', 'document fixture narrow viewport applied');
    await evaluate('(() => { batchUI.current().documentIds=["smoke-upload-document"]; batchUI.render(); })()');
    await assert("[...document.querySelectorAll('.chat-document')].every(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= innerWidth)", 'long document filenames never overflow cards at 900px');
    await screenshot('chat-uploaded-documents-900');
    await click('.chat-composer [data-batch-action="preview-document"]');
    await waitFor("document.getElementById('editor-dialog').open", 'document preview opens at 900px');
    await assert("document.querySelector('.chat-document-text').scrollWidth <= document.querySelector('.chat-document-text').clientWidth", 'long plain text wraps inside narrow preview');
    await screenshot('uploaded-document-preview-900');
    await click('[data-action="close-editor"]');
    await evaluate('refresh()');
    await assert("document.querySelectorAll('.message.user .chat-document').length === 1", 'document history survives a fresh persisted-state snapshot');
  } finally {
    store.delete('messages', smokeMessage.id); store.delete('documents', smokeDocument.id);
    window.setSize(...documentSize);
    await waitFor('innerWidth === ' + documentSize[0], 'document fixture viewport restored');
    await evaluate('(async () => { if (document.getElementById("editor-dialog").open) document.getElementById("editor-dialog").close(); batchUI.current().documentIds=[]; await refresh(); })()');
  }
  // Retry/delete fixtures live only in the isolated store. A blocked shortcut is
  // the only submit interaction here; successful resend is covered by the core-adapter integration test.
  const actionsProject = await invoke('project.create', { requestId: 'smoke-actions-project', title: 'Smoke 项目操作' });
  const actionsAsset = { id: 'smoke-actions-image', fileName: 'smoke-actions-image.png', mimeType: 'image/png', kind: 'reference', projectId: actionsProject.id, createdAt: new Date().toISOString() };
  const actionsPath = require('node:path').join(store.assetsDirectory, actionsAsset.fileName);
  require('node:fs').writeFileSync(actionsPath, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
  const actionsDocument = { ...smokeDocument, id: 'smoke-actions-document' };
  const actionsTask = { id: 'smoke-actions-task', materialBatchId: actionsProject.activeBatchId, projectId: actionsProject.id, conversationId: actionsProject.conversationId, status: 'failed', purpose: 'planning-chat', error: 'HTTP 401 <script>window.smokeRetryExecuted=true</script>', snapshot: {kind:'chat',modelBindingId:'disabled-historical-model'}, createdAt: actionsAsset.createdAt };
  store.put('assets', actionsAsset); store.put('documents', actionsDocument); store.put('tasks', actionsTask);
  store.put('messages', {id:'smoke-actions-user',materialBatchId:actionsProject.activeBatchId,taskId:actionsTask.id,conversationId:actionsProject.conversationId,role:'user',content:'原始需求：请分析截图与文档',assetIds:[actionsAsset.id],documentIds:[actionsDocument.id],createdAt:actionsAsset.createdAt});
  store.put('messages', {id:'smoke-actions-assistant',materialBatchId:actionsProject.activeBatchId,taskId:actionsTask.id,conversationId:actionsProject.conversationId,role:'assistant',content:'本次素材讨论未完成，已保留收到的部分回复。',rawReply:'{"items":[{"finalPrompt":"<script>window.smokePartialExecuted=true</script>' + '暖色宣纸与浅棕描边。'.repeat(300),createdAt:actionsAsset.createdAt});
  const actionsSize = window.getSize();
  try {
    await evaluate('refresh()'); await evaluate('batchUI.open(' + JSON.stringify(actionsProject.id) + ')');
    await evaluate('(() => { batchUI.current().chatPrompt="下方草稿保留"; batchUI.current().attachments=["smoke-actions-image"]; batchUI.current().documentIds=["smoke-actions-document"]; batchUI.render(); })()');
    await click('[data-batch-action="retry-chat"]');
    await waitFor('document.querySelector(".chat-retry-editor")', 'retry click opens an inline editor without a request');
    await assert('document.querySelector("[data-batch-retry-field=prompt]").value.includes("原始需求") && document.querySelectorAll(".chat-retry-editor .chat-attachment").length===1 && document.querySelectorAll(".chat-retry-editor .chat-document").length===1', 'retry restores original text and both attachment types');
    await assert('document.querySelector("[data-batch-retry-field=modelId]").value===' + JSON.stringify(modelA.id) + ' && !document.querySelector("[data-batch-action=retry-send]").disabled', 'disabled historical model is replaced by viable current vision binding');
    await assert('document.querySelector(".chat-task-error").textContent.includes("HTTP 401 <script>") && !document.querySelector("#batch-content script") && !window.smokeRetryExecuted && document.querySelector(".chat-retry-editor").textContent.includes("原操作不会撤销")', 'actual task error is escaped and retry explains append-only semantics');
    await click('.chat-retry-editor [data-preview-asset]'); await waitFor('document.getElementById("image-dialog").open', 'retry image preview opens');
    await evaluate('document.getElementById("image-dialog").close()');
    await click('.chat-retry-editor [data-batch-action="preview-document"]'); await waitFor('document.getElementById("editor-dialog").open', 'retry document preview uses real document IPC');
    await click('[data-action="close-editor"]');
    await screenshot('chat-retry-editor');
    window.setSize(900,680); await waitFor('innerWidth===900', 'retry narrow viewport applied'); await screenshot('chat-retry-editor-900');
    // Non-vision selection deliberately blocks submission: no provider call can occur.
    await evaluate('(() => { const select=document.querySelector("[data-batch-retry-field=modelId]"); select.value=' + JSON.stringify(modelB.id) + '; select.dispatchEvent(new Event("change",{bubbles:true})); })()');
    await assert('document.querySelector("[data-batch-action=retry-send]").disabled', 'retry refuses image attachments on a non-vision model');
    await evaluate('document.querySelector("[data-batch-retry-field=prompt]").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",ctrlKey:true,bubbles:true}))');
    await waitFor('document.getElementById("batch-notice").textContent.includes("图片理解")', 'Ctrl+Enter uses retry validation without sending');
    await evaluate('document.querySelector("[data-batch-retry-field=prompt]").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",isComposing:true,bubbles:true}))');
    await assert('Boolean(document.querySelector(".chat-retry-editor"))', 'IME Escape leaves retry editor open');
    await click('.chat-retry-editor [data-batch-action="retry-remove-attachment"]'); await click('.chat-retry-editor [data-batch-action="retry-remove-document"]');
    await assert('!document.querySelector(".chat-retry-editor .chat-attachment,.chat-retry-editor .chat-document") && document.querySelectorAll(".chat-composer .chat-attachment,.chat-composer .chat-document").length===2', 'retry removal is isolated from main composer attachments');
    await evaluate('document.querySelector("[data-batch-retry-field=prompt]").dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))');
    await waitFor('!document.querySelector(".chat-retry-editor")', 'Escape cancels retry');
    await assert('document.querySelector("[data-batch-field=chatPrompt]").value==="下方草稿保留" && !document.querySelector(".chat-composer").hidden && document.querySelectorAll(".chat-composer .chat-attachment,.chat-composer .chat-document").length===2 && (await window.workbench.invoke("state.get")).tasks.length===1', 'open edit cancel and blocked shortcut do not create a task or clear main draft');
    store.put('tasks', {...actionsTask,status:'running'}); await evaluate('refresh()');
    await assert('document.querySelector("[data-batch-action=delete-project]").disabled && !document.querySelector("[data-batch-action=retry-chat]")', 'active work blocks deletion and retry');
    await assert('!document.querySelector(".chat-main .message details")', 'running structured replies keep raw JSON hidden');
    store.put('tasks', {...actionsTask,status:'uncertain'}); await evaluate('refresh()');
    await assert('document.querySelector(".chat-failure").textContent.includes("供应商记录与费用")', 'uncertain historical request retains cost warning');
    await evaluate('(() => { const draft=batchUI.current(); draft.attachments=[]; draft.documentIds=[]; draft.chatPrompt=""; batchUI.render(); })()');
    await click('.chat-main .message details summary');
    await assert('(() => { const partial=document.querySelector(".chat-main .message details"), pre=partial.querySelector("pre"), box=pre.getBoundingClientRect(); return partial.open && partial.querySelector("summary").textContent.includes("未完成") && pre.textContent.includes("<script>") && !pre.querySelector("script") && !window.smokePartialExecuted && getComputedStyle(pre).whiteSpace==="pre-wrap" && box.height<=321 && box.right<=innerWidth && !document.querySelector(".chat-artifact"); })()', 'interrupted partial JSON is escaped, visibly incomplete, scrollable and never an applied artifact');
    await screenshot('chat-partial-reply-900');
    await invoke('project.archive',{id:actionsProject.id}); await evaluate('refresh()');
    await assert('document.querySelector("[data-batch-action=restore-project]") && document.querySelector("[data-batch-action=delete-project]")', 'old archived project offers restore and delete');
    await click('[data-batch-action="restore-project"]'); await waitFor('!document.querySelector("[data-batch-action=restore-project]")', 'archived project restores');
    await click('[data-batch-action="delete-project"]'); await waitFor('document.getElementById("confirm-dialog").open', 'delete opens explicit permanent confirmation');
    await assert('document.getElementById("confirm-message").textContent.includes("永久删除") && document.getElementById("confirm-message").textContent.includes("导入") && document.getElementById("confirm-message").textContent.includes("已导出")', 'confirmation distinguishes removed records and retained resources');
    await screenshot('project-delete-confirmation');
    await click('#confirm-cancel'); await waitFor('!document.getElementById("confirm-dialog").open', 'delete cancel closes confirmation');
    await assert('(await window.workbench.invoke("state.get")).projects.some(p=>p.id===' + JSON.stringify(actionsProject.id) + ')', 'delete cancel preserves project');
    await click('[data-batch-action="delete-project"]'); await waitFor('document.getElementById("confirm-dialog").open', 'delete can be reopened'); await click('#confirm-ok');
    await waitFor('!(await window.workbench.invoke("state.get")).projects.some(p=>p.id===' + JSON.stringify(actionsProject.id) + ') && document.getElementById("batch-project-header").hidden', 'confirmed delete removes project and returns to list');
    await assert('(await window.workbench.invoke("state.get")).assets.some(a=>a.id==="smoke-actions-image") && (await window.workbench.invoke("state.get")).documents.some(d=>d.id==="smoke-actions-document") && (await window.workbench.invoke("state.get")).tasks.length===0', 'delete retains imported resources while removing chat tasks');
    if (!require('node:fs').existsSync(actionsPath)) throw Error('Renderer smoke failed: project delete removed imported image bytes');
    checks.push('project deletion retains image bytes on disk');
  } finally {
    store.delete('tasks',actionsTask.id); store.delete('messages','smoke-actions-user'); store.delete('messages','smoke-actions-assistant'); store.delete('documents',actionsDocument.id); store.delete('assets',actionsAsset.id);
    store.delete('projects',actionsProject.id); store.delete('conversations',actionsProject.conversationId); require('node:fs').rmSync(actionsPath,{force:true});
    window.setSize(...actionsSize); await waitFor('innerWidth===' + actionsSize[0], 'retry fixture viewport restored');
    await evaluate('(async () => { for(const id of ["editor-dialog","image-dialog","confirm-dialog"]) if(document.getElementById(id).open) document.getElementById(id).close(); await refresh(); await batchUI.open(' + JSON.stringify(project.id) + '); })()');
  }
  // Historical successful replies are recovered locally, through the real IPC bridge.
  const recoveryProject = await invoke('project.create', { title: 'Smoke 已有回复恢复' });
  const recoveryTime = new Date().toISOString();
  const recoveryReply = { title: 'Smoke 恢复后的文档', commonRequirements: ['暖色宣纸', '透明轮廓'], expectedCount: 2, questions: ['请确认角色衣服颜色。', '<script>window.smokeRecoveryExecuted=true</script>'], items: [
    { itemId: 'recover-cover', number: '01', name: '宣纸底板', group: '框架', scene: '完整宣纸', finalPrompt: '暖色宣纸主底板', size: '1024x1024', count: 1, referenceAssetIds: [] },
    { itemId: 'recover-icon', number: '02', name: '角色图标', group: '图标', scene: '角色半身', finalPrompt: '人物半身图标', size: '1024x1024', count: 1, referenceAssetIds: [] },
  ] };
  const recoveryTask = { id: 'smoke-recovery-task', projectId: recoveryProject.id, materialBatchId: recoveryProject.activeBatchId, conversationId: recoveryProject.conversationId, assistantMessageId: 'smoke-recovery-assistant', userMessageId: 'smoke-recovery-user', purpose: 'plan', status: 'succeeded', autoApply: true, materialsRevision: 1, snapshot: { kind: 'chat', planContext: { referenceAssetIds: [], materialsConfirmed: true, materials: recoveryReply.items.map(item => ({ id: item.itemId, selected: true })) }, modelBindingId: modelA.id }, createdAt: recoveryTime };
  store.put('tasks', recoveryTask);
  const recoveryFields = { expectedCount: 2, materialsRevision: 1, materialsConfirmedRevision: 1,
    materials: recoveryReply.items.map(item => ({ id: item.itemId, name: item.name, description: item.scene, group: item.group, selected: true, sourceAssetIds: [] })),
    candidate: { taskId: recoveryTask.id, rawReply: JSON.stringify(recoveryReply), plan: null, questions: recoveryReply.questions, errors: [{ itemIndex: null, field: 'commonRequirements', message: '公共要求必须是文本。' }, { itemIndex: 0, field: 'number', message: '显示编号必须是不同的正整数。' }], createdAt: recoveryTime } };
  store.put('projects', { ...recoveryProject, ...recoveryFields, materialBatches: recoveryProject.materialBatches.map(batch => batch.id === recoveryProject.activeBatchId ? { ...batch, ...recoveryFields } : batch) });
  store.put('messages', { id: recoveryTask.userMessageId, materialBatchId: recoveryProject.activeBatchId, conversationId: recoveryProject.conversationId, taskId: recoveryTask.id, role: 'user', content: '请生成图片指令文档。', createdAt: recoveryTime });
  store.put('messages', { id: recoveryTask.assistantMessageId, materialBatchId: recoveryProject.activeBatchId, conversationId: recoveryProject.conversationId, taskId: recoveryTask.id, role: 'assistant', content: '图片指令文档尚需完善。', createdAt: recoveryTime });
  const recoverySize = window.getSize();
  try {
    await evaluate('refresh()'); await evaluate('batchUI.open(' + JSON.stringify(recoveryProject.id) + ')');
    await evaluate('batchUI.click({batchAction:"results-tab",tab:"document"})');
    await assert('Boolean(document.querySelector(".material-document-panel [data-batch-action=recover-plan]")) && document.querySelector(".material-document-panel").textContent.includes("公共要求必须是文本")', 'successful unusable reply exposes errors and local recovery without an existing document');
    await assert('document.querySelector("#batch-content").textContent.includes("请确认角色衣服颜色") && !document.querySelector("#batch-content script") && !window.smokeRecoveryExecuted', 'candidate questions are visible escaped text');
    await screenshot('chat-recovery-available');
    await click('.material-document-panel [data-batch-action="recover-plan"]');
    await waitFor('Boolean(document.querySelector("[data-batch-field=versionId]"))', 'recovery button creates and opens a document through real IPC');
    const recoveredState = await state();
    const recovered = recoveredState.planVersions.find(v => v.projectId === recoveryProject.id);
    if (!recovered || recovered.items.length !== 2 || recovered.items[0].number !== 1 || recovered.commonRequirements !== '暖色宣纸\n透明轮廓' || recovered.questions.length !== 2 || recovered.confirmedAt !== null || recoveredState.tasks.length !== 1) throw Error('Renderer smoke failed: recovered content or no-request invariant');
    checks.push('recovery normalizes only representation and preserves questions without another task');
    await assert('document.querySelector(".material-document-panel").textContent.includes("请确认角色衣服颜色") && document.querySelector("[data-batch-action=confirm]").disabled && !document.querySelector("[data-batch-action=recover-plan]") && !window.smokeRecoveryExecuted', 'draft shows pending questions and disables confirmation after local recovery');
    const repeated = await invoke('plan.apply', { projectId: recoveryProject.id, recover: true, taskId: recoveryTask.id });
    if (repeated.id !== recovered.id || (await state()).planVersions.filter(v => v.projectId === recoveryProject.id).length !== 1) throw Error('Renderer smoke failed: duplicate recovery created another version');
    checks.push('repeated recovery reuses the same draft');
    await screenshot('chat-recovery-draft');
    window.setSize(900, 680); await waitFor('innerWidth === 900', 'recovery fixture narrow viewport applied');
    await screenshot('chat-recovery-draft-900');
  } finally {
    for (const row of store.list('planVersions').filter(v => v.projectId === recoveryProject.id)) store.delete('planVersions', row.id);
    store.delete('tasks', recoveryTask.id); store.delete('messages', recoveryTask.userMessageId); store.delete('messages', recoveryTask.assistantMessageId);
    store.delete('projects', recoveryProject.id); store.delete('conversations', recoveryProject.conversationId);
    window.setSize(...recoverySize); await waitFor('innerWidth === ' + recoverySize[0], 'recovery fixture viewport restored');
    await evaluate('(async () => { await refresh(); await batchUI.open(' + JSON.stringify(project.id) + '); })()');
  }
  await invoke('project.update', { id: project.id, summary: 'Smoke 手动文档，不发送模型', expectedCount: 2 });
  const candidate = { title: 'Smoke 图片指令文档', commonRequirements: '简洁统一', expectedCount: 2, questions: [], items: [
    { itemId: 'smoke-first', number: 1, name: '<script>不可执行文本</script>', group: '商品', scene: '第一张画面', finalPrompt: '第一张完整提示词', size: '1024x1024', count: 1, referenceAssetIds: [] },
    { itemId: 'smoke-second', number: 2, name: '第二张', group: '商品', scene: '第二张画面', finalPrompt: '第二张完整提示词', size: '1024x1024', count: 1, referenceAssetIds: [] },
  ] };
  const v1 = await invoke('plan.apply', { projectId: project.id, candidate });
  await invoke('plan.confirm', { projectId: project.id, versionId: v1.id, modelBindingId: imageModel.id });
  const v2 = await invoke('plan.update', { projectId: project.id, versionId: v1.id, itemId: 'smoke-second', changes: { size: 'unsupported-intent' } });
  await click('[data-batch-action="tab"][data-tab="plan"]');
  await evaluate("batchUI.click({batchAction:'results-tab',tab:'document'})");
  await waitFor(`Boolean(document.querySelector('[data-batch-field="versionId"] option[value="${v2.id}"]'))`, 'batch versions refresh from persisted state');
  await evaluate(`(() => { const control = document.querySelector('[data-batch-field="versionId"]'); control.value = ${JSON.stringify(v2.id)}; control.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await evaluate(`(() => { const control = document.querySelector('.batch-confirm select'); control.value = ${JSON.stringify(imageModel.id)}; control.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await assert("document.getElementById('batch-content').textContent.includes('unsupported-intent') && document.querySelector('[data-batch-action=confirm]').disabled", 'unsupported actual size stays visible and blocks confirmation');
  await assert("!document.querySelector('#batch-content script') && document.getElementById('batch-content').textContent.includes('<script>不可执行文本</script>')", 'batch document renders model text safely');
  await evaluate(`(() => { const control = document.querySelector('[data-batch-field="versionId"]'); control.value = ${JSON.stringify(v1.id)}; control.dispatchEvent(new Event('change', {bubbles:true})); })()`);
  await assert("document.querySelector('[data-batch-field=commonRequirements]').readOnly && !document.querySelector('[data-batch-action=export]').disabled", 'old confirmed document is read-only and export remains available');
  await evaluate('(() => { data.messages.push({id:"smoke-document-artifact",materialBatchId:' + JSON.stringify(project.activeBatchId) + ',conversationId:' + JSON.stringify(project.conversationId) + ',role:"assistant",content:"图片指令文档已整理。你可以在对话中审阅，也可以随时打开这张文档卡。",planVersionId:' + JSON.stringify(v1.id) + '}); batchUI.render(); })()');
  await assert("document.querySelector('.chat-artifact') && document.querySelector('.material-document-panel [data-batch-field=versionId]')", 'document artifact and results share the chat screen');
  await screenshot('chat-document');
  await screenshot('batch-document');
  await click('[data-batch-action="tab"][data-tab="plan"]');
  await evaluate("(() => { const control = document.querySelector('[data-batch-field=chatPrompt]'); control.value = 'Smoke 未提交草稿'; control.dispatchEvent(new Event('input', {bubbles:true})); })()");
  await click('[data-batch-action="tab"][data-tab="run"]');
  await assert("Boolean(document.querySelector('.batch-result-grid')) && document.getElementById('batch-content').textContent.includes('同时请求')", 'batch image grid and serial request settings are visible');
  await click('[data-batch-action="select-new"]');
  await click('[data-batch-action="redo-selected"]');
  await waitFor("document.getElementById('batch-notice').textContent.includes('请先通过系统选择器选择输出目录')", 'missing native directory authorization is explained');
  await assert("!(await window.workbench.invoke('state.get')).batchRuns.length", 'generation without native directory authorization sends no request');
  await screenshot('batch-run');
  const originalSize = window.getSize();
  window.setSize(900, 680);
  await waitFor('innerWidth === 900', 'minimum supported desktop width applied');
  await screenshot('batch-run-900');
  await click('[data-batch-action="tab"][data-tab="plan"]');
  await evaluate("batchUI.click({batchAction:'results-tab',tab:'document'})");
  await screenshot('batch-document-900');
  await screenshot('chat-document-900');
  window.setSize(...originalSize);
  await waitFor(`innerWidth === ${originalSize[0]}`, 'original desktop width restored');
  await click('[data-batch-action="tab"][data-tab="run"]');
  await click('[data-batch-action="gallery"]');
  await assert(`document.getElementById('gallery-project').value === ${JSON.stringify(project.id)} && !document.getElementById('gallery-project-back').hidden`, 'project gallery filter and return link are active');
  await click('#gallery-project-back');
  await click('[data-batch-action="tab"][data-tab="plan"]');
  await assert("document.querySelector('[data-batch-field=chatPrompt]').value === 'Smoke 未提交草稿'", 'gallery round-trip retains unsent project draft');
  // Presentation-only fixtures exercise real Chromium layout without inserting
  // tasks into the store or invoking a provider. Always restore renderer state.
  const scrolling = await evaluate(`(async () => {
    await refresh();
    const originalMessages = [...data.messages], originalTasks = [...data.tasks];
    const taskId = 'smoke-renderer-scroll', materialBatchId = ${JSON.stringify(project.activeBatchId)}, conversationId = ${JSON.stringify(project.conversationId)};
    try {
      data.tasks.push({id: taskId, materialBatchId, conversationId, status: 'running', snapshot: {kind: 'chat', prompt: 'Smoke layout fixture'}});
      for (let i = 0; i < 20; i++) data.messages.push({id: 'smoke-scroll-' + i, materialBatchId, conversationId, role: 'user', content: '阅读历史行 '.repeat(30)});
      data.messages.push({id: 'smoke-scroll-reply', taskId, materialBatchId, conversationId, role: 'assistant', content: '开始'});
      batchUI.render();
      let messages = document.getElementById('batch-messages');
      messages.scrollTop = messages.scrollHeight;
      data.messages[data.messages.length - 1].content = '新增回复布局验证 '.repeat(800); batchUI.render(); messages = document.getElementById('batch-messages');
      const followsBottom = Math.abs(messages.scrollHeight - messages.scrollTop - messages.clientHeight) <= 2;
      messages.scrollTop = 200;
      data.messages[data.messages.length - 1].content = '继续新增回复布局验证 '.repeat(1200); batchUI.render(); messages = document.getElementById('batch-messages');
      const keepsReading = messages.scrollTop === 200;
      batchUI.render();
      const keepsRefresh = document.getElementById('batch-messages').scrollTop === 200;
      await batchUI.click({batchAction: 'tab', tab: 'run'});
      await batchUI.click({batchAction: 'tab', tab: 'plan'});
      const keepsTabReturn = document.getElementById('batch-messages').scrollTop === 200;
      return {followsBottom, keepsReading, keepsRefresh, keepsTabReturn};
    } finally {
      data.messages = originalMessages; data.tasks = originalTasks;
      ui.streams.delete(taskId); delete batchUI.current().messageScroll;
      batchUI.render();
    }
  })()`);
  for (const [key, label] of Object.entries({followsBottom: 'project reply refresh follows bottom in real Chromium layout', keepsReading: 'project reply refresh preserves history reading position', keepsRefresh: 'project rerender preserves internal scroll position', keepsTabReturn: 'project tab round-trip preserves internal scroll position'})) {
    if (!scrolling[key]) throw new Error(`Renderer smoke failed: ${label}`);
    checks.push(label);
  }
  await click('[data-batch-action="list"]');
  await screenshot('batch-projects');
  await assert("(await window.workbench.invoke('state.get')).tasks.length === 0", 'batch smoke creates no billable task');

  await click('[data-view="providers"]');
  if (!await evaluate(`document.querySelector('[data-provider-model-details="${providerB.id}"]').open`)) {
    await click(`[data-provider-model-details="${providerB.id}"] > summary`);
  }
  await click(`[data-delete-model="${modelB.id}"]`);
  await waitFor("document.getElementById('confirm-dialog').open", 'model deletion requires explicit confirmation');
  await click('#confirm-cancel');
  await assert(`Boolean((await window.workbench.invoke('state.get')).models.find(model => model.id === ${JSON.stringify(modelB.id)}))`, 'cancelled deletion preserves model');
  await click(`[data-delete-model="${modelB.id}"]`);
  await click('#confirm-ok');
  await waitFor(`!document.querySelector('[data-edit-model="${modelB.id}"]')`, 'confirmed model deletion updates UI');
  await click(`[data-delete-provider="${providerB.id}"]`);
  await click('#confirm-ok');
  await waitFor(`!document.querySelector('[data-edit-provider="${providerB.id}"]')`, 'provider deletion updates UI');
  await assert(`!(await window.workbench.invoke('state.get')).models.some(model => model.providerId === ${JSON.stringify(providerB.id)})`, 'provider deletion removes model bindings');

  await click('[data-view="settings"]');
  await assert("document.getElementById('data-directory').textContent.length > 5", 'settings exposes real local data directory');
  await assert("!document.getElementById('backup-button').disabled && !document.getElementById('restore-button').disabled && Boolean(document.getElementById('backup-status')) && document.getElementById('settings-view').textContent.includes('跨机器')", 'backup and restore controls explain complete folders and system-bound credentials');
  await assert("(await window.workbench.invoke('state.get')).tasks.length === 0", 'smoke test never submits a provider task');
  await assert("document.getElementById('fatal-error').hidden", 'no renderer initialization error');
  await evaluate("(() => { document.getElementById('prompt').value = ''; document.getElementById('prompt').dispatchEvent(new Event('input', {bubbles:true})); document.getElementById('history-search').value = ''; })()");
  await click('[data-view="studio"]');
  await screenshot('studio-workspace');
  return { passed: checks.length, checks };
}

module.exports = { runRendererSmoke };
