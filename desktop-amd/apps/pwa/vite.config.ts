import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 可选：手机浏览器 PWA 构建配置（不是「笔记本适配」，笔记本走 apps/profiles/laptop.json）
 *
 * 与桌面/网页版共用同一套 `src/web` 源码，只换三件事：
 *  1. `base: './'` —— 相对路径，方便塞进 Capacitor/Tauri 或静态托管子目录；
 *  2. 产物落到 `dist/pwa`，与 `dist/web`（网页/桌面壳用）分开；
 *  3. 带 PWA manifest（可「添加到主屏幕」离线打开）。
 *
 * 后续接 Capacitor/Tauri 打包成 Android/iOS 原生 App 时，直接把这个目录作为 webDir 即可。
 */
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 移动端专属 head 注入：PWA manifest、iOS 全屏 meta、移动端样式表 */
function mobileHeadPlugin() {
  return {
    name: 'starnest-mobile-head',
    transformIndexHtml(html: string) {
      const tags = `
    <link rel="manifest" href="./manifest.webmanifest" />
    <link rel="apple-touch-icon" href="./icon-192.png" />
    <meta name="apple-mobile-web-app-capable" content="yes" />
    <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
    <meta name="apple-mobile-web-app-title" content="星巢" />
    <meta name="mobile-web-app-capable" content="yes" />
    <meta name="theme-color" content="#0b1020" />
    <link rel="stylesheet" href="./mobile.css" />`;
      return html.replace('</head>', `${tags}\n  </head>`);
    },
  };
}

export default defineConfig({
  root: path.join(projectRoot, 'src', 'web'),
  base: './',
  plugins: [react(), mobileHeadPlugin()],
  publicDir: path.join(projectRoot, 'apps', 'mobile', 'public'),
  resolve: {
    alias: {
      '@shared': path.join(projectRoot, 'src', 'shared'),
      '@web': path.join(projectRoot, 'src', 'web'),
    },
  },
  define: {
    __STARNEST_TARGET__: JSON.stringify('mobile'),
  },
  build: {
    outDir: path.join(projectRoot, 'dist', 'pwa'),
    emptyOutDir: true,
    target: 'es2020',
    cssCodeSplit: false,
    chunkSizeWarningLimit: 1600,
    rollupOptions: {
      output: {
        // 移动端首屏尽量少请求：三方库合并成一个 chunk
        manualChunks: {
          vendor: ['react', 'react-dom'],
        },
      },
    },
  },
  server: {
    port: 5174,
    host: '127.0.0.1',
    proxy: {
      '/api': 'http://127.0.0.1:57301',
      '/media': 'http://127.0.0.1:57301',
      '/pet-assets': 'http://127.0.0.1:57301',
    },
  },
});
