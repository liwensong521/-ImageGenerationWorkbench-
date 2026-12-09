'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { createNativeOutput } = require('../app/native-output.cjs');

async function fixture(t) {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'imagine-native-'));
  t.after(() => fs.rm(base, { recursive: true, force: true }));
  const directory = path.join(base, 'output');
  const dataDirectory = path.join(base, 'private');
  await fs.mkdir(directory); await fs.mkdir(dataDirectory);
  const rows = { batchRuns: {}, batchOutputs: {} }; const opened = []; const dialogs = [];
  let chosen = directory; let savePath = path.join(base, 'plan.md');
  const native = createNativeOutput({
    store: { directory: dataDirectory, assetsDirectory: path.join(dataDirectory, 'assets'), get: (table, id) => rows[table][id] },
    dialog: { async showOpenDialog(_win, options) { dialogs.push(options); return chosen ? { filePaths: [chosen] } : { canceled: true }; }, async showSaveDialog(_win, options) { dialogs.push(options); return savePath ? { filePath: savePath } : { canceled: true }; } },
    shell: { async openPath(value) { opened.push(value); return ''; } }, getWindow: () => undefined,
  });
  return { native, directory, base, dataDirectory, rows, opened, dialogs, choose: value => { chosen = value; }, save: value => { savePath = value; } };
}

// Would catch accepting a renderer path without the picker-issued capability.
test('picker authorizes exactly its safe directory; forged and invalidated tokens cannot write', async t => {
  const f = await fixture(t); const grant = await f.native.pickOutputDirectory();
  assert.equal(grant.directory, await fs.realpath(f.directory)); assert.match(grant.authorizationId, /^[\da-f-]{36}$/);
  assert.equal(await f.native.validateOutputDirectory(grant), grant.directory);
  await assert.rejects(f.native.validateOutputDirectory({ ...grant, directory: f.base }), /授权|重新选择/);
  await assert.rejects(f.native.validateOutputDirectory({ ...grant, authorizationId: 'fake' }), /授权|重新选择/);
  f.native.invalidateOutputAuthorizations();
  await assert.rejects(f.native.validateOutputDirectory(grant), /授权|重新选择/);
});

test('picker rejects protected directories and cancellation creates no authorization', async t => {
  const f = await fixture(t); f.choose(f.dataDirectory);
  await assert.rejects(f.native.pickOutputDirectory());
  f.choose(null); assert.equal((await f.native.pickOutputDirectory()).canceled, true);
});

test('authorization rechecks directory replacement by junction before use', async t => {
  const f = await fixture(t); const grant = await f.native.pickOutputDirectory();
  await fs.rmdir(f.directory); await fs.symlink(f.dataDirectory, f.directory, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.native.validateOutputDirectory(grant));
});

test('open folder uses stored output identity and rejects arbitrary paths and escaped stored paths', async t => {
  const f = await fixture(t); const grant = await f.native.pickOutputDirectory();
  const child = path.join(f.directory, 'run', 'batch-001'); await fs.mkdir(child, { recursive: true });
  const image = path.join(child, 'one.png'); await fs.writeFile(image, 'fixture');
  f.rows.batchRuns.run = { id: 'run', outputDirectory: grant.directory };
  f.rows.batchOutputs.out = { id: 'out', runId: 'run', actualPath: image };
  await f.native.openOutputDirectory({ outputId: 'out' }); assert.deepEqual(f.opened, [child]);
  await assert.rejects(f.native.openOutputDirectory({ path: f.base }));
  f.rows.batchOutputs.out.actualPath = path.join(f.base, 'outside.png');
  await assert.rejects(f.native.openOutputDirectory({ outputId: 'out' })); assert.equal(f.opened.length, 1);
});

test('opening output rejects a linked folder even when its string is inside the recorded root', async t => {
  const f = await fixture(t); await f.native.pickOutputDirectory();
  const child = path.join(f.directory, 'link'); await fs.symlink(f.dataDirectory, child, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    f.rows.batchRuns.run = { id: 'run', outputDirectory: f.directory };
    f.rows.batchOutputs.out = { id: 'out', runId: 'run', actualPath: path.join(child, 'one.png') };
    await assert.rejects(f.native.openOutputDirectory({ outputId: 'out' })); assert.equal(f.opened.length, 0);
  } finally {
    if (process.platform === 'win32') await fs.rmdir(child);
    else await fs.unlink(child);
  }
});

test('saved output opens its recorded root after the run moves, without restoring write authorization', async t => {
  const f = await fixture(t); const oldGrant = await f.native.pickOutputDirectory();
  const oldFolder = path.join(f.directory, 'run', 'batch-001'); await fs.mkdir(oldFolder, { recursive: true });
  const oldFile = path.join(oldFolder, 'one.png'); await fs.writeFile(oldFile, 'old-image');
  const newRoot = path.join(f.base, 'new-output'); await fs.mkdir(newRoot);
  f.rows.batchRuns.run = { id: 'run', outputDirectory: newRoot };
  f.rows.batchOutputs.out = { id: 'out', runId: 'run', outputDirectory: oldGrant.directory, actualPath: oldFile };
  f.native.invalidateOutputAuthorizations();
  await f.native.openOutputDirectory({ outputId: 'out', outputDirectory: newRoot });
  await f.native.openOutputDirectory({ runId: 'run' });
  assert.deepEqual(f.opened, [oldFolder, newRoot]);
  await assert.rejects(f.native.validateOutputDirectory(oldGrant), /授权|重新选择/);
});

test('saved output path must remain inside its own recorded root, even when inside the runs new root', async t => {
  const f = await fixture(t); const newRoot = path.join(f.base, 'new-output'); await fs.mkdir(newRoot);
  f.rows.batchRuns.run = { id: 'run', outputDirectory: newRoot };
  f.rows.batchOutputs.out = { id: 'out', runId: 'run', outputDirectory: f.directory, actualPath: path.join(newRoot, 'escape.png') };
  await assert.rejects(f.native.openOutputDirectory({ outputId: 'out' }), /超出|不安全/);
  assert.deepEqual(f.opened, []);
});

test('historical output root replaced by a junction is rejected without falling back to current run root', async t => {
  const f = await fixture(t); const newRoot = path.join(f.base, 'new-output'); await fs.mkdir(newRoot);
  f.rows.batchRuns.run = { id: 'run', outputDirectory: newRoot };
  f.rows.batchOutputs.out = { id: 'out', runId: 'run', outputDirectory: f.directory, actualPath: path.join(f.directory, 'one.png') };
  await fs.rmdir(f.directory); await fs.symlink(newRoot, f.directory, process.platform === 'win32' ? 'junction' : 'dir');
  await assert.rejects(f.native.openOutputDirectory({ outputId: 'out' }));
  assert.deepEqual(f.opened, []);
});

test('Markdown export preserves exact core text, sanitizes proposed filename and honors cancellation', async t => {
  const f = await fixture(t); const markdown = '# v2\n```text\n<script>literal</script>\n```\n';
  const result = await f.native.exportMarkdown({ markdown, defaultName: '../../CON.md' });
  assert.equal(result.saved, true); assert.equal(await fs.readFile(path.join(f.base, 'plan.md'), 'utf8'), markdown);
  assert.equal(path.basename(f.dialogs[0].defaultPath), f.dialogs[0].defaultPath);
  assert.match(f.dialogs[0].defaultPath, /\.md$/);
  f.save(null); assert.equal((await f.native.exportMarkdown({ markdown, defaultName: 'v2' })).canceled, true);
});
