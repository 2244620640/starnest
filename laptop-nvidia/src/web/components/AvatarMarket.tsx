import { useMemo, useState } from 'react';
import { get, post } from '../lib/api.ts';
import { Button, Card, Chip, Empty, useAsync, useToast } from './ui.tsx';
import { Icon } from './icons.tsx';

/**
 * 开源皮套商城（来源目录）
 *
 * 两条边界（不要在后续改动中放宽）：
 *  1. 只收录开源许可（CC0 / CC-BY / CC-BY-SA / MIT / BSD / Apache / GPL / LGPL / AGPL）——
 *     非开源的商业素材站、需单独授权的模型站一律不收录（后端有白名单校验，前端也有提示）；
 *  2. 不代下载、不镜像模型文件 —— 版权归原作者；CC-BY 类必须署名，用户需到官方页面确认并下载。
 *
 * 星巢负责「一条龙」的后半段：导入 → 自检（口型/表情/身高）→ 设为默认 → 打开虚拟形象窗口 → OBS 捕获。
 */

interface AvatarSource {
  id: string;
  name: string;
  site: string;
  url: string;
  kind: 'vrm' | 'live2d' | 'glb';
  licenseType: string;
  requiresLogin: boolean;
  license: string;
  tags: string[];
  note: string;
  steps?: string[];
  localCount: number;
}

interface AvatarWorkflow {
  id: string;
  name: string;
  kind: 'image-to-vrm' | 'image-to-mesh' | 'procedural';
  url: string;
  readme?: string;
  comfyNode?: string;
  paper?: string;
  license: string;
  requirements: string;
  vram: string;
  status: 'ready' | 'needs-install';
  steps: string[];
  note: string;
}

interface BilibiliSearch {
  id: string;
  label: string;
  keyword: string;
  url: string;
}

interface BilibiliProject {
  id: string;
  name: string;
  keyword: string;
  url: string;
  github: string | null;
  licenseType: string;
  license: string;
  note: string;
}

interface BilibiliSection {
  notice: string;
  searches: BilibiliSearch[];
  projects: BilibiliProject[];
}

interface MarketData {
  sources: AvatarSource[];
  total: number;
  notice: string;
  updatedAt: string;
  warnings: string[];
  bilibili: BilibiliSection;
  workflows: AvatarWorkflow[];
  workflowNotice: string;
  labels: { kinds: Record<string, string>; licenses: Record<string, string> };
  openLicenses: string[];
}

const KIND_TONE: Record<string, 'ok' | 'warn' | 'accent' | 'default'> = {
  vrm: 'ok',
  glb: 'accent',
  live2d: 'warn',
};

export function AvatarMarket() {
  const { push } = useToast();
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [license, setLicense] = useState('');
  const [expanded, setExpanded] = useState<string | null>(null);
  const market = useAsync(() => get<MarketData>('/api/avatar/market'), []);

  const licenses = market.data?.openLicenses ?? [];

  const sources = useMemo(() => {
    const list = market.data?.sources ?? [];
    const q = query.trim().toLowerCase();
    return list.filter((source) => {
      const haystack = [source.name, source.site, source.license, source.note, ...source.tags].join(' ').toLowerCase();
      if (q && !haystack.includes(q)) return false;
      if (kind && source.kind !== kind) return false;
      if (license && source.licenseType !== license) return false;
      return true;
    });
  }, [market.data, query, kind, license]);

  const reload = async () => {
    try {
      const res = await post<{ count: number; warnings: string[] }>('/api/avatar/market/refresh', {});
      push(res.warnings.length ? 'info' : 'ok', `已重载来源清单：${res.count} 个开源来源${res.warnings.length ? `（已过滤：${res.warnings[0]}）` : ''}`);
      await market.reload();
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  return (
    <>
    <Card
      title={<><Icon name="book" size={15} /> 开源皮套商城（来源目录）</>}
      extra={
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <input
            className="input avatar-market-search"
            placeholder="搜来源 / 许可 / 关键词，如 CC0、角色、Blender"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          <select className="input avatar-market-select" value={kind} onChange={(event) => setKind(event.target.value)}>
            <option value="">全部格式</option>
            <option value="vrm">VRM（推荐）</option>
            <option value="glb">GLB</option>
            <option value="live2d">2D 皮套</option>
          </select>
          <select className="input avatar-market-select" value={license} onChange={(event) => setLicense(event.target.value)}>
            <option value="">全部开源许可</option>
            {licenses.map((item) => (
              <option key={item} value={item}>
                {market.data?.labels.licenses[item] ?? item}
              </option>
            ))}
          </select>
          <Button size="sm" variant="ghost" icon="refresh" loading={market.loading} onClick={() => void reload()}>
            重载清单
          </Button>
        </div>
      }
    >
      <div className="avatar-market">
        <div className="tiny muted avatar-market-notice">
          <div>
            ✓ 只收录「开源许可」资源（CC0 / CC-BY / MIT / BSD / AGPL…），非开源素材站不收录；CC-BY 类请按原作者要求署名。
          </div>
          <div>⚠ {market.data?.notice ?? '不代下载、不镜像模型文件；请到官方页面确认许可后自行下载。'}</div>
          <span className="avatar-market-meta">
            共 {market.data?.total ?? 0} 个开源来源{market.data?.updatedAt ? ` · 清单更新于 ${market.data.updatedAt}` : ''}
            {market.data?.warnings?.length ? ` · 已过滤 ${market.data.warnings.length} 条非开源/异常项` : ''}
          </span>
        </div>

        {sources.length ? (
          <div className="avatar-market-grid">
            {sources.map((source) => (
              <div key={source.id} className="avatar-source">
                <div className="avatar-source-head">
                  <span className="avatar-source-name">{source.name}</span>
                  <Chip tone={KIND_TONE[source.kind] ?? 'default'}>{market.data?.labels.kinds[source.kind] ?? source.kind}</Chip>
                  <Chip tone="ok">{market.data?.labels.licenses[source.licenseType] ?? source.licenseType.toUpperCase()}</Chip>
                  {source.requiresLogin ? <span className="tiny muted">需登录</span> : null}
                  {source.localCount > 0 ? <Chip tone="accent">本地已有 {source.localCount}</Chip> : null}
                </div>
                <div className="tiny muted avatar-source-license" title={source.license}>
                  授权：{source.license}
                </div>
                <div className="tiny avatar-source-note">{source.note}</div>
                <div className="avatar-source-tags">
                  {source.tags.map((tag) => (
                    <span key={tag} className="avatar-source-tag">
                      {tag}
                    </span>
                  ))}
                </div>
                <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                  <a className="print-link tiny" href={source.url} target="_blank" rel="noreferrer">
                    打开官方页面 →
                  </a>
                  {source.steps ? (
                    <button
                      type="button"
                      className="tiny memory-expand"
                      onClick={() => setExpanded(expanded === source.id ? null : source.id)}
                    >
                      {expanded === source.id ? '收起步骤' : '看下载步骤'}
                    </button>
                  ) : null}
                  <span className="tiny muted">{source.site}</span>
                </div>
                {expanded === source.id && source.steps ? (
                  <ol className="tiny muted avatar-source-steps">
                    {source.steps.map((step) => (
                      <li key={step}>{step}</li>
                    ))}
                  </ol>
                ) : null}
              </div>
            ))}
          </div>
        ) : (
          <Empty
            title={market.loading ? '读取中…' : '没有匹配的开源来源'}
            description={query || kind || license ? '试试清空筛选条件' : '编辑 assets/catalog/avatar-sources.json 添加开源来源'}
          />
        )}

        <div className="tiny muted avatar-market-flow">
          一条龙：官方页面下载（确认开源许可 + 署名要求）→「导入模型」→「自检」（看口型/表情/身高）→「设为默认」→ 托盘「虚拟形象窗口」→ OBS 窗口捕获
        </div>
      </div>
    </Card>

    <Card
      title={<><Icon name="eye" size={15} /> B 站开源皮套索引（发现渠道）</>}
      extra={<span className="tiny muted">不抓取 B 站内容 · 不代下载</span>}
    >
      <div className="avatar-market">
        <div className="tiny muted avatar-market-notice">
          <div>ℹ {market.data?.bilibili?.notice ?? 'B 站只是发现渠道：视频里分享的模型授权各不相同，请到简介/评论区核对。'}</div>
          <div>✗ 星巢不抓取 B 站页面、不代理下载；点下面按钮是**你自己的浏览器**打开官方搜索页。</div>
        </div>

        <div className="avatar-bili-searches">
          {(market.data?.bilibili?.searches ?? []).map((item) => (
            <a key={item.id} className="avatar-bili-chip" href={item.url} target="_blank" rel="noreferrer">
              🔍 {item.label}
            </a>
          ))}
        </div>

        <div className="avatar-bili-projects">
          {(market.data?.bilibili?.projects ?? []).map((project) => (
            <div key={project.id} className="avatar-source">
              <div className="avatar-source-head">
                <span className="avatar-source-name">{project.name}</span>
                <Chip tone="ok">{market.data?.labels.licenses[project.licenseType] ?? project.licenseType.toUpperCase()}</Chip>
              </div>
              <div className="tiny muted avatar-source-license" title={project.license}>
                许可：{project.license}
              </div>
              <div className="tiny avatar-source-note">{project.note}</div>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                <a className="print-link tiny" href={project.url} target="_blank" rel="noreferrer">
                  B 站搜「{project.keyword}」 →
                </a>
                {project.github ? (
                  <a className="print-link tiny" href={project.github} target="_blank" rel="noreferrer">
                    开源仓库 →
                  </a>
                ) : null}
              </div>
            </div>
          ))}
        </div>

        <div className="tiny muted avatar-market-flow">
          用法：B 站搜「开源皮套」→ 进视频看简介/评论区找作者声明（授权、网盘、是否允许二创）→
          下载到本地 → 回到上方「导入模型」→ 自检 → 设为默认 → 虚拟形象窗口 → OBS。
        </div>
      </div>
    </Card>
    <Card
      title={<><Icon name="cpu" size={15} /> AI 图生皮套工作流（需要安装依赖/权重）</>}
      extra={
        <span className="tiny muted">
          就绪 {(market.data?.workflows ?? []).filter((w) => w.status === 'ready').length} / 共 {(market.data?.workflows ?? []).length}
        </span>
      }
    >
      <div className="avatar-market">
        <div className="tiny muted avatar-market-notice">
          <div>ℹ {market.data?.workflowNotice ?? '这些是真实存在的开源图生 3D/皮套项目；需要你自行安装依赖与下载权重（本机到 GitHub/HuggingFace 直连不可达，故均需适配网络后使用）。'}</div>
          <div>✓ 星巢不代下载权重、不镜像模型；「就绪」的那条是本机可离线跑的程序化方案。</div>
        </div>
        <div className="avatar-market-grid">
          {(market.data?.workflows ?? []).map((w) => (
            <div key={w.id} className="avatar-source">
              <div className="avatar-source-head">
                <span className="avatar-source-name">{w.name}</span>
                <Chip tone={w.status === 'ready' ? 'ok' : 'warn'}>{w.status === 'ready' ? '本机就绪' : '待安装'}</Chip>
                <Chip tone={w.kind === 'image-to-vrm' ? 'accent' : 'default'}>
                  {w.kind === 'image-to-vrm' ? '图 → VRM' : w.kind === 'image-to-mesh' ? '图 → 网格' : '程序化'}
                </Chip>
              </div>
              <div className="tiny muted">显存：{w.vram} ｜ 许可：{w.license}</div>
              <div className="tiny avatar-source-note">{w.note}</div>
              <div className="tiny muted">前置：{w.requirements}</div>
              <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginTop: 4 }}>
                <a className="print-link tiny" href={w.url} target="_blank" rel="noreferrer">官方仓库 →</a>
                {w.comfyNode ? <a className="print-link tiny" href={w.comfyNode} target="_blank" rel="noreferrer">ComfyUI 节点 →</a> : null}
                {w.readme ? <a className="print-link tiny" href={w.readme} target="_blank" rel="noreferrer">说明 →</a> : null}
              </div>
              {w.steps.length ? (
                <ol className="tiny muted avatar-source-steps">
                  {w.steps.map((step) => <li key={step}>{step}</li>)}
                </ol>
              ) : null}
            </div>
          ))}
        </div>
        <div className="tiny muted avatar-market-flow">
          本机已生成 4 套可立即使用的方案（A/B/C/D），在左侧「模型」卡片的「内置示例」里一键导入；
          对比数据见 <code>assets/avatars/variants/variants.json</code>（体积/顶点/生成耗时/渲染耗时/应用内加载耗时）。
        </div>
      </div>
    </Card>
    </>
  );
}
