const fs = require('node:fs');
const path = require('node:path');

const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const fail = message => { throw Object.assign(new Error(message), { safe: true }); };

async function checkedPath(target, directory = false) {
  const stat = await fs.promises.lstat(target);
  if (stat.isSymbolicLink() || !(directory ? stat.isDirectory() : stat.isFile()) || !samePath(await fs.promises.realpath(target), path.resolve(target))) fail('素材路径包含链接或无效文件，无法安全导出。');
  if (!directory && (stat.size <= 0 || stat.size > 20 * 1024 * 1024)) fail('素材文件为空或超过 20 MB。');
}

async function exportAssets({ assets, sourceDirectory, destination }) {
  if (!path.isAbsolute(sourceDirectory) || !path.isAbsolute(destination) || !Array.isArray(assets) || !assets.length || assets.length > 1000) fail('导出参数无效。');
  const directory = path.resolve(destination);
  if (directory === path.parse(directory).root) fail('导出目录无效。');
  let created = false;
  try {
    await checkedPath(sourceDirectory, true);
    const names = new Set();
    for (const asset of assets) {
      if (!asset || !/^[a-zA-Z0-9_-]+\.(png|jpg|webp)$/.test(asset.fileName) || names.has(asset.fileName)) fail('素材文件名无效或重复。');
      names.add(asset.fileName);
      await checkedPath(path.join(sourceDirectory, asset.fileName));
    }
    await fs.promises.mkdir(directory, { mode: 0o700 }); created = true;
    for (const asset of assets) await fs.promises.copyFile(path.join(sourceDirectory, asset.fileName), path.join(directory, asset.fileName), fs.constants.COPYFILE_EXCL);
    const images = assets.map(asset => ({ id: asset.id, fileName: asset.fileName, mimeType: asset.mimeType, bytes: asset.bytes, sha256: asset.sha256, createdAt: asset.createdAt, snapshot: asset.snapshot }));
    await fs.promises.writeFile(path.join(directory, 'images.json'), JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), images }, null, 2), { flag: 'wx', mode: 0o600 });
    return { saved: true, directory, count: assets.length };
  } catch (error) {
    if (created) await fs.promises.rm(directory, { recursive: true, force: true });
    if (error.safe) throw error;
    fail('图片导出未完成。请检查目标目录权限、可用空间及所选图片文件。');
  }
}

module.exports = { exportAssets };
