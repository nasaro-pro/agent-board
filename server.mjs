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
import { getLive, refresh, snapshot, automationRequest, startLive } from './lib/live.mjs';
import { observe, trayState, getPrefs, setPrefs } from './lib/events.mjs';
import { showInOrca } from './lib/orca.mjs';

const VERSION = '1.0.0';
const PUBLIC = path.join(ROOT, 'public');
const PID_FILE = path.join(STATE, 'agent-board.pid');

// ---------- single instance ----------
fs.mkdirSync(STATE, { recursive: true });
{
  let old = null;
  try { old = JSON.parse(fs.readFileSync(PID_FILE, 'utf8')); } catch { /* none */ }
  if (old?.pid && old.pid !== process.pid && pidAlive(old.pid)) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`, { signal: AbortSignal.timeout(2000) });
      if (r.ok && (await r.json()).pid === old.pid) { console.log(`already running (pid ${old.pid})`); process.exit(0); }
    } catch { /* not answering: take over */ }
  }
}
fs.writeFileSync(PID_FILE, JSON.stringify({ pid: process.pid, port: PORT }));
process.on('exit', () => { try { if (JSON.parse(fs.readFileSync(PID_FILE, 'utf8')).pid === process.pid) fs.rmSync(PID_FILE); } catch { /* gone */ } });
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

/** The app that hosts a session outside Orca. */
function hostApp(row, apps) {
  const find = (id) => apps.find((a) => a.id === id && a.focusPid);
  if (row.source === 'cli') return apps.find((a) => a.kind === 'cli' && a.agent === row.agent && a.focusPid);
  if (row.source === 'editor') {
    if (/VS Code/.test(row.sourceLabel) || row.agent === 'vscode-copilot') return find('vscode');
    if (row.agent === 'cursor') return find('cursor');
    if (row.agent === 'antigravity') return find('antigravity-ide');
    return apps.find((a) => a.kind === 'editor' && a.agent === row.agent && a.focusPid);
  }
  if (row.source === 'app') {
    if (row.agent === 'claude-chat' || row.agent === 'claude') return find('claude-desktop');
    if (row.agent === 'chatgpt') return find('chatgpt');
    if (row.agent === 'codex') return find('codex-app');
  }
  return undefined;
}

/** Where to go for a session: Orca is moved through its CLI; anything else names the window (pid). */
async function focusRow({ pc, key, bring }) {
  if (pc !== HOST) return { ok: false, message: '다른 PC의 세션은 그 PC에서만 열 수 있어요' };
  const s = await snapshot();
  const row = s.agents.find((a) => a.key === key);
  if (!row) return { ok: false, message: '목록이 바뀌었어요. 새로 고친 뒤 다시 눌러 주세요' };
  let r;
  if (row.orca) {
    r = { ...(await showInOrca(row.orca)), pid: s.apps.find((a) => a.id === 'orca')?.focusPid || 0 };
  } else if (row.hostPid) {
    r = { ok: true, message: `${row.sourceLabel || row.label} 창을 앞으로 가져왔어요`, pid: row.hostPid };
  } else {
    const app = hostApp(row, s.apps);
    r = app?.focusPid ? { ok: true, message: `${app.label} 창을 앞으로 가져왔어요`, pid: app.focusPid } : { ok: false, message: `${row.sourceLabel || row.label} 창을 찾지 못했어요 (꺼져 있을 수 있어요)`, pid: 0 };
  }
  if (bring && r.pid) await bringToFront(r.pid);
  return r;
}
async function focusApp({ pc, appId, bring }) {
  if (pc !== HOST) return { ok: false, message: '다른 PC의 앱은 그 PC에서만 열 수 있어요' };
  const app = (await snapshot()).apps.find((a) => a.id === appId);
  if (!app) return { ok: false, message: '이 앱은 지금 실행 중이 아니에요' };
  if (!app.focusPid) return { ok: false, message: app.background ? `${app.label}이(가) 창 없이 실행 중이에요` : `${app.label} 창을 찾지 못했어요` };
  if (bring) await bringToFront(app.focusPid);
  return { ok: true, message: `${app.label} 창을 앞으로 가져왔어요`, pid: app.focusPid };
}

async function live() {
  const data = await getLive();
  observe(data);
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
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new HttpError(400, 'JSON이 아니에요'); }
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
  'GET /api/prefs': () => getPrefs(),
  'POST /api/prefs': (b) => setPrefs(b.prefs)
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
  let file = path.normalize(path.join(PUBLIC, decodeURIComponent(p)));
  if (!file.startsWith(PUBLIC + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC, 'index.html');
  return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
}

const server = http.createServer((req, res) => { handle(req, res).catch((e) => { log(`handler: ${e.stack}`); try { send(res, 500, { error: '서버 오류' }); } catch { /* closed */ } }); });
server.keepAliveTimeout = 5000;
server.on('error', (e) => { log(`cannot listen on 127.0.0.1:${PORT}: ${e.message}`); console.error(e.message); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  log(`started pid ${process.pid} on http://127.0.0.1:${PORT}${HUB ? ` (hub ${HUB})` : ' (no hub)'}`);
  console.log(`agent-board: http://127.0.0.1:${PORT}`);
  startLive();
});
