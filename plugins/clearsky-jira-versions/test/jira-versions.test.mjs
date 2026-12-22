// The door's commands, the change it works out, and the whole plugin against a fake twg (the
// Teamwork Graph CLI) that keeps made-up tickets in memory. Nothing here reaches Atlassian.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseCommand, fixVersionsOf, transitionsOf, change, createTwg, createVersions, envelopeFile, errorOf, updateFlags, siteFrom, twgBin } from '../lib/jira-versions.mjs';
import makePlugin from '../source.mjs';
import { core } from './core.mjs';

const { parseManifest } = await core('lib/plugins.mjs');

// A fake twg: `exec(bin, args, opts)` as runProgram, answering from `tickets`. `calls` keeps
// each argument list. `login` can be 'ok', 'expired' or 'none'.
function fakeTwg({ tickets = {}, login = 'ok', canWrite = true, help = 'Usage: twg jira workitem update --id <KEY> [--fields-json <json>] [--field k=v]' } = {}) {
  const calls = [];
  const ok = (j) => ({ code: 0, stdout: JSON.stringify(j), stderr: '' });
  const fail = (message, repair = '') => ({ code: 1, stdout: `ok: false\nerror:\n  code: "TWG_COMMAND_FAILED"\n  message: "${message}"\n${repair ? `  repair: "${repair}"\n` : ''}---END---\n`, stderr: '' });
  const flag = (args, f) => { const i = args.indexOf(f); return i > -1 ? args[i + 1] : undefined; };
  const exec = async (bin, args, opts = {}) => {
    calls.push(args);
    const a = args.join(' ');
    if (a.startsWith('help describe')) return { code: 0, stdout: help, stderr: '' };
    if (a.startsWith('auth profile list')) return login === 'none' ? ok({ profiles: [] }) : ok({ profiles: [{ name: 'default', site: 'acme.atlassian.net' }] });
    if (a.startsWith('login')) {
      opts.onOutput?.('Open https://auth.atlassian.com/authorize?x=1 to log in.\nOpen it in your browser? [Y/n] ', (s) => calls.push(['stdin', s]));
      login = 'ok';
      return { code: 0, stdout: 'Logged in.', stderr: '' };
    }
    if (a.startsWith('logout')) { login = 'none'; return { code: 0, stdout: '', stderr: '' }; }
    if (login !== 'ok') return fail(login === 'expired' ? 'Your login expired.' : 'Not logged in.', 'Run twg login --force');
    if (a.startsWith('jira workitem get')) {
      const t = tickets[args[3]];
      return t ? ok({ apiVersion: 1, command: 'jira workitem get', data: { issues: [{ key: args[3], fields: { fixVersions: t.fixVersions } }] } }) : fail(`Issue ${args[3]} does not exist or you do not have permission to see it.`);
    }
    if (a.startsWith('jira workitem update')) {
      if (!canWrite) return fail('You do not have permission to edit this work item.');
      const key = flag(args, '--id');
      const fields = JSON.parse(flag(args, '--fields-json'));
      tickets[key].fixVersions = fields.fixVersions.map((v) => (v.id ? tickets[key].fixVersions.find((x) => String(x.id) === v.id) : { id: 900, name: v.name }));
      return ok({ data: { key } });
    }
    if (a.startsWith('jira workitem transition')) {
      if (flag(args, '--transition-id')) throw new Error('the door must never move a ticket');
      return ok({ data: { key: flag(args, '--id'), transitions: [{ id: '21', name: 'Start work', to: { name: 'In Progress' }, requirements: [] }, { id: '31', name: 'Send to QA', to: { name: 'QA' } }] } });
    }
    return fail(`unknown command ${a}`);
  };
  return { exec, calls };
}
const home = mkdtempSync(join(tmpdir(), 'twg-home-'));
mkdirSync(join(home, 'bin'));
writeFileSync(join(home, 'bin', 'twg'), '');
const ENV = { TWG_BIN: join(home, 'bin', 'twg') };
const demoTickets = () => ({ 'ACME-1': { fixVersions: [{ id: 10, name: '1.6.0', released: true }] }, 'ACME-2': { fixVersions: [] }, 'ACME-3': { fixVersions: [{ id: 11, name: '1.7.0' }] } });

test('the manifest is valid, runs twg and gives chats one door', () => {
  const m = parseManifest(JSON.parse(readFileSync(new URL('../clearsky-plugin.json', import.meta.url), 'utf8')));
  assert.deepEqual(m.doors.map((d) => d.name), ['jira-versions']);
  assert.deepEqual(m.clis, ['twg']);
  assert.ok(m.outside);
});

test('commands are checked before anything reaches Jira', () => {
  assert.deepEqual(parseCommand(['add', '1.7.0', 'ACME-1', 'acme-2,ACME-3', 'ACME-1']), { cmd: 'add', versions: ['1.7.0'], keys: ['ACME-1', 'ACME-2', 'ACME-3'] });
  assert.deepEqual(parseCommand(['remove', '1.7.0, 1.7.1', 'ACME-4']), { cmd: 'remove', versions: ['1.7.0', '1.7.1'], keys: ['ACME-4'] });
  assert.deepEqual(parseCommand(['show', 'ACME-1']), { cmd: 'show', keys: ['ACME-1'] });
  assert.deepEqual(parseCommand(['transitions', 'acme-1']), { cmd: 'transitions', keys: ['ACME-1'] });
  assert.deepEqual(parseCommand([]), { cmd: 'help' });
  assert.match(parseCommand(['add', 'ACME-1', 'ACME-2']).error, /version first/);
  assert.match(parseCommand(['add', '1.7.0']).error, /tickets/);
  assert.match(parseCommand(['add', '1.7.0', 'not-a-key']).error, /not a ticket key/);
  assert.match(parseCommand(['add', '1.7.0', 'ACME-1', '--jql', 'x']).error, /unknown option/);
  assert.match(parseCommand(['transitions', 'ACME-1', 'ACME-2']).error, /one ticket/);
  assert.match(parseCommand(['set', '1.7.0', 'ACME-1']).error, /unknown command/);
  assert.match(parseCommand(['show']).error, /tickets/);
});

test('the change keeps the other versions and matches names as Jira does', () => {
  const had = [{ id: '10', name: '1.6.0' }, { id: '11', name: '1.7.0' }];
  assert.deepEqual(change(had, 'add', ['1.7.0']), { after: had, changed: false });
  assert.deepEqual(change(had, 'add', ['1.8.0']), { after: [...had, { name: '1.8.0' }], changed: true });
  assert.deepEqual(change(had, 'remove', [' 1.7.0 ']), { after: [had[0]], changed: true });
  assert.deepEqual(change(had, 'remove', ['2.0']), { after: had, changed: false });
});

test('fix versions and transitions are found in the shapes twg may send, and never guessed', () => {
  const v = [{ id: 1, name: '1.6.0', released: true }];
  assert.deepEqual(fixVersionsOf({ data: { issues: [{ key: 'A-1', fields: { fixVersions: v } }] } }), [{ id: '1', name: '1.6.0' }]);
  assert.deepEqual(fixVersionsOf({ key: 'A-1', fields: { fixVersions: null } }), []);
  assert.deepEqual(fixVersionsOf({ fields: { fixVersions: ['1.6.0', '1.7.0'] } }), [{ name: '1.6.0' }, { name: '1.7.0' }]);
  assert.equal(fixVersionsOf({ fields: { summary: 'x' } }), null, 'no fixVersions field: no guess');
  assert.equal(fixVersionsOf(undefined), null);
  assert.deepEqual(transitionsOf({ data: { transitions: [{ id: 21, name: 'Start', to: { name: 'In Progress' } }, { id: 31, name: 'Done', to: 'Done' }] } }),
    [{ id: '21', name: 'Start', to: 'In Progress' }, { id: '31', name: 'Done', to: 'Done' }]);
  assert.deepEqual(transitionsOf([{ id: '5', name: 'Close' }]), [{ id: '5', name: 'Close', to: 'Close' }]);
  assert.equal(transitionsOf({ data: {} }), null);
});

test('twg\'s answers: the file a summary names, its error words, its flags, the site', () => {
  const tmp = mkdtempSync(join(tmpdir(), 'twg-out-'));
  assert.equal(envelopeFile(`output_files:\n  stdout: "${tmp}/twg/a/stdout.json"\n  stdout_lines: 3\ncommand: "x"\n---END---`, { tmp }), join(tmp, 'twg/a/stdout.json'));
  assert.equal(envelopeFile('output_files:\n  stdout: "/home/me/.ssh/id_rsa"\n', { tmp }), null, 'only files in the temp folder');
  assert.equal(envelopeFile('{"data":1}'), null);
  assert.equal(errorOf({ stdout: 'ok: false\nerror:\n  message: "No such issue."\n  repair: "Check the key."\n' }), 'No such issue. (Check the key.)');
  assert.equal(errorOf({ stdout: '{"ok":false,"error":{"message":"Denied"}}' }), 'Denied');
  assert.equal(errorOf({ stderr: 'boom\n' }), 'boom');
  assert.deepEqual(updateFlags('--key <KEY>  --fields-json <json>'), { id: '--key', fields: '--fields-json' });
  assert.deepEqual(updateFlags('--id <KEY> --field <k=v>'), { id: '--id', fields: '--field' });
  assert.deepEqual(updateFlags(''), { id: '--id', fields: '--fields-json' });
  assert.equal(siteFrom('https://Acme.atlassian.net/jira'), 'acme.atlassian.net');
  assert.equal(siteFrom('acme'), 'acme');
  assert.equal(siteFrom(''), null);
  assert.equal(twgBin({}, { home: '/h', path: '/a:/b', exists: (p) => p === '/b/twg' }), '/b/twg');
  assert.equal(twgBin({}, { home: '/h', path: '/a', exists: (p) => p === '/h/.local/bin/twg' }), '/h/.local/bin/twg');
  assert.equal(twgBin({}, { home: '/h', path: '', exists: () => false }), null);
  assert.equal(twgBin({ TWG_BIN: '~/x/twg' }, { home: '/h', exists: (p) => p === '/h/x/twg' }), '/h/x/twg');
  assert.equal(twgBin({ TWG_BIN: '/gone/twg' }, { home: '/h', exists: () => false }), null);
});

test('add asks once with each ticket before and after, then writes only fixVersions', async () => {
  const tickets = demoTickets();
  const f = fakeTwg({ tickets });
  const v = createVersions({ twg: createTwg({ env: () => ENV, exec: f.exec }) });
  const asked = [];
  const r = await v.run(parseCommand(['add', '1.7.0', 'ACME-1', 'ACME-2', 'ACME-3']), async (d) => { asked.push(d); return true; });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(asked.length, 1);
  assert.match(asked[0], /Add fix version 1\.7\.0 to ACME-1, ACME-2\n/);
  assert.match(asked[0], /ACME-1: 1\.6\.0 → 1\.6\.0, 1\.7\.0/);
  assert.match(asked[0], /ACME-3: 1\.7\.0 \(has it already\)/);
  assert.deepEqual(tickets['ACME-1'].fixVersions.map((x) => x.name), ['1.6.0', '1.7.0']);
  assert.deepEqual(tickets['ACME-2'].fixVersions.map((x) => x.name), ['1.7.0']);
  const updates = f.calls.filter((a) => a[1] === 'workitem' && a[2] === 'update');
  assert.equal(updates.length, 2);
  assert.deepEqual(JSON.parse(updates[0][updates[0].indexOf('--fields-json') + 1]), { fixVersions: [{ id: '10' }, { name: '1.7.0' }] });
  assert.ok(f.calls.every((a) => a[0] === 'stdin' || a[0] === 'help' || a.includes('-o')), 'JSON asked for every time');
  assert.equal(f.calls.filter((a) => a[0] === 'help').length, 1, 'flags looked up once');
});

test('a decline, nothing to change, an unknown ticket and a login that may not write', async () => {
  const tickets = demoTickets();
  const v = createVersions({ twg: createTwg({ env: () => ENV, exec: fakeTwg({ tickets }).exec }) });
  let r = await v.run(parseCommand(['remove', '1.7.0', 'ACME-3']), async () => false);
  assert.equal(r.decided, 'declined');
  assert.equal(tickets['ACME-3'].fixVersions.length, 1);
  r = await v.run(parseCommand(['remove', '9.9', 'ACME-3']), async () => { throw new Error('must not ask'); });
  assert.match(r.stdout, /Nothing to change/);
  r = await v.run(parseCommand(['show', 'ACME-1', 'ACME-404']), async () => true);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /ACME-1: 1\.6\.0\nACME-404: twg said: Issue ACME-404 does not exist/);
  const ro = createVersions({ twg: createTwg({ env: () => ENV, exec: fakeTwg({ tickets, canWrite: false }).exec }) });
  r = await ro.run(parseCommand(['add', '2.0', 'ACME-2']), async () => true);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /ACME-2: not changed: twg said: You do not have permission/);
  assert.match(r.stdout, /Teamwork Graph CLI/);
});

test('transitions only list: nothing moves', async () => {
  const f = fakeTwg({ tickets: demoTickets() });
  const v = createVersions({ twg: createTwg({ env: () => ({ ...ENV, JIRA_TWG_SITE: 'acme' }), exec: f.exec }) });
  const r = await v.run(parseCommand(['transitions', 'ACME-1']), async () => { throw new Error('must not ask'); });
  assert.equal(r.code, 0);
  assert.match(r.stdout, /Start work → In Progress\nSend to QA → QA/);
  const call = f.calls.find((a) => a[1] === 'workitem' && a[2] === 'transition');
  assert.deepEqual(call, ['jira', 'workitem', 'transition', '--id', 'ACME-1', '--site', 'acme', '-o', 'json']);
});

test('the plugin: log in from Settings, the door after an OK, the board\'s transitions, then log out', async () => {
  const tickets = demoTickets();
  const f = fakeTwg({ tickets, login: 'none' });
  const offers = new Map(), opened = [];
  const p = makePlugin({ openUrl: (u) => opened.push(u), offer: (n, fn) => offers.set(n, fn) }, { exec: f.exec });
  assert.equal((await p.fetch({ env: ENV })).loggedIn, false);
  assert.equal(p.doors['jira-versions'].hint(ENV), '', 'no hint before a login');
  assert.equal(await offers.get('jiraTransitions')('ACME-1'), null, 'no transitions before a login');
  const r = await p.logins.start('atlassian', ENV);
  assert.match(r.detail, /Logged in/);
  assert.deepEqual(opened, ['https://auth.atlassian.com/authorize?x=1']);
  assert.deepEqual(f.calls.find((a) => a[0] === 'stdin'), ['stdin', 'n\n'], 'twg opens no browser of its own');
  assert.equal(p.logins.list(ENV)[0].loggedIn, true);
  assert.match(p.doors['jira-versions'].hint(ENV), /jira-versions transitions/);
  const asks = [];
  const out = await p.doors['jira-versions'].run(['add', '1.8.0', 'ACME-1'], { env: ENV, ask: async (q) => { asks.push(q); return true; } });
  assert.equal(out.code, 0, out.stderr);
  assert.equal(asks[0].title, 'Change Jira fix versions as you');
  assert.deepEqual(tickets['ACME-1'].fixVersions.map((x) => x.name), ['1.6.0', '1.8.0']);
  assert.deepEqual((await offers.get('jiraTransitions')('ACME-1')).map((t) => t.to), ['In Progress', 'QA']);
  await p.logins.stop('atlassian', ENV);
  assert.equal(p.logins.list(ENV)[0].loggedIn, false);
  const after = await p.doors['jira-versions'].run(['show', 'ACME-1'], { env: ENV, ask: async () => true });
  assert.equal(after.decided, 'not logged in');
  assert.match(after.stderr, /Not logged in.*Log in again under Settings/);
});

test('no twg installed: says how to install it, runs nothing and asks nothing', async () => {
  const exec = async () => { throw new Error('must not run'); };
  const env = { TWG_BIN: join(home, 'nowhere', 'twg') };
  const p = makePlugin({ openUrl: () => {} }, { exec });
  const r = await p.doors['jira-versions'].run(['add', '1.0', 'ACME-1'], { env, ask: async () => { throw new Error('must not ask'); } });
  assert.equal(r.decided, 'not installed');
  assert.match(r.stderr, /isn't installed.*teamwork-graph\.atlassian\.com\/cli\/install/);
  assert.deepEqual(await createTwg({ env: () => env, exec }).status(), { loggedIn: false, detail: 'twg is not installed', missing: true });
});
