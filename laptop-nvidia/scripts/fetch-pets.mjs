#!/usr/bin/env node
/**
 * 桌宠素材下载器 —— 从 hunmer/aboutme-pets 拉取 AI 角色动作包（WebP 精灵图），
 * 转成本项目使用的 assets/pets/index.json（PetPacksResponse 格式）。
 *
 * 授权：素材为 CC BY-NC-SA 4.0（基础立绘来自 lokicorvus/crosspet，dsh 来自 PC2005-cloud/dsh-pet）。
 *       禁止商用；公开使用须署名 aboutme-pets 与上游仓库；相同方式共享。详见 docs/pets.md。
 *
 * 用法：
 *   node scripts/fetch-pets.mjs                          # 下载全部 9 个角色，每个 6 个动作
 *   node scripts/fetch-pets.mjs --pets=gpt,claude        # 只下指定角色
 *   node scripts/fetch-pets.mjs --actions=10             # 每个角色最多 10 个动作
 *   node scripts/fetch-pets.mjs --all-actions            # 全量动作（约 1.9GB，慎用）
 *   node scripts/fetch-pets.mjs --dry-run                # 只打印计划，不下载
 *   node scripts/fetch-pets.mjs --force                  # 覆盖已下载文件
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 本机（含 Windows/N 卡笔记本）证书链需要系统 CA：脚本从 raw.githubusercontent.com 拉素材，
 * 不带 --use-system-ca 会直接 UNABLE_TO_VERIFY_LEAF_SIGNATURE。这里自动重新执行一次，
 * 用户不用记这个参数（`pnpm pet:fetch` 因此可直接用）。
 */
if (process.platform === 'win32' && process.env.__STARNEST_SYSTEM_CA !== '1') {
  const reRun = spawnSync(
    process.execPath,
    ['--use-system-ca', fileURLToPath(import.meta.url), ...process.argv.slice(2)],
    { cwd: ROOT, stdio: 'inherit', env: { ...process.env, __STARNEST_SYSTEM_CA: '1' }, windowsHide: true },
  );
  process.exit(reRun.status ?? 1);
}

const OUT_DIR = path.join(ROOT, 'assets', 'pets');
const REPO_RAW = 'https://raw.githubusercontent.com/hunmer/aboutme-pets/main/';
const REPO_URL = 'https://github.com/hunmer/aboutme-pets';

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const value = (name, fallback) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const ONLY = value('pets', '').split(',').map((s) => s.trim()).filter(Boolean);
const MAX_ACTIONS = flag('all-actions') ? Infinity : Number(value('actions', '6')) || 6;
const DRY = flag('dry-run');
const FORCE = flag('force');
const WANT_AUDIO = flag('audio');

/** 角色 → 宿舍住客映射 */
const CHAR_MAP = {
  gpt: 'xingye',
  claude: 'yunlan',
  gemini: 'shuangshuang',
  qwen: 'qianwen',
  glm: 'lingxi',
  kimi: 'yuejian',
  grok: 'doudou',
  dsh: 'shenxue',
  dsh1: 'xiaowo',
};

/** 动作挑选优先级：先待机，再交互类，保证桌宠有呼吸感和反馈 */
const CATEGORY_PRIORITY = [
  '待机', '点击回应', '工作状态', '移动', '情绪反应', '睡觉', '休息', '转向',
  '吃喝', '小动作', '才艺表演', '节日', '娱乐休闲', '运动健身', '日常起居', '换装造型', '碎碎念',
];
const NAME_PRIORITY = ['待机呼吸', '原地小憩', '写代码', '开心', '害羞', '打哈欠', '睡觉', '点击'];

const LOG = (msg) => console.log(`[pets] ${msg}`);
const WARN = (msg) => console.warn(`[pets][warn] ${msg}`);

async function fetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'StarNest-pet-fetcher' } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return res.json();
}

async function fetchBuffer(url, retries = 3) {
  let lastError;
  for (let attempt = 1; attempt <= retries; attempt++) {
    try {
      const res = await fetch(url, { headers: { 'User-Agent': 'StarNest-pet-fetcher' } });
      if (!res.ok) throw new Error(`${res.status} ${url}`);
      return Buffer.from(await res.arrayBuffer());
    } catch (err) {
      lastError = err;
      if (attempt < retries) await new Promise((r) => setTimeout(r, 600 * attempt));
    }
  }
  throw lastError;
}

function isWebp(buffer) {
  return buffer.length > 16 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
}

function pickActions(animations, max) {
  if (!Array.isArray(animations) || !animations.length) return [];
  const usable = animations.filter((a) => a?.sources?.webp);
  const picked = [];
  const seen = new Set();
  const take = (action) => {
    if (!action || seen.has(action.id) || picked.length >= max) return;
    seen.add(action.id);
    picked.push(action);
  };

  // 1. 待机优先
  const idle = usable.find((a) => (a.category ?? '').includes('待机')) ?? usable.find((a) => /待机|idle/i.test(a.name ?? ''));
  take(idle);
  // 2. 点击回应（第一个）
  take(usable.find((a) => (a.category ?? '').includes('点击')));
  // 3. 按类别优先级逐个补
  for (const category of CATEGORY_PRIORITY) {
    if (picked.length >= max) break;
    const candidate = usable.find((a) => (a.category ?? '').includes(category) && !seen.has(a.id));
    if (candidate) take(candidate);
  }
  // 4. 名称关键词兜底
  for (const keyword of NAME_PRIORITY) {
    if (picked.length >= max) break;
    const candidate = usable.find((a) => (a.name ?? '').includes(keyword) && !seen.has(a.id));
    if (candidate) take(candidate);
  }
  // 5. 仍不足则按顺序补齐
  for (const action of usable) {
    if (picked.length >= max) break;
    take(action);
  }
  return picked;
}

async function downloadPack(folder, catalogEntry) {
  const petId = folder;
  const dir = path.join(OUT_DIR, petId);
  const sheetDir = path.join(dir, 'spritesheet');
  if (!DRY) fs.mkdirSync(sheetDir, { recursive: true });

  const actionsUrl = `${REPO_RAW}pets/${petId}/actions.json`;
  const data = await fetchJson(actionsUrl);
  const animations = data.animations ?? data.actions ?? [];
  const selected = pickActions(animations, MAX_ACTIONS);
  LOG(`${petId}: 共 ${animations.length} 个动作，选中 ${selected.length} 个`);

  const packs = [];
  for (let i = 0; i < selected.length; i++) {
    const action = selected[i];
    const rel = String(action.sources.webp).replace(/\\/g, '/');
    const fileName = `${petId}-a${String(i).padStart(2, '0')}.webp`;
    const localPath = path.join(sheetDir, fileName);
    const url = `${REPO_RAW}pets/${petId}/${rel}`;
    const spritesheet = action.spritesheet ?? {};
    const meta = {
      id: action.id,
      name: action.name ?? action.id,
      category: action.category ?? '未分类',
      webp: `/pet-assets/${petId}/spritesheet/${fileName}`,
      frameWidth: spritesheet.frameWidth ?? 640,
      frameHeight: spritesheet.frameHeight ?? 360,
      columns: spritesheet.columns ?? 8,
      rows: spritesheet.rows ?? Math.ceil((spritesheet.frameCount ?? 120) / (spritesheet.columns ?? 8)),
      frameCount: spritesheet.frameCount ?? 120,
      fps: spritesheet.fps ?? 12,
      audio: null,
    };

    if (DRY) {
      LOG(`  计划下载 ${meta.name} (${meta.category}) ← ${rel}`);
    } else if (!FORCE && fs.existsSync(localPath) && fs.statSync(localPath).size > 1024) {
      LOG(`  跳过已存在：${meta.name}`);
    } else {
      const buffer = await fetchBuffer(url);
      if (!isWebp(buffer)) {
        WARN(`${petId}/${rel} 不是有效 WebP，跳过`);
        continue;
      }
      fs.writeFileSync(localPath, buffer);
      LOG(`  下载 ${meta.name} (${meta.category}) ${(buffer.length / 1024 / 1024).toFixed(2)}MB`);
    }

    if (WANT_AUDIO && action.sources?.audio) {
      const audioRel = String(action.sources.audio).replace(/\\/g, '/');
      const audioName = `${petId}-a${String(i).padStart(2, '0')}${path.extname(audioRel) || '.m4a'}`;
      const audioPath = path.join(dir, 'audio', audioName);
      if (!DRY) fs.mkdirSync(path.dirname(audioPath), { recursive: true });
      if (!fs.existsSync(audioPath)) {
        try {
          const audio = await fetchBuffer(`${REPO_RAW}pets/${petId}/${audioRel}`);
          if (!DRY) fs.writeFileSync(audioPath, audio);
          meta.audio = `/pet-assets/${petId}/audio/${audioName}`;
        } catch {
          WARN(`${petId} 音频下载失败：${audioRel}`);
        }
      } else {
        meta.audio = `/pet-assets/${petId}/audio/${audioName}`;
      }
    }
    packs.push(meta);
  }

  // 头像 / 待机封面
  const avatarName = `${petId}-avatar.webp`;
  const avatarPath = path.join(dir, avatarName);
  if (!DRY && (FORCE || !fs.existsSync(avatarPath))) {
    for (const candidate of [`pets/${petId}/avatar.webp`, `pets/${petId}/idle.webp`]) {
      try {
        const buffer = await fetchBuffer(`${REPO_RAW}${candidate}`);
        if (isWebp(buffer)) {
          fs.writeFileSync(avatarPath, buffer);
          break;
        }
      } catch {
        /* 换下一个候选 */
      }
    }
  }

  return {
    id: petId,
    name: catalogEntry?.name ?? petId,
    description: catalogEntry?.description,
    charId: CHAR_MAP[petId],
    avatar: `/pet-assets/${petId}/${avatarName}`,
    source: {
      repo: REPO_URL,
      author: 'hunmer',
      license: 'CC BY-NC-SA 4.0',
      licenseUrl: 'https://creativecommons.org/licenses/by-nc-sa/4.0/',
      nonCommercial: true,
      upstream:
        petId === 'dsh' || petId === 'dsh1'
          ? 'https://github.com/PC2005-cloud/dsh-pet'
          : 'https://github.com/lokicorvus/crosspet',
      note: '基础立绘来自 crosspet，动作由 aboutme-pets 生成；禁止商用，公开使用须署名。',
    },
    actions: packs,
    installedAt: Date.now(),
  };
}

async function main() {
  LOG(`目标目录：${OUT_DIR}`);
  LOG(`模式：${DRY ? '仅预览' : '下载'} · 每角色最多 ${MAX_ACTIONS === Infinity ? '全部' : MAX_ACTIONS} 个动作`);
  if (!DRY) fs.mkdirSync(OUT_DIR, { recursive: true });

  const catalog = await fetchJson(`${REPO_RAW}pets.json`);
  const entries = catalog.pets ?? [];
  const folders = entries
    .map((entry) => ({ entry, folder: String(entry.actions ?? '').split('/')[1] ?? entry.id }))
    .filter(({ folder }) => folder && (!ONLY.length || ONLY.includes(folder)));

  if (!folders.length) {
    WARN(`没有匹配的角色。可选：${entries.map((e) => String(e.actions ?? '').split('/')[1]).join(', ')}`);
    process.exitCode = 1;
    return;
  }

  // 已存在的 index 合并（避免只下部分角色时把别人覆盖掉）
  const indexPath = path.join(OUT_DIR, 'index.json');
  let existing = { packs: [] };
  try {
    existing = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
  } catch {
    existing = { packs: [] };
  }

  const downloaded = [];
  for (const { entry, folder } of folders) {
    try {
      const pack = await downloadPack(folder, entry);
      downloaded.push(pack);
      LOG(`✓ ${folder} 完成（${pack.actions.length} 个动作）`);
    } catch (err) {
      WARN(`${folder} 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (DRY) {
    LOG('预览结束，未写入文件。');
    return;
  }

  const merged = new Map((existing.packs ?? []).map((p) => [p.id, p]));
  for (const pack of downloaded) merged.set(pack.id, pack);
  const payload = {
    generatedAt: new Date().toISOString(),
    source: {
      repo: REPO_URL,
      catalog: `${REPO_RAW}pets.json`,
      license: 'CC BY-NC-SA 4.0',
      nonCommercial: true,
      notice: '素材版权归 aboutme-pets / crosspet / dsh-pet 作者所有；本目录仅用于个人非商业用途，禁止再分发或商用。',
    },
    packs: [...merged.values()],
  };
  fs.writeFileSync(indexPath, JSON.stringify(payload, null, 2), 'utf8');
  const totalBytes = downloaded.reduce((sum, pack) => sum + pack.actions.length, 0);
  LOG(`索引已写入 ${indexPath}（${merged.size} 个角色包 / 本次 ${downloaded.length} 个 / ${totalBytes} 个动作）`);
  LOG('重启后端或刷新页面即可在「宿舍 → 桌宠素材」中看到。');
}

main().catch((err) => {
  console.error('[pets] 失败：', err);
  process.exitCode = 1;
});
