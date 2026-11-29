import { useMemo } from 'react';
import { useApp } from '../lib/appContext.tsx';
import type { Capability } from '../../shared/types.ts';

export interface ModelSelection {
  providerId: string;
  modelId: string;
}

/**
 * 统一模型选择器：按能力过滤、按厂商分组。
 * 用法：<ModelPicker capability="chat" value={sel} onChange={setSel} />
 */
export function ModelPicker({
  capability,
  value,
  onChange,
  compact = false,
  allowEmpty = false,
}: {
  capability: Capability;
  value?: ModelSelection;
  onChange: (next: ModelSelection) => void;
  compact?: boolean;
  allowEmpty?: boolean;
}) {
  const { models } = useApp();
  const options = useMemo(() => models.filter((m) => m.capabilities.includes(capability)), [models, capability]);

  const groups = useMemo(() => {
    const map = new Map<string, { name: string; local: boolean; items: typeof options }>();
    for (const option of options) {
      const entry = map.get(option.providerId) ?? { name: option.providerName, local: option.local, items: [] };
      entry.items.push(option);
      map.set(option.providerId, entry);
    }
    return Array.from(map.entries());
  }, [options]);

  const current = value?.providerId && value?.modelId ? `${value.providerId}::${value.modelId}` : '';

  if (!options.length) {
    return <span className="chip warn">暂无支持该能力的模型</span>;
  }

  return (
    <select
      className="select"
      style={compact ? { padding: '6px 26px 6px 10px', fontSize: 12.5, backgroundPosition: 'calc(100% - 14px) 16px, calc(100% - 9px) 16px' } : undefined}
      value={current}
      onChange={(event) => {
        if (!event.target.value) return;
        const [providerId, modelId] = event.target.value.split('::');
        onChange({ providerId, modelId });
      }}
      title="选择厂商与模型"
    >
      {allowEmpty ? <option value="">跟随默认设置</option> : null}
      {groups.map(([providerId, group]) => (
        <optgroup key={providerId} label={`${group.name}${group.local ? ' · 本地' : ''}`}>
          {group.items.map((item) => (
            <option key={`${providerId}::${item.modelId}`} value={`${providerId}::${item.modelId}`}>
              {item.label}
            </option>
          ))}
        </optgroup>
      ))}
    </select>
  );
}
