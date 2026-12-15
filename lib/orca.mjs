// Orca through its CLI (works while Orca runs): the agents in its panes with their exact state, and
// moving Orca to one of them. Which agent session (Claude, Codex, ...) an Orca chat or terminal runs
// comes from Orca's session database, read only (agent_session_records.adopted_native_id).

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { HOME, LOCALAPPDATA, APPDATA, clip, toMs } from './common.mjs';

function orcaExe() {
  return [
    process.env.ORCA_CLI_COMMAND || '',
    path.join(LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
    path.join(HOME, '.local', 'bin', 'orca')
  ].find((p) => p && fs.existsSync(p)) || null;
}

/** Runs `orca <args> --json`; never throws. */
export function orcaCli(args, timeout = 20_000) {
  const exe = orcaExe();
  if (!exe) return Promise.resolve({ ok: false, json: null, error: 'orca CLI를 찾지 못했습니다' });
  const env = { USERPROFILE: HOME, APPDATA, LOCALAPPDATA, SystemRoot: 'C:\\Windows', ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve) => {
    execFile(exe, [...args, '--json'], { timeout, windowsHide: true, env, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      let json = null;
      try { json = JSON.parse(stdout); } catch { /* not JSON */ }
      const ok = !err && !!json && json.ok !== false;
      resolve({ ok, json, error: ok ? '' : String(json?.error?.message || stderr || err?.message || 'orca CLI failed').trim().slice(0, 300) });
    });
  });
}

// Orca's runtime calls that its CLI has no command for: showing one chat tab (agentSession.reveal).
// They go through the CLI's own client module in the Orca install; null when it is not there (another
// Orca version), and the board then falls back to what the CLI can do.
function orcaClientModule() {
  const exe = orcaExe();
  if (!exe) return null;
  const p = path.resolve(path.dirname(exe), '..', 'app.asar.unpacked', 'out', 'cli', 'runtime', 'client.js');
  return fs.existsSync(p) ? p : null;
}
const RPC_SCRIPT = `const { RuntimeClient } = require(process.argv[1]);
(async () => {
  const c = new RuntimeClient(undefined, undefined, null, null), out = [];
  for (const [method, params] of JSON.parse(process.argv[2])) {
    try { const r = await c.call(method, params); out.push({ ok: r.ok !== false && r.result?.ok !== false, workspaceId: r.result?.workspaceId || null }); }
    catch (e) { out.push({ ok: false, error: String(e && e.message || e).slice(0, 300) }); }
  }
  process.stdout.write(JSON.stringify(out)); process.exit(0);
})().catch((e) => { process.stdout.write(JSON.stringify([{ ok: false, error: String(e && e.message || e).slice(0, 300) }])); process.exit(0); });`;
/** Runs Orca runtime calls in order: [[method, params], ...] → [{ ok, error? }, ...], or null. Never throws. */
export function orcaRpc(calls, timeout = 20_000) {
  const mod = orcaClientModule();
  if (!mod) return Promise.resolve(null);
  const env = { USERPROFILE: HOME, APPDATA, LOCALAPPDATA, SystemRoot: 'C:\\Windows', ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  return new Promise((resolve) => {
    execFile(process.execPath, ['--no-warnings', '-e', RPC_SCRIPT, mod, JSON.stringify(calls)], { timeout, windowsHide: true, env, maxBuffer: 4 * 1024 * 1024 }, (_err, stdout) => {
      try { const out = JSON.parse(stdout); resolve(Array.isArray(out) ? out : null); } catch { resolve(null); }
    });
  });
}

const STATE_OF = { working: 'working', blocked: 'attention', waiting: 'attention', done: 'idle' };

let cache = { at: 0, value: null, pending: null };
/** Agents Orca shows in its panes (chats and terminals), at most every 4 s. `running` false when Orca does not answer. */
export async function orcaAgents({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && cache.value && now - cache.at < 4000) return cache.value;
  if (!cache.pending) {
    cache.pending = orcaCli(['agent', 'list'], 15_000).then((r) => {
      const agents = r.ok ? (r.json?.result?.agents || []).filter((a) => !a.hostId || a.hostId === 'local') : [];
      const value = {
        running: r.ok,
        error: r.ok ? '' : r.error,
        agents: agents.map((a) => {
          const worktree = String(a.worktreeId || '');
          const cwd = worktree.includes('::') ? worktree.split('::').slice(1).join('::').replace(/::workspace:.*$/, '') : '';
          return {
            orcaSessionId: a.orcaSessionId, kind: a.kind, agent: a.agent || 'unknown',
            state: STATE_OF[a.state] || 'idle', rawState: a.state,
            title: clip(a.title || '', 120), lastText: clip(a.lastAssistantMessage || '', 240),
            workspace: a.workspace || '', repo: a.repo || '', worktreeId: worktree, cwd, paneKey: a.paneKey || '',
            updatedAt: toMs(a.updatedAt) || 0
          };
        })
      };
      cache = { at: Date.now(), value, pending: null };
      return value;
    }, () => { cache.pending = null; return { running: false, error: 'orca CLI failed', agents: [] }; });
  }
  if (cache.value && !fresh) return cache.value;
  return cache.pending;
}
export const forgetOrca = () => { cache.at = 0; };

// ---------- Orca session id -> the agent's own session id ----------
let sqlite = null;
let nativeCache = { at: 0, map: new Map() };
/** orcaSessionId -> native session id (Claude / Codex / ... id), from Orca's database; cached 10 s. */
export async function nativeIds() {
  if (Date.now() - nativeCache.at < 10_000) return nativeCache.map;
  const map = new Map();
  const file = path.join(APPDATA, 'orca', 'agent-session-domain.db');
  if (fs.existsSync(file)) {
    try {
      sqlite ||= await import('node:sqlite');
      const db = new sqlite.DatabaseSync(file, { readOnly: true });
      try {
        // adopted_native_id is a generated column (pragma table_info does not list it): just ask for it
        for (const r of db.prepare('select session_id, adopted_native_id from agent_session_records where adopted_native_id is not null').all()) map.set(r.session_id, r.adopted_native_id);
      } finally { db.close(); }
    } catch { /* busy, or Orca changed its schema: match by folder and time instead */ }
  }
  nativeCache = { at: Date.now(), map };
  return map;
}

// ---------- small cached CLI answers ----------
const memo = new Map();
function cachedCli(key, ttl, args, timeout = 20_000) {
  const m = memo.get(key);
  const now = Date.now();
  if (m && now - m.at < ttl) return m.value;
  const keep = (r) => memo.set(key, { at: Date.now(), value: Promise.resolve(r), last: r });
  if (m?.last) {
    // an expired answer is still good for now: refresh it in the background instead of holding the board up
    if (!m.refreshing) {
      m.refreshing = true;
      orcaCli(args, timeout).then((r) => { if (r.ok) keep(r); else { m.refreshing = false; m.at = Date.now() - ttl + 15_000; } });
    }
    return Promise.resolve(m.last);
  }
  const value = orcaCli(args, timeout).then((r) => { if (r.ok) keep(r); else memo.delete(key); return r; });
  memo.set(key, { at: now, value });
  return value;
}
/** Names of the Orca bots on this PC (a bot's chats live in a folder workspace named after it). */
async function botNames() {
  const r = await cachedCli('bots', 60_000, ['bot', 'list']);
  return new Set((r.ok ? r.json?.result?.bots || [] : []).map((b) => b.name));
}
/** Orca's accounts per agent and the usage it reads for each (orca account list). Cached 60 s. */
export async function orcaAccounts() {
  const r = await cachedCli('accounts', 60_000, ['account', 'list'], 30_000);
  return r.ok ? r.json?.result || null : null;
}
/** Agent CLIs installed on this PC, as Orca knows them (ids --agent takes). Cached 10 min. */
export async function orcaInstalled() {
  const r = await cachedCli('installed', 10 * 60_000, ['agent', 'installed'], 30_000);
  if (!r.ok) return null;
  const list = r.json?.result?.agents || [];
  return new Set(list.filter((a) => a.installed !== false).map((a) => a.id));
}
export const startOrca = () => orcaCli(['open'], 60_000);

// ---------- talking to an Orca agent ----------
async function terminalHandle(paneKey) {
  const [tabId, leafId] = String(paneKey || '').split(':');
  const list = await orcaCli(['terminal', 'list'], 15_000);
  return (list.json?.result?.terminals || []).find((x) => x.tabId === tabId && (!leafId || x.leafId === leafId))?.handle || null;
}
/** Sends a person's message: a chat gets it as a message (queued behind a running turn, or steering it
 *  with now); a terminal agent gets it typed into its terminal with Enter. */
export async function sendToAgent(orca, text, now = false) {
  if (orca.kind === 'chat') {
    const r = await orcaCli(['agent', 'send', orca.orcaSessionId, text, ...(now ? ['--now'] : [])], 30_000);
    return r.ok ? { ok: true, message: now ? '지금 하는 일에 바로 전했어요' : '보냈어요 (지금 턴이 끝나면 읽어요)' } : { ok: false, message: `보내지 못했어요: ${r.error}` };
  }
  const handle = await terminalHandle(orca.paneKey);
  if (!handle) return { ok: false, message: '이 에이전트의 터미널을 찾지 못했어요 (닫혔을 수 있어요)' };
  const r = await orcaCli(['terminal', 'send', '--terminal', handle, '--text', text, '--enter', ...(now ? ['--interrupt'] : [])], 30_000);
  return r.ok ? { ok: true, message: '터미널에 보냈어요' } : { ok: false, message: `보내지 못했어요: ${r.error}` };
}
/** The latest messages of an Orca agent's conversation (the person's and the agent's), and its state. */
export async function readAgent(orcaSessionId, limit = 40) {
  const r = await orcaCli(['agent', 'read', orcaSessionId, '--limit', String(limit)], 20_000);
  if (!r.ok) return { ok: false, error: r.error, entries: [] };
  const res = r.json?.result || {};
  const entries = (res.entries || [])
    .filter((e) => (e.kind === 'message' || e.kind === 'question') && String(e.text || '').trim())
    .map((e) => ({ role: e.kind === 'question' ? 'assistant' : e.role === 'user' ? 'user' : 'assistant', kind: e.kind, text: String(e.text).slice(0, 4000) }))
    .slice(-12);
  return { ok: true, entries, state: res.state || '' };
}

// ---------- moving Orca to an agent ----------
/** Opens a closed Orca chat again, found by the agent session it ran (Orca's database links the two):
 *  Orca reopens its tab when it still has the conversation, then shows its workspace. */
export async function reopenInOrca(nativeSessionId) {
  if (!nativeSessionId) return { ok: false, message: 'Orca에서 이 대화를 찾지 못했어요' };
  let orcaId = null;
  for (const [o, n] of await nativeIds()) if (n === nativeSessionId) { orcaId = o; break; }
  if (!orcaId) return { ok: false, message: 'Orca에 이 대화가 남아 있지 않아요' };
  const [rev] = (await orcaRpc([['agentSession.reveal', { sessionId: orcaId }]])) || [];
  if (!rev?.ok) return { ok: false, message: `Orca가 이 대화를 다시 열지 못했어요${rev?.error ? `: ${rev.error}` : ''}` };
  const ws = rev.workspaceId;
  if (ws && !String(ws).startsWith('folder:')) {
    const [act, tab] = (await orcaRpc([
      ['worktree.activate', { worktree: `id:${ws}`, navigation: 'host' }],
      ['session.tabs.activate', { worktree: `id:${ws}`, tabId: `agent-session:${orcaId}` }]
    ])) || [];
    if (!act?.ok || !tab?.ok) return { ok: true, message: '대화 탭을 다시 열었어요. Orca에서 그 작업 공간을 골라 주세요' };
  }
  return { ok: true, message: 'Orca에서 그 대화를 다시 열었어요' };
}

/** Shows an Orca agent: its terminal tab (terminal agents), its bot chat, or its chat tab. */
export async function showInOrca(orca) {
  if (orca.kind === 'terminal' && orca.paneKey) {
    const handle = await terminalHandle(orca.paneKey);
    if (handle) {
      const r = await orcaCli(['terminal', 'switch', '--terminal', handle], 15_000);
      if (r.ok) return { ok: true, message: 'Orca 터미널로 옮겼어요' };
    }
  }
  const folder = String(orca.worktreeId).startsWith('folder:');
  if (orca.kind === 'chat' && orca.orcaSessionId && !(folder && (await botNames()).has(orca.workspace))) {
    // the chat's tab is opened again if it was closed (reveal), Orca's window shows its workspace, and the
    // window's own tab strip switches to it (session.tabs.activate: since Orca 1.4.310 reveal alone only
    // changes the runtime's tab list, not what the window shows); none of these has a CLI command
    const res = await orcaRpc([
      ['agentSession.reveal', { sessionId: orca.orcaSessionId }],
      ...(orca.worktreeId && !folder ? [
        ['worktree.activate', { worktree: `id:${orca.worktreeId}`, navigation: 'host' }],
        ['session.tabs.activate', { worktree: `id:${orca.worktreeId}`, tabId: `agent-session:${orca.orcaSessionId}` }]
      ] : [])
    ]);
    if (res?.[0]?.ok && (!orca.worktreeId || (!folder && res[1]?.ok && res[2]?.ok))) return { ok: true, message: 'Orca에서 그 채팅을 열었어요' };
    if (res?.[0]?.ok && folder) return { ok: true, message: `채팅 탭을 앞에 두었어요. '${orca.workspace}'은(는) 폴더 작업 공간이라 사이드바에서 골라 주세요` };
    // otherwise what the CLI can do, below
  }
  if (folder) {
    // Orca's CLI cannot open folder workspaces; a bot's chats (in its folder) open by their id
    if ((await botNames()).has(orca.workspace)) {
      const r = await orcaCli(['bot', 'chats', 'open', orca.orcaSessionId, '--bot', orca.workspace, '--focus'], 20_000);
      if (r.ok) return { ok: true, message: `'${orca.workspace}' 봇 채팅을 열었어요` };
      return { ok: false, message: `Orca가 봇 채팅을 열지 못했어요: ${r.error}` };
    }
    return { ok: true, message: `Orca를 앞으로 가져왔어요. '${orca.workspace}'은(는) 폴더 작업 공간이라 사이드바에서 골라 주세요` };
  }
  if (orca.worktreeId) {
    const r = await orcaCli(['worktree', 'activate', '--worktree', `id:${orca.worktreeId}`], 15_000);
    if (r.ok) return { ok: true, message: orca.kind === 'chat' ? `'${orca.workspace || '작업 공간'}'을(를) 열었어요. 채팅 탭은 그 안에 있어요` : 'Orca 작업 공간을 열었어요' };
    return { ok: false, message: `Orca가 열지 못했어요: ${r.error}` };
  }
  return { ok: false, message: 'Orca에서 이 세션이 있는 곳을 찾지 못했어요' };
}
