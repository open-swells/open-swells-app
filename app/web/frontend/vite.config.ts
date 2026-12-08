import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';
import tailwindcss from '@tailwindcss/vite';
import path from 'node:path';

export default defineConfig({
  plugins: [solidPlugin(), tailwindcss()],
  base: '/assets/dist/',
  build: {
    outDir: path.resolve(__dirname, '../static/dist'),
    emptyOutDir: true,
    manifest: 'manifest.json',
    rollupOptions: {
      input: path.resolve(__dirname, 'src/main.tsx'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:8081',
      '/static': 'http://localhost:8081',
      '/assets': 'http://localhost:8081',
      '/forecast': 'http://localhost:8081',
      '/forecast-summary': 'http://localhost:8081',
      '/surf-spots': 'http://localhost:8081',
      '/beach': 'http://localhost:8081',
      '/__/auth': 'http://localhost:8081',
    },
  },
});
