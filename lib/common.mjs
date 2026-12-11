// Shared bits of the live agent board (dashboard/lib/live/*): names, paths, small file helpers.
// The board answers "what is running right now, on every PC": agents and their state, AI apps,
// models and accounts, usage and limits, automations. See ../README.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HUB, HOST, STATE, LIVE_DIR } from './paths.mjs';

export { HUB, HOST, STATE, LIVE_DIR };
export const HOME = os.homedir();
export const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
export const LOCALAPPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');

/** Board agent ids (Orca's where it has one) -> display names. */
export const LABELS = {
  claude: 'Claude', codex: 'Codex', copilot: 'Copilot CLI', gemini: 'Gemini', antigravity: 'Antigravity',
  opencode: 'OpenCode', opencode2: 'OpenCode', cursor: 'Cursor', grok: 'Grok', kiro: 'Kiro', 'qwen-code': 'Qwen Code',
  droid: 'Droid', devin: 'Devin', kimi: 'Kimi', pi: 'Pi', amp: 'Amp', kilo: 'Kilo',
  'vscode-copilot': 'VS Code Copilot', 'claude-chat': 'Claude 채팅', chatgpt: 'ChatGPT'
};
export const label = (id) => LABELS[id] || (id ? id.charAt(0).toUpperCase() + id.slice(1) : '알 수 없음');

/** conversation-archive.mjs agent names -> board ids. */
export const FROM_ARCHIVE = {
  'Claude Code': 'claude', Codex: 'codex', OpenCode: 'opencode', 'GitHub Copilot': 'copilot', Gemini: 'gemini',
  Cursor: 'cursor', 'VS Code Copilot': 'vscode-copilot', Antigravity: 'antigravity', 'Grok Build': 'grok',
  'Claude (웹·앱 채팅)': 'claude-chat', ChatGPT: 'chatgpt'
};

export const MIN = 60_000;
export const HOUR = 60 * MIN;
/** How far back finished sessions are kept (the panel picks 1~24 h or today within it). */
export const CLOSED_WINDOW = 24 * HOUR;

export const stat = (f) => { try { return fs.statSync(f); } catch { return null; } };
export const readJson = (f, d = null) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
export const ls = (d) => { try { return fs.readdirSync(d, { withFileTypes: true }); } catch { return []; } };
export const clip = (s, n = 200) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
export const norm = (p) => String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
export const toMs = (v) => {
  if (v == null || v === '') return 0;
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v;   // seconds or ms
  const n = Date.parse(v);
  return Number.isFinite(n) ? n : 0;
};
const p2 = (n) => String(n).padStart(2, '0');
/** Local calendar day of a time (ms), YYYY-MM-DD. */
export const dayOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`; };
export const today = () => dayOf(Date.now());
export const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** a@b.com -> a***@b.com: enough to tell accounts apart without spelling them out in the synced file. */
export const maskEmail = (e) => {
  const m = String(e || '').match(/^([^@]{1,2})[^@]*(@.+)$/);
  return m ? `${m[1]}***${m[2]}` : '';
};

/** Reads `file` from byte `offset` to its end, at most `max` bytes (a huge first read keeps only its tail). */
export function readFrom(file, offset, max = 64 * 1024 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    if (offset > size) offset = 0;   // the file was rewritten
    let start = offset;
    if (size - start > max) start = size - max;
    const len = size - start;
    const buf = Buffer.alloc(len);
    if (len) fs.readSync(fd, buf, 0, len, start);
    return { buf, start, size, skipped: start > offset };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* closed */ }
  }
}

/**
 * Incremental JSON-lines reader: calls onLine(obj) for each complete line added since the last call.
 * `st` keeps { offset, size, mtimeMs }; a file that shrank is read again from the start (st.reset()).
 */
export function readJsonLines(file, st, onLine, { reset, max } = {}) {
  const s = stat(file);
  if (!s) return false;
  if (st.size === s.size && st.mtimeMs === s.mtimeMs) return false;
  if (s.size < (st.offset || 0)) { st.offset = 0; reset?.(); }
  const r = readFrom(file, st.offset || 0, max);
  if (!r) return false;
  const text = r.buf.toString('utf8');
  const lastNl = text.lastIndexOf('\n');
  if (lastNl < 0) { st.size = s.size; st.mtimeMs = s.mtimeMs; return false; }   // no complete line yet
  let lines = text.slice(0, lastNl).split('\n');
  if (r.skipped) lines = lines.slice(1);   // first line may be cut
  for (const line of lines) {
    if (!line || line.charCodeAt(0) !== 123 /* { */) continue;
    let o;
    try { o = JSON.parse(line); } catch { continue; }
    try { onLine(o); } catch { /* one odd line must not stop the rest */ }
  }
  st.offset = r.start + Buffer.byteLength(text.slice(0, lastNl + 1), 'utf8');
  st.size = s.size;
  st.mtimeMs = s.mtimeMs;
  return true;
}

/** Every file under dir (recursive) whose name passes keep, with mtime >= since. */
export function filesSince(dir, keep, since, depth = 6, out = []) {
  if (depth < 0) return out;
  for (const d of ls(dir)) {
    const p = path.join(dir, d.name);
    if (d.isDirectory()) filesSince(p, keep, since, depth - 1, out);
    else if (keep(d.name)) {
      const s = stat(p);
      if (s && s.mtimeMs >= since) out.push({ file: p, mtimeMs: s.mtimeMs, size: s.size });
    }
  }
  return out;
}

export const sumTokens = (a, b) => ({
  input: (a?.input || 0) + (b?.input || 0),
  output: (a?.output || 0) + (b?.output || 0),
  cacheRead: (a?.cacheRead || 0) + (b?.cacheRead || 0),
  cacheWrite: (a?.cacheWrite || 0) + (b?.cacheWrite || 0)
});
export const totalOf = (t) => (t ? (t.input || 0) + (t.output || 0) + (t.cacheRead || 0) + (t.cacheWrite || 0) : 0);
