'use strict';

// Real Electron/Windows integration probe. Only the upstream chat adapter is fake;
// the shipped main process, window, tray, IPC, SQLite and shutdown paths are real.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const root = path.resolve(__dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
const evidence = path.resolve(process.env.WORKBENCH_TRAY_EVIDENCE || path.join(root, 'test-results', 'tray-windows.json'));

function clientFor(ws) {
  let next = 0;
  const pending = new Map(), listeners = new Map();
  ws.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (entry) { pending.delete(message.id); clearTimeout(entry.timer); message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result); }
    } else listeners.get(message.method)?.(message.params);
  });
  return {
    send(method, params = {}) { return new Promise((resolve, reject) => {
      const id = ++next, timer = setTimeout(() => { pending.delete(id); reject(new Error(`Inspector timeout: ${method}`)); }, 15000);
      pending.set(id, { resolve, reject, timer }); ws.send(JSON.stringify({ id, method, params }));
    }); },
    once(method) { return new Promise(resolve => listeners.set(method, resolve)); },
  };
}
function value(result) {
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
  return result.result?.value;
}
async function until(read, accept, label, timeout = 20000) {
  const deadline = Date.now() + timeout;
  do { const result = await read(); if (accept(result)) return result; await delay(100); } while (Date.now() < deadline);
  throw new Error(`Timed out: ${label}`);
}

async function main() {
  assert.equal(process.platform, 'win32', 'This probe requires Windows.');
  const electronModule = require.resolve('electron');
  // The installed runtime may be under a Low-integrity workspace. Stage the
  // executable and app outside that workspace, without changing their ACLs.
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'imagine-tray-'));
  const source = path.join(stage, 'runtime', 'resources', 'app'), profile = path.join(stage, 'profile');
  let child, ws, exited, stderr = '', result;
  try {
    fs.cpSync(path.join(path.dirname(electronModule), 'dist'), path.join(stage, 'runtime'), { recursive: true });
    fs.mkdirSync(source);
    for (const name of ['app', 'core', 'package.json']) fs.cpSync(path.join(root, name), path.join(source, name), { recursive: true });
    fs.symlinkSync(path.dirname(path.dirname(electronModule)), path.join(source, 'node_modules'), 'junction');
    const hashes = {};
    for (const name of ['app/main.cjs', 'app/window-lifecycle.cjs']) {
      const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
      hashes[name] = hash(path.join(root, name));
      assert.equal(hash(path.join(source, name)), hashes[name]);
    }
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    child = spawn(path.join(stage, 'runtime', 'electron.exe'), ['--inspect-brk=127.0.0.1:0', source], { cwd: stage, env, stdio: ['ignore', 'pipe', 'pipe'] });
    exited = once(child, 'exit'); child.stdout.resume();
    child.stderr.on('data', bytes => { stderr += bytes.toString(); });
    const url = await until(() => {
      if (child.exitCode !== null) throw new Error(`Electron exited ${child.exitCode}: ${stderr}`);
      return stderr.match(/Debugger listening on (ws:\/\/[^\s]+)/)?.[1];
    }, Boolean, 'main inspector');
    ws = new WebSocket(url); await once(ws, 'open');
    const client = clientFor(ws);
    await client.send('Runtime.enable'); await client.send('Debugger.enable');
    const paused = client.once('Debugger.paused');
    await client.send('Runtime.runIfWaitingForDebugger');
    const frame = (await paused).callFrames[0];
    value(await client.send('Debugger.evaluateOnCallFrame', { callFrameId: frame.callFrameId, returnByValue: true, expression: `
      globalThis.__trayProbeRequire = process.getBuiltinModule('module').createRequire(${JSON.stringify(path.join(source, 'package.json'))});
      globalThis.__trayProbe = { electron: __trayProbeRequire('electron'), errors: [], started: false, release: null, quit: false };
      __trayProbe.electron.app.setPath('userData', ${JSON.stringify(profile)});
      __trayProbe.electron.app.on('will-quit', () => { __trayProbe.quit = true; });
      const originalMenu = __trayProbe.electron.Tray.prototype.setContextMenu;
      __trayProbe.electron.Tray.prototype.setContextMenu = function(menu) { __trayProbe.tray = this; __trayProbe.menu = menu; return originalMenu.call(this, menu); };
      __trayProbe.electron.dialog.showErrorBox = (title, message) => __trayProbe.errors.push({title, message});
      __trayProbeRequire(${JSON.stringify(path.join(source, 'core', 'openai.cjs'))}).createOpenAIAdapter = () => ({
        chat: ({signal}) => new Promise((resolve, reject) => {
          __trayProbe.started = true;
          signal.addEventListener('abort', () => reject(new Error('unexpected abort while hidden')), {once:true});
          __trayProbe.release = () => resolve({text:'Background task completed while hidden', usage:{total_tokens:7}});
        })
      });
      true;
    ` }));
    await client.send('Debugger.resume');
    const evaluate = async expression => value(await client.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }));
    const snapshot = () => evaluate(`(() => {
      const p=__trayProbe;
      if (!p.electron.app.isReady()) return {ready:false,errors:p.errors};
      const w=p.electron.BrowserWindow.getAllWindows()[0];
      if (!w || w.webContents.isLoading()) return {ready:false,errors:p.errors};
      const prefs=w.webContents.getLastWebPreferences();
      return {ready:true,visible:w.isVisible(),destroyed:w.isDestroyed(),sandbox:prefs.sandbox,contextIsolation:prefs.contextIsolation,nodeIntegration:prefs.nodeIntegration,webSecurity:prefs.webSecurity,errors:p.errors};
    })()`);
    const startup = await until(snapshot, x => x.ready || x.errors.length, 'normal window startup');
    assert.deepEqual(startup.errors, []); assert.equal(startup.visible, true);
    assert.equal(startup.sandbox, true); assert.equal(startup.contextIsolation, true);
    assert.equal(startup.nodeIntegration, false); assert.equal(startup.webSecurity, true);
    const decoded = await evaluate(`(() => { const icon=__trayProbeRequire(${JSON.stringify(path.join(source, 'app', 'window-lifecycle.cjs'))}).TRAY_ICON_DATA_URL; const image=__trayProbe.electron.nativeImage.createFromDataURL(icon); return {empty:image.isEmpty(),size:image.getSize()}; })()`);
    assert.equal(decoded.empty, false, 'the production tray icon must decode in real Electron');
    const renderer = async expression => evaluate(`__trayProbe.electron.BrowserWindow.getAllWindows()[0].webContents.executeJavaScript(${JSON.stringify(expression)})`);
    const taskId = await renderer(`(async () => {
      const invoke=(method,payload={})=>window.workbench.invoke(method,payload);
      const provider=await invoke('provider.save',{name:'Isolated tray probe',baseUrl:'https://example.com/v1',apiKey:'test-only-synthetic-key'});
      const model=await invoke('model.save',{providerId:provider.id,name:'Probe chat',modelId:'probe-chat',kind:'chat'});
      const conversation=await invoke('conversation.create',{title:'Tray probe'});
      const task=await invoke('task.submit',{requestId:'tray-probe-request',conversationId:conversation.id,providerId:provider.id,modelBindingId:model.id,kind:'chat',prompt:'Complete after hiding',params:{},referenceAssetIds:[]});
      return task.id;
    })()`);
    await until(() => evaluate('__trayProbe.started'), Boolean, 'chat request in flight');
    // Send the same native Windows system command as the title-bar X.
    const handle = await evaluate(`__trayProbe.electron.BrowserWindow.getAllWindows()[0].getNativeWindowHandle().readBigUInt64LE().toString()`);
    assert.match(handle, /^\d+$/);
    const command = `Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class TrayCloseProbe { [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l); }'; if (-not [TrayCloseProbe]::PostMessage([IntPtr]::new(${handle}), 0x0112, [IntPtr]::new(0xF060), [IntPtr]::Zero)) { exit 1 }`;
    const native = spawn(path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-Command', command], { stdio: 'inherit' });
    assert.equal((await once(native, 'exit'))[0], 0, 'native close command');
    const hidden = await until(snapshot, x => !x.visible || x.errors.length, 'close hides window');
    assert.deepEqual(hidden.errors, []); assert.equal(hidden.destroyed, false); assert.equal(hidden.visible, false);
    const tray = await evaluate(`({destroyed:__trayProbe.tray.isDestroyed(),bounds:__trayProbe.tray.getBounds(),labels:__trayProbe.menu.items.map(i=>i.label).filter(Boolean)})`);
    assert.equal(tray.destroyed, false); assert.ok(tray.bounds.width > 0); assert.ok(tray.bounds.height > 0);
    assert.deepEqual(tray.labels, ['打开绘境', '退出']);
    await evaluate('__trayProbe.release(); true');
    const completed = await until(() => renderer(`window.workbench.invoke('state.get').then(s=>({task:s.tasks.find(t=>t.id===${JSON.stringify(taskId)}),message:s.messages.find(m=>m.taskId===${JSON.stringify(taskId)} && m.role==='assistant')}))`), x => ['succeeded','failed','cancelled','uncertain'].includes(x.task?.status), 'task completes while hidden');
    assert.equal(completed.task.status, 'succeeded');
    assert.equal(completed.message.content, 'Background task completed while hidden');
    assert.equal((await snapshot()).visible, false);
    const reopened = [];
    for (const action of ['click', 'double-click', 'menu', 'second-instance']) {
      await evaluate(`(() => {const p=__trayProbe,w=p.electron.BrowserWindow.getAllWindows()[0]; w.minimize(); ${action === 'menu' ? "p.menu.items.find(i=>i.label==='打开绘境').click();" : action === 'second-instance' ? "p.electron.app.emit('second-instance');" : `p.tray.emit(${JSON.stringify(action)});`} return true;})()`);
      await until(() => evaluate(`(() => {const w=__trayProbe.electron.BrowserWindow.getAllWindows()[0];return w.isVisible()&&!w.isMinimized()&&w.isFocused();})()`), Boolean, `${action} restores window`);
      reopened.push(action);
      await evaluate('__trayProbe.electron.BrowserWindow.getAllWindows()[0].close(); true');
      await until(snapshot, x => !x.visible, 'rehide window');
    }
    await evaluate(`setImmediate(()=>__trayProbe.menu.items.find(i=>i.label==='退出').click()); true`);
    ws.close(); ws = null;
    const [exitCode] = await Promise.race([exited, new Promise((_,reject)=>{const timer=setTimeout(()=>reject(new Error('tray exit timed out')),10000);timer.unref();})]);
    assert.equal(exitCode, 0); child = null;
    result = { passed: true, platform: process.platform, node: process.version, sourceHashes: hashes, normalWindow: true, noSandboxBypass: true, isolatedProfile: true, icon: decoded, nativeCloseHidden: true, tray, taskStatusWhileHidden: completed.task.status, reopened, explicitExitCode: exitCode, upstream: 'synthetic chat adapter; no network request' };
    fs.mkdirSync(path.dirname(evidence), { recursive: true }); fs.writeFileSync(evidence, JSON.stringify(result, null, 2));
    console.log(JSON.stringify(result, null, 2));
  } finally {
    if (ws) ws.close();
    if (child && child.exitCode === null) { child.kill(); await exited; }
    // stage was allocated by this invocation, never supplied by the caller.
    assert.equal(path.dirname(stage), os.tmpdir()); assert.ok(path.basename(stage).startsWith('imagine-tray-'));
    fs.rmSync(stage, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
main().catch(error => { console.error(error.stack); process.exitCode = 1; });
