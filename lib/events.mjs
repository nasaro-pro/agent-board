// Notifications: state changes worth telling the person (an agent waits for them, an agent finished), and
// notices posted to the 알림 tab, kept as a numbered list the taskbar app polls (GET /api/tray?since=<seq>)
// for its pop-ups and icon. Each AI notice also goes to that session's room in the 알림 tab (inbox.mjs);
// the 설정 tab's switches turn off both. Also the panel's settings.

import path from 'node:path';
import { STATE } from './paths.mjs';
import { readJson, clip } from './common.mjs';
import { writeAtomic, log } from './util.mjs';
import { postNotice, drainNew, rooms as inboxRooms } from './inbox.mjs';
import { openAsks } from './asks.mjs';

const PREFS_FILE = path.join(STATE, 'agent-board-prefs.json');
export const DEFAULT_PREFS = { notifyAttention: true, notifyDone: true, notifyOtherPcs: true, closedRange: '24', showAuto: true, tab: 'work', pinSplit: 0.55 };
const PREF_KEYS = { notifyAttention: 'boolean', notifyDone: 'boolean', notifyOtherPcs: 'boolean', closedRange: 'string', showAuto: 'boolean', tab: 'string', pinSplit: 'number' };

export function getPrefs() {
  return { ...DEFAULT_PREFS, ...(readJson(PREFS_FILE, {}) || {}) };
}
const PREF_VALUES = { closedRange: ['today', '1', '3', '6', '12', '24'], tab: ['work', 'inbox', 'apps', 'auto', 'usage', 'settings'] };   // what the page offers
const PREF_RANGE = { pinSplit: [0.15, 0.85] };
export function setPrefs(next) {
  const cur = getPrefs();
  for (const [k, v] of Object.entries(next && typeof next === 'object' ? next : {})) {
    if (!PREF_KEYS[k] || typeof v !== PREF_KEYS[k] || (PREF_VALUES[k] && !PREF_VALUES[k].includes(v))) continue;
    if (PREF_RANGE[k] && !(Number.isFinite(v) && v >= PREF_RANGE[k][0] && v <= PREF_RANGE[k][1])) continue;
    cur[k] = v;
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
function pushEvent(kind, title, body, at = Date.now(), room = '', extra = {}) { events.push({ seq: ++seq, at, kind, title, body, room, ...extra }); if (events.length > 50) events.shift(); }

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
      // the settings' switches turn off both: the pop-up and the notice in the session's room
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
  for (const n of fresh) {
    try {
      postNotice({
        room: `ai:${n.pc.pc}|${n.row.key}`, roomTitle: `${n.row.label} · ${clip(n.row.title, 60)}`, icon: 'ai', kind: n.kind,
        title: n.kind === 'attention' ? (n.row.hint ? `내 차례예요 · ${n.row.hint}` : '내 차례예요') : '작업을 끝냈어요',
        text: n.row.lastText || '',
        meta: { agent: n.row.agent, label: n.row.label, pc: n.pc.pc, key: n.row.key, local: !!n.pc.local, source: n.row.sourceLabel || '' },
        wiki: false
      });
    } catch (e) { log(`inbox: ${e.message}`); }
  }
  const pop = fresh;
  if (!pop.length) return;
  if (pop.length > 3) {
    const att = pop.filter((n) => n.kind === 'attention').length;
    pushEvent(att ? 'attention' : 'done', `에이전트 ${pop.length}개 상태가 바뀌었어요`, [att ? `내 차례 ${att}개` : '', pop.length - att ? `작업 끝 ${pop.length - att}개` : ''].filter(Boolean).join(' · '), now);
    return;
  }
  for (const n of pop) {
    const body = `${n.row.title}${n.pc.local ? '' : ` · ${n.pc.pc}`}${n.row.hint ? ` · ${n.row.hint}` : ''}`;
    pushEvent(n.kind, n.kind === 'attention' ? `${n.row.label}: 내 차례예요` : `${n.row.label}: 작업을 끝냈어요`, body, now, `ai:${n.pc.pc}|${n.row.key}`, { agent: n.row.agent });
  }
}

/** Notices posted to the 알림 tab since the last poll (by notify.mjs or the 자동화 watch): pop-ups too. */
function inboxEvents() {
  const list = drainNew();
  if (!list.length) return;
  const first = (n) => n.title || String(n.text || '').split('\n').find((l) => l.trim()) || '';
  if (list.length > 3) { pushEvent('notice', `새 알림 ${list.length}개`, [...new Set(list.map((n) => n.roomTitle))].join(' · ')); return; }
  for (const n of list) pushEvent('notice', n.roomTitle, clip(first(n), 120), n.at, n.room, { icon: n.icon });
}

/** What the taskbar icon shows, and the notifications after `since`. */
export function trayState(data, since) {
  const rows = data.pcs.filter((p) => p.local || !p.stale).flatMap((p) => p.agents.map((a) => ({ a, p })));
  const people = rows.filter((r) => !r.a.auto);
  const working = people.filter((r) => r.a.state === 'working');
  const att = people.filter((r) => r.a.state === 'attention');
  const line = (r) => `${r.a.state === 'attention' ? '◐' : '●'} ${r.a.label} · ${r.a.title.slice(0, 30)}${r.p.local ? '' : ` (${r.p.pc})`}`;
  inboxEvents();
  const unread = inboxRooms().unread;
  const tooltip = [att.length ? `내 차례 ${att.length} · 작업 중 ${working.length}` : working.length ? `작업 중 ${working.length}` : '에이전트 쉬는 중', unread ? `안 읽은 알림 ${unread}` : '', ...att.slice(0, 3).map(line), ...working.slice(0, 3).map(line)].filter(Boolean).join('\n');
  const s = Number(since);
  return {
    working: working.length, attention: att.length, unread, seq, asks: openAsks(),
    tooltip, events: Number.isFinite(s) && s >= 0 ? events.filter((e) => e.seq > s) : []
  };
}
