const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('workbench', Object.freeze({
  async invoke(method, payload) {
    const result = await ipcRenderer.invoke('workbench:invoke', method, payload);
    if (!result.ok) throw new Error(result.error);
    return result.data;
  },
  subscribe(listener) {
    if (typeof listener !== 'function') throw new TypeError('listener must be a function');
    const handler = (_event, update) => listener(update);
    ipcRenderer.on('workbench:update', handler);
    return () => ipcRenderer.removeListener('workbench:update', handler);
  },
}));
