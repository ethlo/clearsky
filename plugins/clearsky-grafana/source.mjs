// Grafana: `grafana …` for Copilot chats, to read logs, metrics and dashboards of your
// environments instead of a shell on servers (lib/grafana.mjs). It's a door: the chat's sandbox
// hands the command to Clearsky, and this runs it here with your Viewer login, which never goes
// in the sandbox. Environments that ask (prod) ask in the chat every time; while the VPN is off,
// it says so instead of failing. Clearsky logs every call and removes secrets from the output.

import { join } from 'node:path';
import { homedir } from 'node:os';
import { parseInstances, parseTokens, parseCommand, createGrafana, sessionStore, signature, USAGE } from './lib/grafana.mjs';

const sessions = sessionStore(join(homedir(), '.config', 'clearsky', 'grafana-sessions.json'));
const alive = {};

// Log checks share their settings: environment, query and window.
const envParam = (e) => ({ key: 'env', label: 'Environment', required: true, choices: parseInstances(e?.GRAFANA_INSTANCES, e?.GRAFANA_ASK).map((i) => i.name) });
const windowParam = (d) => ({ key: 'window', label: 'Window', placeholder: d, hint: 'how far back each check looks, like 15m or 1h' });
const logParams = (e, label, placeholder, win = '15m') => [envParam(e), { key: 'query', label, placeholder, required: true }, windowParam(win)];

export default (lends) => {
  // Read from the settings each time, so a change in Settings counts at once.
  let env = {};
  const instances = () => parseInstances(env.GRAFANA_INSTANCES, env.GRAFANA_ASK);
  const tokens = () => parseTokens(env.GRAFANA_TOKENS);
  const grafana = createGrafana({ instances, tokens, sessions });
  const use = (e) => { env = e || {}; };

  // The environment a check reads, if it can be reached now; else why it's skipped.
  async function reach(name, check) {
    const inst = grafana.find(name);
    if (!inst) throw new Error(`no Grafana environment "${name}"`);
    const v = await check.vpn?.();
    if (v?.known && !v.up) return { skip: `VPN off (${v.why})` };
    return inst;
  }
  // A log check: the lines in the window, grouped by kind (signature), most frequent first.
  async function logCheck(p, check, judge, { noItems = false } = {}) {
    use(check.env);
    if (!/^\d+[mhd]$/.test(p.window || '15m')) throw new Error('window is like 15m, 1h or 1d');
    const inst = await reach(p.env, check);
    if (inst.skip) return inst;
    const rows = await grafana.logLines(inst, p.query, { from: `now-${p.window || '15m'}`, limit: 2000 });
    const groups = new Map();
    for (const r of rows) {
      const app = r.labels.app || r.labels.service_name || r.labels.job || r.labels.container || '';
      const key = `${app}|${signature(r.line)}`;
      const g = groups.get(key) || { key, n: 0, sample: r.line, app };
      g.n++; g.sample = r.line;
      groups.set(key, g);
    }
    const list = [...groups.values()].sort((a, b) => b.n - a.n);
    return { ...judge(rows, list), items: noItems ? [] : list.slice(0, 50).map((g) => ({ key: g.key, text: `${g.n}× ${g.app ? `{${g.app}} ` : ''}${g.sample.slice(0, 400)}` })) };
  }

  return {
    // What's set up, for Settings → Plugins; Grafana itself is only called through the door.
    async fetch(ctx) {
      use(ctx.env);
      return { instances: instances().map((i) => i.name) };
    },

    // One browser login per environment (Settings → Plugins → Grafana).
    logins: {
      list(e) {
        use(e);
        const t = tokens();
        return instances().map((i) => ({
          id: i.name, label: `${i.name} (${new URL(i.url).host})${i.asks ? ', asks every time' : ''}`,
          loggedIn: !!t[i.name] || (!!sessions.get(i.name) && alive[i.name] !== 'expired'),
          detail: t[i.name] ? 'Viewer token' : alive[i.name] === 'expired' ? 'login expired' : sessions.get(i.name) ? `logged in ${new Date(sessions.get(i.name).at).toLocaleDateString()}` : 'not logged in',
          canLogOut: !t[i.name] && !!sessions.get(i.name),
        }));
      },
      async start(id, e) {
        use(e);
        const inst = grafana.find(id);
        if (!inst) throw new Error('no such Grafana environment');
        const host = new URL(inst.url).hostname;
        const cookie = await lends.cookieLogin({ url: `${inst.url}/login`, profile: join(homedir(), '.config', 'clearsky', 'browser'), pick: (cookies) => {
          const k = cookies.find((x) => x.name === 'grafana_session' && x.value && host.endsWith(x.domain.replace(/^\./, '')));
          return k && `grafana_session=${k.value}`;
        } });
        sessions.set(inst.name, cookie);
        delete alive[inst.name];
        const me = await grafana.call(inst, '/api/user');
        return { detail: `Logged in as ${me.login || me.email || 'you'}.` };
      },
      async stop(id, e) {
        use(e);
        if (grafana.find(id)) sessions.set(id, null);
      },
    },

    // The VPN check's default target, when VPN_CHECK isn't set: the first environment.
    vpnTargets: (e) => { use(e); return instances().map((i) => i.url); },

    // Grafana ends a login that sits unused: one read of your own user now and then keeps it,
    // while the VPN is on.
    async keepAlive(ctx) {
      use(ctx.env);
      const v = await ctx.vpn?.();
      if (v?.known && !v.up) return 'VPN off, skipped';
      Object.assign(alive, await grafana.keepAlive().catch(() => ({})));
      return Object.entries(alive).map(([k, x]) => `${k} ${x}`).join(', ') || 'nothing to keep';
    },

    // Checks for watches (Clearsky's Schedules → Only when): fixed queries on a schedule, no AI.
    // Environments that ask every time (prod) run only once you approve the watch's exact check.
    checks: {
      'new-log-kinds': {
        onlyNew: true,
        params: (e) => logParams(e, 'Lines to watch (LogQL)', '{app="api"} |= "ERROR"'),
        run: (p, check) => logCheck(p, check, (rows, groups) => ({ tripped: rows.length > 0, summary: `${rows.length} line${rows.length === 1 ? '' : 's'}, ${groups.length} kind${groups.length === 1 ? '' : 's'}` })),
      },
      'log-count': {
        params: (e) => [...logParams(e, 'Lines to count (LogQL)', '{app="api"} |= "ERROR"'), { key: 'above', label: 'Fire above', placeholder: '0', hint: 'more lines than this in the window' }],
        run: (p, check) => logCheck(p, check, (rows) => { const above = Number(p.above) || 0; return { tripped: rows.length > above, summary: `${rows.length} line${rows.length === 1 ? '' : 's'} in ${p.window || '15m'} (limit ${above})` }; }),
      },
      'no-logs': {
        params: (e) => logParams(e, 'Lines that should keep coming (LogQL)', '{app="api"}', '30m'),
        run: (p, check) => logCheck(p, check, (rows) => ({ tripped: rows.length === 0, summary: rows.length ? `${rows.length} lines in ${p.window || '30m'}` : `no lines in ${p.window || '30m'}` }), { noItems: true }),
      },
      metric: {
        params: (e) => [envParam(e), { key: 'query', label: 'Metric (PromQL)', placeholder: 'sum(rate(http_requests_total{code=~"5.."}[5m]))', required: true },
          { key: 'above', label: 'Fire above', placeholder: '' }, { key: 'below', label: 'Fire below', placeholder: '' }, windowParam('5m')],
        async run(p, check) {
          use(check.env);
          const inst = await reach(p.env, check);
          if (inst.skip) return inst;
          const series = await grafana.metricSeries(inst, p.query, { from: `now-${p.window || '5m'}` });
          const above = p.above === undefined || p.above === '' ? null : Number(p.above), below = p.below === undefined || p.below === '' ? null : Number(p.below);
          const out = series.filter((x) => x.values.length).map((x) => ({ name: x.name, last: x.values.at(-1) }))
            .filter((x) => (above != null && x.last > above) || (below != null && x.last < below));
          return { tripped: out.length > 0, summary: out.length ? `${out.length} of ${series.length} series past the limit` : `${series.length} series within the limit`,
            items: out.map((x) => ({ key: x.name, text: `${x.name} = ${Number(x.last.toPrecision(6))}` })) };
        },
      },
    },
    // Whether a check's settings read an environment that asks every time.
    checkNeedsApproval(p, e) { use(e); return !!grafana.find(p.env)?.asks; },

    doors: {
      grafana: {
        usage: USAGE,
        hint(e) {
          use(e);
          const list = instances();
          if (!list.length) return '';
          const asks = list.filter((i) => i.asks).map((i) => i.name);
          return `To read logs and metrics of our environments (${list.map((i) => i.name).join(', ')}), use \`grafana\` (\`grafana help\` lists its commands): it runs LogQL and PromQL read only, through Clearsky, which holds the login; there is no ssh to servers.${asks.length ? ` Reading ${asks.join(', ')} asks me each time, so ask for what you need in one go.` : ''}`;
        },
        async run(argv, door) {
          use(door.env);
          const cmd = parseCommand(argv);
          if (cmd.error) return { code: 2, stdout: '', stderr: `grafana: ${cmd.error}\n\n${USAGE}\n`, decided: 'refused' };
          const inst = cmd.env && grafana.find(cmd.env);
          if (inst) {
            const v = await door.vpn();
            if (v.known && !v.up) return { code: 1, target: inst.name, decided: 'vpn off', stderr: `Clearsky: Grafana ${inst.name} can't be reached: the VPN looks off (${v.why}). Tell the user to connect the VPN, then try again; don't work around it.\n` };
            if (inst.asks && door.chat.mode !== 'full') {
              const ok = await door.ask({ title: `Read Grafana ${inst.name} as you`,
                advice: { level: 'check', text: `Check first: this reads ${inst.name}. Logs there can hold customer data, and secrets Clearsky doesn't know the shape of.` } });
              if (!ok) return { code: 1, target: inst.name, decided: 'declined', stderr: `Clearsky: the user declined reading ${inst.name}. Ask what to do instead.\n` };
            }
          }
          return { code: 0, stdout: await grafana.run(cmd), target: inst?.name || null, decided: inst?.asks ? 'allowed' : 'read' };
        },
      },
    },
  };
};
