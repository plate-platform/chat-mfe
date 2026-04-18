import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import federation from '@originjs/vite-plugin-federation'

export default defineConfig({
  plugins: [
    vue(),
    federation({
      name: 'chatMfe',
      filename: 'remoteEntry.js',
      exposes: {
        './AIChatView': './src/views/AIChatView.vue',
      },
      shared: ['vue']
    })
  ],
  server: {
    port: 3006,
    strictPort: true,
    cors: true,
    hmr: { port: 3006 }
  },
  build: {
    target: 'esnext',
    minify: false,
    cssCodeSplit: false,
    modulePreload: false
  }
})
