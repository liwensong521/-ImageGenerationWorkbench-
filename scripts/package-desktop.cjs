const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const target = path.join(root, 'release', 'ImagineWorkbench-win32-x64');
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('当前便携版打包脚本仅支持 Windows x64。');
if (fs.existsSync(target)) throw new Error('发布目录已存在，请先归档或移走 release/ImagineWorkbench-win32-x64 后重新打包。');
fs.mkdirSync(target, { recursive: true });
fs.cpSync(path.join(root, 'node_modules', 'electron', 'dist'), target, { recursive: true });
fs.renameSync(path.join(target, 'electron.exe'), path.join(target, 'ImagineWorkbench.exe'));
const appTarget = path.join(target, 'resources', 'app');
fs.mkdirSync(appTarget, { recursive: true });
for (const entry of ['app', 'core', 'package.json']) fs.cpSync(path.join(root, entry), path.join(appTarget, entry), { recursive: true });
fs.mkdirSync(path.join(appTarget, 'scripts'), { recursive: true });
fs.copyFileSync(path.join(root, 'scripts', 'renderer-smoke.cjs'), path.join(appTarget, 'scripts', 'renderer-smoke.cjs'));
fs.rmSync(path.join(target, 'resources', 'default_app.asar'), { force: true });
console.log(`Portable Windows app created: ${target}`);
