// agent-board pop-up page. Talks to server.mjs (/api/...); inside the taskbar app it also talks to its
// host (window.chrome.webview): "shown" when the pop-up opens, and it asks the host to bring a window
// forward or to hide the pop-up. Text from sessions is only ever inserted as text, never as HTML.
//
// Tabs: 작업 (agents by state), 앱 (AI apps running), 자동화 (on / off / run now), 사용량 (limit bars).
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
const USAGE_ORDER = [['claude', 'Claude'], ['codex', 'Codex'], ['copilot', 'Copilot'], ['gemini', 'Gemini'], ['antigravity', 'Antigravity'], ['cursor', 'Cursor'], ['opencode', 'OpenCode']]
const STATES = [
  { id: 'working', label: '작업 중', empty: '지금 작업 중인 에이전트가 없어요' },
  { id: 'attention', label: '내 차례', empty: '승인이나 답을 기다리는 에이전트가 없어요' },
  { id: 'idle', label: '쉬는 중', empty: '답을 마치고 열려 있는 세션이 없어요', page: 8 },
  { id: 'closed', label: '닫힘', empty: '이 기간에 끝난 세션이 없어요', page: 10 }
]
const RANGES = [['today', '오늘'], ['1', '1시간'], ['3', '3시간'], ['6', '6시간'], ['12', '12시간'], ['24', '24시간']]
const KINDS = { orca: 'Orca', editor: '에디터', chat: '채팅 앱', cli: '에이전트 CLI' }
const AUTO_KINDS = { orca: ['Orca 자동화 · 봇', 'bot'], task: ['작업 스케줄러', 'clock'], ingest: ['위키 정리', 'book'] }
const TABS = [['work', '작업', 'pulse'], ['apps', '앱', 'apps'], ['auto', '자동화', 'zap'], ['usage', '사용량', 'gauge']]

const host = window.chrome?.webview || null
const tell = (msg) => { try { host?.postMessage(msg) } catch { /* not in the taskbar app */ } }

const $ = (id) => document.getElementById(id)
const main = $('main')
const state = {
  tab: 'work', pc: 'all', data: null, error: '',
  prefs: { notifyAttention: true, notifyDone: true, notifyOtherPcs: true, closedRange: '24', showAuto: true, tab: 'work' },
  tabLoaded: false, open: new Set(), more: {}, busy: new Set(), confirm: '', loading: false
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
  more: ['M5 12h.01', 'M12 12h.01', 'M19 12h.01'],
  close: ['M18 6L6 18', 'M6 6l12 12'],
  go: ['M5 12h14', 'M13 6l6 6-6 6'],
  pulse: ['M3 12h4l3-8 4 16 3-8h4'],
  apps: ['M4 4h7v7H4z', 'M13 4h7v7h-7z', 'M4 13h7v7H4z', 'M13 13h7v7h-7z'],
  zap: ['M13 2L4 14h7l-1 8 9-12h-7z'],
  gauge: ['M12 14l4-4', 'M3.3 19a10 10 0 1 1 17.4 0'],
  bot: ['M12 8V4', 'M8 4h8', 'M5 8h14v10H5z', 'M9 13h.01', 'M15 13h.01'],
  clock: ['M12 7v5l3 2', 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18z'],
  book: ['M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z', 'M4 19V5']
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
    state.data = await api(fresh ? 'POST' : 'GET', fresh ? '/api/refresh' : '/api/live', fresh ? {} : undefined)
    state.error = ''
    if (!state.tabLoaded) {
      state.prefs = { ...state.prefs, ...(await api('GET', '/api/prefs')) }
      state.tabLoaded = true
      if (TABS.some(([id]) => id === state.prefs.tab)) state.tab = state.prefs.tab
    }
    if (state.pc !== 'all' && !state.data.pcs.some((p) => p.pc === state.pc)) state.pc = 'all'
  } catch (err) {
    state.error = err?.message || String(err)
  } finally {
    state.loading = false
  }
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
/** Go to a session or an app: the server moves Orca or names the window; the taskbar app raises that
 *  window behind the pop-up, which stays open. "hold" names the app that may take focus meanwhile
 *  (Orca does when asked to show a pane): only that app's taking focus does not close the pop-up. */
const orcaPid = () => (state.data?.pcs || []).find((p) => p.local)?.apps.find((x) => x.id === 'orca')?.focusPid || 0
async function go(kind, body, expectPid = 0) {
  if (expectPid) tell({ type: 'hold', pid: expectPid })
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
    apps: pcs().reduce((n, p) => n + p.apps.length, 0),
    auto: pcs().reduce((n, p) => n + (p.automations?.items || []).filter((a) => a.enabled).length, 0)
  }
  $('tabs').replaceChildren(...TABS.map(([id, label, icon]) => {
    const n = id === 'work' ? (counts.att || counts.work) : id === 'apps' ? counts.apps : id === 'auto' ? counts.auto : undefined
    return el('button', {
      class: `tab${state.tab === id ? ' on' : ''}`, 'data-tab': id, role: 'tab', 'aria-selected': String(state.tab === id),
      onclick: () => { state.tab = id; main.scrollTop = 0; void savePrefs({ tab: id }) }
    }, svg(icon), label, n !== undefined && state.data ? el('span', { class: `n${id === 'work' && counts.att ? ' att' : ''}` }, String(n)) : null)
  }))
}

// ---------- 작업 ----------
const metaOf = (a) => [a.label, model(a.model), a.sourceLabel, a.workspace || folderName(a.cwd), multi() ? a.pc : ''].filter(Boolean).join(' · ')
const dl = (k, v) => [el('dt', {}, k), el('dd', {}, v)]
function agentRow(a) {
  const id = `${a.pc}|${a.key}`
  const open = state.open.has(id)
  const canGo = a.local && a.state !== 'closed'
  const goNow = (e) => { e.stopPropagation(); act(`go:${id}`, () => go('row', { pc: a.pc, key: a.key }, a.orca ? orcaPid() : a.hostPid || 0)) }
  const row = el('div', {
    class: `row${open ? ' open' : ''}${a.state === 'closed' ? ' dim' : ''}`, tabindex: '0', role: 'button', 'aria-expanded': String(open),
    onclick: () => { open ? state.open.delete(id) : state.open.add(id); render() },
    onkeydown: (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.currentTarget.click() } }
  },
  logo(a.agent, a.label),
  el('div', { class: 'body' },
    el('div', { class: 'title' }, a.title),
    el('div', { class: 'meta' }, metaOf(a)),
    a.state === 'attention' ? el('span', { class: 'tag att' }, a.hint || '내 차례') : a.hint ? el('span', { class: 'tag' }, a.hint) : null,
    a.auto ? el('span', { class: 'tag auto' }, '자동') : null),
  el('div', { class: 'side' },
    el('span', { class: 'when', title: clock(a.updatedAt) }, ago(a.updatedAt)),
    canGo ? el('button', { class: 'go-btn', title: a.orca ? 'Orca에서 이 세션으로 이동' : '이 창을 앞으로', 'aria-label': '이동', onclick: goNow, disabled: state.busy.has(`go:${id}`) }, svg('go')) : null))
  if (!open) return [row]
  const t = a.tokens
  return [row, el('div', { class: 'detail' },
    a.lastText ? el('p', { class: 'last' }, a.lastText) : null,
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
      canGo ? el('button', { class: 'btn primary', onclick: goNow, disabled: state.busy.has(`go:${id}`) }, a.orca ? 'Orca에서 열기' : '창 앞으로') : null,
      !a.local ? el('span', { class: 'meta' }, '다른 PC의 세션은 그 PC에서 열 수 있어요') : null))]
}
function renderWork() {
  const rows = agentRows()
  return STATES.map((s) => {
    const list = rows.filter((a) => a.state === s.id)
    const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, el('span', { class: `dot ${s.id}` }), s.label, el('span', { class: 'count' }, String(list.length)), el('span', { class: 'grow' }),
      s.id === 'closed' ? el('select', { 'aria-label': '닫힌 세션 기간', onchange: (e) => savePrefs({ closedRange: e.target.value }), onclick: (e) => e.stopPropagation() },
        ...RANGES.map(([v, t]) => el('option', { value: v, selected: state.prefs.closedRange === v }, t))) : null))
    if (!list.length) sec.append(el('div', { class: 'empty' }, s.empty))
    const limit = s.page && !state.more[s.id] ? s.page : Infinity
    for (const a of list.slice(0, limit)) sec.append(...agentRow(a))
    if (list.length > limit) sec.append(el('button', { class: 'more', onclick: () => { state.more[s.id] = true; render() } }, `${list.length - limit}개 더 보기`))
    return sec
  })
}

// ---------- 앱 ----------
function renderApps() {
  const out = []
  for (const p of pcs()) {
    if (multi()) out.push(el('div', { class: 'pc-h' }, p.local ? `${p.pc} (이 PC)` : `${p.pc} · ${ago(p.at)} 기준`))
    if (!p.apps.length) { out.push(el('div', { class: 'note' }, '실행 중인 AI 앱이 없어요')); continue }
    for (const kind of Object.keys(KINDS)) {
      const list = p.apps.filter((a) => a.kind === kind)
      if (!list.length) continue
      const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, svg('apps', 'kind-ico'), KINDS[kind], el('span', { class: 'count' }, String(list.length))))
      for (const a of list) {
        const meta = a.kind === 'cli'
          ? [`실행 ${a.instances}개`, a.active ? `열린 세션 ${a.active}` : '']
          : [a.background ? '창 없이 실행 중' : `창 ${a.instances}개`, a.active ? `열린 세션 ${a.active}` : '', a.started ? `${clock(a.started)}부터` : '']
        const k = `app:${p.pc}|${a.id}`
        sec.append(el('div', { class: 'app-row' },
          el('span', { class: 'frame' }, logo(APP_BRAND[a.id] || a.id, a.label)),
          el('div', {}, el('div', { class: 'name' }, a.label), el('div', { class: 'meta' }, meta.filter(Boolean).join(' · '))),
          p.local && a.focusPid ? el('button', { class: 'btn', disabled: state.busy.has(k), onclick: () => act(k, () => go('app', { pc: p.pc, appId: a.id }, a.focusPid)) }, '앞으로') : null))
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
        ...pending.map((r) => el('span', { class: 'tag att', title: `${r.from}에서 ${clock(r.at)}에 요청` }, `요청 대기: ${OPS[r.op] || r.op}`)))))
}
function renderAuto() {
  const out = []
  for (const p of pcs()) {
    if (multi()) out.push(el('div', { class: 'pc-h' }, p.local ? `${p.pc} (이 PC)` : `${p.pc} · ${ago(p.at)} 기준 · 조작은 그 PC의 다음 동기화 때(3~10분) 반영`))
    const items = p.automations?.items || []
    for (const [kind, [title, icon]] of Object.entries(AUTO_KINDS)) {
      const list = items.filter((a) => a.kind === kind)
      if (!list.length) continue
      const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, svg(icon, 'kind-ico'), title, el('span', { class: 'count' }, `${list.filter((a) => a.enabled).length}/${list.length} 켜짐`)))
      for (const a of list) sec.append(autoRow(p, a))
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
function localUsage() { return (state.data?.pcs || []).find((p) => p.local)?.usage || { limits: [] } }
function renderStrip() {
  const u = localUsage()
  const items = USAGE_ORDER.map(([id, label]) => {
    const l = u.limits.find((x) => x.agent === id)
    const h = headline(l)
    const tip = l ? `${label}${l.account ? ` · ${l.account}` : ''} · 기록 ${ago(l.at)}\n${l.windows.map((w) => `${w.label} ${w.usedPercent ?? '--'}%${w.resetsAt ? (w.resetsAt < Date.now() ? ' (초기화 지남, 지난 값)' : ` (${until(w.resetsAt)} 초기화)`) : ''}`).join('\n')}` : `${label}: 한도를 알 수 없어요`
    // only current values in the strip: a window whose reset has passed is last cycle's number
    if (!h || h.old) return el('span', { class: 'it none', title: tip }, logo(id, label, 'xs'), '--')
    return el('span', { class: `it${toneOf(h.pct, h.old)}`, title: tip }, logo(id, label, 'xs'), el('span', { class: 'mini' }, el('span', { style: { width: `${Math.min(100, h.pct)}%` } })), `${Math.round(h.pct)}%`)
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
    const u = p.usage || { limits: [] }
    if (multi()) out.push(el('div', { class: 'pc-h' }, p.local ? `${p.pc} (이 PC)` : `${p.pc} · ${ago(p.at)} 기준`))
    const sec = el('section', { class: 'sec' }, el('div', { class: 'sec-h' }, svg('gauge', 'kind-ico'), '구독 한도'))
    const shown = new Set()
    for (const [id, label] of USAGE_ORDER) {
      const ls = u.limits.filter((l) => l.agent === id)
      shown.add(id)
      if (!ls.length) {
        sec.append(el('div', { class: 'u-row unknown' }, logo(id, label), el('div', {}, el('div', { class: 'name' }, label, el('span', { class: 'acc' }, '--')), el('div', { class: 'meter' }))))
        continue
      }
      for (const l of ls) sec.append(el('div', { class: 'u-row' }, logo(id, label), el('div', {}, el('div', { class: 'name' }, l.label, el('span', { class: 'acc', title: l.email || '' }, [l.account, `기록 ${ago(l.at)}`].filter(Boolean).join(' · '))), ...l.windows.map(meter))))
    }
    for (const l of u.limits.filter((x) => !shown.has(x.agent))) sec.append(el('div', { class: 'u-row' }, logo(l.agent, l.label), el('div', {}, el('div', { class: 'name' }, l.label, el('span', { class: 'acc' }, l.account || '')), ...l.windows.map(meter))))
    out.push(sec)
    if (u.claudeLimitSource === 'statusline' && !u.limits.some((l) => l.agent === 'claude')) out.push(el('div', { class: 'note' }, 'Claude 한도는 Claude Code를 터미널(Orca 터미널 포함)에서 쓸 때 상태줄로 들어와요. Orca 채팅 화면과 Claude 앱만 쓰면 들어오지 않아요.'))
  }
  return out
}

// ---------- settings menu ----------
let menu = null
function closeMenu() { menu?.remove(); menu = null }
function openMenu(anchor) {
  if (menu) return closeMenu()
  const box = (key, text) => el('label', {}, el('input', { type: 'checkbox', checked: !!state.prefs[key], onchange: (e) => savePrefs({ [key]: e.target.checked }) }), text)
  menu = el('div', { class: 'menu', role: 'menu' },
    el('div', { class: 'hint' }, '알림'),
    box('notifyAttention', '승인·답을 기다릴 때'),
    box('notifyDone', '작업을 끝냈을 때'),
    box('notifyOtherPcs', '다른 PC 것도 (몇 분 늦게)'),
    el('div', { class: 'sep' }),
    el('div', { class: 'hint' }, '보기'),
    box('showAuto', '자동 실행(봇·위키 정리 등) 보이기'))
  document.body.append(menu)
  const r = anchor.getBoundingClientRect()
  menu.style.top = `${r.bottom + 4}px`
  menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`
  setTimeout(() => document.addEventListener('click', (e) => { if (menu && !menu.contains(e.target)) closeMenu() }, { once: true }), 0)
}

// ---------- render ----------
function render() {
  renderHeader()
  paintRefresh()
  renderStrip()
  main.dataset.tab = state.tab
  const parts = []
  if (state.error) parts.push(el('div', { class: 'note err' }, state.data ? `최근 갱신에 실패했어요 (이전 값을 보여 줘요): ${state.error}` : `불러오지 못했어요: ${state.error}`))
  if (!state.data) { if (!state.error) parts.push(el('div', { class: 'note' }, '불러오는 중…')) }
  else parts.push(...(state.tab === 'work' ? renderWork() : state.tab === 'apps' ? renderApps() : state.tab === 'auto' ? renderAuto() : renderUsage()))
  const y = main.scrollTop
  main.replaceChildren(...parts)
  main.scrollTop = y
}

$('refresh').addEventListener('click', () => sync(true))
$('more').replaceChildren(svg('more'))
$('more').addEventListener('click', (e) => { e.stopPropagation(); openMenu(e.currentTarget) })
$('close').replaceChildren(svg('close'))
$('close').hidden = !host
$('close').addEventListener('click', () => tell({ type: 'hide' }))
$('strip').addEventListener('click', () => { state.tab = 'usage'; void savePrefs({ tab: 'usage' }) })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { if (menu) closeMenu(); else tell({ type: 'hide' }) } })
host?.addEventListener('message', (e) => { if (e.data === 'shown') void sync(true) })
setInterval(() => { if (document.visibilityState === 'visible') void sync() }, 5000)
setInterval(() => { if (!state.loading) render() }, 30_000)
render()
void sync()
