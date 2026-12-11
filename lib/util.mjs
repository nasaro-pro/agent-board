// Small helpers: child processes, log file, atomic writes, HTTP errors.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { LOGS } from './paths.mjs';

const LOG_FILE = path.join(LOGS, 'agent-board.log');

export function run(file, args, { timeout = 60_000, cwd, env } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout, cwd, windowsHide: true, maxBuffer: 32 * 1024 * 1024, encoding: 'utf8', env: env ? { ...process.env, ...env } : process.env },
      (err, stdout, stderr) => resolve({ ok: !err, code: err ? (err.code ?? 1) : 0, out: String(stdout || ''), err: String(stderr || err?.message || '') }));
  });
}

export function log(line) {
  try {
    fs.mkdirSync(LOGS, { recursive: true });
    const old = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).slice(-300) : [];
    fs.writeFileSync(LOG_FILE, [...old, `${new Date().toISOString()} ${line}`].join('\n') + '\n');
  } catch { /* never fail on logging */ }
}

/** Atomic write (temp file + rename), creating folders. */
export function writeAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** The last n non-empty lines of a text file, reading only its tail. */
export function tail(file, n = 20, bytes = 96 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    if (len < size) lines.shift();
    return lines.slice(-n);
  } catch { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
