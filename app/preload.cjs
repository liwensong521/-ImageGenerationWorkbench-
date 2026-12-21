const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbench', Object.freeze({
  async invoke(method, payload, options) {
    const result = await ipcRenderer.invoke('workbench:invoke', method, payload);
    // Error custom properties are lost across contextBridge; send ordinary data
    // when the renderer needs a coded rejection, while preserving legacy callers.
    if (options?.envelope === true) return result;
    if (!result.ok) throw new Error(result.error);
    return result.data;
  },
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    const handler = (_event, update) => listener(update);
    ipcRenderer.on('workbench:update', handler);
    return () => ipcRenderer.removeListener('workbench:update', handler);
  },
  subscribeDownloadProgress(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    const handler = (_event, progress) => listener(progress);
    ipcRenderer.on('workbench:update-download-progress', handler);
    return () => ipcRenderer.removeListener('workbench:update-download-progress', handler);
  },
}));

// This ephemeral port belongs to a close request initiated by the main process.
// It is never passed through contextBridge or posted to the page.
ipcRenderer.on('workbench:close-prompt', (event, { kind, message, detail }) => {
  const [port] = event.ports;
  const byId = id => document.getElementById('window-close-' + id);
  const dialog = byId('dialog');
  const choose = kind === 'choose';
  const cancel = byId('cancel'), hide = byId('hide'), exit = byId('exit'), cross = byId('cross');
  const listeners = new AbortController();
  const { signal } = listeners;
  let opened = false;
  function finish(response) {
    if (signal.aborted) return;
    listeners.abort();
    if (opened && dialog.open) dialog.close();
    if (response !== undefined) port.postMessage(response);
    port.close();
  }
  if (!dialog || dialog.open || typeof dialog.showModal !== 'function' ||
      !cancel || !hide || !exit || !cross || !byId('title') || !byId('detail')) {
    finish('unavailable');
    return;
  }
  port.onmessage = ({ data }) => {
    if (data !== 'open' || opened) return finish();
    try {
      dialog.dataset.kind = kind;
      byId('title').textContent = message;
      byId('detail').textContent = detail;
      hide.hidden = !choose;
      exit.textContent = choose ? '退出应用' : '确认退出';
      hide.autofocus = choose;
      cancel.autofocus = !choose;
      for (const [button, response] of [[cross, 0], [cancel, 0], [hide, 1], [exit, choose ? 2 : 1]]) {
        if (button.hidden) continue;
        button.addEventListener('click', event => {
          if (event.isTrusted) finish(response);
        }, { signal });
      }
      dialog.addEventListener('cancel', event => { event.preventDefault(); finish(0); }, { signal });
      dialog.addEventListener('close', () => { if (!dialog.open) finish(0); }, { signal });
      dialog.addEventListener('keydown', event => {
        if (event.repeat && ['Enter', ' '].includes(event.key)) event.preventDefault();
      }, { signal });
      dialog.showModal();
      opened = true;
      (choose ? hide : cancel).focus({ preventScroll: true });
    } catch { finish('unavailable'); }
  };
  port.postMessage('ready');
});
