// Usage and limits: what each agent has used today (tokens, from its own session files) and the
// subscription limits the PC can see:
//   Claude   5-hour / weekly use, kept by the status line wrapper (claude-statusline.mjs) in
//            state/claude-ratelimits.json whenever Claude Code draws its status line
//   Codex    the newest rate_limits in a Codex session file
//   Copilot  the newest quotaSnapshots in a Copilot CLI session file (shared with VS Code Copilot)
// Everything else has no limit the PC can read without signing in to the provider: "알 수 없음".

import fs from 'node:fs';
import path from 'node:path';
import { HOME, STATE, readJson, maskEmail, toMs, totalOf, label } from './common.mjs';
import { usageFromFiles } from './transcripts.mjs';
import { orcaAccounts, orcaInstalled } from './orca.mjs';
import { settingsFiles } from './statusline.mjs';

let installed = { at: 0, value: false };
/** Is the status line wrapper in any Claude config? (checked once a minute) */
function statuslineInstalled() {
  if (Date.now() - installed.at < 60_000) return installed.value;
  let value = false;
  for (const f of settingsFiles()) { try { if (fs.readFileSync(f, 'utf8').includes('claude-statusline.mjs')) { value = true; break; } } catch { /* unreadable */ } }
  installed = { at: Date.now(), value };
  return value;
}

export const RATE_FILE = path.join(STATE, 'claude-ratelimits.json');

const WINDOW_NAMES = { five_hour: '5시간', seven_day: '주간', seven_day_opus: '주간 · Opus', seven_day_sonnet: '주간 · Sonnet', seven_day_oauth_apps: '주간 · 앱', seven_day_fable: '주간 · Fable' };
const pct = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(100, Math.round(v * 10) / 10)) : null);

/** Claude Code's rate_limits object, in whatever shape this version writes, as windows. */
export function claudeWindows(rl) {
  const out = [];
  for (const [name, v] of Object.entries(rl || {})) {
    if (!v || typeof v !== 'object') continue;
    let used = v.used_percentage ?? v.usedPercentage ?? v.used_percent ?? v.percent_used ?? v.utilization;
    if (used == null) continue;
    used = Number(used);
    if (v.utilization != null && v.used_percentage == null && used <= 1) used *= 100;
    out.push({ id: name, label: WINDOW_NAMES[name] || name.replace(/_/g, ' '), usedPercent: pct(used), resetsAt: toMs(v.resets_at ?? v.resetsAt ?? v.reset_at) || null });
  }
  return out.sort((a, b) => (a.id === 'five_hour' ? -1 : b.id === 'five_hour' ? 1 : a.id.localeCompare(b.id)));
}

/** The Claude account a config folder is signed in as: organization (or name) and a masked email. */
export function claudeAccount(configDir) {
  const file = configDir ? path.join(configDir, '.claude.json') : path.join(HOME, '.claude.json');
  const o = readJson(file, null)?.oauthAccount;
  if (!o) return null;
  // a personal account's organization is named after its email ("a@b.com's Organization"): never spell it out
  const org = String(o.organizationName || '');
  const personal = /^(\S+@\S+)'s Organization$/.exec(org);
  const label = personal ? `개인 계정 (${maskEmail(personal[1])})` : (org || o.displayName || 'Claude 계정').replace(/[^\s@'"]+@[^\s@'"]+/g, (m) => maskEmail(m));
  return { key: `${o.accountUuid || ''}:${o.organizationUuid || ''}`, label, email: maskEmail(o.emailAddress), tier: o.seatTier || o.billingType || '' };
}

function claudeLimits() {
  const data = readJson(RATE_FILE, null);
  const byAccount = new Map();
  for (const e of Object.values(data?.entries || {})) {
    const windows = claudeWindows(e.rate_limits);
    if (!windows.length) continue;
    const acc = claudeAccount(e.configDir) || { key: e.configDir || 'default', label: 'Claude 계정', email: '' };
    const prev = byAccount.get(acc.key);
    if (!prev || e.at > prev.at) byAccount.set(acc.key, { agent: 'claude', label: 'Claude', account: acc.label, email: acc.email, at: e.at, windows, note: 'Claude 앱·웹 채팅과 같은 구독 한도' });
  }
  return [...byAccount.values()];
}

const CODEX_WINDOWS = { 300: '5시간', 10080: '주간', 43200: '30일' };
function codexLimits(rate) {
  if (!rate?.limits) return [];
  const l = rate.limits;
  const windows = [];
  for (const [k, w] of [['primary', l.primary], ['secondary', l.secondary]]) {
    if (!w || w.used_percent == null) continue;
    const mins = Number(w.window_minutes) || 0;
    windows.push({ id: k, label: CODEX_WINDOWS[mins] || (mins ? (mins % 1440 === 0 ? `${mins / 1440}일` : `${Math.round(mins / 60)}시간`) : k), usedPercent: pct(Number(w.used_percent)), resetsAt: toMs(w.resets_at) || null });
  }
  if (!windows.length) return [];
  const credits = l.credits && !l.credits.unlimited && l.credits.has_credits ? `크레딧 ${l.credits.balance ?? ''}`.trim() : '';
  return [{ agent: 'codex', label: 'Codex', account: l.plan_type ? `ChatGPT ${l.plan_type}` : '', at: rate.at, windows, note: credits }];
}

const COPILOT_WINDOWS = { premium_interactions: '프리미엄 요청', chat: '채팅', completions: '코드 완성' };
function copilotLimits(q) {
  if (!q?.snapshots) return [];
  const windows = [];
  for (const [k, v] of Object.entries(q.snapshots)) {
    if (!v || typeof v !== 'object') continue;
    if (v.isUnlimitedEntitlement) { windows.push({ id: k, label: COPILOT_WINDOWS[k] || k, usedPercent: null, unlimited: true, resetsAt: toMs(v.resetDate) || null }); continue; }
    if (!v.entitlementRequests) continue;   // not part of this plan
    windows.push({ id: k, label: COPILOT_WINDOWS[k] || k, usedPercent: pct(100 - Number(v.remainingPercentage ?? 100)), used: v.usedRequests ?? null, limit: v.entitlementRequests, resetsAt: toMs(v.resetDate) || null });
  }
  if (!windows.length) return [];
  return [{ agent: 'copilot', label: 'GitHub Copilot', account: copilotLogin(), at: q.at, windows, note: 'VS Code Copilot과 같은 한도' }];
}

function copilotLogin() {
  try {
    const t = fs.readFileSync(path.join(HOME, '.copilot', 'config.json'), 'utf8');
    return /"login"\s*:\s*"([^"]+)"/.exec(t)?.[1] || '';
  } catch { return ''; }
}

/** Which account each agent uses on this PC, where the PC records it (no secrets read). */
export function accounts() {
  const out = {};
  const c = claudeAccount(null);
  if (c) out.claude = c.label;
  const login = copilotLogin();
  if (login) { out.copilot = `GitHub ${login}`; out['vscode-copilot'] = `GitHub ${login}`; }
  const g = readJson(path.join(HOME, '.gemini', 'google_accounts.json'), null);
  if (g?.active) out.gemini = maskEmail(g.active);
  out.opencode = '로그인 없음';
  return out;
}

/** Limits that cannot be read on this PC, with why. */
const UNKNOWN = [
  { agent: 'gemini', label: 'Gemini CLI', why: '한도가 PC에 기록되지 않음' },
  { agent: 'antigravity', label: 'Antigravity', why: '한도가 PC에 기록되지 않음' },
  { agent: 'cursor', label: 'Cursor', why: '한도가 PC에 기록되지 않음' },
  { agent: 'opencode', label: 'OpenCode', why: '무료 모델은 한도 표시가 없음 (OpenRouter 크레딧은 로그인 필요)' },
  { agent: 'chatgpt', label: 'ChatGPT 앱', why: '대화와 한도가 PC에 없음' },
  { agent: 'ms-copilot', label: 'Microsoft Copilot', why: '대화와 한도가 PC에 없음' }
];

// ---------- from Orca: every provider it reads, for every account ----------
// orca account list --json carries rateLimits: what Orca shows in its status bar, per provider, with the
// active account's numbers and those of the other signed-in accounts. agent-board only reads them.
const ORCA_PROVIDERS = [
  ['claude', 'claude', 'Claude'], ['codex', 'codex', 'Codex'], ['antigravity', 'antigravity', 'Antigravity'], ['cursor', 'cursor', 'Cursor'],
  ['copilot', 'copilot', 'GitHub Copilot'], ['gemini', 'gemini', 'Gemini'], ['grok', 'grok', 'Grok'], ['opencodeGo', 'opencode', 'OpenCode'],
  ['kimi', 'kimi', 'Kimi'], ['minimax', 'minimax', 'MiniMax'], ['zcode', 'zcode', 'ZCode'], ['muse', 'muse', 'Muse'], ['deepseek', 'deepseek', 'DeepSeek']
];
/** Agents Orca knows but whose usage it does not read: still listed when installed. */
const NO_USAGE = [['kiro', 'Kiro'], ['kilo', 'Kilo'], ['amp', 'Amp']];
const windowLabel = (m) => (m === 300 ? '5시간' : m === 10080 ? '주간' : m === 43200 ? '월간' : m && m % 1440 === 0 ? `${m / 1440}일` : m ? `${Math.round(m / 60)}시간` : '');
function orcaWindows(rl) {
  if (!rl) return [];
  const w = (id, label, x) => (x && x.usedPercent != null ? { id, label, usedPercent: pct(Number(x.usedPercent)), resetsAt: toMs(x.resetsAt) || null } : null);
  if (Array.isArray(rl.buckets) && rl.buckets.length) return rl.buckets.map((b, i) => w(b.id || `b${i}`, b.name || windowLabel(b.windowMinutes), b)).filter(Boolean);
  return [
    w('session', windowLabel(rl.session?.windowMinutes) || '세션', rl.session),
    w('weekly', '주간', rl.weekly),
    w('fableWeekly', '주간 · Fable', rl.fableWeekly),
    w('monthly', '월간', rl.monthly)
  ].filter(Boolean);
}
const REASONS = [
  [/next time Claude runs/i, 'Claude를 이 계정으로 다음에 쓰면 갱신돼요'],
  [/not signed in|missing-credentials|not configured|no .*key/i, '로그인하지 않았거나 키가 없어요'],
  [/did not report/i, '이 계정은 사용률을 알려 주지 않아요'],
  [/not found on this machine|cli-unavailable/i, '이 PC에 설치되지 않았어요']
];
function reasonOf(rl) {
  if (!rl) return 'Orca가 아직 읽지 않았어요';
  const text = `${rl.error || ''} ${rl.usageMetadata?.failureKind || ''}`;
  for (const [re, ko] of REASONS) if (re.test(text)) return ko;
  return rl.error ? clipText(rl.error) : rl.status === 'unavailable' ? '사용량을 읽을 수 없어요' : '';
}
const clipText = (t) => { const s = String(t).replace(/\s+/g, ' ').trim(); return s.length > 90 ? `${s.slice(0, 89)}…` : s; };
function personalLabel(org, email) {
  const m = /^(\S+@\S+)'s Organization$/.exec(String(org || ''));
  if (m) return `개인 계정 (${maskEmail(m[1])})`;
  return org || (email ? maskEmail(email) : '');
}
/** Account names Orca knows: Claude and Codex accounts it manages, the PC's own sign-in. */
function accountLabel(acc, provider, id) {
  const p = acc[provider] || {};
  if (!id || id === 'claude-system-default' || id === 'codex-system-default') {
    const name = personalLabel(p.systemDefaultOrganizationName, p.systemDefaultEmail) || maskEmail(p.systemDefaultEmail || p.systemDefault?.email);
    return name ? `PC 기본 로그인 · ${name}` : 'PC 기본 로그인';
  }
  const a = (p.accounts || []).find((x) => x.id === id);
  return a ? personalLabel(a.organizationName, a.email) || 'Orca 계정' : 'Orca 계정';
}
/** The account's email (lower case) when Orca knows it; compared only here, never shown or synced. */
function emailOf(acc, provider, id) {
  const p = acc[provider] || {};
  const pick = (org, email) => String(email || /^(\S+@\S+)'s Organization$/.exec(String(org || ''))?.[1] || '').toLowerCase();
  if (!id || id === 'claude-system-default' || id === 'codex-system-default') return pick(p.systemDefaultOrganizationName, p.systemDefaultEmail || p.systemDefault?.email);
  const a = (p.accounts || []).find((x) => x.id === id);
  return a ? pick(a.organizationName, a.email) : '';
}
function orcaLimits(acc, installed) {
  const rl = acc.rateLimits || {};
  const out = [];
  for (const [key, agent, label] of ORCA_PROVIDERS) {
    if (installed && !installed.has(agent)) continue;   // show what this PC has installed
    const main = rl[key];
    const accounts = [];
    const emails = new Map();   // the same account signed in twice (the PC's own sign-in and an Orca account): one row
    const add = (id, r, active) => {
      const email = ['claude', 'codex'].includes(key) ? emailOf(acc, key, id) : '';
      const same = email && emails.get(email);
      if (same) {
        if (/^PC 기본 로그인/.test(accountLabel(acc, key, id)) && !/PC 기본 로그인/.test(same.account)) same.account += ' · PC 기본 로그인도 이 계정';
        return;
      }
      const windows = orcaWindows(r);
      if (email) emails.set(email, null);
      accounts.push({
        id: id || 'default', account: ['claude', 'codex'].includes(key) ? accountLabel(acc, key, id) : r?.usageMetadata?.account?.id ? `${r.usageMetadata.account.id}` : '',
        active, plan: r?.planType || '', at: toMs(r?.updatedAt) || null, windows, reason: windows.length ? '' : reasonOf(r)
      });
      if (email) emails.set(email, accounts[accounts.length - 1]);
    };
    add(main?.usageMetadata?.readingAccount?.accountId || null, main, true);
    const others = key === 'claude' ? rl.inactiveClaudeAccounts : key === 'codex' ? rl.inactiveCodexAccounts : key === 'antigravity' ? rl.antigravityAccounts : [];
    for (const o of others || []) if (o?.accountId && o.accountId !== accounts[0].id) add(o.accountId, o.rateLimits, false);
    out.push({ agent, label, accounts, source: 'orca' });
  }
  for (const [agent, label] of NO_USAGE) {
    if (installed && installed.has(agent)) out.push({ agent, label, accounts: [{ id: 'default', account: '', active: true, plan: '', at: null, windows: [], reason: 'Orca가 사용량을 읽지 않는 에이전트예요' }], source: 'orca' });
  }
  return out;
}
/** File-based limits (no Orca) in the same shape: one account each. */
const asProviders = (limits) => limits.map((l) => ({ agent: l.agent, label: l.label, source: 'files', accounts: [{ id: l.account || 'default', account: l.account || '', active: true, plan: '', at: l.at, windows: l.windows, reason: '' }] }));

export async function usage() {
  const f = await usageFromFiles();
  const [acc, installed] = await Promise.all([orcaAccounts().catch(() => null), orcaInstalled().catch(() => null)]);
  const providers = acc?.rateLimits ? orcaLimits(acc, installed) : asProviders([...claudeLimits(), ...codexLimits(f.codexRate), ...copilotLimits(f.copilotQuota)]);
  const limits = [...claudeLimits(), ...codexLimits(f.codexRate), ...copilotLimits(f.copilotQuota)];
  const today = Object.entries(f.tokens).map(([agent, t]) => ({ agent, label: label(agent), ...t, total: totalOf(t), sessions: f.sessions[agent] || 0 }))
    .sort((a, b) => b.total - a.total);
  return { providers, source: acc?.rateLimits ? 'orca' : 'files', limits, today, unknown: UNKNOWN, claudeLimitSource: statuslineInstalled() ? 'statusline' : 'none' };
}
