import './style.css'
import { createApp } from 'vue'
import App from './App.vue'

// Theme is owned by the shell. The shell broadcasts `plate:theme:changed`
// via postMessage when the iframe loads and on every toggle. We install
// the listener before mount so the first paint already matches.
function applyTheme(theme) {
  const dark = theme === 'dark'
  document.documentElement.classList.toggle('dark', dark)
}

window.addEventListener('message', (event) => {
  const data = event?.data
  if (data && data.type === 'plate:theme:changed') applyTheme(data.theme)
})

// Default to whatever the parent might have set on this iframe's URL hash,
// or fall back to the shell's stored preference if same-origin (won't be
// for cross-origin iframes — that's fine, the postMessage will arrive).
try {
  const stored = localStorage.getItem('plate_theme')
  if (stored === 'light') applyTheme('light')
  else applyTheme('dark')
} catch { /* localStorage unavailable */ }

// Tell the parent we're ready so it can push the current theme right away.
if (window.parent !== window) {
  try { window.parent.postMessage({ type: 'plate:theme:request' }, '*') }
  catch { /* cross-origin restrictions */ }
}

createApp(App).mount('#app')
