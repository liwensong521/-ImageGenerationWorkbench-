// Focused Electron integration runner: only an isolated store and controlled adapters.
// Usage: electron --no-sandbox scripts/verify-material-batches.cjs --output=<directory>
// --no-sandbox is a test-host workaround; it is never part of the application launcher.
const { app, BrowserWindow, ipcMain, protocol, session, nativeImage } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { createStore } = require('../core/store.cjs');
const { createService } = require('../core/service.cjs');
const { exportAssets } = require('../core/export.cjs');

const outputArgument = process.argv.find(argument => argument.startsWith('--output='));
const output = path.resolve(outputArgument?.slice('--output='.length) || path.join(__dirname, '..', 'test-results', `material-batches-${Date.now()}`));
// Keep isolated data under the report directory: inherited shell TEMP can have
// a different Windows ACL and is not a reliable Electron application-data root.
fs.mkdirSync(output, { recursive: true });
const temporary = fs.mkdtempSync(path.join(output, '.isolated-data-'));
const rendererFile = path.resolve(__dirname, '../app/renderer/index.html');
const rendererUrl = pathToFileURL(rendererFile).href;
app.disableHardwareAcceleration();
app.setPath('userData', path.join(temporary, 'electron'));
protocol.registerSchemesAsPrivileged([{ scheme: 'asset', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
let window, service, store;
const calls = [], checks = [], errors = [];
const authorization = new Map();
const testImage = (variant = 0) => {
  const size = 128, pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const i = (y * size + x) * 4, border = Math.min(x, y, size - x - 1, size - y - 1);
    const edge = border > 9 && border < (variant ? 12 : 18), center = Math.hypot(x - 64, y - 64) < 27;
    const rgb = edge ? [180, 150, 85] : center ? (variant ? [132, 189, 166] : [194, 171, 123]) : [248, 244, 230];
    pixels[i] = rgb[2]; pixels[i + 1] = rgb[1]; pixels[i + 2] = rgb[0]; pixels[i + 3] = 255;
  }
  return nativeImage.createFromBitmap(pixels, { width: size, height: size }).resize({ width: 1024, height: 1024 }).toPNG();
};

async function run() {
  fs.mkdirSync(output, { recursive: true });
  store = createStore({ directory: path.join(temporary, 'data') });
  const secrets = new Map();
  const vault = { available: () => true, has: id => secrets.has(id), get: id => secrets.get(id), set: (id, secret) => secrets.set(id, secret), delete: id => secrets.delete(id) };
  const generatedDirectory = path.join(temporary, 'generated'); fs.mkdirSync(generatedDirectory);
  let chatResponse = null;
  const startService = () => createService({ store, vault, adapter: {
    chat: async input => { calls.push({ kind: 'chat', modelId: input.model.modelId }); assert.ok(chatResponse, 'unexpected chat request'); return { text: JSON.stringify(chatResponse), usage: { total_tokens: 1 } }; },
    generate: async input => { calls.push({ kind: 'image', modelId: input.model.modelId, prompt: input.prompt, params: input.params }); return { images: [{ bytes: testImage(calls.filter(c => c.kind === 'image').length > 2 ? 1 : 0) }] }; },
  }, native: {
    validateImage: async bytes => !nativeImage.createFromBuffer(bytes).isEmpty(),
    importImages: async () => [{ bytes: testImage(), name: '验证截图.png' }],
    pickOutputDirectory: async () => { const authorizationId = randomUUID(); authorization.set(authorizationId, generatedDirectory); return { directory: generatedDirectory, authorizationId }; },
    validateOutputDirectory: async ({ directory, authorizationId }) => authorization.get(authorizationId) === directory,
    invalidateOutputAuthorizations: () => authorization.clear(),
    exportAssets: async ids => exportAssets({ assets: ids.map(id => store.get('assets', id)), sourceDirectory: store.assetsDirectory, destination: path.join(output, `export-${randomUUID().slice(0, 8)}`) }),
  }, emit: update => { if (window && !window.isDestroyed()) window.webContents.send('workbench:update', update); } });
  service = startService();
  session.defaultSession.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (details, callback) => { errors.push(`unexpected network: ${details.url}`); callback({ cancel: true }); });
  protocol.handle('asset', async request => {
    const url = new URL(request.url), id = url.pathname.slice(1), asset = store.get('assets', id);
    if (url.hostname !== 'local' || !asset || !/^[a-zA-Z0-9_-]+\.(png|jpg|webp)$/.test(asset.fileName)) return new Response(null, { status: 404 });
    return new Response(fs.readFileSync(path.join(store.assetsDirectory, asset.fileName)), { headers: { 'Content-Type': asset.mimeType } });
  });
  ipcMain.handle('workbench:invoke', async (event, method, payload) => {
    if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== rendererUrl) return { ok: false, error: '请求来源无效。' };
    try { return { ok: true, data: await service.invoke(method, payload) }; }
    catch (error) { return { ok: false, error: error.safe ? error.message : '验证操作失败', ...(error.safe && error.code ? { code: error.code } : {}) }; }
  });
  window = new BrowserWindow({ width: 1440, height: 960, show: false, backgroundColor: '#f7f9fd', webPreferences: { preload: path.resolve(__dirname, '../app/preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, offscreen: true, backgroundThrottling: false } });
  window.webContents.on('console-message', (_event, level, message) => { if (level >= 3) errors.push(message); });
  window.webContents.on('render-process-gone', (_event, details) => errors.push(`renderer gone: ${details.reason}`));
  await window.loadFile(rendererFile);
  const evaluate = source => window.webContents.executeJavaScript(source);
  const invoke = (method, payload = {}) => evaluate(`window.workbench.invoke(${JSON.stringify(method)},${JSON.stringify(payload)})`);
  const waitFor = async (source, label) => {
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline) { if (await evaluate(source)) return; await new Promise(resolve => setTimeout(resolve, 40)); }
    throw new Error(`Timed out: ${label}`);
  };
  const check = async (source, label) => { assert.ok(await evaluate(source), label); checks.push(label); };
  const click = async selector => {
    await evaluate(`(() => { const element=document.querySelector(${JSON.stringify(selector)}); if(!element) throw Error('Missing control: '+${JSON.stringify(selector)}); if(element.disabled) throw Error('Disabled control: '+${JSON.stringify(selector)}); element.click(); })()`);
  };
  const screenshot = async name => {
    const target = path.join(output, `${name}.png`);
    for (let attempt = 0; ; attempt++) {
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))');
      try { fs.writeFileSync(target, (await window.webContents.capturePage(undefined, { stayHidden: true })).toPNG()); return target; }
      catch (error) {
        if (attempt >= 2 || !String(error.message).includes('UnknownVizError')) throw error;
        window.webContents.invalidate();
        await new Promise(resolve => setTimeout(resolve, 120));
      }
    }
  };
  await waitFor('typeof batchUI !== "undefined" && Boolean(window.workbench)', 'renderer and isolated bridge');
  await check('typeof window.require === "undefined" && document.getElementById("fatal-error").hidden', 'renderer has isolated preload and no startup error');
  const restart = async () => {
    service.close(); await service.whenIdle(); store.close();
    authorization.clear();
    store = createStore({ directory: path.join(temporary, 'data') });
    service = startService();
    await window.loadFile(rendererFile);
    await waitFor('typeof batchUI !== "undefined" && data.projects.length > 0', 'fresh renderer and persisted service');
  };
  const scenario = require(process.argv.includes('--scenario=version-results') ? './verify-version-results-ui.cjs' : './verify-material-batches-scenario.cjs');
  await scenario({ app, window, store, service, calls, checks, output, temporary, assert, randomUUID, evaluate, invoke, waitFor, check, click, screenshot, restart, setChatResponse: response => { chatResponse = response; } });
  assert.deepEqual(errors, [], 'no renderer error or external network request');
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: true, checkCount: checks.length, checks, requests: calls, errors }, null, 2));
  console.log(`Material batches Electron verification PASS (${checks.length} checks). ${output}`);
}

app.whenReady().then(run).then(() => finish(0), async error => {
  fs.mkdirSync(output, { recursive: true });
  fs.writeFileSync(path.join(output, 'report.json'), JSON.stringify({ passed: false, checks, errors, failure: error.stack }, null, 2));
  if (window && !window.isDestroyed()) try { fs.writeFileSync(path.join(output, 'failure.png'), (await window.webContents.capturePage(undefined, { stayHidden: true })).toPNG()); } catch {}
  console.error(error.stack); await finish(1);
});
async function finish(code) {
  service?.close(); if (service) await service.whenIdle();
  if (window && !window.isDestroyed()) window.destroy();
  try { store?.close(); } catch {}
  // Temporary application data only: screenshots and report stay in output.
  try { fs.rmSync(temporary, { recursive: true, force: true }); } catch {}
  app.exit(code);
}
