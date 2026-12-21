'use strict';

// Portable editions have no installer. Never execute, extract or overwrite the
// download. Authorization to check a release is not authorization to launch it.
const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { validateProxy, parseReleaseVersion } = require('./update-network.cjs');
const { version: current } = require('../package.json');

const repo = 'liwensong521/-ImageGenerationWorkbench-';
const releases = 'https://github.com/' + repo + '/releases';
const latestApi = 'https://api.github.com/repos/' + repo + '/releases/latest';
const zipName = 'ImagineWorkbench.zip';
const maxZip = 1024 ** 3;
const hex = /^[a-fA-F0-9]{64}$/;
const safe = message => Object.assign(new Error(message), { safe: true });
function compare(a, b) {
  const left = a.split('.'), right = b.split('.');
  return left[0] - right[0] || left[1] - right[1] || left[2] - right[2];
}
const assetRoot = version => releases + '/download/v' + version + '/';

async function checkRelease(request, proxy, currentBuildTimestamp) {
  let response;
  try {
    response = await request({ method: 'GET', url: latestApi,
      headers: { 'User-Agent': 'ImagineWorkbench', Accept: 'application/vnd.github+json' },
      timeoutMs: 12000, maxBytes: 256 * 1024, ...(proxy ? { proxy } : {}) });
  } catch {
    throw safe(proxy ? '无法通过代理连接 GitHub，请检查代理地址和端口。' : '无法直连 GitHub，请设置下载代理后重试。');
  }
  const { statusCode, body } = response;
  if (statusCode === 404) throw safe('未找到公开正式版，或仓库不公开。无法判断是否有更新，请检查本地发布目录。');
  if (statusCode === 403 || statusCode === 429) throw safe('GitHub 访问受限，请稍后再试，或检查本地发布目录。');
  if (statusCode !== 200) throw safe('GitHub 暂时无法提供版本信息，请稍后再试。');
  let release;
  try { release = JSON.parse(body.toString('utf8')); } catch { /* invalid release below */ }
  const latest = typeof release?.tag_name === 'string' && release.tag_name.startsWith('v') && release.tag_name.slice(1);
  const parsed = parseReleaseVersion(latest);
  const publishedAt = typeof release?.published_at === 'string' && Number.isFinite(Date.parse(release.published_at))
    ? new Date(release.published_at).toISOString() : null;
  if (parseReleaseVersion(current)?.version !== current || !parsed || release.draft !== false || release.prerelease !== false ||
      release.html_url !== releases + '/tag/v' + latest || !publishedAt || !Array.isArray(release.assets)) {
    throw safe('无法确认此正式版的发布信息，请在 GitHub 发布页核对。');
  }
  const buildDelta = currentBuildTimestamp
    ? Date.parse(publishedAt) - Date.parse(currentBuildTimestamp)
    : 0;
  const delta = compare(parsed.version, current) || buildDelta;
  const name = 'ImagineWorkbench-' + latest + '-win-x64.zip';
  function asset(file, limit) {
    const matches = release.assets.filter(item => item?.name === file);
    const item = matches[0];
    return matches.length === 1 && item.state === 'uploaded' && Number.isSafeInteger(item.size) &&
      item.size > 0 && item.size <= limit && item.browser_download_url === assetRoot(latest) + file ? item : null;
  }
  const zip = delta > 0 && asset(name, maxZip);
  const checksum = zip && asset(name + '.sha256', 4096);
  const sha256 = typeof zip?.digest === 'string' && /^sha256:[a-fA-F0-9]{64}$/.test(zip.digest)
    ? zip.digest.slice(7).toLowerCase() : null;
  const available = zip && (sha256 || checksum) && (zip.digest == null || sha256);
  const notes = typeof release.body === 'string' ? release.body.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\u202A-\u202E\u2066-\u2069]/g, '').trim() : '';
  return {
    current, latest, relation: delta > 0 ? 'newer' : delta === 0 ? 'same' : 'older',
    notes: notes.length > 4000 ? notes.slice(0, 4000) + '…' : notes,
    publishedAt,
    filename: available ? name : null, bytes: available ? zip.size : null,
    sha256: available ? sha256 : null, checksumAvailable: Boolean(available && checksum),
  };
}

function folderLabel(release) {
  const match = /^([\d.]+)-[A-Za-z0-9][A-Za-z0-9_-]{0,99}-(\d{8}-\d{4})$/.exec(release);
  const parsed = match && parseReleaseVersion(match[1] + '-' + match[2]);
  return parsed ? { release, ...parsed } : null;
}

async function releaseDirectory(root) {
  if (!(await fs.lstat(root)).isDirectory()) throw safe('请选择本机真实发布目录，不支持符号链接。');
  const direct = folderLabel(path.basename(root));
  if (direct) return { ...direct, directory: root };
  let latest = null, ambiguous = false, count = 0;
  for await (const item of await fs.opendir(root)) {
    if (++count > 512) throw safe('目录项目过多，请直接选择具体版本文件夹。');
    if (!item.isDirectory() || item.isSymbolicLink()) continue;
    const label = folderLabel(item.name);
    if (!label) continue;
    // A new staging folder is not a delivered build until both files exist.
    // Do not fall back to a different release after an integrity failure.
    const directory = path.join(root, item.name);
    const file = path.join(directory, zipName);
    try {
      if (!(await fs.lstat(directory)).isDirectory() || !(await fs.lstat(file)).isFile() ||
          !(await fs.lstat(file + '.sha256')).isFile()) continue;
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    const order = latest ? compare(label.version, latest.version) || label.stamp.localeCompare(latest.stamp) : 1;
    if (order > 0) { latest = label; ambiguous = false; }
    else if (!order) ambiguous = true;
  }
  if (!latest) throw safe('未发现完整发布包。请选择含 ZIP 和 .sha256 的 ImagineWorkbench-builds 或其中的版本文件夹。');
  if (ambiguous) throw safe('同一版本和时间有多个包，请直接选择具体版本文件夹。');
  return { ...latest, directory: path.join(root, latest.release) };
}

// Only the native picker supplies paths. Check both the open handle and the
// name the user sees, including on the final reveal. Hash with bounded memory.
const sameFile = (a, b) => a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino &&
  a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
async function readFile(file, limit, checksum = false) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size === 0 || stat.size > limit) {
    throw safe(checksum ? '校验文件为空、过大或不是普通文件。' : '请选择不超过 1 GB 的本地普通 ZIP 文件。');
  }
  const handle = await fs.open(file, 'r');
  const changed = () => safe('文件在读取时发生变化，请重新检查。');
  try {
    if (!sameFile(stat, await handle.stat())) throw changed();
    const buffer = Buffer.alloc(Math.min(stat.size, 1024 * 1024));
    const hash = createHash('sha256');
    for (let offset = 0; offset < stat.size;) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, stat.size - offset), offset);
      if (!bytesRead || (checksum && bytesRead !== stat.size)) throw changed();
      if (!checksum && offset === 0 && (bytesRead < 4 || buffer.readUInt32LE(0) !== 0x04034b50)) {
        throw safe('这不是有效的便携版 ZIP 文件，请重新选择。');
      }
      hash.update(buffer.subarray(0, bytesRead));
      offset += bytesRead;
    }
    if (!sameFile(stat, await handle.stat()) || !sameFile(stat, await fs.lstat(file))) throw changed();
    if (!checksum) return { stat, sha256: hash.digest('hex') };
    const match = /^([a-fA-F0-9]{64})(?:[ \t]+\*?ImagineWorkbench\.zip)?$/.exec(buffer.toString('utf8').trim());
    if (!match) throw safe('本地 .sha256 文件格式或文件名不匹配，请核对来源。');
    return { stat, sha256: match[1].toLowerCase() };
  } finally { await handle.close(); }
}

async function unchanged(local) {
  const directory = path.dirname(local.file);
  return (await fs.lstat(directory)).isDirectory() && await fs.realpath(directory) === local.real &&
    sameFile(local.zip, await fs.lstat(local.file)) && sameFile(local.checksum, await fs.lstat(local.file + '.sha256'));
}

async function buildInfo(resourcesPath) {
  try {
    const file = path.join(resourcesPath, 'build-info.json');
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 1024) return null;
    const { build, timestamp } = JSON.parse(await fs.readFile(file, 'utf8'));
    if (typeof build === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/.test(build) &&
        typeof timestamp === 'string' && new Date(timestamp).toISOString() === timestamp) {
      return {
        label: build + ' · ' + new Date(timestamp).toLocaleString('zh-CN', { hour12: false }),
        timestamp: new Date(timestamp).toISOString(),
      };
    }
  } catch { /* No valid marker on older portable builds. */ }
  return null;
}

function createDesktopUpdate({ dialog, shell, getWindow, store, request, downloadFile, packaged = false, resourcesPath }) {
  let checked, local, busy = false, downloadAbort = null, downloadCompletion = null;
  let proxy = '';
  try { proxy = validateProxy(store?.getSetting('desktopUpdate', { proxy: '' })?.proxy ?? ''); } catch { proxy = ''; }
  async function cancelDownloadAndWait() {
    const completion = downloadCompletion;
    if (!completion) return false;
    downloadAbort?.abort();
    await completion;
    return true;
  }
  async function select(directory) {
    const result = await dialog.showOpenDialog(getWindow(), directory ? {
      title: '选择可信的 ImagineWorkbench-builds 或具体版本文件夹', properties: ['openDirectory', 'dontAddToRecent'],
    } : {
      title: '选择要计算 SHA-256 的便携版 ZIP', properties: ['openFile', 'dontAddToRecent'],
      filters: [{ name: '便携版 ZIP', extensions: ['zip'] }],
    });
    if (result.canceled || !result.filePaths?.length) return null;
    const file = result.filePaths[0];
    if (!path.isAbsolute(file) || /^[\\/]{2}/.test(file) || (!directory && path.extname(file).toLowerCase() !== '.zip')) {
      throw safe('请选择本机的发布目录或 ZIP 文件。');
    }
    return file;
  }
  const update = async function update(method, payload = {}) {
    if (method === 'update.info') {
      const info = packaged ? await buildInfo(resourcesPath) : null;
      return { version: current, packaged, build: info?.label ?? null };
    }
    if (method === 'update.proxy.get') return { proxy };
    if (method === 'update.proxy.set') {
      if (busy) throw safe('下载或校验正在进行，暂时不能更改代理。');
      const next = validateProxy(payload?.proxy);
      store?.setSetting('desktopUpdate', { proxy: next });
      proxy = next;
      checked = null;
      return { proxy };
    }
    if (method === 'update.cancel') {
      if (downloadAbort) { downloadAbort.abort(); return { canceled: true }; }
      return { canceled: false };
    }
    if (busy) throw safe('正在检查更新或校验文件，请稍候。');
    busy = true;
    try {
      if (method === 'update.check') {
        checked = null;
        const info = packaged ? await buildInfo(resourcesPath) : null;
        checked = await checkRelease(request, proxy, info?.timestamp);
        return { ...checked };
      }
      if (method === 'update.download') {
        if (!checked?.filename || checked.latest !== payload?.version) throw safe('尚未确认此版本的下载文件，请重新检查更新。');
        if (typeof downloadFile !== 'function') throw safe('此版本未启用应用内下载，请稍后重试。');
        const selected = await dialog.showSaveDialog(getWindow(), {
          title: '保存 ImagineWorkbench 更新包', defaultPath: checked.filename,
          filters: [{ name: 'Windows 便携版 ZIP', extensions: ['zip'] }],
        });
        if (selected.canceled || !selected.filePath) return { canceled: true };
        if (!path.isAbsolute(selected.filePath) || /^[\\/]{2}/.test(selected.filePath) || path.extname(selected.filePath).toLowerCase() !== '.zip') {
          throw safe('请选择本机磁盘上的 ZIP 文件路径。');
        }
        const controller = new AbortController();
        downloadAbort = controller;
        let resolveCompletion;
        const completion = new Promise(resolve => { resolveCompletion = resolve; });
        downloadCompletion = completion;
        const sendProgress = progress => {
          const window = getWindow();
          if (window && !window.isDestroyed?.() && typeof window.webContents?.send === 'function') {
            window.webContents.send('workbench:update-download-progress', progress);
          }
        };
        try {
          const url = assetRoot(checked.latest) + checked.filename;
          const result = await downloadFile({
            url, proxy, filePath: selected.filePath, expectedBytes: checked.bytes, expectedSha256: checked.sha256,
            maxBytes: maxZip, signal: controller.signal, onProgress: sendProgress,
            onCommit: () => { if (downloadAbort === controller) downloadAbort = null; },
          });
          return { canceled: false, filename: path.basename(selected.filePath), bytes: result.bytes, sha256: result.sha256, verified: Boolean(checked.sha256) };
        } catch (error) {
          if (controller.signal.aborted || error.message === 'DOWNLOAD_CANCELLED') return { canceled: true };
          throw error.safe ? error : safe('下载失败，请检查代理、网络和目标文件夹。');
        } finally {
          downloadAbort = null;
          if (downloadCompletion === completion) downloadCompletion = null;
          resolveCompletion();
        }
      }
      if (method === 'update.local') {
        local = null;
        const root = await select(true);
        if (!root) return { canceled: true };
        const { directory, release, version } = await releaseDirectory(root);
        if (!(await fs.lstat(directory)).isDirectory()) throw safe('不支持链接目录。');
        const real = await fs.realpath(directory);
        const file = path.join(directory, zipName);
        const checksum = await readFile(file + '.sha256', 4096, true);
        const zip = await readFile(file, maxZip);
        const candidate = { file, real, release, zip: zip.stat, checksum: checksum.stat };
        if (!await unchanged(candidate)) throw safe('发布目录已发生变化，请重新检查。');
        const matched = checksum.sha256 === zip.sha256;
        if (matched) local = candidate;
        return { canceled: false, release, version, matched, sha256: zip.sha256, bytes: zip.stat.size };
      }
      if (method === 'update.reveal') {
        if (!local || payload?.release !== local.release || !await unchanged(local)) throw safe('请先重新检查本地发布目录。');
        shell.showItemInFolder(local.file);
        return { opened: true };
      }
      if (method === 'update.verify') {
        const official = Object.hasOwn(payload, 'version');
        if (official && (!checked?.sha256 || payload.version !== checked.latest || Object.hasOwn(payload, 'sha256'))) {
          throw safe('没有此版本的 GitHub 摘要，请重新检查更新。');
        }
        const value = official ? checked.sha256 : (payload.sha256 ?? '');
        if (typeof value !== 'string' || (value && !hex.test(value))) throw safe('请填写 64 位十六进制 SHA-256 校验值。');
        const file = await select(false);
        if (!file) return { canceled: true };
        const { stat, sha256 } = await readFile(file, maxZip);
        const matched = value ? value.toLowerCase() === sha256 && (!official || checked.bytes === stat.size) : null;
        return { canceled: false, filename: path.basename(file), sha256, bytes: stat.size, matched,
          source: official ? 'github' : value ? 'manual' : null };
      }
      let url = releases;
      if (method === 'update.checksum') {
        if (!checked?.filename || checked.latest !== payload?.version || !checked.checksumAvailable) {
          throw safe('尚未确认此版本的下载文件，请重新检查更新。');
        }
        const response = await request({ method: 'GET', url: assetRoot(checked.latest) + checked.filename + '.sha256',
          kind: 'sidecar', headers: { 'User-Agent': 'ImagineWorkbench' }, timeoutMs: 12000, maxBytes: 4096, ...(proxy ? { proxy } : {}) });
        if (response.statusCode !== 200) throw safe('GitHub 未能提供校验文件，请稍后重试。');
        const match = /^([a-fA-F0-9]{64})(?:[ \t]+\*?([A-Za-z0-9._-]+))?$/.exec(response.body.toString('utf8').trim());
        if (!match || (match[2] && match[2] !== checked.filename)) throw safe('GitHub 校验文件格式或文件名无效，请在发布页核对。');
        if (checked.sha256 && checked.sha256 !== match[1].toLowerCase()) throw safe('GitHub 校验文件与发布信息不一致，请在发布页核对。');
        checked.sha256 = match[1].toLowerCase();
        return { sha256: checked.sha256 };
      } else if (method !== 'update.releases') throw safe('未知的更新操作。');
      await shell.openExternal(url);
      return { opened: true };
    } catch (error) {
      if (error.safe) throw error;
      if (method === 'update.local') throw safe('无法读取本地发布包，请确认所选版本含 ImagineWorkbench.zip 和 ImagineWorkbench.zip.sha256。');
      if (method === 'update.verify') throw safe('无法读取 ZIP 文件，请检查文件是否完整。');
      if (method === 'update.reveal') throw safe('无法定位发布包，请重新检查本地发布目录。');
      if (method === 'update.download') throw safe('下载失败，请检查代理、网络和目标文件夹。');
      throw safe('更新操作未完成，请稍后重试。');
    } finally { busy = false; }
  };
  update.isDownloading = () => Boolean(downloadCompletion);
  update.cancelDownload = cancelDownloadAndWait;
  return update;
}

module.exports = { createDesktopUpdate };
