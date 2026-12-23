// agent-board pop-up page. Talks to server.mjs (/api/...); inside the taskbar app it also talks to its
// host (window.chrome.webview): "shown" when the pop-up opens, and it asks the host to bring a window
// forward or to hide the pop-up. Text from sessions is only ever inserted as text, never as HTML.
//
// Tabs: 작업 (agents by state), 앱 (AI apps running), 자동화 (on / off / run now), 사용량 (limit bars),
// 설정 (the board's notifications and view; with a hub also the rules every AI gets and the wiki settings).
// The strip at the bottom shows each AI's limit use, like Orca's status bar.

const BRAND = {
  claude: { img: 'claude.svg', color: '#D97757' },
  'claude-chat': { img: 'claude.svg', color: '#B4532F' },
  gemini: { img: 'googlegemini.svg', color: '#4285F4' },
  antigravity: { img: 'googlegemini.svg', color: '#34A853' },
  copilot: { img: 'githubcopilot.svg', color: 'var(--fg)' },
  'vscode-copilot': { img: 'githubcopilot.svg', color: '#007ACC' },
  cursor: { img: 'cursor.svg', color: 'var(--fg)' },
  codex: { mark: 'Cx', color: '#10A37F' },
  chatgpt: { mark: 'GPT', color: '#10A37F' },
  opencode: { mark: 'OC', color: 'var(--fg)' },
  opencode2: { mark: 'OC', color: 'var(--fg)' },
  grok: { mark: 'G', color: 'var(--fg)' },
  kiro: { mark: 'K', color: '#7C3AED' },
  amp: { mark: 'A', color: '#F43F5E' },
  kilo: { mark: 'Ki', color: '#F59E0B' },
  orca: { mark: 'O', color: '#0EA5E9' },
  vscode: { mark: 'VS', color: '#007ACC' },
  windsurf: { mark: 'W', color: '#0EA5E9' },
  'ms-copilot': { mark: 'MC', color: '#2563EB' },
  perplexity: { mark: 'P', color: '#20808D' }
}
const APP_BRAND = {
  'claude-desktop': 'claude-chat', 'claude-cli': 'claude', 'claude-ext': 'claude', 'codex-app': 'codex', 'codex-cli': 'codex', chatgpt: 'chatgpt',
  'gemini-cli': 'gemini', 'antigravity-ide': 'antigravity', 'antigravity-cli': 'antigravity', 'copilot-cli': 'copilot', 'opencode-cli': 'opencode',
  'grok-cli': 'grok', 'kilo-cli': 'kilo', 'amp-cli': 'amp', cursor: 'cursor', kiro: 'kiro'
}
/** The strip and the usage tab, in this order; an AI without a readable limit shows "--". */
const STATES = [
  { id: 'working', label: '작업 중', empty: '지금 작업 중인 에이전트가 없어요' },
  { id: 'attention', label: '내 차례', empty: '승인이나 답을 기다리는 에이전트가 없어요' },
  { id: 'idle', label: '쉬는 중', empty: '답을 마치고 열려 있는 세션이 없어요', page: 8 },
  { id: 'closed', label: '닫힘', empty: '이 기간에 끝난 세션이 없어요', page: 10 }
]
const RANGES = [['today', '오늘'], ['1', '1시간'], ['3', '3시간'], ['6', '6시간'], ['12', '12시간'], ['24', '24시간']]
const KINDS = { orca: 'Orca', editor: '에디터', chat: '채팅 앱', cli: '에이전트 CLI' }
const AUTO_KINDS = { orca: ['Orca 자동화 · 봇', 'bot'], task: ['작업 스케줄러', 'clock'], claude: ['Claude 앱 예약 작업', 'bot'], ingest: ['위키 정리', 'book'] }
const TABS = [['work', '작업', 'pulse'], ['inbox', '알림', 'bell'], ['apps', '앱', 'apps'], ['auto', '자동화', 'zap'], ['usage', '사용량', 'gauge'], ['settings', '설정', 'gear']]
/** Room icons for notices (notify.mjs --icon): [icon, colour variable]. AI rooms show the AI's logo. */
const ROOM_ICONS = { auto: ['zap', '--c-auto'], chat: ['chat', '--c-inbox'], news: ['news', '--c-usage'], bot: ['bot', '--c-apps'], alert: ['alert', '--danger'], info: ['bell', '--c-inbox'] }

const host = window.chrome?.webview || null
const tell = (msg) => { try { host?.postMessage(msg) } catch { /* not in the taskbar app */ } }

const $ = (id) => document.getElementById(id)
const main = $('main')
const state = {
  tab: 'work', pc: 'all', data: null, error: '',
  prefs: { notifyAttention: true, notifyDone: true, notifyOtherPcs: true, closedRange: '24', showAuto: true, tab: 'work' },
  tabLoaded: false, open: new Set(), more: {}, busy: new Set(), confirm: '', loading: false, programTasks: new Set(),
  convo: new Map(), drafts: {},
  // 알림: rooms from GET /api/inbox; `room` is the open one; its notices load from /api/inbox/room
  inbox: { rooms: [], unread: 0, loaded: false, error: '' }, room: null, notices: new Map(), leaving: '',
  // the taskbar app's "옆에 고정" window: 알림 above, 작업 below; pinView is another tab shown over both;
  // an open room or `session` (a 작업 session, pc|key) takes the whole window
  pinned: false, pinView: null, session: null,
  fwd: [],         // the views left with back (newest last), for the mouse's forward button
  screens: null,   // from the taskbar app: { current, options: [{ value, label }] }
  toast: null,     // the taskbar app's pop-up settings: { seconds, hold, screen, options: [{ value, label }] }
  settings: null, settingsAt: 0, settingsError: ''   // GET /api/settings, loaded when the 설정 tab opens
}

// ---------- DOM helpers ----------
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    else if (k === 'style') for (const [sk, sv] of Object.entries(v)) node.style.setProperty(sk, sv)
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else node.setAttribute(k, v === true ? '' : v)
  }
  for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) node.append(c instanceof Node ? c : String(c))
  return node
}
const ICONS = {
  refresh: ['M21 12a9 9 0 1 1-2.6-6.4', 'M21 3v6h-6'],
  gear: ['M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z', 'M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z'],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  go: ['M5 12h14', 'M13 6l6 6-6 6'],
  pulse: ['M3 12h4l3-8 4 16 3-8h4'],
  apps: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  zap: ['M13 2L4 14h7l-1 8 9-12h-7z'],
  gauge: ['M12 14l4-4', 'M3.3 19a10 10 0 1 1 17.4 0'],
  bot: ['M12 8V4', 'M8 4h8', 'M5 8h14v10H5z', 'M9 13h.01', 'M15 13h.01'],
  clock: ['M12 7v5l3 2', 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'],
  book: ['M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z', 'M4 19V5'],
  bell: ['M6 8a6 6 0 1 1 12 0c0 7 3 9 3 9H3s3-2 3-9', 'M10.3 21a1.94 1.94 0 0 0 3.4 0'],
  readall: ['M2 12.5l5 5L17.5 7', 'M12 16.5l1 1L23 7.5'],
  pin: ['M12 17v5', 'M9 10.8V4h6v6.8l2.6 3.2H6.4z', 'M8 4h8'],
  back: ['M19 12H5', 'M11 18l-6-6 6-6'],
  chat: ['M21 12a8 8 0 0 1-11.6 7.1L4 20.5l1.4-4.9A8 8 0 1 1 21 12z'],
  news: ['M4 5h12v14H6a2 2 0 0 1-2-2z', 'M16 9h4v8a2 2 0 0 1-4 0', 'M8 9h4', 'M8 13h4'],
  alert: ['M12 9v4', 'M12 17h.01', 'M10.3 3.9L1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z'],
  leave: ['M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4', 'M16 17l5-5-5-5', 'M21 12H9']
}
function svg(name, cls = '') {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  for (const [k, v] of Object.entries({ viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' })) s.setAttribute(k, v)
  if (cls) s.setAttribute('class', cls)
  for (const d of ICONS[name] || []) {
    const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
    p.setAttribute('d', d)
    s.append(p)
  }
  return s
}
function logo(brandId, label = '', size = '') {
  const b = BRAND[brandId] || { mark: (label || brandId || '?').slice(0, 1).toUpperCase(), color: hue(brandId || label) }
  const node = el('span', { class: `logo${b.img ? ' img' : ''}${size ? ` ${size}` : ''}`, 'aria-hidden': 'true', style: { '--b': b.color } })
  if (b.img) node.style.setProperty('--img', `url("./logos/${b.img}")`)
  else node.textContent = b.mark
  return node
}
function hue(s) {
  let h = 0
  for (const ch of String(s)) h = (h * 31 + ch.charCodeAt(0)) % 360
  return `hsl(${h} 55% 45%)`
}

// ---------- formatting ----------
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR
const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime() }
function ago(t) {
  if (!t) return ''
  const d = Date.now() - t
  if (d < 45_000) return '방금'
  if (d < HOUR) return `${Math.round(d / MIN)}분 전`
  if (d < DAY && t >= startOfDay(Date.now())) return `${Math.round(d / HOUR)}시간 전`
  return clock(t)
}
function clock(t) {
  if (!t) return ''
  const d = new Date(t)
  const time = d.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })
  const today = startOfDay(Date.now())
  if (t >= today && t < today + DAY) return time
  if (t >= today - DAY && t < today) return `어제 ${time}`
  if (t >= today + DAY && t < today + 2 * DAY) return `내일 ${time}`
  return `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} ${time}`
}
function until(t) {
  const d = t - Date.now()
  if (d <= 0) return '지남'
  if (d < HOUR) return `${Math.max(1, Math.round(d / MIN))}분 후`
  if (d < DAY) return `${Math.round(d / HOUR)}시간 후`
  return `${Math.round(d / DAY)}일 후`
}
function num(n) {
  if (!n) return '0'
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}
const baseName = (p) => (p ? String(p).replace(/[\\/]+$/, '').split(/[\\/]/).pop() || p : '')
const folderName = (p) => { const b = baseName(p); return /^(user|users)$/i.test(b) || /^[A-Za-z]:$/.test(b) ? '~' : b }
function model(m) {
  if (!m) return ''
  const c = /^claude-([a-z]+)-(\d+)-(\d+)/.exec(m)
  return c ? `${c[1][0].toUpperCase()}${c[1].slice(1)} ${c[2]}.${c[3]}` : m.replace(/^models\//, '')
}

// ---------- data ----------
async function api(method, path, body) {
  const r = await fetch(path, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json', 'X-Agent-Board': '1' } : {}, body: method === 'POST' ? JSON.stringify(body || {}) : undefined })
  const j = await r.json().catch(() => ({}))
  if (!r.ok) throw new Error(j.error || `HTTP ${r.status}`)
  return j
}
const multi = () => (state.data?.pcs?.length || 0) > 1
const pcs = () => (state.data?.pcs || []).filter((p) => state.pc === 'all' || p.pc === state.pc)
function agentRows() {
  const r = state.prefs.closedRange
  const since = r === 'today' ? startOfDay(Date.now()) : Date.now() - Number(r || 24) * HOUR
  const out = []
  for (const p of pcs()) for (const a of p.agents) {
    if (a.auto && !state.prefs.showAuto) continue
    if (a.state === 'closed' && a.updatedAt < since) continue
    out.push({ ...a, pc: p.pc, local: !!p.local, stale: !!p.stale })
  }
  return out
}

async function sync(fresh = false) {
  if (state.loading && !fresh) return
  state.loading = true
  paintRefresh()
  try {
    const inbox = loadInbox()
    state.data = await api(fresh ? 'POST' : 'GET', fresh ? '/api/refresh' : '/api/live', fresh ? {} : undefined)
    await inbox
    state.error = ''
    if (!state.tabLoaded) {
      state.prefs = { ...state.prefs, ...(await api('GET', '/api/prefs')) }
      state.tabLoaded = true
      if (TABS.some(([id]) => id === state.prefs.tab)) state.tab = state.prefs.tab
      if (state.tab === 'settings') void loadSettings()
    }
    if (state.pc !== 'all' && !state.data.pcs.some((p) => p.pc === state.pc)) state.pc = 'all'
  } catch (err) {
    state.error = err?.message || String(err)
  } finally {
    state.loading = false
  }
  render()
}

/** The 알림 rooms; the open room's notices again when it got a new one. */
async function loadInbox() {
  try {
    const r = await api('GET', '/api/inbox')
    state.inbox = { rooms: r.rooms || [], unread: r.unread || 0, loaded: true, error: '' }
  } catch (err) {
    state.inbox = { ...state.inbox, loaded: true, error: err?.message || String(err) }
  }
  const open = state.room && state.inbox.rooms.find((x) => x.id === state.room)
  const n = state.room && state.notices.get(state.room)
  if (open && (!n || n.lastAt !== open.lastAt)) void loadNotices(state.room)
}
async function loadNotices(id) {
  const cur = state.notices.get(id) || { list: null, error: '', lastAt: 0 }
  if (cur.loading) return
  cur.loading = true
  state.notices.set(id, cur)
  try {
    const r = await api('GET', `/api/inbox/room?id=${encodeURIComponent(id)}`)
    cur.list = r.notices || []
    cur.error = ''
    cur.lastAt = cur.list.length ? cur.list[cur.list.length - 1].at : 0
  } catch (err) { cur.list = cur.list || []; cur.error = err?.message || String(err) } finally { cur.loading = false }
  render()
}

let toastTimer = null
function toast(message, ok = true) {
  const t = $('toast')
  t.textContent = message
  t.className = `toast${ok ? '' : ' err'}`
  t.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { t.hidden = true }, ok ? 3000 : 6000)
}

async function act(busyKey, fn) {
  if (state.busy.has(busyKey)) return
  state.busy.add(busyKey)
  render()
  try {
    const r = await fn()
    if (r?.message) toast(r.message, r.ok !== false)
    return r
  } catch (err) {
    toast(err?.message || String(err), false)
  } finally {
    state.busy.delete(busyKey)
    render()
  }
}
/** Go to a session or an app: the server moves Orca, names the window, or opens the app; the taskbar app
 *  raises that window behind the pop-up, which stays open. "hold" starts the jump: it names the app that may
 *  take focus meanwhile (Orca does when asked to show a pane), and lets an app being opened bring its window up. */
const orcaPid = () => (state.data?.pcs || []).find((p) => p.local)?.apps.find((x) => x.id === 'orca')?.focusPid || 0
async function go(kind, body, expectPid = 0) {
  tell({ type: 'hold', pid: expectPid })
  let r
  try {
    r = await api('POST', kind === 'app' ? '/api/focus-app' : '/api/focus', { ...body, bring: !host })
  } finally {
    tell({ type: 'focus', pid: r?.ok && r.pid ? r.pid : 0 })
  }
  return r
}
async function savePrefs(next) {
  state.prefs = { ...state.prefs, ...next }
  render()
  try { state.prefs = { ...state.prefs, ...(await api('POST', '/api/prefs', { prefs: next })) } } catch { /* kept for now */ }
}

// ---------- header ----------
function paintRefresh() {
  const b = $('refresh')
  b.replaceChildren(svg('refresh'))
  b.classList.toggle('spin', state.loading)
}
function renderHeader() {
  const rows = (state.data?.pcs || []).filter((p) => p.local || !p.stale).flatMap((p) => p.agents).filter((a) => !a.auto)
  const w = rows.filter((a) => a.state === 'working').length
  const at = rows.filter((a) => a.state === 'attention').length
  $('pills').replaceChildren(...(state.data ? [
    at ? el('span', { class: 'pill attention' }, `내 차례 ${at}`) : null,
    w ? el('span', { class: 'pill working' }, `작업 중 ${w}`) : null,
    !at && !w ? el('span', { class: 'pill calm' }, '모두 쉬는 중') : null
  ].filter(Boolean) : []))

  const chips = $('pcs')
  chips.hidden = !multi()
  if (multi()) {
    const chip = (id, text, extra) => el('button', { class: `chip${state.pc === id ? ' on' : ''}`, onclick: () => { state.pc = id; render() } }, text, extra || null)
    chips.replaceChildren(chip('all', '모든 PC'), ...state.data.pcs.map((p) => chip(p.pc, p.local ? `${p.pc} (이 PC)` : p.pc,
      p.local ? null : p.offline ? el('span', { class: 'warn' }, ` · ${ago(p.at)} 이후 소식 없음`) : p.stale ? el('span', { class: 'warn' }, ` · ${ago(p.at)}`) : null)))
  }

  const all = agentRows()
  const counts = {
    work: all.filter((a) => a.state === 'working' || a.state === 'attention').length,
    att: all.filter((a) => a.state === 'attention').length,
    apps: pcs().reduce((n, p) => n + p.apps.filter((a) => a.running !== false).length, 0),
    auto: pcs().reduce((n, p) => n + (p.automations?.items || []).filter((a) => a.enabled && a.group !== 'program').length, 0)
  }
  const unread = state.inbox.unread
  $('tabs').hidden = state.pinned
  $('tabs').replaceChildren(...TABS.map(([id, label, icon]) => {
    const n = id === 'work' ? (counts.att || counts.work) : id === 'inbox' ? (unread || undefined) : id === 'apps' ? counts.apps : id === 'auto' ? counts.auto : undefined
    return el('button', {
      class: `tab${state.tab === id ? ' on' : ''}`, 'data-tab': id, role: 'tab', 'aria-selected': String(state.tab === id),
      onclick: () => { if (id === 'inbox' && state.tab === 'inbox') state.room = null; state.tab = id; state.fwd = []; main.scrollTop = 0; if (id === 'settings') void loadSettings(); void savePrefs({ tab: id }) }
    }, svg(icon), label, n !== undefined && (state.data || id === 'inbox') ? el('span', { class: `n${id === 'work' && counts.att ? ' att' : ''}${id === 'inbox' ? ' unread' : ''}` }, n > 99 ? '99+' : String(n)) : null)
  }))

  $('readall').disabled = !unread || state.busy.has('readall')

  // the pin, and in the pinned window the other tabs as small buttons (they open over both panes)
  const pin = $('pin')
  pin.hidden = !host
  pin.classList.toggle('on', state.pinned)
  pin.title = state.pinned ? '고정 풀기 (현황판으로 돌아가기)' : '옆에 고정 (항상 위에 떠 있는 긴 창)'
  pin.setAttribute('aria-pressed', String(state.pinned))
  pin.replaceChildren(svg('pin'))
  $('close').title = state.pinned ? '작업 표시줄로 내리기 (고정은 그대로)' : '닫기 (Esc)'
  const back = $('back')
  back.hidden = !(state.pinned && state.pinView)
  back.replaceChildren(svg('back'))
  $('title').textContent = state.pinned && state.pinView ? TABS.find(([id]) => id === state.pinView)?.[1] || '에이전트 현황' : '에이전트 현황'
  const mini = $('minitabs')
  mini.hidden = !state.pinned
  if (state.pinned) {
    mini.replaceChildren(...TABS.filter(([id]) => id !== 'work' && id !== 'inbox').map(([id, label, icon]) => el('button', {
      class: `icon-btn sm${state.pinView === id ? ' on' : ''}`, 'data-tab': id, title: label, 'aria-label': label,
      onclick: () => { if (state.pinView === id) return goBack(); state.pinView = id; state.fwd = []; main.scrollTop = 0; if (id === 'settings') void loadSettings(); render() }
    }, svg(icon))))
  }
}

// ---------- 작업 ----------
const metaOf = (a) => [a.label, model(a.model), a.sourceLabel, a.workspace || folderName(a.cwd), multi() ? a.pc : ''].filter(Boolean).join(' · ')
const dl = (k, v) => [el('dt', {}, k), el('dd', {}, v)]
// A session's row; clicked, the pop-up opens it in place and the pinned window over the whole window
// (`full`: that view, the row under a back button, for an Orca session laid out like a chat).
function agentRow(a, full = false) {
  const id = `${a.pc}|${a.key}`
  const open = full || (!state.pinned && state.open.has(id))
  const canGo = a.local && !a.auto
  const goTitle = a.orca ? 'Orca에서 이 세션으로 이동' : a.source === 'editor' && a.agent === 'claude' ? '원래 앱에서 이 대화 열기' : a.state === 'closed' ? '원래 앱에서 다시 열기' : '원래 앱 창을 앞으로'
  const goNow = (e) => { e.stopPropagation(); act(`go:${id}`, () => go('row', { pc: a.pc, key: a.key }, a.orca ? orcaPid() : a.hostPid || 0)) }
  const row = el('div', full ? { class: `row${a.state === 'closed' ? ' dim' : ''}` } : {
    class: `row${open ? ' open' : ''}${a.state === 'closed' ? ' dim' : ''}`, tabindex: '0', role: 'button', 'aria-expanded': String(open),
    onclick: () => {
      if (state.pinned) return openSession(a)
      if (open) state.open.delete(id)
      else { state.open.add(id); readTurnNotices(a) }
      render()
    },
    onkeydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && e.target === e.currentTarget) { e.preventDefault(); e.currentTarget.click() } }
  },
  logo(a.agent, a.label),
  el('div', { class: 'body' },
    el('div', { class: 'title' }, a.title),
    el('div', { class: 'meta' }, metaOf(a)),
    a.state === 'attention' ? el('span', { class: 'tag att' }, a.hint || '내 차례') : a.hint ? el('span', { class: 'tag' }, a.hint) : null,
    a.auto ? el('span', { class: 'tag auto' }, '자동') : null),
  el('div', { class: 'side' },
    el('span', { class: 'when', title: clock(a.updatedAt) }, ago(a.updatedAt)),
    canGo ? el('button', { class: 'go-btn', title: goTitle, 'aria-label': goTitle, onclick: goNow, disabled: state.busy.has(`go:${id}`) }, svg('go')) : null))
  if (!open) return [row]
  const t = a.tokens
  const chat = a.orca && a.local ? chatBox(a) : null
  const lead = [
    chat || (a.lastText ? el('p', { class: 'last' }, a.lastText) : null),
    !a.orca && a.local && !a.auto ? el('div', { class: 'chat-note' }, 'Orca 밖 세션이라 메시지는 그 앱에서 보내야 해요. → 를 누르면 원래 앱이 열려요.') : null]
  const info = [
    el('dl', {},
      ...dl('상태', `${STATES.find((s) => s.id === a.state)?.label || a.state}${a.exact ? '' : ' (기록 활동으로 추정)'}${a.hint ? ` · ${a.hint}` : ''}`),
      ...dl('모델', a.model || '기록 없음'),
      ...dl('계정', a.account || '알 수 없음'),
      ...dl('시작 위치', `${a.sourceLabel}${multi() ? ` · ${a.pc}` : ''}`),
      ...dl('작업 폴더', a.cwd || '알 수 없음'),
      ...(t ? dl('토큰', `입력 ${num(t.input)} · 출력 ${num(t.output)} · 캐시 ${num(t.cacheRead + t.cacheWrite)}`) : []),
      ...(a.startedAt ? dl('시작', clock(a.startedAt)) : []),
      ...dl('마지막 활동', clock(a.updatedAt)),
      ...(a.sessionId ? dl('세션 ID', a.sessionId) : [])),
    el('div', { class: 'actions' },
      canGo ? el('button', { class: 'btn primary', onclick: goNow, disabled: state.busy.has(`go:${id}`) }, a.orca ? 'Orca에서 열기' : a.state === 'closed' ? '원래 앱에서 다시 열기' : '원래 앱 창 앞으로') : null,
      !a.local ? el('span', { class: 'meta' }, '다른 PC의 세션은 그 PC에서 열 수 있어요') : null)]
  if (!full) return [row, el('div', { class: 'detail' }, ...lead, ...info)]
  const head = el('div', { class: 'session-h' }, el('button', { class: 'icon-btn sm', title: '목록으로', 'aria-label': '목록으로', onclick: goBack }, svg('back')), row)
  // an Orca session: details on top, the conversation filling the middle, the input at the bottom
  if (chat) return [el('div', { class: 'session', 'data-scroll': `session:${id}` }, head, el('div', { class: 'detail' }, ...info), chat)]
  return [el('div', { class: 'session', 'data-scroll': `session:${id}` }, head, el('div', { class: 'detail' }, ...lead, ...info))]
}
/** The pinned window: a 작업 session over the whole window (back returns to 알림 and 작업). */
function openSession(a) {
  state.session = `${a.pc}|${a.key}`
  state.fwd = []
  readTurnNotices(a)
  render()
}
function renderSession(id) {
  const a = agentRows().find((x) => `${x.pc}|${x.key}` === id)
  if (a) return agentRow(a, true)
  return [el('div', { class: 'session' }, el('div', { class: 'session-h' },
    el('button', { class: 'icon-btn sm', title: '목록으로', 'aria-label': '목록으로', onclick: goBack }, svg('back')),
    el('div', { class: 'note' }, '이 세션은 지금 작업 목록에 없어요 (닫힌 지 오래됐거나 보는 범위 밖이에요).')))]
}
/** A session waiting for you is answered under 작업 (its room is out of the 알림 list meanwhile):
 *  opening it there reads that room's notices. */
function readTurnNotices(a) {
  if (a.state !== 'attention') return
  const r = state.inbox.rooms.find((x) => x.ai && x.meta?.pc === a.pc && x.meta?.key === a.key)
  if (r) markReadSoon(r.id)
}
// ---------- talking to an Orca agent from here ----------
// The expanded row shows the latest messages (orca agent read) and an input. 보내기 queues behind a
// running turn; 끼어들기 steers it now. While a row is open its conversation refreshes every 3 s.
function chatBox(a) {
  const c = state.convo.get(a.key) || { entries: null, error: '' }
  if (!state.convo.has(a.key)) { state.convo.set(a.key, c); void loadConvo(a.key) }
  const k = `send:${a.key}`
  const send = (now) => {
    const text = (state.drafts[a.key] || '').trim()
    if (!text) return
    act(k, async () => {
      const r = await api('POST', '/api/send', { pc: a.pc, key: a.key, text, now })
      if (r.ok) { const cur = (state.drafts[a.key] || '').trimStart(); state.drafts[a.key] = cur.startsWith(text) ? cur.slice(text.length).trimStart() : cur; setTimeout(() => loadConvo(a.key), 800) }
      return r
    })
  }
  const list = el('div', { class: 'chat-list', 'data-chat': a.key },
    c.entries === null ? el('div', { class: 'chat-empty' }, '대화를 불러오는 중…')
      : c.entries.length ? c.entries.map((m) => el('div', { class: `bubble ${m.role}` }, m.text))
        : el('div', { class: 'chat-empty' }, c.error ? `대화를 읽지 못했어요: ${c.error}` : '아직 주고받은 메시지가 없어요'))
  const box = el('textarea', {
    class: 'chat-input', rows: '2', placeholder: a.orca.kind === 'chat' ? '메시지 보내기 (Enter 보내기, Shift+Enter 줄바꿈)' : '터미널에 입력해 보내기 (Enter)', 'data-input': a.key,
    oninput: (e) => { state.drafts[a.key] = e.target.value },
    onkeydown: (e) => { if (e.key !== 'Escape') e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(false) } },
    onclick: (e) => e.stopPropagation()
  })
  box.value = state.drafts[a.key] || ''
  return el('div', { class: 'chat', onclick: (e) => e.stopPropagation() }, list,
    el('div', { class: 'chat-send' }, box,
      el('div', { class: 'chat-btns' },
        el('button', { class: 'btn primary', disabled: state.busy.has(k), title: '지금 하는 일이 끝나면 읽어요', onclick: () => send(false) }, '보내기'),
        el('button', { class: 'btn', disabled: state.busy.has(k) || a.state !== 'working', title: '지금 하는 일에 바로 반영돼요 (작업 중일 때만)', onclick: () => send(true) }, '끼어들기'))))
}
async function loadConvo(key) {
  const c = state.convo.get(key) || { entries: null, error: '' }
  if (c.loading) return   // a slow read still running: no second one on top of it
  c.loading = true
  state.convo.set(key, c)
  const before = JSON.stringify([c.entries, c.error])
  try { const r = await api('GET', `/api/conversation?key=${encodeURIComponent(key)}`); c.entries = r.entries || []; c.error = r.ok === false ? r.error : '' } catch (err) { c.entries = c.entries || []; c.error = err.message } finally { c.loading = false }
  if (JSON.stringify([c.entries, c.error]) !== before) render()
}
setInterval(() => {
  if (state.hidden || document.visibilityState !== 'visible') return
  for (const id of state.pinned ? [state.session].filter(Boolean) : state.open) {
    const [pc, ...rest] = id.split('|'); const key = rest.join('|')
    const p = (state.data?.pcs || []).find((x) => x.pc === pc && x.local)
    if (p?.agents.some((a) => a.key === key && a.orca)) void loadConvo(key)
  }
  // an open AI room shows that session's latest messages
  const showsInbox = state.pinned ? !state.pinView : state.tab === 'inbox'
  if (showsInbox && state.room?.startsWith('ai:')) {
    const row = liveRowOf(state.inbox.rooms.find((x) => x.id === state.room))
    if (row?.local) void loadConvo(row.key)
  }
}, 3000)

function renderWork() {
  const rows = agentRows()
  return STATES.map((s) => {
    const list = rows.filter((a) => a.state === s.id)
    const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, el('span', { class: `dot ${s.id}` }), s.label, el('span', { class: 'count' }, String(list.length)), el('span', { class: 'grow' }),
      s.id === 'closed' ? el('select', { 'aria-label': '닫힌 세션 기간', onchange: (e) => { e.target.blur(); void savePrefs({ closedRange: e.target.value }) }, onclick: (e) => e.stopPropagation() },
        ...RANGES.map(([v, t]) => el('option', { value: v, selected: state.prefs.closedRange === v }, t))) : null))
    if (!list.length) sec.append(el('div', { class: 'empty' }, s.empty))
    const limit = s.page && !state.more[s.id] ? s.page : Infinity
    for (const a of list.slice(0, limit)) sec.append(...agentRow(a))
    if (list.length > limit) sec.append(el('button', { class: 'more', onclick: () => { state.more[s.id] = true; render() } }, `${list.length - limit}개 더 보기`))
    return sec
  })
}

// ---------- 알림 ----------
// Rooms like a chat app's: one per AI session that told you something, the 자동화 room, and whatever scripts
// post (notify.mjs), by their last notice. A session waiting for you is answered under 작업: its room leaves
// this list until its turn is over. Inside a room the
// notices run top to bottom, newest last; an AI room also shows the session's latest messages as bubbles
// and, for an Orca session, an input to answer it.
const DAYS = ['일', '월', '화', '수', '목', '금', '토']
const dayLabel = (t) => { const d = new Date(t); return `${d.getMonth() + 1}월 ${d.getDate()}일 (${DAYS[d.getDay()]})` }
const hhmm = (t) => new Date(t).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false })
function liveRowOf(room) {
  const m = room?.meta
  if (!m) return null
  const p = (state.data?.pcs || []).find((x) => x.pc === m.pc)
  const a = p?.agents.find((x) => x.key === m.key)
  return a ? { ...a, pc: p.pc, local: !!p.local, stale: !!p.stale } : null
}
function roomIcon(room) {
  if (room.ai) {
    const row = liveRowOf(room)
    const node = el('span', { class: 'room-ico ai' }, logo(room.meta?.agent, room.meta?.label))
    if (row && (row.state === 'attention' || row.state === 'working')) node.append(el('span', { class: `dot ${row.state}` }))
    return node
  }
  const [icon, color] = ROOM_ICONS[room.icon] || ROOM_ICONS.info
  return el('span', { class: 'room-ico', style: { '--b': `var(${color})` } }, svg(icon))
}
const firstLine = (s) => String(s || '').split('\n').map((l) => l.replace(/\*\*/g, '').trim()).find(Boolean) || ''
function openUrl(url) {
  if (!/^https?:\/\//i.test(url)) return
  if (host) tell({ type: 'url', url })
  else window.open(url, '_blank', 'noopener')
}
/** A little Markdown: **bold**, "- "/"• " items, "> " quotes, headings, links. Built as nodes, never as HTML. */
function inline(text) {
  const out = []
  const re = /(\*\*[^*]+\*\*|https?:\/\/[^\s<>()"']+[^\s<>()"'.,;:!?)\]]|`[^`]+`)/g
  let last = 0, m
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index))
    const t = m[0]
    if (t.startsWith('**')) out.push(el('strong', {}, t.slice(2, -2)))
    else if (t.startsWith('`')) out.push(el('code', {}, t.slice(1, -1)))
    else out.push(el('a', { href: t, title: t, onclick: (e) => { e.preventDefault(); e.stopPropagation(); openUrl(t) } }, t.length > 60 ? `${t.slice(0, 57)}…` : t))
    last = m.index + t.length
  }
  if (last < text.length) out.push(text.slice(last))
  return out
}
function mdLite(text) {
  const out = []
  for (const raw of String(text || '').split('\n')) {
    const line = raw.replace(/\s+$/, '')
    if (!line.trim()) { out.push(el('div', { class: 'md-gap' })); continue }
    let m
    if ((m = /^#{1,4}\s+(.*)$/.exec(line)) || (m = /^\*\*([^*]+)\*\*$/.exec(line.trim()))) out.push(el('div', { class: 'md-h' }, inline(m[1])))
    else if ((m = /^\s*>\s?(.*)$/.exec(line))) out.push(el('div', { class: 'md-q' }, inline(m[1])))
    else if ((m = /^(\s*)[-•*]\s+(.*)$/.exec(line))) out.push(el('div', { class: `md-li${m[1].length >= 2 ? ' sub' : ''}` }, inline(m[2])))
    else if ((m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line))) out.push(el('div', { class: 'md-li num', 'data-n': m[1] }, inline(m[2])))
    else out.push(el('div', { class: 'md-p' }, inline(line)))
  }
  while (out.length && out[out.length - 1].className === 'md-gap') out.pop()
  return out
}

function openRoom(id) {
  state.room = id
  state.fwd = []
  if (!state.notices.has(id)) void loadNotices(id)
  markReadSoon(id)
  render()
}
/** Opening a room (or a notice arriving while it is open and shown) marks it read. */
function markReadSoon(id) {
  const r = state.inbox.rooms.find((x) => x.id === id)
  if (!r || !r.unread || state.hidden) return
  state.inbox.unread = Math.max(0, state.inbox.unread - r.unread)
  r.unread = 0
  api('POST', '/api/inbox/read', { room: id }).catch(() => {})
}

function roomRow(r) {
  // the last notice's title, then the first line of its text (an AI room: its last reply)
  const preview = [r.last.title, firstLine(r.last.text)].filter(Boolean).join(' · ')
  return el('div', {
    class: `room-row${r.unread ? ' fresh' : ''}`, role: 'button', tabindex: '0', title: r.title,
    onclick: () => openRoom(r.id),
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRoom(r.id) } }
  },
  roomIcon(r),
  el('div', { class: 'body' },
    el('div', { class: 'title' }, r.title, r.ai && multi() && r.meta?.pc ? el('span', { class: 'pc' }, r.meta.pc) : null),
    el('div', { class: 'meta' }, preview)),
  el('div', { class: 'side' },
    el('span', { class: 'when', title: clock(r.lastAt) }, ago(r.lastAt)),
    r.unread ? el('span', { class: 'badge' }, r.unread > 99 ? '99+' : String(r.unread)) : null))
}
function renderRoomList() {
  const ib = state.inbox
  if (!ib.loaded) return [el('div', { class: 'note' }, '불러오는 중…')]
  const out = []
  if (ib.error) out.push(el('div', { class: 'note err' }, `알림을 불러오지 못했어요: ${ib.error}`))
  // a session waiting for you is answered under 작업, not here
  const list = ib.rooms.filter((r) => (!r.ai || state.pc === 'all' || r.meta?.pc === state.pc) && !(r.ai && liveRowOf(r)?.state === 'attention'))
  if (!list.length) {
    out.push(el('div', { class: 'note' }, 'AI가 일을 끝내거나 승인을 기다리면, 또는 자동화가 글을 올리면 여기에 방이 생겨요.'))
    return out
  }
  out.push(el('section', { class: 'sec rooms' }, el('div', { class: 'sec-h' }, svg('bell', 'kind-ico'), '알림', el('span', { class: 'count' }, String(list.length))), ...list.map(roomRow)))
  return out
}

/** One notice as a chat line: a card for summaries and reports, a centred line for AI state changes. */
function noticeNode(n, ai) {
  if (ai) {
    return el('div', { class: `sys-line ${n.kind}`, title: n.text ? firstLine(n.text) : '' }, el('span', {}, `${n.title} · ${hhmm(n.at)}`))
  }
  return el('div', { class: `card-msg${n.kind === 'fail' ? ' fail' : ''}` },
    n.title ? el('div', { class: 'cm-title' }, inline(n.title)) : null,
    n.text ? el('div', { class: 'cm-body' }, mdLite(n.text)) : null,
    el('div', { class: 'cm-when' }, hhmm(n.at)))
}
function withDays(items) {
  const out = []
  let day = ''
  for (const it of items) {
    const d = it.at ? new Date(it.at).toDateString() : day
    if (it.at && d !== day) { day = d; out.push(el('div', { class: 'day-sep' }, el('span', {}, dayLabel(it.at)))) }
    out.push(it.node)
  }
  return out
}
function renderRoom(id) {
  const r = state.inbox.rooms.find((x) => x.id === id)
  const n = state.notices.get(id)
  const notices = n?.list || []
  const title = r?.title || notices[notices.length - 1]?.roomTitle || id
  const ai = r ? r.ai : id.startsWith('ai:')
  const row = ai ? liveRowOf(r || { meta: notices.find((x) => x.meta)?.meta }) : null
  const leaveKey = `leave:${id}`
  const goKey = row ? `go:${row.pc}|${row.key}` : ''
  const canGo = row && row.local && !row.auto
  const goNow = () => act(goKey, () => go('row', { pc: row.pc, key: row.key }, row.orca ? orcaPid() : row.hostPid || 0))
  const sub = ai ? [row ? STATES.find((s) => s.id === row.state)?.label : '세션 목록에 없음', row?.sourceLabel || r?.meta?.source, multi() ? r?.meta?.pc : ''].filter(Boolean).join(' · ') : `알림 ${r?.count ?? notices.length}개`
  const head = el('div', { class: 'room-h' },
    el('button', { class: 'icon-btn sm', title: '방 목록으로', 'aria-label': '방 목록으로', onclick: goBack }, svg('back')),
    r ? roomIcon(r) : null,
    el('div', { class: 'body' }, el('div', { class: 'title' }, title), el('div', { class: 'meta' }, sub)),
    canGo ? el('button', { class: 'go-btn sm', title: row.orca ? 'Orca에서 이 세션으로 이동' : '원래 앱에서 열기', 'aria-label': '원래 앱에서 열기', onclick: goNow, disabled: state.busy.has(goKey) }, svg('go')) : null,
    el('button', {
      class: `icon-btn sm${state.leaving === id ? ' warn' : ''}`, title: state.leaving === id ? '한 번 더 누르면 나가요 (기록은 남아요)' : '나가기 (목록에서 빼기, 기록은 남아요)', 'aria-label': '나가기', disabled: state.busy.has(leaveKey),
      onclick: () => {
        if (state.leaving !== id) { state.leaving = id; render(); setTimeout(() => { if (state.leaving === id) { state.leaving = ''; render() } }, 4000); return }
        state.leaving = ''
        act(leaveKey, async () => { const res = await api('POST', '/api/inbox/leave', { room: id }); state.room = null; state.fwd = []; await loadInbox(); return res })
      }
    }, svg('leave')))

  // the timeline: notices, and for an AI room the session's latest messages
  let items = notices.map((x) => ({ at: x.at, node: noticeNode(x, ai) }))
  let footer = null
  if (ai && row && row.local) {
    const c = state.convo.get(row.key)
    if (!c) { state.convo.set(row.key, { entries: null, error: '' }); void loadConvo(row.key) }
    const entries = c?.entries || []
    const bubbles = entries.map((m) => ({ at: m.at || 0, node: el('div', { class: `bubble ${m.role}` }, m.text) }))
    if (bubbles.length && bubbles.every((b) => b.at)) items = [...items, ...bubbles].sort((x, y) => x.at - y.at)
    else if (bubbles.length) {
      // no times on the messages (Orca): earlier notices, the conversation, then the latest notice
      const lastN = items.length ? items[items.length - 1] : null
      items = [...items.slice(0, -1), ...bubbles.map((b) => ({ at: 0, node: b.node })), ...(lastN ? [lastN] : [])]
    }
    if (c?.error) items.push({ at: 0, node: el('div', { class: 'chat-empty' }, `대화를 읽지 못했어요: ${c.error}`) })
    if (row.orca) footer = roomInput(row)
    else if (!row.auto) footer = el('div', { class: 'room-foot note-foot' }, 'Orca 밖 세션이라 메시지는 그 앱에서 보내야 해요.', canGo ? el('button', { class: 'btn primary', onclick: goNow, disabled: state.busy.has(goKey) }, '원래 앱으로 열기') : null)
  } else if (ai && !row) {
    footer = el('div', { class: 'room-foot note-foot' }, '이 세션은 지금 현황판 목록에 없어요 (닫힌 지 오래됐거나 다른 PC 세션).')
  } else if (ai && row && !row.local) {
    footer = el('div', { class: 'room-foot note-foot' }, `${row.pc}의 세션이라 그 PC에서 열 수 있어요.`)
  }
  const list = el('div', { class: 'room-list', 'data-scroll': `room:${id}`, 'data-stick': '1' },
    n?.list === null || !n ? el('div', { class: 'chat-empty' }, '불러오는 중…') : null,
    n?.error ? el('div', { class: 'note err' }, n.error) : null,
    ...withDays(items))
  if (r?.unread && !state.hidden) markReadSoon(id)
  return [el('div', { class: 'room' }, head, list, footer)]
}
/** The input at the bottom of an Orca session's room (the same sending as 작업's expanded row). */
function roomInput(a) {
  const k = `send:${a.key}`
  const send = (now) => {
    const text = (state.drafts[a.key] || '').trim()
    if (!text) return
    act(k, async () => {
      const r = await api('POST', '/api/send', { pc: a.pc, key: a.key, text, now })
      if (r.ok) { const cur = (state.drafts[a.key] || '').trimStart(); state.drafts[a.key] = cur.startsWith(text) ? cur.slice(text.length).trimStart() : cur; setTimeout(() => loadConvo(a.key), 800) }
      return r
    })
  }
  const box = el('textarea', {
    class: 'chat-input', rows: '1', placeholder: a.orca.kind === 'chat' ? '메시지 (Enter 보내기, Shift+Enter 줄바꿈)' : '터미널에 입력해 보내기 (Enter)', 'data-input': a.key,
    oninput: (e) => { state.drafts[a.key] = e.target.value },
    onkeydown: (e) => { if (e.key !== 'Escape') e.stopPropagation(); if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(false) } }
  })
  box.value = state.drafts[a.key] || ''
  return el('div', { class: 'room-foot' }, box,
    el('div', { class: 'chat-btns' },
      el('button', { class: 'btn primary', disabled: state.busy.has(k), title: '지금 하는 일이 끝나면 읽어요', onclick: () => send(false) }, '보내기'),
      a.state === 'working' ? el('button', { class: 'btn', disabled: state.busy.has(k), title: '지금 하는 일에 바로 반영돼요', onclick: () => send(true) }, '끼어들기') : null))
}
function renderInbox() {
  if (state.room) return renderRoom(state.room)
  return renderRoomList()
}

// ---------- 앱 ----------
function renderApps() {
  const out = []
  for (const p of pcs()) {
    if (multi()) out.push(el('div', { class: 'pc-h' }, p.local ? `${p.pc} (이 PC)` : `${p.pc} · ${ago(p.at)} 기준`))
    if (!p.apps.length) { out.push(el('div', { class: 'note' }, '찾은 AI 앱이 없어요')); continue }
    for (const kind of Object.keys(KINDS)) {
      // running first, then the installed ones that are off
      const list = p.apps.filter((a) => a.kind === kind).sort((x, y) => (y.running !== false) - (x.running !== false) || x.label.localeCompare(y.label))
      if (!list.length) continue
      const on = list.filter((a) => a.running !== false).length
      const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, svg('apps', 'kind-ico'), KINDS[kind], el('span', { class: 'count' }, `${on}/${list.length} 켜짐`)))
      for (const a of list) {
        const running = a.running !== false
        const meta = !running ? ['꺼져 있음']
          : a.kind === 'cli' ? [`실행 ${a.instances}개`, a.active ? `열린 세션 ${a.active}` : '']
            : [a.background ? '창 없이 실행 중' : `창 ${a.instances}개`, a.active ? `열린 세션 ${a.active}` : '', a.started ? `${clock(a.started)}부터` : '']
        const k = `app:${p.pc}|${a.id}`
        const button = !p.local ? null
          : running && a.focusPid ? el('button', { class: 'btn', disabled: state.busy.has(k), onclick: () => act(k, () => go('app', { pc: p.pc, appId: a.id }, a.focusPid)) }, '앞으로')
            : !running && a.launchable ? el('button', { class: 'btn primary', disabled: state.busy.has(k), title: a.kind === 'cli' ? '자기 터미널 창으로 열어요' : '이 앱을 켜요', onclick: () => act(k, async () => { const r = await go('app', { pc: p.pc, appId: a.id }); setTimeout(() => sync(true), 2500); return r }) }, '열기')
              : null
        sec.append(el('div', { class: `app-row${running ? '' : ' off'}` },
          el('span', { class: 'frame' }, logo(APP_BRAND[a.id] || a.id, a.label)),
          el('div', {}, el('div', { class: 'name' }, a.label, el('span', { class: `tag ${running ? 'ok' : ''}` }, running ? '실행 중' : '꺼짐')), el('div', { class: 'meta' }, meta.filter(Boolean).join(' · '))),
          button))
      }
      out.push(sec)
    }
  }
  return out
}

// ---------- 자동화 ----------
const OPS = { enable: '켜기', disable: '끄기', run: '지금 실행' }
const resultText = (r) => /^(ok|completed|success)$/i.test(r) ? '성공' : /^(failed|error)$/i.test(r) ? '실패' : /^(skipped|cancel)/i.test(r) ? '건너뜀' : r
function autoRow(p, a) {
  const pending = (state.data?.pending || []).filter((r) => r.pc === p.pc && r.kind === a.kind && r.automationId === a.id)
  const dot = a.running ? 'run' : !a.enabled ? 'off' : a.lastResult && !/^(ok|completed|success)/i.test(a.lastResult) ? 'bad' : 'on'
  const status = a.running ? '실행 중' : a.enabled ? '켜짐' : '꺼짐'
  const meta = [a.schedule, a.enabled && a.nextRunAt ? `다음 ${clock(a.nextRunAt)}` : '', a.lastRunAt ? `마지막 ${clock(a.lastRunAt)}${a.lastResult ? ` (${resultText(a.lastResult)})` : ''}` : '실행 기록 없음'].filter(Boolean).join(' · ')
  const button = (op) => {
    const k = `auto:${p.pc}|${a.key}|${op}`
    const confirming = state.confirm === k
    return el('button', {
      class: `btn${confirming ? ' warn' : ''}`, disabled: state.busy.has(k),
      onclick: () => {
        if (op !== 'enable' && !confirming) { state.confirm = k; render(); setTimeout(() => { if (state.confirm === k) { state.confirm = ''; render() } }, 4000); return }
        state.confirm = ''
        act(k, async () => { const r = await api('POST', '/api/automation', { pc: p.pc, kind: a.kind, id: a.id, op }); void sync(true); return r })
      }
    }, confirming ? `${OPS[op]}할까요? 한 번 더` : OPS[op])
  }
  return el('div', { class: 'auto-row' },
    el('span', { class: 'frame', title: status }, svg(AUTO_KINDS[a.kind]?.[1] || 'zap'), el('span', { class: `dot ${dot}` })),
    el('div', {},
      el('div', { class: 'name' }, a.name, el('span', { class: `tag ${a.running ? 'work' : a.enabled ? 'ok' : ''}` }, status)),
      a.detail ? el('div', { class: 'meta' }, a.detail) : null,
      el('div', { class: 'meta' }, meta),
      a.lastOutput ? el('div', { class: 'out', title: a.lastOutput }, `“${a.lastOutput}”`) : null,
      el('div', { class: 'actions' },
        a.ops.includes(a.enabled ? 'disable' : 'enable') ? button(a.enabled ? 'disable' : 'enable') : null,
        a.ops.includes('run') && !a.running ? button('run') : null,
        a.openApp ? el('button', { class: 'btn', disabled: state.busy.has(`open:${p.pc}|${a.key}`), title: '이 예약 작업은 그 앱에서만 바꿀 수 있어요', onclick: () => act(`open:${p.pc}|${a.key}`, () => go('app', { pc: p.pc, appId: a.openApp })) }, '열기') : null,
        ...pending.map((r) => el('span', { class: 'tag att', title: `${r.from}에서 ${clock(r.at)}에 요청` }, `요청 대기: ${OPS[r.op] || r.op}`)))))
}
function renderAuto() {
  const out = []
  for (const p of pcs()) {
    if (multi()) out.push(el('div', { class: 'pc-h' }, p.local ? `${p.pc} (이 PC)` : `${p.pc} · ${ago(p.at)} 기준 · 조작은 그 PC의 다음 동기화 때(3~10분) 반영`))
    const items = p.automations?.items || []
    for (const [kind, [title, icon]] of Object.entries(AUTO_KINDS)) {
      const list = items.filter((a) => a.kind === kind && a.group !== 'program')
      if (!list.length) continue
      const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, svg(icon, 'kind-ico'), title, el('span', { class: 'count' }, `${list.filter((a) => a.enabled).length}/${list.length} 켜짐`)))
      for (const a of list) sec.append(autoRow(p, a))
      out.push(sec)
    }
    // tasks programs installed for themselves (updaters, helpers): folded away at the bottom
    const programs = items.filter((a) => a.group === 'program')
    if (programs.length) {
      const open = state.programTasks.has(p.pc)
      const sec = el('section', { class: 'sec' }, el('div', {
        class: 'sec-h fold', role: 'button', tabindex: '0', title: open ? '접기' : '펼쳐 보기',
        onclick: () => { if (open) state.programTasks.delete(p.pc); else state.programTasks.add(p.pc); render() }
      }, svg('clock', 'kind-ico'), `프로그램이 등록한 작업 ${open ? '▾' : '▸'}`, el('span', { class: 'count' }, `${programs.filter((a) => a.enabled).length}/${programs.length} 켜짐`)))
      if (open) for (const a of programs) sec.append(autoRow(p, a))
      out.push(sec)
    }
    if (p.automations?.orcaError) out.push(el('div', { class: 'note' }, `Orca 자동화를 읽지 못했어요 (Orca가 꺼져 있을 수 있어요): ${p.automations.orcaError}`))
    const recent = (p.commands || []).slice(-5).reverse()
    for (const c of recent) out.push(el('div', { class: 'note' }, `${clock(c.doneAt)} · ${c.from}에서 온 요청 · ${OPS[c.op] || c.op}: ${c.message}`))
  }
  if (!out.length) out.push(el('div', { class: 'note' }, '자동화가 없어요'))
  return out
}

// ---------- 사용량 ----------
/** One number per AI for the strip: the fullest current window (a past reset counts only when nothing else exists). */
function headline(limit) {
  if (!limit) return null
  const now = Date.now()
  const cur = limit.windows.filter((w) => w.usedPercent != null && !(w.resetsAt && w.resetsAt < now))
  const pick = (list) => list.reduce((m, w) => (m && m.usedPercent >= w.usedPercent ? m : w), null)
  const w = pick(cur) || pick(limit.windows.filter((x) => x.usedPercent != null))
  return w ? { pct: w.usedPercent, old: !cur.length, label: w.label } : null
}
const toneOf = (pct, old) => (old ? ' old' : pct >= 90 ? ' bad' : pct >= 70 ? ' warn' : '')
/** Usage per AI and account. From Orca (orca account list) when it runs, else from session files. */
function providersOf(p) {
  const u = p?.usage || {}
  if (u.providers?.length) return u.providers
  return (u.limits || []).map((l) => ({ agent: l.agent, label: l.label, accounts: [{ id: l.account || 'default', account: l.account || '', active: true, at: l.at, windows: l.windows, reason: '' }] }))
}
function renderStrip() {
  const here = (state.data?.pcs || []).find((x) => x.local)
  // one item per AI: the account in use (like Orca's status bar)
  const items = providersOf(here).map((pr) => {
    const a = pr.accounts.find((x) => x.active) || pr.accounts[0]
    const h = headline(a)
    const tip = [`${pr.label}${a?.account ? ` · ${a.account}` : ''}${a?.plan ? ` (${a.plan})` : ''}`,
      ...(a?.windows || []).map((w) => `${w.label} ${w.usedPercent ?? '--'}%${w.resetsAt ? (w.resetsAt < Date.now() ? ' (초기화 지남)' : ` · ${until(w.resetsAt)} 초기화`) : ''}`),
      a?.reason || '', pr.accounts.length > 1 ? `다른 계정 ${pr.accounts.length - 1}개는 사용량 탭에` : ''].filter(Boolean).join('\n')
    if (!h || h.old) return el('span', { class: 'it none', title: tip }, logo(pr.agent, pr.label, 'xs'), '--')
    return el('span', { class: `it${toneOf(h.pct, h.old)}`, title: tip }, logo(pr.agent, pr.label, 'xs'), el('span', { class: 'mini' }, el('span', { style: { width: `${Math.min(100, h.pct)}%` } })), `${Math.round(h.pct)}%`)
  })
  $('strip').replaceChildren(el('span', { class: 'lbl' }, '사용'), ...items)
}
function meter(w) {
  const old = w.resetsAt && w.resetsAt < Date.now()
  const pct = w.usedPercent ?? 0
  return el('div', { class: 'win' },
    el('div', { class: 'win-h' }, el('span', {}, w.label), el('span', { class: 'pct' }, w.unlimited ? '무제한' : `${Math.round(pct)}%${w.limit ? ` · ${w.used ?? '?'}/${w.limit}` : ''}`)),
    w.unlimited ? null : el('div', { class: `meter${toneOf(pct, old)}`, role: 'meter', 'aria-valuenow': String(pct), 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-label': `${w.label} 사용률` }, el('span', { style: { width: `${Math.min(100, pct)}%` } })),
    w.resetsAt ? el('div', { class: 'reset' }, old ? `초기화 시각(${clock(w.resetsAt)})이 지났어요 · 다시 쓰면 새 값이 들어와요` : `${until(w.resetsAt)} 초기화 · ${clock(w.resetsAt)}`) : null)
}
function renderUsage() {
  const out = []
  for (const p of pcs()) {
    if (multi()) out.push(el('div', { class: 'pc-h' }, p.local ? `${p.pc} (이 PC)` : `${p.pc} · ${ago(p.at)} 기준`))
    const list = providersOf(p)
    if (!list.length) { out.push(el('div', { class: 'note' }, '사용량을 읽을 수 있는 AI가 없어요')); continue }
    // AIs with numbers first, then the ones without (with why)
    const hasNum = (pr) => pr.accounts.some((a) => a.windows.length)
    for (const pr of [...list.filter(hasNum), ...list.filter((x) => !hasNum(x))]) {
      const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, logo(pr.agent, pr.label, 'xs'), pr.label, el('span', { class: 'count' }, pr.accounts.length > 1 ? `계정 ${pr.accounts.length}개` : '')))
      for (const a of [...pr.accounts].sort((x, y) => (y.active ? 1 : 0) - (x.active ? 1 : 0))) {
        sec.append(el('div', { class: `u-row${a.windows.length ? '' : ' unknown'}` },
          el('span', { class: `acc-dot${a.active ? ' on' : ''}`, title: a.active ? '지금 쓰는 계정' : '다른 계정' }),
          el('div', {},
            el('div', { class: 'name' }, a.account || (pr.accounts.length > 1 ? '계정' : '이 PC 계정'),
              a.active && pr.accounts.length > 1 ? el('span', { class: 'tag ok' }, '사용 중') : null,
              a.plan ? el('span', { class: 'tag' }, a.plan) : null,
              a.at ? el('span', { class: 'acc' }, `${ago(a.at)} 기준`) : null),
            ...(a.windows.length ? a.windows.map(meter) : [el('div', { class: 'reason' }, `-- · ${a.reason || '사용량을 알 수 없어요'}`)]))))
      }
      out.push(sec)
    }
    const u = p.usage || {}
    if (u.source !== 'orca') out.push(el('div', { class: 'note' }, 'Orca가 꺼져 있어 세션 파일에 남은 한도만 보여 줘요. Orca를 켜면 모든 AI와 계정의 사용량이 나와요.'))
  }
  return out
}

// ---------- 설정 ----------
const RULE_KEYS = ['rules.clarifyLevel', 'rules.korean', 'rules.format']
async function loadSettings() {
  try {
    state.settings = await api('GET', '/api/settings')
    state.settingsError = ''
  } catch (err) {
    state.settingsError = err?.message || String(err)
  }
  state.settingsAt = Date.now()
  render()
}
/** Saves hub settings for this PC; a rule change also rewrites the AIs' instruction files right away. */
async function saveHub(values, busyKey) {
  const r = await act(busyKey, async () => {
    const next = await api('POST', '/api/settings', { values })
    state.settings = next
    const rules = Object.keys(values).some((k) => RULE_KEYS.includes(k))
    if (!rules) return { message: '이 PC에 저장했어요' }
    if (next.applied && !next.applied.ok) return { ok: false, message: `저장은 했지만 지침 파일에 바로 넣지 못했어요 (10분 안에 자동으로 다시 시도): ${next.applied.error}` }
    return { message: '이 PC에 저장했어요 · 다음 메시지부터 적용 (지침 파일은 새 대화부터)' }
  })
  if (!r) await loadSettings()   // failed: show what is really saved
}
function setSec(title, ...rows) {
  return el('section', { class: 'sec set' }, el('div', { class: 'sec-h' }, title), ...rows.flat().filter(Boolean))
}
function setRow(label, control, help, extra) {
  return el('div', { class: 'set-row' }, el('div', { class: 'set-l' }, el('div', { class: 'name' }, label, extra || null), help ? el('div', { class: 'help' }, help) : null), control)
}
function toggle(checked, onchange, disabled) {
  return el('label', { class: 'switch' }, el('input', { type: 'checkbox', checked: !!checked, disabled: !!disabled, onchange: (e) => onchange(e.target.checked) }), el('span', { class: 'knob', 'aria-hidden': 'true' }))
}
function sourceTag(src) {
  return src === 'common' ? el('span', { class: 'tag' }, '모든 PC 공통값') : src === 'env' ? el('span', { class: 'tag' }, '환경 변수로 고정') : src === 'pc' ? el('span', { class: 'tag ok' }, '이 PC') : null
}
/** One hub setting from <hub>/lib/config.mjs SETTINGS. */
function hubControl(s, hub) {
  const v = hub.values[s.key]
  const busy = state.busy.has(`set:${s.key}`)
  const fixed = hub.source[s.key] === 'env' || busy
  if (s.type === 'boolean') return toggle(v, (on) => saveHub({ [s.key]: on }, `set:${s.key}`), fixed)
  if (s.type === 'enum') return el('select', { disabled: fixed, onchange: (e) => saveHub({ [s.key]: e.target.value }, `set:${s.key}`) }, ...s.options.map((o) => el('option', { value: o, selected: o === v }, o)))
  const input = el('input', {
    type: 'number', value: String(v), min: String(s.min), max: String(s.max), step: String(s.step || 1), disabled: fixed, 'data-setting': s.key,
    onkeydown: (e) => { if (e.key === 'Enter') e.target.blur() },
    onchange: (e) => {
      const n = Number(e.target.value)
      if (String(e.target.value).trim() === '' || !Number.isFinite(n) || n < s.min || n > s.max || (!s.step && !Number.isInteger(n))) {
        toast(`${s.label}: ${s.min}~${s.max} 사이${s.step ? '' : '의 정수'}로 넣어 주세요`, false)
        e.target.value = String(v)
        return
      }
      if (n !== v) void saveHub({ [s.key]: n }, `set:${s.key}`)
    }
  })
  return el('span', { class: 'num' }, input, s.unit ? el('span', { class: 'unit' }, s.unit) : null)
}
function clarifySection(hub) {
  const s = hub.settings.find((x) => x.key === 'rules.clarifyLevel')
  if (!s) return null
  const cur = hub.values[s.key]
  const busy = state.busy.has('set:rules.clarifyLevel')
  const levels = hub.levels || [1, 2, 3, 4, 5].map((level) => ({ level, name: `${level}단계`, desc: '' }))
  const pick = (n) => { if (n !== cur && !busy) void saveHub({ [s.key]: n }, 'set:rules.clarifyLevel') }
  return setSec('의도 확인 단계',
    el('div', { class: 'lv-bar', role: 'radiogroup', 'aria-label': '의도 확인 단계' },
      ...levels.map((l) => el('button', { class: `lv${l.level === cur ? ' on' : ''}`, role: 'radio', 'aria-checked': String(l.level === cur), 'aria-label': `${l.level}단계: ${l.name}`, disabled: busy, title: l.name, onclick: () => pick(l.level) }, String(l.level)))))
}
/** The pop-ups the taskbar app draws (only shown there): how long, kept under the pointer, which screen, place. */
function toastSection(t) {
  const set = (next) => { state.toast = { ...state.toast, ...next }; tell({ type: 'toast-set', ...next }); render() }
  const secs = el('input', {
    type: 'number', value: String(t.seconds), min: '1', max: '10', step: '1', 'data-setting': 'toast.seconds',
    onkeydown: (e) => { if (e.key === 'Enter') e.target.blur() },
    onchange: (e) => {
      const n = Number(e.target.value)
      if (!Number.isInteger(n) || n < 1 || n > 10) { toast('표시 시간: 1~10 사이의 정수로 넣어 주세요', false); e.target.value = String(t.seconds); return }
      if (n !== t.seconds) set({ seconds: n })
    }
  })
  return setSec('팝업',
    setRow('표시 시간', el('span', { class: 'num' }, secs, el('span', { class: 'unit' }, '초')), '사이드바가 떠 있을 때는 팝업 없이 사이드바에만 보여요'),
    setRow('마우스 올리면 유지', toggle(t.hold, (on) => set({ hold: on })), '올려 둔 동안은 사라지지 않아요'),
    setRow('띄울 화면', el('select', { onchange: (e) => set({ screen: Number(e.target.value) }) },
      ...(t.options || []).map((o) => el('option', { value: String(o.value), selected: o.value === t.screen }, o.label)))),
    setRow('위치', el('button', { class: 'btn', onclick: () => { tell({ type: 'toast-reset' }); toast('팝업 위치를 오른쪽 아래로 돌렸어요') } }, '위치 처음대로'), '팝업을 끌어 옮기면 그 자리를 기억해요'))
}
function renderSettings() {
  const out = []
  const st = state.settings
  const hub = st?.hub
  if (state.settingsError) out.push(el('div', { class: 'note err' }, `설정을 불러오지 못했어요: ${state.settingsError}`))
  if (!st && !state.settingsError) out.push(el('div', { class: 'note' }, '불러오는 중…'))
  if (hub?.error) out.push(el('div', { class: 'note err' }, hub.error))
  const ok = hub && !hub.error
  if (ok) {
    out.push(el('div', { class: 'note' }, `AI 규칙과 위키 설정은 이 PC(${hub.host})에만 적용돼요.`))
    out.push(clarifySection(hub))
    const rules = hub.settings.filter((x) => x.group === '규칙' && x.key !== 'rules.clarifyLevel')
    if (rules.length) out.push(setSec('AI 규칙', ...rules.map((s) => setRow(s.label, hubControl(s, hub), s.help, sourceTag(hub.source[s.key])))))
  }
  const box = (key, text) => setRow(text, toggle(state.prefs[key], (on) => savePrefs({ [key]: on })))
  out.push(setSec('알림 (팝업과 알림 방 기록)', box('notifyAttention', '승인·답을 기다릴 때'), box('notifyDone', '작업을 끝냈을 때'), box('notifyOtherPcs', '다른 PC 것도 (몇 분 늦게)')))
  if (state.toast) out.push(toastSection(state.toast))
  out.push(setSec('보기', box('showAuto', '자동 실행(봇·위키 정리 등) 보이기'),
    state.screens ? setRow('현황판 띄울 화면', el('select', { onchange: (e) => { state.screens.current = e.target.value; tell({ type: 'screen', value: e.target.value }); render() } },
      ...state.screens.options.map((o) => el('option', { value: o.value, selected: o.value === state.screens.current }, o.label)))) : null))
  if (ok) {
    const groups = [...new Set(hub.settings.map((s) => s.group))].filter((g) => g !== '규칙')
    for (const g of groups) out.push(setSec(g, ...hub.settings.filter((s) => s.group === g).map((s) => setRow(s.label, hubControl(s, hub), s.help, sourceTag(hub.source[s.key])))))
  }
  if (st && !hub) out.push(el('div', { class: 'note' }, '이 PC에는 AI 허브가 없어 현황판 설정만 있어요.'))
  return out
}

// ---------- render ----------
function render() {
  const fa = document.activeElement
  if (state.composing || fa?.tagName === 'SELECT' || (fa?.tagName === 'INPUT' && fa.dataset.setting)) { state.renderLater = true; return }
  state.renderLater = false
  renderHeader()
  paintRefresh()
  renderStrip()
  document.body.classList.toggle('pinned', state.pinned)
  // the pinned window shows 알림 above 작업 unless another tab was opened over them; an open session or room
  // there takes the whole window too
  const view = state.pinned ? state.pinView || 'split' : state.tab
  const full = view !== 'split' ? '' : state.session ? 'session' : state.room ? 'room' : ''
  main.dataset.tab = full === 'room' ? 'inbox' : full === 'session' ? 'work' : view
  const body = (tab) => {
    if (tab === 'settings') return renderSettings()   // does not need the board's data
    if (tab === 'inbox') return renderInbox()          // has its own data
    const parts = []
    if (state.error) parts.push(el('div', { class: 'note err' }, state.data ? `최근 갱신에 실패했어요 (이전 값을 보여 줘요): ${state.error}` : `불러오지 못했어요: ${state.error}`))
    if (!state.data) { if (!state.error) parts.push(el('div', { class: 'note' }, '불러오는 중…')) }
    else parts.push(...(tab === 'work' ? renderWork() : tab === 'apps' ? renderApps() : tab === 'auto' ? renderAuto() : renderUsage()))
    return parts
  }
  // keep each scrolled box where it was (a chat-like list stays at its end when it was there)
  const scrolls = {}
  for (const c of document.querySelectorAll('[data-scroll]')) scrolls[c.dataset.scroll] = c.dataset.stick && c.scrollHeight - c.scrollTop - c.clientHeight < 8 ? 'end' : c.scrollTop
  const act = document.activeElement
  const focusKey = act?.dataset?.input, sel = focusKey ? [act.selectionStart, act.selectionEnd] : null
  const chatScroll = {}
  for (const c of main.querySelectorAll('.chat-list')) chatScroll[c.dataset.chat] = c.scrollHeight - c.scrollTop - c.clientHeight < 8 ? 'end' : c.scrollTop
  const roomOpen = view === 'inbox' && !!state.room
  main.classList.toggle('split', view === 'split' && !full)
  main.classList.toggle('fill', roomOpen || !!full)
  if (full) {
    main.removeAttribute('data-scroll')
    main.replaceChildren(...(full === 'session' ? renderSession(state.session) : renderRoom(state.room)))
  } else if (view === 'split') {
    main.style.setProperty('--split', `${Math.round((state.prefs.pinSplit || 0.55) * 1000) / 10}%`)
    const w = agentRows()
    const att = w.filter((a) => a.state === 'attention').length, work = w.filter((a) => a.state === 'working').length
    main.removeAttribute('data-scroll')
    main.replaceChildren(
      el('div', { class: 'pane top', 'data-scroll': 'pane:inbox' },
        el('div', { class: 'pane-h inbox' }, svg('bell'), '알림', state.inbox.unread ? el('span', { class: 'badge' }, String(state.inbox.unread)) : null),
        ...body('inbox')),
      el('div', { class: 'divider', role: 'separator', 'aria-orientation': 'horizontal', title: '끌어서 위아래 크기 바꾸기', onpointerdown: startSplitDrag }),
      el('div', { class: 'pane bottom', 'data-scroll': 'pane:work' },
        el('div', { class: 'pane-h work' }, svg('pulse'), '작업', att ? el('span', { class: 'pill attention' }, `내 차례 ${att}`) : null, work ? el('span', { class: 'pill working' }, `작업 중 ${work}`) : null),
        ...body('work')))
  } else {
    if (view === 'inbox' && roomOpen) main.removeAttribute('data-scroll')
    else main.dataset.scroll = `main:${view}`
    main.replaceChildren(...body(view))
  }
  for (const c of document.querySelectorAll('[data-scroll]')) {
    const k = scrolls[c.dataset.scroll]
    if (!c.dataset.scroll) continue
    c.scrollTop = k === undefined ? (c.dataset.stick ? c.scrollHeight : 0) : k === 'end' ? c.scrollHeight : k
  }
  for (const c of main.querySelectorAll('.chat-list')) { const k = chatScroll[c.dataset.chat]; c.scrollTop = k === undefined || k === 'end' ? c.scrollHeight : k }
  if (focusKey) { const t = [...main.querySelectorAll('textarea[data-input]')].find((x) => x.dataset.input === focusKey); if (t) { t.focus(); t.setSelectionRange(sel[0], sel[1]) } }
}
/** The bar between 알림 and 작업 in the pinned window: drag to share the height; kept in the board's prefs. */
function startSplitDrag(e) {
  e.preventDefault()
  const bar = e.currentTarget
  bar.setPointerCapture(e.pointerId)
  const box = main.getBoundingClientRect()
  let ratio = state.prefs.pinSplit || 0.55
  const move = (ev) => {
    ratio = Math.min(0.85, Math.max(0.15, (ev.clientY - box.top) / box.height))
    main.style.setProperty('--split', `${Math.round(ratio * 1000) / 10}%`)
  }
  const up = () => {
    bar.removeEventListener('pointermove', move)
    bar.removeEventListener('pointerup', up)
    bar.removeEventListener('pointercancel', up)
    void savePrefs({ pinSplit: Math.round(ratio * 100) / 100 })
  }
  bar.addEventListener('pointermove', move)
  bar.addEventListener('pointerup', up)
  bar.addEventListener('pointercancel', up)
}

$('refresh').addEventListener('click', () => sync(true))
$('close').replaceChildren(svg('close'))
$('close').hidden = !host
$('close').addEventListener('click', () => tell({ type: 'hide' }))
$('readall').replaceChildren(svg('readall'))
$('readall').addEventListener('click', () => act('readall', async () => {
  const r = await api('POST', '/api/inbox/read-all')
  await loadInbox()
  return r
}))
$('pin').addEventListener('click', () => tell({ type: 'pin', on: !state.pinned }))
$('back').addEventListener('click', () => goBack())
// the pinned window has no title bar: its header moves it (buttons and fields keep their clicks)
document.querySelector('.top').addEventListener('pointerdown', (e) => {
  if (!state.pinned || e.button !== 0 || e.target.closest('button, select, input, textarea, a')) return
  e.preventDefault()
  tell({ type: 'drag' })
})
$('strip').addEventListener('click', () => { state.tab = 'usage'; state.fwd = []; void savePrefs({ tab: 'usage' }) })
document.addEventListener('compositionstart', () => { state.composing = true })
document.addEventListener('compositionend', () => { state.composing = false; if (state.renderLater) setTimeout(render, 0) })
document.addEventListener('focusout', (e) => { if ((e.target?.tagName === 'SELECT' || e.target?.dataset?.setting) && state.renderLater) setTimeout(render, 0) })
// ---------- back and forward ----------
// Back (Esc, the ← buttons, the mouse's back button) leaves the innermost view: in the pinned window another
// tab, then a session, then a room (the window itself stays); in the pop-up a room, then the board closes.
// Forward (the mouse's forward button) goes back into what back left, step by step as in a browser;
// opening anything else forgets it.
function goBack() {
  if (state.pinned) {
    if (state.pinView) { state.fwd.push({ pinView: state.pinView }); state.pinView = null }
    else if (state.session) { state.fwd.push({ session: state.session }); state.session = null }
    else if (state.room) { state.fwd.push({ room: state.room }); state.room = null }
    else return
    render()
    return
  }
  if (state.tab === 'inbox' && state.room) { state.fwd.push({ room: state.room }); state.room = null; render(); return }
  state.fwd = []
  tell({ type: 'hide' })
}
function goForward() {
  const v = state.fwd.pop()
  if (!v) return
  if (v.pinView) { state.pinView = v.pinView; if (v.pinView === 'settings') void loadSettings() }
  else if (v.session) state.session = v.session
  else if (v.room) { state.room = v.room; if (!state.notices.has(v.room)) void loadNotices(v.room) }
  render()
}
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') goBack() })
// the mouse's side buttons (3 back, 4 forward): this page's back and forward, not the web view's page history
for (const type of ['mousedown', 'auxclick']) document.addEventListener(type, (e) => { if (e.button === 3 || e.button === 4) e.preventDefault() })
document.addEventListener('mouseup', (e) => {
  if (e.button !== 3 && e.button !== 4) return
  e.preventDefault()
  if (e.button === 3) goBack()
  else goForward()
})
host?.addEventListener('message', (e) => {
  if (e.data === 'shown') {
    state.hidden = false
    // the host focusing the page lands on the first button with a keyboard ring: start without one
    const f = document.activeElement
    if (f && f.tagName === 'BUTTON') f.blur()
    void sync(true)
    if (state.tab === 'settings') void loadSettings()
  }
  else if (e.data === 'hidden') { state.hidden = true; state.fwd = [] }
  else if (e.data && e.data.type === 'nav') { if (e.data.dir === 'back') goBack(); else goForward() }   // the side buttons on the window's edge
  else if (e.data && e.data.type === 'screens') state.screens = { current: e.data.current, options: e.data.options || [] }
  else if (e.data && e.data.type === 'toast') { state.toast = { seconds: e.data.seconds, hold: !!e.data.hold, screen: e.data.screen, options: e.data.options || [] }; if (state.tab === 'settings' || state.pinView === 'settings') render() }
  else if (e.data && e.data.type === 'mode') { state.pinned = !!e.data.pinned; if (!state.pinned) { state.pinView = null; state.session = null }; state.fwd = []; render() }
  else if (e.data && e.data.type === 'open') {
    // a pop-up was clicked: show its room (or the room list for a summary of several)
    if (state.pinned) { state.pinView = null; state.session = null }
    else { state.tab = 'inbox'; void savePrefs({ tab: 'inbox' }) }
    state.fwd = []
    state.room = e.data.room || null
    if (state.room) { if (!state.notices.has(state.room)) void loadNotices(state.room) }
    render()
    void loadInbox().then(render)
  }
})
tell({ type: 'screens?' })
tell({ type: 'mode?' })
tell({ type: 'toast?' })
setInterval(() => { if (!state.hidden && document.visibilityState === 'visible') void sync() }, 5000)
setInterval(() => { if (!state.loading) render() }, 30_000)
render()
void sync()
