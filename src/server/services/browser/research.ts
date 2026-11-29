import fs from 'node:fs';
import path from 'node:path';
import { PATHS } from '../../env.ts';
import { getProvider, listProviders } from '../../db.ts';
import { complete } from '../../gateway.ts';
import { errorMessage, now, safeName } from '../../utils.ts';
import { fetchJson } from './wiki.ts';
import { searchSources } from './search.ts';
import { parseJsonLoose } from './prompt.ts';
import type { ProviderConfig } from '../../../shared/types.ts';

/**
 * 开源优秀方案检索汇报：GitHub API（sort=stars）+ HuggingFace models/datasets + Bing 检索，
 * 再用模型（默认本地 ollama/qwen3:8b；无可用厂商时本地规则兜底）总结成报告并落盘 docs/research。
 *
 * 所有外部来源失败都只记 warnings，不阻断其余来源；报告至少包含可用候选（≥3 才更有意义）。
 */

export interface ResearchCandidate {
  name: string;
  url: string;
  source: 'github' | 'huggingface' | 'bing';
  stars?: number;
  downloads?: number;
  desc?: string;
  license?: string;
  tags?: string[];
}

export interface ResearchFinding {
  name: string;
  url: string;
  stars?: number;
  desc: string;
  why: string;
  applicable: string;
  license: string;
}

export interface ResearchReport {
  topic: string;
  findings: ResearchFinding[];
  suggestions: string[];
  risks: string[];
  path: string;
  provider: string;
  model: string;
  warnings: string[];
  candidateCount: number;
  generatedAt: number;
  elapsedMs: number;
}

export class ResearchError extends Error {
  readonly httpStatus: number;
  constructor(message: string, httpStatus = 400) {
    super(message);
    this.name = 'ResearchError';
    this.httpStatus = httpStatus;
  }
}

function sanitizeTopic(topic: string): string {
  return topic.replace(/\s+/g, ' ').trim().slice(0, 200);
}

function dateStamp(value = new Date()): string {
  const y = value.getFullYear();
  const m = String(value.getMonth() + 1).padStart(2, '0');
  const d = String(value.getDate()).padStart(2, '0');
  return `${y}${m}${d}`;
}

function reportFileName(topic: string): string {
  const base = safeName(topic).replace(/\s+/g, '-').replace(/[^\w\u4e00-\u9fff-]+/g, '-').slice(0, 80) || 'research';
  return `${base}-${dateStamp()}.md`;
}

/* ------------------------------------------------------------------ 数据源 */

async function fetchGitHub(topic: string, limit: number): Promise<ResearchCandidate[]> {
  const phrase = topic.replace(/["']/g, ' ').replace(/\s+/g, ' ').trim();
  const run = async (query: string): Promise<ResearchCandidate[]> => {
    const params = new URLSearchParams({ q: query, sort: 'stars', order: 'desc', per_page: String(Math.max(1, Math.min(20, limit))) });
    const data = await fetchJson<{
      items?: Array<{
        full_name?: string;
        name?: string;
        html_url?: string;
        stargazers_count?: number;
        description?: string | null;
        license?: { spdx_id?: string | null; name?: string | null } | null;
        topics?: string[];
      }>;
      message?: string;
    }>(`https://api.github.com/search/repositories?${params.toString()}`, { timeoutMs: 20_000 });
    if (data.message) throw new Error(`GitHub API：${data.message}`);
    return (data.items ?? [])
      .filter((item) => item.html_url)
      .map((item) => ({
        name: item.full_name || item.name || item.html_url || '',
        url: item.html_url ?? '',
        source: 'github' as const,
        stars: Number(item.stargazers_count) || 0,
        desc: (item.description ?? '').slice(0, 300),
        license: item.license?.spdx_id || item.license?.name || undefined,
        tags: item.topics?.slice(0, 6),
      }));
  };
  // 先按完整短语搜（相关度高），不足 3 条再退回普通关键词
  const quoted = phrase ? await run(`"${phrase}"`) : [];
  if (quoted.length >= 3) return quoted;
  const loose = await run(phrase || topic);
  return [...quoted, ...loose.filter((item) => !quoted.some((existing) => existing.url === item.url))];
}

async function fetchHuggingFace(topic: string, limit: number): Promise<ResearchCandidate[]> {
  const out: ResearchCandidate[] = [];
  const caps = Math.max(1, Math.min(20, Math.ceil(limit / 2)));
  const models = await fetchJson<Array<{ id?: string; pipeline_tag?: string; downloads?: number; tags?: string[]; cardData?: { license?: string | string[] } }>>(
    `https://huggingface.co/api/models?search=${encodeURIComponent(topic)}&sort=downloads&direction=-1&limit=${caps}`,
    { timeoutMs: 20_000 },
  );
  for (const item of Array.isArray(models) ? models : []) {
    if (!item.id) continue;
    const license = Array.isArray(item.cardData?.license) ? item.cardData?.license[0] : item.cardData?.license;
    out.push({
      name: item.id,
      url: `https://huggingface.co/${item.id}`,
      source: 'huggingface',
      downloads: Number(item.downloads) || 0,
      desc: `HuggingFace 模型${item.pipeline_tag ? `（${item.pipeline_tag}）` : ''}`,
      license: license ?? '需确认',
      tags: item.tags?.slice(0, 6),
    });
  }
  try {
    const datasets = await fetchJson<Array<{ id?: string; downloads?: number; tags?: string[]; cardData?: { license?: string | string[] } }>>(
      `https://huggingface.co/api/datasets?search=${encodeURIComponent(topic)}&sort=downloads&direction=-1&limit=${Math.max(1, Math.min(10, caps))}`,
      { timeoutMs: 20_000 },
    );
    for (const item of Array.isArray(datasets) ? datasets : []) {
      if (!item.id) continue;
      const license = Array.isArray(item.cardData?.license) ? item.cardData?.license[0] : item.cardData?.license;
      out.push({
        name: `${item.id}（dataset）`,
        url: `https://huggingface.co/datasets/${item.id}`,
        source: 'huggingface',
        downloads: Number(item.downloads) || 0,
        desc: 'HuggingFace 数据集',
        license: license ?? '需确认',
        tags: item.tags?.slice(0, 6),
      });
    }
  } catch {
    /* datasets 失败不影响 models */
  }
  return out;
}

async function fetchBing(topic: string, limit: number): Promise<ResearchCandidate[]> {
  const sources = await searchSources({ engine: 'bing', query: `${topic} 开源`, terms: topic.split(/\s+/).slice(0, 3), maxSources: limit });
  return sources.map((source) => ({
    name: source.title,
    url: source.url,
    source: 'bing' as const,
    desc: source.title,
    license: '需确认',
  }));
}

/* ------------------------------------------------------------------ 模型总结 */

interface ModelFindings {
  findings?: Array<{
    name?: string;
    url?: string;
    stars?: number;
    desc?: string;
    why?: string;
    applicable?: string;
    license?: string;
  }>;
  suggestions?: string[];
  risks?: string[];
}

function resolveResearchModel(providerId?: string, modelId?: string): { provider: ProviderConfig; modelId: string } | null {
  try {
    if (providerId) {
      const provider = getProvider(providerId);
      if (provider) return { provider, modelId: modelId || provider.models[0]?.id || 'default' };
      return null;
    }
    const providers = listProviders().filter((provider) => provider.enabled);
    const ollama = providers.find((provider) => provider.kind === 'ollama');
    if (ollama) {
      const preferred = ollama.models.find((model) => /qwen3:8b|qwen3/i.test(model.id)) ?? ollama.models[0];
      return { provider: ollama, modelId: modelId || preferred?.id || 'qwen3:8b' };
    }
    return null;
  } catch {
    return null;
  }
}

function whyOf(candidate: ResearchCandidate): string {
  if (candidate.source === 'github') {
    return candidate.stars && candidate.stars > 1000
      ? `GitHub 高星项目（${candidate.stars} stars），社区验证充分、文档/示例较多。`
      : `GitHub 项目${candidate.stars ? `（${candidate.stars} stars）` : ''}，可参考其实现与 issue 讨论。`;
  }
  if (candidate.source === 'huggingface') {
    return candidate.downloads
      ? `HuggingFace 热门模型/数据集（${candidate.downloads} 次下载），可直接下载权重或数据用于实验。`
      : 'HuggingFace 公开模型/数据集，可在线试用或下载权重。';
  }
  return 'Bing 检索到的公开方案/文章，适合作为选型与落地参考。';
}

function applicableOf(candidate: ResearchCandidate): string {
  const text = `${candidate.name} ${candidate.desc ?? ''} ${(candidate.tags ?? []).join(' ')}`.toLowerCase();
  if (/diffusion|image|画|图|sdxl|flux/.test(text)) return '图像生成 / 本地工作流 / 风格参考';
  if (/llm|language|chat|文本|模型/.test(text)) return '本地大模型接入 / 提示词与对话能力';
  if (/video|视频/.test(text)) return '视频生成 / 动态内容';
  if (/dataset|数据/.test(text)) return '训练数据 / 评测基准';
  return '按项目 README 评估后接入对应模块';
}

function localReport(topic: string, candidates: ResearchCandidate[], limit: number): { findings: ResearchFinding[]; suggestions: string[]; risks: string[] } {
  const sorted = [...candidates].sort((a, b) => {
    const score = (item: ResearchCandidate): number =>
      (item.source === 'github' ? (item.stars ?? 0) * 10 : item.source === 'huggingface' ? item.downloads ?? 0 : 0);
    return score(b) - score(a);
  });
  const findings = sorted.slice(0, Math.max(3, Math.min(limit, sorted.length))).map((candidate) => ({
    name: candidate.name,
    url: candidate.url,
    ...(candidate.stars !== undefined ? { stars: candidate.stars } : {}),
    desc: candidate.desc || candidate.name,
    why: whyOf(candidate),
    applicable: applicableOf(candidate),
    license: candidate.license || '需确认',
  }));
  const suggestions = [
    '优先选用社区活跃、许可证清晰（Apache-2.0 / MIT）的项目，并锁定 commit/tag 保证可复现。',
    '先在本地小规模 benchmark（质量/速度/显存）再决定接入，避免直接替换现有流水线。',
    '把候选按「图像 / 文本 / 视频 / 数据」分组，在星巢对应模块做最小 PoC 再推广。',
  ];
  const risks = [
    '许可证风险：GPL/AGPL 或自定义许可证可能与分发方式冲突，接入前请法务确认。',
    '模型/数据来源与商用限制：注意 HuggingFace 模型卡与数据集许可、是否允许商用。',
    '依赖与维护风险：高星项目也可能停更；上线前检查最近提交、issue 响应与安全公告。',
  ];
  return { findings, suggestions, risks };
}

function isPlaceholderText(value: string | undefined): boolean {
  if (!value) return true;
  const text = value.trim();
  if (text.length < 6) return true;
  return /^(中文说明.*|为什么优秀|示例.*|说明.*|生成模型|适用星巢.*)$/.test(text);
}

async function modelReport(
  topic: string,
  candidates: ResearchCandidate[],
  limit: number,
  providerId?: string,
  modelId?: string,
): Promise<{ report: { findings: ResearchFinding[]; suggestions: string[]; risks: string[] }; provider: string; model: string; warnings: string[] } | null> {
  const resolved = resolveResearchModel(providerId, modelId);
  if (!resolved) return null;
  const warnings: string[] = [];
  try {
    const compact = candidates.slice(0, Math.max(10, limit * 2)).map((candidate) => ({
      name: candidate.name,
      url: candidate.url,
      source: candidate.source,
      stars: candidate.stars,
      downloads: candidate.downloads,
      desc: candidate.desc,
      license: candidate.license,
    }));
    const { text } = await complete(
      resolved.provider,
      resolved.modelId,
      [
        {
          role: 'system',
          content:
            '你是 AI 工作台的技术选型顾问。根据候选列表输出严格 JSON（不要 markdown）：' +
            '{"findings":[{"name":"","url":"","stars":0,"desc":"","why":"中文说明为什么优秀","applicable":"中文说明适合星巢哪部分","license":""}],' +
            '"suggestions":["中文建议"],"risks":["中文风险"]}。' +
            `只从候选里选最多 ${limit} 个，url 必须原样来自候选；license 未知写「需确认」。`,
        },
        { role: 'user', content: `主题：${topic}\n候选：\n${JSON.stringify(compact)}` },
      ],
      { temperature: 0.2, maxTokens: 1800 },
    );
    const parsed = parseJsonLoose<ModelFindings>(text);
    if (!parsed || !Array.isArray(parsed.findings) || parsed.findings.length < 3) {
      warnings.push('模型返回的 findings 少于 3 条，已用本地规则补全');
      return null;
    }
    const byUrl = new Map(candidates.map((candidate) => [candidate.url, candidate]));
    const findings: ResearchFinding[] = [];
    for (const item of parsed.findings) {
      const url = typeof item.url === 'string' ? item.url.trim() : '';
      const candidate = byUrl.get(url) ?? candidates.find((entry) => item.name && entry.name === item.name);
      if (!candidate) continue;
      findings.push({
        name: candidate.name,
        url: candidate.url,
        ...(candidate.stars !== undefined ? { stars: candidate.stars } : {}),
        desc: candidate.desc || candidate.name,
        why:
          typeof item.why === 'string' && item.why.trim() && !isPlaceholderText(item.why)
            ? item.why.trim().slice(0, 400)
            : whyOf(candidate),
        applicable:
          typeof item.applicable === 'string' && item.applicable.trim() && !isPlaceholderText(item.applicable)
            ? item.applicable.trim().slice(0, 400)
            : applicableOf(candidate),
        license: candidate.license || (typeof item.license === 'string' && item.license.trim() ? item.license.trim() : '需确认'),
      });
    }
    if (findings.length < 3) {
      warnings.push('模型结果与候选匹配不足 3 条，已用本地规则补全');
      return null;
    }
    const suggestions = Array.isArray(parsed.suggestions)
      ? parsed.suggestions.filter((item): item is string => typeof item === 'string' && item.trim().length > 6 && !isPlaceholderText(item)).slice(0, 6)
      : [];
    const risks = Array.isArray(parsed.risks)
      ? parsed.risks.filter((item): item is string => typeof item === 'string' && item.trim().length > 6 && !isPlaceholderText(item)).slice(0, 6)
      : [];
    return {
      report: {
        findings: findings.slice(0, limit),
        suggestions: suggestions.length ? suggestions : localReport(topic, candidates, limit).suggestions,
        risks: risks.length ? risks : localReport(topic, candidates, limit).risks,
      },
      provider: resolved.provider.name,
      model: resolved.modelId,
      warnings,
    };
  } catch (err) {
    warnings.push(`模型总结失败，已用本地规则兜底：${errorMessage(err).slice(0, 160)}`);
    return null;
  }
}

/* ------------------------------------------------------------------ 报告生成 */

function markdownOf(topic: string, findings: ResearchFinding[], suggestions: string[], risks: string[], warnings: string[], meta: { provider: string; model: string; candidateCount: number; createdAt: number }): string {
  const lines: string[] = [];
  lines.push(`# 开源方案调研：${topic}`, '');
  lines.push(`> 生成时间：${new Date(meta.createdAt).toLocaleString('zh-CN')} · 候选 ${meta.candidateCount} 个 · 总结模型：${meta.provider} / ${meta.model}`);
  lines.push(`> 数据源：GitHub API（stars）+ HuggingFace models/datasets + Bing 检索`, '');
  lines.push('## Findings', '', '| 方案 | 链接 | Stars/热度 | 简介 | 为什么优秀 | 适用 | 许可证 |', '| --- | --- | --- | --- | --- | --- | --- |');
  for (const finding of findings) {
    const heat = finding.stars !== undefined ? `${finding.stars} stars` : '';
    lines.push(
      `| ${finding.name.replace(/\|/g, '\\|')} | ${finding.url} | ${heat} | ${finding.desc.replace(/\|/g, '\\|')} | ${finding.why.replace(/\|/g, '\\|')} | ${finding.applicable.replace(/\|/g, '\\|')} | ${finding.license.replace(/\|/g, '\\|')} |`,
    );
  }
  lines.push('', '## 建议', '');
  suggestions.forEach((item, index) => lines.push(`${index + 1}. ${item}`));
  lines.push('', '## 风险', '');
  risks.forEach((item) => lines.push(`- ${item}`));
  if (warnings.length) {
    lines.push('', '## 数据源 Warnings', '');
    warnings.forEach((item) => lines.push(`- ${item}`));
  }
  return lines.join('\n');
}

export interface GenerateResearchInput {
  topic: string;
  maxResults?: number;
  providerId?: string;
  model?: string;
  /** 输出目录（CLI 用；默认 PATHS.root/docs/research） */
  outDir?: string;
}

export async function generateResearchReport(input: GenerateResearchInput): Promise<ResearchReport> {
  const topic = sanitizeTopic(input.topic);
  if (!topic) throw new ResearchError('topic 必填', 400);
  const maxResults = Math.max(3, Math.min(20, Math.trunc(Number(input.maxResults) || 8)));
  const startedAt = now();
  const warnings: string[] = [];
  const candidates: ResearchCandidate[] = [];

  const collect = async (label: string, task: () => Promise<ResearchCandidate[]>): Promise<void> => {
    try {
      const items = await task();
      candidates.push(...items);
    } catch (err) {
      warnings.push(`${label} 失败：${errorMessage(err).slice(0, 180)}`);
    }
  };
  await collect('GitHub API', () => fetchGitHub(topic, maxResults));
  await collect('HuggingFace API', () => fetchHuggingFace(topic, maxResults));
  await collect('Bing 检索', () => fetchBing(topic, maxResults));

  // 去重（url）
  const seen = new Set<string>();
  const unique = candidates.filter((candidate) => {
    if (!candidate.url || seen.has(candidate.url)) return false;
    seen.add(candidate.url);
    return true;
  });
  if (!unique.length) {
    throw new ResearchError(`没有检索到任何候选（${warnings.join('；') || '网络不可用'}）`, 502);
  }

  let provider = 'local-rules';
  let model = 'offline';
  let report: { findings: ResearchFinding[]; suggestions: string[]; risks: string[] };
  const modeled = await modelReport(topic, unique, maxResults, input.providerId, input.model);
  if (modeled) {
    report = modeled.report;
    provider = modeled.provider;
    model = modeled.model;
    warnings.push(...modeled.warnings);
  } else {
    report = localReport(topic, unique, maxResults);
    if (!input.providerId) warnings.push('未找到可用的本地 ollama/qwen3:8b，已使用本地规则生成报告');
  }
  if (report.findings.length < 3) {
    const padded = localReport(topic, unique, maxResults);
    report = {
      findings: [...report.findings, ...padded.findings.filter((item) => !report.findings.some((existing) => existing.url === item.url))].slice(0, maxResults),
      suggestions: report.suggestions.length ? report.suggestions : padded.suggestions,
      risks: report.risks.length ? report.risks : padded.risks,
    };
  }

  const createdAt = now();
  const outDir = input.outDir ? path.resolve(input.outDir) : path.join(PATHS.root, 'docs', 'research');
  fs.mkdirSync(outDir, { recursive: true });
  const filePath = path.join(outDir, reportFileName(topic));
  const markdown = markdownOf(topic, report.findings, report.suggestions, report.risks, warnings, {
    provider,
    model,
    candidateCount: unique.length,
    createdAt,
  });
  fs.writeFileSync(filePath, markdown, 'utf8');
  return {
    topic,
    findings: report.findings,
    suggestions: report.suggestions,
    risks: report.risks,
    path: filePath,
    provider,
    model,
    warnings,
    candidateCount: unique.length,
    generatedAt: createdAt,
    elapsedMs: now() - startedAt,
  };
}
