// Automations on this PC, and turning them on, off or running them now:
//   orca   Orca automations and bots (orca automations list/runs/edit/run)
//   task   every Windows Task Scheduler task outside \Microsoft\: the person's own first (group 'mine'), the ones
//          programs installed for themselves (updaters, helpers) as group 'program', which the board folds away
//   claude Claude desktop app scheduled tasks (read from its data folder; changed only in the app, so 'open')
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
  { name: 'AgentBoard-Watch', label: 'AgentBoard-Watch', what: '꺼지거나 멈춘 현황판을 다시 켬', schedule: '5분마다' },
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
// Every task outside \Microsoft\, with what it runs and its triggers, in one PowerShell call.
const TASKS_PS = `$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8
$o = foreach ($t in (Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\\Microsoft\\*' })) {
  $i = $t | Get-ScheduledTaskInfo; $a = @($t.Actions)[0]
  $trig = foreach ($g in @($t.Triggers)) { if (-not $g) { continue }
    [pscustomobject]@{ type=$g.CimClass.CimClassName; at=$(if ($g.StartBoundary) { [string]$g.StartBoundary } else { $null });
      every=$(if ($g.Repetition -and $g.Repetition.Interval) { [string]$g.Repetition.Interval } else { $null });
      days=$(if ($g.DaysInterval) { [int]$g.DaysInterval } else { $null }); state=$(if ($g.StateChange) { [int]$g.StateChange } else { $null }); on=[bool]$g.Enabled } }
  [pscustomobject]@{ name=$t.TaskName; path=$t.TaskPath; author=[string]$t.Author; desc=[string]$t.Description; user=[string]$t.Principal.UserId;
    exec=$(if ($a -and $a.Execute) { [string]$a.Execute } else { '' }); args=$(if ($a -and $a.Arguments) { [string]$a.Arguments } else { '' });
    state=[string]$t.State; lastRun=$(if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { $null });
    lastResult=$i.LastTaskResult; nextRun=$(if ($i.NextRunTime) { $i.NextRunTime.ToString('o') } else { $null }); triggers=@($trig) } }
ConvertTo-Json -Compress -Depth 4 -InputObject @($o)`;

const SCRIPT_HOSTS = /\\(wscript|cscript|powershell|pwsh|cmd|node|python|pythonw|py|conhost|bash)\.exe"?$/i;
const SYSTEM_DIRS = /^"?[a-z]:\\(program files( \(x86\))?|programdata|windows)\\/i;
/** A task the person (or an AI working for them) made, as against one a program installed for itself:
 *  in the root folder, written by nobody or by this user, and running a script or something outside the
 *  program and system folders. Program updaters carry their company as author or live in Program Files. */
export function isOwnTask(t, user = process.env.USERNAME || '') {
  if (TASKS.some((x) => x.name === t.name)) return true;
  if (t.path !== '\\' || !t.exec) return false;
  const author = String(t.author || '').trim();
  const me = new RegExp(`^(.*\\\\)?${user.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
  if (author && !me.test(author)) return false;
  const exe = String(t.exec).trim();
  return SCRIPT_HOSTS.test(exe) || !SYSTEM_DIRS.test(exe.replace(/^%[^%]+%/, (v) => process.env[v.slice(1, -1)] || v));
}

const hhmm = (s) => { const m = String(s || '').match(/T(\d\d):(\d\d)/); return m ? `${m[1]}:${m[2]}` : ''; };
/** "PT10M" -> 10분, "PT2H" -> 2시간, "P1D" -> 1일 */
function span(iso) {
  const m = String(iso || '').match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/);
  if (!m) return '';
  return [m[1] && `${m[1]}일`, m[2] && `${m[2]}시간`, m[3] && `${m[3]}분`, m[4] && `${m[4]}초`].filter(Boolean).join(' ');
}
const STATE_CHANGE = { 1: '콘솔 연결 때', 2: '콘솔 연결 해제 때', 3: '원격 연결 때', 4: '원격 해제 때', 7: '잠글 때', 8: '잠금 해제할 때' };
/** The triggers in words, e.g. "매일 09:00·13:00·16:00 · 로그온할 때 · 잠금 해제할 때". */
export function triggerText(triggers) {
  const daily = [], other = [];
  for (const g of triggers || []) {
    if (!g || g.on === false) continue;
    const kind = String(g.type || '').replace(/^MSFT_Task|Trigger$/g, '');
    const every = span(g.every);
    if (kind === 'Daily') { if (every) other.push(`${hhmm(g.at)}부터 ${every}마다`); else daily.push(hhmm(g.at)); }
    else if (kind === 'Time') other.push(every ? `${every}마다` : `한 번 ${String(g.at || '').slice(0, 10)} ${hhmm(g.at)}`);
    else if (kind === 'Weekly') other.push(`매주 ${hhmm(g.at)}`);
    else if (kind === 'Monthly' || kind === 'MonthlyDOW') other.push(`매월 ${hhmm(g.at)}`);
    else if (kind === 'Logon') other.push(every ? `로그온 후 ${every}마다` : '로그온할 때');
    else if (kind === 'Boot') other.push('부팅할 때');
    else if (kind === 'Idle') other.push('유휴 상태일 때');
    else if (kind === 'Event') other.push('이벤트가 생길 때');
    else if (kind === 'SessionStateChange') other.push(STATE_CHANGE[g.state] || '세션이 바뀔 때');
    else if (kind === 'Registration') other.push('등록할 때');
    else if (kind) other.push(kind);
  }
  const days = daily.filter(Boolean);
  return [days.length ? `매일 ${days.join('·')}` : '', ...new Set(other)].filter(Boolean).join(' · ');
}
const shortExec = (t) => {
  const exe = String(t.exec || '').replace(/"/g, '');
  const arg = String(t.args || '').match(/[^"\s]+\.(vbs|ps1|mjs|js|py|bat|cmd)\b/i)?.[0] || '';
  // no script file: the arguments, with quoted paths cut to their last part
  const rest = arg ? path.basename(arg) : clip(String(t.args || '').replace(/"[^"]*[\\/]([^"\\/]+)"/g, '$1').replace(/\s+/g, ' ').trim(), 60);
  return [path.basename(exe), rest].filter(Boolean).join(' ');
};

async function tasks() {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', TASKS_PS], { timeout: 40_000 });
  let rows = [];
  try { rows = JSON.parse(r.out.trim() || '[]'); } catch { return []; }
  return rows.filter((t) => t && t.name).map((t) => {
    const def = TASKS.find((x) => x.name === t.name);
    const code = Number(t.lastResult);
    const own = isOwnTask(t);
    const id = `${t.path || '\\'}${t.name}`;
    const desc = String(t.desc || '').replace(/\s+/g, ' ').trim();
    return {
      key: `task:${id}`, kind: 'task', id, group: own ? 'mine' : 'program',
      name: def?.label || t.name,
      detail: def?.what || [clip(desc, 120), shortExec(t)].filter(Boolean).join(' · ') || (t.author ? `만든 곳: ${t.author}` : ''),
      enabled: t.state !== 'Disabled', running: t.state === 'Running', schedule: triggerText(t.triggers) || def?.schedule || '',
      nextRunAt: toMs(t.nextRun) || null, lastRunAt: toMs(t.lastRun) || null,
      // 0 ok; 267009 (0x41301) still running; 267011 (0x41303) never ran
      lastResult: !t.lastRun ? null : code === 0 || code === 267009 ? 'ok' : `오류 0x${(code >>> 0).toString(16)}`,
      ops: t.name === 'AgentBoard' ? ['run'] : ['enable', 'disable', 'run']
    };
  }).sort((a, b) => (a.group === b.group ? 0 : a.group === 'mine' ? -1 : 1)
    || a.name.localeCompare(b.name));
}

// ---------- Claude desktop app scheduled tasks ----------
// The app keeps them per account and space in <LOCALAPPDATA>\Claude-Data\<package>\{claude-code-sessions,
// local-agent-mode-sessions}\<account>\<space>\scheduled-tasks.json ({ scheduledTasks: [...] }).
function claudeAppTasks() {
  const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  const files = [];
  const walk = (dir, depth) => {
    let list = [];
    try { list = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const d of list) {
      const p = path.join(dir, d.name);
      if (d.isFile() && d.name === 'scheduled-tasks.json') files.push(p);
      else if (d.isDirectory() && depth < 5) walk(p, depth + 1);
    }
  };
  walk(base, 0);
  const seen = new Set();
  const out = [];
  for (const f of files) {
    const mode = f.includes('local-agent-mode-sessions') ? 'Cowork' : 'Code';
    for (const t of readJson(f, null)?.scheduledTasks || []) {
      if (!t || typeof t !== 'object' || !t.id || seen.has(t.id)) continue;
      seen.add(t.id);
      const when = t.cronHumanReadable || (t.cronExpression ? `cron ${t.cronExpression}` : t.fireAt ? `한 번 ${new Date(t.fireAt).toLocaleString('ko-KR')}` : '');
      out.push({
        key: `claude:${t.id}`, kind: 'claude', id: t.id, name: t.title || t.name || t.id,
        detail: [`Claude 앱 (${mode})`, clip(String(t.description || t.prompt || '').replace(/\s+/g, ' '), 120)].filter(Boolean).join(' · '),
        enabled: t.enabled !== false && !t.pausedByClaudeAt, running: false, schedule: when,
        nextRunAt: toMs(t.nextRunAt) || null, lastRunAt: toMs(t.lastRunAt) || null, lastResult: null,
        ops: [], openApp: 'claude-desktop'
      });
    }
  }
  return out;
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
    const value = { items: [...o.items, ...t, ...claudeAppTasks(), ...ingest()], orcaError: o.error || '', orcaRuns: o.runs || [], orcaNames: o.names || [] };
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
    const at = id.lastIndexOf('\\');   // id is the task's path and name, e.g. \SoftLanding\...\Name or \KakaoDigest
    const q = (v) => `'${v.replace(/'/g, "''")}'`;
    const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$ErrorActionPreference='Stop'; ${verb} -TaskPath ${q(id.slice(0, at + 1) || '\\')} -TaskName ${q(id.slice(at + 1))} | Out-Null; 'ok'`], { timeout: 30_000 });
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
