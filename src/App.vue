<template>
  <div class="w-full h-screen">
    <AIChatView />
  </div>
</template>

<script setup>
import { onMounted, onUnmounted } from 'vue'
import AIChatView from './views/AIChatView.vue'

// Sync dark mode with the shell via postMessage
const applyTheme = (theme) => {
  document.documentElement.classList.toggle('dark', theme === 'dark')
}

const handleMessage = (event) => {
  if (event?.data?.type === 'plate:theme:changed') {
    applyTheme(event.data.theme)
  }
}

onMounted(() => {
  // Default: match system preference until shell sends its theme
  if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
    applyTheme('dark')
  }
  window.addEventListener('message', handleMessage)
})

onUnmounted(() => window.removeEventListener('message', handleMessage))
</script>
