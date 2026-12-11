// Claude's subscription limits (5-hour and weekly use) reach a PC only through Claude Code's status
// line input. This wraps the status line command each Claude config already has (for example Orca's
// claude-statusline.cmd) with agent-board's claude-statusline.mjs, which saves the limits and then runs
// the wrapped command with the same input, so what it did before (Orca's usage display) still happens.
//
//   wrapped:   node --no-warnings "<agent-board>/claude-statusline.mjs" <base64 of the old command>
//   undo:      node --no-warnings lib/statusline.mjs --unwrap   (uninstall.ps1 runs it)
// A command wrapped by a copy of the wrapper that no longer exists (an older location) is moved to this one.
//
// A config without a status line is left alone. Each file gets a one-time backup (settings.json.bak-statusline).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOME, APPDATA } from './common.mjs';
import { ROOT } from './paths.mjs';

export const WRAPPER = path.join(ROOT, 'claude-statusline.mjs');
const MARK = 'claude-statusline.mjs';
const posix = (p) => p.replace(/\\/g, '/');

/** settings.json of every Claude config on this PC: ~/.claude, $CLAUDE_CONFIG_DIR, Orca's profiles. */
export function settingsFiles() {
  const dirs = [path.join(HOME, '.claude')];
  if (process.env.CLAUDE_CONFIG_DIR) dirs.push(process.env.CLAUDE_CONFIG_DIR);
  const profiles = path.join(APPDATA, 'orca', 'claude-profiles');
  try {
    for (const d of fs.readdirSync(profiles, { withFileTypes: true })) if (d.isDirectory()) dirs.push(path.join(profiles, d.name, 'home'));
  } catch { /* no Orca */ }
  return [...new Set(dirs.map((d) => path.join(d, 'settings.json')))].filter((f) => fs.existsSync(f));
}

function rewrite(file, change) {
  const text = fs.readFileSync(file, 'utf8');
  let j;
  try { j = JSON.parse(text); } catch { return false; }
  const next = change(j);
  if (!next) return false;
  if (!fs.existsSync(`${file}.bak-statusline`)) fs.writeFileSync(`${file}.bak-statusline`, text);
  const indent = /^\{\r?\n( +|\t)"/.exec(text)?.[1] ?? 2;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  let out = JSON.stringify(next, null, indent);
  if (eol === '\r\n') out = out.replace(/\n/g, '\r\n');
  fs.writeFileSync(file, out + (text.endsWith('\n') ? eol : ''));   // in place: keeps the file itself (links, rights)
  return true;
}

export const wrapCommand = (inner) => `node --no-warnings "${posix(WRAPPER)}" ${Buffer.from(inner, 'utf8').toString('base64')}`;
export const innerOf = (cmd) => {
  const m = /claude-statusline\.mjs"?\s+([A-Za-z0-9+/=]+)\s*$/.exec(String(cmd || ''));
  return m ? Buffer.from(m[1], 'base64').toString('utf8') : null;
};

/** Wraps every existing status line command that is not wrapped yet. */
export function ensureStatusline() {
  const changed = [];
  if (!fs.existsSync(WRAPPER)) return { changed };
  for (const f of settingsFiles()) {
    try {
      const done = rewrite(f, (j) => {
        const cmd = j.statusLine?.command;
        if (!cmd || typeof cmd !== 'string' || cmd.includes(posix(WRAPPER))) return null;
        if (cmd.includes(MARK)) {
          // wrapped by another copy: leave it while that copy exists (two installs must not take turns)
          const other = /"([^"]*claude-statusline.mjs)"/.exec(cmd)?.[1];
          if (!other || fs.existsSync(other)) return null;
        }
        const inner = cmd.includes(MARK) ? innerOf(cmd) : cmd;   // a copy that is gone: keep what it wrapped
        if (!inner) return null;
        return { ...j, statusLine: { ...j.statusLine, command: wrapCommand(inner) } };
      });
      if (done) changed.push(f);
    } catch { /* busy or unreadable: next time */ }
  }
  return { changed };
}

/** Puts the wrapped commands back. */
export function unwrapStatusline() {
  const changed = [];
  for (const f of settingsFiles()) {
    const done = rewrite(f, (j) => {
      const inner = innerOf(j.statusLine?.command);
      return inner ? { ...j, statusLine: { ...j.statusLine, command: inner } } : null;
    });
    if (done) changed.push(f);
  }
  return { changed };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = process.argv.includes('--unwrap') ? unwrapStatusline() : ensureStatusline();
  console.log(r.changed.length ? `changed:\n${r.changed.join('\n')}` : 'nothing to change');
}
