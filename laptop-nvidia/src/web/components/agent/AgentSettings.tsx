import { useCallback, useEffect, useState } from 'react';
import type { AgentConfig } from '../../../shared/types.ts';
import { get } from '../../lib/api.ts';
import { Button, Chip, Field, Switch, useToast } from '../ui.tsx';
import { ModelPicker, type ModelSelection } from '../ModelPicker.tsx';
import { Icon } from '../icons.tsx';
import {
  DEFAULT_AGENT_CONFIG,
  fetchAgentConfig,
  formatAgentDuration,
  saveAgentConfig,
  testAgentBrowser,
  type AgentBrowserTestResult,
} from './agentApi.ts';

/* ==========================================================================
 * 设置中心 → 创作引擎 → 联网创作 Agent
 * headless / 搜索源 / maxRefs / 默认 provider·model·template / 浏览器自检
 * 后端接口 404 时降级为「本机缓存」，不阻塞页面。
 * ========================================================================== */

const SEARCH_ENGINES: Array<{ value: AgentConfig['searchEngine']; label: string; hint: string }> = [
  { value: 'bing', label: 'Bing 搜索', hint: '默认；中文结果稳定，适合大多数二次元角色' },
  { value: 'baidu', label: '百度', hint: '国内网络更稳；广告较多，提取时会自动过滤' },
  { value: 'moegirl', label: '萌娘百科', hint: '二次元角色设定/立绘优先，适合《少女前线》这类作品' },
  { value: 'fixture', label: 'fixture（仅测试）', hint: '不联网，返回内置样例页面，仅用于联调与验收' },
];

interface ComfyTemplateOption {
  id: string;
  name: string;
  kind?: string;
  builtIn?: boolean;
}

function searchEngineHint(value: AgentConfig['searchEngine']): string {
  return SEARCH_ENGINES.find((item) => item.value === value)?.hint ?? '';
}

function numberValue(value: string, fallback: number): number {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num) : fallback;
}

export function AgentSettings() {
  const { push } = useToast();
  const [draft, setDraft] = useState<AgentConfig>({ ...DEFAULT_AGENT_CONFIG });
  const [loading, setLoading] = useState(true);
  const [available, setAvailable] = useState(true);
  const [availabilityError, setAvailabilityError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const [templates, setTemplates] = useState<ComfyTemplateOption[] | null>(null);
  const [templatesError, setTemplatesError] = useState<string | null>(null);

  const [testing, setTesting] = useState(false);
  const [testUrl, setTestUrl] = useState('');
  const [testResult, setTestResult] = useState<AgentBrowserTestResult | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const snapshot = await fetchAgentConfig();
      setDraft(snapshot.config);
      setAvailable(snapshot.available);
      setAvailabilityError(snapshot.error);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    let alive = true;
    get<{ templates?: ComfyTemplateOption[] }>('/api/media/comfy/templates')
      .then((data) => {
        if (!alive) return;
        const list = Array.isArray(data?.templates) ? data.templates : [];
        setTemplates(list.filter((item) => item && typeof item.id === 'string' && (!item.kind || item.kind === 'image')));
      })
      .catch((err: Error) => {
        if (!alive) return;
        setTemplates([]);
        setTemplatesError(err.message || '模板列表读取失败');
      });
    return () => {
      alive = false;
    };
  }, []);

  const update = useCallback((patch: Partial<AgentConfig>) => {
    setDraft((prev) => ({ ...prev, ...patch }));
  }, []);

  const save = async () => {
    setSaving(true);
    try {
      const snapshot = await saveAgentConfig(draft);
      setDraft(snapshot.config);
      setAvailable(snapshot.available);
      setAvailabilityError(snapshot.error);
      if (snapshot.available) push('ok', '联网创作 Agent 设置已保存');
      else push('info', '后端尚未就绪，设置已先保存到本机浏览器');
    } catch (err) {
      push('err', err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  };

  const runBrowserTest = async () => {
    setTesting(true);
    try {
      const result = await testAgentBrowser(testUrl.trim() || undefined, { headless: draft.headless });
      setTestResult(result);
      if (result.ok) {
        push('ok', `浏览器可用 · 抓取 ${result.chars ?? 0} 字 / ${result.images ?? 0} 张图 · ${formatAgentDuration(result.elapsedMs)}`);
      } else {
        push('err', result.error || '浏览器测试失败');
      }
    } finally {
      setTesting(false);
    }
  };

  const pickModel = (selection: ModelSelection) => {
    update({ providerId: selection.providerId, model: selection.modelId });
  };

  const clearModel = () => update({ providerId: undefined, model: undefined });

  const templateSelectable = Boolean(templates && templates.length);
  const savedTemplateMissing = Boolean(
    draft.templateId && !(templates ?? []).some((item) => item.id === draft.templateId),
  );

  return (
    <section className="card agent-settings" data-testid="agent-settings">
      <div className="card-title">
        <Icon name="spark" size={15} />
        联网创作 Agent
        {available ? (
          <Chip tone="ok" icon="check">
            后端已就绪
          </Chip>
        ) : (
          <Chip tone="warn" icon="bolt">
            后端未就绪 · 本机缓存
          </Chip>
        )}
        <span className="spacer" />
        <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={() => void load()}>
          重新读取
        </Button>
      </div>

      <div className="agent-settings-intro">
        在对话里说「帮我生成游戏《少女前线》里面的 95 式角色的插画」即可自动启动流水线：解析 → 搜索 → 打开浏览器 →
        提取设定与立绘 → 生成提示词 → ComfyUI 出图 → 校验。
      </div>

      {!available ? (
        <div className="settings-note warn">
          <Icon name="bolt" size={14} />
          <div>
            联网创作后端接口尚未就绪{availabilityError ? `（${availabilityError}）` : ''}。这里的设置会先保存在本机浏览器，
            等后端上线后再点一次「保存设置」即可同步；对话页会自动降级并给出提示。
          </div>
        </div>
      ) : null}

      <div className="agent-settings-grid">
        <div className="settings-toggle-row agent-settings-row">
          <div className="settings-toggle-text">
            <strong>无头模式（headless）</strong>
            <span className="tiny">关闭时会真实打开浏览器窗口，可以看到搜索与打开网页的过程。</span>
          </div>
          <Switch on={draft.headless} onChange={(next) => update({ headless: next })} />
        </div>

        <Field label="搜索源（searchEngine）" hint={searchEngineHint(draft.searchEngine)}>
          <select
            className="select"
            value={draft.searchEngine}
            onChange={(event) => update({ searchEngine: event.target.value as AgentConfig['searchEngine'] })}
          >
            {SEARCH_ENGINES.map((engine) => (
              <option key={engine.value} value={engine.value}>
                {engine.label}
              </option>
            ))}
          </select>
        </Field>

        <div className="agent-settings-pair">
          <Field label="最多参考图（maxRefs）" hint="1–8 张；越多越慢，默认 4 张。">
            <input
              className="input"
              type="number"
              min={1}
              max={8}
              value={draft.maxRefs}
              onChange={(event) => update({ maxRefs: numberValue(event.target.value, DEFAULT_AGENT_CONFIG.maxRefs) })}
            />
          </Field>
          <Field label="单页最多字符（maxPageChars）" hint="提取网页正文的上限，1000–20000，默认 8000。">
            <input
              className="input"
              type="number"
              min={1000}
              max={20000}
              step={1000}
              value={draft.maxPageChars}
              onChange={(event) => update({ maxPageChars: numberValue(event.target.value, DEFAULT_AGENT_CONFIG.maxPageChars) })}
            />
          </Field>
        </div>

        <Field
          label="生成提示词用的模型（provider / model）"
          hint={
            draft.providerId && draft.model
              ? `当前固定为 ${draft.providerId} · ${draft.model}；留空时跟随对话页当前模型。`
              : '留空时跟随对话页当前模型。'
          }
        >
          <div className="agent-settings-model">
            <ModelPicker
              capability="chat"
              allowEmpty
              value={draft.providerId && draft.model ? { providerId: draft.providerId, modelId: draft.model } : undefined}
              onChange={pickModel}
            />
            {draft.providerId || draft.model ? (
              <Button size="sm" variant="ghost" icon="close" onClick={clearModel} title="改为跟随对话页当前模型">
                跟随默认
              </Button>
            ) : null}
          </div>
        </Field>

        <Field
          label="ComfyUI 工作流模板（templateId）"
          hint={
            templatesError
              ? `模板列表读取失败：${templatesError}`
              : '留空时由后端选择默认图像模板；只能选择 image 类型模板。'
          }
        >
          {templateSelectable ? (
            <select
              className="select"
              value={draft.templateId ?? ''}
              onChange={(event) => update({ templateId: event.target.value || undefined })}
            >
              <option value="">跟随后端默认模板</option>
              {(templates ?? []).map((template) => (
                <option key={template.id} value={template.id}>
                  {template.name || template.id}
                  {template.builtIn ? '（内置）' : ''}
                </option>
              ))}
              {savedTemplateMissing ? <option value={draft.templateId}>{draft.templateId}（已保存，当前列表缺失）</option> : null}
            </select>
          ) : (
            <input
              className="input mono"
              placeholder="留空=后端默认；也可手动填模板 id"
              value={draft.templateId ?? ''}
              spellCheck={false}
              onChange={(event) => update({ templateId: event.target.value.trim() || undefined })}
            />
          )}
        </Field>
      </div>

      <hr className="settings-divider" />

      <div className="settings-subhead">
        <span>
          浏览器自检 <span className="tiny muted">POST /api/agent/browser/test</span>
        </span>
        <Chip>{draft.headless ? '无头模式' : '可见窗口'}</Chip>
      </div>
      <div className="agent-browser-test">
        <input
          className="input mono"
          placeholder="可选测试网址，留空使用内置示例页"
          value={testUrl}
          spellCheck={false}
          onChange={(event) => setTestUrl(event.target.value)}
        />
        <Button icon="play" loading={testing} onClick={() => void runBrowserTest()}>
          测试浏览器
        </Button>
      </div>
      {testResult ? (
        <div className="engine-status agent-test-result" data-testid="agent-browser-test-result">
          <Chip tone={testResult.ok ? 'ok' : 'err'} icon={testResult.ok ? 'check' : 'close'}>
            {testResult.ok ? '浏览器可用' : '测试失败'}
          </Chip>
          <Chip>{testResult.mode === 'headless' || testResult.headless ? '无头模式' : '可见窗口'}</Chip>
          {testResult.title ? <span className="tiny">标题：{testResult.title}</span> : null}
          <Chip>{testResult.chars ?? 0} 字</Chip>
          <Chip>{testResult.images ?? 0} 张图</Chip>
          <span title="后端实测耗时（含浏览器启动与页面抓取）">
            <Chip>
              {testResult.serverMs !== undefined
                ? `后端 ${formatAgentDuration(testResult.serverMs)}`
                : formatAgentDuration(testResult.elapsedMs)}
            </Chip>
          </span>
          {testResult.serverMs !== undefined ? (
            <span className="tiny muted" title="含网络往返的总耗时">
              往返 {formatAgentDuration(testResult.elapsedMs)}
            </span>
          ) : null}
          {testResult.url ? <span className="tiny muted mono">{testResult.url}</span> : null}
          {testResult.preview ? (
            <div className="agent-test-preview" title={testResult.preview}>
              正文预览：{testResult.preview.replace(/\s+/g, ' ').slice(0, 140)}
              {testResult.preview.length > 140 ? '…' : ''}
            </div>
          ) : null}
          {testResult.executable ? (
            <div className="tiny muted mono agent-test-executable" title={testResult.executable}>
              浏览器：{testResult.executable}
            </div>
          ) : null}
          {testResult.error ? <span className="tiny agent-test-error">{testResult.error}</span> : null}
        </div>
      ) : (
        <div className="tiny muted">
          会用当前配置启动一次浏览器抓取，返回页面标题、正文字数、图片数与耗时；ComfyUI 未启动也可以先验证浏览器链路。
        </div>
      )}

      {!available ? (
        <div className="settings-note warn">
          <Icon name="bolt" size={14} />
          <div>浏览器测试同样依赖后端接口；若提示 404，请等 browser-lab 交付后重试。</div>
        </div>
      ) : null}

      <div className="agent-settings-actions">
        <Button variant="primary" icon="check" loading={saving} onClick={() => void save()}>
          保存设置
        </Button>
        <Button variant="ghost" icon="refresh" onClick={() => void load()}>
          放弃修改
        </Button>
        <span className="spacer" />
        <span className="tiny muted">
          密钥与运行数据都在本机；fixture 搜索源仅用于测试，不会访问网络。
        </span>
      </div>

      {loading ? <div className="tiny muted">正在读取联网创作配置…</div> : null}
    </section>
  );
}

/**
 * 供设置页复用的搜索源选项（导出便于文档/测试引用，避免重复定义）。
 */
export const AGENT_SEARCH_ENGINES = SEARCH_ENGINES;
