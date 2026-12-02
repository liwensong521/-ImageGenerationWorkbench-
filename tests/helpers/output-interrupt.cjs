// Separate process: terminate after real partial I/O without running cleanup.
const fs = require('node:fs');
const { prepareRunDirectory, writeRunDocuments } = require('../../core/output.cjs');
const [argsText, target, mode = 'exit'] = process.argv.slice(2);
const args = JSON.parse(argsText);
let fired = false;
function matches(value) {
  if (mode === 'published') return false;
  const text = String(value);
  return target === 'marker' ? text.includes('imagine-batch-output')
    : target === 'markdown' ? text === args.markdown
      : text.includes('"runId"') && !text.includes('imagine-batch-output');
}
const originalLink = fs.promises.link.bind(fs.promises);
if (mode === 'published') fs.promises.link = async (from, to) => {
  await originalLink(from, to);
  if ((target === 'markdown' && to.endsWith('.md')) || (target === 'manifest' && to.endsWith('generation-manifest.json'))) process.exit(73);
};
function interrupt() {
  fired = true;
  if (mode === 'exit') process.exit(73);
  throw Object.assign(new Error('simulated disk full after partial write'), { code: 'ENOSPC' });
}
const originalOpen = fs.promises.open.bind(fs.promises);
fs.promises.open = async (...input) => {
  const handle = await originalOpen(...input);
  const write = handle.writeFile.bind(handle);
  handle.writeFile = async (bytes, ...rest) => {
    if (!fired && matches(bytes)) { await write(Buffer.from(bytes).subarray(0, 5), ...rest); interrupt(); }
    return write(bytes, ...rest);
  };
  return handle;
};
const originalWrite = fs.promises.writeFile.bind(fs.promises);
fs.promises.writeFile = async (file, bytes, ...rest) => {
  if (!fired && matches(bytes)) { await originalWrite(file, Buffer.from(bytes).subarray(0, 5), ...rest); interrupt(); }
  return originalWrite(file, bytes, ...rest);
};
(async () => {
  try {
    if (target === 'marker') await prepareRunDirectory(args);
    else await writeRunDocuments(args);
    process.exitCode = 91; // Injection was expected to interrupt this call.
  } catch {
    if (!fired) process.exitCode = 92;
    else process.exitCode = mode === 'error' ? 0 : 93;
  }
})();
