const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('xqDesktop', {
  isDesktop: true,
  applySettings: (s) => ipcRenderer.invoke('apply-settings', s),
  gameUrl: () => ipcRenderer.invoke('game-url'),
  wxQr: () => ipcRenderer.invoke('wx-qr'),
  wxPoll: (uuid) => ipcRenderer.invoke('wx-poll', uuid),
  phoneSend: (phone) => ipcRenderer.invoke('phone-send', phone),
  phoneLogin: (phone, code) => ipcRenderer.invoke('phone-login', phone, code),
  accountsLoad: () => ipcRenderer.invoke('accounts-load'),
  accountsSave: (str) => ipcRenderer.invoke('accounts-save', str),
  checkUpdate: () => ipcRenderer.invoke('check-update'),
  appVersion: () => ipcRenderer.invoke('app-version'),
  onTimer: (cb) => ipcRenderer.on('timer-fire', () => cb()),
});
