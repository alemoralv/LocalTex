import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// LocalTex dev server: Vite on 5173, proxying API/PDF/WebSocket traffic to
// the Fastify server on 127.0.0.1:3000 so the app behaves as a single
// origin in dev, same as production (where Fastify serves the built SPA).
export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
      '/pdf': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:3000',
        ws: true,
      },
    },
  },
  build: {
    outDir: 'dist',
  },
});
