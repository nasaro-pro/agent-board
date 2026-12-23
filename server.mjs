// agent-board: a small local server with the board's data and its page.
//
//   node --no-warnings server.mjs        start (one copy per PC; a second one exits)
//   http://127.0.0.1:47393               (AGENT_BOARD_PORT to change)
//
// The taskbar app (tray/AgentBoard.exe) starts it, shows the page in its pop-up and polls /api/tray for
// its icon and notifications. Listens on 127.0.0.1 only; requests must name this host, and every
// change needs a JSON body plus the X-Agent-Board header, so other web pages cannot post to it.

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { ROOT, HUB, HOST, STATE, PORT } from './lib/paths.mjs';
import { log, pidAlive, HttpError } from './lib/util.mjs';
import { getLive, refresh, snapshot, automationRequest, startLive, sessionFiles } from './lib/live.mjs';
import { observe, trayState, getPrefs, setPrefs } from './lib/events.mjs';
import { rooms as inboxRooms, roomNotices, markRead, markAllRead, leave as leaveRoom, watchAutomations } from './lib/inbox.mjs';
import { recentMessages } from './lib/transcripts.mjs';
import { createAsk, getAsk, answerAsk } from './lib/asks.mjs';
import { showInOrca, reopenInOrca, sendToAgent, readAgent, startOrca } from './lib/orca.mjs';
import { launchApp, openInEditor } from './lib/apps.mjs';
import { getSettings, setHubSettings } from './lib/settings.mjs';

const VERSION = '1.0.0';
const PUBLIC = path.join(ROOT, 'public');
const PID_FILE = path.join(STATE, 'agent-board.pid');

// ---------- single instance ----------
// AGENT_BOARD_REPLACE=<pid>: the taskbar app got no answer from that copy for five minutes. It is ended only
// when the pid file names it too, so another program holding the port is never touched.
fs.mkdirSync(STATE, { recursive: true });
const replace = Number(process.env.AGENT_BOARD_REPLACE) || 0;
delete process.env.AGENT_BOARD_REPLACE;
{
  let old = null;
  try { old = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch { /* none */ }
  if (old?.pid && old.pid !== process.pid && pidAlive(old.pid)) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`, { signal: AbortSignal.timeout(2000) });
      if (r.ok && (await r.json()).pid === old.pid) { console.log(`already running (pid ${old.pid})`); process.exit(0); }
    } catch { /* not answering */ }
  }
  if (replace) {
    if (old?.pid !== replace) { log(`not replacing pid ${replace}: the pid file names ${old?.pid ?? 'nobody'}`); process.exit(1); }
    try { process.kill(replace); } catch { /* gone already */ }
    for (let i = 0; i < 50 && pidAlive(replace); i++) await new Promise((r) => setTimeout(r, 200));
    log(`replaced pid ${replace}: it had stopped answering`);
  }
}
// The pid file is written once this copy holds the port (server.listen below): a copy that cannot listen
// (another one still has the port but was slow to answer) must leave the running one's file alone.
const claimPidFile = () => {
  fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port: PORT }));
  process.on('exit', () => { try { if (JSON.parse(fs.readFileSync(PID_FILE, 'utf8')).pid === process.pid) fs.rmSync(PID_FILE); } catch { /* gone */ } });
};
for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => process.exit(0));
process.on('uncaughtException', (e) => log(`uncaught: ${e.stack || e.message}`));
process.on('unhandledRejection', (e) => log(`unhandled: ${e?.stack || e}`));

// ---------- bringing a window forward (only when no taskbar app asks: it does this itself) ----------
const POWERSHELL = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
function bringToFront(pid) {
  const script = `Add-Type -Namespace AB -Name W -MemberDefinition '[DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h); [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr h, int n); [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] public static extern void keybd_event(byte b, byte s, uint f, UIntPtr e);'
$h = (Get-Process -Id ${Number(pid)}).MainWindowHandle
if ($h -eq [IntPtr]::Zero) { 'nowindow'; exit }
if ([AB.W]::IsIconic($h)) { [void][AB.W]::ShowWindowAsync($h, 9) }
[AB.W]::keybd_event(0x12, 0, 0, [UIntPtr]::Zero); [AB.W]::keybd_event(0x12, 0, 2, [UIntPtr]::Zero)
if ([AB.W]::SetForegroundWindow($h)) { 'ok' } else { 'denied' }`;
  return new Promise((resolve) => execFile(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', script], { timeout: 15_000, windowsHide: true }, (_e, out) => resolve(/ok/.test(String(out)))));
}

/** The editor a session ran in (extension sessions remember theirs; older rows go by agent). */
function editorOf(row) {
  if (row.source !== 'editor') return null;
  return row.editor || (row.agent === 'vscode-copilot' || /VS Code/.test(row.sourceLabel) ? 'vscode' : row.agent === 'cursor' ? 'cursor' : row.agent === 'antigravity' ? 'antigravity-ide' : row.agent === 'kiro' ? 'kiro' : null);
}

/** The app that hosts a session outside Orca. */
function hostApp(row, apps) {
  if (row.source === 'cli') return apps.find((a) => a.kind === 'cli' && a.agent === row.agent && a.focusPid);
  if (row.source === 'editor') {
    const id = editorOf(row);
    return apps.find((a) => (id ? a.id === id : a.kind === 'editor' && a.agent === row.agent) && a.focusPid);
  }
  const find = (id) => apps.find((a) => a.id === id && a.focusPid);
  if (row.source === 'app') {
    if (row.agent === 'claude-chat' || row.agent === 'claude') return find('claude-desktop');
    if (row.agent === 'chatgpt') return find('chatgpt');
    if (row.agent === 'codex') return find('codex-app');
  }
  return undefined;
}

// ---------- opening a session again in the app it ran in ----------
const RESUME = { claude: (id) => ['--resume', id], codex: (id) => ['resume', id], copilot: (id) => [`--resume=${id}`], opencode: (id) => ['-s', id] };
const CLI_APP = { claude: 'claude-cli', codex: 'codex-cli', copilot: 'copilot-cli', opencode: 'opencode-cli', gemini: 'gemini-cli', grok: 'grok-cli', kilo: 'kilo-cli', amp: 'amp-cli', antigravity: 'antigravity-cli', kiro: 'kiro-cli' };
async function reopen(row) {
  try {
    if (row.source === 'cli') {
      // the id goes into a command line: only an id-shaped one
      const args = /^[A-Za-z0-9_-]{6,100}$/.test(row.sessionId || '') && RESUME[row.agent] ? RESUME[row.agent](row.sessionId) : [];
      const r = await launchApp(CLI_APP[row.agent], { cwd: row.cwd, args });
      return { ...r, message: args.length ? `${row.label} 세션을 새 터미널 창에서 이어 열었어요` : r.message };
    }
    if (row.source === 'editor') {
      const app = editorOf(row);
      if (app) return await openInEditor(app, { cwd: row.cwd, claudeSession: row.agent === 'claude' ? row.sessionId : null });
    }
    if (row.source === 'app') {
      const app = row.agent === 'claude-chat' || row.agent === 'claude' ? 'claude-desktop' : row.agent === 'chatgpt' || row.agent === 'codex' ? 'codex-app' : null;
      if (app) return await launchApp(app);
    }
  } catch (e) { return { ok: false, message: e.message }; }
  return { ok: false, message: '이 세션을 다시 열 앱을 찾지 못했어요' };
}

/** Where to go for a session: Orca is moved through its CLI; an open session names its window (pid);
 *  a closed one (or one whose window is gone) is opened again in the app it ran in. */
async function focusRow({ pc, key, bring }) {
  if (pc !== HOST) return { ok: false, message: '다른 PC의 세션은 그 PC에서만 열 수 있어요' };
  const s = await snapshot();
  const row = s.agents.find((a) => a.key === key);
  if (!row) return { ok: false, message: '목록이 바뀌었어요. 새로 고친 뒤 다시 눌러 주세요' };
  let r, how;
  const editor = editorOf(row);
  if (row.orca) {
    how = 'orca';
    if (!s.apps.some((a) => a.id === 'orca' && a.running)) await startOrca();
    r = { ...(await showInOrca(row.orca)), pid: s.apps.find((a) => a.id === 'orca' && a.running)?.focusPid || 0 };
  } else if (row.state === 'closed' && row.source === 'orca') {
    // an Orca chat whose tab was closed: Orca opens it again, by the session Orca's database links it to
    how = 'orca reopen';
    if (!s.apps.some((a) => a.id === 'orca' && a.running)) await startOrca();
    r = { ...(await reopenInOrca(row.sessionId)), pid: s.apps.find((a) => a.id === 'orca' && a.running)?.focusPid || 0 };
  } else if (row.state === 'closed') {
    how = 'reopen';
    r = await reopen(row);
  } else if (editor && row.cwd) {
    // an open editor session: the editor brings up the window with its folder and shows the conversation there
    how = 'editor';
    const app = hostApp(row, s.apps);
    r = { ...(await reopen(row)), pid: row.hostPid || app?.focusPid || 0 };
  } else if (row.hostPid) {
    how = 'window';
    r = { ok: true, message: `${row.sourceLabel || row.label} 창을 앞으로 가져왔어요`, pid: row.hostPid };
  } else {
    const app = hostApp(row, s.apps);
    how = app?.focusPid ? 'app window' : 'reopen';
    r = app?.focusPid ? { ok: true, message: `${app.label} 창을 앞으로 가져왔어요`, pid: app.focusPid } : await reopen(row);
  }
  log(`go ${row.state} ${row.source}/${row.agent}${editor ? ` in ${editor}` : ''}: ${how} -> ${r.ok ? 'ok' : 'failed'}${r.pid ? ` (window of pid ${r.pid})` : ''}${r.ok ? '' : `: ${r.message}`}`);
  if (bring && r.pid) await bringToFront(r.pid);
  return r;
}
async function focusApp({ pc, appId, bring }) {
  if (pc !== HOST) return { ok: false, message: '다른 PC의 앱은 그 PC에서만 열 수 있어요' };
  const app = (await snapshot()).apps.find((a) => a.id === appId);
  if (!app) return { ok: false, message: '이 PC에 없는 앱이에요' };
  if (!app.running) { const r = await launchApp(appId); refresh().catch(() => {}); return r; }
  if (!app.focusPid) return { ok: false, message: app.background ? `${app.label}이(가) 창 없이 실행 중이에요` : `${app.label} 창을 찾지 못했어요` };
  if (bring) await bringToFront(app.focusPid);
  return { ok: true, message: `${app.label} 창을 앞으로 가져왔어요`, pid: app.focusPid };
}

async function live() {
  const data = await getLive();
  observe(data);
  try { watchAutomations(data.pcs.find((p) => p.local)?.automations?.items); } catch (e) { log(`automation watch: ${e.message}`); }
  return data;
}

// ---------- HTTP ----------
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json; charset=utf-8' };
const HEADERS = {
  'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"
};
function send(res, status, body, type = 'application/json; charset=utf-8') {
  res.writeHead(status, { 'Content-Type': type, ...HEADERS });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}
async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 256 * 1024) throw new HttpError(413, '요청이 너무 커요'); chunks.push(c); }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'JSON이 아니에요'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'JSON 객체로 보내 주세요');
  return body;
}
const s = (v) => String(v ?? '');
const routes = {
  'GET /api/ping': () => ({ ok: true, pid: process.pid, version: VERSION, host: HOST, hub: !!HUB }),
  'GET /api/live': () => live(),
  'POST /api/refresh': async () => { await refresh(); return live(); },
  'GET /api/tray': async (q) => trayState(await live(), q.get('since')),
  'POST /api/automation': (b) => automationRequest({ pc: s(b.pc), kind: s(b.kind), id: s(b.id), op: s(b.op) }),
  'POST /api/focus': (b) => focusRow({ pc: s(b.pc), key: s(b.key), bring: !!b.bring }),
  'POST /api/focus-app': (b) => focusApp({ pc: s(b.pc), appId: s(b.appId), bring: !!b.bring }),
  'GET /api/conversation': async (q) => {
    const key = s(q.get('key'));
    const row = (await snapshot()).agents.find((a) => a.key === key);
    if (row?.orca) return readAgent(row.orca.orcaSessionId);
    // a session outside Orca: its own file (the 알림 tab shows its latest messages)
    const f = sessionFiles.get(key);
    if (!f) throw new HttpError(404, '이 세션의 대화 기록을 찾지 못했어요');
    return { ok: true, entries: recentMessages(f.kind, f.file, 16), state: row?.state || '' };
  },
  'GET /api/inbox': () => inboxRooms(),
  'GET /api/inbox/room': (q) => ({ room: s(q.get('id')), notices: roomNotices(s(q.get('id')), Math.min(2000, Number(q.get('limit')) || 300)) }),
  'POST /api/inbox/read': (b) => markRead(s(b.room)),
  'POST /api/inbox/read-all': () => markAllRead(),
  'POST /api/inbox/leave': (b) => leaveRoom(s(b.room)),
  'POST /api/ask': (b) => createAsk(b),
  'GET /api/ask': (q) => getAsk(s(q.get('id'))),
  'POST /api/ask/answer': (b) => answerAsk(s(b.id), s(b.answer)),
  'POST /api/send': async (b) => {
    if (s(b.pc) !== HOST) throw new HttpError(400, '다른 PC의 세션에는 그 PC에서 보내야 해요');
    const text = s(b.text).trim();
    if (!text) throw new HttpError(400, '보낼 내용이 없어요');
    if (text.length > 8000) throw new HttpError(413, '메시지가 너무 길어요 (8000자까지)');
    const row = (await snapshot()).agents.find((a) => a.key === s(b.key));
    if (!row?.orca) throw new HttpError(400, 'Orca 밖 세션은 그 앱에서 보내야 해요');
    const r = await sendToAgent(row.orca, text, !!b.now);
    refresh().catch(() => {});
    return r;
  },
  'GET /api/prefs': () => getPrefs(),
  'POST /api/prefs': (b) => setPrefs(b.prefs),
  'GET /api/settings': () => getSettings(),
  'POST /api/settings': (b) => setHubSettings(b.values)
};

async function handle(req, res) {
  const host = String(req.headers.host || '').toLowerCase();
  if (host !== `127.0.0.1:${PORT}` && host !== `localhost:${PORT}`) return send(res, 421, { error: `http://127.0.0.1:${PORT} 로 여세요` });
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;
  if (p.startsWith('/api/')) {
    const route = routes[`${req.method} ${p}`];
    if (!route) return send(res, 404, { error: '없는 API예요' });
    try {
      if (req.method === 'POST') {
        if (!/^application\/json/i.test(req.headers['content-type'] || '') || req.headers['x-agent-board'] !== '1') throw new HttpError(403, '이 화면에서만 바꿀 수 있어요');
        const origin = req.headers.origin;
        if (origin && origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`) throw new HttpError(403, '다른 사이트의 요청은 받지 않아요');
        return send(res, 200, (await route(await readBody(req))) ?? {});
      }
      return send(res, 200, (await route(url.searchParams)) ?? {});
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status >= 500) log(`${req.method} ${p} failed: ${e.stack || e.message}`);
      return send(res, status, { error: e.message || String(e) });
    }
  }
  if (req.method !== 'GET') return send(res, 405, { error: '허용되지 않는 요청이에요' });
  let rel;
  try { rel = decodeURIComponent(p); } catch { return send(res, 400, { error: '주소가 잘못됐어요' }); }
  let file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
}

const server = http.createServer((req, res) => { handle(req, res).catch((e) => { log(`handler: ${e.stack}`); try { send(res, 500, { error: '서버 오류' }); } catch { /* closed */ } }); });
server.keepAliveTimeout = 5000;
server.on('error', (e) => { log(`cannot listen on 127.0.0.1:${PORT}: ${e.message}`); console.error(e.message); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  claimPidFile();
  log(`started pid ${process.pid} on http://127.0.0.1:${PORT}${HUB ? ` (hub ${HUB})` : ' (no hub)'}`);
  console.log(`agent-board: http://127.0.0.1:${PORT}`);
  startLive();
});
