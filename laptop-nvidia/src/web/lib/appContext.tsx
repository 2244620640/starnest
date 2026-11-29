import React, { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { get, patch } from './api.ts';
import type { AppSettings, ModelOption } from '../../shared/types.ts';

interface AppContextValue {
  settings: AppSettings;
  models: ModelOption[];
  modelsLoading: boolean;
  updateSettings: (patchBody: Partial<AppSettings>) => Promise<AppSettings>;
  refreshModels: () => void;
  ready: boolean;
}

const AppContext = createContext<AppContextValue | null>(null);

const FALLBACK_SETTINGS: AppSettings = {
  userName: '旅行者',
  assistantTone: 'warm',
  theme: 'aurora',
  petEnabled: true,
  petSize: 'm',
  petAlwaysOnTop: true,
  telemetry: false,
  onboarded: false,
};

export function AppProvider({ children }: { children: ReactNode }) {
  const [settings, setSettings] = useState<AppSettings>(FALLBACK_SETTINGS);
  const [models, setModels] = useState<ModelOption[]>([]);
  const [modelsLoading, setModelsLoading] = useState(true);
  const [ready, setReady] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    Promise.all([get<AppSettings>('/api/settings'), get<ModelOption[]>('/api/models')])
      .then(([loaded, modelList]) => {
        if (!alive) return;
        setSettings({ ...FALLBACK_SETTINGS, ...loaded });
        setModels(modelList);
      })
      .catch(() => {})
      .finally(() => {
        if (alive) {
          setReady(true);
          setModelsLoading(false);
        }
      });
    return () => {
      alive = false;
    };
  }, [tick]);

  useEffect(() => {
    document.documentElement.dataset.theme = settings.theme || 'aurora';
    document.documentElement.lang = 'zh-CN';
  }, [settings.theme]);

  const updateSettings = useCallback(async (body: Partial<AppSettings>) => {
    const next = await patch<AppSettings>('/api/settings', body);
    setSettings((prev) => ({ ...prev, ...next }));
    return next;
  }, []);

  const refreshModels = useCallback(() => {
    setModelsLoading(true);
    get<ModelOption[]>('/api/models')
      .then(setModels)
      .catch(() => {})
      .finally(() => setModelsLoading(false));
  }, []);

  const value = useMemo(
    () => ({ settings, models, modelsLoading, updateSettings, refreshModels, ready }),
    [settings, models, modelsLoading, updateSettings, refreshModels, ready, tick],
  );

  return <AppContext.Provider value={value}>{children}</AppContext.Provider>;
}

export function useApp(): AppContextValue {
  const ctx = useContext(AppContext);
  if (!ctx) throw new Error('useApp 必须在 AppProvider 内使用');
  return ctx;
}

export function useDefaultModel(capability: 'chat' | 'image' | 'video' | 'mesh' | 'vision' | 'code') {
  const { models } = useApp();
  return useMemo(() => {
    const match = models.find((m) => m.capabilities.includes(capability as never));
    return match ? { providerId: match.providerId, modelId: match.modelId } : undefined;
  }, [models, capability]);
}
