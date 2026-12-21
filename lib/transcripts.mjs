// Reads the agents' own session files as they grow (only the new bytes each time) and keeps, per file:
// model, where it was started from, folder, the last thing that happened (to tell working from idle),
// the last reply, and token use per day. Also the latest usage limits the files carry (Codex, Copilot).
//
//   Claude Code  ~/.claude/projects/<folder>/<session>.jsonl (+ <session>/subagents/*.jsonl)
//   Codex        ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl
//   Copilot CLI  ~/.copilot/session-state/<id>/events.jsonl
//   Gemini CLI   ~/.gemini/tmp/<project>/chats/session-*.jsonl
//   OpenCode     ~/.local/share/opencode/opencode.db (SQLite, read-only)

import fs from 'node:fs';
import path from 'node:path';
import { HOME, MIN, readJsonLines, filesSince, clip, toMs, dayOf, today, startOfToday, sumTokens, ls, stat } from './common.mjs';

export const ROOTS = {
  claude: [path.join(HOME, '.claude', 'projects')],
  codex: path.join(HOME, '.codex', 'sessions'),
  copilot: path.join(HOME, '.copilot', 'session-state'),
  gemini: path.join(HOME, '.gemini', 'tmp'),
  opencode: path.join(HOME, '.local', 'share', 'opencode', 'opencode.db')
};

const addDay = (st, day, u, sign = 1) => {
  const d = st.days[day] || (st.days[day] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  for (const k of ['input', 'output', 'cacheRead', 'cacheWrite']) {
    d[k] += sign * (u[k] || 0);
    st.tokens[k] = (st.tokens[k] || 0) + sign * (u[k] || 0);
  }
};
const fresh = () => ({
  offset: 0, size: -1, mtimeMs: 0, model: '', origin: '', cwd: '', sessionId: '', firstPrompt: '',
  lastKind: '', lastAt: 0, lastText: '', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, days: {}
});
const textOf = (content) => {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  return '';
};

// ---------- Claude Code ----------
const END_REASONS = new Set(['end_turn', 'stop_sequence', 'max_tokens', 'refusal', 'pause_turn']);
function onClaude(st, o) {
  if (o.type === 'ai-title' && o.aiTitle) { st.aiTitle = String(o.aiTitle); return; }
  const ts = toMs(o.timestamp);
  if (o.type === 'assistant' && o.message) {
    const m = o.message;
    if (m.model && m.model !== '<synthetic>') st.model = m.model;
    if (o.entrypoint) st.origin = o.entrypoint;
    if (o.cwd) st.cwd = o.cwd;
    if (o.sessionId) st.sessionId = o.sessionId;
    const usage = m.usage;
    if (usage) {
      // One message is written as one line per content block, each repeating the usage so far:
      // count a message once, with its latest numbers.
      const id = m.id || o.requestId || o.uuid;
      const u = { input: usage.input_tokens || 0, output: usage.output_tokens || 0, cacheRead: usage.cache_read_input_tokens || 0, cacheWrite: usage.cache_creation_input_tokens || 0 };
      const day = dayOf(ts || Date.now());
      if (id && id === st.msgId && st.msgUsage) addDay(st, st.msgDay, st.msgUsage, -1);
      addDay(st, day, u);
      st.msgId = id; st.msgUsage = u; st.msgDay = day;
    }
    if (o.isSidechain) return;
    const blocks = Array.isArray(m.content) ? m.content : [];
    const text = textOf(blocks);
    if (text.trim()) st.lastText = clip(text, 240);
    st.lastKind = blocks.some((b) => b?.type === 'tool_use') ? 'tool' : END_REASONS.has(m.stop_reason) ? 'end' : 'assistant';
    if (ts) st.lastAt = ts;
  } else if (o.type === 'user' && o.message && !o.isSidechain) {
    if (o.cwd) st.cwd = o.cwd;
    if (o.entrypoint) st.origin = o.entrypoint;
    if (o.sessionId) st.sessionId = o.sessionId;
    const c = o.message.content;
    if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) {
      st.lastKind = 'working';
    } else {
      const t = textOf(c);
      if (o.isMeta || /^\s*<(command-|local-command|bash-|system-reminder)/.test(t)) return;
      if (/\[Request interrupted by user/.test(t)) st.lastKind = 'end';
      else {
        st.lastKind = 'working';
        if (!st.firstPrompt && t.trim()) st.firstPrompt = clip(t, 80);
      }
    }
    if (ts) st.lastAt = ts;
  }
}

// ---------- Codex ----------
function onCodex(st, o) {
  const ts = toMs(o.timestamp);
  const p = o.payload || {};
  if (o.type === 'session_meta') {
    st.origin = p.originator || st.origin;
    if (p.cwd) st.cwd = p.cwd;
    st.sessionId = p.id || p.session_id || st.sessionId;
    return;
  }
  if (o.type === 'turn_context') { if (p.model) st.model = p.model; if (p.cwd) st.cwd = p.cwd; return; }
  if (o.type === 'event_msg') {
    switch (p.type) {
      case 'task_started': st.lastKind = 'working'; break;
      case 'task_complete': st.lastKind = 'end'; if (p.last_agent_message) st.lastText = clip(p.last_agent_message, 240); break;
      case 'turn_aborted': st.lastKind = 'end'; break;
      case 'agent_message': if (p.message) st.lastText = clip(p.message, 240); break;
      case 'user_message': if (!st.firstPrompt && p.message) st.firstPrompt = clip(p.message, 80); st.lastKind = 'working'; break;
      case 'token_count': {
        const tu = p.info?.total_token_usage;
        if (tu) {
          const cum = { input: Math.max(0, (tu.input_tokens || 0) - (tu.cached_input_tokens || 0)), output: tu.output_tokens || 0, cacheRead: tu.cached_input_tokens || 0, cacheWrite: tu.cache_write_input_tokens || 0 };
          st.cum = cum;
          st.dayCum[dayOf(ts || Date.now())] = cum;
          st.tokens = cum;
        }
        if (p.rate_limits) { st.rate = p.rate_limits; st.rateAt = ts; }
        break;
      }
      default:
        if (/approval_request$/.test(p.type || '')) st.lastKind = 'approval';
        else if (/^(exec_command_begin|patch_apply_begin|mcp_tool_call_begin)$/.test(p.type || '') && st.lastKind !== 'end') st.lastKind = 'working';
    }
  }
  if (ts) st.lastAt = ts;
}
/** Codex keeps running totals: a day's use is that day's last total minus the last total before it. */
function codexDays(st) {
  const days = Object.keys(st.dayCum || {}).sort();
  const out = {};
  let prev = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const d of days) {
    const c = st.dayCum[d];
    out[d] = { input: Math.max(0, c.input - prev.input), output: Math.max(0, c.output - prev.output), cacheRead: Math.max(0, c.cacheRead - prev.cacheRead), cacheWrite: Math.max(0, c.cacheWrite - prev.cacheWrite) };
    prev = c;
  }
  return out;
}

// ---------- Copilot CLI ----------
function findKey(o, key, depth = 5) {
  if (!o || typeof o !== 'object' || depth < 0) return undefined;
  if (Object.prototype.hasOwnProperty.call(o, key)) return o[key];
  for (const v of Object.values(o)) {
    const r = findKey(v, key, depth - 1);
    if (r !== undefined) return r;
  }
  return undefined;
}
function onCopilot(st, o) {
  const ts = toMs(o.timestamp);
  const d = o.data || {};
  switch (o.type) {
    case 'session.start': st.sessionId = d.sessionId || st.sessionId; if (d.context?.cwd || d.cwd) st.cwd = d.context?.cwd || d.cwd; break;
    case 'user.message': st.lastKind = 'working'; if (!st.firstPrompt && d.content) st.firstPrompt = clip(d.content, 80); break;
    case 'assistant.turn_start': case 'tool.execution_start': case 'permission.completed': st.lastKind = 'working'; break;
    case 'permission.requested': st.lastKind = 'approval'; break;
    case 'assistant.turn_end': st.lastKind = 'turnEnd'; break;
    case 'assistant.message': if (d.content) st.lastText = clip(d.content, 240); break;
    case 'session.shutdown': st.lastKind = 'shutdown'; break;
    case 'session.usage_record': {
      const u = d.usage || {};
      if (u.model) st.model = u.model;
      const cr = u.cacheReadTokens || 0;
      addDay(st, dayOf(ts || Date.now()), { input: Math.max(0, (u.inputTokens || 0) - cr), output: (u.outputTokens || 0) + (u.reasoningTokens || 0), cacheRead: cr, cacheWrite: u.cacheWriteTokens || 0 });
      break;
    }
    default:
      if (o.type === 'model.model_call_success' || o.type === 'session.usage_checkpoint') {
        const q = findKey(d, 'quotaSnapshots');
        if (q && typeof q === 'object') { st.quota = q; st.quotaAt = ts; }
      }
  }
  if (ts) st.lastAt = ts;
}

// ---------- Gemini CLI ----------
function onGemini(st, o) {
  if (o.sessionId && o.startTime) { st.sessionId = o.sessionId; return; }
  if (o.$set) { const t = toMs(o.$set.lastUpdated); if (t) st.lastAt = Math.max(st.lastAt, t); return; }
  const ts = toMs(o.timestamp);
  if (o.model) st.model = o.model;
  if (o.type === 'user') { st.lastKind = 'working'; const t = textOf(o.content) || (typeof o.content === 'string' ? o.content : ''); if (!st.firstPrompt && t) st.firstPrompt = clip(t, 80); }
  else if (o.type === 'gemini' || o.type === 'model' || o.type === 'assistant') { st.lastKind = o.toolCalls?.length ? 'tool' : 'end'; const t = textOf(o.content); if (t) st.lastText = clip(t, 240); }
  if (o.tokens) {
    const t = o.tokens;
    const cached = t.cached || 0;
    addDay(st, dayOf(ts || Date.now()), { input: Math.max(0, (t.input || 0) - cached), output: (t.output || 0) + (t.thoughts || 0), cacheRead: cached, cacheWrite: 0 });
  }
  if (ts) st.lastAt = Math.max(st.lastAt, ts);
}

// ---------- the latest messages of a session (the 알림 tab's AI rooms, for sessions outside Orca) ----------
const SKIP_USER = /^\s*<(command-|local-command|bash-|system-reminder|task-notification|user-prompt-submit-hook)/;
/** The person's and the agent's last messages in a session file, oldest first: { role, text, at }. Reads only
 *  the file's tail. A reply written as several lines (one per content block) comes out as one message. */
export function recentMessages(kind, file, limit = 16) {
  let fd, text = '';
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 3 * 1024 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    text = buf.toString('utf8');
    if (len < size) text = text.slice(text.indexOf('\n') + 1);
  } catch { return []; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ } }
  const out = [];
  const add = (role, t, at, id) => {
    t = String(t || '').trim();
    if (!t) return;
    const prev = out[out.length - 1];
    if (prev && prev.role === role && role === 'assistant' && id && prev.id === id) { prev.text = `${prev.text}\n\n${t}`; return; }
    out.push({ role, text: t.slice(0, 4000), at: at || 0, id: id || '' });
  };
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    const at = toMs(o.timestamp);
    if (kind === 'claude') {
      if (o.isSidechain || o.isMeta) continue;
      if (o.type === 'assistant' && o.message) add('assistant', textOf(o.message.content), at, o.message.id);
      else if (o.type === 'user' && o.message) {
        const c = o.message.content;
        if (Array.isArray(c) && c.some((b) => b?.type === 'tool_result')) continue;
        const t = textOf(c);
        if (SKIP_USER.test(t) || /^\[Request interrupted by user/.test(t)) continue;
        add('user', t, at);
      }
    } else if (kind === 'codex') {
      const p = o.payload || {};
      if (o.type === 'event_msg' && p.type === 'user_message') add('user', p.message, at);
      else if (o.type === 'event_msg' && p.type === 'agent_message') add('assistant', p.message, at);
    } else if (kind === 'copilot') {
      const d = o.data || {};
      if (o.type === 'user.message') add('user', d.content, at);
      else if (o.type === 'assistant.message') add('assistant', d.content, at, d.messageId);
    } else if (kind === 'gemini') {
      if (o.type === 'user') add('user', textOf(o.content) || (typeof o.content === 'string' ? o.content : ''), at);
      else if (o.type === 'gemini' || o.type === 'model' || o.type === 'assistant') add('assistant', textOf(o.content), at);
    }
  }
  return out.slice(-limit).map(({ role, text: t, at }) => ({ role, text: t, at }));
}

const PARSERS = { claude: onClaude, codex: onCodex, copilot: onCopilot, gemini: onGemini };
const states = new Map();   // `${kind}:${file}` -> state

/** The parsed state of one session file, brought up to date. */
export function fileState(kind, file) {
  const key = `${kind}:${file}`;
  let st = states.get(key);
  if (!st) { st = { ...fresh(), kind, file, dayCum: {} }; states.set(key, st); }
  const reset = () => Object.assign(st, fresh(), { kind, file, dayCum: {}, msgId: '', msgUsage: null, cum: null, rate: null, quota: null });
  readJsonLines(file, st, (o) => PARSERS[kind](st, o), { reset });
  if (kind === 'codex') st.days = codexDays(st);
  return st;
}

/**
 * What a session file says about the session now:
 *   working   a turn is under way (recent activity)
 *   attention the agent asked for approval (Codex, Copilot record it)
 *   idle      the last turn ended (or nothing moved for a while after a tool call: maybe waiting)
 *   stale     a turn started but nothing was written for long (crashed or closed mid-turn)
 */
export function liveState(st, now = Date.now()) {
  const activity = Math.max(st.lastAt || 0, st.mtimeMs || 0);
  const age = now - activity;
  switch (st.lastKind) {
    case 'approval': return { state: 'attention', exact: true, activity };
    case 'shutdown': return { state: 'ended', exact: true, activity };
    case 'end': return { state: 'idle', activity };
    case 'turnEnd': return { state: age < 20_000 ? 'working' : 'idle', activity };
    case 'tool': return age < 2 * MIN ? { state: 'working', activity } : { state: 'idle', hint: '도구 실행 중이거나 승인을 기다리는 중일 수 있음', activity };
    case 'assistant': return age < 90_000 ? { state: 'working', activity } : { state: 'idle', activity };   // a reply still being written (thinking, long text)
    case 'working': return age < 10 * MIN ? { state: 'working', activity } : { state: 'stale', activity };
    default: return { state: age < MIN ? 'working' : 'idle', activity };
  }
}

/** Path of a Codex rollout file named in the archive key (codex:<file name>). */
export function codexFile(name) {
  const m = String(name).match(/rollout-(\d{4})-(\d{2})-(\d{2})T/);
  if (m) {
    const p = path.join(ROOTS.codex, m[1], m[2], m[3], name);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

// ---------- OpenCode (SQLite) ----------
let sqlite = null;
async function openDb(file) {
  if (!fs.existsSync(file)) return null;
  try {
    sqlite ||= await import('node:sqlite');
    return new sqlite.DatabaseSync(file, { readOnly: true });
  } catch { return null; }
}
let ocCache = { at: 0, sessions: new Map(), days: {} };
/** OpenCode sessions active in the last 24 h: model, tokens, state; and today's tokens. Cached 15 s. */
export async function opencode(now = Date.now()) {
  if (now - ocCache.at < 15_000) return ocCache;
  const db = await openDb(ROOTS.opencode);
  const sessions = new Map();
  const days = {};
  if (db) {
    try {
      const rows = db.prepare('select session_id, time_created, time_updated, data from message where time_updated >= ? order by time_created').all(now - 24 * 60 * MIN);
      for (const r of rows) {
        let d; try { d = JSON.parse(r.data); } catch { continue; }
        const s = sessions.get(r.session_id) || { sessionId: r.session_id, model: '', tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, days: {}, lastKind: '', lastAt: 0, lastText: '', cwd: '' };
        if (d.role === 'assistant') {
          if (d.modelID) s.model = d.providerID ? `${d.providerID}/${d.modelID}` : d.modelID;
          if (d.path?.cwd) s.cwd = d.path.cwd;
          const t = d.tokens || {};
          const u = { input: t.input || 0, output: (t.output || 0) + (t.reasoning || 0), cacheRead: t.cache?.read || 0, cacheWrite: t.cache?.write || 0 };
          const day = dayOf(Number(r.time_created));
          for (const k of Object.keys(u)) {
            s.tokens[k] += u[k];
            (s.days[day] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })[k] += u[k];
            (days[day] ||= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })[k] += u[k];
          }
          s.lastKind = !d.time?.completed ? 'working' : d.finish === 'tool-calls' ? 'tool' : 'end';
        } else if (d.role === 'user') s.lastKind = 'working';
        s.lastAt = Math.max(s.lastAt, Number(r.time_updated) || 0);
        sessions.set(r.session_id, s);
      }
    } catch { /* locked or changed schema: no OpenCode numbers this time */ } finally { try { db.close(); } catch { /* closed */ } }
  }
  ocCache = { at: now, sessions, days };
  return ocCache;
}

// ---------- today's tokens and the limits the files carry ----------
const isJsonl = (n) => n.endsWith('.jsonl');
/** Session files written since `since` (default: start of today), per agent kind. */
export function recentFiles(since = startOfToday()) {
  const out = { claude: [], codex: [], copilot: [], gemini: [] };
  for (const root of ROOTS.claude) out.claude.push(...filesSince(root, isJsonl, since, 4));
  // Codex: date folders of the last 45 days (a resumed session keeps writing to its old file)
  for (const y of ls(ROOTS.codex)) for (const m of ls(path.join(ROOTS.codex, y.name))) for (const d of ls(path.join(ROOTS.codex, y.name, m.name))) {
    const dir = path.join(ROOTS.codex, y.name, m.name, d.name);
    const when = Date.parse(`${y.name}-${m.name}-${d.name}T00:00:00`);
    if (Number.isFinite(when) && Date.now() - when > 45 * 24 * 60 * MIN) continue;
    out.codex.push(...filesSince(dir, isJsonl, since, 0));
  }
  for (const s of ls(ROOTS.copilot)) {
    if (!s.isDirectory()) continue;
    const f = path.join(ROOTS.copilot, s.name, 'events.jsonl');
    const st = stat(f);
    if (st && st.mtimeMs >= since) out.copilot.push({ file: f, mtimeMs: st.mtimeMs, size: st.size });
  }
  for (const p of ls(ROOTS.gemini)) {
    if (!p.isDirectory()) continue;
    out.gemini.push(...filesSince(path.join(ROOTS.gemini, p.name, 'chats'), isJsonl, since, 0));
  }
  return out;
}

/** Tokens used today per agent kind, the files' sessions counted, and the newest Codex / Copilot limits. */
export async function usageFromFiles() {
  const day = today();
  const files = recentFiles();
  const tokens = {};
  const sessions = {};
  let codexRate = null, copilotQuota = null;
  for (const [kind, list] of Object.entries(files)) {
    for (const f of list) {
      const st = fileState(kind, f.file);
      const t = st.days?.[day];
      if (t && (t.input || t.output || t.cacheRead || t.cacheWrite)) {
        tokens[kind] = sumTokens(tokens[kind], t);
        if (!/[\\/]subagents[\\/]/.test(f.file)) sessions[kind] = (sessions[kind] || 0) + 1;
      }
      if (kind === 'codex' && st.rate && (!codexRate || st.rateAt > codexRate.at)) codexRate = { at: st.rateAt, limits: st.rate };
      if (kind === 'copilot' && st.quota && (!copilotQuota || st.quotaAt > copilotQuota.at)) copilotQuota = { at: st.quotaAt, snapshots: st.quota };
    }
  }
  // Limits may be older than today: look further back once when today has none.
  if (!codexRate || !copilotQuota) {
    const older = recentFiles(Date.now() - 60 * 24 * 60 * MIN);
    if (!codexRate) {
      for (const f of older.codex.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 5)) {
        const st = fileState('codex', f.file);
        if (st.rate && (!codexRate || st.rateAt > codexRate.at)) codexRate = { at: st.rateAt, limits: st.rate };
      }
    }
    if (!copilotQuota) {
      for (const f of older.copilot.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 5)) {
        const st = fileState('copilot', f.file);
        if (st.quota && (!copilotQuota || st.quotaAt > copilotQuota.at)) copilotQuota = { at: st.quotaAt, snapshots: st.quota };
      }
    }
  }
  const oc = await opencode();
  if (oc.days[day]) {
    tokens.opencode = oc.days[day];
    sessions.opencode = [...oc.sessions.values()].filter((s) => s.days[day]).length;
  }
  return { tokens, sessions, codexRate, copilotQuota };
}
