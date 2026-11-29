const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('starnestDesktop', {
  platform: process.platform,
  electron: process.versions.electron,
  chrome: process.versions.chrome,
  openMain: () => ipcRenderer.send('app:open-main'),
  hidePet: () => ipcRenderer.send('pet:hide'),
  showPet: () => ipcRenderer.send('pet:show'),
  openWallpaper: () => ipcRenderer.send('house:wallpaper'),
  openAvatar: () => ipcRenderer.send('avatar:open'),
  closeAvatar: () => ipcRenderer.send('avatar:close'),
  openDataDir: () => ipcRenderer.send('app:data-dir'),
  quit: () => ipcRenderer.send('app:quit'),
  petDragStart: (x, y) => ipcRenderer.send('pet:drag-start', { x, y }),
  petDragMove: (x, y) => ipcRenderer.send('pet:drag-move', { x, y }),
  petDragEnd: () => ipcRenderer.send('pet:drag-end'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('pet:set-ignore-mouse', !!ignore),
  getPetBounds: () => ipcRenderer.invoke('pet:bounds'),
  pickWorkspace: () => ipcRenderer.invoke('pet:pick-workspace'),
  /** 选文件夹（原生对话框；网页版没有这个桥，返回 undefined） */
  pickDirectory: (title) => ipcRenderer.invoke('app:pick-directory', { title }),
  petResize: (width, height) => ipcRenderer.send('pet:resize', { width, height }),
});
