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
  petDragStart: (x, y, pet) => ipcRenderer.send('pet:drag-start', { x, y, pet }),
  petDragMove: (x, y) => ipcRenderer.send('pet:drag-move', { x, y }),
  petDragEnd: () => ipcRenderer.send('pet:drag-end'),
  setIgnoreMouse: (ignore) => ipcRenderer.send('pet:set-ignore-mouse', !!ignore),
  getPetBounds: () => ipcRenderer.invoke('pet:bounds'),
  pickWorkspace: () => ipcRenderer.invoke('pet:pick-workspace'),
  /** 选文件夹（原生对话框；网页版没有这个桥，返回 undefined） */
  pickDirectory: (title) => ipcRenderer.invoke('app:pick-directory', { title }),
  petResize: (width, height) => ipcRenderer.send('pet:resize', { width, height }),
  /** 贴边收纳状态（主进程推送）：{ edge: 'left'|'right'|'top'|'bottom'|null, tucked: boolean } */
  onPetDockState: (cb) => {
    const handler = (_event, state) => {
      try {
        cb(state);
      } catch {
        /* 渲染层异常不应影响主进程 */
      }
    };
    ipcRenderer.on('pet:dock-state', handler);
    return () => ipcRenderer.removeListener('pet:dock-state', handler);
  },
  /** 桌宠在窗口内的滑动偏移（贴边时窗口停住、桌宠继续滑到屏幕边，三角跟着头顶） */
  onPetOffset: (cb) => {
    const handler = (_event, offset) => {
      try {
        cb(offset);
      } catch {
        /* 渲染层异常不影响主进程 */
      }
    };
    ipcRenderer.on('pet:offset', handler);
    return () => ipcRenderer.removeListener('pet:offset', handler);
  },
  /** 手动把贴边的桌宠滑出来（悬停已自动滑出，这里给双击/点把手用） */
  petUntuck: () => ipcRenderer.send('pet:untuck'),
  /** 桌宠确认气泡已显示（自检用） */
  petSayAck: (text) => ipcRenderer.send('pet:say-ack', String(text || '').slice(0, 200)),
  /** 游戏模式状态（主进程轮询 /api/game/status 后推送）：{ active, kind } */
  onGameMode: (cb) => {
    const handler = (_event, state) => {
      try { cb(state); } catch { /* ignore */ }
    };
    ipcRenderer.on('pet:game-mode', handler);
    return () => ipcRenderer.removeListener('pet:game-mode', handler);
  },
  /** 游戏识图出话：{ line, game, kind } → 桌宠气泡 + 朗读 */
  onGameSay: (cb) => {
    const handler = (_event, payload) => {
      try { cb(payload); } catch { /* ignore */ }
    };
    ipcRenderer.on('pet:game-say', handler);
    return () => ipcRenderer.removeListener('pet:game-say', handler);
  },
  /** 全局热键 Alt+Space 触发：打开桌宠聊天面板 */
  onPetOpenChat: (cb) => {
    const handler = () => {
      try { cb(); } catch { /* ignore */ }
    };
    ipcRenderer.on('pet:open-chat', handler);
    return () => ipcRenderer.removeListener('pet:open-chat', handler);
  },
});
