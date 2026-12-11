// GitHub's rate limits, as GitHub reports them on every answer (x-ratelimit-* headers): what is
// left of each budget (GraphQL points, REST calls, search), and a pause when one is used up.
// While paused, Clearsky asks GitHub nothing more from that budget until it resets, instead of
// piling more refused requests (and, for the secondary limit, a longer ban) on top.
// When a budget runs low, background refreshes slow down (low()).

const budgets = new Map(); // resource -> { limit, remaining, used, reset (ms) }
let paused = null; // { resource, until (ms), why }

const num = (v) => (v == null || v === '' ? null : Number(v));

// Note what one answer from GitHub says. `headers` is a fetch Headers; `status` the HTTP status;
// `body` the parsed answer, if any (GraphQL says RATE_LIMITED there, with a 200).
export function noteAnswer(headers, status, body = null, now = Date.now()) {
  const get = (k) => headers?.get?.(k) ?? null;
  const resource = get('x-ratelimit-resource') || 'core';
  const limit = num(get('x-ratelimit-limit')), remaining = num(get('x-ratelimit-remaining')), reset = num(get('x-ratelimit-reset'));
  if (limit != null && remaining != null) budgets.set(resource, { limit, remaining, used: num(get('x-ratelimit-used')) ?? limit - remaining, reset: reset ? reset * 1000 : null, at: now });
  const retryAfter = num(get('retry-after'));
  const limited = body?.errors?.some?.((e) => e?.type === 'RATE_LIMITED')
    || ((status === 403 || status === 429) && (remaining === 0 || retryAfter != null || /rate limit/i.test(JSON.stringify(body ?? ''))));
  if (!limited) return false;
  // The primary limit lifts at its reset; the secondary one after retry-after, or a minute.
  const until = remaining === 0 && reset ? reset * 1000 + 1000 : now + (retryAfter != null ? retryAfter * 1000 : 60_000);
  const why = remaining === 0 ? `GitHub's ${resource === 'graphql' ? 'GraphQL' : resource} rate limit is used up` : 'GitHub asked Clearsky to slow down (secondary rate limit)';
  if (!paused || until > paused.until) paused = { resource, until, why };
  return true;
}

// Throws while GitHub is paused, so callers fail fast with a clear reason. Pauses are global:
// the secondary limit covers everything, and a refused GraphQL call often comes with REST ones.
export function guard(now = Date.now()) {
  if (paused && now >= paused.until) paused = null;
  if (!paused) return;
  const err = new Error(`${paused.why}; Clearsky asks again after ${clock(paused.until)}`);
  err.rateLimited = true;
  err.status = 429;
  throw err;
}

// Under 20% of a budget left: background refreshes of GitHub wait longer (lib/app/work.mjs).
export function low(now = Date.now()) {
  if (paused && now < paused.until) return true;
  return [...budgets.values()].some((b) => b.limit > 0 && b.remaining / b.limit < 0.2 && (!b.reset || now < b.reset));
}

// For the page: each budget and the pause, if any.
export function snapshot(now = Date.now()) {
  if (paused && now >= paused.until) paused = null;
  const list = [...budgets.entries()].map(([resource, b]) => ({ resource, ...b, reset: b.reset ? new Date(b.reset).toISOString() : null,
    // An old reading after its reset says nothing about now.
    ...(b.reset && now >= b.reset && { remaining: b.limit, used: 0, renewed: true }) }));
  return { budgets: list, paused: paused && { ...paused, until: new Date(paused.until).toISOString() }, low: low(now) };
}

export function reset() { budgets.clear(); paused = null; }

const clock = (ms) => new Date(ms).toTimeString().slice(0, 5);
