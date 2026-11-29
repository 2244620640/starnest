import { useCallback, useEffect, useMemo, useState } from 'react';
import { del, get, post } from '../lib/api.ts';
import { Button, Card, Chip, Empty, Field, useToast } from '../components/ui.tsx';
import { Icon } from '../components/icons.tsx';
import '../styles/memory.css';

/**
 * 记忆管理页（#/memory）
 *
 * 让用户能看见、能改 AI 记了什么：
 *  - 左侧：新增 + 检索；右侧：列表（类型/重要度/时间，可展开正文，可遗忘/恢复）
 *  - 全部走 `/api/memory` 系列接口；遗忘是墓碑软删除，可恢复
 */

interface Memory {
  id: string;
  roommateId: string;
  kind: string;
  summary: string;
  body: string;
  importance: number;
  createdAt: number;
  lastUsedAt: number;
}

interface Suggestion {
  id: string;
  memoryId: string;
  summary: string;
  days: number;
  text: string;
  importance: number;
}

interface DuplicateGroup {
  score: number;
  primaryId: string;
  items: Memory[];
}

interface Stats {
  total: number;
  active: number;
  byKind: Record<string, number>;
}

const KIND_LABEL: Record<string, string> = {
  preference: '偏好',
  fact: '事实',
  event: '事件',
  milestone: '约定',
  correction: '纠正',
  observation: '观察',
};

const KIND_TONE: Record<string, 'ok' | 'warn' | 'accent' | 'default'> = {
  preference: 'accent',
  fact: 'default',
  event: 'warn',
  milestone: 'ok',
  correction: 'warn',
  observation: 'default',
};

function relTime(ms: number): string {
  if (!ms) return '-';
  const diff = Date.now() - ms;
  const min = Math.round(diff / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.round(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.round(hour / 24);
  if (day < 30) return `${day} 天前`;
  return new Date(ms).toLocaleDateString('zh-CN');
}

export default function MemoryPage(_props: { params: URLSearchParams }) {
  const { push } = useToast();
  const [stats, setStats] = useState<Stats | null>(null);
  const [list, setList] = useState<Memory[]>([]);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [form, setForm] = useState({ summary: '', body: '', kind: 'fact', importance: 3, roommateId: 'all' });
  const [saving, setSaving] = useState(false);
  const [due, setDue] = useState<Suggestion[]>([]);
  const [dueText, setDueText] = useState('');
  const [dupGroups, setDupGroups] = useState<DuplicateGroup[]>([]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await get<{ memories: Memory[]; stats: Stats }>('/api/memory?limit=200');
      setList(data.memories ?? []);
      setStats(data.stats ?? null);
      try {
        const groups = await get<{ groups: DuplicateGroup[]; count: number }>('/api/memory/duplicates');
        setDupGroups(groups.groups ?? []);
      } catch {
        /* 重复检测失败不影响列表 */
      }
      try {
        const pro = await get<{ due: Suggestion[]; text: string }>('/api/proactive');
        setDue(pro.due ?? []);
        setDueText(pro.text ?? '');
      } catch {
        /* 主动回忆失败不影响列表 */
      }
    } catch (err) {
      push('err', (err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [push]);

  useEffect(() => {
    void load();
  }, [load]);

  const search = async () => {
    if (!query.trim()) {
      await load();
      return;
    }
    setLoading(true);
    try {
      const data = await post<{ memories: Memory[] }>('/api/memory/search', { query: query.trim(), limit: 30 });
      const found = data.memories ?? [];
      setList(found);
      push('info', `检索「${query.trim()}」命中 ${found.length} 条`);
    } catch (err) {
      push('err', (err as Error).message);
    } finally {
      setLoading(false);
    }
  };

  const add = async () => {
    if (form.summary.trim().length < 2) {
      push('err', '记忆摘要至少 2 个字');
      return;
    }
    setSaving(true);
    try {
      const res = await post<{ memory: Memory | null; note?: string }>('/api/memory', {
        roommateId: form.roommateId.trim() || 'all',
        summary: form.summary.trim(),
        body: form.body.trim() || undefined,
        kind: form.kind,
        importance: form.importance,
      });
      push(res.memory ? 'ok' : 'info', res.memory ? `已记住：${res.memory.summary}` : res.note ?? '相同内容已存在');
      setForm({ ...form, summary: '', body: '' });
      await load();
    } catch (err) {
      push('err', (err as Error).message);
    } finally {
      setSaving(false);
    }
  };

  const ackSuggestion = async (item: Suggestion) => {
    try {
      await post('/api/proactive/ack', { memoryId: item.memoryId });
      setDue((prev) => prev.filter((x) => x.memoryId !== item.memoryId));
      push('ok', '已标记提醒');
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const mergeGroup = async (group: DuplicateGroup) => {
    try {
      const res = await post<{ primary: Memory; mergedCount: number }>('/api/memory/merge', {
        ids: group.items.map((item) => item.id),
        primaryId: group.primaryId,
      });
      push('ok', `已合并 ${res.mergedCount + 1} 条 → 「${res.primary.summary}」`);
      setDupGroups((prev) => prev.filter((item) => item !== group));
      await load();
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const forget = async (memory: Memory) => {
    try {
      await del(`/api/memory/${memory.id}`);
      push('ok', '已遗忘（可在统计里恢复）');
      setList((prev) => prev.filter((item) => item.id !== memory.id));
      await load();
    } catch (err) {
      push('err', (err as Error).message);
    }
  };

  const kindCounts = useMemo(() => Object.entries(stats?.byKind ?? {}).sort((a, b) => b[1] - a[1]), [stats]);

  return (
    <div className="page memory-page">
      <header className="row between wrap" style={{ alignItems: 'flex-end' }}>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 600, letterSpacing: '-0.02em' }}>记忆</h1>
          <div className="tiny muted" style={{ marginTop: 2 }}>
            AI 记住的偏好、事实、约定 —— 可以自己加、自己删；遗忘是软删除可恢复
          </div>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <Chip tone="ok">有效 {stats?.active ?? 0}</Chip>
          <Chip>含遗忘 {stats?.total ?? 0}</Chip>
          <Button size="sm" variant="ghost" icon="refresh" loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        </div>
      </header>

      <div className="memory-layout">
        <div className="memory-side">
          <Card title={<><Icon name="plus" size={14} /> 手动记一条</>}>
            <Field label="摘要（≤60 字）">
              <input
                className="input"
                placeholder="例：主人喜欢深夜写代码"
                value={form.summary}
                maxLength={60}
                onChange={(event) => setForm({ ...form, summary: event.target.value })}
              />
            </Field>
            <Field label="正文（可选，≤500 字）">
              <textarea
                className="input"
                rows={3}
                placeholder="补充细节，注入时最多带 2 条"
                value={form.body}
                maxLength={500}
                onChange={(event) => setForm({ ...form, body: event.target.value })}
              />
            </Field>
            <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
              <Field label="类型">
                <select className="input" value={form.kind} onChange={(event) => setForm({ ...form, kind: event.target.value })}>
                  {Object.entries(KIND_LABEL).map(([key, label]) => (
                    <option key={key} value={key}>
                      {label}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="重要度">
                <select
                  className="input"
                  value={form.importance}
                  onChange={(event) => setForm({ ...form, importance: Number(event.target.value) })}
                >
                  {[1, 2, 3, 4, 5].map((value) => (
                    <option key={value} value={value}>
                      {value} 星
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="归属">
                <input
                  className="input memory-owner"
                  value={form.roommateId}
                  onChange={(event) => setForm({ ...form, roommateId: event.target.value })}
                  title="all = 所有住客通用；也可填具体住客 id"
                />
              </Field>
            </div>
            <Button size="sm" variant="primary" icon="check" loading={saving} onClick={() => void add()}>
              记住
            </Button>
          </Card>

          <Card
            title={<><Icon name="spark" size={14} /> 主动回忆（{due.length}）</>}
            extra={dueText ? <span className="tiny muted">会主动提一句</span> : null}
          >
            {due.length ? (
              <div className="memory-due">
                {due.map((item) => (
                  <div key={item.id} className="memory-due-item">
                    <div className="memory-due-main">
                      <span className={`memory-due-days memory-due-days--${Math.min(item.days, 3)}`}>
                        {item.days === 0 ? '今天' : item.days === 1 ? '明天' : `${item.days} 天后`}
                      </span>
                      <span className="memory-due-text">{item.summary}</span>
                    </div>
                    <Button size="sm" variant="ghost" icon="check" onClick={() => void ackSuggestion(item)}>
                      已提醒
                    </Button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="tiny muted">未来 2 天没有到期日程。记忆里带日期的事件（如「12 月 3 日交稿」）会自动出现在这里。</div>
            )}
          </Card>

          {dupGroups.length ? (
            <Card title={<><Icon name="eye" size={14} /> 疑似重复（{dupGroups.length} 组）</>}>
              <div className="memory-due">
                {dupGroups.map((group) => (
                  <div key={group.items.map((item) => item.id).join('-')} className="memory-dup">
                    <div className="memory-dup-items">
                      {group.items.map((item) => (
                        <span key={item.id} className="memory-dup-item">
                          {item.summary}
                        </span>
                      ))}
                      <span className="tiny muted">相似度 {Math.round(group.score * 100)}%</span>
                    </div>
                    <Button size="sm" icon="check" onClick={() => void mergeGroup(group)}>
                      合并
                    </Button>
                  </div>
                ))}
              </div>
              <div className="tiny muted" style={{ marginTop: 6 }}>
                合并时保留重要度最高的一条，正文去重拼接，其余软删除（可恢复）
              </div>
            </Card>
          ) : null}

          <Card title={<><Icon name="book" size={14} /> 统计</>}>
            {kindCounts.length ? (
              <div className="memory-kinds">
                {kindCounts.map(([kind, count]) => (
                  <Chip key={kind} tone={KIND_TONE[kind] ?? 'default'}>
                    {KIND_LABEL[kind] ?? kind} {count}
                  </Chip>
                ))}
              </div>
            ) : (
              <div className="tiny muted">还没有记忆</div>
            )}
          </Card>
        </div>

        <Card
          title={<><Icon name="book" size={14} /> 记忆列表（{list.length}）</>}
          extra={
            <div className="row" style={{ gap: 6 }}>
              <input
                className="input memory-search"
                placeholder="检索记忆，如：咖啡 / 生日"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') void search();
                }}
              />
              <Button size="sm" icon="eye" onClick={() => void search()}>
                检索
              </Button>
              {query ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setQuery('');
                    void load();
                  }}
                >
                  清除
                </Button>
              ) : null}
            </div>
          }
        >
          {list.length ? (
            <div className="memory-list">
              {list.map((memory) => (
                <div key={memory.id} className="memory-item">
                  <div className="memory-item-head">
                    <Chip tone={KIND_TONE[memory.kind] ?? 'default'}>{KIND_LABEL[memory.kind] ?? memory.kind}</Chip>
                    <span className="memory-summary" title={memory.summary}>
                      {memory.summary}
                    </span>
                    <span className="tiny muted memory-meta">
                      {'★'.repeat(memory.importance)}
                      <span className="memory-dot">·</span>
                      {relTime(memory.createdAt)}
                      <span className="memory-dot">·</span>
                      {memory.roommateId}
                    </span>
                    <Button
                      size="sm"
                      variant="ghost"
                      icon="trash"
                      title="遗忘（软删除）"
                      onClick={() => void forget(memory)}
                    >
                      遗忘
                    </Button>
                  </div>
                  {memory.body ? (
                    <div className="memory-body">
                      {expanded === memory.id ? (
                        <div className="tiny muted">{memory.body}</div>
                      ) : (
                        <button type="button" className="tiny memory-expand" onClick={() => setExpanded(memory.id)}>
                          展开正文
                        </button>
                      )}
                      {expanded === memory.id ? (
                        <button type="button" className="tiny memory-expand" onClick={() => setExpanded(null)}>
                          收起
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : (
            <Empty
              title={loading ? '读取中…' : query ? '没有命中' : '还没有记忆'}
              description={
                query
                  ? '换个关键词，或点「清除」看全部'
                  : '在左侧手动加一条，或直接在对话里说「记住……」——桌宠会自动沉淀'
              }
            />
          )}
        </Card>
      </div>
    </div>
  );
}
