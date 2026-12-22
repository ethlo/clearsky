// Limits for chats nobody is watching: the ones a schedule or a watch starts. A person who sends
// such a chat a message takes it over, and the limits stop applying to it.
//
// - Asks: a card nobody answers in time is denied, so the chat goes on (or ends) instead of
//   holding its turn, its VM and its sandbox open for hours.
// - Wall time: a chat that is still working this long after it started is stopped.
// - A day's chats: past this many, schedules don't start one and watches only tell your phone.
// - Paused: nothing runs on its own until you resume (Schedules → Pause all).

export const DEFAULTS = { minutes: 60, askMinutes: 60, chatsPerDay: 20 };
export const RANGES = { minutes: [5, 720], askMinutes: [5, 720], chatsPerDay: [0, 200] };
const KEYS = { minutes: 'AGENT_UNATTENDED_MINUTES', askMinutes: 'AGENT_UNATTENDED_ASK_MINUTES', chatsPerDay: 'AGENT_UNATTENDED_CHATS' };

export function unattendedLimits(env = process.env) {
  const out = {};
  for (const [k, key] of Object.entries(KEYS)) {
    const v = String(env[key] ?? '').trim();
    const [lo, hi] = RANGES[k];
    out[k] = /^\d+$/.test(v) && +v >= lo && +v <= hi ? +v : DEFAULTS[k];
  }
  return out;
}

// The error for a bad value of one of the settings, or null.
export function limitError(key, v) {
  const k = Object.keys(KEYS).find((x) => KEYS[x] === key);
  if (!k || !v) return null;
  const [lo, hi] = RANGES[k];
  if (/^\d+$/.test(v) && +v >= lo && +v <= hi) return null;
  return { minutes: `Stop after: minutes from ${lo} to ${hi}`, askMinutes: `Deny unanswered asks after: minutes from ${lo} to ${hi}`, chatsPerDay: `Chats a day: a number from ${lo} to ${hi}` }[k];
}

// What to do now with the chats nobody watches. `chats`: [id, chat] pairs, where a chat has
// `unattended` (when that started, ms, or falsy), `busy`, `pending` (card id → card). `seen`
// remembers when each card was first seen (kept across calls; cards gone are forgotten).
// Returns [{ id, deny: cardId, option }] and [{ id, stop: true }].
export function sweep(chats, { now, limits, seen }) {
  const out = [];
  const open = new Set();
  for (const [id, c] of chats) {
    if (!c.unattended) continue;
    for (const [cardId, ev] of c.pending || []) {
      open.add(cardId);
      if (!seen.has(cardId)) seen.set(cardId, now);
      if (now - seen.get(cardId) >= limits.askMinutes * 6e4) out.push({ id, deny: cardId, option: denyOption(ev) });
    }
    if (c.busy && now - c.unattended >= limits.minutes * 6e4) out.push({ id, stop: true });
  }
  for (const k of [...seen.keys()]) if (!open.has(k)) seen.delete(k);
  return out;
}

// The card's own Deny (its first reject option), else none: the ask is then cancelled.
export const denyOption = (ev) => (ev?.options || []).find((o) => /^reject/.test(o.kind || ''))?.id || null;

// The paused flag's file content: { pausedAt } or nothing.
export function readPaused(text) {
  try { const p = JSON.parse(text); return Number.isFinite(p?.pausedAt) ? p.pausedAt : null; } catch { return null; }
}
