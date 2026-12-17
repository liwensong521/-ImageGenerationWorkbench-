const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { packageLayout } = require('../scripts/package-layout.cjs');
const { spawnSync } = require('node:child_process');

test('packager publishes worktree code in main output and refuses an existing release', { skip: process.platform !== 'win32' || process.arch !== 'x64' }, t => {
  const { parent, repository } = fixture(t);
  const source = path.join(repository, '.worktrees', 'feature');
  const gitdir = path.join(repository, '.git', 'worktrees', 'feature');
  for (const directory of ['scripts', 'app', 'core', 'node_modules/electron/dist']) fs.mkdirSync(path.join(source, directory), { recursive: true });
  fs.mkdirSync(gitdir, { recursive: true });
  fs.writeFileSync(path.join(source, '.git'), `gitdir: ${gitdir}\n`);
  fs.writeFileSync(path.join(gitdir, 'commondir'), '../..\n');
  for (const script of ['package-desktop.cjs', 'package-layout.cjs']) fs.copyFileSync(path.join(__dirname, '..', 'scripts', script), path.join(source, 'scripts', script));
  fs.writeFileSync(path.join(source, 'scripts', 'renderer-smoke.cjs'), '// fixture smoke');
  fs.writeFileSync(path.join(source, 'package.json'), JSON.stringify({ name: 'worktree-code', dependencies: {} }));
  fs.writeFileSync(path.join(source, 'app', 'main.cjs'), '// feature source');
  fs.writeFileSync(path.join(source, 'node_modules', 'electron', 'dist', 'electron.exe'), 'fixture runtime');
  const script = path.join(source, 'scripts', 'package-desktop.cjs');
  const run = () => spawnSync(process.execPath, [script, '--name=trial'], { encoding: 'utf8' });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const target = path.join(repository, 'ImagineWorkbench-builds', 'trial');
  assert.equal(fs.readFileSync(path.join(target, 'ImagineWorkbench.exe'), 'utf8'), 'fixture runtime');
  const info = JSON.parse(fs.readFileSync(path.join(target, 'resources', 'build-info.json'), 'utf8'));
  assert.equal(info.build, 'trial');
  assert.equal(new Date(info.timestamp).toISOString(), info.timestamp);
  assert.equal(fs.readFileSync(path.join(target, 'resources', 'app', 'app', 'main.cjs'), 'utf8'), '// feature source');
  assert.equal(fs.existsSync(path.join(source, 'ImagineWorkbench-builds')), false);
  fs.writeFileSync(path.join(target, 'keep.txt'), 'preserve existing release');
  const second = run();
  assert.notEqual(second.status, 0);
  assert.match(second.stderr, /发布目录已存在/);
  assert.equal(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'preserve existing release');
  assert.deepEqual(fs.readdirSync(parent).filter(name => name.startsWith('.imagine-package-')), []);
});

function fixture(t) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-package-layout-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const repository = path.join(parent, 'repository');
  fs.mkdirSync(repository);
  return { parent, repository };
}

for (const gitMetadata of [true, false]) {
  test(`packages a ${gitMetadata ? 'main checkout' : 'source export'} beside its repository`, t => {
    const { parent, repository } = fixture(t);
    if (gitMetadata) fs.mkdirSync(path.join(repository, '.git'));
    assert.deepEqual(packageLayout(repository, 'release-1'), {
      target: path.join(repository, 'ImagineWorkbench-builds', 'release-1'),
      stagingParent: parent,
    });
  });
}

for (const absolute of [false, true]) {
  test(`nested linked worktree uses main checkout output and outside staging (${absolute ? 'absolute' : 'relative'} gitdir)`, t => {
    const { parent, repository } = fixture(t);
    const source = path.join(repository, '.worktrees', 'feature');
    const gitdir = path.join(repository, '.git', 'worktrees', 'feature');
    fs.mkdirSync(source, { recursive: true });
    fs.mkdirSync(gitdir, { recursive: true });
    fs.writeFileSync(path.join(source, '.git'), `gitdir: ${absolute ? gitdir : path.relative(source, gitdir)}\n`);
    fs.writeFileSync(path.join(gitdir, 'commondir'), absolute ? path.join(repository, '.git') : '../..\n');
    assert.deepEqual(packageLayout(source, 'release-2'), {
      target: path.join(repository, 'ImagineWorkbench-builds', 'release-2'),
      stagingParent: parent,
    });
  });
}
