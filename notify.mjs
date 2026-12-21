// Posts a notice to the board's 알림 tab (a room like a chat app's). Any script or automation can use it;
// the server does not need to be running (it picks the notice up within seconds).
//
//   node notify.mjs --room <id> --title <text> [--text <text> | --file <path> | -]  [options]
//
//   --room <id>          the room (one line, up to 200 characters). "auto" is the 자동화 room.
//   --room-title <text>  the room's name on the list (default: the id; "auto" -> 자동화)
//   --icon <name>        ai | auto | chat | news | bot | alert | info
//   --kind <name>        a word for what this is (report, fail, digest, ...); shown nowhere, kept for scripts
//   --title <text>       the notice's first line
//   --text <text>        its body (Markdown-ish: **bold**, "- " / "• " items, "> " quotes, links)
//   --file <path>        the body from a UTF-8 file; "-" reads it from standard input
//   --no-wiki            keep it out of the wiki record (with a hub, notices also go to <wiki>/raw/<PC>/알림/)
//
// Prints the notice as one JSON line. Exit code 2 on bad arguments.

import fs from 'node:fs';
import { postNotice } from './lib/inbox.mjs';

const args = process.argv.slice(2);
const opt = {};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '--no-wiki') { opt.wiki = false; continue; }
  if (a === '-h' || a === '--help') { help(0); }
  const m = /^--(room|room-title|icon|kind|title|text|file)$/.exec(a);
  if (!m || i + 1 >= args.length) { console.error(`알 수 없는 인자: ${a}`); help(2); }
  opt[m[1]] = args[++i];
}
function help(code) {
  console.error('usage: node notify.mjs --room <id> --title <text> [--text <text> | --file <path> | --file -] [--room-title <t>] [--icon <i>] [--kind <k>] [--no-wiki]');
  process.exit(code);
}
if (!opt.room) help(2);
let text = opt.text || '';
if (opt.file) text = opt.file === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(opt.file, 'utf8');
try {
  const n = postNotice({
    room: opt.room, roomTitle: opt['room-title'] || (opt.room === 'auto' ? '자동화' : ''), icon: opt.icon || (opt.room === 'auto' ? 'auto' : undefined),
    kind: opt.kind, title: opt.title, text, wiki: opt.wiki
  });
  console.log(JSON.stringify({ ok: true, id: n.id, room: n.room, at: n.at }));
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
