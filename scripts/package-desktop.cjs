const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = path.join(root, 'ImagineWorkbench-builds', 'ImagineWorkbench-win32-x64');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前便携版打包脚本仅支持 Windows x64。');
if (fs.existsSync(target)) throw new Error(`发布目录已存在，请先归档或移走 ${target} 后重新打包。`);

// A workspace can carry Low integrity and restricted inherited permissions.
// Create files beside the workspace, then move on the same volume so the
// published runtime keeps ordinary Windows permissions without changing ACLs.
const staging = fs.mkdtempSync(path.join(path.dirname(root), '.imagine-package-'));
try {
  fs.cpSync(path.join(root, 'node_modules', 'electron', 'dist'), staging, { recursive: true });
  fs.renameSync(path.join(staging, 'electron.exe'), path.join(staging, 'ImagineWorkbench.exe'));
  const appTarget = path.join(staging, 'resources', 'app');
  fs.mkdirSync(appTarget, { recursive: true });
  for (const entry of ['app', 'core', 'package.json']) fs.cpSync(path.join(root, entry), path.join(appTarget, entry), { recursive: true });
  fs.mkdirSync(path.join(appTarget, 'scripts'), { recursive: true });
  fs.copyFileSync(path.join(root, 'scripts', 'renderer-smoke.cjs'), path.join(appTarget, 'scripts', 'renderer-smoke.cjs'));
  fs.rmSync(path.join(staging, 'resources', 'default_app.asar'), { force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.renameSync(staging, target);
} finally {
  fs.rmSync(staging, { recursive: true, force: true });
}
console.log(`Portable Windows app created: ${target}`);
