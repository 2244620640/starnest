import type { FastifyInstance } from 'fastify';
import { APP_CODENAME, APP_VERSION, PATHS, PORT } from '../env.ts';
import { db, getSettings, listActivities, patchSettings } from '../db.ts';
import { db as database } from '../db.ts';
import { listProviders } from '../db.ts';
import { now } from '../utils.ts';
import type { AppSettings, DashboardStats } from '../../shared/types.ts';

const startedAt = now();

function count(table: string, where = ''): number {
  const row = database.prepare(`SELECT COUNT(*) AS c FROM ${table} ${where}`).get() as { c: number };
  return Number(row?.c ?? 0);
}

export default async function systemRoutes(app: FastifyInstance) {
  app.get('/api/health', async () => ({
    ok: true,
    app: APP_CODENAME,
    version: APP_VERSION,
    uptimeMs: now() - startedAt,
    providers: listProviders().length,
    port: PORT,
    node: process.version,
    platform: process.platform,
  }));

  app.get('/api/system/info', async () => ({
    app: APP_CODENAME,
    version: APP_VERSION,
    paths: { data: PATHS.data, media: PATHS.media, workspace: PATHS.workspace, exports: PATHS.exports },
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    startedAt,
  }));

  app.get('/api/settings', async () => getSettings());

  app.patch('/api/settings', async (req) => {
    const body = (req.body ?? {}) as Partial<AppSettings>;
    return patchSettings(body);
  });

  app.get('/api/activities', async (req) => {
    const limit = Number((req.query as { limit?: string })?.limit ?? 12);
    return listActivities(Number.isFinite(limit) ? Math.min(100, Math.max(1, limit)) : 12);
  });

  app.get('/api/dashboard', async () => {
    const providers = listProviders();
    const roommateRows = database.prepare('SELECT data FROM roommates').all() as Array<{ data: string }>;
    const states = roommateRows
      .map((row) => {
        try {
          return JSON.parse(row.data) as { state?: { affinity?: number; level?: number } };
        } catch {
          return {};
        }
      })
      .filter((s) => s.state);
    const affinityAverage = states.length
      ? Math.round(states.reduce((sum, s) => sum + (s.state?.affinity ?? 0), 0) / states.length)
      : 0;
    const dormLevel = states.length ? Math.max(...states.map((s) => s.state?.level ?? 1)) : 1;
    const images = count("media_jobs", "WHERE kind = 'image' AND status = 'succeeded'");
    const videos = count("media_jobs", "WHERE kind = 'video' AND status = 'succeeded'");
    const renders = count("media_jobs", "WHERE kind = 'mesh' AND status = 'succeeded'");
    const activeDaysRow = database
      .prepare("SELECT COUNT(DISTINCT date(created_at / 1000, 'unixepoch', 'localtime')) AS c FROM activities")
      .get() as { c: number };

    const stats: DashboardStats = {
      conversations: count('conversations'),
      messages: count('messages'),
      docs: count('documents'),
      images,
      videos,
      renders,
      providers: providers.length,
      onlineProviders: providers.filter((p) => p.enabled).length,
      dormLevel,
      affinityAverage,
      activeDays: Number(activeDaysRow?.c ?? 0),
      activities: listActivities(10),
    };
    return stats;
  });
}
