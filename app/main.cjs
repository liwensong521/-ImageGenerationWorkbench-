const { app, BrowserWindow, ipcMain, protocol, dialog, shell, safeStorage, nativeImage, session, net: electronNet, Tray, Menu, MessageChannelMain } = require('electron');
const { installWindowClose, restoreWindow } = require('./window-close.cjs');
const { createDesktopUpdate } = require('./desktop-update.cjs');
const { createUpdateNetwork } = require('./update-network.cjs');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createStore } = require('../core/store.cjs');
const { createVault } = require('../core/vault.cjs');
const { createProtocolAdapter } = require('../core/protocol-adapter.cjs');
const { createService } = require('../core/service.cjs');
const { createBackup, restoreBackup } = require('../core/backup.cjs');
const { createNativeOutput } = require('./native-output.cjs');
const { createDocumentImporter } = require('./native-documents.cjs');
const { exportAssets } = require('../core/export.cjs');
const { randomUUID } = require('node:crypto');
const outputDirectory = (parent, prefix) => path.join(parent, `${prefix}-${new Date().toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}`);

const smoke = process.argv.includes('--smoke-test');
if (smoke) app.disableHardwareAcceleration();
const smokeDirectory = process.env.WORKBENCH_SMOKE_DIR || path.join(__dirname, '..', 'test-results');
if (smoke && !path.isAbsolute(smokeDirectory)) throw new Error('WORKBENCH_SMOKE_DIR must be an absolute path.');
const rendererFile = path.join(__dirname, 'renderer', 'index.html');
const rendererUrl = pathToFileURL(rendererFile).href;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const safeError = message => Object.assign(new Error(message), { safe: true });
protocol.registerSchemesAsPrivileged([{ scheme: 'asset', privileges: { standard: true, secure: true, supportFetchAPI: true } }]);
if (smoke) app.setPath('userData', path.join(smokeDirectory, 'smoke-data'));
let window;
let store;
let service;
let update;
let closing = false;
let quitWaitingForUpdate = false;
let windowClose;

function resolveAsset(assetId) {
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(assetId)) throw safeError('素材 ID 无效。');
  const asset = store.get('assets', assetId);
  if (!asset || !/^[a-zA-Z0-9_-]+\.(png|jpg|webp)$/.test(asset.fileName)) throw safeError('素材不存在。');
  const target = path.resolve(store.assetsDirectory, asset.fileName);
  if (path.dirname(target) !== path.resolve(store.assetsDirectory)) throw safeError('素材路径无效。');
  return { asset, target };
}

function createNative() {
  const output = createNativeOutput({ store, dialog, shell, getWindow: () => window });
  return {
    ...output,
    ...createDocumentImporter({ dialog, getWindow: () => window }),
    async validateImage(bytes) {
      try {
        if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') {
          if (!window || window.isDestroyed()) return false;
          // Chromium supports WebP while nativeImage only guarantees PNG/JPEG.
          // Only a base64 literal is passed to our isolated local renderer.
          const encoded = bytes.toString('base64');
          return await window.webContents.executeJavaScript(`(async () => {
            const bytes = Uint8Array.from(atob('${encoded}'), c => c.charCodeAt(0));
            const bitmap = await createImageBitmap(new Blob([bytes], {type: 'image/webp'}));
            const valid = bitmap.width > 0 && bitmap.height > 0 && bitmap.width * bitmap.height <= 40000000;
            bitmap.close(); return valid;
          })()`);
        }
        const image = nativeImage.createFromBuffer(bytes);
        if (image.isEmpty()) return false;
        const size = image.getSize();
        return size.width > 0 && size.height > 0 && size.width * size.height <= 40000000;
      } catch { return false; }
    },
    async importImages({ limit = 4, purpose } = {}) {
      const result = await dialog.showOpenDialog(window, { title: `选择${purpose === 'analysis' ? '分析截图' : '参考图片'}（最多 ${limit} 张）`, properties: ['openFile', 'multiSelections'], filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp'] }] });
      if (result.canceled) return [];
      if (result.filePaths.length > limit) throw safeError(`一次最多添加 ${limit} 张图片。`);
      const images = [];
      let totalBytes = 0;
      for (const file of result.filePaths) {
        const handle = await fs.promises.open(file, 'r');
        try {
          const stat = await handle.stat();
          if (!stat.isFile() || stat.size === 0 || stat.size > MAX_IMAGE_BYTES) throw safeError('每张参考图片必须是有效文件且不超过 20 MB。');
          totalBytes += stat.size;
          if (purpose === 'analysis' && totalBytes > 40 * 1024 * 1024) throw safeError('本次截图累计超过 40 MB，请先压缩图片。');
          const bytes = Buffer.alloc(stat.size + 1);
          const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
          if (bytesRead > MAX_IMAGE_BYTES || bytesRead !== stat.size) throw safeError('图片在读取时发生变化，请重新选择。');
          images.push({ name: path.basename(file), bytes: bytes.subarray(0, bytesRead) });
        } finally { await handle.close(); }
      }
      return images;
    },
    async exportAsset(assetId) {
      const { asset, target } = resolveAsset(assetId);
      const extension = path.extname(asset.fileName).slice(1);
      const result = await dialog.showSaveDialog(window, { title: '导出图片', defaultPath: asset.fileName, filters: [{ name: '图片', extensions: [extension] }] });
      if (result.canceled || !result.filePath) return { saved: false, canceled: true };
      if (path.resolve(result.filePath) !== target) await fs.promises.copyFile(target, result.filePath);
      return { saved: true, canceled: false };
    },
    async exportAssets(ids) {
      const selected = await dialog.showOpenDialog(window, { title: '选择图片导出位置（将新建独立文件夹）', properties: ['openDirectory', 'createDirectory'] });
      if (selected.canceled || !selected.filePaths[0]) return { saved: false, canceled: true };
      const assets = ids.map(assetId => resolveAsset(assetId).asset);
      return exportAssets({ assets, sourceDirectory: store.assetsDirectory, destination: outputDirectory(selected.filePaths[0], 'ImagineWorkbench-images') });
    },
    async backupData() {
      const selected = await dialog.showOpenDialog(window, { title: '选择完整备份保存位置（请保留整个新建文件夹）', properties: ['openDirectory', 'createDirectory'] });
      if (selected.canceled || !selected.filePaths[0]) return { saved: false, canceled: true };
      return createBackup({ store, destination: outputDirectory(selected.filePaths[0], 'ImagineWorkbench-backup') });
    },
    async restoreData() {
      const selected = await dialog.showOpenDialog(window, { title: '选择完整备份文件夹（内含 manifest.json）', properties: ['openDirectory'] });
      if (selected.canceled || !selected.filePaths[0]) return { restored: false, canceled: true };
      const confirmation = await dialog.showMessageBox(window, { type: 'warning', buttons: ['取消', '恢复数据'], defaultId: 0, cancelId: 0, noLink: true, message: '用此备份替换当前工作台数据？', detail: '将替换供应商、模型、对话、图片与加密凭证。应用会先校验完整性并保留当前数据的恢复点。跨电脑或系统账户时可能需要重新填写 API 密钥。此操作不会发送供应商请求。' });
      if (confirmation.response !== 1) return { restored: false, canceled: true };
      try {
        const result = await restoreBackup({ store, source: selected.filePaths[0] });
        if (result.restored) output.invalidateOutputAuthorizations();
        return result;
      }
      catch (error) {
        if (error.safe) {
          const locations = [['recoveryDirectory', '自动恢复点'], ['stageDirectory', '暂存目录']].flatMap(([key, label]) => {
            const value = error[key];
            if (typeof value !== 'string' || path.dirname(path.resolve(value)).toLowerCase() !== path.resolve(store.directory).toLowerCase()) return [];
            const allowed = key === 'recoveryDirectory' ? /^recovery-[a-f0-9-]+$/ : /^\.backup-stage-[a-f0-9-]+$/;
            return allowed.test(path.basename(value)) ? [`${label}：${value}`] : [];
          });
          throw Object.assign(new Error([error.message, ...locations].join('\n')), { safe: true });
        }
        throw error;
      }
    },
    async openDataDirectory() {
      const error = await shell.openPath(store.directory);
      if (error) throw safeError('无法打开数据目录。');
    },
  };
}

async function start() {
  store = createStore({ directory: app.getPath('userData') });
  const vault = createVault({ safeStorage, directory: store.directory });
  const allowLocalProviders = true; // Desktop only; each provider also requires explicit user opt-in.
  service = createService({ store, vault, allowLocalProviders, adapter: createProtocolAdapter({ allowLocalProviders }), native: createNative(), emit: update => {
    if (!closing && window && !window.isDestroyed()) window.webContents.send('workbench:update', update);
  } });
  session.defaultSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(contents === window?.webContents && permission === 'clipboard-sanitized-write' && details.isMainFrame === true && details.requestingUrl === rendererUrl);
  });
  session.defaultSession.setPermissionCheckHandler((contents, permission, _origin, details) =>
    contents === window?.webContents && permission === 'clipboard-sanitized-write' && details.isMainFrame === true && details.requestingUrl === rendererUrl);
  protocol.handle('asset', async request => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'local' || url.search || url.hash || request.method !== 'GET') return new Response(null, { status: 400 });
      const { asset, target } = resolveAsset(url.pathname.slice(1));
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(asset.mimeType)) return new Response(null, { status: 415 });
      const handle = await fs.promises.open(target, 'r');
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > MAX_IMAGE_BYTES) return new Response(null, { status: 413 });
        const bytes = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
        if (bytesRead !== stat.size || bytesRead > MAX_IMAGE_BYTES) return new Response(null, { status: 409 });
        return new Response(bytes.subarray(0, bytesRead), { headers: { 'Content-Type': asset.mimeType, 'Content-Security-Policy': "default-src 'none'", 'X-Content-Type-Options': 'nosniff' } });
      } finally { await handle.close(); }
    } catch { return new Response(null, { status: 404 }); }
  });
  const updateSession = session.fromPartition('workbench-update-network', { cache: false });
  const updateNetwork = createUpdateNetwork({ electronNet, updateSession });
  update = createDesktopUpdate({ dialog, shell, store, getWindow: () => window,
    request: updateNetwork.request, downloadFile: updateNetwork.download,
    packaged: app.isPackaged, resourcesPath: process.resourcesPath });
  ipcMain.handle('workbench:invoke', async (event, method, payload) => {
    if (closing || event.sender !== window?.webContents || event.senderFrame !== window.webContents.mainFrame || event.senderFrame.url !== rendererUrl) return { ok: false, error: '请求来源无效。' };
    try {
      if (typeof method === 'string' && method.startsWith('update.')) return { ok: true, data: await update(method, payload) };
      return { ok: true, data: await service.invoke(method, payload) };
    }
    catch (error) { return { ok: false, error: error.safe === true ? error.message : '操作未完成，请重试或检查本地数据目录。',
      ...(error.safe === true && (error.code === 'PROJECT_CONTEXT_LIMIT' ||
        method === 'project.material.chat' && error.code === 'MATERIAL_SPLIT_CONFLICT') ? { code: error.code } : {}) }; }
  });
  window = new BrowserWindow({ width: 1360, height: 900, minWidth: 900, minHeight: 680, show: !smoke, backgroundColor: '#f7f9fd', autoHideMenuBar: true, title: '绘境 · 个人 AI 创作工作台', webPreferences: { preload: path.join(__dirname, 'preload.cjs'), nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true, offscreen: smoke, backgroundThrottling: !smoke } });
  if (process.platform === 'win32' && !smoke) {
    windowClose = installWindowClose({ app, window, service, update, dialog, Tray, Menu, nativeImage, rendererUrl, MessageChannelMain });
  } else {
    window.on('close', event => { if (service?.isMaintaining()) event.preventDefault(); });
  }
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  window.webContents.on('will-attach-webview', event => event.preventDefault());
  await window.loadFile(rendererFile);
  if (smoke) {
    const webpFixture = Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64');
    const imageDecoding = { webp: await createNative().validateImage(webpFixture) };
    if (!imageDecoding.webp) throw new Error('WebP decoding check failed');
    const result = await window.webContents.executeJavaScript(`(async () => { const state = await window.workbench.invoke('state.get'); if (!Array.isArray(state.providers) || !document.querySelector('.sidebar')) throw new Error('IPC or renderer unavailable'); return { providerCount: state.providers.length, title: document.title, secureBridge: typeof window.require === 'undefined', bodyText: document.body.innerText.slice(0,300) }; })()`);
    if (!result.secureBridge) throw new Error('Node integration isolation failed');
    const rendererChecksFile = path.join(__dirname, '..', 'scripts', 'renderer-smoke.cjs');
    const interactions = fs.existsSync(rendererChecksFile) ? await require(rendererChecksFile).runRendererSmoke(window, store) : { skipped: 'UI harness not yet available' };
    const directory = smokeDirectory;
    fs.mkdirSync(directory, { recursive: true });
    await new Promise(resolve => setTimeout(resolve, 250));
    fs.writeFileSync(path.join(directory, 'desktop.png'), (await window.webContents.capturePage(undefined, { stayHidden: true })).toPNG());
    fs.writeFileSync(path.join(directory, 'desktop-smoke.json'), JSON.stringify({ passed: true, ...result, imageDecoding, interactions }, null, 2));
    console.log('Desktop smoke PASS: isolated preload, IPC, SQLite and renderer.');
    app.quit();
  }
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (closing) return;
  if (service?.isMaintaining()) { event.preventDefault(); return; }
  if (update?.isDownloading?.()) {
    event.preventDefault();
    if (!quitWaitingForUpdate) {
      quitWaitingForUpdate = true;
      update.cancelDownload().catch(() => {}).finally(() => {
        quitWaitingForUpdate = false;
        app.quit();
      });
    }
    return;
  }
  closing = true;
  windowClose?.dispose();
  service?.close?.();
  try { store?.close(); } catch { /* Already closed. */ }
});
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => { if (!closing) restoreWindow(window); });
  app.whenReady().then(start).catch(error => {
    if (smoke) {
      console.error('Desktop smoke failed:', error.name, error.code || '', String(error.message).replace(/(?:Bearer\s+|sk-)[^\s]+/g, '[redacted]'));
      console.error(String(error.stack || '').split('\n').slice(1).join('\n'));
    }
    else dialog.showErrorBox('绘境启动失败', '无法启动桌面工作台，请检查应用安装和本地数据目录访问权限。');
    app.exit(1);
  });
}
