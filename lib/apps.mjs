// Which AI apps and agent CLIs are running on this PC, from one process list (PowerShell, cached).
// Command lines are read only to tell apps apart; they never leave this file (they can hold secrets).

import { run } from './util.mjs';
import { MIN } from './common.mjs';

/**
 * kind: orca | editor (an editor with AI chat) | chat (a chat app) | cli (an agent CLI).
 * agent: the board agent id whose sessions this app hosts, when there is one.
 */
const CATALOG = [
  { id: 'orca', label: 'Orca', kind: 'orca', agent: null, test: (p) => p.name === 'orca.exe' && !/\\resources\\bin\\/i.test(p.path) },
  { id: 'vscode', label: 'VS Code', kind: 'editor', agent: 'vscode-copilot', test: (p) => p.name === 'code.exe' && /microsoft vs code/i.test(p.path) },
  { id: 'cursor', label: 'Cursor', kind: 'editor', agent: 'cursor', test: (p) => p.name === 'cursor.exe' },
  { id: 'antigravity-ide', label: 'Antigravity IDE', kind: 'editor', agent: 'antigravity', test: (p) => /^antigravity( ide)?\.exe$/.test(p.name) || (/antigravity/i.test(p.path) && /\.exe$/.test(p.name) && !/cli|agy/.test(p.name)) },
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
  let cur = byPid.get(p.ppid);
  for (let i = 0; cur && i < 12; i++) {
    if (cur.window || cur.name === 'orca.exe') return cur;
    cur = byPid.get(cur.ppid);
  }
  return null;
}
