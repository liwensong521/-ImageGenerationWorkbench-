const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const fail = message => { throw Object.assign(new Error(message), { safe: true }); };
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const comparable = value => process.platform === 'win32' ? value.toLowerCase() : value;
const equalPath = (a, b) => comparable(path.resolve(a)) === comparable(path.resolve(b));
const within = (parent, child) => {
  const relative = path.relative(comparable(path.resolve(parent)), comparable(path.resolve(child)));
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
};

function sanitizeName(name, fallback = '未命名') {
  let result = String(name ?? '').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').trim().replace(/[. ]+$/g, '');
  if (!result || /^\.+$/.test(result)) result = fallback;
  if (/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(result)) result = `_${result}`;
  let bounded = '';
  for (const character of Array.from(result)) {
    if ((bounded + character).length > 80 || Buffer.byteLength(bounded + character) > 160) break;
    bounded += character;
  }
  return bounded.replace(/[. ]+$/g, '') || '未命名';
}

async function checkedDirectory(directory) {
  const absolute = path.resolve(directory);
  const root = path.parse(absolute).root;
  let current = root;
  for (const part of absolute.slice(root.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await fs.promises.lstat(current);
    if (!stat.isDirectory() || stat.isSymbolicLink() || !equalPath(await fs.promises.realpath(current), current)) fail('输出路径包含链接或无效目录。');
  }
  return absolute;
}

// Protected trees can legitimately be reached through a relocated user-data
// junction. Resolve the nearest existing ancestor, including optional children.
async function protectedRealPath(directory) {
  let current = path.resolve(directory);
  const absent = [];
  for (;;) {
    try { return path.join(await fs.promises.realpath(current), ...absent); }
    catch (error) {
      if (error.code !== 'ENOENT' || current === path.dirname(current)) throw error;
      // A dangling symlink is not an absent directory we can safely infer.
      let existing;
      try { existing = await fs.promises.lstat(current); }
      catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
      if (existing?.isSymbolicLink()) fail('无法验证应用数据目录的真实位置。');
      absent.unshift(path.basename(current)); current = path.dirname(current);
    }
  }
}

async function checkOutputDirectory(directory, { assetsDirectory, credentialsDirectory, dataDirectory } = {}) {
  try {
    if (typeof directory !== 'string' || !path.isAbsolute(directory) || /^(?:\\\\|\/\/)/.test(directory)) fail('请选择普通本机输出目录，不支持网络路径。');
    const canonical = await checkedDirectory(directory);
    for (const protectedDirectory of [assetsDirectory, credentialsDirectory, dataDirectory].filter(Boolean)) {
      const protectedPath = await protectedRealPath(protectedDirectory);
      if (within(protectedPath, canonical) || within(canonical, protectedPath)) fail('输出目录不能与应用数据、素材或凭证目录重叠。');
    }
    const probe = path.join(canonical, `.imagine-write-${randomUUID()}`);
    const probeLink = `${probe}.link`;
    let handle; let linked = false;
    try {
      handle = await fs.promises.open(probe, 'wx', 0o600);
      await handle.writeFile('probe');
      try { await fs.promises.link(probe, probeLink); linked = true; }
      catch { fail('输出目录必须支持硬链接以安全保存指令文档，请选择本机 NTFS 等受支持的目录。'); }
    } finally {
      try { if (linked) await fs.promises.unlink(probeLink); }
      finally { if (handle) { await handle.close(); await fs.promises.unlink(probe); } }
    }
    await checkedDirectory(canonical);
    return canonical;
  } catch (error) {
    if (error.safe) throw error;
    fail('输出目录不可用或不可写，请重新选择并检查可用空间。');
  }
}

async function readRegular(file, maxBytes) {
  const before = await fs.promises.lstat(file);
  if (!before.isFile() || before.isSymbolicLink() || before.nlink > 1 || before.size > maxBytes) fail('文件路径包含链接或内容过大。');
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  const handle = await fs.promises.open(file, flags);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.size > maxBytes) fail('文件在读取时发生变化。');
    const bytes = Buffer.alloc(opened.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const { bytesRead } = await handle.read(bytes, total, bytes.length - total, total);
      if (!bytesRead) break;
      total += bytesRead;
    }
    if (total !== opened.size) fail('文件在读取时发生变化。');
    return bytes.subarray(0, total);
  } finally { await handle.close(); }
}

async function ensureChild(parent, segment) {
  await checkedDirectory(parent);
  const child = path.join(parent, segment);
  if (path.dirname(child) !== parent || !within(parent, child)) fail('输出子路径无效。');
  try { await fs.promises.mkdir(child, { mode: 0o700 }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  await checkedDirectory(child);
  return child;
}

async function prepareRunDirectory({ directory, projectName, runId, safety = {} }) {
  if (!ID.test(runId || '')) fail('批次标识无效。');
  const root = await checkOutputDirectory(directory, safety);
  const runDirectory = path.join(root, `${sanitizeName(projectName)}_${digest(runId).slice(0, 16)}`);
  const marker = path.join(runDirectory, '.imagine-run.json');
  let exists = false;
  try { await fs.promises.lstat(runDirectory); exists = true; }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (!exists) {
    // Publish an initialized directory in one rename. A killed process can leave
    // its private stage, but never an unmarked final directory that blocks retry.
    const staging = await fs.promises.mkdtemp(path.join(root, '.imagine-init-'));
    const stageMarker = path.join(staging, '.imagine-run.json');
    let moved = false;
    try {
      if (!await writeExclusive(stageMarker, Buffer.from(JSON.stringify({ format: 'imagine-batch-output', runId })))) fail('无法初始化输出所属标记。');
      await checkedDirectory(root);
      try { await fs.promises.lstat(runDirectory); exists = true; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (!exists) {
        try { await fs.promises.rename(staging, runDirectory); moved = true; }
        catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error; }
      }
    } finally {
      if (!moved) {
        await fs.promises.unlink(stageMarker).catch(() => {});
        // Never recursively clear a directory that acquired other contents.
        await fs.promises.rmdir(staging).catch(() => {});
      }
    }
  }
  await checkedDirectory(runDirectory);
  let ownership;
  try { ownership = JSON.parse((await readRegular(marker, 4096)).toString('utf8')); }
  catch { fail('已有输出文件夹缺少有效所属标记，请选择其他目录。'); }
  if (ownership.format !== 'imagine-batch-output' || ownership.runId !== runId) fail('已有输出文件夹不属于当前批次。');
  return runDirectory;
}

async function writeExclusive(file, bytes) {
  await checkedDirectory(path.dirname(file));
  let handle;
  let identity;
  try {
    handle = await fs.promises.open(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    identity = await handle.stat();
    await handle.writeFile(bytes);
    await handle.sync();
    return true;
  } catch (error) {
    if (error.code === 'EEXIST' && !handle) return false;
    if (handle) {
      await handle.close(); handle = null;
      // Remove only the inode created by this call, never a replacement or a folder.
      try {
        const current = await fs.promises.lstat(file);
        if (identity && current.dev === identity.dev && current.ino === identity.ino && !current.isSymbolicLink()) await fs.promises.unlink(file);
      } catch { /* Keep the original failure. */ }
    }
    throw error;
  } finally { if (handle) await handle.close(); }
}

const publicationPrefix = file => `.imagine-publish-${digest(path.basename(file)).slice(0, 16)}-`;

async function finishPublication(file) {
  const stat = await fs.promises.lstat(file);
  if (!stat.isFile() || stat.isSymbolicLink()) fail('文件路径包含链接或无效文件。');
  if (stat.nlink === 1) return;
  // link() publishes without replacing any existing file. A crash before unlink
  // can leave precisely our temporary sibling as a second name for that inode.
  if (stat.nlink !== 2) fail('文件路径包含链接。');
  const prefix = publicationPrefix(file);
  for (const name of await fs.promises.readdir(path.dirname(file))) {
    if (!name.startsWith(prefix) || !/^[a-f0-9-]{36}\.tmp$/.test(name.slice(prefix.length))) continue;
    const temporary = path.join(path.dirname(file), name);
    const candidate = await fs.promises.lstat(temporary);
    if (candidate.isFile() && !candidate.isSymbolicLink() && candidate.dev === stat.dev && candidate.ino === stat.ino) {
      await fs.promises.unlink(temporary);
      return;
    }
  }
  fail('文件路径包含未知链接。');
}

async function publishExclusive(file, bytes) {
  const temporary = path.join(path.dirname(file), `${publicationPrefix(file)}${randomUUID()}.tmp`);
  let owned = false;
  try {
    owned = await writeExclusive(temporary, bytes);
    if (!owned) fail('无法创建临时文档。');
    await checkedDirectory(path.dirname(file));
    try { await fs.promises.link(temporary, file); return true; }
    catch (error) { if (error.code === 'EEXIST') return false; throw error; }
  } finally { if (owned) await fs.promises.unlink(temporary); }
}

async function saveBatchAsset({ directory, projectName, runId, batchNumber, number, name, attemptId, asset, assetsDirectory, safety = {} }) {
  if (!ID.test(runId || '') || !ID.test(attemptId || '') || !Number.isInteger(batchNumber) || batchNumber < 1 || !Number.isInteger(number) || number < 1
      || !asset || !/^[a-zA-Z0-9_-]+\.(png|jpg|webp)$/.test(asset.fileName) || !/^[a-f0-9]{64}$/i.test(asset.sha256 || '')) fail('图片输出参数无效。');
  try {
    await checkedDirectory(assetsDirectory);
    const bytes = await readRegular(path.join(assetsDirectory, asset.fileName), MAX_IMAGE_BYTES);
    const sha256 = digest(bytes);
    if (!bytes.length || sha256 !== asset.sha256.toLowerCase()) fail('素材内容校验失败，请检查本地图片。');
    const runDirectory = await prepareRunDirectory({ directory, projectName, runId, safety: { ...safety, assetsDirectory } });
    const batchDirectory = await ensureChild(runDirectory, `batch-${String(batchNumber).padStart(3, '0')}`);
    const extension = path.extname(asset.fileName);
    const stem = `${String(number).padStart(3, '0')}_${sanitizeName(name)}_${digest(attemptId).slice(0, 16)}`;
    for (let conflict = 0; conflict < 100; conflict++) {
      const suffix = conflict === 0 ? '' : `_${sha256.slice(0, 12)}${conflict === 1 ? '' : `-${conflict}`}`;
      const actualPath = path.join(batchDirectory, `${stem}${suffix}${extension}`);
      if (await writeExclusive(actualPath, bytes)) return { actualPath, sha256, bytes: bytes.length, directory, runDirectory };
      const prior = await fs.promises.lstat(actualPath);
      if (!prior.isFile() || prior.isSymbolicLink() || prior.nlink > 1) fail('文件路径包含链接或无效文件。');
      // A different size is already a conflict; do not read arbitrary large files.
      if (prior.size !== bytes.length) continue;
      const existing = await readRegular(actualPath, MAX_IMAGE_BYTES);
      if (digest(existing) === sha256) return { actualPath, sha256, bytes: bytes.length, directory, runDirectory };
    }
    fail('图片文件名冲突过多，请选择其他输出目录。');
  } catch (error) {
    if (error.safe) throw error;
    fail('图片已保留在图库，外部保存失败。请检查目录权限和磁盘空间后重试保存。');
  }
}

function checkManifest(value) {
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value)) {
    if (/^(?:api_?key|authorization(?:Id)?|outputAuthorizationId|password|secretKey|accessToken)$/i.test(key)) fail('输出清单不能包含敏感信息或目录授权。');
    checkManifest(child);
  }
}

async function writeRunDocuments({ directory, projectName, runId, version, markdown, manifest, safety = {} }) {
  if (!Number.isInteger(version) || version < 1 || typeof markdown !== 'string' || !manifest || manifest.runId !== runId) fail('批次文档参数无效。');
  checkManifest(manifest);
  const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2));
  const markdownBytes = Buffer.from(markdown);
  if (manifestBytes.length > 8 * 1024 * 1024 || markdownBytes.length > 8 * 1024 * 1024) fail('批次文档过大。');
  const runDirectory = await prepareRunDirectory({ directory, projectName, runId, safety });
  const markdownPath = path.join(runDirectory, `图片指令文档-v${version}.md`);
  if (!await publishExclusive(markdownPath, markdownBytes)) {
    await finishPublication(markdownPath);
    if (!markdownBytes.equals(await readRegular(markdownPath, 8 * 1024 * 1024))) fail('已有同版本文档的内容不同，不能覆盖。');
  }
  const manifestPath = path.join(runDirectory, 'generation-manifest.json');
  if (await publishExclusive(manifestPath, manifestBytes)) return { runDirectory, markdownPath, manifestPath };
  let prior;
  try { await finishPublication(manifestPath); prior = JSON.parse((await readRegular(manifestPath, 8 * 1024 * 1024)).toString('utf8')); }
  catch { fail('已有输出清单无效，不能安全更新。'); }
  if (prior.runId !== runId) fail('已有清单不属于当前批次。');
  const temporary = path.join(runDirectory, `.manifest-${randomUUID()}.tmp`);
  let owned = false;
  try {
    owned = await writeExclusive(temporary, manifestBytes);
    if (!owned) fail('无法创建临时清单。');
    await checkedDirectory(runDirectory);
    // Recheck immediately before the atomic replacement; links are never followed.
    const current = JSON.parse((await readRegular(manifestPath, 8 * 1024 * 1024)).toString('utf8'));
    if (current.runId !== runId) fail('输出清单所属批次已改变。');
    await fs.promises.rename(temporary, manifestPath); owned = false;
  } finally { if (owned) await fs.promises.unlink(temporary).catch(() => {}); }
  return { runDirectory, markdownPath, manifestPath };
}

module.exports = { sanitizeName, checkOutputDirectory, prepareRunDirectory, saveBatchAsset, writeRunDocuments };
