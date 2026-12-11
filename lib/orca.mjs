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

// ---------- moving Orca to an agent ----------
/** Shows an Orca agent: its terminal tab (terminal agents) or its workspace (chats). */
export async function showInOrca(orca) {
  if (orca.kind === 'terminal' && orca.paneKey) {
    const [tabId, leafId] = orca.paneKey.split(':');
    const list = await orcaCli(['terminal', 'list'], 15_000);
    const t = (list.json?.result?.terminals || []).find((x) => x.tabId === tabId && (!leafId || x.leafId === leafId));
    if (t?.handle) {
      const r = await orcaCli(['terminal', 'switch', '--terminal', t.handle], 15_000);
      if (r.ok) return { ok: true, message: 'Orca 터미널로 옮겼어요' };
    }
  }
  if (orca.worktreeId) {
    const r = await orcaCli(['worktree', 'activate', '--worktree', `id:${orca.worktreeId}`], 15_000);
    if (r.ok) return { ok: true, message: orca.kind === 'chat' ? `'${orca.workspace || '작업 공간'}'을(를) 열었어요. 채팅 탭은 그 안에 있어요` : 'Orca 작업 공간을 열었어요' };
    return { ok: false, message: `Orca가 열지 못했어요: ${r.error}` };
  }
  return { ok: false, message: 'Orca에서 이 세션이 있는 곳을 찾지 못했어요' };
}
