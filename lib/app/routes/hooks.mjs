// Webhooks (lib/webhooks.mjs): POST /hooks/run/<schedule id> starts that schedule's run. These
// paths skip the page token and Cloudflare Access (lib/access.mjs); each checks the schedule's
// own secret instead, and answers the same "not found" for a wrong secret as for no schedule.
import { readSchedules } from '../../schedules.mjs';
import { givenSecret, secretOk, alertFrom } from '../../webhooks.mjs';
import { logEvent } from '../../event-log.mjs';
import { scheduleFile, schedules } from '../schedules.mjs';
import { runs } from '../ledger.mjs';
import { json, NEXT } from '../http.mjs';

const BODY_MAX = 256 * 1024;

async function readBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > BODY_MAX) throw new Error('request too large');
  }
  try { return JSON.parse(body); } catch { return body; }
}

export async function post({ req, res, url }) {
  if (!url.pathname.startsWith('/hooks/')) return NEXT;
  const m = url.pathname.match(/^\/hooks\/run\/([0-9a-f]{10})$/);
  const s = m && readSchedules(scheduleFile()).find((x) => x.id === m[1]);
  if (!s?.hook?.secret || !secretOk(s.hook.secret, givenSecret(req.headers))) {
    req.resume();
    return json(res, 404, { error: 'not found' });
  }
  let body;
  try { body = await readBody(req); } catch (e) { return json(res, 413, { error: e.message }); }
  const alert = alertFrom(body);
  const kind = s.watch ? 'watch' : 'schedule';
  // A resolved alert, or a schedule you paused: noted, nothing runs.
  if (!alert.firing || s.paused) {
    runs().begin({ kind, triggerId: s.id, status: 'skipped', note: s.paused ? 'Paused: a webhook came, and this schedule is paused.' : `Resolved: ${alert.title}`, detail: { hook: alert.title } });
    return json(res, 202, { state: s.paused ? 'paused' : 'resolved' });
  }
  const r = schedules.hook ? schedules.hook(s, alert) : { state: 'not-ready' };
  logEvent(`webhook for ${s.watch ? 'watch' : 'schedule'} ${s.name}: ${r.state}`);
  return json(res, 202, { state: r.state });
}
