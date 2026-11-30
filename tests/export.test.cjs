const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exportAssets } = require('../core/export.cjs');
function setup(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-export-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const sourceDirectory = path.join(directory, 'assets'); fs.mkdirSync(sourceDirectory);
  const assets = [{ id: 'one', fileName: 'one.png', mimeType: 'image/png', snapshot: { prompt: 'saved prompt' } }, { id: 'two', fileName: 'two.jpg', mimeType: 'image/jpeg' }];
  fs.writeFileSync(path.join(sourceDirectory, 'one.png'), 'first'); fs.writeFileSync(path.join(sourceDirectory, 'two.jpg'), 'second');
  return { sourceDirectory, assets, destination: path.join(directory, 'exported'), directory };
}
test('batch export copies every image and immutable details into a fresh directory', async t => {
  const x = setup(t);
  const result = await exportAssets(x);
  assert.equal(result.saved, true); assert.equal(result.count, 2);
  assert.equal(fs.readFileSync(path.join(x.destination, 'one.png'), 'utf8'), 'first');
  assert.equal(fs.readFileSync(path.join(x.destination, 'two.jpg'), 'utf8'), 'second');
  const metadata = JSON.parse(fs.readFileSync(path.join(x.destination, 'images.json'), 'utf8'));
  assert.equal(metadata.images[0].snapshot.prompt, 'saved prompt');
});
test('existing export directories are never overwritten', async t => {
  const x = setup(t); fs.mkdirSync(x.destination); fs.writeFileSync(path.join(x.destination, 'keep'), 'original');
  await assert.rejects(exportAssets(x));
  assert.equal(fs.readFileSync(path.join(x.destination, 'keep'), 'utf8'), 'original');
});
test('invalid paths and failed copies do not leave partial export folders', async t => {
  const x = setup(t);
  await assert.rejects(exportAssets({ ...x, assets: [{ id: 'bad', fileName: '../outside.png' }] }));
  assert.equal(fs.existsSync(x.destination), false);
  fs.unlinkSync(path.join(x.sourceDirectory, 'two.jpg'));
  await assert.rejects(exportAssets(x));
  assert.equal(fs.existsSync(x.destination), false);
});
test('export rejects a source directory junction instead of reading outside local assets', async t => {
  const x = setup(t);
  const linked = path.join(x.directory, 'linked'); fs.symlinkSync(x.sourceDirectory, linked, 'junction');
  await assert.rejects(exportAssets({ ...x, sourceDirectory: linked }));
  assert.equal(fs.existsSync(x.destination), false);
});
