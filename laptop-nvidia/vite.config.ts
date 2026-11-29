import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const projectRoot = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: path.join(projectRoot, 'src', 'web'),
  plugins: [react()],
  resolve: {
    alias: {
      '@shared': path.join(projectRoot, 'src', 'shared'),
      '@web': path.join(projectRoot, 'src', 'web'),
    },
  },
  build: {
    outDir: path.join(projectRoot, 'dist', 'web'),
    emptyOutDir: true,
    chunkSizeWarningLimit: 1600,
  },
  server: {
    port: 5173,
    host: '127.0.0.1',
    proxy: {
      '/api': 'http://127.0.0.1:57301',
      '/media': 'http://127.0.0.1:57301',
      '/pet-assets': 'http://127.0.0.1:57301',
    },
  },
});
