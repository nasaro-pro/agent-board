// Automations on this PC, and turning them on, off or running them now:
//   orca   Orca automations and bots (orca automations list/runs/edit/run)
//   task   scheduled tasks: agent-board's own and a hub's AI-Agents-* (Windows Task Scheduler)
//   ingest the hub's AI wiki ingest (ingest.enabled in <hub>/config), only with a hub

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, HttpError, log, tail, writeAtomic, pidAlive } from './util.mjs';
import { HUB, HOST, STATE } from './paths.mjs';
import { MIN, clip, toMs, readJson } from './common.mjs';
import { orcaCli } from './orca.mjs';

const TASKS = [
  { name: 'AgentBoard', label: '에이전트 현황 (작업 표시줄)', what: '이 현황판과 알림', schedule: '로그온할 때' },
  { name: 'AI-Agents-Maintenance', label: '허브 관리 (10분마다)', what: '동기화 · 기록 수집 · 위키 정리 · 훅 복구', schedule: '10분마다' },
  { name: 'AI-Agents-Live', label: '실시간 기록기', what: '모든 에이전트 대화를 몇 초 안에 기록', schedule: '로그온할 때' },
  { name: 'AI-Agents-Dashboard', label: '위키 대시보드 서버', what: '위키 대시보드 화면', schedule: '로그온할 때' }
];

const DOW = { '1-5': '평일', '0,6': '주말', '6,0': '주말', '*': '' };
const hours = (h) => (h === '*' ? '' : /^\d+-\d+$/.test(h) ? `${h.replace('-', '~')}시` : `${h}시`);
/** "* * * * *" and simple cron or RRULE strings in words; anything else as written. */
export function scheduleText(s, { bot = false } = {}) {
  const t = String(s || '').trim();
  if (!t) return bot ? '이벤트가 오면 실행' : '수동 실행';
  const cron = t.split(/\s+/);
  if (cron.length === 5) {
    const [mi, h, dom, mo, dow] = cron;
    if (t === '* * * * *') return '매분';
    let m;
    if ((m = mi.match(/^\*\/(\d+)$/)) && dom === '*' && mo === '*' && (h === '*' || /^\d+(-\d+)?$/.test(h)) && dow in DOW) return [DOW[dow], hours(h), `${m[1]}분마다`].filter(Boolean).join(' ');
    if (/^\d+$/.test(mi) && h === '*' && dom === '*' && mo === '*' && dow === '*') return `매시 ${mi}분`;
    if (/^\d+$/.test(mi) && (m = h.match(/^\*\/(\d+)$/)) && dom === '*' && mo === '*' && dow === '*') return `${m[1]}시간마다 (${mi}분)`;
    if (/^\d+$/.test(mi) && /^\d+$/.test(h) && dom === '*' && mo === '*') {
      const at = `${h.padStart(2, '0')}:${mi.padStart(2, '0')}`;
      if (dow === '*') return `매일 ${at}`;
      if (dow === '1-5') return `평일 ${at}`;
      return `요일 ${dow} ${at}`;
    }
  }
  const f = /FREQ=(\w+)/.exec(t)?.[1];
  const iv = Number(/INTERVAL=(\d+)/.exec(t)?.[1] || 1);
  const words = { MINUTELY: '분', HOURLY: '시간', DAILY: '일', WEEKLY: '주', MONTHLY: '개월' };
  if (f && words[f]) return iv === 1 ? `매${words[f]}` : `${iv}${words[f]}마다`;
  return t;
}

// ---------- Orca ----------
async function orcaAutomations() {
  const list = await orcaCli(['automations', 'list'], 20_000);
  if (!list.ok) return { items: [], error: list.error };
  const autos = list.json?.result?.automations || [];
  const runs = await orcaCli(['automations', 'runs', '--limit', '60'], 20_000);
  const lastRun = new Map();
  const running = new Set();
  for (const r of runs.ok ? runs.json?.result?.runs || [] : []) {
    if (!lastRun.has(r.automationId)) lastRun.set(r.automationId, r);
    if (/^(running|pending|starting|queued)$/i.test(r.status || '')) running.add(r.automationId);
  }
  // what each recent run was, so the board can tell its session apart from work started by hand
  const runList = (runs.ok ? runs.json?.result?.runs || [] : []).map((r) => ({
    title: r.title || '', orcaIds: [r.chatSessionId, r.terminalSessionId].filter(Boolean),
    path: r.runContext?.path || '', provider: r.usage?.provider || '', launchedAt: toMs(r.launchedAt || r.startedAt) || 0
  }));
  return {
    runs: runList,
    names: autos.map((a) => a.name).filter(Boolean),
    items: autos.map((a) => {
      const r = lastRun.get(a.id);
      return {
        key: `orca:${a.id}`, kind: 'orca', id: a.id, name: a.name || '(이름 없음)',
        detail: a.bot ? `봇 · ${a.bot.agentSetup?.agent || a.agentId || ''}`.trim() : a.agentId || '',
        enabled: !!a.enabled, running: running.has(a.id),
        schedule: scheduleText(a.rrule, { bot: !!a.bot }), nextRunAt: a.enabled ? toMs(a.nextRunAt) || null : null,
        lastRunAt: toMs(r?.scheduledFor || a.lastRunAt) || null, lastResult: r ? r.status : null,
        lastOutput: r?.outputSnapshot?.content ? clip(r.outputSnapshot.content, 160) : '',
        ops: ['enable', 'disable', 'run']
      };
    }),
    error: ''
  };
}

// ---------- scheduled tasks ----------
async function tasks() {
  const ps = `$ErrorActionPreference='SilentlyContinue'; $o = foreach ($n in @(${TASKS.map((t) => `'${t.name}'`).join(',')})) { $t = Get-ScheduledTask -TaskName $n; if ($t) { $i = $t | Get-ScheduledTaskInfo; [pscustomobject]@{ name=$n; state=[string]$t.State; lastRun=$(if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { $null }); lastResult=$i.LastTaskResult; nextRun=$(if ($i.NextRunTime) { $i.NextRunTime.ToString('o') } else { $null }) } } }; ConvertTo-Json -Compress -InputObject @($o)`;
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 25_000 });
  let rows = [];
  try { rows = JSON.parse(r.out.trim() || '[]'); } catch { return []; }
  return rows.filter(Boolean).map((t) => {
    const def = TASKS.find((x) => x.name === t.name);
    const code = Number(t.lastResult);
    return {
      key: `task:${t.name}`, kind: 'task', id: t.name, name: def?.label || t.name, detail: def?.what || '',
      enabled: t.state !== 'Disabled', running: t.state === 'Running', schedule: def?.schedule || '',
      nextRunAt: toMs(t.nextRun) || null, lastRunAt: toMs(t.lastRun) || null,
      // 0 ok; 267009 (0x41301) still running; 267011 (0x41303) never ran
      lastResult: !t.lastRun ? null : code === 0 || code === 267009 ? 'ok' : `오류 0x${(code >>> 0).toString(16)}`,
      ops: t.name === 'AgentBoard' ? ['run'] : ['enable', 'disable', 'run']
    };
  });
}

// ---------- the hub's wiki ingest ----------
const DEFAULTS = { enabled: true, intervalMinutes: 120, model: 'sonnet', batch: 8, timeoutMinutes: 25 };
const pcConfig = () => path.join(HUB, 'config', 'pc', `${HOST}.json`);
/** ingest.* settings: defaults <- config/common.json <- config/pc/<PC>.json (as the hub reads them). */
function ingestConfig() {
  const out = { ...DEFAULTS };
  for (const f of [path.join(HUB, 'config', 'common.json'), pcConfig()]) {
    const j = readJson(f, null)?.ingest;
    if (j && typeof j === 'object') for (const k of Object.keys(DEFAULTS)) if (j[k] !== undefined && typeof j[k] === typeof DEFAULTS[k]) out[k] = j[k];
  }
  return out;
}
function ingestRunning(cfg) {
  const l = readJson(path.join(STATE, 'wiki-ingest.lock'), null);
  if (!l) return false;
  if (l.pid && !pidAlive(l.pid)) return false;
  return Date.now() - toMs(l.startedAt) < (l.timeoutMs || cfg.timeoutMinutes * MIN) + 5 * MIN;
}
function ingest() {
  if (!HUB || !fs.existsSync(path.join(HUB, 'wiki-ingest.mjs'))) return [];
  const cfg = ingestConfig();
  const st = readJson(path.join(STATE, 'wiki-ingest-state.json'), null) || {};
  const lastRun = toMs(st.lastRun);
  const next = cfg.enabled && lastRun ? Math.max(lastRun + cfg.intervalMinutes * MIN, Date.now()) : null;
  const pending = (readJson(path.join(STATE, 'wiki-pending.json'), []) || []).length;
  const last = tail(path.join(HUB, 'logs', 'wiki-ingest.log'), 40).reverse().map((l) => l.match(/^\S+\s+(done|failed)(.*)$/)).find(Boolean);
  return [{
    key: 'ingest:wiki', kind: 'ingest', id: 'wiki', name: 'AI 위키 정리', detail: `${cfg.model} · 한 번에 ${cfg.batch}개 · 기록 ${pending}개 대기`,
    enabled: !!cfg.enabled, running: ingestRunning(cfg), schedule: `${cfg.intervalMinutes}분마다 (관리 작업 때)`, nextRunAt: next,
    lastRunAt: lastRun || null, lastResult: last ? (last[1] === 'done' ? 'ok' : `실패${clip(last[2], 80)}`) : lastRun ? 'ok' : null,
    ops: ['enable', 'disable', 'run']
  }];
}
function setIngestEnabled(on) {
  const f = pcConfig();
  const j = readJson(f, {}) || {};
  j.ingest = { ...(j.ingest || {}), enabled: on };
  writeAtomic(f, JSON.stringify(j, null, 2) + '\n');   // the hub's sync carries it to its repository
}
function runIngest() {
  if (ingestRunning(ingestConfig())) throw new HttpError(409, '위키 정리가 이미 진행 중이에요');
  const child = spawn(process.execPath, ['--no-warnings', path.join(HUB, 'wiki-ingest.mjs'), '--now'], { cwd: HUB, detached: true, stdio: 'ignore', windowsHide: true });
  child.unref();
}

let cache = { at: 0, value: null, pending: null };
/** Every automation on this PC; cached 20 s (Orca CLI and PowerShell are slowish). */
export async function automations({ fresh = false } = {}) {
  const now = Date.now();
  if (!fresh && cache.value && now - cache.at < 20_000) return cache.value;
  if (!cache.pending) startAutomations();
  // an older list is shown while a new one is read (the Orca CLI and PowerShell take seconds)
  if (!fresh && cache.value) { cache.pending.catch(() => {}); return cache.value; }
  return cache.pending;
}
let generation = 0;   // a read that started before a change must not put the old state back afterwards
function startAutomations() {
  const gen = generation;
  const pending = (async () => {
    const [o, t] = await Promise.all([orcaAutomations().catch((e) => ({ items: [], error: e.message })), tasks().catch(() => [])]);
    const value = { items: [...o.items, ...t, ...ingest()], orcaError: o.error || '', orcaRuns: o.runs || [], orcaNames: o.names || [] };
    if (gen === generation) cache = { at: Date.now(), value, pending: null };
    else if (cache.pending === pending) cache.pending = null;
    return value;
  })().catch((e) => { if (cache.pending === pending) cache.pending = null; throw e; });
  cache.pending = pending;
  return pending;
}

/** Turns one automation of this PC on or off, or runs it now. */
export async function automationOp({ kind, id, op }) {
  if (!['enable', 'disable', 'run'].includes(op)) throw new HttpError(400, `모르는 동작입니다: ${op}`);
  const known = (await automations({ fresh: true })).items.find((a) => a.kind === kind && a.id === id);
  if (!known) throw new HttpError(404, '이 PC에 없는 자동화예요');
  if (!known.ops.includes(op)) throw new HttpError(400, '이 자동화에는 그 동작을 쓸 수 없어요');
  let message;
  const did = op === 'run' ? '지금 실행했어요' : op === 'enable' ? '켰어요' : '껐어요';
  if (kind === 'orca') {
    const args = op === 'run' ? ['automations', 'run', id] : ['automations', 'edit', id, op === 'enable' ? '--enabled' : '--disabled'];
    const r = await orcaCli(args, 60_000);
    if (!r.ok) throw new HttpError(502, `Orca가 거절했어요: ${r.error}`);
    message = `'${known.name}'을(를) ${did}`;
  } else if (kind === 'task') {
    const verb = { enable: 'Enable-ScheduledTask', disable: 'Disable-ScheduledTask', run: 'Start-ScheduledTask' }[op];
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${verb} -TaskName '${id.replace(/'/g, "''")}' | Out-Null; 'ok'`], { timeout: 30_000 });
    if (!r.ok || !/ok/.test(r.out)) throw new HttpError(502, `작업 스케줄러가 거절했어요: ${clip(r.err || r.out, 200)}`);
    message = `'${known.name}'을(를) ${did}`;
  } else if (kind === 'ingest') {
    if (op === 'run') { runIngest(); message = '위키 정리를 시작했어요'; }
    else { setIngestEnabled(op === 'enable'); message = `이 PC의 위키 정리를 ${did}`; }
  } else throw new HttpError(400, `모르는 자동화 종류예요: ${kind}`);
  generation++;
  cache = { at: 0, value: null, pending: null };
  log(`automation ${kind}:${id} ${op}`);
  return { ok: true, message };
}
