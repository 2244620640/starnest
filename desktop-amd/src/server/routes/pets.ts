import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { FETCH_PETS_SCRIPT, PATHS } from '../env.ts';
import { errorMessage } from '../utils.ts';
import type { PetPack, PetPacksResponse } from '../../shared/types.ts';

const INDEX_FILE = path.join(PATHS.pets, 'index.json');
const LOG_FILE = path.join(PATHS.data, 'pets-fetch.log');
const FETCH_SCRIPT = FETCH_PETS_SCRIPT;

const NOTICES = [
  '桌宠动作素材来自 hunmer/aboutme-pets（基础立绘来自 lokicorvus/crosspet，dsh 动作来自 PC2005-cloud/dsh-pet）。',
  '授权为 CC BY-NC-SA 4.0：禁止商用、需署名、相同方式共享。仅用于个人非商业用途。',
  '可运行 `pnpm pet:fetch` 或点击「下载素材」按需获取，未下载时自动使用代码绘制的 SVG 立绘。',
];

function readIndex(): PetPacksResponse {
  try {
    const raw = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')) as {
      packs?: PetPack[];
      source?: { notice?: string; license?: string; repo?: string };
    };
    return { packs: raw.packs ?? [], notices: [raw.source?.notice, ...NOTICES].filter(Boolean) as string[] };
  } catch {
    return { packs: [], notices: NOTICES };
  }
}

let running = false;

export default async function petsRoutes(app: FastifyInstance) {
  app.get('/api/pets', async () => readIndex());

  app.get('/api/pets/status', async () => {
    let log = '';
    try {
      log = fs.readFileSync(LOG_FILE, 'utf8').slice(-4000);
    } catch {
      log = '';
    }
    const packs = readIndex().packs;
    return {
      running,
      packs: packs.length,
      actions: packs.reduce((sum, pack) => sum + pack.actions.length, 0),
      log,
    };
  });

  app.post('/api/pets/fetch', async (req, reply) => {
    const parsed = z
      .object({
        pets: z.array(z.string()).optional(),
        actions: z.number().int().min(1).max(300).optional(),
        audio: z.boolean().optional(),
      })
      .safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: '参数不合法' });

    if (running) return reply.code(409).send({ error: '已经有一个下载任务在进行中，请查看日志' });
    if (!fs.existsSync(FETCH_SCRIPT)) {
      return reply.code(501).send({
        error: '找不到 scripts/fetch-pets.mjs',
        hint: '请手动执行：node scripts/fetch-pets.mjs',
      });
    }

    const args = [FETCH_SCRIPT];
    if (parsed.data.pets?.length) args.push(`--pets=${parsed.data.pets.join(',')}`);
    args.push(`--actions=${parsed.data.actions ?? 6}`);
    if (parsed.data.audio) args.push('--audio');

    try {
      fs.mkdirSync(PATHS.pets, { recursive: true });
      const logStream = fs.createWriteStream(LOG_FILE, { flags: 'w' });
      const child = spawn(process.execPath, [...process.execArgv, ...args], {
        cwd: PATHS.root,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      running = true;
      child.stdout?.pipe(logStream);
      child.stderr?.pipe(logStream);
      child.on('exit', (code) => {
        running = false;
        logStream.write(`\n[exit] code=${code} at ${new Date().toISOString()}\n`);
        logStream.end();
      });
      child.on('error', (err) => {
        running = false;
        logStream.write(`\n[error] ${errorMessage(err)}\n`);
        logStream.end();
      });
      return { started: true, logFile: LOG_FILE, message: '已开始下载，稍后刷新素材列表即可' };
    } catch (err) {
      running = false;
      return reply.code(500).send({ error: `启动下载失败：${errorMessage(err)}` });
    }
  });
}
