// Where agent-board keeps things. Tiny on purpose: the Claude status line wrapper imports it too.
//
//   ROOT   this folder (agent-board)
//   HUB    an llm-wiki / ai-agents hub on this PC (enables other PCs, wiki ingest), or null.
//          Found from AGENT_BOARD_HUB / AI_HUB_DIR, the folder this one sits in, or ~/.agents;
//          a hub has live-archiver.mjs and cloud-sync.ps1. AGENT_BOARD_HUB=none turns it off.
//   STATE  per-PC working files (never synced): <hub>/state, else <ROOT>/state
//   LIVE   synced snapshots and requests between PCs: <hub>/live (hub only)

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const HOME = os.homedir();
export const HOST = (process.env.AI_WIKI_HOST || os.hostname()).replace(/[\\/:*?"<>|]/g, '_');

const isHub = (d) => !!d && fs.existsSync(path.join(d, 'live-archiver.mjs')) && fs.existsSync(path.join(d, 'cloud-sync.ps1'));
function findHub() {
  const want = process.env.AGENT_BOARD_HUB;
  if (want === 'none') return null;
  for (const d of [want, process.env.AI_HUB_DIR, path.dirname(ROOT), path.join(HOME, '.agents')]) if (isHub(d)) return path.resolve(d);
  return null;
}
export const HUB = findHub();
export const STATE = process.env.AGENT_BOARD_STATE || (HUB ? path.join(HUB, 'state') : path.join(ROOT, 'state'));
export const LOGS = HUB ? path.join(HUB, 'logs') : path.join(ROOT, 'logs');
export const LIVE_DIR = HUB ? path.join(HUB, 'live') : null;
export const PORT = Number(process.env.AGENT_BOARD_PORT) || 47393;
