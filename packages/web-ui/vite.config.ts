import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'

const hubTarget = process.env.DSH_HUB_URL ?? 'http://127.0.0.1:4080'

export default defineConfig({
  base: './',
  plugins: [vue(), tailwindcss()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: hubTarget,
        changeOrigin: true,
        ws: true,
        cookiePathRewrite: '/',
      },
      '/healthz': { target: hubTarget, changeOrigin: true },
      '/readyz': { target: hubTarget, changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
})
