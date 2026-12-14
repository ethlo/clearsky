import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJira, twgError } from '../lib/modules/jira.mjs';
import { twgData, twgSaid, envelopeFile, twgLogin, siteIn, twgBin } from '../lib/twg.mjs';

// What execFile rejects with when a command exits non-zero: "Command failed: <cmd>\n<stderr>".
const failed = (args, { stdout = '', stderr = '', code = 1, killed = false, signal = null } = {}) =>
  Object.assign(new Error(`Command failed: twg ${args.join(' ')}\n${stderr}`), { stdout, stderr, code, killed, signal });
const query = ['workitem', 'query', '--jql', 'assignee = currentUser()'];
const yamlError = (message, repair = '') => `ok: false\nerror:\n  code: "TWG_COMMAND_FAILED"\n  message: "${message}"\n${repair ? `  repair: "${repair}"\n` : ''}---END---\n`;

test('twg errors say what twg said, from its error envelope or stderr', () => {
  assert.equal(twgError(query, failed(query, { stdout: yamlError('Bad JQL near "x".', 'Check the query.') })).message, 'twg jira workitem query failed: Bad JQL near "x". (Check the query.)');
  assert.equal(twgError(query, failed(query, { stderr: 'Error: bad JQL\n' })).message, 'twg jira workitem query failed: Error: bad JQL');
  const e = twgError(query, failed(query, { stdout: yamlError('Your login expired.', 'Run twg login --force') }));
  assert.match(e.message, /Your login expired\. \(Run twg login --force\) \(the Atlassian login looks expired/);
  assert.equal(e.auth, true);
  assert.doesNotMatch(e.message, /Command failed/);
});

test('twg errors with nothing said give the exit code, and timeouts say so', () => {
  assert.equal(twgError(query, failed(query, { code: 2 })).message, 'twg jira workitem query failed: exited with 2 and said nothing');
  assert.equal(twgError(query, failed(query, { code: null, killed: true, signal: 'SIGTERM' })).message, 'twg jira workitem query failed: no answer within 90s (stopped). twg may not be reaching Jira: try logging in again');
  assert.equal(twgError(query, failed(query, { stderr: 'Error: bad JQL' })).auth, undefined);
});

test('twg\'s answers: the envelope unwrapped, a summary\'s file read, the login and site found', () => {
  assert.deepEqual(twgData('{"apiVersion":"1","command":"x","data":{"issues":[]},"meta":{}}'), { issues: [] });
  assert.deepEqual(twgData('[1]'), [1]);
  assert.equal(twgData(''), null);
  assert.throws(() => twgData('Logged in.'), /isn't JSON/);
  assert.deepEqual(twgData('output_files:\n  stdout: "/tmp/twg/a/stdout.json"\n---END---', { readFile: (p) => (p === '/tmp/twg/a/stdout.json' ? '{"data":{"n":1},"meta":{}}' : '') }), { n: 1 });
  assert.equal(envelopeFile('output_files:\n  stdout: "/home/me/.ssh/id"\n'), null, 'only files in the temp folder');
  assert.equal(twgSaid({ stdout: '{"ok":false,"error":{"message":"Denied"}}' }), 'Denied');
  assert.equal(twgLogin({ ok: true, out: '{"profiles":[{"name":"default","site":"acme.atlassian.net"}]}' }), 'logged-in');
  assert.equal(twgLogin({ ok: true, out: '{"profiles": []}' }), 'logged-out');
  assert.equal(twgLogin({ ok: false, missing: true, out: '' }), 'missing');
  assert.equal(twgLogin({ ok: false, out: 'Not logged in' }), 'logged-out');
  assert.equal(siteIn('{"site":"Acme.atlassian.net"}'), 'https://acme.atlassian.net');
  assert.equal(twgBin({ PATH: '/a:/b' }, { home: '/h', exists: (p) => p === '/b/twg' }), '/b/twg');
  assert.equal(twgBin({ PATH: '' }, { home: '/h', exists: (p) => p === '/h/.local/bin/twg' }), '/h/.local/bin/twg');
  assert.equal(twgBin({ PATH: '' }, { home: '/h', exists: () => false }), 'twg');
  assert.equal(twgBin({ TWG_BIN: '~/x/twg' }, { home: '/h' }), '/h/x/twg');
});

const jiraWith = (answer) => createJira({
  config: { days: 14, jira: { twg: 'twg', url: 'https://acme.atlassian.net', assignedJql: 'assignee = currentUser()' } },
  execFileP: async (_bin, args) => answer(args.slice(1)),
  settle: (p) => p.catch((e) => ({ error: e.message, ...(e.auth && { needsLogin: true }) })),
});

test('mentions pass on twg\'s own error instead of asking for an account id', async () => {
  const j = jiraWith((args) => { throw failed(args, { stdout: yamlError('Not logged in.', 'Run twg login') }); });
  await assert.rejects(j.jiraMe(), (e) => /Not logged in/.test(e.message) && e.auth && !/JIRA_ACCOUNT_ID/.test(e.message));
  const both = await j.fetchJira();
  assert.equal(both.needsLogin, true, 'so the page links to logging in again');
  assert.match(both.error, /workitem query failed: Not logged in\./);
});

test('your account id comes from a ticket you created when none is assigned to or reported by you', async () => {
  const asked = [];
  const j = jiraWith((args) => {
    const jql = args[args.indexOf('--jql') + 1];
    asked.push(jql);
    return { stdout: JSON.stringify({ apiVersion: '1', command: 'jira workitem query', data: { issues: jql.startsWith('creator') ? [{ key: 'ABC-1', fields: { creator: { accountId: 'abc123', displayName: 'Alex' } } }] : [] } }) };
  });
  assert.deepEqual(await j.jiraMe(), { id: 'abc123', name: 'Alex' });
  assert.equal(asked.length, 3);
  await j.jiraMe();
  assert.equal(asked.length, 3, 'found once and kept');
  const none = jiraWith(() => ({ stdout: '[]' }));
  await assert.rejects(none.jiraMe(), /no Jira ticket names you yet/);
});

test('twg gets its input closed, so a prompt can\'t hang it, and no agent mode', async () => {
  let ended = 0, env = null;
  const j = createJira({
    config: { days: 14, jira: { twg: 'twg', url: 'https://acme.atlassian.net' } },
    execFileP: (bin, args, o) => { env = o.env; return Object.assign(Promise.resolve({ stdout: '[]' }), { child: { stdin: { end: () => ended++ } } }); },
    settle: (p) => p,
  });
  process.env.TWG_AGENT_DEFAULTS = '1';
  try { await j.jiraSearch('assignee = currentUser()', ['key']); } finally { delete process.env.TWG_AGENT_DEFAULTS; }
  assert.equal(ended, 1);
  assert.equal(env.TWG_AGENT_DEFAULTS, undefined);
});
