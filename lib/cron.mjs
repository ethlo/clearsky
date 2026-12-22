// Cron expressions, the five-field kind (minute hour day-of-month month day-of-week), in local
// time: `*`, lists `1,15`, ranges `1-5`, steps `*/10` and `8-18/2`, and names (`mon-fri`, `jan`).
// As in cron, when both day fields are restricted a day matches either one; 7 is Sunday too.

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'], from: 1 },
  { name: 'day of week', min: 0, max: 7, names: ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'], from: 0 },
];

function value(text, f) {
  const i = f.names?.indexOf(text.slice(0, 3));
  if (f.names && /^[a-z]+$/.test(text) && i > -1) return i + f.from;
  if (!/^\d{1,2}$/.test(text)) throw new Error(`${f.name}: "${text}" isn't a number`);
  const n = Number(text);
  if (n < f.min || n > f.max) throw new Error(`${f.name}: ${n} is outside ${f.min}–${f.max}`);
  return n;
}

function field(text, f) {
  const set = new Set();
  for (const part of text.split(',')) {
    const [range, stepText] = part.split('/');
    const step = stepText == null ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`${f.name}: bad step in "${part}"`);
    let lo, hi;
    if (range === '*') [lo, hi] = [f.min, f.max];
    else if (range.includes('-')) { const [a, b] = range.split('-'); lo = value(a, f); hi = value(b, f); }
    else { lo = value(range, f); hi = stepText == null ? lo : f.max; }
    if (lo > hi) throw new Error(`${f.name}: "${range}" runs backwards`);
    for (let n = lo; n <= hi; n += step) set.add(n);
  }
  return set;
}

// Parsed, or throws with what's wrong.
export function parseCron(text) {
  const parts = String(text || '').trim().toLowerCase().split(/\s+/);
  if (parts.length !== 5) throw new Error('a cron line has five fields: minute hour day month weekday');
  const [minute, hour, dom, month, dow] = parts.map((p, i) => field(p, FIELDS[i]));
  if (dow.has(7)) { dow.delete(7); dow.add(0); }
  return { minute, hour, dom, month, dow, domAny: parts[2] === '*', dowAny: parts[4] === '*', text: parts.join(' ') };
}

const dayMatches = (c, d) => {
  const byDom = c.dom.has(d.getDate()), byDow = c.dow.has(d.getDay());
  if (c.domAny && c.dowAny) return true;
  if (c.domAny) return byDow;
  if (c.dowAny) return byDom;
  return byDom || byDow;
};

// The first matching minute after `after` (ms), or null within about five years.
export function cronNext(c, after) {
  const d = new Date(after);
  d.setSeconds(0, 0);
  d.setMinutes(d.getMinutes() + 1);
  const end = after + 5 * 366 * 86400e3;
  while (d.getTime() <= end) {
    if (!c.month.has(d.getMonth() + 1)) { d.setMonth(d.getMonth() + 1, 1); d.setHours(0, 0, 0, 0); continue; }
    if (!dayMatches(c, d)) { d.setDate(d.getDate() + 1); d.setHours(0, 0, 0, 0); continue; }
    if (!c.hour.has(d.getHours())) { d.setHours(d.getHours() + 1, 0, 0, 0); continue; }
    if (!c.minute.has(d.getMinutes())) { d.setMinutes(d.getMinutes() + 1, 0, 0); continue; }
    return d.getTime();
  }
  return null;
}
