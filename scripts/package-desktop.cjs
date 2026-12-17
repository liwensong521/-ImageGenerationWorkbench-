const fs = require('node:fs');
const path = require('node:path');
const { packageLayout } = require('./package-layout.cjs');

const root = path.resolve(__dirname, '..');

// Copy the installed production closure at its original node_modules location,
// including nested versions and native optional dependencies for this platform.
// Never copy Electron's development dependency tree into resources/app.
function copyProductionDependencies(appTarget) {
  const visited = new Set();
  function locate(name, from) {
    for (let directory = from; ; directory = path.dirname(directory)) {
      const candidate = path.join(directory, 'node_modules', name);
      if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate;
      if (directory === root || path.dirname(directory) === directory) return null;
    }
  }
  function copy(name, from, optional = false) {
    const source = locate(name, from);
    if (!source) { if (optional) return; throw new Error(`缺少生产依赖 ${name}，请先运行 npm ci。`); }
    if (visited.has(source)) return;
    visited.add(source);
    const relative = path.relative(root, source);
    if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`生产依赖不在项目目录内：${name}`);
    fs.cpSync(source, path.join(appTarget, relative), {
      recursive: true,
      filter: entry => entry === source || !path.relative(source, entry).split(path.sep).includes('node_modules'),
    });
    const manifest = JSON.parse(fs.readFileSync(path.join(source, 'package.json'), 'utf8'));
    for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) {
      copy(dependency, source, Object.hasOwn(manifest.optionalDependencies || {}, dependency));
    }
  }
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies })) copy(name, root, Object.hasOwn(manifest.optionalDependencies || {}, name));
}

const args = process.argv.slice(2);
if (args.length > 1 || (args.length && !/^--name=[a-zA-Z0-9][a-zA-Z0-9_-]{0,99}$/.test(args[0]))) {
  throw new Error('用法：npm run package -- --name=ImagineWorkbench-win32-x64-批次标识（标识仅用英文字母、数字、下划线或连字符）。');
}
const releaseName = args.length ? args[0].slice('--name='.length) : 'ImagineWorkbench-win32-x64';
const { target, stagingParent } = packageLayout(root, releaseName);
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前便携版打包脚本仅支持 Windows x64。');
if (fs.existsSync(target)) throw new Error(`发布目录已存在，请先归档或移走 ${target} 后重新打包。`);

// Stage outside the entire main repository, including when source is a linked
// worktree. A same-volume move preserves ordinary inherited permissions without
// changing ACLs or weakening Electron's sandbox.
const staging = fs.mkdtempSync(path.join(stagingParent, '.imagine-package-'));
try {
  fs.cpSync(path.join(root, 'node_modules', 'electron', 'dist'), staging, { recursive: true });
  fs.renameSync(path.join(staging, 'electron.exe'), path.join(staging, 'ImagineWorkbench.exe'));
  const appTarget = path.join(staging, 'resources', 'app');
  fs.mkdirSync(appTarget, { recursive: true });
  // The app version may be shared by several local portable builds. Keep the
  // identifier with the runtime so moving or renaming its folder is harmless.
  fs.writeFileSync(path.join(staging, 'resources', 'build-info.json'),
    JSON.stringify({ build: releaseName, timestamp: new Date().toISOString() }) + '\n', { flag: 'wx' });
  for (const entry of ['app', 'core', 'package.json']) fs.cpSync(path.join(root, entry), path.join(appTarget, entry), { recursive: true });
  copyProductionDependencies(appTarget);
  fs.mkdirSync(path.join(appTarget, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'renderer-smoke.cjs'), path.join(appTarget, 'scripts', 'renderer-smoke.cjs'));
  fs.rmSync(path.join(staging, 'resources', 'default_app.asar'), { force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  // Windows scanners can briefly hold newly copied runtime files. Retry only
  // transient move errors, and never adopt or overwrite an existing release.
  for (let attempt = 0; ; attempt++) {
    if (fs.existsSync(target)) throw new Error(`发布目录已存在：${target}`);
    try { fs.renameSync(staging, target); break; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 5) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200 * (attempt + 1));
    }
  }
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
console.log(`Portable Windows app created: ${target}`);
