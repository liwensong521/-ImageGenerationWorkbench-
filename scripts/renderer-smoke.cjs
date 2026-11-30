'use strict';

// Runs inside the hidden --smoke-test Electron window with an isolated data
// directory. Fixtures never call a provider or submit a billable request.
async function runRendererSmoke(window) {
  const checks = [];
  const evaluate = async expression => {
    const result = await window.webContents.executeJavaScript(`(async () => {
      try { return { ok: true, value: await (${expression}) }; }
      catch (error) { return { ok: false, message: String(error && error.message || error) }; }
    })()`, true);
    if (!result?.ok) throw new Error(`Renderer smoke script error: ${result?.message || 'unknown renderer error'}`);
    return result.value;
  };
  const waitFor = async (expression, label) => {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      if (await evaluate(expression)) { checks.push(label); return; }
      await new Promise(resolve => setTimeout(resolve, 40));
    }
    throw new Error(`Renderer smoke failed: ${label}`);
  };
  const assert = async (expression, label) => {
    if (!await evaluate(expression)) throw new Error(`Renderer smoke failed: ${label}`);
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
      const input = form.elements.namedItem(name);
      if (input.type === 'checkbox') input.checked = value;
      else input.value = value;
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
    form.requestSubmit();
  })()`);
  const fakeKey = 'smoke-test-key-not-valid-do-not-call';

  await waitFor("document.getElementById('fatal-error').hidden && Boolean(window.workbench)", 'desktop bridge available');
  // Only remove records owned by this harness. The caller runs this in its
  // dedicated --smoke-test data directory; a previous interrupted run may remain.
  const initial = await state();
  for (const conversation of initial.conversations.filter(item => item.title.startsWith('Smoke '))) await invoke('conversation.delete', { id: conversation.id });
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
  await setFields('#model-form', { name: '同名对话模型', modelId: 'smoke-chat-a', kind: 'chat', stream: true, streamUsage: true, enabled: true });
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

  await click('[data-view="providers"]');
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
  return { passed: checks.length, checks };
}

module.exports = { runRendererSmoke };
