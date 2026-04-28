<script setup>
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { Chat } from '@ai-sdk/vue'
import { DefaultChatTransport } from 'ai'
import {
  PaperAirplaneIcon,
  ArrowPathIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ExclamationTriangleIcon,
  ChevronDoubleDownIcon,
} from '@heroicons/vue/24/outline'
import { marked } from 'marked'
import DOMPurify from 'dompurify'

const config = window.__PLATE_CONFIG__ || {}
const AI_CHAT_API = config.AI_CHAT_API_URL || 'http://localhost:3010'

const messagesContainer = ref(null)
const textareaEl = ref(null)
const inputText = ref('')
const availableModels = ref([])
const selectedModel = ref('qwen2.5-coder:7b')
const showModelSelector = ref(false)
const authToken = ref('')
const expandedTools = ref(new Set())
const showScrollFab = ref(false)
const showErrorDetails = ref(false)

// ─── Cross-frame state sync ────────────────────────────────────────────────
// Multiple chat iframes (panel + /ai-chat full page) can be mounted in the
// same browser tab. They share state through:
//   - localStorage (durable, hydrated on mount)
//   - BroadcastChannel (live deltas while both are open)
// The page context (which MFE the user is currently viewing) arrives from
// the parent shell via postMessage and is attached to each chat request.
const STATE_KEY = 'plate:assistant:state'
const RECENTS_KEY = 'plate:assistant:recents'
const BC_NAME   = 'plate:assistant'
const pageContext = ref(null)
const recentPrompts = ref([])
const mcpInfo = ref({ ready: false, toolCount: 0 })
const nowTick = ref(Date.now())
let bc = null
let suppressBroadcast = false  // flip while applying a remote update

const parsedError = computed(() => {
  const raw = chat.error?.message
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (parsed && parsed.__plateError) {
      return {
        message: parsed.message || 'An error occurred.',
        details: parsed.details || null,
      }
    }
  } catch { /* not our payload */ }
  return { message: raw, details: null }
})

const formattedErrorDetails = computed(() => {
  const d = parsedError.value?.details
  if (!d) return ''
  try {
    return JSON.stringify(d, null, 2)
  } catch {
    return String(d)
  }
})

const normalizeBearerToken = (t) => (!t ? '' : t.startsWith('Bearer ') ? t : `Bearer ${t}`)

const handleParentMessage = (event) => {
  const data = event?.data
  if (!data) return
  if (data.type === 'plate:auth:token' && data.token) {
    authToken.value = normalizeBearerToken(data.token)
    return
  }
  if (data.type === 'plate:assistant:context:active') {
    // null means "no MFE focused" — clear it.
    pageContext.value = data.context ?? null
    return
  }
  if (data.type === 'plate:assistant:ask' && typeof data.prompt === 'string') {
    // Seeded prompt from elsewhere in the app (an "Ask the assistant"
    // button in an MFE, or a shell shortcut). Drop it in the input and
    // optionally fire it off without waiting for the user.
    inputText.value = data.prompt
    if (data.autoSubmit) {
      // defer one tick so any v-model updates settle first
      Promise.resolve().then(() => sendMessage())
    } else if (textareaEl.value) {
      textareaEl.value.focus()
    }
  }
}

// Hydrate persisted state once before constructing Chat so initial messages
// reflect the conversation in progress (from a sibling iframe or prior session).
const hydrated = (() => {
  try {
    const raw = localStorage.getItem(STATE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    return parsed && Array.isArray(parsed.messages) ? parsed : null
  } catch { return null }
})()
if (hydrated?.model) selectedModel.value = hydrated.model

const chat = new Chat({
  messages: hydrated?.messages ?? [],
  transport: new DefaultChatTransport({
    api: `${AI_CHAT_API}/api/chat`,
    body: () => ({
      model: selectedModel.value,
      // clientContext is consumed by ai-chat-api and prepended to the system
      // prompt so the model knows what the user is currently looking at.
      ...(pageContext.value ? { clientContext: pageContext.value } : {}),
    }),
    headers: () => (authToken.value ? { Authorization: authToken.value } : {}),
  }),
})

const persistState = () => {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({
      messages: chat.messages,
      model: selectedModel.value,
      updatedAt: Date.now(),
    }))
  } catch { /* quota or disabled — not fatal */ }
}

const broadcastState = () => {
  if (suppressBroadcast || !bc) return
  try {
    bc.postMessage({
      type: 'state:changed',
      messages: chat.messages,
      model: selectedModel.value,
    })
  } catch { /* serialization failure — fall through */ }
}

const messages = computed(() => chat.messages)
const isLoading = computed(() => chat.status === 'submitted' || chat.status === 'streaming')

onMounted(async () => {
  const t = localStorage.getItem('plate_auth_token')
  if (t) authToken.value = normalizeBearerToken(t)
  window.addEventListener('message', handleParentMessage)

  // Live sync between sibling chat iframes (panel + full page).
  if (typeof BroadcastChannel !== 'undefined') {
    bc = new BroadcastChannel(BC_NAME)
    bc.onmessage = (ev) => {
      const data = ev?.data
      if (!data) return
      if (data.type === 'state:changed') {
        suppressBroadcast = true
        try {
          chat.messages = data.messages ?? []
          if (data.model && data.model !== selectedModel.value) selectedModel.value = data.model
        } finally {
          suppressBroadcast = false
        }
      } else if (data.type === 'clear') {
        suppressBroadcast = true
        try { chat.messages = []; expandedTools.value = new Set(); codeStore.clear() }
        finally { suppressBroadcast = false }
      }
    }
  }

  // Tell the parent shell we're a chat frame so it can relay context here.
  if (window.parent !== window) {
    try { window.parent.postMessage({ type: 'plate:assistant:chat-frame:ready' }, '*') }
    catch { /* cross-origin — parent may not be the shell */ }
  }

  // Load persisted "recently asked" prompts for the empty-state shortcuts.
  try {
    const raw = localStorage.getItem(RECENTS_KEY)
    if (raw) {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed)) recentPrompts.value = parsed.slice(0, 6)
    }
  } catch { /* ignore */ }

  // Tick the clock once per minute so the time-aware greeting stays fresh
  // without re-rendering on every keystroke.
  const tickId = setInterval(() => { nowTick.value = Date.now() }, 60_000)
  onUnmounted(() => clearInterval(tickId))

  try {
    const res = await fetch(`${AI_CHAT_API}/health`)
    const data = await res.json()
    availableModels.value = data.availableModels || []
    mcpInfo.value = {
      ready: !!data?.mcp?.ready,
      toolCount: data?.mcp?.toolCount ?? 0,
    }
    // Prefer the persisted model; otherwise pick the best local/default available.
    if (!hydrated?.model) {
      const models = data.availableModels || []
      const preferred = models.find(m => m.startsWith('qwen2.5-coder'))
        || models.find(m => m.startsWith('qwen'))
        || models.find(m => m.startsWith('llama'))
        || models.find(m => m.startsWith('gemma'))
        || data.model
        || 'qwen2.5-coder:7b'
      selectedModel.value = preferred
    }
  } catch {}
})

onUnmounted(() => {
  window.removeEventListener('message', handleParentMessage)
  if (bc) { bc.close(); bc = null }
})

const pushRecentPrompt = (text) => {
  const trimmed = text.trim()
  if (!trimmed) return
  // Most-recent-first, deduped, capped at 6.
  const next = [trimmed, ...recentPrompts.value.filter(p => p !== trimmed)].slice(0, 6)
  recentPrompts.value = next
  try { localStorage.setItem(RECENTS_KEY, JSON.stringify(next)) } catch { /* ignore */ }
}

const sendMessage = async (text) => {
  const msg = (text || inputText.value).trim()
  if (!msg || isLoading.value) return
  inputText.value = ''
  pushRecentPrompt(msg)
  await nextTick()
  autoResize()
  await chat.sendMessage({ text: msg })
}

const handleKey = (e) => {
  if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage() }
}

// ─── File-edit confirmation ────────────────────────────────────────────────
// workspace_write_file execute returns { __pendingApproval: true, path, content }
// immediately without writing. The frontend shows Apply/Discard; on approval
// it calls /api/execute-write to perform the actual write.

const pendingWrites = ref(new Set())
const completedWrites = ref(new Map()) // toolCallId → 'applied' | 'discarded'

const approveWrite = async (toolInvocation) => {
  const { toolCallId } = toolInvocation
  const data = parseResult(toolInvocation.result) ?? {}
  pendingWrites.value = new Set([...pendingWrites.value, toolCallId])
  try {
    const resp = await fetch(`${AI_CHAT_API}/api/execute-write`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken.value ? { Authorization: authToken.value } : {}),
      },
      body: JSON.stringify({
        project_id: data.project_id,
        path: data.path,
        content: data.content,
      }),
    })
    const result = await resp.json()
    if (!resp.ok) throw new Error(result.error || 'Write failed')
    const next = new Map(completedWrites.value)
    next.set(toolCallId, 'applied')
    completedWrites.value = next
  } catch (err) {
    alert(`Failed to apply: ${err}`)
  } finally {
    const next = new Set(pendingWrites.value)
    next.delete(toolCallId)
    pendingWrites.value = next
  }
}

const rejectWrite = (toolInvocation) => {
  const next = new Map(completedWrites.value)
  next.set(toolInvocation.toolCallId, 'discarded')
  completedWrites.value = next
}

const autoResize = () => {
  if (!textareaEl.value) return
  textareaEl.value.style.height = 'auto'
  textareaEl.value.style.height = Math.min(textareaEl.value.scrollHeight, 180) + 'px'
}

watch(inputText, autoResize)

const scrollToBottom = async () => {
  await nextTick()
  if (messagesContainer.value)
    messagesContainer.value.scrollTop = messagesContainer.value.scrollHeight
}

watch(messages, () => {
  scrollToBottom()
  persistState()
  broadcastState()
}, { deep: true })

watch(selectedModel, () => {
  persistState()
  broadcastState()
})

const clearChat = () => {
  chat.messages = []
  expandedTools.value = new Set()
  codeStore.clear()
  persistState()
  if (bc) { try { bc.postMessage({ type: 'clear' }) } catch { /* noop */ } }
}

// ─── Tool expand/collapse ──────────────────────────────────────────────────
const toggleTool = (id) => {
  const s = new Set(expandedTools.value)
  s.has(id) ? s.delete(id) : s.add(id)
  expandedTools.value = s
}
const onToolEnter = (el) => {
  el.style.height = '0'; el.style.opacity = '0'; el.style.overflow = 'hidden'
  requestAnimationFrame(() => {
    el.style.transition = 'height 0.28s cubic-bezier(0.16,1,0.3,1), opacity 0.22s ease'
    el.style.height = el.scrollHeight + 'px'; el.style.opacity = '1'
  })
}
const onToolEnterDone = (el) => { el.style.height = 'auto'; el.style.overflow = ''; el.style.transition = '' }
const onToolLeave = (el) => {
  el.style.height = el.scrollHeight + 'px'; el.style.overflow = 'hidden'
  requestAnimationFrame(() => {
    el.style.transition = 'height 0.22s cubic-bezier(0.4,0,1,1), opacity 0.18s ease'
    el.style.height = '0'; el.style.opacity = '0'
  })
}

// ─── Markdown + code copy / apply ─────────────────────────────────────────
const codeStore = new Map()
let _cbSeq = 0

// Track the most recent workspace_read_file call so that "Apply to file"
// buttons in code blocks know which project + path to write to.
const lastReadContext = ref(null) // { project_id, path }
watch(messages, (msgs) => {
  for (let i = msgs.length - 1; i >= 0; i--) {
    const parts = msgs[i].parts ?? []
    for (let j = parts.length - 1; j >= 0; j--) {
      const p = parts[j]
      if (p.type === 'tool-invocation'
          && p.toolInvocation?.toolName === 'workspace_read_file'
          && (p.toolInvocation?.state === 'result' || p.toolInvocation?.state === 'output-available')
          && p.toolInvocation?.args?.project_id) {
        lastReadContext.value = {
          project_id: p.toolInvocation.args.project_id,
          path: p.toolInvocation.args.path,
        }
        return
      }
    }
  }
}, { deep: true })

// State for the "Apply to file" modal (code-block fallback)
const applyModal = ref(null) // { code, project_id, path } | null
const applyModalPath = ref('')
const applyModalProjectId = ref('')
const applyModalPending = ref(false)
const applyModalError = ref('')

const openApplyModal = (cbid) => {
  const code = codeStore.get(cbid)
  if (!code) return
  applyModalPath.value = lastReadContext.value?.path ?? ''
  applyModalProjectId.value = lastReadContext.value?.project_id ?? ''
  applyModalError.value = ''
  applyModal.value = { code }
}

const confirmApplyModal = async () => {
  if (!applyModal.value || !applyModalPath.value.trim() || !applyModalProjectId.value.trim()) return
  applyModalPending.value = true
  applyModalError.value = ''
  try {
    const resp = await fetch(`${AI_CHAT_API}/api/execute-write`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authToken.value ? { Authorization: authToken.value } : {}),
      },
      body: JSON.stringify({
        project_id: applyModalProjectId.value.trim(),
        path: applyModalPath.value.trim(),
        content: applyModal.value.code,
      }),
    })
    const result = await resp.json()
    if (!resp.ok) throw new Error(result.error || 'Write failed')
    applyModal.value = null
  } catch (err) {
    applyModalError.value = String(err)
  } finally {
    applyModalPending.value = false
  }
}

marked.use({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang }) {
      const id = `cb${++_cbSeq}`
      codeStore.set(id, text)
      const escaped = text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
      const langLabel = lang ? String(lang).toLowerCase() : 'code'
      return [
        `<div class="md-code">`,
        `<div class="md-code-hdr">`,
        `<span class="md-code-lang">${langLabel}</span>`,
        `<button class="md-apply" data-cbid="${id}">Apply to file</button>`,
        `<button class="md-copy" data-cbid="${id}">Copy</button>`,
        `</div>`,
        `<pre><code>${escaped}</code></pre>`,
        `</div>`,
      ].join('')
    },
  },
})

const renderMd = (text) =>
  DOMPurify.sanitize(marked.parse(text || ''), { ADD_ATTR: ['data-cbid'] })

const handleMdClick = (e) => {
  const applyBtn = e.target.closest('.md-apply')
  if (applyBtn) { openApplyModal(applyBtn.dataset.cbid); return }

  const btn = e.target.closest('.md-copy')
  if (!btn) return
  const code = codeStore.get(btn.dataset.cbid)
  if (code == null) return
  navigator.clipboard.writeText(code).then(() => {
    btn.textContent = '✓ Copied'
    btn.classList.add('copied')
    setTimeout(() => { btn.textContent = 'Copy'; btn.classList.remove('copied') }, 2000)
  })
}

// Streaming cursor — show after the last text part of the last streaming message
const shouldShowCursor = (msg, pi) => {
  if (chat.status !== 'streaming') return false
  if (msg.id !== messages.value.at(-1)?.id) return false
  const parts = msg.parts ?? []
  let lastTi = -1
  parts.forEach((p, i) => { if (p.type === 'text') lastTi = i })
  return lastTi === pi
}

// ─── Scroll FAB ────────────────────────────────────────────────────────────
const onScroll = () => {
  if (!messagesContainer.value) return
  const { scrollTop, scrollHeight, clientHeight } = messagesContainer.value
  showScrollFab.value = scrollHeight - scrollTop - clientHeight > 150
}

const scrollToBottomFab = () => {
  messagesContainer.value?.scrollTo({ top: messagesContainer.value.scrollHeight, behavior: 'smooth' })
}

// ─── Tool result helpers ───────────────────────────────────────────────────
const parseResult = (r) => { try { return typeof r === 'string' ? JSON.parse(r) : r } catch { return r } }

const RENDERERS = {
  list_environments:          'environments',
  list_applications:          'applications',
  list_projects:              'applications',
  list_onboarded_projects:    'applications',
  get_dashboard_stats:        'stats',
  get_system_health:          'health',
  origin_list_platforms:      'platforms',
  origin_get_platform:        'platform-detail',
  origin_get_platform_status: 'platform-status',
  origin_get_gitops_settings: 'gitops',
  origin_get_stats:           'origin-stats',
  assure_list_test_projects:  'test-projects',
  assure_get_test_project:    'test-project-detail',
  assure_list_test_scenarios: 'scenarios',
  assure_list_test_runs:      'test-runs',
  assure_get_test_run:        'test-run-detail',
  assure_generate_test:       'generated-steps',
}
const rendererFor = (toolName) => RENDERERS[toolName] || 'generic'

const toolLabel = (name) => name.replace(/_/g, ' ').replace(/\b\w/g, c => c.toUpperCase())

const toolIcon = (name) => {
  if (!name) return '🔧'
  const n = name.toLowerCase()
  if (n.includes('environment')) return '🌐'
  if (n.includes('application') || n.includes('onboard')) return '📦'
  if (n.includes('platform') || n.includes('cluster')) return '🏗️'
  if (n.includes('health')) return '💚'
  if (n.includes('stat')) return '📊'
  if (n.includes('gitops') || n.includes('setting')) return '⚙️'
  if (n.includes('scenario')) return '📋'
  if (n.includes('test_run') || (n.includes('run') && !n.includes('project'))) return '▶️'
  if (n.includes('generate')) return '✨'
  if (n.includes('test') || n.includes('assure')) return '🧪'
  return '🔧'
}

const toolSummary = (toolName, result) => {
  const r = parseResult(result)
  if (Array.isArray(r)) return `${r.length} item${r.length !== 1 ? 's' : ''}`
  if (r && typeof r === 'object') {
    if (r.status) return `status: ${r.status}`
    if (r.name)   return r.name
    const keys = Object.keys(r)
    return `${keys.length} field${keys.length !== 1 ? 's' : ''}`
  }
  return 'done'
}

// ─── Status helpers ────────────────────────────────────────────────────────
const statusDot = (v) => {
  const s = String(v ?? '').toLowerCase()
  if (['active','running','healthy','success','ready','synced','completed'].includes(s)) return 'bg-emerald-500'
  if (['error','failed','unhealthy'].includes(s))                                        return 'bg-red-400'
  if (['pending','building','provisioning','creating','in_progress','warning'].includes(s)) return 'bg-amber-400'
  return 'bg-slate-300 dark:bg-slate-600'
}
const statusText = (v) => {
  const s = String(v ?? '').toLowerCase()
  if (['active','running','healthy','success','ready','synced','completed'].includes(s)) return 'text-emerald-600 dark:text-emerald-400'
  if (['error','failed','unhealthy'].includes(s))                                        return 'text-red-500 dark:text-red-400'
  if (['pending','building','provisioning','creating','in_progress','warning'].includes(s)) return 'text-amber-600 dark:text-amber-400'
  return 'text-slate-500 dark:text-slate-400'
}
const statusBg = (v) => {
  const s = String(v ?? '').toLowerCase()
  if (['active','running','healthy','success','ready','synced','completed'].includes(s)) return 'bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-500/20'
  if (['error','failed','unhealthy'].includes(s))  return 'bg-red-50 dark:bg-red-500/10 text-red-700 dark:text-red-300 border-red-200 dark:border-red-500/20'
  if (['pending','building','provisioning','creating','in_progress','warning'].includes(s)) return 'bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-500/20'
  return 'bg-slate-50 dark:bg-slate-800 text-slate-600 dark:text-slate-400 border-slate-200 dark:border-slate-700'
}

const envColor = (name) => {
  const map = { dev: 'bg-blue-100 text-blue-700 dark:bg-blue-500/15 dark:text-blue-300', qa: 'bg-purple-100 text-purple-700 dark:bg-purple-500/15 dark:text-purple-300', uat: 'bg-orange-100 text-orange-700 dark:bg-orange-500/15 dark:text-orange-300', prod: 'bg-red-100 text-red-700 dark:bg-red-500/15 dark:text-red-300' }
  return map[String(name).toLowerCase()] || 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
}
const cloudIcon = (p) => {
  if (!p) return '☁️'
  const c = String(p).toLowerCase()
  if (c.includes('aws')) return '🟠'
  if (c.includes('azure')) return '🔵'
  if (c.includes('gcp') || c.includes('google')) return '🔴'
  return '☁️'
}
const frameworkColor = (f) => {
  const map = { playwright: 'bg-green-100 text-green-700 dark:bg-green-500/15 dark:text-green-300', cypress: 'bg-teal-100 text-teal-700 dark:bg-teal-500/15 dark:text-teal-300', selenium: 'bg-orange-100 text-orange-700 dark:bg-orange-500/15 dark:text-orange-300' }
  return map[String(f ?? '').toLowerCase()] || 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400'
}
const fmtDate = (d) => { try { return d ? new Date(d).toLocaleDateString('en-GB', { day:'2-digit', month:'short', year:'numeric' }) : '—' } catch { return d || '—' } }
const fmtRuntime = (r) => ({ nodejs: 'Node.js', python: 'Python', java: 'Java', golang: 'Go', go: 'Go' })[String(r||'').toLowerCase()] || r || '—'

const messageText = (msg) => {
  if (typeof msg.content === 'string') return msg.content
  return (msg.parts || []).filter(p => p.type === 'text').map(p => p.text).join('')
}

// ─── Model display ─────────────────────────────────────────────────────────
const modelIcon = (m) => {
  if (!m) return '◆'
  if (m.startsWith('gemini')) return '✦'
  if (m.startsWith('claude')) return '◆'
  return '⬡' // local/ollama models
}
const modelProvider = (m) => {
  if (!m) return 'Local'
  if (m.startsWith('gemini')) return 'Google'
  if (m.startsWith('claude')) return 'Anthropic'
  return 'Local'
}
const modelLabel = (m) => ({
  'gemini-2.5-flash': 'Gemini 2.5 Flash',
  'gemini-2.5-flash-lite': 'Gemini 2.5 Flash Lite',
  'gemini-2.0-flash': 'Gemini 2.0 Flash',
  'gemini-2.0-flash-lite-001': 'Gemini 2.0 Flash Lite',
  'gemini-2.0-flash-exp': 'Gemini 2.0 Flash Exp',
  'gemini-1.5-pro': 'Gemini 1.5 Pro',
  'claude-sonnet-4-5': 'Claude Sonnet 4.5',
  'claude-sonnet-3-5': 'Claude Sonnet 3.5',
  'claude-opus-3': 'Claude Opus 3',
  'qwen2.5-coder:7b': 'Qwen 2.5 Coder 7B',
  'qwen2.5-coder:14b': 'Qwen 2.5 Coder 14B',
  'qwen2.5-coder:32b': 'Qwen 2.5 Coder 32B',
  'qwen2.5:7b': 'Qwen 2.5 7B',
  'llama3.2:3b': 'Llama 3.2 3B',
  'llama3.1:8b': 'Llama 3.1 8B',
  'gemma3:4b': 'Gemma 3 4B',
  'gemma3:12b': 'Gemma 3 12B',
})[m] || m

const domains = [
  {
    name: 'Workloads',
    icon: '📦',
    tagline: 'Apps & environments',
    color: 'from-blue-500/10 to-indigo-500/10 dark:from-blue-500/[0.08] dark:to-indigo-500/[0.08]',
    border: 'border-blue-200/70 dark:border-blue-400/[0.15] hover:border-blue-300/80 dark:hover:border-blue-400/30',
    pill: 'bg-blue-100 text-blue-700 dark:bg-blue-500/[0.15] dark:text-blue-300',
    dot: 'bg-blue-400',
    queries: ['List all environments', 'Show apps in dev namespace', 'Scale my service to 3 replicas'],
  },
  {
    name: 'Origin',
    icon: '🏗️',
    tagline: 'Infrastructure & GitOps',
    color: 'from-orange-500/10 to-amber-500/10 dark:from-orange-500/[0.08] dark:to-amber-500/[0.08]',
    border: 'border-orange-200/70 dark:border-orange-400/[0.15] hover:border-orange-300/80 dark:hover:border-orange-400/30',
    pill: 'bg-orange-100 text-orange-700 dark:bg-orange-500/[0.15] dark:text-orange-300',
    dot: 'bg-orange-400',
    queries: ['List infrastructure platforms', 'Show EKS cluster status', 'Get GitOps settings'],
  },
  {
    name: 'Assure',
    icon: '🧪',
    tagline: 'Tests & automation',
    color: 'from-teal-500/10 to-emerald-500/10 dark:from-teal-500/[0.08] dark:to-emerald-500/[0.08]',
    border: 'border-teal-200/70 dark:border-teal-400/[0.15] hover:border-teal-300/80 dark:hover:border-teal-400/30',
    pill: 'bg-teal-100 text-teal-700 dark:bg-teal-500/[0.15] dark:text-teal-300',
    dot: 'bg-teal-400',
    queries: ['List test projects', 'Run tests for my app', 'Generate Playwright scenarios'],
  },
]

const suggestions = [
  'Show platform health',
  'List all environments',
  'List infrastructure platforms',
  'Show apps in dev namespace',
  'List test automation projects',
  'Show GitOps settings',
]

// ─── Intro-page intelligence ───────────────────────────────────────────────
// A time-aware greeting + a context-aware "want to talk about X?" card +
// dynamic shortcuts derived from whatever the user is currently looking at.

const greeting = computed(() => {
  // nowTick is touched in template via this computed so the hour stays current.
  const h = new Date(nowTick.value).getHours()
  if (h < 5)  return 'Working late'
  if (h < 12) return 'Good morning'
  if (h < 17) return 'Good afternoon'
  if (h < 21) return 'Good evening'
  return 'Working late'
})

const contextHero = computed(() => {
  const ctx = pageContext.value
  if (!ctx) return null
  const where = ctx.scope || ctx.mfe || 'platform'
  const entity = ctx.entity ? `${ctx.entity}` : null
  return {
    where,
    entity,
    icon: ({
      workloads: '📦',
      origin:    '🏗️',
      assure:    '🧪',
      flows:     '🚀',
    })[ctx.mfe] || '✨',
    // Build entity-aware quick prompts. They reference "this" and rely on
    // clientContext arriving with the request to disambiguate.
    queries: contextualQueries(ctx),
  }
})

function contextualQueries(ctx) {
  const mfe = ctx.mfe
  const ent = ctx.entity
  if (mfe === 'workloads' && ctx.scope === 'app-detail' && ent) {
    return [
      `Tell me about this app — current status and any problems`,
      `Why is ${ent} in this state? Suggest next steps.`,
      `Show me recent deployments and logs for ${ent}`,
      `Scale ${ent} to 3 replicas`,
    ]
  }
  if (mfe === 'workloads') {
    return [
      'Show apps in this namespace',
      'Which apps are unhealthy right now?',
      'List recent onboardings',
    ]
  }
  if (mfe === 'origin') {
    return [
      'List infrastructure platforms',
      'Which clusters need attention?',
      'Show GitOps settings',
    ]
  }
  if (mfe === 'assure') {
    return [
      'List my test projects',
      'Run my latest test scenario',
      'Generate a Playwright test from a description',
    ]
  }
  if (mfe === 'flows') {
    return [
      'Show running pipelines',
      'Why did the last build fail?',
    ]
  }
  return ['Show platform health', 'List all environments']
}
</script>

<template>
  <!-- ─── Root canvas ──────────────────────────────────────────────────────── -->
  <div class="relative flex flex-col h-full bg-[#f3f5fa] dark:bg-[#070b14] font-sans overflow-hidden"
       @click="showModelSelector = false">

    <!-- ── Ambient blurs ── -->
    <div class="pointer-events-none absolute inset-0 z-0 overflow-hidden">
      <div class="blur-orb-1 absolute -top-[20%] -left-[10%] w-[80vmin] h-[80vmin] rounded-full
        bg-violet-500/[0.06] dark:bg-violet-600/[0.13] blur-[130px]"></div>
      <div class="blur-orb-2 absolute -bottom-[25%] -right-[5%] w-[70vmin] h-[70vmin] rounded-full
        bg-indigo-600/[0.05] dark:bg-indigo-700/[0.11] blur-[110px]"></div>
      <div class="absolute top-[40%] left-[55%] w-[40vmin] h-[40vmin] rounded-full blur-[80px]
        transition-all duration-[2000ms]"
        :class="isLoading ? 'dark:bg-violet-400/[0.06] scale-110' : 'bg-transparent'"></div>
    </div>

    <!-- ── Header ── -->
    <header class="relative z-20 flex items-center gap-3 px-5 h-14 flex-shrink-0
      bg-white/80 dark:bg-[rgba(7,11,20,0.78)] backdrop-blur-2xl
      border-b border-slate-200/50 dark:border-white/[0.05]
      shadow-[0_1px_0_rgba(0,0,0,0.04)] dark:shadow-[0_1px_0_rgba(255,255,255,0.025)]">

      <div class="ml-auto flex items-center gap-2">
        <!-- Live indicator -->
        <span class="flex items-center gap-1.5 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          <span class="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse"></span>
          <span class="hidden sm:inline">Live</span>
        </span>

        <!-- Model selector -->
        <div class="relative" @click.stop>
          <button @click="showModelSelector = !showModelSelector"
            class="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl text-xs font-medium
              text-slate-700 dark:text-slate-300
              bg-slate-100 dark:bg-slate-700
              border border-slate-200 dark:border-slate-600
              hover:bg-slate-200 dark:hover:bg-slate-600
              transition-all duration-200">
            <span class="font-bold text-[10px]"
              :class="selectedModel?.startsWith('gemini') ? 'text-blue-500 dark:text-blue-400' : selectedModel?.startsWith('claude') ? 'text-indigo-500 dark:text-indigo-400' : 'text-slate-500 dark:text-slate-400'">
              {{ modelIcon(selectedModel) }}
            </span>
            <span>{{ modelLabel(selectedModel) }}</span>
            <ChevronDownIcon class="w-3 h-3 text-slate-400 transition-transform duration-200"
              :class="showModelSelector && 'rotate-180'" />
          </button>

          <Transition
            enter-active-class="transition duration-200 ease-out"
            enter-from-class="opacity-0 scale-95 -translate-y-1"
            enter-to-class="opacity-100 scale-100 translate-y-0"
            leave-active-class="transition duration-150 ease-in"
            leave-from-class="opacity-100 scale-100 translate-y-0"
            leave-to-class="opacity-0 scale-95 -translate-y-1">
            <div v-if="showModelSelector"
              class="absolute top-full right-0 mt-2 w-56 z-50 overflow-hidden
                bg-white dark:bg-slate-900
                rounded-2xl
                border border-slate-200 dark:border-slate-700
                shadow-lg dark:shadow-xl
                py-1.5 origin-top-right">

              <!-- Group header -->
              <template v-for="m in availableModels" :key="m">
                <!-- Provider separator -->
                <div v-if="m === availableModels[0] || modelProvider(m) !== modelProvider(availableModels[availableModels.indexOf(m)-1])"
                  class="px-3.5 pt-2 pb-1">
                  <span class="text-[9px] uppercase tracking-[0.1em] font-semibold text-slate-400 dark:text-slate-500">
                    {{ modelProvider(m) }}
                  </span>
                </div>
                <button @click="selectedModel = m; showModelSelector = false"
                  class="w-full flex items-center gap-2.5 px-3.5 py-2 text-left transition-colors"
                  :class="selectedModel === m
                    ? 'bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-400 font-medium'
                    : 'text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-800'">
                  <span class="text-[11px] font-bold leading-none"
                    :class="m.startsWith('gemini') ? 'text-blue-500 dark:text-blue-400' : m.startsWith('claude') ? 'text-indigo-500 dark:text-indigo-400' : 'text-slate-400'">
                    {{ modelIcon(m) }}
                  </span>
                  <span class="flex-1 text-xs">{{ modelLabel(m) }}</span>
                  <span v-if="selectedModel === m" class="w-1.5 h-1.5 rounded-full bg-indigo-500"></span>
                </button>
              </template>
            </div>
          </Transition>
        </div>

        <!-- Clear chat -->
        <button v-if="messages.length" @click="clearChat"
          class="p-2 rounded-xl text-slate-400 dark:text-slate-500
            hover:text-slate-600 dark:hover:text-slate-300
            hover:bg-white/60 dark:hover:bg-white/[0.08]
            transition-all duration-200 group"
          title="Clear chat">
          <ArrowPathIcon class="w-4 h-4 transition-transform duration-500 group-hover:rotate-180" />
        </button>
      </div>
    </header>

    <!-- ── Messages + FAB wrapper ── -->
    <div class="relative flex-1 min-h-0 z-10">
      <div ref="messagesContainer"
        class="h-full overflow-y-auto scroll-smooth"
        @scroll.passive="onScroll">
        <div class="max-w-3xl mx-auto px-5 py-10">

          <!-- ── Empty state ── -->
          <Transition
            enter-active-class="transition duration-500 ease-out"
            enter-from-class="opacity-0 translate-y-6"
            enter-to-class="opacity-100 translate-y-0"
            leave-active-class="transition duration-200 ease-in"
            leave-from-class="opacity-100"
            leave-to-class="opacity-0">
            <div v-if="messages.length === 0" class="flex flex-col items-center pt-6 pb-6">

              <!-- Animated aurora hero -->
              <div class="relative mb-6">
                <div class="absolute -inset-12 opacity-60 dark:opacity-50 pointer-events-none">
                  <div class="absolute top-0 left-0 w-32 h-32 rounded-full bg-violet-500/30 dark:bg-violet-500/25 blur-3xl animate-aurora-1"></div>
                  <div class="absolute top-0 right-0 w-32 h-32 rounded-full bg-indigo-500/30 dark:bg-indigo-500/25 blur-3xl animate-aurora-2"></div>
                  <div class="absolute bottom-0 left-1/2 w-32 h-32 rounded-full bg-fuchsia-500/25 dark:bg-fuchsia-500/20 blur-3xl animate-aurora-3"></div>
                </div>
                <div class="relative w-20 h-20 rounded-[28%]
                  bg-gradient-to-br from-violet-500 via-indigo-500 to-blue-600
                  flex items-center justify-center
                  border border-white/20
                  shadow-[0_20px_60px_-12px_rgba(99,102,241,0.55),inset_0_1px_0_rgba(255,255,255,0.25)]
                  icon-float">
                  <svg class="w-10 h-10 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
                  </svg>
                </div>
              </div>

              <!-- Time-aware greeting -->
              <h2 class="text-[26px] font-bold mb-1.5 tracking-[-0.035em] text-center text-slate-900 dark:text-white">
                {{ greeting }}.
                <span class="text-gradient">What shall we build?</span>
              </h2>
              <p class="text-[13px] text-slate-500 dark:text-slate-400 mb-7 text-center leading-relaxed">
                Ask anything about your platform — workloads, infrastructure, tests, deployments.
              </p>

              <!-- ── Context spotlight (only when an MFE has published context) ── -->
              <div v-if="contextHero"
                class="w-full max-w-2xl mb-7 group rounded-2xl border border-violet-200/60 dark:border-violet-400/20
                  bg-gradient-to-br from-violet-50 via-white to-indigo-50
                  dark:from-violet-500/[0.08] dark:via-slate-900/40 dark:to-indigo-500/[0.08]
                  shadow-[0_4px_24px_-4px_rgba(139,92,246,0.15)] dark:shadow-[0_4px_24px_-4px_rgba(139,92,246,0.25)]
                  overflow-hidden"
              >
                <div class="px-5 py-4 flex items-start gap-3 border-b border-violet-200/40 dark:border-violet-400/10">
                  <div class="w-10 h-10 rounded-xl bg-white/80 dark:bg-white/5 flex items-center justify-center text-xl flex-shrink-0 border border-violet-200/50 dark:border-violet-400/20">
                    {{ contextHero.icon }}
                  </div>
                  <div class="flex-1 min-w-0">
                    <div class="flex items-center gap-2">
                      <span class="text-[10px] uppercase tracking-[0.1em] font-semibold text-violet-600 dark:text-violet-400">In context</span>
                      <span class="w-1 h-1 rounded-full bg-violet-400/60"></span>
                      <span class="text-[11px] text-slate-500 dark:text-slate-500 capitalize">{{ contextHero.where }}</span>
                    </div>
                    <p class="text-[14px] font-semibold text-slate-900 dark:text-white tracking-[-0.01em] mt-0.5 truncate">
                      <template v-if="contextHero.entity">Want to talk about <span class="text-violet-600 dark:text-violet-400">{{ contextHero.entity }}</span>?</template>
                      <template v-else>I see what you're looking at.</template>
                    </p>
                  </div>
                </div>
                <div class="px-3 py-3 grid grid-cols-1 sm:grid-cols-2 gap-1.5">
                  <button v-for="q in contextHero.queries" :key="q"
                    @click="sendMessage(q)"
                    class="w-full flex items-center gap-2 px-3 py-2 rounded-xl text-left
                      bg-white dark:bg-white/[0.04]
                      border border-violet-200/60 dark:border-violet-400/15
                      hover:bg-violet-50 dark:hover:bg-violet-500/[0.12]
                      hover:border-violet-300 dark:hover:border-violet-400/30
                      transition-all duration-150 active:scale-[0.985]">
                    <svg class="w-3.5 h-3.5 text-violet-600 dark:text-violet-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2">
                      <path stroke-linecap="round" stroke-linejoin="round" d="M13 7l5 5m0 0l-5 5m5-5H6" />
                    </svg>
                    <span class="text-[12px] font-medium text-slate-800 dark:text-slate-200 leading-snug">{{ q }}</span>
                  </button>
                </div>
              </div>

              <!-- ── Recently asked (when there's history) ── -->
              <div v-if="recentPrompts.length > 0" class="w-full max-w-2xl mb-7">
                <div class="flex items-center gap-2 mb-2 px-1">
                  <svg class="w-3 h-3 text-slate-400" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z" />
                  </svg>
                  <span class="text-[10px] uppercase tracking-[0.12em] font-semibold text-slate-400 dark:text-slate-500">Pick up where you left off</span>
                </div>
                <div class="flex flex-wrap gap-1.5">
                  <button v-for="p in recentPrompts" :key="p"
                    @click="sendMessage(p)"
                    class="px-3 py-1.5 rounded-full text-[11px] font-medium
                      bg-white dark:bg-white/[0.06]
                      border border-slate-300 dark:border-white/[0.1]
                      text-slate-700 dark:text-slate-200
                      shadow-sm dark:shadow-none
                      hover:bg-violet-50 dark:hover:bg-violet-500/[0.15]
                      hover:border-violet-400/70 dark:hover:border-violet-400/40
                      hover:text-violet-700 dark:hover:text-violet-300
                      transition-all duration-150 active:scale-95 max-w-full truncate"
                    :title="p">
                    {{ p }}
                  </button>
                </div>
              </div>

              <!-- ── Domain tiles (always visible) ── -->
              <div class="grid grid-cols-1 sm:grid-cols-3 gap-3 w-full max-w-2xl mb-7">
                <div v-for="(d, di) in domains" :key="d.name"
                  class="suggestion-card rounded-2xl overflow-hidden
                    border transition-all duration-200 hover:-translate-y-0.5
                    bg-gradient-to-br backdrop-blur-xl cursor-default
                    shadow-[0_2px_16px_rgba(0,0,0,0.05)] dark:shadow-[0_2px_16px_rgba(0,0,0,0.3)]
                    hover:shadow-[0_6px_28px_rgba(0,0,0,0.09)] dark:hover:shadow-[0_6px_28px_rgba(0,0,0,0.45)]"
                  :class="[d.color, d.border]"
                  :style="`animation-delay:${di * 80}ms`">
                  <div class="px-4 pt-4 pb-3">
                    <div class="flex items-center gap-2 mb-3">
                      <span class="text-xl leading-none">{{ d.icon }}</span>
                      <div>
                        <div class="text-[11px] font-bold text-slate-800 dark:text-slate-100 tracking-[-0.01em] leading-none">{{ d.name }}</div>
                        <div class="text-[9.5px] text-slate-400 dark:text-slate-500 mt-0.5 leading-none">{{ d.tagline }}</div>
                      </div>
                    </div>
                    <div class="space-y-1.5">
                      <button v-for="q in d.queries" :key="q"
                        @click="sendMessage(q)"
                        class="w-full flex items-center gap-2 px-2.5 py-1.5 rounded-xl text-left
                          bg-white dark:bg-white/[0.06]
                          hover:bg-white dark:hover:bg-white/[0.12]
                          border border-slate-200/80 dark:border-white/[0.1]
                          hover:border-slate-300 dark:hover:border-white/[0.18]
                          shadow-sm dark:shadow-none
                          transition-all duration-150 group active:scale-[0.98]">
                        <span class="w-1.5 h-1.5 rounded-full flex-shrink-0" :class="d.dot"></span>
                        <span class="text-[10.5px] font-medium text-slate-700 dark:text-slate-300 group-hover:text-slate-900 dark:group-hover:text-white leading-snug transition-colors truncate">{{ q }}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>

              <!-- ── Quick-fire chips ── -->
              <div class="flex flex-wrap justify-center gap-2 max-w-xl mb-6">
                <button v-for="(s, i) in suggestions" :key="s"
                  @click="sendMessage(s)"
                  class="suggestion-card px-3 py-1.5 rounded-full text-[11px] font-medium
                    bg-white dark:bg-white/[0.06] backdrop-blur-sm
                    border border-slate-300 dark:border-white/[0.1]
                    text-slate-700 dark:text-slate-200
                    hover:bg-violet-50 dark:hover:bg-violet-500/[0.15]
                    hover:text-violet-700 dark:hover:text-violet-300
                    hover:border-violet-400/70 dark:hover:border-violet-400/40
                    shadow-sm dark:shadow-[0_1px_6px_rgba(0,0,0,0.25)]
                    transition-all duration-150 hover:-translate-y-px active:scale-95"
                  :style="`animation-delay:${(i + domains.length) * 55}ms`">
                  {{ s }}
                </button>
              </div>

              <!-- ── Status footer ── -->
              <div class="flex items-center gap-3 text-[10.5px] text-slate-500 dark:text-slate-500">
                <span class="flex items-center gap-1.5">
                  <span :class="['w-1.5 h-1.5 rounded-full', mcpInfo.ready ? 'bg-emerald-500 animate-pulse' : 'bg-slate-400']"></span>
                  <span>{{ mcpInfo.ready ? 'Live' : 'Connecting…' }}</span>
                </span>
                <span class="w-1 h-1 rounded-full bg-slate-300 dark:bg-slate-700"></span>
                <span>Workloads · Origin · Assure</span>
                <span class="w-1 h-1 rounded-full bg-slate-300 dark:bg-slate-700"></span>
                <span class="hidden sm:inline">Press <kbd class="px-1 py-0.5 rounded bg-slate-100 dark:bg-white/[0.06] border border-slate-300/70 dark:border-white/[0.08] text-[9.5px] font-mono">⌘J</kbd> to toggle</span>
              </div>
            </div>
          </Transition>

          <!-- ── Message list ── -->
          <TransitionGroup name="msg" tag="div" class="space-y-8">
            <template v-for="msg in messages" :key="msg.id">

              <!-- User bubble -->
              <div v-if="msg.role === 'user'" class="flex justify-end">
                <div class="max-w-[78%] px-4 py-3 rounded-2xl rounded-br-sm
                  bg-gradient-to-br from-violet-500 to-indigo-600
                  text-white text-[13.5px] leading-[1.7] font-medium tracking-[0.005em]
                  border border-violet-400/30 dark:border-violet-400/20
                  shadow-[0_4px_24px_rgba(99,102,241,0.4),0_2px_8px_rgba(99,102,241,0.2),inset_0_1px_0_rgba(255,255,255,0.25)]">
                  {{ messageText(msg) }}
                </div>
              </div>

              <!-- Assistant message -->
              <div v-else-if="msg.role === 'assistant'" class="flex items-start gap-4">
                <!-- AI avatar -->
                <div class="w-8 h-8 rounded-xl flex-shrink-0 mt-0.5
                  bg-gradient-to-br from-violet-500 to-indigo-600
                  flex items-center justify-center
                  border border-violet-400/25 dark:border-violet-400/20
                  shadow-[0_4px_16px_rgba(139,92,246,0.38),inset_0_1px_0_rgba(255,255,255,0.22)]">
                  <svg class="w-3.5 h-3.5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.2">
                    <path stroke-linecap="round" stroke-linejoin="round" d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z" />
                  </svg>
                </div>

                <div class="flex-1 min-w-0 space-y-3">
                  <template v-for="(part, pi) in (msg.parts || [])" :key="pi">

                    <!-- Text part — markdown rendered -->
                    <div v-if="part.type === 'text' && part.text" class="relative">
                      <div class="md-prose max-w-none"
                        v-html="renderMd(part.text)"
                        @click="handleMdClick"></div>
                      <span v-if="shouldShowCursor(msg, pi)" class="cursor-blink">▋</span>
                    </div>

                    <!-- workspace_write_file — pending approval marker in result -->
                    <div v-else-if="part.type === 'tool-invocation'
                        && part.toolInvocation?.toolName === 'workspace_write_file'
                        && part.toolInvocation?.state === 'result'
                        && parseResult(part.toolInvocation.result)?.__pendingApproval"
                      class="rounded-2xl overflow-hidden text-xs
                        bg-white/50 dark:bg-white/[0.04] backdrop-blur-xl
                        border border-amber-300/60 dark:border-amber-500/25
                        shadow-[0_2px_20px_rgba(245,158,11,0.08),inset_0_1px_0_rgba(255,255,255,0.8)]
                        dark:shadow-[0_2px_20px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.04)]">
                      <!-- Header -->
                      <div class="flex items-center gap-2.5 px-4 py-3">
                        <span class="text-sm leading-none flex-shrink-0">
                          {{ completedWrites.get(part.toolInvocation.toolCallId) === 'applied' ? '✅' : completedWrites.get(part.toolInvocation.toolCallId) === 'discarded' ? '🚫' : '✏️' }}
                        </span>
                        <span class="font-semibold text-slate-700 dark:text-slate-200 flex-1 tracking-[-0.01em]">Edit file</span>
                        <span v-if="!completedWrites.has(part.toolInvocation.toolCallId)"
                          class="text-[10px] px-2 py-0.5 rounded-full bg-amber-100 dark:bg-amber-500/15 text-amber-700 dark:text-amber-400 font-medium">Review required</span>
                        <span v-else-if="completedWrites.get(part.toolInvocation.toolCallId) === 'applied'"
                          class="text-[10px] px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 font-medium">Applied</span>
                        <span v-else
                          class="text-[10px] px-2 py-0.5 rounded-full bg-slate-100 dark:bg-white/[0.06] text-slate-500 dark:text-slate-400 font-medium">Discarded</span>
                      </div>
                      <!-- Path + content -->
                      <div class="px-4 pb-4 border-t border-slate-100/60 dark:border-white/[0.05]">
                        <div class="mt-2.5 flex items-center gap-1.5">
                          <svg class="w-3 h-3 text-slate-400 flex-shrink-0" fill="none" viewBox="0 0 24 24" stroke="currentColor">
                            <path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z"/>
                          </svg>
                          <code class="text-[11px] text-violet-700 dark:text-violet-300 font-mono">{{ parseResult(part.toolInvocation.result)?.path || '(unknown path)' }}</code>
                        </div>
                        <div class="mt-2 rounded-lg overflow-hidden border border-slate-200/50 dark:border-white/[0.08]">
                          <div class="px-3 py-1 bg-slate-100/60 dark:bg-white/[0.04] border-b border-slate-200/50 dark:border-white/[0.06]">
                            <span class="text-[9px] uppercase tracking-wider text-slate-400 dark:text-slate-500 font-semibold">Proposed content</span>
                          </div>
                          <pre class="p-3 text-[10px] font-mono text-slate-700 dark:text-slate-300 overflow-x-auto max-h-52 leading-relaxed bg-slate-50/60 dark:bg-black/20">{{ parseResult(part.toolInvocation.result)?.content }}</pre>
                        </div>
                        <!-- Actions (hidden once decided) -->
                        <div v-if="!completedWrites.has(part.toolInvocation.toolCallId)" class="flex items-center gap-2 mt-3">
                          <button
                            @click="approveWrite(part.toolInvocation)"
                            :disabled="pendingWrites.has(part.toolInvocation.toolCallId)"
                            class="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[11px] font-semibold
                              bg-emerald-500 text-white hover:bg-emerald-600 active:scale-95
                              transition-all duration-150 disabled:opacity-50 disabled:cursor-not-allowed">
                            <svg v-if="!pendingWrites.has(part.toolInvocation.toolCallId)" class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                              <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/>
                            </svg>
                            <svg v-else class="w-3 h-3 animate-spin" fill="none" viewBox="0 0 24 24">
                              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/>
                              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
                            </svg>
                            Apply changes
                          </button>
                          <button
                            @click="rejectWrite(part.toolInvocation)"
                            :disabled="pendingWrites.has(part.toolInvocation.toolCallId)"
                            class="flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg text-[11px] font-semibold
                              border border-slate-200/80 dark:border-white/[0.1]
                              text-slate-600 dark:text-slate-400
                              hover:bg-slate-100 dark:hover:bg-white/[0.06] active:scale-95
                              transition-all duration-150 disabled:opacity-50 disabled:cursor-not-allowed">
                            <svg class="w-3 h-3" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
                              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/>
                            </svg>
                            Discard
                          </button>
                        </div>
                      </div>
                    </div>

                    <!-- Tool in-progress shimmer pill -->
                    <div v-else-if="part.type === 'tool-invocation' && part.toolInvocation?.state === 'call'"
                      class="tool-shimmer inline-flex items-center gap-2 px-3.5 py-2 rounded-full
                        border border-violet-300/50 dark:border-violet-400/20
                        text-[11px] font-medium text-violet-700 dark:text-violet-300/90
                        backdrop-blur-sm">
                      <svg class="w-3 h-3 animate-spin flex-shrink-0" fill="none" viewBox="0 0 24 24">
                        <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/>
                        <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
                      </svg>
                      <span>{{ toolLabel(part.toolInvocation.toolName) }}</span>
                    </div>

                    <!-- Tool result — glassmorphic card -->
                    <div v-else-if="part.type === 'tool-invocation' && part.toolInvocation?.state === 'result'"
                      class="rounded-2xl overflow-hidden text-xs
                        bg-white/50 dark:bg-white/[0.04] backdrop-blur-xl
                        border border-slate-200/60 dark:border-white/[0.07]
                        shadow-[0_2px_20px_rgba(0,0,0,0.05),inset_0_1px_0_rgba(255,255,255,0.8)]
                        dark:shadow-[0_2px_20px_rgba(0,0,0,0.35),inset_0_1px_0_rgba(255,255,255,0.04)]">

                      <!-- Card header -->
                      <button @click="toggleTool(part.toolInvocation.toolCallId)"
                        class="w-full flex items-center gap-2.5 px-4 py-3
                          hover:bg-white/50 dark:hover:bg-white/[0.05]
                          transition-colors text-left">
                        <span class="text-base leading-none flex-shrink-0">{{ toolIcon(part.toolInvocation.toolName) }}</span>
                        <span class="font-semibold text-slate-700 dark:text-slate-200 flex-1 tracking-[-0.01em]">{{ toolLabel(part.toolInvocation.toolName) }}</span>
                        <span class="text-slate-400 dark:text-slate-500 font-normal mr-2">{{ toolSummary(part.toolInvocation.toolName, part.toolInvocation.result) }}</span>
                        <ChevronRightIcon class="w-3.5 h-3.5 text-slate-400 dark:text-slate-500 flex-shrink-0 transition-transform duration-200"
                          :class="expandedTools.has(part.toolInvocation.toolCallId) && 'rotate-90'" />
                      </button>

                      <!-- Expanded body -->
                      <Transition @enter="onToolEnter" @after-enter="onToolEnterDone" @leave="onToolLeave">
                        <div v-if="expandedTools.has(part.toolInvocation.toolCallId)"
                          class="border-t border-slate-100/60 dark:border-white/[0.05]">

                          <!-- ══ ENVIRONMENTS ══ -->
                          <template v-if="rendererFor(part.toolInvocation.toolName) === 'environments'">
                            <div class="p-3 flex flex-wrap gap-2">
                              <div v-for="env in parseResult(part.toolInvocation.result)" :key="env.id ?? env.name"
                                class="flex items-center gap-2.5 px-3 py-2 rounded-xl"
                                :class="envColor(env.name)">
                                <span class="w-2 h-2 rounded-full flex-shrink-0" :class="statusDot(env.status)"></span>
                                <span class="font-semibold font-mono text-sm tracking-tight">{{ env.name }}</span>
                                <span class="opacity-60 text-[10px] uppercase tracking-widest font-medium">{{ env.type || env.region }}</span>
                              </div>
                            </div>
                          </template>

                          <!-- ══ APPLICATIONS / PROJECTS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'applications'">
                            <div class="divide-y divide-slate-100/60 dark:divide-white/[0.05]">
                              <div v-for="app in parseResult(part.toolInvocation.result)" :key="app.id ?? app.name"
                                class="flex items-center gap-3 px-4 py-2.5
                                  hover:bg-white/50 dark:hover:bg-white/[0.04] transition-colors">
                                <span class="w-2 h-2 rounded-full flex-shrink-0" :class="statusDot(app.status)"></span>
                                <span class="font-medium text-slate-800 dark:text-slate-200 flex-1 truncate tracking-[-0.005em]">{{ app.name }}</span>
                                <span v-if="app.namespace || app.environment" class="px-1.5 py-0.5 rounded-lg text-[10px] font-medium" :class="envColor(app.namespace || app.environment)">{{ app.namespace || app.environment }}</span>
                                <span v-if="app.runtime" class="text-slate-400 dark:text-slate-500 text-[10px]">{{ fmtRuntime(app.runtime) }}</span>
                                <span v-if="app.ready_replicas != null || app.replicas != null" class="flex items-center gap-1 text-[10px] text-slate-500 dark:text-slate-400">
                                  <span class="font-mono font-medium">{{ app.ready_replicas ?? app.replicas ?? 0 }}</span>
                                  <span class="opacity-40">/</span>
                                  <span class="font-mono">{{ app.replicas ?? 0 }}</span>
                                  <span class="opacity-40">pods</span>
                                </span>
                                <span v-if="app.status" class="text-[10px] font-medium" :class="statusText(app.status)">{{ app.status }}</span>
                              </div>
                              <div v-if="!parseResult(part.toolInvocation.result)?.length" class="px-4 py-6 text-center text-slate-400 dark:text-slate-500">No applications found</div>
                            </div>
                          </template>

                          <!-- ══ PLATFORMS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'platforms'">
                            <div class="divide-y divide-slate-100/60 dark:divide-white/[0.05]">
                              <div v-for="p in parseResult(part.toolInvocation.result)" :key="p.id ?? p.name"
                                class="px-4 py-3 hover:bg-white/50 dark:hover:bg-white/[0.04] transition-colors">
                                <div class="flex items-start gap-3">
                                  <span class="text-xl leading-none mt-0.5">{{ cloudIcon(p.cloud_provider) }}</span>
                                  <div class="flex-1 min-w-0">
                                    <div class="flex items-center gap-2 mb-1.5">
                                      <span class="font-semibold text-slate-800 dark:text-slate-200 truncate tracking-[-0.01em]">{{ p.name }}</span>
                                      <span class="px-1.5 py-0.5 rounded-lg text-[10px] font-medium border" :class="statusBg(p.status)">{{ p.status }}</span>
                                    </div>
                                    <div class="flex flex-wrap gap-x-3 gap-y-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                                      <span v-if="p.cloud_provider" class="uppercase font-semibold tracking-wide">{{ p.cloud_provider }}</span>
                                      <span v-if="p.region">{{ p.region }}</span>
                                      <span v-if="p.type" class="font-mono">{{ p.type }}</span>
                                      <span v-if="p.k8s_version">K8s {{ p.k8s_version }}</span>
                                      <span v-if="p.instance_type" class="font-mono">{{ p.instance_type }}</span>
                                      <span v-if="p.min_nodes && p.max_nodes">{{ p.min_nodes }}–{{ p.max_nodes }} nodes</span>
                                    </div>
                                  </div>
                                </div>
                              </div>
                              <div v-if="!parseResult(part.toolInvocation.result)?.length" class="px-4 py-6 text-center text-slate-400 dark:text-slate-500">No platforms found</div>
                            </div>
                          </template>

                          <!-- ══ PLATFORM DETAIL ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'platform-detail'">
                            <div class="p-3 space-y-3">
                              <div v-if="parseResult(part.toolInvocation.result)" class="space-y-2">
                                <div class="flex items-center gap-2.5 px-1">
                                  <span class="text-2xl">{{ cloudIcon(parseResult(part.toolInvocation.result).cloud_provider) }}</span>
                                  <span class="font-semibold text-slate-800 dark:text-slate-200 tracking-[-0.01em]">{{ parseResult(part.toolInvocation.result).name }}</span>
                                  <span class="px-1.5 py-0.5 rounded-lg text-[10px] font-medium border" :class="statusBg(parseResult(part.toolInvocation.result).status)">{{ parseResult(part.toolInvocation.result).status }}</span>
                                </div>
                                <div class="grid grid-cols-2 gap-1.5">
                                  <template v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="key">
                                    <div v-if="!['id','subnets','tags','envs'].includes(key) && val"
                                      class="px-3 py-2 rounded-xl
                                        bg-slate-50/80 dark:bg-white/[0.04]
                                        border border-slate-100/60 dark:border-white/[0.04]">
                                      <div class="text-[9px] uppercase tracking-[0.08em] text-slate-400 mb-0.5 font-medium">{{ key.replace(/_/g,' ') }}</div>
                                      <div class="font-mono text-slate-700 dark:text-slate-300 truncate text-[11px]" :class="['status'].includes(key) ? statusText(val) : ''">{{ val }}</div>
                                    </div>
                                  </template>
                                </div>
                              </div>
                            </div>
                          </template>

                          <!-- ══ PLATFORM STATUS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'platform-status'">
                            <div class="p-3 space-y-1.5">
                              <template v-for="(val, key) in parseResult(part.toolInvocation.result)?.status ?? parseResult(part.toolInvocation.result)" :key="key">
                                <div v-if="typeof val === 'string' && key.includes('status')"
                                  class="flex items-center justify-between px-3 py-2 rounded-xl
                                    bg-slate-50/80 dark:bg-white/[0.04]">
                                  <span class="text-slate-600 dark:text-slate-400 capitalize text-[12px]">{{ key.replace(/_status/,'').replace(/_/g,' ') }}</span>
                                  <span class="flex items-center gap-1.5 font-medium text-[11px]" :class="statusText(val)">
                                    <span class="w-1.5 h-1.5 rounded-full" :class="statusDot(val)"></span>
                                    {{ val }}
                                  </span>
                                </div>
                              </template>
                            </div>
                          </template>

                          <!-- ══ STATS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'stats' || rendererFor(part.toolInvocation.toolName) === 'origin-stats'">
                            <div class="p-3">
                              <div class="grid grid-cols-3 gap-2 mb-2">
                                <template v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="key">
                                  <div v-if="typeof val === 'number'"
                                    class="flex flex-col items-center justify-center px-2 py-4 rounded-xl text-center
                                      bg-slate-50/80 dark:bg-white/[0.04]
                                      border border-slate-100/60 dark:border-white/[0.04]">
                                    <span class="text-2xl font-bold text-slate-900 dark:text-white tabular-nums tracking-[-0.02em]">{{ key.includes('rate') ? val.toFixed(1)+'%' : val }}</span>
                                    <span class="text-[9px] uppercase tracking-[0.08em] text-slate-400 dark:text-slate-500 mt-1 leading-tight">{{ key.replace(/_/g,' ') }}</span>
                                  </div>
                                </template>
                              </div>
                              <template v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="'s-'+key">
                                <div v-if="typeof val === 'string'"
                                  class="flex items-center justify-between px-3 py-2 rounded-lg
                                    bg-slate-50/60 dark:bg-white/[0.03] mb-1">
                                  <span class="text-slate-500 dark:text-slate-400 text-[10px] uppercase tracking-[0.05em]">{{ key.replace(/_/g,' ') }}</span>
                                  <span class="text-slate-700 dark:text-slate-300 font-mono text-[11px]">{{ val }}</span>
                                </div>
                              </template>
                            </div>
                          </template>

                          <!-- ══ HEALTH ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'health'">
                            <div class="p-3 space-y-1.5">
                              <div v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="key"
                                class="flex items-center justify-between px-3 py-2.5 rounded-xl
                                  bg-slate-50/80 dark:bg-white/[0.04]">
                                <span class="text-slate-700 dark:text-slate-300 capitalize text-[12px]">{{ key.replace(/_/g,' ') }}</span>
                                <span class="flex items-center gap-1.5 text-[11px] font-medium" :class="statusText(val)">
                                  <span class="w-1.5 h-1.5 rounded-full" :class="statusDot(val)"></span>
                                  {{ val }}
                                </span>
                              </div>
                            </div>
                          </template>

                          <!-- ══ GITOPS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'gitops'">
                            <div class="p-3 space-y-1.5">
                              <div v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="key"
                                class="flex items-start gap-3 px-3 py-2.5 rounded-xl
                                  bg-slate-50/80 dark:bg-white/[0.04]">
                                <span class="text-[10px] uppercase tracking-[0.06em] text-slate-400 w-24 flex-shrink-0 pt-0.5 font-medium">{{ key.replace(/_/g,' ') }}</span>
                                <span v-if="key === 'repo_url'" class="font-mono text-[11px] text-violet-600 dark:text-violet-400 break-all">{{ val }}</span>
                                <span v-else-if="typeof val === 'boolean'" class="text-[11px] font-medium" :class="val ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-400'">{{ val ? 'Yes' : 'No' }}</span>
                                <span v-else class="font-mono text-[11px] text-slate-700 dark:text-slate-300">{{ val || '—' }}</span>
                              </div>
                            </div>
                          </template>

                          <!-- ══ TEST PROJECTS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'test-projects'">
                            <div class="divide-y divide-slate-100/60 dark:divide-white/[0.05]">
                              <div v-for="proj in parseResult(part.toolInvocation.result)" :key="proj.id ?? proj.name"
                                class="px-4 py-3 hover:bg-white/40 dark:hover:bg-white/[0.03] transition-colors">
                                <div class="flex items-start gap-2 mb-1.5">
                                  <span class="flex-1 font-medium text-slate-800 dark:text-slate-200 truncate tracking-[-0.005em]">{{ proj.name }}</span>
                                  <span v-if="proj.framework" class="px-1.5 py-0.5 rounded-lg text-[10px] font-medium" :class="frameworkColor(proj.framework)">{{ proj.framework }}</span>
                                  <span class="px-1.5 py-0.5 rounded-lg text-[10px] font-medium border" :class="statusBg(proj.status)">{{ proj.status }}</span>
                                </div>
                                <div class="flex items-center gap-3 text-[10px] text-slate-500 dark:text-slate-400">
                                  <span v-if="proj.base_url" class="truncate font-mono text-slate-400 dark:text-slate-500">{{ proj.base_url }}</span>
                                  <span v-if="proj.suite_count" class="flex-shrink-0">{{ proj.suite_count }} suite{{ proj.suite_count !== 1 ? 's' : '' }}</span>
                                  <span v-if="proj.passed_runs != null" class="flex items-center gap-1 flex-shrink-0">
                                    <span class="text-emerald-600 dark:text-emerald-400 font-medium">{{ proj.passed_runs }}✓</span>
                                    <span class="text-red-500 dark:text-red-400 font-medium">{{ proj.failed_runs ?? 0 }}✗</span>
                                  </span>
                                </div>
                              </div>
                              <div v-if="!parseResult(part.toolInvocation.result)?.length" class="px-4 py-6 text-center text-slate-400 dark:text-slate-500">No test projects found</div>
                            </div>
                          </template>

                          <!-- ══ TEST PROJECT DETAIL ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'test-project-detail'">
                            <div class="p-3 space-y-2">
                              <div class="flex items-center gap-2.5 mb-3 px-1">
                                <span class="font-semibold text-slate-800 dark:text-slate-200 tracking-[-0.01em]">{{ parseResult(part.toolInvocation.result).name }}</span>
                                <span v-if="parseResult(part.toolInvocation.result).framework" class="px-1.5 py-0.5 rounded-lg text-[10px]" :class="frameworkColor(parseResult(part.toolInvocation.result).framework)">{{ parseResult(part.toolInvocation.result).framework }}</span>
                                <span class="px-1.5 py-0.5 rounded-lg border text-[10px]" :class="statusBg(parseResult(part.toolInvocation.result).status)">{{ parseResult(part.toolInvocation.result).status }}</span>
                              </div>
                              <div class="grid grid-cols-3 gap-2">
                                <div v-if="parseResult(part.toolInvocation.result).suite_count != null"
                                  class="flex flex-col items-center py-3 rounded-xl
                                    bg-slate-50/80 dark:bg-white/[0.04]
                                    border border-slate-100/60 dark:border-white/[0.04]">
                                  <span class="text-xl font-bold text-slate-900 dark:text-white tabular-nums">{{ parseResult(part.toolInvocation.result).suite_count }}</span>
                                  <span class="text-[9px] text-slate-400 uppercase tracking-[0.08em] mt-0.5">Suites</span>
                                </div>
                                <div v-if="parseResult(part.toolInvocation.result).passed_runs != null"
                                  class="flex flex-col items-center py-3 rounded-xl
                                    bg-emerald-50/80 dark:bg-emerald-500/[0.08]
                                    border border-emerald-100/60 dark:border-emerald-500/[0.12]">
                                  <span class="text-xl font-bold text-emerald-600 dark:text-emerald-400 tabular-nums">{{ parseResult(part.toolInvocation.result).passed_runs }}</span>
                                  <span class="text-[9px] text-emerald-500 uppercase tracking-[0.08em] mt-0.5">Passed</span>
                                </div>
                                <div v-if="parseResult(part.toolInvocation.result).failed_runs != null"
                                  class="flex flex-col items-center py-3 rounded-xl
                                    bg-red-50/80 dark:bg-red-500/[0.08]
                                    border border-red-100/60 dark:border-red-500/[0.12]">
                                  <span class="text-xl font-bold text-red-500 dark:text-red-400 tabular-nums">{{ parseResult(part.toolInvocation.result).failed_runs }}</span>
                                  <span class="text-[9px] text-red-400 uppercase tracking-[0.08em] mt-0.5">Failed</span>
                                </div>
                              </div>
                              <div v-if="parseResult(part.toolInvocation.result).base_url"
                                class="flex items-center gap-3 px-3 py-2.5 rounded-xl
                                  bg-slate-50/80 dark:bg-white/[0.04]">
                                <span class="text-[9px] uppercase tracking-[0.08em] text-slate-400 w-16 flex-shrink-0 font-medium">Base URL</span>
                                <span class="font-mono text-[11px] text-violet-600 dark:text-violet-400 truncate">{{ parseResult(part.toolInvocation.result).base_url }}</span>
                              </div>
                            </div>
                          </template>

                          <!-- ══ SCENARIOS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'scenarios'">
                            <div class="divide-y divide-slate-100/60 dark:divide-white/[0.05]">
                              <div v-for="s in parseResult(part.toolInvocation.result)" :key="s.id ?? s.name"
                                class="flex items-center gap-3 px-4 py-2.5
                                  hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                                <span class="w-1.5 h-1.5 rounded-full flex-shrink-0" :class="statusDot(s.status)"></span>
                                <span class="flex-1 font-medium text-slate-800 dark:text-slate-200 truncate tracking-[-0.005em]">{{ s.name }}</span>
                                <span v-if="s.generated_steps?.length || s.test_steps?.length" class="text-[10px] text-slate-400">{{ (s.generated_steps ?? s.test_steps ?? []).length }} steps</span>
                                <span class="text-[10px] font-medium" :class="statusText(s.status)">{{ s.status }}</span>
                              </div>
                              <div v-if="!parseResult(part.toolInvocation.result)?.length" class="px-4 py-6 text-center text-slate-400 dark:text-slate-500">No scenarios found</div>
                            </div>
                          </template>

                          <!-- ══ TEST RUNS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'test-runs'">
                            <div class="divide-y divide-slate-100/60 dark:divide-white/[0.05]">
                              <div v-for="run in parseResult(part.toolInvocation.result)" :key="run.id"
                                class="flex items-center gap-3 px-4 py-2.5
                                  hover:bg-white/40 dark:hover:bg-white/[0.04] transition-colors">
                                <span class="w-1.5 h-1.5 rounded-full flex-shrink-0" :class="statusDot(run.status)"></span>
                                <span class="flex-1 font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate">{{ run.id }}</span>
                                <span v-if="run.started_at || run.created_at" class="text-[10px] text-slate-400">{{ fmtDate(run.started_at ?? run.created_at) }}</span>
                                <span v-if="run.duration" class="text-[10px] text-slate-400 font-mono">{{ run.duration }}</span>
                                <span class="text-[10px] font-medium" :class="statusText(run.status)">{{ run.status }}</span>
                              </div>
                              <div v-if="!parseResult(part.toolInvocation.result)?.length" class="px-4 py-6 text-center text-slate-400 dark:text-slate-500">No test runs found</div>
                            </div>
                          </template>

                          <!-- ══ TEST RUN DETAIL ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'test-run-detail'">
                            <div class="p-3 space-y-1.5">
                              <div class="flex items-center gap-2.5 mb-2 px-1">
                                <span class="px-1.5 py-0.5 rounded-lg border text-[10px] font-medium" :class="statusBg(parseResult(part.toolInvocation.result).status)">{{ parseResult(part.toolInvocation.result).status }}</span>
                                <span class="font-mono text-[10px] text-slate-400">{{ parseResult(part.toolInvocation.result).id }}</span>
                              </div>
                              <div v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="key"
                                class="flex items-center justify-between px-3 py-2 rounded-xl
                                  bg-slate-50/80 dark:bg-white/[0.04]">
                                <span class="text-[10px] text-slate-400 uppercase tracking-[0.06em]">{{ key.replace(/_/g,' ') }}</span>
                                <span class="text-[11px] font-mono text-slate-700 dark:text-slate-300" :class="key === 'status' ? statusText(val) : ''">{{ val ?? '—' }}</span>
                              </div>
                            </div>
                          </template>

                          <!-- ══ GENERATED STEPS ══ -->
                          <template v-else-if="rendererFor(part.toolInvocation.toolName) === 'generated-steps'">
                            <div class="p-3 space-y-1.5">
                              <div v-if="parseResult(part.toolInvocation.result).steps || parseResult(part.toolInvocation.result).generated_steps">
                                <div v-for="(step, si) in (parseResult(part.toolInvocation.result).steps ?? parseResult(part.toolInvocation.result).generated_steps)" :key="si"
                                  class="flex items-start gap-3 px-3 py-2.5 rounded-xl mb-1.5
                                    bg-slate-50/80 dark:bg-white/[0.04]">
                                  <span class="w-5 h-5 rounded-full flex-shrink-0 mt-0.5
                                    bg-violet-100 dark:bg-violet-500/[0.18]
                                    text-violet-700 dark:text-violet-300
                                    flex items-center justify-center text-[9px] font-bold">{{ si+1 }}</span>
                                  <span class="text-[12px] text-slate-700 dark:text-slate-300 leading-relaxed">{{ step.description ?? step.action ?? JSON.stringify(step) }}</span>
                                </div>
                              </div>
                              <pre v-else class="text-[11px] font-mono text-slate-500 dark:text-slate-400 overflow-auto max-h-48
                                bg-slate-50/80 dark:bg-white/[0.03]
                                border border-slate-100/60 dark:border-white/[0.04]
                                p-3 rounded-xl">{{ JSON.stringify(parseResult(part.toolInvocation.result), null, 2) }}</pre>
                            </div>
                          </template>

                          <!-- ══ GENERIC ARRAY ══ -->
                          <template v-else-if="Array.isArray(parseResult(part.toolInvocation.result))">
                            <template v-if="parseResult(part.toolInvocation.result).length > 0">
                              <div class="overflow-x-auto">
                                <table class="w-full text-[11px]">
                                  <thead>
                                    <tr class="bg-slate-50/80 dark:bg-white/[0.03]">
                                      <th v-for="col in Object.keys(parseResult(part.toolInvocation.result)[0]).slice(0,6)" :key="col"
                                        class="px-4 py-2.5 text-left font-semibold text-slate-400 dark:text-slate-500 uppercase tracking-[0.07em] whitespace-nowrap">{{ col.replace(/_/g,' ') }}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    <tr v-for="(row, ri) in parseResult(part.toolInvocation.result)" :key="ri"
                                      class="border-t border-slate-100/60 dark:border-white/[0.05]
                                        hover:bg-white/50 dark:hover:bg-white/[0.04] transition-colors">
                                      <td v-for="col in Object.keys(row).slice(0,6)" :key="col" class="px-4 py-2.5">
                                        <span v-if="['status','health','phase'].includes(col)" class="flex items-center gap-1.5">
                                          <span class="w-1.5 h-1.5 rounded-full" :class="statusDot(row[col])"></span>
                                          <span :class="statusText(row[col])">{{ row[col] ?? '—' }}</span>
                                        </span>
                                        <span v-else class="text-slate-700 dark:text-slate-300 font-mono">{{ row[col] ?? '—' }}</span>
                                      </td>
                                    </tr>
                                  </tbody>
                                </table>
                              </div>
                            </template>
                            <div v-else class="px-4 py-6 text-center text-slate-400 dark:text-slate-500">No results</div>
                          </template>

                          <!-- ══ GENERIC OBJECT ══ -->
                          <template v-else-if="parseResult(part.toolInvocation.result) && typeof parseResult(part.toolInvocation.result) === 'object'">
                            <div class="p-3 space-y-1">
                              <div v-for="(val, key) in parseResult(part.toolInvocation.result)" :key="key"
                                class="flex items-start justify-between gap-3 px-3 py-2 rounded-xl
                                  bg-slate-50/80 dark:bg-white/[0.04]
                                  hover:bg-white/90 dark:hover:bg-white/[0.06] transition-colors">
                                <span class="text-[10px] uppercase tracking-[0.06em] text-slate-400 dark:text-slate-500 flex-shrink-0 pt-0.5 w-28">{{ key.replace(/_/g,' ') }}</span>
                                <span class="text-right font-mono text-[11px] break-all" :class="['status','health'].includes(key) ? statusText(val) : 'text-slate-700 dark:text-slate-300'">{{ val ?? '—' }}</span>
                              </div>
                            </div>
                          </template>

                          <!-- ══ FALLBACK JSON ══ -->
                          <template v-else>
                            <pre class="px-4 py-3 text-[11px] font-mono text-slate-500 dark:text-slate-400 overflow-auto max-h-48
                              bg-slate-50/60 dark:bg-white/[0.03]">{{ JSON.stringify(parseResult(part.toolInvocation.result), null, 2) }}</pre>
                          </template>

                        </div>
                      </Transition>
                    </div>

                  </template>

                  <div v-if="!msg.parts || msg.parts.length === 0"
                    class="md-prose max-w-none"
                    v-html="renderMd(messageText(msg))"
                    @click="handleMdClick">
                  </div>
                </div>
              </div>

            </template>
          </TransitionGroup>

          <!-- ── Thinking indicator ── -->
          <Transition
            enter-active-class="transition duration-300 ease-out"
            enter-from-class="opacity-0 translate-y-2"
            enter-to-class="opacity-100 translate-y-0"
            leave-active-class="transition duration-200 ease-in"
            leave-from-class="opacity-100"
            leave-to-class="opacity-0">
            <div v-if="isLoading" class="flex items-start gap-4 mt-6">
              <div class="w-8 h-8 rounded-xl flex-shrink-0
                bg-gradient-to-br from-violet-500 to-indigo-600
                flex items-center justify-center
                border border-violet-400/25 dark:border-violet-400/20
                shadow-[0_4px_16px_rgba(139,92,246,0.4),inset_0_1px_0_rgba(255,255,255,0.22)]">
                <svg class="w-3.5 h-3.5 text-white" fill="currentColor" viewBox="0 0 24 24">
                  <path d="M9.813 15.904L9 18.75l-.813-2.846a4.5 4.5 0 00-3.09-3.09L2.25 12l2.846-.813a4.5 4.5 0 003.09-3.09L9 5.25l.813 2.846a4.5 4.5 0 003.09 3.09L15.75 12l-2.846.813a4.5 4.5 0 00-3.09 3.09z"/>
                </svg>
              </div>
              <div class="flex items-center gap-1.5 mt-2
                px-3.5 py-2.5 rounded-full
                bg-white/50 dark:bg-white/[0.05] backdrop-blur-sm
                border border-slate-200/50 dark:border-white/[0.07]">
                <span class="wave-dot" style="--i:0"></span>
                <span class="wave-dot" style="--i:1"></span>
                <span class="wave-dot" style="--i:2"></span>
              </div>
            </div>
          </Transition>

          <!-- ── Error ── -->
          <Transition
            enter-active-class="transition duration-300 ease-out"
            enter-from-class="opacity-0 scale-[0.98]"
            enter-to-class="opacity-100 scale-100">
            <div v-if="chat.error"
              class="flex items-start gap-3 mt-5 px-4 py-3.5 rounded-2xl
                bg-red-50/80 dark:bg-red-500/[0.08] backdrop-blur-sm
                border border-red-200/60 dark:border-red-400/[0.15]
                shadow-[inset_0_1px_0_rgba(255,255,255,0.8)] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.03)]
                text-sm text-red-700 dark:text-red-300">
              <ExclamationTriangleIcon class="w-4 h-4 flex-shrink-0 mt-0.5 text-red-500 dark:text-red-400" />
              <div class="flex-1 min-w-0">
                <div class="leading-relaxed">{{ parsedError?.message }}</div>
                <div v-if="parsedError?.details" class="mt-2">
                  <button type="button"
                    @click="showErrorDetails = !showErrorDetails"
                    class="inline-flex items-center gap-1 text-xs font-medium
                      text-red-600 dark:text-red-300 hover:text-red-800 dark:hover:text-red-200
                      transition-colors">
                    <ChevronRightIcon
                      class="w-3 h-3 transition-transform"
                      :class="showErrorDetails ? 'rotate-90' : ''" />
                    {{ showErrorDetails ? 'Hide details' : 'More details' }}
                  </button>
                  <pre v-if="showErrorDetails"
                    class="mt-2 px-3 py-2 rounded-lg text-[11px] leading-relaxed
                      whitespace-pre-wrap break-all
                      bg-red-100/70 dark:bg-red-500/[0.12]
                      border border-red-200/70 dark:border-red-400/[0.15]
                      text-red-800 dark:text-red-200
                      max-h-64 overflow-auto font-mono">{{ formattedErrorDetails }}</pre>
                </div>
              </div>
            </div>
          </Transition>

          <div class="h-6"></div>
        </div>
      </div>

      <!-- Scroll to bottom FAB -->
      <Transition
        enter-active-class="transition duration-200 ease-out"
        enter-from-class="opacity-0 translate-y-2 scale-90"
        enter-to-class="opacity-100 translate-y-0 scale-100"
        leave-active-class="transition duration-150 ease-in"
        leave-from-class="opacity-100 scale-100"
        leave-to-class="opacity-0 translate-y-2 scale-90">
        <button v-if="showScrollFab" @click="scrollToBottomFab"
          class="absolute bottom-4 left-1/2 -translate-x-1/2 z-20
            flex items-center gap-1.5 px-3.5 py-2 rounded-full
            bg-white/92 dark:bg-[#161d30]/95 backdrop-blur-xl
            border border-slate-200/80 dark:border-white/[0.12]
            shadow-[0_4px_20px_rgba(0,0,0,0.1),0_1px_4px_rgba(0,0,0,0.06)]
            dark:shadow-[0_4px_24px_rgba(0,0,0,0.55)]
            text-[11px] font-medium text-slate-600 dark:text-slate-300
            hover:bg-white dark:hover:bg-[#1a2440]
            hover:shadow-[0_6px_28px_rgba(139,92,246,0.15)]
            hover:border-violet-300/50 dark:hover:border-violet-400/20
            transition-all duration-200 hover:-translate-y-0.5 active:scale-95">
          <ChevronDoubleDownIcon class="w-3.5 h-3.5 text-violet-500 dark:text-violet-400" />
          <span>Jump to latest</span>
        </button>
      </Transition>
    </div>

    <!-- ── Input — floating halo ── -->
    <div class="relative z-20 flex-shrink-0 px-5 pb-5 pt-3">
      <!-- Gradient fade -->
      <div class="absolute inset-x-0 top-0 -translate-y-full h-20 pointer-events-none
        bg-gradient-to-t from-[#f3f5fa] dark:from-[#070b14] to-transparent"></div>

      <div class="max-w-3xl mx-auto">
        <div class="flex items-end gap-3 px-4 py-3.5 rounded-[22px]
          bg-white/78 dark:bg-white/[0.06] backdrop-blur-2xl
          border border-slate-200/70 dark:border-white/[0.1]
          focus-within:border-violet-400/60 dark:focus-within:border-violet-500/40
          shadow-[0_8px_32px_rgba(0,0,0,0.07),0_2px_8px_rgba(0,0,0,0.04),inset_0_1px_0_rgba(255,255,255,0.92)]
          dark:shadow-[0_8px_40px_rgba(0,0,0,0.5),0_2px_8px_rgba(0,0,0,0.3),inset_0_1px_0_rgba(255,255,255,0.06)]
          focus-within:shadow-[0_0_0_2px_rgba(139,92,246,0.18),0_8px_32px_rgba(0,0,0,0.07),inset_0_1px_0_rgba(255,255,255,0.92)]
          dark:focus-within:shadow-[0_0_0_1px_rgba(139,92,246,0.22),0_0_50px_rgba(139,92,246,0.07),0_8px_40px_rgba(0,0,0,0.5),inset_0_1px_0_rgba(255,255,255,0.06)]
          transition-all duration-300">
          <textarea
            ref="textareaEl"
            v-model="inputText"
            rows="1"
            placeholder="Ask about your platform…"
            class="flex-1 resize-none bg-transparent
              text-[13.5px] text-slate-900 dark:text-white
              placeholder-slate-400 dark:placeholder-slate-500
              outline-none leading-relaxed max-h-[180px] overflow-y-auto
              tracking-[0.005em]"
            :disabled="isLoading"
            @keydown="handleKey"
            @input="autoResize" />
          <!-- Stop button — visible while the model is streaming -->
          <button
            v-if="isLoading"
            @click="chat.stop()"
            title="Stop generating"
            class="flex-shrink-0 w-8 h-8 rounded-[14px] flex items-center justify-center transition-all duration-150
              bg-red-500/90 text-white border border-red-400/30
              shadow-[0_4px_16px_rgba(239,68,68,0.4),inset_0_1px_0_rgba(255,255,255,0.2)]
              hover:shadow-[0_6px_24px_rgba(239,68,68,0.5)] hover:scale-110 active:scale-95">
            <svg class="w-3.5 h-3.5" viewBox="0 0 24 24" fill="currentColor">
              <rect x="5" y="5" width="14" height="14" rx="2"/>
            </svg>
          </button>
          <!-- Send button — visible when idle -->
          <button
            v-else
            @click="sendMessage()"
            :disabled="!inputText.trim()"
            class="flex-shrink-0 w-8 h-8 rounded-[14px] flex items-center justify-center transition-all duration-150"
            :class="inputText.trim()
              ? 'bg-gradient-to-br from-violet-500 to-indigo-600 text-white border border-violet-400/30 shadow-[0_4px_16px_rgba(139,92,246,0.45),inset_0_1px_0_rgba(255,255,255,0.25)] hover:shadow-[0_6px_24px_rgba(139,92,246,0.55)] hover:scale-110 active:scale-95'
              : 'bg-slate-100 dark:bg-white/[0.07] text-slate-400 dark:text-slate-500 cursor-not-allowed border border-slate-200/60 dark:border-white/[0.06]'">
            <PaperAirplaneIcon class="w-4 h-4" />
          </button>
        </div>
        <p class="text-center text-[10px] text-slate-400/70 dark:text-slate-600 mt-2.5 tracking-[0.025em]">
          Actions directly affect your Kubernetes cluster
        </p>
      </div>
    </div>

  </div>

  <!-- ── Apply-to-file modal (code block fallback) ── -->
  <Transition
    enter-active-class="transition duration-200 ease-out"
    enter-from-class="opacity-0"
    enter-to-class="opacity-100"
    leave-active-class="transition duration-150 ease-in"
    leave-from-class="opacity-100"
    leave-to-class="opacity-0">
    <div v-if="applyModal"
      class="fixed inset-0 z-50 flex items-center justify-center p-4"
      @click.self="applyModal = null">
      <div class="absolute inset-0 bg-black/40 backdrop-blur-sm"></div>
      <div class="relative w-full max-w-lg rounded-2xl overflow-hidden
        bg-white dark:bg-[#0f1623]
        border border-slate-200/80 dark:border-white/[0.08]
        shadow-[0_24px_80px_rgba(0,0,0,0.25)]">
        <!-- Header -->
        <div class="flex items-center gap-3 px-5 py-4 border-b border-slate-100 dark:border-white/[0.06]">
          <span class="text-base">✏️</span>
          <span class="font-semibold text-slate-800 dark:text-slate-100 flex-1">Apply to file</span>
          <button @click="applyModal = null"
            class="w-6 h-6 flex items-center justify-center rounded-lg text-slate-400 hover:text-slate-600 dark:hover:text-slate-300 hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors">
            <svg class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
              <path stroke-linecap="round" stroke-linejoin="round" d="M6 18L18 6M6 6l12 12"/>
            </svg>
          </button>
        </div>
        <!-- Fields -->
        <div class="px-5 py-4 space-y-3">
          <div>
            <label class="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1.5">Project ID</label>
            <input v-model="applyModalProjectId" type="text" placeholder="e.g. de2ec137-1559-4229-85ff-…"
              class="w-full px-3 py-2 rounded-lg text-sm
                bg-slate-50 dark:bg-white/[0.05]
                border border-slate-200 dark:border-white/[0.1]
                text-slate-800 dark:text-slate-200
                placeholder-slate-400 dark:placeholder-slate-600
                outline-none focus:border-violet-400 dark:focus:border-violet-500 transition-colors" />
          </div>
          <div>
            <label class="block text-[11px] font-semibold text-slate-500 dark:text-slate-400 uppercase tracking-wider mb-1.5">File path</label>
            <input v-model="applyModalPath" type="text" placeholder="e.g. src/test/java/LoginPage.java"
              class="w-full px-3 py-2 rounded-lg text-sm font-mono
                bg-slate-50 dark:bg-white/[0.05]
                border border-slate-200 dark:border-white/[0.1]
                text-slate-800 dark:text-slate-200
                placeholder-slate-400 dark:placeholder-slate-600
                outline-none focus:border-violet-400 dark:focus:border-violet-500 transition-colors" />
          </div>
          <!-- Code preview -->
          <div class="rounded-lg overflow-hidden border border-slate-200/60 dark:border-white/[0.08]">
            <div class="px-3 py-1 bg-slate-100/60 dark:bg-white/[0.04] border-b border-slate-200/50 dark:border-white/[0.06]">
              <span class="text-[9px] uppercase tracking-wider text-slate-400 font-semibold">Content to write</span>
            </div>
            <pre class="p-3 text-[10px] font-mono text-slate-700 dark:text-slate-300 overflow-auto max-h-40 leading-relaxed bg-slate-50/60 dark:bg-black/20">{{ applyModal?.code }}</pre>
          </div>
          <!-- Error -->
          <p v-if="applyModalError" class="text-[11px] text-red-500 dark:text-red-400">{{ applyModalError }}</p>
        </div>
        <!-- Actions -->
        <div class="flex items-center justify-end gap-2 px-5 py-3 border-t border-slate-100 dark:border-white/[0.06]">
          <button @click="applyModal = null"
            class="px-4 py-1.5 rounded-lg text-sm text-slate-600 dark:text-slate-400
              hover:bg-slate-100 dark:hover:bg-white/[0.06] transition-colors">
            Cancel
          </button>
          <button @click="confirmApplyModal"
            :disabled="applyModalPending || !applyModalPath.trim() || !applyModalProjectId.trim()"
            class="flex items-center gap-2 px-4 py-1.5 rounded-lg text-sm font-semibold
              bg-emerald-500 text-white hover:bg-emerald-600 active:scale-95
              transition-all duration-150 disabled:opacity-50 disabled:cursor-not-allowed">
            <svg v-if="applyModalPending" class="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24">
              <circle class="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" stroke-width="4"/>
              <path class="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"/>
            </svg>
            <svg v-else class="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" stroke-width="2.5">
              <path stroke-linecap="round" stroke-linejoin="round" d="M5 13l4 4L19 7"/>
            </svg>
            Apply changes
          </button>
        </div>
      </div>
    </div>
  </Transition>

</template>

<style scoped>
/* ── Ambient orb drift ───────────────────────────────────────────────────── */
@keyframes drift1 {
  0%, 100% { transform: translate(0, 0) scale(1); }
  33%       { transform: translate(30px, -20px) scale(1.04); }
  66%       { transform: translate(-18px, 14px) scale(0.97); }
}
@keyframes drift2 {
  0%, 100% { transform: translate(0, 0) scale(1); }
  33%       { transform: translate(-24px, 18px) scale(1.03); }
  66%       { transform: translate(20px, -12px) scale(0.98); }
}
.blur-orb-1 { animation: drift1 24s ease-in-out infinite; }
.blur-orb-2 { animation: drift2 30s ease-in-out infinite; }

/* ── Streaming cursor ────────────────────────────────────────────────────── */
@keyframes blink {
  0%, 49% { opacity: 1; }
  50%, 100% { opacity: 0; }
}
.cursor-blink {
  display: inline-block;
  color: #8b5cf6;
  font-size: 0.85em;
  animation: blink 1.05s step-end infinite;
  margin-left: 1px;
  vertical-align: baseline;
}

/* ── Animated gradient heading ───────────────────────────────────────────── */
@keyframes gradientShift {
  0%, 100% { background-position: 0% 50%; }
  50%       { background-position: 100% 50%; }
}
.text-gradient {
  background: linear-gradient(135deg, #7c3aed, #4f46e5, #7c3aed);
  background-size: 200% auto;
  -webkit-background-clip: text;
  -webkit-text-fill-color: transparent;
  background-clip: text;
  animation: gradientShift 4s ease infinite;
}

/* ── Aurora orbs behind the intro hero ──────────────────────────────────── */
@keyframes aurora1 { 0%, 100% { transform: translate(0,0) scale(1); } 50% { transform: translate(-12px,8px) scale(1.15); } }
@keyframes aurora2 { 0%, 100% { transform: translate(0,0) scale(1.05); } 50% { transform: translate(10px,-8px) scale(0.95); } }
@keyframes aurora3 { 0%, 100% { transform: translate(0,0) scale(1); } 50% { transform: translate(0,12px) scale(1.1); } }
.animate-aurora-1 { animation: aurora1 9s ease-in-out infinite; }
.animate-aurora-2 { animation: aurora2 11s ease-in-out infinite; }
.animate-aurora-3 { animation: aurora3 13s ease-in-out infinite; }
</style>
