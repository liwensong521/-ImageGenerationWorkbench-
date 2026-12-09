const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawnSync } = require('node:child_process');
const { sanitizeName, checkOutputDirectory, prepareRunDirectory, saveBatchAsset, writeRunDocuments } = require('../core/output.cjs');

function setup(t) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-output-'));
  const directory = path.join(base, 'output');
  const dataDirectory = path.join(base, 'data');
  const assetsDirectory = path.join(dataDirectory, 'assets');
  fs.mkdirSync(directory); fs.mkdirSync(assetsDirectory, { recursive: true });
  const bytes = Buffer.from('validated local image fixture');
  const asset = { id: 'asset-one', fileName: 'asset-one.png', sha256: createHash('sha256').update(bytes).digest('hex') };
  fs.writeFileSync(path.join(assetsDirectory, asset.fileName), bytes);
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return { base, directory, dataDirectory, assetsDirectory, asset, bytes, safety: { dataDirectory, assetsDirectory }, projectName: '山水/画册', runId: 'run-one', attemptId: 'attempt-one', batchNumber: 1, number: 1, name: 'CON.png' };
}

test('output names stay single safe Windows segments including reserved names with extensions', () => {
  for (const name of ['CON', 'con.png', 'LPT9.jpeg', '..', '../outside', 'a\\b:c*?"<>|', '末尾. ', '', 'x'.repeat(120)]) {
    const result = sanitizeName(name);
    assert.ok(result.length > 0 && result.length <= 80);
    assert.doesNotMatch(result, /[\\/:*?"<>|\x00-\x1f]/);
    assert.doesNotMatch(result, /[. ]$/);
    assert.doesNotMatch(result, /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i);
  }
});

test('output directory validation refuses internal data overlap and leaves no probe files', async t => {
  const x = setup(t);
  assert.equal(await checkOutputDirectory(x.directory, x.safety), fs.realpathSync(x.directory));
  assert.deepEqual(fs.readdirSync(x.directory), []);
  for (const target of [x.dataDirectory, x.assetsDirectory, x.base, path.join(x.assetsDirectory, 'child'), '\\\\server\\share']) {
    await assert.rejects(checkOutputDirectory(target, x.safety));
  }
  assert.equal(fs.existsSync(path.join(x.assetsDirectory, 'child')), false);
});

test('directory preflight rejects unsupported hardlinks and clears its own probes before any output exists', async t => {
  const x = setup(t);
  t.mock.method(fs.promises, 'link', async () => { throw Object.assign(new Error('links unsupported'), { code: 'ENOTSUP' }); });
  await assert.rejects(checkOutputDirectory(x.directory, x.safety), /硬链接/);
  assert.deepEqual(fs.readdirSync(x.directory), []);
});

test('output directory validation rejects junction ancestors rather than following them', async t => {
  const x = setup(t); const linked = path.join(x.base, 'linked');
  fs.symlinkSync(x.directory, linked, 'junction');
  await assert.rejects(checkOutputDirectory(linked, x.safety), /链接|目录/);
  fs.mkdirSync(path.join(x.directory, 'child'));
  await assert.rejects(checkOutputDirectory(path.join(linked, 'child'), x.safety), /链接|目录/);
});

test('batch output persists an image in a safe hierarchy and repeated saves are idempotent', async t => {
  const x = setup(t);
  const first = await saveBatchAsset(x);
  assert.equal(first.sha256, x.asset.sha256);
  assert.deepEqual(fs.readFileSync(first.actualPath), x.bytes);
  assert.equal(path.basename(path.dirname(first.actualPath)), 'batch-001');
  assert.ok(path.relative(x.directory, first.actualPath).split(path.sep).length === 3);
  const second = await saveBatchAsset(x);
  assert.equal(second.actualPath, first.actualPath);
  assert.deepEqual(fs.readdirSync(path.dirname(first.actualPath)), [path.basename(first.actualPath)]);
});

test('a different file at the planned path is preserved and receives a deterministic conflict suffix', async t => {
  const x = setup(t); const first = await saveBatchAsset(x);
  fs.writeFileSync(first.actualPath, 'keep foreign contents');
  const second = await saveBatchAsset(x);
  assert.notEqual(first.actualPath, second.actualPath);
  assert.equal(fs.readFileSync(first.actualPath, 'utf8'), 'keep foreign contents');
  assert.deepEqual(fs.readFileSync(second.actualPath), x.bytes);
  assert.equal((await saveBatchAsset(x)).actualPath, second.actualPath);
});

test('batch output rejects changed source bytes and does not delete prior exported files', async t => {
  const x = setup(t); const first = await saveBatchAsset(x);
  fs.writeFileSync(path.join(x.assetsDirectory, x.asset.fileName), 'changed');
  await assert.rejects(saveBatchAsset({ ...x, attemptId: 'attempt-two' }), /校验|素材/);
  assert.deepEqual(fs.readFileSync(first.actualPath), x.bytes);
  await assert.rejects(saveBatchAsset({ ...x, asset: { ...x.asset, fileName: '../outside.png' } }));
});

test('batch output refuses a linked batch folder and never writes outside its root', async t => {
  const x = setup(t); const runDirectory = await prepareRunDirectory(x);
  const outside = path.join(x.base, 'outside'); fs.mkdirSync(outside);
  fs.symlinkSync(outside, path.join(runDirectory, 'batch-001'), 'junction');
  await assert.rejects(saveBatchAsset(x), /链接|路径/);
  assert.deepEqual(fs.readdirSync(outside), []);
});

test('existing foreign run folders cannot be adopted or cleared', async t => {
  const x = setup(t); const runDirectory = await prepareRunDirectory(x);
  const marker = path.join(runDirectory, '.imagine-run.json');
  fs.unlinkSync(marker); fs.writeFileSync(path.join(runDirectory, 'keep.txt'), 'keep');
  await assert.rejects(prepareRunDirectory(x), /所属|已有|标记/);
  assert.equal(fs.readFileSync(path.join(runDirectory, 'keep.txt'), 'utf8'), 'keep');
});

test('run documents retain the exact Markdown version and update the owned manifest without credentials', async t => {
  const x = setup(t); const markdown = '# 图片指令文档 v2\n\n最终提示词';
  const first = await writeRunDocuments({ ...x, version: 2, markdown, manifest: { runId: x.runId, outputs: [] } });
  assert.equal(fs.readFileSync(first.markdownPath, 'utf8'), markdown);
  await writeRunDocuments({ ...x, version: 2, markdown, manifest: { runId: x.runId, outputs: [{ itemId: 'one', saveStatus: 'saved' }] } });
  assert.equal(JSON.parse(fs.readFileSync(first.manifestPath, 'utf8')).outputs[0].saveStatus, 'saved');
  await assert.rejects(writeRunDocuments({ ...x, version: 2, markdown: 'changed version', manifest: { runId: x.runId } }), /文档|内容/);
  await assert.rejects(writeRunDocuments({ ...x, version: 2, markdown, manifest: { runId: x.runId, nested: { authorizationId: 'never-write' } } }), /敏感|授权/);
  assert.doesNotMatch(fs.readFileSync(first.manifestPath, 'utf8'), /never-write/);
});

test('manifest updates reject foreign contents without touching them', async t => {
  const x = setup(t); const args = { ...x, version: 1, markdown: 'plan', manifest: { runId: x.runId } };
  const files = await writeRunDocuments(args);
  fs.writeFileSync(files.manifestPath, JSON.stringify({ runId: 'someone-else' }));
  await assert.rejects(writeRunDocuments(args), /所属|已有|清单/);
  assert.equal(JSON.parse(fs.readFileSync(files.manifestPath, 'utf8')).runId, 'someone-else');
});

test('long Unicode titles and legal maximum-length identifiers can be exported on disk', async t => {
  const x = setup(t);
  const result = await saveBatchAsset({ ...x, projectName: '山'.repeat(100), name: '画'.repeat(100), runId: 'r'.repeat(128), attemptId: 'a'.repeat(128) });
  assert.deepEqual(fs.readFileSync(result.actualPath), x.bytes);
  assert.ok(Buffer.byteLength(path.basename(result.actualPath)) <= 255);
});

test('linked output files cannot be reused and their existing target is preserved', async t => {
  const x = setup(t); const first = await saveBatchAsset(x);
  const outside = path.join(x.base, 'keep.png'); fs.writeFileSync(outside, 'outside');
  fs.unlinkSync(first.actualPath); fs.linkSync(outside, first.actualPath);
  await assert.rejects(saveBatchAsset(x), /链接/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'outside');
});

test('protected junction aliases cannot hide real internal directories or their descendants', async t => {
  const x = setup(t); const alias = path.join(x.base, 'data-alias');
  fs.symlinkSync(x.dataDirectory, alias, 'junction');
  const child = path.join(x.dataDirectory, 'output'); fs.mkdirSync(child);
  const before = fs.readdirSync(x.dataDirectory);
  const safety = { dataDirectory: alias, assetsDirectory: path.join(alias, 'assets'), credentialsDirectory: path.join(alias, 'credentials') };
  for (const directory of [x.dataDirectory, child]) await assert.rejects(checkOutputDirectory(directory, safety), /重叠/);
  assert.deepEqual(fs.readdirSync(x.dataDirectory), before);
  assert.deepEqual(fs.readdirSync(child), []);
  // A not-yet-created credentials directory still resolves its existing aliases.
  assert.equal(await checkOutputDirectory(x.directory, safety), x.directory);
});

test('oversized conflicting regular files are preserved while the image receives a stable alternate name', async t => {
  const x = setup(t); const first = await saveBatchAsset(x);
  fs.truncateSync(first.actualPath, 20 * 1024 * 1024 + 1);
  const second = await saveBatchAsset(x);
  assert.notEqual(second.actualPath, first.actualPath);
  assert.equal(fs.statSync(first.actualPath).size, 20971521);
  assert.deepEqual(fs.readFileSync(second.actualPath), x.bytes);
  assert.equal((await saveBatchAsset(x)).actualPath, second.actualPath);
});

for (const [target, mode] of [['marker', 'error'], ['marker', 'exit'], ['markdown', 'exit'], ['manifest', 'exit'], ['markdown', 'published'], ['manifest', 'published']]) {
  test(`partial ${target} ${mode} permits a healthy retry in the same directory`, async t => {
    const x = setup(t);
    const args = { directory: x.directory, projectName: x.projectName, runId: x.runId, safety: x.safety,
      version: 1, markdown: '# Interruption recovery\n\nComplete immutable document', manifest: { runId: x.runId, outputs: [] } };
    const child = spawnSync(process.execPath, [path.join(__dirname, 'helpers/output-interrupt.cjs'), JSON.stringify(args), target, mode], { stdio: 'inherit', timeout: 10000 });
    assert.ifError(child.error);
    assert.equal(child.status, mode === 'error' ? 0 : 73);
    const saved = await writeRunDocuments(args);
    assert.equal(fs.readFileSync(saved.markdownPath, 'utf8'), args.markdown);
    assert.deepEqual(JSON.parse(fs.readFileSync(saved.manifestPath, 'utf8')), args.manifest);
    assert.deepEqual(fs.readFileSync(path.join(x.assetsDirectory, x.asset.fileName)), x.bytes);
    assert.equal((await writeRunDocuments(args)).runDirectory, saved.runDirectory);
  });
}

test('invalid output requests are rejected before creating folders', async t => {
  const x = setup(t);
  for (const change of [{ runId: '../escape' }, { attemptId: '../escape' }, { batchNumber: 0 }, { number: -1 }, { asset: { ...x.asset, fileName: 'image.exe' } }]) {
    await assert.rejects(saveBatchAsset({ ...x, ...change }));
  }
  assert.deepEqual(fs.readdirSync(x.directory), []);
});
