import { db } from '../db.ts';
import { now, safeJson, uid } from '../utils.ts';
import type { JobStatus, MediaJob, MediaKind, MediaOutput } from '../../shared/types.ts';

interface JobRow {
  id: string;
  kind: string;
  provider_id: string;
  model: string;
  prompt: string;
  negative: string | null;
  params: string | null;
  ref_images: string | null;
  status: string;
  progress: number;
  outputs: string | null;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export function rowToJob(row: JobRow): MediaJob {
  return {
    id: row.id,
    kind: row.kind as MediaKind,
    providerId: row.provider_id,
    model: row.model,
    prompt: row.prompt,
    negative: row.negative ?? undefined,
    params: safeJson<Record<string, unknown>>(row.params, {}),
    refImages: safeJson<string[]>(row.ref_images, []),
    status: row.status as JobStatus,
    progress: row.progress,
    outputs: safeJson<MediaOutput[]>(row.outputs, []),
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateJobInput {
  kind: MediaKind;
  providerId: string;
  model: string;
  prompt: string;
  negative?: string;
  params?: Record<string, unknown>;
  refImages?: string[];
  status?: JobStatus;
}

export function createJob(input: CreateJobInput): MediaJob {
  const ts = now();
  const job: MediaJob = {
    id: uid('j'),
    kind: input.kind,
    providerId: input.providerId,
    model: input.model,
    prompt: input.prompt,
    negative: input.negative,
    params: input.params ?? {},
    refImages: input.refImages ?? [],
    status: input.status ?? 'queued',
    progress: 0,
    outputs: [],
    createdAt: ts,
    updatedAt: ts,
  };
  db.prepare(
    `INSERT INTO media_jobs (id, kind, provider_id, model, prompt, negative, params, ref_images, status, progress, outputs, error, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    job.id,
    job.kind,
    job.providerId,
    job.model,
    job.prompt,
    job.negative ?? null,
    JSON.stringify(job.params),
    JSON.stringify(job.refImages),
    job.status,
    job.progress,
    JSON.stringify(job.outputs),
    null,
    ts,
    ts,
  );
  return job;
}

export function updateJob(id: string, patch: Partial<MediaJob>): MediaJob | undefined {
  const existing = getJob(id);
  if (!existing) return undefined;
  const next: MediaJob = { ...existing, ...patch, updatedAt: now() };
  db.prepare(
    `UPDATE media_jobs SET status = ?, progress = ?, outputs = ?, error = ?, params = ?, updated_at = ? WHERE id = ?`,
  ).run(
    next.status,
    next.progress,
    JSON.stringify(next.outputs),
    next.error ?? null,
    JSON.stringify(next.params),
    next.updatedAt,
    id,
  );
  return next;
}

export function addOutput(id: string, output: Omit<MediaOutput, 'id' | 'createdAt'>): MediaJob | undefined {
  const job = getJob(id);
  if (!job) return undefined;
  const full: MediaOutput = { ...output, id: uid('o'), createdAt: now() };
  return updateJob(id, { outputs: [...job.outputs, full] });
}

export function getJob(id: string): MediaJob | undefined {
  const row = db.prepare('SELECT * FROM media_jobs WHERE id = ?').get(id) as JobRow | undefined;
  return row ? rowToJob(row) : undefined;
}

export function listJobs(kind?: MediaKind, limit = 60): MediaJob[] {
  const rows = kind
    ? (db.prepare('SELECT * FROM media_jobs WHERE kind = ? ORDER BY created_at DESC LIMIT ?').all(kind, limit) as unknown as JobRow[])
    : (db.prepare('SELECT * FROM media_jobs ORDER BY created_at DESC LIMIT ?').all(limit) as unknown as JobRow[]);
  return rows.map(rowToJob);
}

export function gallery(limit = 120): Array<MediaOutput & { jobId: string; kind: MediaKind; prompt: string; providerId: string; model: string }> {
  const rows = db
    .prepare("SELECT * FROM media_jobs WHERE status = 'succeeded' ORDER BY created_at DESC LIMIT ?")
    .all(limit) as unknown as JobRow[];
  const out: Array<MediaOutput & { jobId: string; kind: MediaKind; prompt: string; providerId: string; model: string }> = [];
  for (const row of rows) {
    const job = rowToJob(row);
    for (const output of job.outputs) {
      out.push({
        ...output,
        jobId: job.id,
        kind: job.kind,
        prompt: job.prompt,
        providerId: job.providerId,
        model: job.model,
      });
    }
  }
  return out.sort((a, b) => b.createdAt - a.createdAt).slice(0, limit);
}

export function deleteJob(id: string): void {
  db.prepare('DELETE FROM media_jobs WHERE id = ?').run(id);
}
