// Watches at run time (lib/watches.mjs): the checks the added plugins offer, and one watch run:
// its check, what's new, whether it fires, and then a chat or just a push to your phone.
import { availableChecks, approvalKey, approved, cleanResult, decide, watchPrompt, watchNote } from '../watches.mjs';
import { makeContext } from '../sources.mjs';
import { redact } from '../redact.mjs';
import { pushConfig, sendPush } from '../push.mjs';
import { logEvent } from '../event-log.mjs';
import { plugins, vpn } from './config.mjs';
import { runs } from './ledger.mjs';

const CHECK_TIMEOUT_MS = 90_000;

// Plugins that run inside Clearsky and are set up.
const usable = () => [...plugins.sources.values()].filter((p) => !p.sandboxed && (!p.enabled || p.enabled(process.env)));
export const checksOffered = () => availableChecks(usable(), (p) => makeContext(p).env);
const pluginOf = (checkId) => usable().find((p) => p.name === checkId.split(':')[0]);

// Whether this watch's check reads something that asks every time (prod): then it runs only
// once you approved exactly this check.
export function needsApproval(s) {
  if (!s.watch) return false;
  const p = pluginOf(s.watch.check);
  try { return !!p?.checkNeedsApproval?.(s.watch.params, makeContext(p).env); } catch { return false; }
}
export const waitsForApproval = (s) => needsApproval(s) && !approved(s);
export const approve = (s) => ({ ...s, approvedKey: approvalKey(s.watch) });

const startOfDay = (t) => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

async function tell(s, title, text) {
  const cfg = pushConfig();
  if (!cfg) return false;
  try {
    await sendPush(cfg, cfg.full ? { title, body: `${s.name}: ${text}`.slice(0, 400) } : { title, body: 'A watch has something for you. Open Clearsky → Schedules.' });
    return true;
  } catch (e) { logEvent(`phone push failed: ${e.message}`); return false; }
}

// One watch run, on its ledger row. Returns { chat: true, message } when a chat should start.
export async function watchRun(s, run, { now = new Date(), dayFull = 0 } = {}) {
  const close = (status, note, detail) => runs().update(run.id, { status, note, ...(detail && { detail }) });
  const check = checksOffered().find((c) => c.id === s.watch.check);
  const p = pluginOf(s.watch.check);
  if (!check || !p) { close('failed', `Its check ${s.watch.check} isn't offered now: is the plugin added, set up and up to date?`); return {}; }
  if (waitsForApproval(s)) {
    const before = runs().lastWith(s.id, ['skipped'])?.detail?.approval;
    close('skipped', 'Waiting for your approval: this check reads an environment that asks every time.', { approval: true });
    if (!before) await tell(s, 'Clearsky: a watch needs your approval', 'approve its check in Schedules');
    return {};
  }
  let result;
  try {
    const ctx = { env: makeContext(p).env, vpn: () => vpn.check() };
    const raw = await Promise.race([p.checks[check.name].run({ ...s.watch.params }, ctx),
      new Promise((_, no) => setTimeout(() => no(new Error(`the check took over ${CHECK_TIMEOUT_MS / 1000} s`)), CHECK_TIMEOUT_MS).unref())]);
    if (raw?.skip) { close('skipped', String(raw.skip).slice(0, 300)); return {}; }
    result = cleanResult(raw);
  } catch (e) { close('failed', `${check.label}: ${e.message}`.slice(0, 400)); return {}; }
  // What the check found, with secrets taken out before anything else sees it.
  for (const i of result.items) i.text = redact(i.text).text;
  const fresh = s.watch.onlyNew ? runs().markSeen(s.id, result.items.map((i) => i.key), now.getTime()) : [];
  const d = decide(result, { onlyNew: s.watch.onlyNew, fresh, last: runs().lastWith(s.id, ['done', 'working', 'needs-you']), cooldownMinutes: s.watch.cooldownMinutes, now: now.getTime() });
  if (!d.fire) { close('skipped', `${d.why}${result.summary ? `: ${result.summary}` : ''}`); return {}; }
  const detail = { fingerprint: d.fingerprint, found: d.items.length, summary: result.summary };
  const chatsToday = runs().countSince({ triggerId: s.id, kind: 'watch-chat', since: startOfDay(now.getTime()) });
  // No chat past its own limit, or past the day's limit for all schedules and watches.
  const capped = s.watch.then === 'notify' ? '' : chatsToday >= s.watch.chatsPerDay ? `${s.watch.chatsPerDay} a day reached` : dayFull ? `${dayFull} unattended chats today already` : '';
  if (s.watch.then === 'notify' || capped) {
    const pushed = await tell(s, 'Clearsky: a watch found something', watchNote(check, result, d.items));
    close('done', `${watchNote(check, result, d.items)}${capped ? ` (no chat: ${capped})` : ''}${pushed ? '' : ' (no phone push set up)'}`.slice(0, 400), detail);
    return {};
  }
  runs().update(run.id, { kind: 'watch-chat', detail, note: watchNote(check, result, d.items).slice(0, 400) });
  return { chat: true, message: watchPrompt(s, check, result, d.items, now) };
}
