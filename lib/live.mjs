// The board's data: this PC's snapshot (agents and their state, AI apps, models and accounts, usage
// and limits, automations); with a hub, also every other PC's snapshot and requests between PCs.
//
//   sessions  the agents' own session files active in the last 24 h (Claude Code, Codex, Copilot CLI,
//             Gemini CLI, OpenCode), plus, with a hub, its archive index (state/archive-state.json,
//             kept live by live-archiver.mjs) for titles and the apps it reads from databases
//             (Cursor, VS Code Copilot, Antigravity, saved chats)
//   Orca      its CLI (agents and exact state) and its session database (which session runs where)
//   hub       publishes live/<PC>.json (at most once a minute while something changes, else every
//             10 min) and runs requests other PCs leave in live/commands/<PC>/<id>.json

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { log, writeAtomic, HttpError } from './util.mjs';
import { redact, maskEmails } from './redact.mjs';
import { HUB } from './paths.mjs';
import { HOST, HOME, APPDATA, STATE, LIVE_DIR, FROM_ARCHIVE, MIN, HOUR, CLOSED_WINDOW, label, clip, norm, toMs, readJson, stat, ls, totalOf } from './common.mjs';
import { fileState, liveState, codexFile, opencode, recentFiles, ROOTS } from './transcripts.mjs';
import { processes, appsOf, hostWindow, installedApps } from './apps.mjs';
import { usage, accounts, claudeAccount } from './usage.mjs';
import { automations, automationOp } from './automations.mjs';
import { orcaAgents, forgetOrca, nativeIds } from './orca.mjs';
import { ensureStatusline } from './statusline.mjs';

const VERSION = 1;
const ORDER = { working: 0, attention: 1, idle: 2, closed: 3 };
const CMD_DIR = LIVE_DIR ? path.join(LIVE_DIR, 'commands') : null;
const DONE_FILE = path.join(STATE, 'live-commands.json');

// ---------- where a session was started from ----------
const ORIGINS = {
  claude: {
    orca: ['orca', 'Orca'], cli: ['cli', '터미널'], 'claude-vscode': ['editor', 'VS Code 확장'], 'claude-jetbrains': ['editor', 'JetBrains 확장'],
    'claude-desktop': ['app', 'Claude 앱'], 'sdk-cli': ['auto', '자동 실행'], 'sdk-ts': ['auto', 'SDK'], 'sdk-py': ['auto', 'SDK'], mcp: ['auto', 'MCP'], remote: ['app', '원격']
  },
  codex: {
    orca_desktop: ['orca', 'Orca'], codex_cli_rs: ['cli', '터미널'], codex_vscode: ['editor', 'VS Code 확장'], 'Codex Desktop': ['app', 'Codex 앱'],
    codex_desktop: ['app', 'Codex 앱'], codex_exec: ['auto', '자동 실행'], codex_sdk_ts: ['auto', 'SDK']
  }
};
const BY_AGENT = {
  copilot: ['cli', '터미널'], gemini: ['cli', '터미널'], opencode: ['cli', '터미널'], grok: ['cli', 'Grok Build'],
  cursor: ['editor', 'Cursor'], 'vscode-copilot': ['editor', 'VS Code'], antigravity: ['editor', 'Antigravity'],
  'claude-chat': ['app', 'Claude 앱·웹'], chatgpt: ['app', 'ChatGPT']
};
function sourceOf(agent, origin, auto) {
  if (auto) return { source: 'auto', sourceLabel: '자동 실행' };
  const o = ORIGINS[agent]?.[origin];
  if (o) return { source: o[0], sourceLabel: o[1] };
  const b = BY_AGENT[agent];
  if (b) return { source: b[0], sourceLabel: b[1] };
  return { source: 'cli', sourceLabel: origin || '터미널' };
}
const isAutoOrigin = (origin) => /^(sdk-|mcp$|codex_exec|codex_sdk)/.test(origin || '');

/** Apps that host an agent's sessions: is one running? (for "idle: still open" vs "closed") */
const HOSTS = {
  claude: ['claude-cli', 'claude-ext', 'vscode', 'claude-desktop'], codex: ['codex-cli', 'codex-app', 'vscode'], copilot: ['copilot-cli'], gemini: ['gemini-cli'],
  opencode: ['opencode-cli'], grok: ['grok-cli'], cursor: ['cursor'], 'vscode-copilot': ['vscode'], antigravity: ['antigravity-ide', 'antigravity-cli'],
  'claude-chat': ['claude-desktop'], chatgpt: ['chatgpt'], kiro: ['kiro']
};
/** Does this app host this session? Orca hosts what started from Orca; a CLI its terminal sessions; an editor its own chats and extensions. */
function hostedBy(app, r) {
  if (app.kind === 'orca') return r.source === 'orca';
  if (r.source === 'orca' || r.source === 'auto') return false;
  if (app.id === 'claude-ext') return r.agent === 'claude' && r.source === 'editor';
  if (app.kind === 'cli') return r.agent === app.agent && r.source === 'cli';
  if (app.kind === 'editor') return r.editor ? r.editor === app.id : r.agent === app.agent;
  return r.agent === app.agent;
}

// ---------- Claude Code sessions open right now ----------
// Each running Claude Code writes <config folder>/sessions/<pid>.json (session id, folder, where it
// was started from). With the pid alive, that session is open, and its config folder says which account.
function claudeOpen(procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  // the pid must still be that Claude: a Claude program, started before the session was
  const isThat = (pid, startedAt) => {
    const p = byPid.get(pid);
    if (!p || !/^(claude|node|bun)\.exe$/.test(p.name)) return false;
    return !startedAt || !p.started || p.started <= startedAt + MIN;
  };
  const dirs = [path.join(HOME, '.claude')];
  if (process.env.CLAUDE_CONFIG_DIR) dirs.push(process.env.CLAUDE_CONFIG_DIR);
  for (const d of ls(path.join(APPDATA, 'orca', 'claude-profiles'))) if (d.isDirectory()) dirs.push(path.join(APPDATA, 'orca', 'claude-profiles', d.name, 'home'));
  const open = new Map();
  for (const dir of [...new Set(dirs)]) {
    for (const f of ls(path.join(dir, 'sessions'))) {
      if (!/^\d+\.json$/.test(f.name)) continue;
      const j = readJson(path.join(dir, 'sessions', f.name), null);
      if (!j?.sessionId || !isThat(Number(j.pid), toMs(j.startedAt))) continue;
      const acc = claudeAccount(dir === path.join(HOME, '.claude') ? null : dir);
      open.set(j.sessionId, { pid: Number(j.pid), entrypoint: j.entrypoint || '', cwd: j.cwd || '', startedAt: toMs(j.startedAt), account: acc?.label || '' });
    }
  }
  return open;
}

// ---------- which editor an extension session ran in ----------
// Claude Code's and Codex's VS Code extensions run in VS Code and in its forks (Antigravity IDE, Cursor...)
// alike, and the session file only says "vscode". While the session is open, the extension's process
// sits under the editor's: that is learned and kept (state/editor-sessions.json). A session never seen
// open is matched by its folder against each editor's recently opened folders.
const EDITORS = [
  { id: 'antigravity-ide', label: 'Antigravity IDE', dir: 'Antigravity IDE', exe: /\\antigravity ide\\/i },
  { id: 'vscode', label: 'VS Code', dir: 'Code', exe: /\\microsoft vs code\\/i },
  { id: 'cursor', label: 'Cursor', dir: 'Cursor', exe: /\\cursor\\/i },
  { id: 'windsurf', label: 'Windsurf', dir: 'Windsurf', exe: /\\windsurf\\/i },
  { id: 'kiro', label: 'Kiro', dir: 'Kiro', exe: /\\kiro\\/i }
];
const EDITOR_FILE = path.join(STATE, 'editor-sessions.json');
let editorMemo = null;
function editorOfProcess(pid, procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  let cur = byPid.get(pid);
  for (let i = 0; cur && i < 12; i++) {
    const e = EDITORS.find((x) => x.exe.test(cur.path || ''));
    if (e && cur.name !== 'claude.exe' && cur.name !== 'codex.exe') return e.id;
    cur = byPid.get(cur.ppid);
  }
  return null;
}
const folderUri = (cwd) => 'file:///' + String(cwd).replace(/\\/g, '/').split('/').map((seg, i) => (i === 0 ? seg.toLowerCase().replace(':', '%3a') : encodeURIComponent(seg).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16)).toLowerCase())).join('/');
const recentCache = new Map();
function editorByFolder(cwd) {
  if (!cwd) return null;
  const uri = folderUri(cwd);
  let best = null;
  for (const e of EDITORS) {
    const f = path.join(APPDATA, e.dir, 'User', 'globalStorage', 'storage.json');
    const st = stat(f);
    if (!st) continue;
    let c = recentCache.get(f);
    if (!c || c.mtime !== st.mtimeMs) { let t = ''; try { t = fs.readFileSync(f, 'utf8').toLowerCase(); } catch { /* busy */ } c = { mtime: st.mtimeMs, text: t }; recentCache.set(f, c); }
    if (c.text.includes(`"${uri}"`) && (!best || st.mtimeMs > best.mtime)) best = { id: e.id, mtime: st.mtimeMs };
  }
  return best?.id || null;
}
function editorOf(sessionId, live, cwd, procs) {
  editorMemo ||= readJson(EDITOR_FILE, {}) || {};
  if (live) {
    const id = editorOfProcess(live.pid, procs);
    if (id && sessionId && editorMemo[sessionId] !== id) { editorMemo[sessionId] = id; try { writeAtomic(EDITOR_FILE, JSON.stringify(editorMemo)); } catch { /* next time */ } }
    if (id) return id;
  }
  return (sessionId && editorMemo[sessionId]) || editorByFolder(cwd);
}

/** ~/.claude/projects/<folder>/<session id>.jsonl, wherever the folder name came out. */
const claudeFileCache = new Map();
function findClaudeFile(sid) {
  if (claudeFileCache.has(sid)) return claudeFileCache.get(sid);
  let found = null;
  for (const root of ROOTS.claude) {
    for (const d of ls(root)) {
      const f = path.join(root, d.name, `${sid}.jsonl`);
      if (d.isDirectory() && fs.existsSync(f)) { found = f; break; }
    }
    if (found) break;
  }
  if (found) claudeFileCache.set(sid, found);
  return found;
}

// ---------- every session to look at ----------
// { kind, file, agent, id, title, cwd, start, end, auto }; kind picks the parser (claude, codex, copilot, gemini, opencode, other)
function candidates(now, claudeLive, oc) {
  const out = new Map();   // by file (or by key when the session has no file)
  const add = (k, e) => { if (!out.has(k)) out.set(k, e); };
  // 1) the hub's archive index: titles, and the apps only it can read
  if (HUB) {
    const arch = readJson(path.join(STATE, 'archive-state.json'), null) || { sessions: {} };
    for (const [key, e] of Object.entries(arch.sessions || {})) {
      const i = key.indexOf(':');
      const kind = key.slice(0, i);
      const rest = key.slice(i + 1);
      if (/[\\/]subagents[\\/]/.test(rest)) continue;
      const auto = !e.agent;
      const file = kind === 'claude' ? rest : kind === 'codex' ? codexFile(rest) : kind === 'copilot' ? path.join(ROOTS.copilot, rest, 'events.jsonl') : null;
      if (auto && !file) continue;
      const end = toMs(e.end);
      const open = kind === 'claude' && e.id && claudeLive.has(e.id);
      if (!auto && !open && end && now - end > CLOSED_WINDOW + HOUR) continue;
      const agent = auto ? kind : FROM_ARCHIVE[e.agent] || String(e.agent).toLowerCase();
      const parser = ['claude', 'codex', 'copilot'].includes(kind) ? kind : kind === 'opencode' ? 'opencode' : 'other';
      add(file || key, { kind: parser, file, agent, id: e.id || '', title: e.title && e.title !== 'undefined' ? e.title : '', cwd: e.cwd || '', start: toMs(e.start), end, auto });
    }
  }
  // 2) session files written in the last 24 h (all a PC without a hub has)
  const files = recentFiles(now - CLOSED_WINDOW);
  for (const [kind, list] of Object.entries(files)) {
    for (const f of list) {
      if (/[\\/]subagents[\\/]/.test(f.file) || out.has(f.file)) continue;
      add(f.file, { kind, file: f.file, agent: kind, id: '', title: '', cwd: '', start: 0, end: 0, auto: null });
    }
  }
  // 3) open Claude sessions not seen yet (idle for longer than a day)
  for (const [sid, live] of claudeLive) {
    const file = findClaudeFile(sid);
    if (file && !out.has(file)) add(file, { kind: 'claude', file, agent: 'claude', id: sid, title: '', cwd: live.cwd, start: live.startedAt, end: 0, auto: null });
  }
  // 4) OpenCode keeps its sessions in a database
  for (const [sid, s] of oc.sessions) {
    if ([...out.values()].some((e) => e.agent === 'opencode' && e.id === sid)) continue;
    add(`opencode:${sid}`, { kind: 'opencode', file: null, agent: 'opencode', id: sid, title: '', cwd: s.cwd, start: 0, end: s.lastAt, auto: false });
  }
  return [...out.values()];
}

/** Session key -> its file and parser, for reading a session's latest messages (kept on this PC only). */
export const sessionFiles = new Map();

async function sessionRows(now, apps, acc, procs) {
  const claudeLive = claudeOpen(procs);
  const running = (agent) => (HOSTS[agent] || []).some((id) => apps.find((a) => a.id === id && a.instances > 0));
  const oc = await opencode(now);
  const rows = [];
  for (const e of candidates(now, claudeLive, oc)) {
    const fst = e.file ? stat(e.file) : null;
    const st = fst && ['claude', 'codex', 'copilot', 'gemini'].includes(e.kind) ? fileState(e.kind, e.file) : null;
    const ocs = e.kind === 'opencode' ? oc.sessions.get(e.id) : null;
    const id = e.id || st?.sessionId || '';
    const auto = e.auto ?? isAutoOrigin(st?.origin);
    const activity0 = Math.max(e.end || 0, fst?.mtimeMs || 0);
    const live = e.agent === 'claude' ? claudeLive.get(id) : null;
    if (!live && (!activity0 || now - activity0 > CLOSED_WINDOW)) continue;
    let state, hint = '', activity = activity0;
    if (live) {
      // a Claude Code process holds this session: open for sure; working or idle from the file
      const ls_ = st ? liveState(st, now) : { state: 'idle' };
      activity = Math.max(activity0, ls_.activity || 0);
      hint = ls_.hint || '';
      state = ls_.state === 'working' || ls_.state === 'attention' ? ls_.state : 'idle';
    } else if (e.agent === 'claude' && st && procs.length) {
      // no process holds it: it ended (a turn still being written right now is the only exception)
      const ls_ = liveState(st, now);
      activity = Math.max(activity0, ls_.activity || 0);
      state = ls_.state === 'working' && now - activity < 2 * MIN ? 'working' : 'closed';
    } else if (st || ocs) {
      const ls_ = liveState(st || { ...ocs, mtimeMs: 0 }, now);
      activity = Math.max(activity0, ls_.activity || 0);
      hint = ls_.hint || '';
      state = ls_.state === 'working' || ls_.state === 'attention' ? ls_.state
        : ls_.state === 'idle' && running(e.agent) && now - activity < HOUR ? 'idle' : 'closed';
    } else {
      // apps whose conversations the hub reads from their databases: only their times are known
      const age = now - activity;
      state = age < 90_000 ? 'working' : running(e.agent) && age < HOUR ? 'idle' : 'closed';
      if (state === 'working') hint = '최근 활동 시각으로 추정';
    }
    const src = sourceOf(e.agent, st?.origin, auto);
    let editor = null;
    if (/^(claude-vscode|codex_vscode)$/.test(st?.origin || '')) {
      editor = editorOf(id, live, e.cwd || st?.cwd, procs);
      const ed = EDITORS.find((x) => x.id === editor);
      if (ed) src.sourceLabel = `${ed.label} 확장`;
    }
    const title = e.title || st?.aiTitle || st?.firstPrompt || '(제목 없음)';
    if (e.file && ['claude', 'codex', 'copilot', 'gemini'].includes(e.kind)) sessionFiles.set(`${e.agent}:${id || e.file || e.id}`, { kind: e.kind, file: e.file });
    rows.push({
      key: `${e.agent}:${id || e.file || e.id}`, agent: e.agent, label: label(e.agent), title: clip(title, 120),
      lastText: redact(st?.lastText || ocs?.lastText || ''), cwd: e.cwd || st?.cwd || ocs?.cwd || '', workspace: '',
      model: st?.model || ocs?.model || '', account: live?.account || acc[e.agent] || '', ...src, auto,
      hostPid: live ? hostWindow(live.pid, procs)?.pid || 0 : 0,
      tokens: st?.tokens || ocs?.tokens || null, startedAt: e.start || null, updatedAt: activity,
      sessionId: id, state, exact: !!live, hint, origin: st?.origin || '', editor
    });
  }
  return rows;
}

// ---------- Orca's agents, joined to their sessions ----------
const squash = (s) => String(s || '').replace(/[…\s]+/g, '').slice(0, 24);
function joinOrca(orca, native, rows, acc) {
  const used = new Set();
  const out = [];
  for (const a of orca.agents) {
    const family = a.agent === 'opencode2' ? 'opencode' : a.agent;
    const cand = rows.filter((r) => !used.has(r) && r.agent === family);
    // 1) Orca's database names the session it runs; 2) same folder, started from Orca, active within 3 minutes; 3) same opening words
    const nid = native.get(a.orcaSessionId);
    let m = nid ? cand.find((r) => r.sessionId === nid) || null : null;
    // when Orca's database names the session, guessing could take another chat's row (same folder, same name)
    if (!m && !nid) {
      const near = cand.filter((r) => r.source === 'orca' && norm(r.cwd) === norm(a.cwd) && Math.abs(r.updatedAt - a.updatedAt) < 3 * MIN)
        .sort((x, y) => Math.abs(x.updatedAt - a.updatedAt) - Math.abs(y.updatedAt - a.updatedAt));
      m = near[0] || null;
    }
    if (!m && !nid && squash(a.title).length >= 6) m = cand.find((r) => r.source === 'orca' && (squash(r.title).startsWith(squash(a.title).slice(0, 12)) || squash(a.title).startsWith(squash(r.title).slice(0, 12)))) || null;
    if (m) used.add(m);
    out.push({
      key: `orca:${a.orcaSessionId}`, agent: family, label: label(family), title: a.title || m?.title || '(제목 없음)',
      lastText: redact(a.lastText || m?.lastText || ''), cwd: a.cwd || m?.cwd || '', workspace: a.workspace || a.repo || '',
      model: m?.model || '', account: m?.account || acc[family] || '', source: 'orca', sourceLabel: a.kind === 'chat' ? 'Orca 채팅' : 'Orca 터미널', auto: !!m?.auto && m.source === 'auto',
      tokens: m?.tokens || null, startedAt: m?.startedAt || null, updatedAt: Math.max(a.updatedAt || 0, m?.updatedAt || 0),
      sessionId: m?.sessionId || nid || '', state: a.state, exact: true, hint: a.rawState === 'blocked' ? '승인 대기' : a.rawState === 'waiting' ? '답을 기다림' : '',
      hostPid: 0, orca: { orcaSessionId: a.orcaSessionId, kind: a.kind, paneKey: a.paneKey, worktreeId: a.worktreeId, workspace: a.workspace }
    });
  }
  // Sessions started from Orca that Orca no longer shows in a pane: closed (unless still writing, or its
  // Claude process is still running)
  for (const r of rows) {
    if (used.has(r)) continue;
    if (r.source === 'orca' && orca.running && r.state === 'idle' && !r.exact) r.state = 'closed';
    out.push(r);
  }
  return out;
}

/** Sessions an Orca automation ran are automatic, not work started by hand: its run chat (by Orca id, or
 *  Orca's run title "<automation> run <n>"), or for a terminal run the session of the same agent that
 *  started in the run's folder just after the run launched. */
function markAutomationRuns(rows, autos) {
  const runs = autos?.orcaRuns || [];
  const names = new Set((autos?.orcaNames || []).map((n) => squash(n)));
  if (!runs.length && !names.size) return rows;
  const ids = new Set(runs.flatMap((r) => r.orcaIds));
  const titles = new Set(runs.map((r) => squash(r.title)).filter(Boolean));
  const ranBy = (row) => {
    if (row.orca && ids.has(row.orca.orcaSessionId)) return true;
    if (titles.has(squash(row.title))) return true;
    const m = /^(.+?)\s+run\s+\d+$/.exec(String(row.title || '').trim());
    if (m && names.has(squash(m[1]))) return true;
    const start = row.startedAt || 0;
    return !!start && runs.some((r) => r.launchedAt && r.path && norm(r.path) === norm(row.cwd) && (!r.provider || r.provider === row.agent)
      && start >= r.launchedAt - 5000 && start <= r.launchedAt + 2 * MIN);
  };
  return rows.map((row) => (row.auto || !ranBy(row) ? row
    : { ...row, auto: true, ...(row.orca ? {} : { source: 'auto', sourceLabel: '자동 실행 (Orca)' }) }));
}

// ---------- this PC ----------
let snap = { at: 0, value: null, pending: null };
let lastAccounts = { at: 0, value: {} };

async function build() {
  const now = Date.now();
  const [procs, orca, native, autos, use] = await Promise.all([
    processes().catch(() => []),
    orcaAgents().catch(() => ({ running: false, agents: [], error: 'orca failed' })),
    nativeIds().catch(() => new Map()),
    automations().catch((e) => ({ items: [], orcaError: e.message })),
    usage().catch((e) => ({ limits: [], today: [], unknown: [], error: e.message }))
  ]);
  if (now - lastAccounts.at > 10 * MIN) lastAccounts = { at: now, value: accounts() };
  const acc = { ...lastAccounts.value };
  for (const l of use.limits || []) if (l.account && !acc[l.agent]) acc[l.agent] = l.account;   // e.g. Codex: its plan
  const apps = appsOf(procs).map((a) => ({ ...a, running: true }));
  // installed apps that are not running: shown dimmed, with "열기"
  const inst = await installedApps().catch(() => ({ list: [] }));
  for (const i of inst.list) {
    const on = apps.find((a) => a.id === i.id || (i.also || []).includes(a.id));
    if (on) { on.launchable = true; continue; }
    apps.push({ id: i.id, label: i.label, kind: i.kind, agent: null, running: false, launchable: true, instances: 0, windows: 0, processes: 0, focusPid: 0, active: 0, started: 0, pids: [] });
  }
  const files = await sessionRows(now, apps.filter((a) => a.running), acc, procs);
  const agents = markAutomationRuns(joinOrca(orca, native, files, acc), autos)
    .map((r) => ({ ...r, tokensTotal: totalOf(r.tokens) }))
    .sort((a, b) => (ORDER[a.state] - ORDER[b.state]) || (b.updatedAt - a.updatedAt));
  for (const app of apps) {
    app.active = app.running ? agents.filter((r) => r.state !== 'closed' && hostedBy(app, r)).length : 0;
    app.pids = app.pids.slice(0, 8);
  }
  return {
    v: VERSION, pc: HOST, at: now, orcaRunning: orca.running,
    agents, apps: apps.sort((a, b) => a.kind.localeCompare(b.kind) || a.label.localeCompare(b.label)),
    usage: use, automations: { items: autos.items || [], orcaError: autos.orcaError || '' },
    commands: readJson(DONE_FILE, { results: [] })?.results?.slice(-20) || []
  };
}

/** This PC's snapshot, rebuilt at most every 3 s (callers in between share it). */
export function snapshot({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && snap.value && now - snap.at < 3000) return Promise.resolve(snap.value);
  if (!snap.pending) {
    snap.pending = build().then((v) => { snap = { at: Date.now(), value: v, pending: null }; return v; }, (e) => { snap.pending = null; throw e; });
  }
  return snap.pending;
}

export async function refresh() {
  forgetOrca();
  return snapshot({ fresh: true });
}

// ---------- publishing to the hub ----------
let published = { at: 0, digest: '' };
const digestOf = (s) => JSON.stringify([
  s.orcaRunning,
  s.agents.map((a) => [a.key, a.state, a.title, a.model, Math.round(a.updatedAt / MIN)]),
  s.apps.map((a) => [a.id, a.instances, a.active]),
  s.usage.limits?.map((l) => [l.agent, l.account, l.windows.map((w) => [w.usedPercent, w.resetsAt])]),
  s.automations.items?.map((a) => [a.key, a.enabled, a.running, a.lastRunAt, a.lastResult]),
  s.commands.map((c) => c.id)
]);
function publish(s) {
  if (!LIVE_DIR) return;
  const now = Date.now();
  const digest = digestOf(s);
  if ((digest !== published.digest && now - published.at >= MIN) || now - published.at >= 10 * MIN) {
    // other PCs only need what they draw: no process ids or window handles, and the free text (titles are
    // often the first prompt, outputs and replies) with secrets and email addresses masked
    const safe = (t) => (t ? maskEmails(redact(t)) : t);
    const out = {
      ...s,
      apps: s.apps.map(({ pids, focusPid, ...a }) => a),
      agents: s.agents.map(({ hostPid, ...a }) => ({ ...a, title: safe(a.title), lastText: safe(a.lastText) })),
      automations: { ...s.automations, items: (s.automations.items || []).map((i) => ({ ...i, lastOutput: safe(i.lastOutput) })) }
    };
    try {
      writeAtomic(path.join(LIVE_DIR, `${HOST}.json`), JSON.stringify(out) + '\n');
      published = { at: now, digest };
    } catch (e) { log(`publish failed: ${e.message}`); }
  }
}

// ---------- requests between PCs (hub only) ----------
const safeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_');
const doneState = () => readJson(DONE_FILE, null) || { done: {}, results: [] };

/** Runs the requests other PCs left for this PC, then removes them. One pass at a time: the folder watcher
 *  fires several times for one file (and the timer also calls), and a request must run exactly once. */
let commandsPass = null, commandsAgain = false;
function runCommands() {
  if (commandsPass) { commandsAgain = true; return commandsPass; }
  commandsPass = (async () => { do { commandsAgain = false; await runCommandsOnce(); } while (commandsAgain); })()
    .finally(() => { commandsPass = null; });
  return commandsPass;
}
async function runCommandsOnce() {
  if (!CMD_DIR) return;
  const dir = path.join(CMD_DIR, safeName(HOST));
  const files = ls(dir).filter((d) => d.isFile() && d.name.endsWith('.json'));
  if (!files.length) return;
  const st = doneState();
  for (const f of files) {
    const p = path.join(dir, f.name);
    const c = readJson(p, null);
    if (!c?.id) { try { fs.rmSync(p); } catch { /* gone */ } continue; }
    if (!st.done[c.id]) {
      st.done[c.id] = Date.now();
      writeAtomic(DONE_FILE, JSON.stringify(st));   // marked before it runs: a crash midway must not run it again
      let r;
      if (Date.now() - toMs(c.at) > 24 * HOUR) r = { ok: false, message: '하루가 지나 실행하지 않았어요' };
      else {
        try { r = await automationOp({ kind: c.kind, id: c.automationId, op: c.op }); } catch (e) { r = { ok: false, message: e.message }; }
      }
      st.results.push({ id: c.id, from: c.from, at: c.at, kind: c.kind, automationId: c.automationId, op: c.op, ok: !!r.ok, message: r.message, doneAt: Date.now() });
      log(`request ${c.id} from ${c.from}: ${c.kind}:${c.automationId} ${c.op} -> ${r.ok ? 'ok' : r.message}`);
    }
    try { fs.rmSync(p); } catch { /* the next sync removes it */ }
  }
  st.results = st.results.slice(-50);
  for (const [id, at] of Object.entries(st.done)) if (Date.now() - at > 7 * 24 * HOUR) delete st.done[id];
  writeAtomic(DONE_FILE, JSON.stringify(st));
}

/** Requests waiting in the hub for other PCs (shown as "요청 대기" on their automations). */
function pendingRequests() {
  if (!CMD_DIR) return [];
  const out = [];
  for (const d of ls(CMD_DIR)) {
    if (!d.isDirectory() || d.name === safeName(HOST)) continue;
    for (const f of ls(path.join(CMD_DIR, d.name))) {
      const c = readJson(path.join(CMD_DIR, d.name, f.name), null);
      if (!c?.id) continue;
      if (c.from === HOST && Date.now() - toMs(c.at) > 24 * HOUR) { try { fs.rmSync(path.join(CMD_DIR, d.name, f.name)); } catch { /* gone */ } continue; }
      out.push({ pc: d.name, id: c.id, kind: c.kind, automationId: c.automationId, op: c.op, at: toMs(c.at), from: c.from });
    }
  }
  return out;
}

/** Pushes this PC's changes now (the hub's cloud-sync.ps1), so a request reaches the other PC sooner. */
function syncSoon() {
  const script = path.join(HUB, 'cloud-sync.ps1');
  if (!fs.existsSync(script)) return false;
  const q = script.replace(/'/g, "''");
  spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `& '${q}' pull; & '${q}' push`], { cwd: HUB, detached: true, stdio: 'ignore', windowsHide: true }).unref();
  return true;
}

/** Turn an automation on or off, or run it: here at once, on another PC through the hub. */
export async function automationRequest({ pc, kind, id, op }) {
  if (!pc || pc === HOST) {
    const r = await automationOp({ kind, id, op });
    snap.at = 0;
    return r;
  }
  if (!CMD_DIR) throw new HttpError(400, '다른 PC는 허브가 있을 때만 조작할 수 있어요');
  if (!['enable', 'disable', 'run'].includes(op)) throw new HttpError(400, `모르는 동작입니다: ${op}`);
  if (!fs.existsSync(path.join(LIVE_DIR, `${safeName(pc)}.json`))) throw new HttpError(404, `모르는 PC예요: ${pc}`);
  const c = { id: randomUUID(), from: HOST, at: new Date().toISOString(), kind, automationId: id, op };
  writeAtomic(path.join(CMD_DIR, safeName(pc), `${c.id}.json`), JSON.stringify(c, null, 2) + '\n');
  log(`request ${c.id} for ${pc}: ${kind}:${id} ${op}`);
  const pushed = syncSoon();
  return { ok: true, queued: true, message: `${pc}에 요청을 올렸어요. ${pushed ? '지금 올리는 중이고, ' : ''}그 PC가 다음 동기화 때(3~10분) 실행해요.` };
}

// ---------- everything the board draws ----------
export async function getLive() {
  const local = await snapshot();
  const now = Date.now();
  const others = [];
  if (LIVE_DIR) {
    for (const d of ls(LIVE_DIR)) {
      if (!d.isFile() || !d.name.endsWith('.json') || d.name === `${safeName(HOST)}.json`) continue;
      const s = readJson(path.join(LIVE_DIR, d.name), null);
      // a damaged or partly synced file is skipped, not allowed to break the board
      if (!s?.pc || s.v !== VERSION || !Array.isArray(s.agents) || !Array.isArray(s.apps)) continue;
      const age = now - toMs(s.at);
      others.push({ ...s, stale: age > 15 * MIN, offline: age > 2 * HOUR });
    }
    others.sort((a, b) => a.pc.localeCompare(b.pc));
  }
  return { host: HOST, at: now, hub: !!HUB, pcs: [{ ...local, local: true }, ...others], pending: pendingRequests() };
}

// ---------- background ----------
let timer = null, ticking = false;
async function tick() {
  if (ticking) return;
  ticking = true;
  try {
    const s = await snapshot({ fresh: true });
    publish(s);
    await runCommands();
  } catch (e) { log(`tick failed: ${e.stack || e.message}`); } finally { ticking = false; }
}
let statuslineAt = 0;
export function startLive() {
  if (timer) return;
  const loop = () => {
    tick();
    if (Date.now() - statuslineAt > 10 * MIN) {
      statuslineAt = Date.now();
      try { const r = ensureStatusline(); if (r.changed.length) log(`status line wrapped in ${r.changed.join(', ')}`); } catch (e) { log(`status line: ${e.message}`); }
    }
  };
  setTimeout(loop, 2000);
  timer = setInterval(loop, 30_000);
  if (CMD_DIR) {
    try {
      fs.mkdirSync(path.join(CMD_DIR, safeName(HOST)), { recursive: true });
      fs.watch(path.join(CMD_DIR, safeName(HOST)), () => { setTimeout(() => runCommands().catch(() => {}), 1500); });
    } catch (e) { log(`watch failed: ${e.message}`); }
  }
}
