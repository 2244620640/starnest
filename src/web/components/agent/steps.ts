import type { AgentStep, AgentStepId } from '../../../shared/types.ts';

/**
 * 联网创作 Agent 的 7 步流水线（前端展示用）。
 * 顺序/文案与后端约定一致：解析 → 搜索 → 打开浏览器 → 提取设定/立绘 → 生成提示词 → ComfyUI 出图 → 校验。
 * 后端下发的 AgentStep 以 id 对齐；标题优先用后端文案，缺省时回退到这里。
 */
export const AGENT_STEP_ORDER: AgentStepId[] = ['parse', 'search', 'browse', 'extract', 'prompt', 'generate', 'verify'];

export const AGENT_STEP_TITLES: Record<AgentStepId, string> = {
  parse: '解析需求',
  search: '联网搜索',
  browse: '打开浏览器',
  extract: '提取设定与立绘',
  prompt: '生成提示词',
  generate: 'ComfyUI 出图',
  verify: '校验结果',
};

/** 每一步的补充说明，用于「步骤详情」的默认提示 */
export const AGENT_STEP_HINTS: Record<AgentStepId, string> = {
  parse: '识别作品名、角色名与画风要求',
  search: '用搜索引擎检索角色设定与官方立绘',
  browse: '按需真实打开浏览器窗口，抓取页面文本',
  extract: '从页面里提取外观、服装、配色与参考图',
  prompt: '把设定整理成 ComfyUI 可用的正负向提示词',
  generate: '提交 ComfyUI 工作流并等待出图',
  verify: '检查图片是否生成、结果是否完整',
};

export function createInitialSteps(): AgentStep[] {
  return AGENT_STEP_ORDER.map((id) => ({ id, title: AGENT_STEP_TITLES[id], status: 'pending' }));
}

/**
 * 把后端下发的一步合并进本地 7 步列表。
 * 防御性处理：后端若只推进「当前步骤」而没有回填前序步骤，则把前序 pending 自动标为 done，
 * 避免时间线出现「后面的步骤已完成、前面的还在转圈」。
 */
export function applyStep(previous: AgentStep[], incoming: AgentStep): AgentStep[] {
  const base = normalizeSteps(previous);
  const index = AGENT_STEP_ORDER.indexOf(incoming.id);
  if (index < 0) return base;
  const advancing = incoming.status === 'running' || incoming.status === 'done' || incoming.status === 'error';
  const at = incoming.startedAt ?? Date.now();
  return base.map((step, i) => {
    if (i === index) {
      return {
        ...step,
        ...incoming,
        title: incoming.title?.trim() || step.title,
      };
    }
    if (i < index && advancing && (step.status === 'pending' || step.status === 'running')) {
      return {
        ...step,
        status: 'done',
        endedAt: step.endedAt ?? incoming.startedAt ?? at,
      };
    }
    return step;
  });
}

/** 把任意 steps 数组补成固定 7 项（按 id 对齐，保持顺序） */
export function normalizeSteps(steps: AgentStep[] | undefined): AgentStep[] {
  const byId = new Map<AgentStepId, AgentStep>();
  for (const step of steps ?? []) {
    if (step && AGENT_STEP_ORDER.includes(step.id)) byId.set(step.id, step);
  }
  return AGENT_STEP_ORDER.map((id) => {
    const found = byId.get(id);
    return {
      id,
      title: found?.title?.trim() || AGENT_STEP_TITLES[id],
      status: found?.status ?? 'pending',
      detail: found?.detail,
      startedAt: found?.startedAt,
      endedAt: found?.endedAt,
    };
  });
}

/**
 * 流水线结束时给未收尾的步骤定性：
 * - done：仍处于 running/pending 的步骤补成 done（后端已 done 说明流程走完）
 * - error：running 的步骤标 error，pending 保持 pending
 * - stopped：running 的步骤退回 pending（用户主动中止，不算失败）
 */
export function finalizeSteps(steps: AgentStep[], outcome: 'done' | 'error' | 'stopped'): AgentStep[] {
  const endedAt = Date.now();
  return normalizeSteps(steps).map((step) => {
    if (outcome === 'done' && (step.status === 'running' || step.status === 'pending')) {
      return { ...step, status: 'done', endedAt: step.endedAt ?? endedAt };
    }
    if (outcome === 'error' && step.status === 'running') {
      return { ...step, status: 'error', endedAt: step.endedAt ?? endedAt };
    }
    if (outcome === 'stopped' && step.status === 'running') {
      return { ...step, status: 'pending', endedAt: undefined };
    }
    return step;
  });
}

export function stepProgress(steps: AgentStep[]): { done: number; total: number } {
  const total = AGENT_STEP_ORDER.length;
  const done = steps.filter((step) => step.status === 'done').length;
  return { done, total };
}
