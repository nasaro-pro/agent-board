// Notifications: state changes worth telling the person (an agent waits for them, an agent finished),
// kept as a numbered list the taskbar app polls (GET /api/tray?since=<seq>). Also the panel's settings.

import path from 'node:path';
import { STATE } from './paths.mjs';
import { readJson } from './common.mjs';
import { writeAtomic } from './util.mjs';

const PREFS_FILE = path.join(STATE, 'agent-board-prefs.json');
export const DEFAULT_PREFS = { notifyAttention: true, notifyDone: true, notifyOtherPcs: true, closedRange: '24', showAuto: true, tab: 'work' };
const PREF_KEYS = { notifyAttention: 'boolean', notifyDone: 'boolean', notifyOtherPcs: 'boolean', closedRange: 'string', showAuto: 'boolean', tab: 'string' };

export function getPrefs() {
  return { ...DEFAULT_PREFS, ...(readJson(PREFS_FILE, {}) || {}) };
}
const PREF_VALUES = { closedRange: ['today', '1', '3', '6', '12', '24'], tab: ['work', 'apps', 'auto', 'usage', 'settings'] };   // what the page offers
export function setPrefs(next) {
  const cur = getPrefs();
  for (const [k, v] of Object.entries(next && typeof next === 'object' ? next : {})) {
    if (PREF_KEYS[k] && typeof v === PREF_KEYS[k] && (!PREF_VALUES[k] || PREF_VALUES[k].includes(v))) cur[k] = v;
  }
  writeAtomic(PREFS_FILE, JSON.stringify(cur, null, 2) + '\n');
  return cur;
}

const prevState = new Map();
/** Rows inferred from file activity must stay done for a while before "끝냈어요" (a long reply can pause). */
const doneSince = new Map();
const notifiedAt = new Map();
let primed = false;
let seq = 0;
const events = [];   // { seq, at, kind, title, body }

/** Compares the board with the last one and records what to notify. */
export function observe(data) {
  const prefs = getPrefs();
  const now = Date.now();
  const seen = new Set();
  const notes = [];
  for (const pc of data.pcs) {
    const others = !pc.local;
    for (const row of pc.agents) {
      const k = `${pc.pc}|${row.key}`;
      seen.add(k);
      const before = prevState.get(k);
      const finished = row.state === 'idle' || row.state === 'closed';
      if (!primed || row.auto || (others && (!prefs.notifyOtherPcs || pc.stale))) { prevState.set(k, row.state); continue; }
      if (row.state === 'attention' && before !== 'attention') {
        prevState.set(k, row.state);
        if (prefs.notifyAttention) notes.push({ kind: 'attention', row, pc });
      } else if (before === 'working' && finished) {
        if (row.exact) {
          prevState.set(k, row.state);
          if (prefs.notifyDone) notes.push({ kind: 'done', row, pc });
        } else if (!doneSince.has(k)) {
          doneSince.set(k, now);   // keep "working" as the last state until it settles
        } else if (now - doneSince.get(k) >= 15_000) {
          doneSince.delete(k);
          prevState.set(k, row.state);
          if (prefs.notifyDone) notes.push({ kind: 'done', row, pc });
        }
      } else {
        doneSince.delete(k);
        prevState.set(k, row.state);
      }
    }
  }
  for (const k of [...prevState.keys()]) if (!seen.has(k)) { prevState.delete(k); doneSince.delete(k); }
  primed = true;
  const fresh = notes.filter((n) => now - (notifiedAt.get(`${n.pc.pc}|${n.row.key}|${n.kind}`) || 0) > 60_000);
  for (const n of fresh) notifiedAt.set(`${n.pc.pc}|${n.row.key}|${n.kind}`, now);
  if (!fresh.length) return;
  const push = (kind, title, body) => { events.push({ seq: ++seq, at: now, kind, title, body }); if (events.length > 50) events.shift(); };
  if (fresh.length > 3) {
    const att = fresh.filter((n) => n.kind === 'attention').length;
    push(att ? 'attention' : 'done', `에이전트 ${fresh.length}개 상태가 바뀌었어요`, [att ? `내 차례 ${att}개` : '', fresh.length - att ? `작업 끝 ${fresh.length - att}개` : ''].filter(Boolean).join(' · '));
    return;
  }
  for (const n of fresh) {
    const body = `${n.row.title}${n.pc.local ? '' : ` · ${n.pc.pc}`}${n.row.hint ? ` · ${n.row.hint}` : ''}`;
    push(n.kind, n.kind === 'attention' ? `${n.row.label}: 내 차례예요` : `${n.row.label}: 작업을 끝냈어요`, body);
  }
}

/** What the taskbar icon shows, and the notifications after `since`. */
export function trayState(data, since) {
  const rows = data.pcs.filter((p) => p.local || !p.stale).flatMap((p) => p.agents.map((a) => ({ a, p })));
  const people = rows.filter((r) => !r.a.auto);
  const working = people.filter((r) => r.a.state === 'working');
  const att = people.filter((r) => r.a.state === 'attention');
  const line = (r) => `${r.a.state === 'attention' ? '◐' : '●'} ${r.a.label} · ${r.a.title.slice(0, 30)}${r.p.local ? '' : ` (${r.p.pc})`}`;
  const tooltip = [att.length ? `내 차례 ${att.length} · 작업 중 ${working.length}` : working.length ? `작업 중 ${working.length}` : '에이전트 쉬는 중', ...att.slice(0, 3).map(line), ...working.slice(0, 3).map(line)].join('\n');
  const s = Number(since);
  return {
    working: working.length, attention: att.length, seq,
    tooltip, events: Number.isFinite(s) && s >= 0 ? events.filter((e) => e.seq > s) : []
  };
}
