const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('updateHelper', {
  getState: () => ipcRenderer.invoke('update-helper:getState'),
  onState: (cb) => {
    const listener = (_event, data) => { try { cb(data); } catch { /* ignore */ } };
    ipcRenderer.on('update-helper:state', listener);
    return () => ipcRenderer.removeListener('update-helper:state', listener);
  },
  finish: (launch) => ipcRenderer.send('update-helper:finish', { launch: Boolean(launch) }),
  retry: () => ipcRenderer.send('update-helper:retry'),
  close: () => ipcRenderer.send('update-helper:close'),
});
