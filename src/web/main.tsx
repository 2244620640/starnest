import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';

const container = document.getElementById('root');
if (!container) throw new Error('缺少 #root 容器');


// 静默模式标记：后端 STARNEST_MUTE/STARNEST_HIDDEN 为 1 时，前端不自动播放语音
void fetch('/api/tts/status')
  .then((res) => (res.ok ? res.json() : null))
  .then((data: { muted?: boolean } | null) => {
    if (data?.muted) (window as unknown as { __STARNEST_MUTED__?: boolean }).__STARNEST_MUTED__ = true;
  })
  .catch(() => undefined);

createRoot(container).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
