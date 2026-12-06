import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Web / H5 / 桌面端共用同一份产物：
// - Web 端走浏览器直接访问后端
// - 桌面端由 Tauri 内嵌静态资源
const API_TARGET = process.env.DP_API ?? 'http://127.0.0.1:8787';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': { target: API_TARGET, changeOrigin: true, ws: true },
    },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          antd: ['antd', '@ant-design/icons'],
          terminal: ['@xterm/xterm', '@xterm/addon-fit'],
        },
      },
    },
  },
});
