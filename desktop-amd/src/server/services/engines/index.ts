import type { EngineConfig } from '../../../shared/types.ts';
import { now } from '../../utils.ts';
import { getEngineConfig } from './config.ts';
import { detectBlender, detectComfy } from './detect.ts';
import { getComfyStatus } from './comfy.ts';
import { getBlenderStatus } from './blender.ts';
import {
  getEngineConflicts,
  getLocalModelLogs,
  getLocalModelStatus,
  startComfyWithConflict,
  startLocalModel,
  stopLocalModel,
  switchLocalModel,
} from './localModels.ts';
import type { EngineDetectResult, EngineStatusExtra } from './types.ts';

/**
 * 本地引擎启动器（ComfyUI / Blender / Qwen3.8-27B / Swift-1.5）门面：
 * - 路由层只从这里 import，避免直接依赖各个子模块。
 * - GET /api/engines 的快照：配置 + 4 个引擎状态（取状态时不会主动拉长超时：
 *   外部 ComfyUI 探测有 10 秒节流，本地模型只做轻量 /health + /v1/models 探测；
 *   modelctl 的 PowerShell 查询只在显式 `status?refresh=1` 时执行）。
 * - POST /api/engines/detect：除各候选明细外，同时给出「推荐配置 + 当前状态」。
 * - 本地模型的 start/stop/switch/status/logs 与 GPU 互斥（conflicts）统一走 localModels.ts。
 */

export interface EnginesSnapshot {
  config: EngineConfig;
  engines: EngineStatusExtra[];
}

/** GET /api/engines：返回 { config, engines: [comfyui, blender, qwen27b, swift15] } */
export async function listEngines(): Promise<EnginesSnapshot> {
  const [comfyui, blender, qwen27b, swift15] = await Promise.all([
    getComfyStatus({ refresh: false }),
    getBlenderStatus({ refresh: false }),
    getLocalModelStatus('qwen27b'),
    getLocalModelStatus('swift15'),
  ]);
  return { config: getEngineConfig(), engines: [comfyui, blender, qwen27b, swift15] };
}

/** POST /api/engines/detect：候选明细 + 推荐配置 + 当前状态（只读，不落库） */
export async function detectEngines(): Promise<EngineDetectResult> {
  const [comfyui, blender, comfyStatus, blenderStatus, qwenStatus, swiftStatus] = await Promise.all([
    detectComfy(),
    detectBlender(),
    getComfyStatus({ refresh: false }),
    getBlenderStatus({ refresh: false }),
    getLocalModelStatus('qwen27b'),
    getLocalModelStatus('swift15'),
  ]);
  const recommendedConfig: EngineConfig = {
    ...getEngineConfig(),
    comfyPort: comfyui.recommended.port,
    comfyArgs: comfyui.recommended.args,
  };
  if (comfyui.recommended.dir) recommendedConfig.comfyDir = comfyui.recommended.dir;
  if (comfyui.recommended.python) recommendedConfig.comfyPython = comfyui.recommended.python;
  if (blender.recommended) recommendedConfig.blenderPath = blender.recommended;
  return {
    config: recommendedConfig,
    engines: [comfyStatus, blenderStatus, qwenStatus, swiftStatus],
    comfyui,
    blender,
    detectedAt: now(),
  };
}

export { getEngineConfig, applyEngineConfigPatch, parseArgString, validateComfyPort } from './config.ts';
export { detectComfy, detectBlender } from './detect.ts';
export {
  getComfyStatus,
  startComfy,
  stopComfy,
  getComfyLogs,
  killOwnedComfySync,
} from './comfy.ts';
export {
  getBlenderStatus,
  startBlender,
  stopBlender,
  getBlenderLogs,
  killOwnedBlenderSync,
} from './blender.ts';
export {
  LOCAL_MODEL_IDS,
  getEngineConflicts,
  getLocalModelLogs,
  getLocalModelStatus,
  isLocalModelId,
  isModelCtlInstalled,
  localModelSpec,
  resolveLocalBaseUrl,
  resolveModelCtlPath,
  startComfyWithConflict,
  startLocalModel,
  stopLocalModel,
  switchLocalModel,
} from './localModels.ts';
export type { LocalModelId } from './localModels.ts';
export type {
  BlenderStartInput,
  EngineCandidate,
  EngineConflictItem,
  EngineConflicts,
  EngineDetectResult,
  EngineGpuOccupant,
  EngineLogResult,
  EngineLogSource,
  EngineStartInput,
  EngineStartPayload,
  EngineStatusExtra,
  EngineStopResult,
  LocalModelStatusExtra,
} from './types.ts';
export { EngineError, EngineStartError } from './types.ts';
