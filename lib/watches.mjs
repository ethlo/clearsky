// Watches: a schedule with a check. On its schedule Clearsky runs a plugin's check (a fixed
// query, no AI) and only when it trips does it start a chat, or just tell you. Every 5 minutes
// costs nothing that way; a chat starts only when there's something to look at.
//
// A check comes from a plugin that runs inside Clearsky (its manifest's `checks`, its code's
// `checks[name]`), and answers { tripped, summary, items: [{ key, text }] }:
// - `tripped`: the plugin's own condition (over a limit, no data…);
// - `items`: what it found, each with a stable key (an error kind, a series), so "only new"
//   can fire on items this watch hasn't seen in 7 days (the run ledger keeps them).
// A check that reads something that asks every time (Grafana prod) needs your approval of the
// exact check: plugin, check and settings. Changing any of them asks again.
import { createHash } from 'node:crypto';

export const COOLDOWN_DEFAULT = 60; // minutes before the same finding fires again
export const CHATS_PER_DAY_DEFAULT = 4; // a watch starts at most this many chats a day; then it only tells you
export const EVIDENCE_MAX = 6000;
const PARAM_MAX = 2000;

// The checks the added plugins offer: [{ id: 'grafana:new-errors', plugin, name, label, about, params }].
// A check's `params` may be a function of the plugin's settings (an environment list, say).
export function availableChecks(plugins, envOf = () => ({})) {
  const out = [];
  for (const p of plugins) {
    for (const c of p.pluginManifest?.checks || []) {
      const impl = p.checks?.[c.name];
      if (typeof impl?.run !== 'function') continue;
      let params = impl.params || [];
      try { if (typeof params === 'function') params = params(envOf(p)) || []; } catch { params = []; }
      out.push({ id: `${p.name}:${c.name}`, plugin: p.name, name: c.name, label: c.label, about: c.about || '', pluginLabel: p.label || p.name,
        params: params.map((x) => ({ key: x.key, label: x.label || x.key, hint: x.hint || '', placeholder: x.placeholder || '', required: !!x.required, choices: x.choices || null })),
        onlyNew: !!impl.onlyNew });
    }
  }
  return out;
}

// A watch's check and settings from the page, checked against what's offered.
export function cleanWatch(x, available) {
  if (!x || !x.check) return { watch: null };
  const c = available.find((a) => a.id === x.check);
  if (!c) return { error: `There's no check "${x.check}" (is its plugin added and up to date?).` };
  const params = {};
  for (const p of c.params) {
    const v = String(x.params?.[p.key] ?? '').trim();
    if (p.required && !v) return { error: `${c.label}: fill in ${p.label}.` };
    if (v.length > PARAM_MAX) return { error: `${c.label}: ${p.label} is too long.` };
    if (v && p.choices && !p.choices.includes(v)) return { error: `${c.label}: ${p.label} is one of ${p.choices.join(', ')}.` };
    if (v) params[p.key] = v;
  }
  const then = x.then === 'notify' ? 'notify' : 'chat';
  const num = (v, d, lo, hi) => { const n = Math.floor(Number(v)); return Number.isFinite(n) && String(v ?? '').trim() !== '' ? Math.min(Math.max(n, lo), hi) : d; };
  return { watch: { check: c.id, params, onlyNew: x.onlyNew == null ? c.onlyNew : !!x.onlyNew, then,
    cooldownMinutes: num(x.cooldownMinutes, COOLDOWN_DEFAULT, 0, 7 * 24 * 60), chatsPerDay: num(x.chatsPerDay, CHATS_PER_DAY_DEFAULT, 0, 48) } };
}

// What your approval covers: this plugin's check with exactly these settings.
export function approvalKey(watch) {
  const params = Object.fromEntries(Object.entries(watch?.params || {}).sort(([a], [b]) => a.localeCompare(b)));
  return createHash('sha256').update(JSON.stringify({ check: watch?.check, params })).digest('hex').slice(0, 24);
}
export const approved = (s) => !!s.watch && s.approvedKey === approvalKey(s.watch);

// A check's answer, checked: what the plugin said, cut to size.
export function cleanResult(r) {
  const items = (Array.isArray(r?.items) ? r.items : []).slice(0, 500).map((i) => ({ key: String(i?.key ?? i?.text ?? '').slice(0, 300), text: String(i?.text ?? i?.key ?? '').slice(0, 1000) })).filter((i) => i.key);
  return { tripped: !!r?.tripped, summary: String(r?.summary || '').slice(0, 400), items };
}

// Whether this result fires, given what's new and the last time it fired.
// fresh: keys new to this watch (from the ledger); last: the newest fired run, if any.
export function decide(result, { onlyNew = false, fresh = [], last = null, cooldownMinutes = COOLDOWN_DEFAULT, now = Date.now() } = {}) {
  const items = onlyNew ? result.items.filter((i) => fresh.includes(i.key)) : result.items;
  const fires = onlyNew ? items.length > 0 : result.tripped;
  if (!fires) return { fire: false, why: onlyNew && result.items.length ? 'nothing new' : 'nothing to report', items };
  const fingerprint = createHash('sha256').update(items.map((i) => i.key).sort().join('\n')).digest('hex').slice(0, 16);
  const lastAt = Date.parse(last?.at || '') || 0;
  if (!onlyNew && last?.detail?.fingerprint === fingerprint && now - lastAt < cooldownMinutes * 60_000) return { fire: false, why: 'same as last time', items, fingerprint };
  return { fire: true, items, fingerprint };
}

// The message for the chat a watch starts: what was found, as evidence, then what you asked.
export function watchPrompt(s, check, result, items, at = new Date()) {
  const lines = items.map((i) => `- ${i.text}`);
  let evidence = lines.join('\n');
  if (evidence.length > EVIDENCE_MAX) evidence = `${evidence.slice(0, EVIDENCE_MAX)}\n(… ${lines.length} items in all; read more with the plugin's door)`;
  return `This chat was started by a watch ("${s.name}") at ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC; I'm not watching it live. `
    + `Its check, ${check.pluginLabel}: ${check.label}, found this${result.summary ? ` (${result.summary})` : ''}:\n\n${evidence || '(no details)'}\n\n`
    + `Look into it read only, and end with a short summary: what it is, how bad, and what you'd do. Anything that needs my OK waits for me as usual.\n\n${s.prompt || ''}`.trim();
}
export function watchNote(check, result, items) {
  return `${check.label}: ${result.summary || `${items.length} found`}${items[0] ? `, e.g. ${items[0].text.slice(0, 160)}` : ''}`;
}
