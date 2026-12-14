#!/usr/bin/env node
// Claude Code status line wrapper (installed by lib/statusline.mjs).
//
// Claude Code passes its status line command a JSON payload that includes the account's
// subscription limits (rate_limits: 5-hour and weekly use). This keeps them in
// <state>/claude-ratelimits.json for agent-board (see lib/paths.mjs), then runs
// the command it wraps with the same input and prints what that prints.
//
//   node --no-warnings claude-statusline.mjs <base64 of the wrapped command>
//
// It must be quick and never break the status line: every error is swallowed.

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { STATE } from './lib/paths.mjs';

const FILE = path.join(STATE, 'claude-ratelimits.json');

let input = Buffer.alloc(0);
try { input = fs.readFileSync(0); } catch { /* no stdin */ }

// 1) keep the limits (only when they changed, or once a minute)
try {
  const payload = JSON.parse(input.toString('utf8') || '{}');
  if (payload && payload.rate_limits && typeof payload.rate_limits === 'object') {
    const configDir = process.env.CLAUDE_CONFIG_DIR || '';
    let data = { entries: {} };
    try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')) || data; } catch { /* first time */ }
    data.entries ||= {};
    const key = configDir || 'default';
    const prev = data.entries[key];
    const same = prev && JSON.stringify(prev.rate_limits) === JSON.stringify(payload.rate_limits);
    if (!same || Date.now() - (prev.at || 0) > 60_000) {
      data.entries[key] = { at: Date.now(), configDir, rate_limits: payload.rate_limits, model: payload.model?.id || payload.model?.display_name || '' };
      fs.mkdirSync(path.dirname(FILE), { recursive: true });
      const tmp = `${FILE}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(data));
      try { fs.renameSync(tmp, FILE); } catch { try { fs.rmSync(tmp); } catch { /* left */ } }
    }
  }
} catch { /* not JSON: nothing to keep */ }

// 2) the wrapped command, with the same input
const arg = process.argv[2];
if (arg) {
  let inner = '';
  try { inner = Buffer.from(arg, 'base64').toString('utf8').trim(); } catch { /* bad argument */ }
  if (inner) {
    // A bare path to a .cmd/.bat (Orca's) runs through cmd.exe with backslashes; anything else through the shell.
    const bare = inner.replace(/^"(.*)"$/, '$1');
    const isScript = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bare) && !/\s--?\w/.test(bare) && fs.existsSync(bare);
    const r = isScript
      // quoted once more for cmd (/s strips only the outer pair): a path with ( or & stays one path
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', `""${bare.replace(/\//g, '\\')}""`], { input, timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024, windowsVerbatimArguments: true })
      : spawnSync(inner, { input, shell: true, timeout: 8000, windowsHide: true, maxBuffer: 1024 * 1024 });
    if (r.stdout?.length) process.stdout.write(r.stdout);
    process.exitCode = typeof r.status === 'number' ? r.status : 0;
  }
}
