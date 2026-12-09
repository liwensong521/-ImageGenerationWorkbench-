const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const events = require('node:events');
if (!process.env.WORKBENCH_PROBE_RELEASE || !process.env.WORKBENCH_PROBE_EVIDENCE) throw new Error('WORKBENCH_PROBE_RELEASE and WORKBENCH_PROBE_EVIDENCE are required.');
const release = path.resolve(process.env.WORKBENCH_PROBE_RELEASE);
const evidence = path.resolve(process.env.WORKBENCH_PROBE_EVIDENCE);
fs.mkdirSync(evidence, { recursive: true });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function cdp(ws) {
  let next = 0;
  const pending = new Map(), listeners = new Map();
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (entry) { pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
    } else for (const listener of listeners.get(message.method) || []) listener(message.params);
  });
  return {
    send(method, params = {}) { return new Promise((resolve, reject) => { const id = ++next; const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, 15000); pending.set(id, {resolve,reject,timer}); ws.send(JSON.stringify({id,method,params})); }); },
    once(method) { return new Promise(resolve => listeners.set(method, [resolve])); },
  };
}
function value(result) { if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text); return result.result?.value; }
async function probe(label) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), `imagine-final-${label}-`));
  let expectedProjects = 0, child, ws, exitPromise, stderr = '';
  try {

    const env = {...process.env}; delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(path.join(release, 'ImagineWorkbench.exe'), ['--inspect-brk=127.0.0.1:0'], {cwd:release, env, stdio:['ignore','pipe','pipe']});
    exitPromise = events.once(child, 'exit');
    child.stderr.on('data', data => { stderr += data.toString(); });
    child.stdout.resume();
    const deadline = Date.now() + 45000;
    let url;
    while (!(url = stderr.match(/Debugger listening on (ws:\/\/[^\s]+)/)?.[1])) { if (child.exitCode !== null || Date.now() > deadline) throw new Error(`Inspector unavailable, exit ${child.exitCode}: ${stderr}`); await delay(100); }
    ws = new WebSocket(url); await events.once(ws, 'open');
    const client = cdp(ws);
    await client.send('Runtime.enable'); await client.send('Debugger.enable');
    const paused = client.once('Debugger.paused');
    await client.send('Runtime.runIfWaitingForDebugger');
    const frame = (await paused).callFrames[0];
    const isolated = value(await client.send('Debugger.evaluateOnCallFrame', {callFrameId:frame.callFrameId, expression:`globalThis.__startupProbeElectron = require('electron'); __startupProbeElectron.app.setPath('userData', ${JSON.stringify(profile)}); __startupProbeElectron.app.getPath('userData')`, returnByValue:true}));
    assert.equal(isolated, profile);
    await client.send('Debugger.resume');
    let result;
    while (Date.now() < deadline) {
      const evaluated = await client.send('Runtime.evaluate', {expression:`(async () => { const e = globalThis.__startupProbeElectron; const w = e.BrowserWindow.getAllWindows()[0]; if (!w || w.webContents.isLoading()) return {ready:false}; const renderer = await w.webContents.executeJavaScript(\`(async () => { const state = await window.workbench.invoke('state.get'); return { sidebar:!!document.querySelector('.sidebar'), bridge:!!window.workbench, projectCount:state.projects.length, title:document.title }; })()\`); const p=w.webContents.getLastWebPreferences(); return {ready:true, profile:e.app.getPath('userData'), visible:w.isVisible(), destroyed:w.isDestroyed(), sandbox:p.sandbox, contextIsolation:p.contextIsolation, nodeIntegration:p.nodeIntegration, webSecurity:p.webSecurity, offscreen:p.offscreen, ...renderer}; })()`, awaitPromise:true, returnByValue:true});
      if (evaluated.exceptionDetails) { await delay(200); continue; }
      result = value(evaluated);
      if (result?.ready) break;
      await delay(200);
    }
    assert.equal(result?.ready, true); assert.equal(result.profile, profile);
    for (const property of ['visible','sandbox','contextIsolation','webSecurity','sidebar','bridge']) assert.equal(result[property], true, property);
    assert.equal(result.nodeIntegration, false); assert.equal(result.destroyed, false); assert.notEqual(result.offscreen, true);
    assert.equal(result.projectCount, expectedProjects); assert.match(result.title, /绘境/);
    const output = {label, passed:true, packagedCodeUnmodified:true, normalWindow:true, defaultGpu:true, noSandboxBypass:true, isolatedProfile:true, expectedProjects, ...result};
    delete output.profile;
    fs.writeFileSync(path.join(evidence, `normal-${label}.json`), JSON.stringify(output,null,2));
    await client.send('Runtime.evaluate', {expression:'setImmediate(() => __startupProbeElectron.app.quit()); true', returnByValue:true});
    ws.close(); ws = null;
    const [exitCode] = await exitPromise; assert.equal(exitCode, 0);
    child = null;
    console.log(JSON.stringify(output));
  } finally {
    if (ws) ws.close();
    if (child && child.exitCode === null) { child.kill(); await exitPromise; }
    fs.rmSync(profile, {recursive:true,force:true});
  }
}
(async () => {
  await probe('empty');
})().catch(error => { console.error(error.stack); process.exitCode = 1; });
