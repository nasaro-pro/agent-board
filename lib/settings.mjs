// The 설정 tab's data. Two kinds of settings:
//   - the board's own (notifications, what to show): agent-board-prefs.json, see events.mjs
//   - with a hub (paths.mjs HUB) also the hub's settings (<hub>/lib/config.mjs): the standing rules every
//     AI gets (의도 확인 단계 1~5, 한국어, 답변 형식) and the AI wiki's ingest / retrieval settings. These
//     are saved for THIS PC only (<hub>/config/pc/<PC>.json, the layer over the all-PC common.json).
//     Without a hub the tab shows only the board's settings.
// After a rule setting changes, `<hub>/install-rag-hooks.mjs --rules` rewrites the instruction files at
// once; the per-message hooks read the settings by themselves.

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { HUB } from './paths.mjs';
import { log, HttpError, writeAtomic } from './util.mjs';
import { getPrefs } from './events.mjs';

const hubModule = (rel) => import(pathToFileURL(path.join(HUB, rel)).href);

/** What the 설정 tab shows. hub: null without a hub; { error } when its settings cannot be read. */
export async function getSettings() {
  const out = { prefs: getPrefs(), hub: null };
  if (!HUB) return out;
  try {
    const cfg = await hubModule('lib/config.mjs');
    const { values, source, host } = cfg.loadConfig();
    let levels = null;
    try { levels = (await hubModule('lib/agent-clarify.mjs')).LEVELS || null; } catch { /* an older hub: plain number */ }
    out.hub = { host, settings: cfg.SETTINGS, values, source, levels };
  } catch (e) {
    out.hub = { error: `허브 설정을 읽지 못했어요: ${e.message}` };
  }
  return out;
}

/** A new dashboard port goes through the hub's dashboard when it runs: it checks the port and moves to it.
 *  Everything else is written here (a dashboard started before a setting was added would refuse it). */
async function viaDashboard(cfg, values) {
  const port = cfg.loadConfig().values['dashboard.port'];
  let r;
  try {
    r = await fetch(`http://127.0.0.1:${port}/api/config`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', 'X-Wiki-Dashboard': '1' },
      body: JSON.stringify({ scope: 'pc', values }), signal: AbortSignal.timeout(20_000)
    });
  } catch { return false; }   // not running: write the file here
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new HttpError(r.status === 400 ? 400 : 502, j.error || `대시보드가 저장하지 못했어요 (HTTP ${r.status})`);
  return true;
}

function runRules() {
  return new Promise((resolve) => {
    execFile(process.execPath, ['--no-warnings', path.join(HUB, 'install-rag-hooks.mjs'), '--rules'], { cwd: HUB, timeout: 60_000, windowsHide: true }, (err, stdout, stderr) => {
      const lines = String(stdout || '').split(/\r?\n/).filter(Boolean);
      const changed = lines.filter((l) => /\b(written|removed|added|set \(|turned on)\b/.test(l) && !/already/.test(l));
      if (err) log(`install-rag-hooks --rules failed: ${err.message} ${String(stderr).slice(0, 300)}`);
      resolve({ ok: !err, changed: changed.length, error: err ? (String(stderr).trim() || err.message).slice(0, 300) : '' });
    });
  });
}

/** Saves hub settings for this PC. values: { key: value }; null or '' takes this PC's value away. */
export async function setHubSettings(values) {
  if (!HUB) throw new HttpError(400, '이 PC에는 허브가 없어요');
  if (!values || typeof values !== 'object' || !Object.keys(values).length) throw new HttpError(400, '바꿀 값이 없어요');
  const cfg = await hubModule('lib/config.mjs');
  const clean = {};
  for (const [k, v] of Object.entries(values)) {
    if (v === null || v === '') { clean[k] = null; continue; }
    try { clean[k] = cfg.coerce(k, v); } catch (e) { throw new HttpError(400, e.message); }
  }
  const rest = { ...clean };
  if ('dashboard.port' in rest && rest['dashboard.port'] !== null && (await viaDashboard(cfg, { 'dashboard.port': rest['dashboard.port'] }))) delete rest['dashboard.port'];
  if (Object.keys(rest).length) {
    const file = cfg.pcFile();
    const cur = cfg.readLayer(file);
    for (const [k, v] of Object.entries(rest)) { if (v === null) delete cur[k]; else cur[k] = v; }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    writeAtomic(file, JSON.stringify(cfg.nest(cur), null, 2) + '\n');   // the hub's sync uploads it
  }
  log(`hub settings (this PC): ${JSON.stringify(clean)}`);
  const rules = Object.keys(clean).some((k) => k.startsWith('rules.')) ? await runRules() : null;
  return { ...(await getSettings()), applied: rules };
}
