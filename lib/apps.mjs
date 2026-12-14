// Which AI apps and agent CLIs are running on this PC, from one process list (PowerShell, cached).
// Command lines are read only to tell apps apart; they never leave this file (they can hold secrets).

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { run, HttpError, log } from './util.mjs';
import { MIN, HOME, LOCALAPPDATA, clip } from './common.mjs';

/**
 * kind: orca | editor (an editor with AI chat) | chat (a chat app) | cli (an agent CLI).
 * agent: the board agent id whose sessions this app hosts, when there is one.
 */
const CATALOG = [
  { id: 'orca', label: 'Orca', kind: 'orca', agent: null, test: (p) => p.name === 'orca.exe' && !/\\resources\\bin\\/i.test(p.path) },
  { id: 'vscode', label: 'VS Code', kind: 'editor', agent: 'vscode-copilot', test: (p) => p.name === 'code.exe' && /microsoft vs code/i.test(p.path) },
  { id: 'cursor', label: 'Cursor', kind: 'editor', agent: 'cursor', test: (p) => p.name === 'cursor.exe' },
  { id: 'antigravity-ide', label: 'Antigravity IDE', kind: 'editor', agent: 'antigravity', test: (p) => p.name === 'antigravity ide.exe' || (/\\antigravity ide\\/i.test(p.path) && /\.exe$/.test(p.name)) },
  { id: 'kiro', label: 'Kiro', kind: 'editor', agent: 'kiro', test: (p) => p.name === 'kiro.exe' },
  { id: 'windsurf', label: 'Windsurf', kind: 'editor', test: (p) => p.name === 'windsurf.exe' },
  { id: 'claude-desktop', label: 'Claude 앱', kind: 'chat', agent: 'claude-chat', test: (p) => p.name === 'claude.exe' && /anthropicclaude|\\windowsapps\\[^\\]*claude|\\claude\\app-/i.test(p.path) },
  { id: 'chatgpt', label: 'ChatGPT 앱', kind: 'chat', agent: 'chatgpt', test: (p) => p.name === 'chatgpt.exe' },
  { id: 'codex-app', label: 'Codex 앱', kind: 'chat', agent: 'codex', test: (p) => p.name === 'codex.exe' && /windowsapps|\\programs\\codex|openai\.codex/i.test(p.path) },
  { id: 'ms-copilot', label: 'Microsoft Copilot', kind: 'chat', test: (p) => p.name === 'copilotapp.exe' || (p.name === 'copilot.exe' && /microsoft\.copilot|\\microsoft\\copilot/i.test(p.path)) },
  { id: 'perplexity', label: 'Perplexity', kind: 'chat', test: (p) => p.name === 'perplexity.exe' },
  // agent CLIs (native binaries, or Node running the npm package)
  { id: 'claude-ext', label: 'Claude Code (에디터 확장)', kind: 'cli', agent: 'claude', test: (p) => p.name === 'claude.exe' && /\\extensions\\anthropic\.claude-code/i.test(p.path) },
  { id: 'claude-cli', label: 'Claude Code', kind: 'cli', agent: 'claude', test: (p) => (p.name === 'claude.exe' && !/anthropicclaude|\\windowsapps\\|\\claude\\app-|\\extensions\\/i.test(p.path)) || (p.name === 'node.exe' && /@anthropic-ai[\\/]claude-code/i.test(p.cmd)) },
  { id: 'codex-cli', label: 'Codex CLI', kind: 'cli', agent: 'codex', test: (p) => (p.name === 'codex.exe' && !/windowsapps|\\programs\\codex|openai\.codex/i.test(p.path)) || (p.name === 'node.exe' && /@openai[\\/]codex/i.test(p.cmd)) },
  { id: 'gemini-cli', label: 'Gemini CLI', kind: 'cli', agent: 'gemini', test: (p) => p.name === 'node.exe' && /@google[\\/]gemini-cli|[\\/]gemini(\.js)?["\s]/i.test(p.cmd) },
  { id: 'copilot-cli', label: 'Copilot CLI', kind: 'cli', agent: 'copilot', test: (p) => (p.name === 'node.exe' && /@github[\\/]copilot/i.test(p.cmd)) || (p.name === 'copilot.exe' && /@github|\\\.copilot\\|npm/i.test(p.path)) },
  { id: 'opencode-cli', label: 'OpenCode', kind: 'cli', agent: 'opencode', test: (p) => p.name === 'opencode.exe' || (p.name === 'node.exe' && /opencode-ai/i.test(p.cmd)) },
  { id: 'antigravity-cli', label: 'Antigravity CLI', kind: 'cli', agent: 'antigravity', test: (p) => /^(agy|antigravity-cli)\.exe$/.test(p.name) },
  { id: 'grok-cli', label: 'Grok Build', kind: 'cli', agent: 'grok', test: (p) => p.name === 'grok.exe' },
  { id: 'kiro-cli', label: 'Kiro CLI', kind: 'cli', agent: 'kiro', test: (p) => p.name === 'kiro-cli.exe' },
  { id: 'kilo-cli', label: 'Kilo', kind: 'cli', agent: 'kilo', test: (p) => p.name === 'kilo.exe' || (p.name === 'node.exe' && /@kilocode[\\/]cli/i.test(p.cmd)) },
  { id: 'amp-cli', label: 'Amp', kind: 'cli', agent: 'amp', test: (p) => p.name === 'amp.exe' || (p.name === 'node.exe' && /@sourcegraph[\\/]amp/i.test(p.cmd)) }
];

const PS = `$ErrorActionPreference='SilentlyContinue'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$win = @{}; Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { $win[$_.Id] = 1 }
$o = Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,CreationDate | ForEach-Object {
  $c = [string]$_.CommandLine; if ($c.Length -gt 400) { $c = $c.Substring(0, 400) }
  [pscustomobject]@{ i = $_.ProcessId; p = $_.ParentProcessId; n = [string]$_.Name; x = [string]$_.ExecutablePath; c = $c; w = [bool]$win[[int]$_.ProcessId]; t = $(if ($_.CreationDate) { $_.CreationDate.ToString('o') } else { $null }) }
}
ConvertTo-Json -Compress -Depth 2 -InputObject @($o)`;

let cache = { at: 0, value: null, pending: null };

async function scan() {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', PS], { timeout: 30_000 });
  let rows = [];
  try { rows = JSON.parse(r.out.trim() || '[]'); } catch { return null; }
  return rows.map((x) => ({ pid: x.i, ppid: x.p, name: String(x.n || '').toLowerCase(), path: x.x || '', cmd: x.c || '', window: !!x.w, started: x.t ? Date.parse(x.t) : 0 }));
}

/** The process list, at most every 15 s; a slow scan never holds a caller up once one exists. */
export async function processes() {
  const now = Date.now();
  if (cache.value && now - cache.at < 15_000) return cache.value;
  if (!cache.pending) {
    cache.pending = scan().then((v) => { if (v) cache = { at: Date.now(), value: v, pending: null }; else cache.pending = null; return v; }, () => { cache.pending = null; return null; });
  }
  if (cache.value && now - cache.at < 5 * MIN) return cache.value;
  return (await cache.pending) || cache.value || [];
}

/** Apps running now: one row per app, with its instances (top-level processes), and the windowed pid to bring forward. */
export function appsOf(procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const found = new Map();
  for (const p of procs) {
    const app = CATALOG.find((a) => a.test(p));
    if (!app) continue;
    const parent = byPid.get(p.ppid);
    const top = !parent || !app.test(parent);   // helpers of the same app are not new instances
    const rec = found.get(app.id) || { id: app.id, label: app.label, kind: app.kind, agent: app.agent || null, instances: 0, windows: 0, processes: 0, focusPid: 0, insideOrca: 0, started: 0, pids: [] };
    rec.processes++;
    if (p.window) rec.windows++;
    if (top) {
      if (app.kind === 'cli') rec.instances++;
      rec.pids.push(p.pid);
      if (!rec.started || (p.started && p.started < rec.started)) rec.started = p.started;
      if (app.kind === 'cli') {
        // where it runs: the first ancestor with a window (a terminal, an editor, Orca)
        const host = windowedAncestor(p, byPid);
        if (host?.name === 'orca.exe') rec.insideOrca++;
        if (host && !rec.focusPid) rec.focusPid = host.pid;
      }
    }
    if (p.window && app.kind !== 'cli' && !rec.focusPid) rec.focusPid = p.pid;
    found.set(app.id, rec);
  }
  // an app with windows counts its windows; one running with none (a tray app) counts as one, in the background
  for (const rec of found.values()) if (rec.kind !== 'cli') { rec.instances = Math.max(1, rec.windows); rec.background = rec.windows === 0; }
  return [...found.values()];
}

/** The window that hosts a process (its terminal, editor or Orca), for bringing it to the front. */
export function hostWindow(pid, procs) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  const p = byPid.get(pid);
  if (!p) return null;
  const host = windowedAncestor(p, byPid);
  return host ? { pid: host.pid, name: host.name } : null;
}

function windowedAncestor(p, byPid) {
  let cur = byPid.get(p.ppid), orca = null;
  for (let i = 0; cur && i < 12; i++) {
    if (cur.window) return cur;
    if (cur.name === 'orca.exe' && !orca) orca = cur;   // an Orca helper (no window): Orca's own window is what to bring up
    cur = byPid.get(cur.ppid);
  }
  if (!orca) return null;
  for (const q of byPid.values()) if (q.name === 'orca.exe' && q.window) return q;
  return orca;
}

// ---------- installed apps, and opening them ----------
// Apps with a window are found in the Start menu (Get-StartApps: works for installed and Store apps) and
// opened through it; agent CLIs are found on PATH and opened in their own Windows Terminal window.
const GUI = [
  { id: 'orca', label: 'Orca', kind: 'orca', name: /^Orca$/ },
  { id: 'vscode', label: 'VS Code', kind: 'editor', name: /^Visual Studio Code$/ },
  { id: 'cursor', label: 'Cursor', kind: 'editor', name: /^Cursor$/ },
  { id: 'antigravity-ide', label: 'Antigravity IDE', kind: 'editor', name: /^Antigravity IDE$/ },   // the Start menu's "Antigravity" is another app
  { id: 'kiro', label: 'Kiro', kind: 'editor', name: /^Kiro$/ },
  { id: 'windsurf', label: 'Windsurf', kind: 'editor', name: /^Windsurf$/ },
  { id: 'claude-desktop', label: 'Claude 앱', kind: 'chat', name: /^Claude$/ },
  { id: 'codex-app', label: 'ChatGPT · Codex 앱', kind: 'chat', name: /^(ChatGPT|Codex)$/, also: ['chatgpt'] },
  { id: 'ms-copilot', label: 'Microsoft Copilot', kind: 'chat', name: /^(Microsoft )?Copilot$/, appIdRe: /^Microsoft.Copilot/ },
  { id: 'm365-copilot', label: 'Microsoft 365 Copilot', kind: 'chat', name: /^(Microsoft 365 )?Copilot$/, appIdRe: /OfficeHub/ },
  { id: 'perplexity', label: 'Perplexity', kind: 'chat', name: /^Perplexity$/ }
];
const CLI = [
  ['claude-cli', 'claude', 'Claude Code'], ['codex-cli', 'codex', 'Codex CLI'], ['gemini-cli', 'gemini', 'Gemini CLI'], ['copilot-cli', 'copilot', 'Copilot CLI'],
  ['opencode-cli', 'opencode', 'OpenCode'], ['grok-cli', 'grok', 'Grok Build'], ['kilo-cli', 'kilo', 'Kilo'], ['kiro-cli', 'kiro-cli', 'Kiro CLI'],
  ['amp-cli', 'amp', 'Amp'], ['antigravity-cli', 'agy', 'Antigravity CLI']
];
const EDITOR_CLI = { vscode: 'code', cursor: 'cursor', windsurf: 'windsurf', kiro: 'kiro' };
let installedCache = { at: 0, value: null, pending: null };
/** What is installed: [{ id, label, kind, appId? (Start menu), command? (CLI), also? }]. Cached 10 min. */
export async function installedApps() {
  if (installedCache.value && Date.now() - installedCache.at < 10 * MIN) return installedCache.value;
  if (!installedCache.pending) {
    const names = [...CLI.map((c) => c[1]), ...Object.values(EDITOR_CLI), 'wt'];
    const ps = `$ErrorActionPreference='SilentlyContinue'; [Console]::OutputEncoding = [Text.Encoding]::UTF8
$apps = @(Get-StartApps | ForEach-Object { [pscustomobject]@{ n = $_.Name; a = $_.AppID } })
$cmds = @{}; foreach ($c in @(${names.map((n) => `'${n}'`).join(',')})) { $g = Get-Command $c -CommandType Application,ExternalScript -ErrorAction SilentlyContinue | Select-Object -First 1; if ($g) { $cmds[$c] = $g.Source } }
ConvertTo-Json -Compress -Depth 3 -InputObject @{ apps = $apps; cmds = $cmds }`;
    installedCache.pending = run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: 40_000 }).then((r) => {
      let j = { apps: [], cmds: {} }, read = false;
      try { j = JSON.parse(r.out.trim() || '{}'); read = r.ok; } catch { /* keep empty */ }
      if (!read) {
        // a failed or timed-out look is not "nothing is installed": keep the last list, or look again in 30 s
        log(`installed apps: could not read (${clip(r.err || 'no output', 120)})`);
        const keep = installedCache.value || { list: [], wt: null };
        installedCache = { at: Date.now() - 10 * MIN + 30_000, value: keep, pending: null };
        return keep;
      }
      const out = [];
      for (const g of GUI) {
        const hit = (j.apps || []).find((a) => g.name.test(String(a.n || '').trim()) && (!g.appIdRe || g.appIdRe.test(String(a.a || ''))));
        if (hit) out.push({ id: g.id, label: g.label, kind: g.kind, appId: hit.a, also: g.also || [], cli: j.cmds?.[EDITOR_CLI[g.id]] || null });
      }
      // Antigravity IDE (the one with Claude Code in it) has no Start menu entry: found by its install folder
      if (!out.some((x) => x.id === 'antigravity-ide')) {
        const exe = path.join(LOCALAPPDATA, 'Programs', 'Antigravity IDE', '_', 'Antigravity IDE.exe');
        const cli = path.join(LOCALAPPDATA, 'Programs', 'Antigravity IDE', '_', 'bin', 'antigravity-ide.cmd');
        if (fs.existsSync(exe)) out.push({ id: 'antigravity-ide', label: 'Antigravity IDE', kind: 'editor', exe, also: [], cli: fs.existsSync(cli) ? cli : null });
      }
      for (const [id, cmd, label] of CLI) if (j.cmds?.[cmd]) out.push({ id, label, kind: 'cli', command: cmd, path: j.cmds[cmd] });
      const value = { list: out, wt: j.cmds?.wt || null };
      installedCache = { at: Date.now(), value, pending: null };
      return value;
    }, () => { installedCache.pending = null; return { list: [], wt: null }; });
  }
  return installedCache.value || installedCache.pending;
}

// A launched app must not inherit ELECTRON_RUN_AS_NODE (set when this server was started from an Electron
// app's terminal): an editor or Orca would then run as plain Node and never show a window.
const launchEnv = () => { const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE; return env; };
const startDetached = (file, args, cwd, { verbatim = false, hide = false } = {}) => {
  const child = spawn(file, args, { cwd: cwd || HOME, detached: true, stdio: 'ignore', windowsHide: hide, windowsVerbatimArguments: verbatim, env: launchEnv() });
  child.on('error', (e) => log(`launch failed: ${file}: ${e.message}`));
  child.unref();
};
const safeDir = (d) => (d && fs.existsSync(d) && fs.statSync(d).isDirectory() ? d : HOME);

/** Opens an agent CLI in its own Windows Terminal window (cmd as the shell: npm's .cmd shims resolve there). */
export async function openCli(command, args = [], cwd, title) {
  const inst = await installedApps();
  const dir = safeDir(cwd);
  const line = [command, ...args].join(' ');
  if (inst.wt) startDetached(inst.wt, ['-w', 'new', '-d', dir, '--title', title || command, 'cmd', '/k', line], dir);
  // no Windows Terminal: `start "title"` needs the title quoted even without spaces, or start runs it as the
  // program; one verbatim line for cmd (/s strips only the outer quotes)
  else startDetached('cmd.exe', ['/d', '/s', '/c', `"start "${title || command}" /D "${dir}" cmd /k ${line}"`], dir, { verbatim: true });
}

// ---------- editors (VS Code and its relatives) ----------
/** The editor's own program (Code.exe and the like). Its command-line launcher (bin\code.cmd) names it. */
export function editorExe(app) {
  if (app.exe && fs.existsSync(app.exe)) return app.exe;
  if (!app.cli) return null;
  try {
    const m = fs.readFileSync(app.cli, 'utf8').match(/"%~dp0([^"]+?\.exe)"/i);
    const exe = m && path.resolve(path.dirname(app.cli), m[1]);
    return exe && fs.existsSync(exe) ? exe : null;
  } catch { return null; }
}

/** The editor's link scheme (vscode, antigravity-ide, ...), from its product.json. */
export function urlScheme(exe) {
  const dir = path.dirname(exe);
  const read = (d) => { try { return JSON.parse(fs.readFileSync(path.join(d, 'resources', 'app', 'product.json'), 'utf8')).urlProtocol || null; } catch { return null; } };
  const direct = read(dir);
  if (direct) return direct;
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) if (d.isDirectory()) { const s = read(path.join(dir, d.name)); if (s) return s; }   // VS Code keeps it in a <commit> folder
  } catch { /* none */ }
  return null;
}

/** Waits until the editor shows a window for the folder (its title names the folder by default).
 *  Resolves 'open' (it already was), 'new' (it came up), or 'timeout'. One PowerShell run polls by itself. */
export function waitForFolderWindow(exe, folder, seconds) {
  const ps = `$ErrorActionPreference='SilentlyContinue'
Add-Type -Namespace AB -Name Win -MemberDefinition 'public delegate bool EnumProc(IntPtr h, IntPtr l); [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc f, IntPtr l); [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, System.Text.StringBuilder s, int n); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);'
$name = [IO.Path]::GetFileNameWithoutExtension($env:AB_EXE); $want = $env:AB_FOLDER; $end = (Get-Date).AddSeconds([int]$env:AB_WAIT)
for ($i = 0; (Get-Date) -lt $end; $i++) {
  $pids = @(Get-Process -Name $name | ForEach-Object { [uint32]$_.Id }); $script:hit = $false
  if ($pids.Count) { [void][AB.Win]::EnumWindows([AB.Win+EnumProc]{ param($h, $l)
    if (-not [AB.Win]::IsWindowVisible($h)) { return $true }; $p = [uint32]0; [void][AB.Win]::GetWindowThreadProcessId($h, [ref]$p)
    if ($pids -notcontains $p) { return $true }; $sb = New-Object System.Text.StringBuilder 512; [void][AB.Win]::GetWindowText($h, $sb, 512)
    if ($sb.ToString().Contains($want)) { $script:hit = $true; return $false }; return $true }, [IntPtr]::Zero) }
  if ($script:hit) { if ($i -eq 0) { 'open' } else { 'new' }; exit }
  Start-Sleep -Milliseconds 600
}
'timeout'`;
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { timeout: (seconds + 20) * 1000, env: { AB_EXE: exe, AB_FOLDER: folder, AB_WAIT: String(seconds) } })
    .then((r) => (/open|new/.exec(r.out) || ['timeout'])[0]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CLAUDE_EXT_LINK = (scheme, id) => `${scheme}://anthropic.claude-code/open?session=${id}`;

/** Opens a folder in an editor; with a Claude Code session id, also opens that conversation in it.
 *  The folder goes first (the editor focuses its window, or opens one); the conversation link follows once
 *  that window is up, because the editor hands a link to its most recently focused window. */
export async function openInEditor(appId, { cwd, claudeSession } = {}) {
  const inst = await installedApps();
  const app = inst.list.find((a) => a.id === appId);
  if (!app) throw new HttpError(404, '이 PC에서 찾지 못한 앱이에요');
  const dir = cwd && fs.existsSync(cwd) && fs.statSync(cwd).isDirectory() ? cwd : null;
  const exe = editorExe(app);
  const name = dir ? path.basename(dir) : '';
  if (!exe) {
    // no program found: its launcher script then; cmd needs the whole line quoted once more (/s), or a path with a space breaks it
    if (dir && app.cli) startDetached('cmd.exe', ['/d', '/s', '/c', `""${app.cli}" "${dir}""`], dir, { verbatim: true, hide: true });
    else if (app.appId) startDetached('explorer.exe', [`shell:AppsFolder\\${app.appId}`]);
    else return { ok: false, message: `${app.label}을(를) 여는 방법을 찾지 못했어요` };
    log(`open ${appId}: launcher${dir ? ' with folder' : ''}`);
    return { ok: true, message: dir ? `${app.label}에서 '${name}' 폴더를 열었어요` : `${app.label}을(를) 열었어요` };
  }
  startDetached(exe, dir ? [dir] : [], dir || HOME);
  const id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(claudeSession || '') ? claudeSession : null;
  const scheme = id && dir ? urlScheme(exe) : null;
  if (!scheme) {
    log(`open ${appId}: ${dir ? 'folder' : 'app'}${id && dir ? ' (no link scheme: conversation not opened)' : ''}`);
    return { ok: true, message: dir ? `${app.label}에서 '${name}' 폴더를 열었어요` : `${app.label}을(를) 열었어요` };
  }
  (async () => {
    const seen = await waitForFolderWindow(exe, name, 45);
    await sleep(seen === 'open' ? 1200 : 3500);   // a new window needs a moment before its extensions take links
    startDetached(exe, ['--open-url', '--', CLAUDE_EXT_LINK(scheme, id)], dir);
    log(`open ${appId}: folder, then the Claude conversation (window ${seen})`);
  })().catch((e) => log(`open ${appId}: ${e.message}`));
  return { ok: true, message: `${app.label}에서 '${name}' 폴더와 이 대화를 열고 있어요` };
}

/** Opens an installed app: a Start menu app by its id, an editor on a folder, a CLI in its own window. */
export async function launchApp(appId, { cwd, args } = {}) {
  const inst = await installedApps();
  const app = inst.list.find((a) => a.id === appId);
  if (!app) throw new HttpError(404, '이 PC에서 찾지 못한 앱이에요');
  if (app.kind === 'cli') { await openCli(app.command, args || [], cwd, app.label); return { ok: true, message: `${app.label}을(를) 새 터미널 창에서 열었어요` }; }
  if (app.kind === 'editor') return openInEditor(appId, { cwd });
  if (app.exe) startDetached(app.exe, []);
  else startDetached('explorer.exe', [`shell:AppsFolder\\${app.appId}`]);
  return { ok: true, message: `${app.label}을(를) 열었어요` };
}
