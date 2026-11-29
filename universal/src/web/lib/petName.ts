import type { AppSettings, ModelOption } from '../../shared/types.ts';
import { ROOMMATE_BY_ID } from '../../shared/characters.ts';

/**
 * 桌宠显示名：默认跟随「AI 模型」，即直接显示对应厂商的模型名称。
 *
 * - model（默认）：显示当前 AI 模型名（如 Qwen3.8-27B / DeepSeek-V3 / GLM-4.5）；
 *   模型名过于笼统时补上厂商名，避免出现两只「GPT」。
 * - roommate：使用宿舍住客本名（深雪等）。
 */

/** 把模型名清洗成适合桌宠头顶标签的短名 */
function shortModelName(label: string): string {
  let text = label.trim();
  // 去掉常见的冗长后缀，保留模型本体
  text = text.replace(/\s*[（(].*?[)）]\s*$/g, '');
  text = text.replace(/^(models?|模型)\s*[:：]\s*/i, '');
  return text.replace(/\s+/g, ' ').trim();
}

export function resolvePetDisplayName(
  settings: AppSettings,
  models: ModelOption[],
  roommateId: string,
): string {
  if (settings.petNameMode === 'roommate') {
    return ROOMMATE_BY_ID.get(roommateId)?.name ?? '桌宠';
  }
  const current =
    models.find(
      (model) =>
        model.providerId === settings.defaultChatProviderId &&
        model.modelId === settings.defaultChatModel,
    ) ??
    models.find((model) => model.providerId === settings.defaultChatProviderId) ??
    models.find((model) => model.providerId !== 'mock' && model.local) ??
    models.find((model) => model.providerId !== 'mock') ??
    models.find((model) => model.local) ??
    models[0];
  if (!current) return 'AI';

  const provider = (current.providerName ?? '').trim();
  const label = shortModelName(current.label ?? '');
  // 模型名本身就是厂商名时（如 DeepSeek / Qwen / Ollama），直接用，不重复拼接
  if (!label) return provider || 'AI';
  if (!provider) return label.slice(0, 24);
  if (label.toLowerCase().includes(provider.toLowerCase())) return label.slice(0, 24);
  // 通用模型名（GPT-4.1 / Claude / Gemini）补上厂商，避免同名不同厂
  const generic = /^(gpt|claude|gemini|glm|qwen|llama|mistral|deepseek)\b/i.test(label);
  const text = generic ? `${provider} · ${label}` : label;
  return text.slice(0, 24);
}

/** 桌宠气泡里的自称：与头顶名字保持一致 */
export function resolvePetSpeaker(
  settings: AppSettings,
  models: ModelOption[],
  roommateId: string,
): string {
  return resolvePetDisplayName(settings, models, roommateId);
}