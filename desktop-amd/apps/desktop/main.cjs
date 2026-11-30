/**
 * 星巢 StarNest · Electron 桌面壳
 * - 启动内置后端（开发用 tsx 源码，安装版用打包后的 dist/server/server.mjs）
 * - 主窗口加载工作台
 * - 透明置顶桌宠窗口（#/pet）
 * - 托盘、单实例、崩溃重启、日志
 */
const { app, BrowserWindow, Tray, Menu, nativeImage, shell, ipcMain, screen, dialog, globalShortcut, desktopCapturer } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const net = require('node:net');
const { spawn, execFile } = require('node:child_process');
const petBounds = require('./petBounds.cjs');

const isDev = !app.isPackaged;
// 固定应用名，保证 userData 目录稳定为 %APPDATA%\StarNest（不随 package.json name 变化）
app.setName('StarNest');
const APP_DIR = path.join(__dirname, '..', '..'); // <版本目录>/apps/desktop → 版本目录（旧结构是 desktop/ 的上一级）
const RES = process.resourcesPath;
const DATA_DIR = app.getPath('userData');
const LOG_DIR = path.join(DATA_DIR, 'logs');
const STATE_FILE = path.join(DATA_DIR, 'desktop-state.json');

let mainWindow = null;
let petWindow = null;
let avatarWindow = null;
let wallpaperWindow = null;
let tray = null;
let serverProcess = null;
let serverPort = 0;
let quitting = false;
let restartCount = 0;
let petVisible = true;
/** 贴边收纳状态：edge = 吸附到的边（null = 自由摆放），tucked = 是否已经收进边内 */
const petDock = { edge: null, tucked: false };
let petDockTimer = null;
let petLeaveSince = 0;

const DSH_NODE = path.join(process.env.USERPROFILE || '', '.dsh', 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', 'node.exe');

/* ---------------------------------------------------------------- 基础设施 */

function ensureDirs() {
  for (const dir of [DATA_DIR, LOG_DIR, path.join(DATA_DIR, 'data'), path.join(DATA_DIR, 'assets', 'pets')]) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* ignore */
    }
  }
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}`;
  try {
    const file = path.join(LOG_DIR, 'main.log');
    const exists = fs.existsSync(file) && fs.statSync(file).size > 0;
    fs.appendFileSync(file, (exists ? '' : '\uFEFF') + line + '\n', 'utf8');
  } catch {
    /* ignore */
  }
  console.log(line);
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return {};
  }
}

function writeState(patch) {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...readState(), ...patch }, null, 2));
  } catch {
    /* ignore */
  }
}

function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function resolveNode() {
  const candidates = [process.env.STARNEST_NODE, DSH_NODE, 'node'].filter(Boolean);
  for (const candidate of candidates) {
    if (candidate === 'node') return candidate;
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      /* ignore */
    }
  }
  return 'node';
}

async function waitForHealth(port, timeoutMs = 45000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return true;
    } catch {
      /* not ready */
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  return false;
}

/* ---------------------------------------------------------------- 后端 */

async function startServer() {
  serverPort = await findFreePort();
  const env = {
    ...process.env,
    STARNEST_HOST: '127.0.0.1',
    STARNEST_PORT: String(serverPort),
    STARNEST_ELECTRON: '1',
  };
  let command;
  let args;
  if (isDev) {
    // 开发模式兜底：assets/pets 是 gitignore 的开源素材包（约 90MB），
    // 若本地被清理掉，而用户目录里还留着（安装版复制过），自动补回来，避免桌宠退回静态 chibi。
    try {
      const petsDst = path.join(APP_DIR, 'assets', 'pets');
      const petsSrc = path.join(DATA_DIR, 'assets', 'pets');
      const dstEmpty = !fs.existsSync(petsDst) || fs.readdirSync(petsDst).length === 0;
      if (dstEmpty && fs.existsSync(petsSrc) && fs.readdirSync(petsSrc).length > 0) {
        fs.mkdirSync(petsDst, { recursive: true });
        fs.cpSync(petsSrc, petsDst, { recursive: true });
        log('桌宠素材已从用户目录补回', petsDst);
      }
    } catch (err) {
      log('补回桌宠素材失败', String(err));
    }
    command = resolveNode();
    args = ['--use-system-ca', '--import', 'tsx', 'src/server/index.ts'];
  } else {
    command = process.execPath;
    args = [path.join(RES, 'server', 'server.mjs')];
    env.ELECTRON_RUN_AS_NODE = '1';
    env.STARNEST_ROOT = DATA_DIR;
    env.STARNEST_WEB_DIST = path.join(RES, 'web');
    env.STARNEST_FETCH_SCRIPT = path.join(RES, 'scripts', 'fetch-pets.mjs');
  // 打包后资源在 resources/ 下（server.mjs 里 APP_ROOT 会指到解压根目录）
  env.STARNEST_RESOURCES = RES;
    env.STARNEST_PETS_DIR = path.join(DATA_DIR, 'assets', 'pets');
    env.STARNEST_BUILTIN_HOUSE = path.join(RES, 'house', 'themes');
    // 首次安装：把随包素材复制到可写目录
    const bundledPets = path.join(RES, 'assets', 'pets');
    const userPets = path.join(DATA_DIR, 'assets', 'pets');
    if (fs.existsSync(bundledPets) && !fs.existsSync(path.join(userPets, 'index.json'))) {
      try {
        fs.cpSync(bundledPets, userPets, { recursive: true });
        log('桌宠素材已复制到用户目录');
      } catch (err) {
        log('复制桌宠素材失败', String(err));
      }
    }
  }

  log('启动后端', command, args.join(' '), 'port=', serverPort);
  serverProcess = spawn(command, args, {
    cwd: isDev ? APP_DIR : RES,
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const serverLog = fs.createWriteStream(path.join(LOG_DIR, 'server.log'), { flags: 'a' });
  serverProcess.stdout.pipe(serverLog);
  serverProcess.stderr.pipe(serverLog);
  serverProcess.on('exit', (code, signal) => {
    log('后端退出', code, signal);
    serverProcess = null;
    if (!quitting && restartCount < 3) {
      restartCount += 1;
      log('尝试重启后端（第', restartCount, '次）');
      setTimeout(() => {
        startServer()
          .then(() => mainWindow?.loadURL(baseUrl()))
          .catch((err) => log('重启失败', String(err)));
      }, 1200);
    }
  });

  const ok = await waitForHealth(serverPort);
  if (!ok) throw new Error('后端启动超时，请查看 logs/server.log');
  log('后端就绪 http://127.0.0.1:' + serverPort);
}

const baseUrl = () => `http://127.0.0.1:${serverPort}`;

/* ---------------------------------------------------------------- 窗口 */

function createMainWindow() {
  const state = readState();
  mainWindow = new BrowserWindow({
    width: state.width || 1440,
    height: state.height || 940,
    x: state.x,
    y: state.y,
    minWidth: 1040,
    minHeight: 680,
    show: false,
    backgroundColor: '#f7f6f4',
    title: '星巢 StarNest',
    icon: path.join(__dirname, 'icon.png'),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  mainWindow.loadFile(path.join(__dirname, 'loading.html'));
  mainWindow.once('ready-to-show', () => {
    if (!process.env.STARNEST_HIDDEN) mainWindow.show();
  });
  mainWindow.on('close', (event) => {
    if (quitting) return;
    const state = readState();
    if (state.closeToTray !== false) {
      event.preventDefault();
      mainWindow.hide();
      log('主窗口隐藏到托盘');
    }
  });
  mainWindow.on('resize', debounce(() => saveWindowBounds(), 400));
  mainWindow.on('move', debounce(() => saveWindowBounds(), 400));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(baseUrl())) return { action: 'allow' };
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

function saveWindowBounds() {
  if (!mainWindow) return;
  const bounds = mainWindow.getBounds();
  writeState({ x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height });
}

function debounce(fn, delay) {
  let timer = null;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), delay);
  };
}

async function openMain() {
  if (!mainWindow) createMainWindow();
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function petWindowSize() {
  // 上次窗口尺寸（渲染层按立绘宽度自适应后会写回），没有就用紧凑默认值
  const state = readState();
  const width = Number(state.petW);
  const height = Number(state.petH);
  if (Number.isFinite(width) && width >= 120 && width <= 520 && Number.isFinite(height) && height >= 180 && height <= 620) {
    return { width: Math.round(width), height: Math.round(height) };
  }
  return { width: 200, height: 300 };
}

/**
 * 小屋壁纸窗口：全屏无边框，可选置顶（给「桌面壁纸 / 副屏陪伴」用）。
 * 内容是 #/house?wallpaper=1，由 fish-house 同构主题包驱动。
 */
function createWallpaperWindow() {
  if (wallpaperWindow) {
    // 不抢焦点：避免用户点托盘/快捷方式时，壁纸窗口突然跳到最前面遮住主界面
    wallpaperWindow.showInactive();
    return wallpaperWindow;
  }
  const area = screen.getPrimaryDisplay().bounds;
  wallpaperWindow = new BrowserWindow({
    width: area.width,
    height: area.height,
    x: area.x,
    y: area.y,
    frame: false,
    fullscreen: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    resizable: false,
    backgroundColor: '#000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  wallpaperWindow.setAlwaysOnTop(true, 'floating');
  wallpaperWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  wallpaperWindow.loadURL(`${baseUrl()}/#/house?wallpaper=1&sound=1`);
  wallpaperWindow.on('closed', () => {
    wallpaperWindow = null;
    try { updateTrayMenu(); } catch { /* ignore */ }
  });
  wallpaperWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown' && input.key === 'Escape') {
      event.preventDefault();
      wallpaperWindow?.close();
    }
  });
  return wallpaperWindow;
}

/**
 * 虚拟形象（皮套）窗口：透明 + 置顶 + 无边框，供 OBS「窗口捕获」直接取画面。
 * 与桌宠窗口的区别：可缩放（按直播分辨率）、不点击穿透（方便在窗口里切换模型）、
 * 且页面用 ?transparent=1 隐藏所有侧栏/卡片，只留 3D 舞台。
 */
function createAvatarWindow() {
  if (avatarWindow) {
    avatarWindow.show();
    return avatarWindow;
  }
  const state = readState();
  const area = screen.getPrimaryDisplay().workArea;
  const width = Number(state.avatarWidth) || 480;
  const height = Number(state.avatarHeight) || 760;
  avatarWindow = new BrowserWindow({
    width,
    height,
    x: state.avatarX ?? area.x + Math.round((area.width - width) / 2),
    y: state.avatarY ?? area.y + 60,
    frame: false,
    transparent: true,
    resizable: true,
    movable: true,
    hasShadow: false,
    skipTaskbar: false,
    alwaysOnTop: true,
    show: false,
    title: 'StarNest 虚拟形象',
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (process.env.STARNEST_HIDDEN) avatarWindow.webContents.setAudioMuted(true);
  avatarWindow.setAlwaysOnTop(true, 'floating');
  avatarWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  avatarWindow.loadURL(`${baseUrl()}/#/avatar?transparent=1`);
  avatarWindow.once('ready-to-show', () => {
    if (!process.env.STARNEST_HIDDEN) avatarWindow.showInactive();
    log(process.env.STARNEST_HIDDEN ? '虚拟形象窗口已就绪（静默模式，未显示）' : '虚拟形象窗口已显示（OBS 可用「窗口捕获」）');
  });
  avatarWindow.on('moved', debounce(() => {
    if (!avatarWindow) return;
    const [x, y] = avatarWindow.getPosition();
    writeState({ avatarX: x, avatarY: y });
  }, 300));
  avatarWindow.on('resized', debounce(() => {
    if (!avatarWindow) return;
    const [w, h] = avatarWindow.getSize();
    writeState({ avatarWidth: w, avatarHeight: h });
  }, 300));
  avatarWindow.on('closed', () => {
    avatarWindow = null;
  });
  return avatarWindow;
}

/* ---------------------------------------------------------------- 桌宠边界 / 贴边收纳 */

/** 窗口所在显示器的工作区（多屏时按窗口中心点判定） */
function petWorkArea(bounds) {
  try {
    const b = bounds || (petWindow && !petWindow.isDestroyed() ? petWindow.getBounds() : null);
    const point = b
      ? { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) }
      : screen.getCursorScreenPoint();
    return screen.getDisplayNearestPoint(point).workArea;
  } catch {
    return screen.getPrimaryDisplay().workArea;
  }
}

/** 把收纳状态推给渲染层（决定是否显示贴边小把手） */
function pushPetDock() {
  if (!petWindow || petWindow.isDestroyed()) return;
  try {
    petWindow.webContents.send('pet:dock-state', { edge: petDock.edge, tucked: petDock.tucked });
  } catch {
    /* 渲染层还没就绪时忽略 */
  }
}

function setPetBounds(next) {
  if (!petWindow || petWindow.isDestroyed()) return;
  try {
    petWindow.setBounds({
      x: Math.round(next.x),
      y: Math.round(next.y),
      width: Math.round(next.width),
      height: Math.round(next.height),
    });
  } catch {
    /* ignore */
  }
}

/** 从收纳态滑出（贴着边完整显示） */
function untuckPet() {
  if (!petDock.edge || !petWindow || petWindow.isDestroyed()) return;
  if (!petDock.tucked) return;
  const area = petWorkArea();
  petDock.tucked = false;
  setPetBounds(petBounds.untuckBounds(petWindow.getBounds(), area, petDock.edge));
  pushPetDock();
}

/** 收进边里，只露出一条把手 */
function tuckPet(edge) {
  if (!edge || !petWindow || petWindow.isDestroyed()) return;
  petDock.edge = edge;
  petDock.tucked = true;
  setPetBounds(petBounds.tuckBounds(petWindow.getBounds(), petWorkArea(), edge));
  pushPetDock();
}

/** 贴边后守候：鼠标碰到把手就滑出；滑出后鼠标离开 1.2 秒再收回 */
function startDockWatch() {
  if (petDockTimer) clearInterval(petDockTimer);
  petLeaveSince = 0;
  petDockTimer = setInterval(() => {
    if (!petWindow || petWindow.isDestroyed() || !petDock.edge) {
      if (petDockTimer) clearInterval(petDockTimer);
      petDockTimer = null;
      return;
    }
    let cursor;
    let bounds;
    try {
      cursor = screen.getCursorScreenPoint();
      bounds = petWindow.getBounds();
    } catch {
      return;
    }
    const area = petWorkArea(bounds);
    if (petDock.tucked) {
      const strip = petBounds.tuckStripBounds(bounds, area, petDock.edge);
      const onStrip =
        cursor.x >= strip.x &&
        cursor.x <= strip.x + strip.width &&
        cursor.y >= strip.y &&
        cursor.y <= strip.y + strip.height;
      if (onStrip) {
        untuckPet();
        petLeaveSince = 0;
      }
      return;
    }
    const pad = 6;
    const inside =
      cursor.x >= bounds.x - pad &&
      cursor.x <= bounds.x + bounds.width + pad &&
      cursor.y >= bounds.y - pad &&
      cursor.y <= bounds.y + bounds.height + pad;
    if (inside) {
      petLeaveSince = 0;
      return;
    }
    if (!petLeaveSince) petLeaveSince = Date.now();
    else if (Date.now() - petLeaveSince > 1200) tuckPet(petDock.edge);
  }, 120);
  petDockTimer.unref?.();
}

/** 拖拽结束：靠近边缘吸附 → 稍后收纳；否则维持自由摆放 */
function settlePetAfterDrag() {
  if (!petWindow || petWindow.isDestroyed()) return;
  const bounds = petWindow.getBounds();
  const area = petWorkArea(bounds);
  const { bounds: snapped, edge } = petBounds.snapToEdge(bounds, area);
  setPetBounds(snapped);
  writeState({ petX: snapped.x, petY: snapped.y });
  // 聊天面板展开时窗口很高，收进去反而碍事 → 只吸附不收纳
  if (edge && snapped.height <= 380) {
    petDock.edge = edge;
    petDock.tucked = false;
    pushPetDock();
    setTimeout(() => {
      if (petDock.edge === edge && !petDock.tucked) tuckPet(edge);
    }, 260);
    startDockWatch();
  } else {
    petDock.edge = null;
    petDock.tucked = false;
    if (petDockTimer) {
      clearInterval(petDockTimer);
      petDockTimer = null;
    }
    pushPetDock();
  }
}

function createPetWindow() {
  if (petWindow) {
    petWindow.show();
    return petWindow;
  }
  const state = readState();
  const { width, height } = petWindowSize();
  const area = screen.getPrimaryDisplay().workArea;
  // 上次保存的位置可能因为换分辨率/拔显示器跑到屏幕外 → 先夹回可见区域
  const initial = petBounds.clampToWorkArea(
    {
      x: state.petX ?? area.x + area.width - width - 24,
      y: state.petY ?? area.y + area.height - height - 24,
      width,
      height,
    },
    area,
  );
  petWindow = new BrowserWindow({
    width,
    height,
    x: initial.x,
    y: initial.y,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (process.env.STARNEST_HIDDEN) petWindow.webContents.setAudioMuted(true);
  petWindow.setAlwaysOnTop(true, 'screen-saver');
  petWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  // 透明区域点击穿透：默认窗口不拦截鼠标（点击落到桌面/其它窗口），
  // 但把 mousemove 转发给渲染层；渲染层检测到指针真的在桌宠像素上时，
  // 通过 IPC `pet:set-ignore-mouse` 临时关闭忽略，让点击/拖动落在桌宠上。
  petWindow.setIgnoreMouseEvents(true, { forward: true });
  petWindow.loadURL(`${baseUrl()}/#/pet`);
  petWindow.once('ready-to-show', () => {
    if (!process.env.STARNEST_HIDDEN) petWindow.showInactive();
    petVisible = true;
    log(process.env.STARNEST_HIDDEN ? '桌宠窗口已就绪（静默模式，未显示）' : '桌宠窗口已显示');
  });
  petWindow.on('moved', debounce(() => {
    if (!petWindow) return;
    const [x, y] = petWindow.getPosition();
    writeState({ petX: x, petY: y });
  }, 300));
  petWindow.on('closed', () => {
    petWindow = null;
  });
  return petWindow;
}

/**
 * 游戏陪伴热键：Alt+Space 随时唤起桌宠聊天（不切游戏窗口、不需要开主界面）。
 * 若桌宠隐藏则先显示，再让渲染层打开聊天面板。
 */
/**
 * 字幕朗读（Ctrl+Alt+O）：截屏 → 本地 OCR（RapidOCR sidecar）→ 只读字幕区域 → 桌宠气泡 + 朗读。
 * 字幕区域默认取底部中间 80%×18%，可用 STARNEST_SUBTITLE_REGION="x,y,w,h"（1280×720 坐标）覆盖。
 */
async function readSubtitles() {
  try {
    const image = await captureScreenDataUrl();
    const raw = String(process.env.STARNEST_SUBTITLE_REGION || '128,556,1024,130').split(',').map(Number);
    const region = raw.length === 4 && raw.every((n) => Number.isFinite(n)) ? raw : [128, 556, 1024, 130];
    const res = await fetch(baseUrl() + '/api/game/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, region }),
    });
    if (!res.ok) return;
    const data = await res.json();
    const text = String(data.text || '').trim();
    if (!text) {
      log('字幕朗读：这一屏没识别到文字');
      return;
    }
    log(`字幕朗读（${data.ms ?? 0}ms）：${text.slice(0, 80)}`);
    petWindow?.webContents?.send('pet:game-say', { line: text.slice(0, 120), game: '字幕', kind: 'single' });
  } catch (err) {
    log('字幕朗读失败：' + String(err).slice(0, 160));
  }
}

/**
 * 剧情捕获（Ctrl+Alt+G）：截屏 → OCR → 交给剧情记忆（攒够 8 行会自动归纳出事件/角色/摘要）。
 * 识别到重点剧情时，桌宠会冒一句评论。
 */
async function readStoryText() {
  try {
    // 捕获来源优先级：整屏(env) > 屏幕区域 > 指定窗口 > 前台窗口 > 全屏
    const sourceEnv = String(process.env.STARNEST_STORY_SOURCE || '').trim().toLowerCase();
    const regionEnv = String(process.env.STARNEST_STORY_SCREEN_REGION || '').trim();
    const hint = process.env.STARNEST_STORY_WINDOW || gameState?.title || '';
    let shot = null;
    let forcedRegion = null;
    let image = null;
    if (sourceEnv === 'fullscreen') {
      image = await captureScreenDataUrl();
    }
    if (!image && regionEnv) {
      const nums = regionEnv.split(',').map((n) => Number(n.trim()));
      if (nums.length === 4 && nums.every((n) => Number.isFinite(n))) {
        image = await captureScreenDataUrl();
        forcedRegion = nums;
      }
    }
    if (!image) {
      try {
        shot = await captureWindowDataUrl(hint);
      } catch {
        shot = null;
      }
      image = shot ? shot.dataUrl : await captureScreenDataUrl();
    }
    log('剧情捕获：来源=' + (forcedRegion ? `屏幕区域 ${forcedRegion.join(',')}` : shot ? `窗口「${shot.title}」${shot.width}×${shot.height}` : '全屏'));
    // 验收用：把每次捕获的帧存下来（STARNEST_STORY_SHOT_DIR 指定目录）
    try {
      const shotDir = process.env.STARNEST_STORY_SHOT_DIR;
      if (shotDir) {
        const fsMod = require('node:fs');
        fsMod.mkdirSync(shotDir, { recursive: true });
        const base64 = image.slice(image.indexOf(',') + 1);
        const file = path.join(shotDir, `story-${new Date().toISOString().replace(/[:.]/g, '-')}.png`);
        fsMod.writeFileSync(file, Buffer.from(base64, 'base64'));
      }
    } catch (err) {
      log('保存剧情截图失败：' + String(err).slice(0, 120));
    }
    const region = forcedRegion || (shot ? [0, Math.round(shot.height * 0.06), shot.width, Math.round(shot.height * 0.9)] : undefined);
    const ocrRes = await fetch(baseUrl() + '/api/game/ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, region }),
    });
    if (!ocrRes.ok) return;
    const ocrData = await ocrRes.json();
    // 按 OCR 块逐行拼接（ocrData.text 是把所有块用空格连成一行，逐行才能正确入库）
    const texts = Array.isArray(ocrData.texts) ? ocrData.texts : [];
    const text = texts.length
      ? texts.map((item) => String(item && item.text ? item.text : '').trim()).filter(Boolean).join('\n')
      : String(ocrData.text || '').trim();
    if (!text) {
      log('剧情捕获：没识别到文字');
      return;
    }
    const res = await fetch(baseUrl() + '/api/story/ingest', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, game: process.env.STARNEST_STORY_GAME || gameState?.title || '文本游戏' }),
    });
    if (!res.ok) return;
    const data = await res.json();
    log(`剧情捕获：新增 ${data.added} 行${data.summarized ? '，已归纳' : ''}${data.highlight ? '，重点：' + data.highlight : ''}`);
    if (data.highlight) {
      petWindow?.webContents?.send('pet:game-say', { line: data.highlight, game: gameState?.title || '剧情', kind: 'single' });
    }
  } catch (err) {
    log('剧情捕获失败：' + String(err).slice(0, 160));
  }
}


/**
 * 截指定窗口（按标题包含匹配）。文字游戏常常跑在远程/模拟器窗口里（如 UU远程），
 * 这时全屏 OCR 会混入聊天框/桌面，必须只截那个窗口。
 * 返回 { dataUrl, width, height, title } 或 null。
 */
async function captureWindowDataUrl(titleHint) {
  const hint = String(titleHint || '').trim();
  // 原生分辨率：小窗口被缩到 1280 会让 OCR 读不出小字，这里按主屏大小抓
  const display = screen.getPrimaryDisplay();
  const size = { width: display.size.width, height: display.size.height };
  const sources = await desktopCapturer.getSources({ types: ['window'], thumbnailSize: size });
  if (!sources.length) return null;
  let picked = null;
  if (hint) {
    const lower = hint.toLowerCase();
    picked = sources.find((s) => String(s.name || '').toLowerCase().includes(lower));
    if (!picked) {
      const parts = lower.split(/[\s_\-|]+/).filter((part) => part.length >= 2);
      picked = sources.find((s) => parts.length > 0 && parts.every((part) => String(s.name || '').toLowerCase().includes(part)));
    }
  }
  if (!picked) return null;
  const thumb = picked.thumbnail;
  if (!thumb || thumb.isEmpty()) return null;
  const { width, height } = thumb.getSize();
  return { dataUrl: thumb.toDataURL(), width, height, title: String(picked.name || '') };
}


/* ---------------------------------------------------------------- 剧情自动捕获 */

let storyWatchTimer = null;
let storyBusy = false;
let storyAutoOn = false;
let storyAutoTimer = null;

function storyAutoCapture() {
  if (storyAutoTimer) return;
  const tick = async () => {
    if (!storyAutoOn) {
      storyAutoTimer = null;
      return;
    }
    try {
      await readStoryText();
    } catch {
      /* ignore */
    }
    storyAutoTimer = setTimeout(tick, 12_000);
  };
  storyAutoTimer = setTimeout(tick, 2_000);
}

/** 每 10s 问一次剧情模式开关；开启则每 12s 自动捕获一次 */
function startStoryWatch() {
  if (storyWatchTimer) return;
  storyWatchTimer = setInterval(async () => {
    if (storyBusy) return;
    storyBusy = true;
    try {
      const res = await fetch(baseUrl() + '/api/story/mode');
      if (res.ok) {
        const data = await res.json();
        const on = Boolean(data.enabled);
        if (on && !storyAutoOn) {
          storyAutoOn = true;
          log('剧情自动捕获：已开启（每 12s 截一次前台窗口）');
          storyAutoCapture();
        } else if (!on && storyAutoOn) {
          storyAutoOn = false;
          log('剧情自动捕获：已关闭');
        }
      }
    } catch {
      /* ignore */
    } finally {
      storyBusy = false;
    }
  }, 10_000);
}

function setupGameHotkey() {
  const openChat = () => {
    try {
      if (!petWindow || petWindow.isDestroyed()) {
        togglePet(true);
        setTimeout(() => petWindow?.webContents.send('pet:open-chat'), 600);
        return;
      }
      if (!petWindow.isVisible()) petWindow.showInactive();
      petWindow.webContents.send('pet:open-chat');
    } catch (err) {
      log('热键打开桌宠聊天失败', String(err));
    }
  };
  try {
    const ok = globalShortcut.register('Alt+Space', openChat);
    log(ok ? '游戏热键已注册：Alt+Space → 桌宠聊天' : '游戏热键注册失败（Alt+Space 可能被占用）');
    const okRead = globalShortcut.register('Control+Alt+O', () => { void readSubtitles(); });
    log(okRead ? '字幕热键已注册：Ctrl+Alt+O → 朗读屏幕字幕' : '字幕热键注册失败（Ctrl+Alt+O 可能被占用）');
    const okStory = globalShortcut.register('Control+Alt+G', () => { void readStoryText(); });
    log(okStory ? '剧情热键已注册：Ctrl+Alt+G → 捕获剧情记忆' : '剧情热键注册失败（Ctrl+Alt+G 可能被占用）');
  } catch (err) {
    log('游戏热键注册异常', String(err));
  }
  return openChat;
}

function togglePet(force) {
  const next = force === undefined ? !petVisible : force;
  if (next) {
    if (process.env.STARNEST_HIDDEN) createPetWindow();
    else createPetWindow().showInactive();
    petVisible = true;
  } else if (petWindow) {
    petWindow.hide();
    petVisible = false;
  }
  updateTrayMenu();
}

/* ---------------------------------------------------------------- 游戏模式 */

let gameWatchTimer = null;
let gameState = null;
let gamePollBusy = false;

function postJson(pathname, body) {
  return fetch(baseUrl() + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
  }).catch(() => null);
}

function gameModeLabel() {
  if (!gameState) return '游戏模式：检测中…';
  if (gameState.override === 'on') return '游戏模式：已强制开启（点击切换）';
  if (gameState.override === 'off') return '游戏模式：已关闭（点击切换）';
  if (gameState.active) return '游戏模式：' + (gameState.kind === 'competitive' ? '竞技中' : '单机中') + '（点击切换）';
  return '游戏模式：未检测到（点击切换）';
}

/** 进入/退出游戏时执行自动降载（只做可见的几件事，重活交给服务端策略） */
async function applyGameUi(status) {
  const active = Boolean(status && status.active);
  try {
    petWindow?.webContents?.send('pet:game-mode', { active, kind: status?.kind ?? 'none' });
  } catch {
    /* ignore */
  }
  if (active) {
    // 打游戏时不要壁纸窗口挡画面
    if (wallpaperWindow) {
      try {
        wallpaperWindow.close();
      } catch {
        /* ignore */
      }
    }
    // 卸掉高显存 TTS（IndexTTS 约 6GB），游戏时只用 Kokoro
    postJson('/api/tts/unload');
    startVisionLoop();
    log('游戏模式：进入 ' + (status?.kind ?? 'single') + ' → 降载（壁纸关 / 卸 IndexTTS）');
  } else {
    stopVisionLoop();
    postJson('/api/game/unload');
    log('游戏模式：退出 → 恢复');
  }
  try {
    updateTrayMenu();
    tray?.setToolTip('星巢 StarNest · ' + gameModeLabel());
  } catch {
    /* ignore */
  }
}

async function pollGameMode() {
  if (gamePollBusy) return;
  gamePollBusy = true;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const res = await fetch(baseUrl() + '/api/game/status', { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return;
    const next = await res.json();
    const prevKey = gameState ? `${gameState.active}|${gameState.kind}|${gameState.override}` : '';
    const prevActive = Boolean(gameState && gameState.active);
    const nextKey = `${next.active}|${next.kind}|${next.override}`;
    gameState = next;
    // 只有「进入/退出游戏」或「手动覆盖变化」才做窗口动作，避免每 10s 重复打日志
    if (prevKey !== nextKey) {
      if (Boolean(next.active) !== prevActive) await applyGameUi(next);
      else {
        try {
          updateTrayMenu();
          tray?.setToolTip('星巢 StarNest · ' + gameModeLabel());
        } catch {
          /* ignore */
        }
      }
    }
  } catch {
    /* 服务端未就绪/超时：静默忽略 */
  } finally {
    gamePollBusy = false;
  }
}

function startGameWatch() {
  if (gameWatchTimer) return;
  gameWatchTimer = setInterval(pollGameMode, 10000);
  setTimeout(pollGameMode, 3000);
  log('游戏模式监听已启动（10s 轮询 /api/game/status）');
}

function cycleGameOverride() {
  const cur = gameState?.override ?? 'auto';
  const next = cur === 'auto' ? 'on' : cur === 'on' ? 'off' : 'auto';
  postJson('/api/game/mode', { mode: next }).then(() => setTimeout(pollGameMode, 300));
}

/* ---------------------------------------------------------------- 识图陪伴 */

let visionTimer = null;
let visionBusy = false;
let lastGameSayAt = 0;

/** 截主屏一帧（1280×720 缩略图，PNG dataURL），给服务端做两步识图 */
async function captureScreenDataUrl(size) {
  const display = screen.getPrimaryDisplay();
  const thumb = size || { width: 1280, height: 720 };
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: Math.max(thumb.width, display.size.width), height: Math.max(thumb.height, display.size.height) },
  });
  if (!sources.length) throw new Error('没有可截取的屏幕');
  const primary = sources.find((s) => /screen/i.test(s.id)) ?? sources[0];
  return primary.thumbnail.toDataURL();
}

/** 跑一次：截图 → /api/game/observe → 桌宠说话（气泡 + 语音） */
async function runVisionOnce() {
  if (visionBusy) return;
  if (!gameState || !gameState.active) return;
  visionBusy = true;
  try {
    const image = await captureScreenDataUrl();
    // 先用本地 OCR 读 HUD/字幕（CPU，约 1.5s，不占显存），把文字作为可信线索喂给视觉模型
    let hudText = '';
    try {
      const ocrRes = await fetch(baseUrl() + '/api/game/ocr', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ image }),
      });
      if (ocrRes.ok) {
        const ocrData = await ocrRes.json();
        hudText = String(ocrData.text || '').slice(0, 600);
      }
    } catch {
      /* OCR 失败不影响识图 */
    }
    const res = await fetch(baseUrl() + '/api/game/observe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image, windowTitle: gameState?.title ?? '', kind: gameState?.kind ?? 'single', hudText }),
    });
    if (!res.ok) return;
    const data = await res.json();
    if (!data || !data.ok || !data.line) {
      if (data && data.error) log('识图未出话：' + String(data.error).slice(0, 120));
      return;
    }
    lastGameSayAt = Date.now();
    log(`识图出话（${Math.round(data.elapsedMs ?? 0)}ms · ${data.game}）：${data.line}`);
    try {
      petWindow?.webContents?.send('pet:game-say', { line: data.line, game: data.game, kind: gameState?.kind ?? 'single' });
    } catch {
      /* ignore */
    }
  } catch (err) {
    log('识图失败：' + String(err).slice(0, 160));
  } finally {
    visionBusy = false;
  }
}

function startVisionLoop() {
  if (visionTimer) return;
  const tick = () => {
    runVisionOnce();
    const interval = Math.max(10000, Number(gameState?.visionIntervalMs) || 20000);
    visionTimer = setTimeout(tick, interval);
  };
  visionTimer = setTimeout(tick, 4000);
  log('识图陪伴已启动（间隔 ' + Math.max(10000, Number(gameState?.visionIntervalMs) || 20000) + 'ms）');
}

function stopVisionLoop() {
  if (visionTimer) {
    clearTimeout(visionTimer);
    visionTimer = null;
    log('识图陪伴已停止');
  }
}

function updateTrayMenu() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: '打开星巢', click: () => openMain() },
    { type: 'separator' },
    { label: petVisible ? '隐藏桌宠' : '显示桌宠', click: () => togglePet() },
    { label: wallpaperWindow ? '关闭小屋壁纸窗口' : '小屋壁纸窗口', click: () => { if (wallpaperWindow) { try { wallpaperWindow.close(); } catch { /* ignore */ } } else { createWallpaperWindow(); } } },
    { label: '虚拟形象窗口（OBS 可捕获）', click: () => createAvatarWindow() },
    { label: gameModeLabel(), click: () => cycleGameOverride() },
    { label: '剧情模式：开/关（聊天用剧情记忆）', click: async () => { try { const cur = await (await fetch(baseUrl() + '/api/story/mode')).json(); const next = !cur.enabled; await postJson('/api/story/mode', { enabled: next }); log('剧情模式：' + (next ? '开' : '关')); } catch { /* ignore */ } } },
    { label: '桌宠窗口', enabled: false },
    { type: 'separator' },
    { label: '打开数据目录', click: () => shell.openPath(DATA_DIR) },
    { label: '打开日志', click: () => shell.openPath(LOG_DIR) },
    { type: 'separator' },
    { label: '退出', click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
}

function createTray() {
  const iconPath = path.join(__dirname, 'icon.png');
  let icon = nativeImage.createFromPath(iconPath);
  if (icon.isEmpty()) icon = nativeImage.createEmpty();
  tray = new Tray(icon.resize({ width: 18, height: 18 }));
  tray.setToolTip('星巢 StarNest');
  tray.on('click', () => openMain());
  updateTrayMenu();
}

/* ---------------------------------------------------------------- IPC */

function setupIpc() {
  ipcMain.on('app:open-main', () => openMain());
  ipcMain.on('avatar:open', () => createAvatarWindow());
  ipcMain.on('avatar:close', () => { try { avatarWindow?.close(); } catch { /* ignore */ } });
  ipcMain.on('pet:say-ack', (_e, text) => log('桌宠气泡已显示：' + String(text).slice(0, 80)));
  ipcMain.on('pet:hide', () => togglePet(false));
  ipcMain.on('pet:show', () => togglePet(true));
  ipcMain.on('house:wallpaper', () => createWallpaperWindow());
  ipcMain.on('app:data-dir', () => shell.openPath(DATA_DIR));
  ipcMain.on('app:quit', () => app.quit());

  // 桌宠窗口拖动：主进程按 16ms 跟随系统光标，渲染层只负责开始/结束
  // （避免每帧 IPC 和坐标类型转换错误；松手立即停止，不会继续滑动）
  let petDrag = null;
  let petDragTimer = null;
  const stopPetDrag = () => {
    if (petDragTimer) {
      clearInterval(petDragTimer);
      petDragTimer = null;
    }
    petDrag = null;
  };
  ipcMain.on('pet:drag-start', (_event, point) => {
    if (!petWindow || petWindow.isDestroyed()) return;
    try {
      const x = Number(point && point.x);
      const y = Number(point && point.y);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return;
      // 从收纳态直接拖：先滑出来，再按正常拖拽走
      if (petDock.tucked) untuckPet();
      if (petDock.edge) {
        petDock.edge = null;
        petDock.tucked = false;
        if (petDockTimer) {
          clearInterval(petDockTimer);
          petDockTimer = null;
        }
        pushPetDock();
      }
      const [wx, wy] = petWindow.getPosition();
      petDrag = { offsetX: x - wx, offsetY: y - wy };
      if (petDragTimer) clearInterval(petDragTimer);
      petDragTimer = setInterval(() => {
        if (!petDrag || !petWindow || petWindow.isDestroyed()) {
          stopPetDrag();
          return;
        }
        try {
          const cursor = screen.getCursorScreenPoint();
          const size = petWindow.getBounds();
          const nextX = Math.trunc(cursor.x - petDrag.offsetX);
          const nextY = Math.trunc(cursor.y - petDrag.offsetY);
          if (!Number.isFinite(nextX) || !Number.isFinite(nextY)) return;
          // 活动范围不超出桌面：拖拽时实时夹进当前显示器工作区
          const clamped = petBounds.clampToWorkArea(
            { x: nextX, y: nextY, width: size.width, height: size.height },
            petWorkArea({ x: nextX, y: nextY, width: size.width, height: size.height }),
          );
          petWindow.setPosition(clamped.x, clamped.y, false);
        } catch {
          stopPetDrag();
        }
      }, 16);
    } catch {
      stopPetDrag();
    }
  });
  ipcMain.on('pet:drag-move', () => {
    /* 已改为主进程跟随光标；保留空处理器兼容旧前端 */
  });
  // 松手：吸附贴边 + 自动收纳
  ipcMain.on('pet:drag-end', () => {
    stopPetDrag();
    settlePetAfterDrag();
  });
  // 渲染层点贴边把手（悬停已能自动滑出，这里保留手动入口）
  ipcMain.on('pet:untuck', () => untuckPet());
  ipcMain.on('pet:hide', stopPetDrag);
  ipcMain.on('app:quit', stopPetDrag);
  // 透明区域点击穿透开关（渲染层按桌宠像素命中结果调用）
  ipcMain.on('pet:set-ignore-mouse', (_event, ignore) => {
    if (!petWindow || petWindow.isDestroyed()) return;
    try {
      petWindow.setIgnoreMouseEvents(Boolean(ignore), { forward: true });
    } catch {
      /* ignore */
    }
  });
  // 桌宠面板里选工程目录（给对话带上工程上下文）
  ipcMain.handle('pet:pick-workspace', async () => {
    try {
      const owner = petWindow && !petWindow.isDestroyed() ? petWindow : mainWindow;
      const result = await dialog.showOpenDialog(owner, {
        title: '选择工程文件夹（桌宠对话会带上这个目录的结构）',
        properties: ['openDirectory'],
        buttonLabel: '用这个工程',
      });
      if (result.canceled || !result.filePaths?.length) return null;
      return result.filePaths[0];
    } catch {
      return null;
    }
  });

  // 通用「选文件夹」：设置页指定模型存放目录 / 引擎启动目录时用（网页版拿不到原生对话框，返回 null）
  ipcMain.handle('app:pick-directory', async (_event, opts) => {
    try {
      const owner = mainWindow && !mainWindow.isDestroyed() ? mainWindow : null;
      const title = (opts && typeof opts.title === 'string' && opts.title) || '选择文件夹';
      const result = await dialog.showOpenDialog(owner, {
        title,
        properties: ['openDirectory', 'createDirectory'],
        buttonLabel: '用这个文件夹',
      });
      if (result.canceled || !result.filePaths?.length) return null;
      return result.filePaths[0];
    } catch {
      return null;
    }
  });

  ipcMain.handle('pet:bounds', () => {
    if (!petWindow || petWindow.isDestroyed()) return null;
    try {
      return petWindow.getBounds();
    } catch {
      return null;
    }
  });
  // 就地对话时放大桌宠窗口容纳聊天面板，关闭后恢复默认尺寸；保持右下角锚点不漂移。
  ipcMain.on('pet:resize', (_event, size) => {
    if (!petWindow || petWindow.isDestroyed()) return;
    const width = Number(size && size.width);
    const height = Number(size && size.height);
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    const w = Math.max(120, Math.min(520, Math.round(width)));
    const h = Math.max(180, Math.min(620, Math.round(height)));
    writeState({ petW: w, petH: h });
    // 聊天面板展开时先滑出，免得长高后卡在屏幕外
    if (petDock.tucked) untuckPet();
    try {
      const before = petWindow.getBounds();
      const next = petBounds.clampToWorkArea(
        { x: before.x, y: before.y + before.height - h, width: w, height: h },
        petWorkArea({ x: before.x, y: before.y + before.height - h, width: w, height: h }),
      );
      // 贴边状态保持贴边（右/底对齐）
      if (petDock.edge) {
        const area = petWorkArea(next);
        if (petDock.edge === 'right') next.x = area.x + area.width - w;
        if (petDock.edge === 'left') next.x = area.x;
        if (petDock.edge === 'bottom') next.y = area.y + area.height - h;
        if (petDock.edge === 'top') next.y = area.y;
      }
      petWindow.setBounds(next);
      // 面板很高时退出可收纳状态，避免关掉聊天又突然吸回边上
      if (h > 380 && petDock.edge) {
        petDock.edge = null;
        petDock.tucked = false;
        if (petDockTimer) {
          clearInterval(petDockTimer);
          petDockTimer = null;
        }
        pushPetDock();
      }
    } catch {
      /* ignore */
    }
  });

  // 换分辨率 / 拔显示器 / 任务栏挪动后，把桌宠夹回桌面范围
  const reclampPet = () => {
    if (!petWindow || petWindow.isDestroyed()) return;
    try {
      setPetBounds(petBounds.clampToWorkArea(petWindow.getBounds(), petWorkArea()));
    } catch {
      /* ignore */
    }
  };
  screen.on('display-metrics-changed', reclampPet);
  screen.on('display-removed', reclampPet);
}

/** 桌面版自动截图（用于 CI / 自检）：STARNEST_SHOT=<目录> 时截主窗口与桌宠窗口后退出 */
async function captureAndExit(shotDir) {
  try {
    fs.mkdirSync(shotDir, { recursive: true });
    await new Promise((r) => setTimeout(r, 3200));
    const mainImage = await mainWindow.webContents.capturePage();
    fs.writeFileSync(path.join(shotDir, 'desktop-app.png'), mainImage.toPNG());
    log('已截图主窗口');
    if (!petWindow) createPetWindow();
    await new Promise((r) => setTimeout(r, 2600));
    if (petWindow) {
      const petImage = await petWindow.webContents.capturePage();
      fs.writeFileSync(path.join(shotDir, 'desktop-pet.png'), petImage.toPNG());
      log('已截图桌宠窗口');
    }
    // 小屋壁纸窗口（fish-house 运行时）也截一张，验证视频/sprite 舞台是否正常渲染
    if (!wallpaperWindow) createWallpaperWindow();
    await new Promise((r) => setTimeout(r, 3200));
    if (wallpaperWindow) {
      const houseImage = await wallpaperWindow.webContents.capturePage();
      fs.writeFileSync(path.join(shotDir, 'desktop-house.png'), houseImage.toPNG());
      log('已截图小屋壁纸窗口');
    }
  } catch (err) {
    log('截图失败', String(err));
  } finally {
    // 截图模式用于自动化验证：直接退出，避免托盘/窗口事件让进程挂住
    quitting = true;
    try {
      if (serverProcess && serverProcess.pid) {
        execFile('taskkill', ['/pid', String(serverProcess.pid), '/T', '/F'], { windowsHide: true }, () => {});
      }
      if (petWindow) petWindow.destroy();
      if (wallpaperWindow) wallpaperWindow.destroy();
      if (mainWindow) mainWindow.destroy();
    } catch {
      /* ignore */
    }
    setTimeout(() => app.exit(0), 400);
  }
}

/* ---------------------------------------------------------------- 生命周期 */

if (process.env.STARNEST_HIDDEN || process.env.STARNEST_DEBUG_PORT) {
  app.commandLine.appendSwitch('remote-debugging-port', String(process.env.STARNEST_DEBUG_PORT || '9333'));
  // 静默测试：全局静音，避免影响用户听歌/会议
  if (process.env.STARNEST_HIDDEN) app.commandLine.appendSwitch('mute-audio');
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!process.env.STARNEST_HIDDEN) openMain();
  });

  app.whenReady().then(async () => {
    ensureDirs();
    Menu.setApplicationMenu(null);
    setupIpc();
    try {
      await startServer();
      createMainWindow();
      createTray();
      setupGameHotkey();
      startGameWatch();
      startStoryWatch();
      // 静默自检：STARNEST_SAY_TEST=1 时，桌宠就绪后推一条测试台词（用于验证气泡显示，不发声）
      if (process.env.STARNEST_SAY_TEST) {
        const pushSay = () => {
          const line = process.env.STARNEST_SAY_TEST === '1' ? '测试气泡：敌人从中路压过来了' : String(process.env.STARNEST_SAY_TEST);
          petWindow?.webContents?.send('pet:game-say', { line, game: '自检', kind: 'single' });
          log('已发送测试气泡：' + line);
        };
        setTimeout(pushSay, 6000);
        if (process.env.STARNEST_SAY_TEST_LOOP) setInterval(pushSay, 4000);
      }
      setTimeout(() => {
        mainWindow?.loadURL(baseUrl());
      }, 300);
      if (process.env.STARNEST_SHOT) {
        mainWindow?.webContents.once('did-finish-load', () => {
          log('主界面加载完成，进入截图模式');
          captureAndExit(process.env.STARNEST_SHOT);
        });
        return;
      }
      if (readState().petEnabled !== false) {
        setTimeout(() => togglePet(true), 2200);
      }
      if (process.env.STARNEST_HIDDEN) {
        const holdMs = Math.max(1000, Number(process.env.STARNEST_HIDDEN_MS) || 6000);
        setTimeout(() => {
          log('静默测试结束，退出');
          quitting = true;
          try {
            if (petWindow) petWindow.destroy();
            if (wallpaperWindow) wallpaperWindow.destroy();
            if (mainWindow) mainWindow.destroy();
            if (serverProcess && serverProcess.pid) {
              execFile('taskkill', ['/pid', String(serverProcess.pid), '/T', '/F'], { windowsHide: true }, () => {});
            }
          } catch {
            /* ignore */
          }
          app.exit(0);
        }, holdMs);
      }
    } catch (err) {
      log('启动失败', String(err));
      createMainWindow();
      mainWindow?.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(`
        <html><body style="font-family:system-ui;background:#f7f6f4;color:#1d1c1a;padding:40px;line-height:1.8">
        <h2>星巢启动失败</h2><p>${String(err)}</p>
        <p>请查看日志：${LOG_DIR}</p></body></html>`));
      mainWindow?.show();
    }
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) openMain();
    else openMain();
  });

  app.on('before-quit', () => {
    quitting = true;
    if (petWindow) {
      petWindow.destroy();
      petWindow = null;
    }
  });

  app.on('will-quit', () => {
  try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
  try { if (gameWatchTimer) clearInterval(gameWatchTimer); } catch { /* ignore */ }
    if (serverProcess && serverProcess.pid) {
      try {
        if (process.platform === 'win32') execFile('taskkill', ['/pid', String(serverProcess.pid), '/T', '/F'], { windowsHide: true });
        else serverProcess.kill('SIGTERM');
      } catch {
        /* ignore */
      }
    }
  });

  app.on('window-all-closed', () => {
    // 托盘常驻：不退出
  });
}
