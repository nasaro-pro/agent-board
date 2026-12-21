// Questions a script asks the person through the taskbar app before it does something that takes the screen
// (a script that reads a chat app by driving its window asks before it does). The taskbar app shows each open question as a card with
// its buttons and a countdown, and posts the answer back. A question nobody answers before its deadline expires;
// what that means is the asking script's business (it may go ahead).
//
//   POST /api/ask         { title, body, buttons: [{ id, label }], seconds, raise }  -> { id, deadline }
//                         raise: a program's process name whose window the taskbar app brings forward when the
//                         first button is pressed (a click lets it; the asking script alone may not take the foreground)
//   GET  /api/ask?id=     -> { id, answer: <button id> | null, expired }
//   POST /api/ask/answer  { id, answer }   (the taskbar app)

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { STATE } from './paths.mjs';
import { writeAtomic } from './util.mjs';

const FILE = path.join(STATE, 'asks.json');
const KEEP_MS = 60 * 60_000;   // answered or expired questions are kept an hour, then dropped

const load = () => { try { const j = JSON.parse(fs.readFileSync(FILE, 'utf8')); return Array.isArray(j) ? j : []; } catch { return []; } };
const save = (list) => writeAtomic(FILE, JSON.stringify(list, null, 1) + '\n');
const tidy = (list, now = Date.now()) => list.filter((q) => now - Math.max(q.deadline, q.answeredAt || 0) < KEEP_MS);

export function createAsk({ title, body, buttons, seconds, raise } = {}) {
  const t = String(title || '').trim().slice(0, 120);
  if (!t) throw new Error('title이 있어야 해요');
  const btns = (Array.isArray(buttons) ? buttons : []).slice(0, 3)
    .map((b) => ({ id: String(b?.id || '').slice(0, 40), label: String(b?.label || '').slice(0, 20) }))
    .filter((b) => b.id && b.label);
  if (!btns.length) throw new Error('buttons가 있어야 해요');
  const secs = Math.max(10, Math.min(1800, Number(seconds) || 180));
  const now = Date.now();
  const q = { id: `${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`, at: now, deadline: now + secs * 1000, title: t, body: String(body || '').slice(0, 400), buttons: btns, raise: /^[\w.-]{1,40}$/.test(String(raise || '')) ? String(raise) : '', answer: null };
  save([...tidy(load(), now), q]);
  return { id: q.id, deadline: q.deadline };
}

export function getAsk(id) {
  const q = load().find((x) => x.id === id);
  if (!q) return { id, answer: null, expired: true, missing: true };
  return { id, answer: q.answer, expired: !q.answer && Date.now() > q.deadline };
}

export function answerAsk(id, answer) {
  const list = load();
  const q = list.find((x) => x.id === id);
  if (!q) return { ok: false, message: '질문을 찾지 못했어요' };
  if (q.answer || Date.now() > q.deadline) return { ok: false, message: '이미 끝난 질문이에요' };
  if (!q.buttons.some((b) => b.id === answer)) return { ok: false, message: '없는 버튼이에요' };
  q.answer = answer;
  q.answeredAt = Date.now();
  save(tidy(list));
  return { ok: true };
}

/** Questions still waiting for an answer (for the taskbar app). */
export function openAsks() {
  const now = Date.now();
  return load().filter((q) => !q.answer && q.deadline > now)
    .map(({ id, title, body, buttons, deadline, raise }) => ({ id, title, body, buttons, raise: raise || '', deadline, left: Math.round((deadline - now) / 1000) }));
}
