const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('../../core/store.cjs');
const { createService } = require('../../core/service.cjs');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
function candidate(extra = {}) {
  return { title: '花瓶组图', commonRequirements: '柔和光线', expectedCount: 2, questions: [], items: [
    { itemId: 'cover', number: 1, name: '封面', group: '介绍', scene: '白色桌面', finalPrompt: '白色桌面上的花瓶', size: '1024x1024', count: 1 },
    { itemId: 'detail', number: 2, name: '细节', group: '介绍', scene: '瓶口特写', finalPrompt: '花瓶瓶口特写', size: '1024x1024', count: 1 },
  ], ...extra };
}
function setup(t, overrides = {}, native = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-batch-'));
  const outputDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-output-'));
  const authorizations = new Map();
  let store = createStore({ directory });
  const secrets = new Map();
  const vault = { available: () => true, has: key => secrets.has(key), get: key => secrets.get(key), set: (key, value) => secrets.set(key, value), delete: key => secrets.delete(key) };
  const calls = [];
  const options = { vault, adapter: {
    chat: async input => { calls.push(input); return { text: JSON.stringify(candidate()), usage: { total_tokens: 11 } }; },
    generate: async input => { calls.push(input); return { images: [{ bytes: PNG }] }; }, ...overrides,
  }, native: {
    importImages: async () => [{ bytes: PNG }],
    pickOutputDirectory: async () => { const authorizationId = crypto.randomUUID(); authorizations.set(authorizationId, outputDirectory); return { directory: outputDirectory, authorizationId }; },
    validateOutputDirectory: async ({ directory, authorizationId }) => authorizations.get(authorizationId) === directory,
    invalidateOutputAuthorizations: () => authorizations.clear(),
    ...native,
  } };
  let service = createService({ ...options, store });
  t.after(async () => { service.close(); await service.whenIdle(); store.close(); fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(outputDirectory, { recursive: true, force: true }); });
  const invoke = (method, payload) => service.invoke(method, payload);
  const provider = invoke('provider.save', { id: 'fake-provider', name: 'Fake', baseUrl: 'https://fake.example.com/v1', apiKey: 'test-only-secret' });
  const chat = invoke('model.save', { providerId: provider.id, name: 'Chat', modelId: 'fake-chat', kind: 'chat' });
  const image = invoke('model.save', { providerId: provider.id, name: 'Image', modelId: 'fake-image', kind: 'image', sizes: ['1024x1024'], referenceImages: true });
  return { invoke, directory, outputDirectory, calls, provider, chat, image, store: () => store, idle: () => service.whenIdle(),
    async ready(count = 2) {
      const p = this.project(); invoke('project.update', { id: p.id, expectedCount: count });
      const items = Array.from({ length: count }, (_, i) => ({ ...candidate().items[0], itemId: `item-${i + 1}`, number: i + 1, name: `图 ${i + 1}`, finalPrompt: `画面 ${i + 1}` }));
      const v = this.apply(p.id, candidate({ expectedCount: count, items }));
      invoke('plan.confirm', { projectId: p.id, versionId: v.id, modelBindingId: image.id });
      const authorization = await invoke('batch.pickDirectory', {});
      return { projectId: p.id, versionId: v.id, modelBindingId: image.id, batchSize: 4, mode: 'batch', outputDirectory: authorization.directory, outputAuthorizationId: authorization.authorizationId };
    },
    invalidate: () => authorizations.clear(),
    project(extra = {}) { const p = invoke('project.create', extra); return invoke('project.update', { id: p.id, expectedCount: 2 }); },
    send(conversationId, extra = {}) { return invoke('task.submit', { requestId: crypto.randomUUID(), conversationId, providerId: provider.id, modelBindingId: chat.id, kind: 'chat', prompt: '需求', ...extra }); },
    generate(projectId, extra = {}) { return invoke('plan.generate', { projectId, modelBindingId: chat.id, requestId: crypto.randomUUID(), ...extra }); },
    apply(projectId, value = candidate()) { return invoke('plan.apply', { projectId, candidate: value }); },
    reopen() { service.close(); store.close(); store = createStore({ directory }); service = createService({ ...options, store }); },
  };
}
module.exports = { setup, candidate, PNG };
