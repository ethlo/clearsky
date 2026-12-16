import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isCreate, createSummary, openVersions, ticketFields, pickedTicket, ticketArgv } from '../lib/new-ticket.mjs';
import { needs, serveBroker } from '../lib/broker.mjs';
import { newTicketFields } from '../lib/app/chat-gate.mjs';

const create = (...a) => ['jira', 'workitem', 'create', ...a];

test('a new ticket is one `twg jira workitem create`, and it always asks', () => {
  assert.ok(isCreate(create('--space', 'PAY', '--summary', 'S')));
  assert.ok(!isCreate(create('--help')), 'only its help');
  assert.ok(!isCreate(['jira', 'workitem', 'comment', 'create', '--issue-id', 'PAY-1']));
  assert.equal(needs('twg', create('--space', 'PAY'), ['twg jira workitem create']), 'ask', 'never-ask list or not');
  assert.deepEqual(createSummary(create('--space', 'PAY', '--summary', 'Fix it', '--type=Bug')), { project: 'PAY', summary: 'Fix it', type: 'Bug' });
});

test('the card offers the named project first, then the chat\'s and starred ones, each with its open versions', async () => {
  const versions = { PAY: [{ name: '2.13', released: true }, { name: '2.14', releaseDate: '2026-12-02T00:00:00Z' }, { name: '2.15' }] };
  const fields = await newTicketFields('PAY', ['PAY', 'WEB'], { starred: ['OPS', 'PAY'], versionsOf: async (k) => { if (k === 'OPS') throw new Error('no'); return versions[k] || []; } });
  const [project, version] = fields;
  assert.deepEqual(project.options.map((o) => o.value), ['PAY', 'WEB', 'OPS']);
  assert.equal(project.value, 'PAY');
  assert.equal(version.value, '', 'optional: starts on No fix version');
  assert.ok(!version.required);
  assert.deepEqual(version.choices.PAY.map((o) => o.label), ['2.14 (2026-12-02)', '2.15', 'No fix version']);
  assert.deepEqual(version.choices.WEB.map((o) => o.value), ['']);
  assert.ok(version.notes.OPS && !version.notes.WEB, 'a project whose versions couldn\'t be read says so');
  // only what the card offered
  assert.deepEqual(pickedTicket(fields, { project: 'PAY', version: '2.14' }), { project: 'PAY', version: '2.14' });
  assert.deepEqual(pickedTicket(fields, { project: 'WEB', version: '' }), { project: 'WEB', version: null });
  assert.equal(pickedTicket(fields, { project: 'PAY', version: '2.13' }), null, 'released: not offered');
  assert.equal(pickedTicket(fields, { project: 'EVIL', version: '' }), null);
  assert.deepEqual(pickedTicket(fields, { project: 'PAY' }), { project: 'PAY', version: null }, 'no version picked: none');
  assert.deepEqual(openVersions([{ name: '1', released: true }]).map((v) => v.name), ['1'], 'all released: offered anyway');
  assert.deepEqual(ticketFields({ project: null }).at(0).options, []);
});

test('the picked project and fix version go into the command twg runs', () => {
  const io = { readFile: (f) => { throw new Error(`no ${f}`); }, cwd: '/w' };
  // no version: the same command, in the project you picked
  assert.deepEqual(ticketArgv(create('--space', 'PAY', '--summary', 'S'), { project: 'WEB', version: null }, io), create('--summary', 'S', '--space', 'WEB'));
  assert.deepEqual(ticketArgv(create('--summary=S', '--project=PAY'), { project: 'WEB', version: null }, io), create('--summary=S', '--space', 'WEB'));
  // a version: in --fields-json, with the chat's own fields kept and its own fix version replaced
  const a = ticketArgv(create('--space', 'PAY', '--summary', 'Ledger CSV rounding', '--type', 'Bug', '--description', '## Why', '--fields-json', '{"labels":["csv"]}', '--field', 'fixVersions=[]', '-o', 'json'), { project: 'PAY', version: '2.14' }, io);
  assert.deepEqual(a, create('--summary', 'Ledger CSV rounding', '--type', 'Bug', '--description', '## Why', '-o', 'json', '--space', 'PAY', '--fields-json', '{"labels":["csv"],"fixVersions":[{"name":"2.14"}]}'));
  // its own --fields-json-input: read from the chat's folder and merged in
  const own = { ...io, readFile: (f) => (f === '/w/f.json' ? '{"priority":{"name":"High"}}' : null) };
  assert.deepEqual(ticketArgv(create('--summary', 'S', '--fields-json-input', 'f.json'), { project: 'PAY', version: '2.15' }, own),
    create('--summary', 'S', '--space', 'PAY', '--fields-json', '{"priority":{"name":"High"},"fixVersions":[{"name":"2.15"}]}'));
  // `--assignee @me` as your account
  assert.deepEqual(ticketArgv(create('--summary', 'S', '--assignee', '@me'), { project: 'PAY', version: null, me: 'acc-1' }, io), create('--summary', 'S', '--assignee', 'acc-1', '--space', 'PAY'));
  assert.throws(() => ticketArgv(create('--space', 'PAY'), { project: 'PAY', version: '2.14' }, io), /no summary/);
  assert.throws(() => ticketArgv(create('--summary', 'S', '--fields-json', '[1]'), { project: 'PAY', version: '2.14' }, io), /isn't a set of fields/);
});

test('through the door: the card\'s answer decides the project and version, Deny creates nothing', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ticket-'));
  const path = join(dir, 's', 'broker.sock');
  const work = join(dir, 'work'); mkdirSync(work);
  writeFileSync(join(work, 'desc.md'), '# Goal\n- one\n- two\n');
  const seen = [];
  let answer = { ticket: { project: 'PAY', version: '2.14' } };
  const run = (bin, argv, opts, cb) => {
    const f = argv.indexOf('--description-file');
    seen.push({ argv, description: f >= 0 ? readFileSync(argv[f + 1], 'utf8') : null });
    cb(null, '{"key":"PAY-450"}\n', '');
  };
  const server = serveBroker({ path, run, where: (key) => (key === 'k1' ? [work] : null), ask: async () => answer });
  await new Promise((r) => server.once('listening', r));
  const bin = fileURLToPath(new URL('../scripts/sandbox-bin/twg', import.meta.url));
  const go = (args) => new Promise((r) => execFile(process.execPath, [bin, ...args],
    { cwd: work, env: { ...process.env, CLEARSKY_BROKER_SOCKET: path, CLEARSKY_BROKER_KEY: 'k1' } }, (e, out, err) => r({ code: e ? e.code : 0, out, err })));
  try {
    assert.equal((await go(create('--space', 'WEB', '--summary', 'Rounding', '--description-file', 'desc.md'))).code, 0);
    const { argv, description } = seen.at(-1);
    assert.equal(argv[argv.indexOf('--space') + 1], 'PAY');
    assert.equal(argv[argv.indexOf('--fields-json') + 1], '{"fixVersions":[{"name":"2.14"}]}');
    assert.equal(description, '<h1>Goal</h1><ul><li><p>one</p></li><li><p>two</p></li></ul>', 'Markdown from the chat\'s file, as HTML');
    assert.deepEqual(argv.slice(-2), ['--description-format', 'html']);
    answer = { ticket: { project: 'WEB', version: null } };
    await go(create('--space', 'PAY', '--summary', 'Plain'));
    assert.deepEqual(seen.at(-1).argv, create('--summary', 'Plain', '--space', 'WEB'));
    answer = false;
    const before = seen.length;
    const no = await go(create('--space', 'PAY', '--summary', 'No'));
    assert.equal(no.code, 1); assert.match(no.err, /declined/);
    assert.equal(seen.length, before);
  } finally { server.close(); }
});

test('in Ask mode a step that only creates a ticket isn\'t asked about twice: the ticket card asks', async () => {
  const { ticketCreateStep, shellWords } = await import('../lib/new-ticket.mjs');
  assert.ok(ticketCreateStep('twg jira workitem create --space PAY --summary "Fix it; now & then"'));
  assert.ok(ticketCreateStep("cd ~/dev/pay && twg jira workitem create --space PAY --summary 'Fix it'"));
  assert.ok(ticketCreateStep('/usr/local/bin/twg jira workitem create --summary x'));
  assert.ok(ticketCreateStep('ticket new --title "Fix it" --project PAY'));
  assert.ok(!ticketCreateStep('ticket new --title "Fix it"', 'github'), 'GitHub issues have no ticket card');
  assert.ok(!ticketCreateStep('twg jira workitem create --summary x && git push'), 'another command after it');
  assert.ok(!ticketCreateStep('twg jira workitem create --summary x; rm -rf ~'));
  assert.ok(!ticketCreateStep('twg jira workitem create --summary x | tee out'));
  assert.ok(!ticketCreateStep('twg jira workitem create --summary x > out'));
  assert.ok(!ticketCreateStep('twg jira workitem create --summary "$(cat secret)"'));
  assert.ok(!ticketCreateStep('twg jira workitem create --summary `id`'));
  assert.ok(!ticketCreateStep('twg jira workitem create --help'));
  assert.ok(!ticketCreateStep('twg jira workitem transition --id PAY-1 --transition-id 31'));
  assert.ok(!ticketCreateStep('twg jira workitem create --summary "unclosed'));
  assert.deepEqual(shellWords(`a 'b c' "d \\"e\\"" f\\ g`), ['a', 'b c', 'd "e"', 'f g']);
});

test('a card goes when the command waiting on it gives up, so a retry doesn\'t leave two', async () => {
  const { brokerAsk } = await import('../lib/app/chat-gate.mjs');
  const { acpChats } = await import('../lib/app/chat-env.mjs');
  const events = [];
  const c = { agent: { brokerKey: 'k-gone' }, mode: 'ask', cwd: tmpdir(), jira: new Set(), waiting: new Map(), pending: new Map(), emit: (e) => events.push(e) };
  acpChats.set('gone-chat', c);
  try {
    const ac = new AbortController();
    const asked = brokerAsk({ key: 'k-gone', tool: 'outside', argv: ['./mvnw', 'verify'], cwd: tmpdir(), signal: ac.signal });
    assert.equal(c.pending.size, 1);
    ac.abort();
    assert.equal(await asked, false);
    assert.equal(c.pending.size, 0); assert.equal(c.waiting.size, 0);
    assert.equal(events.at(-1).type, 'permission-done'); assert.ok(events.at(-1).expired);
    // Answered before: giving up afterwards changes nothing.
    const ac2 = new AbortController();
    const second = brokerAsk({ key: 'k-gone', tool: 'outside', argv: ['ls'], cwd: tmpdir(), signal: ac2.signal });
    const [id, answer] = [...c.waiting][0];
    c.waiting.delete(id); answer({ optionId: 'allow' }); // as the answer's route does
    ac2.abort();
    assert.equal(await second, true);
    assert.ok(!events.some((e) => e.type === 'permission-done' && e.id === id));
  } finally { acpChats.delete('gone-chat'); }
});

test('the same ticket again after twg refused it keeps your answer on its card, until it is made', async () => {
  const { brokerAsk } = await import('../lib/app/chat-gate.mjs');
  const { acpChats } = await import('../lib/app/chat-env.mjs');
  const events = [];
  const c = { agent: { brokerKey: 'k-again' }, mode: 'sandboxed', cwd: tmpdir(), jira: new Set(), waiting: new Map(), pending: new Map(), emit: (e) => events.push(e) };
  acpChats.set('again-chat', c);
  const argv = (...more) => create('--space', 'PAY', '--summary', 'Fix the cache', ...more);
  const answerCard = () => new Promise((r) => {
    const tick = setInterval(() => {
      if (!c.waiting.size) return;
      clearInterval(tick);
      const [id, answer] = [...c.waiting][0];
      c.waiting.delete(id); answer({ optionId: 'allow', values: { project: 'PAY', version: '' } });
      r();
    }, 5);
  });
  try {
    const first = brokerAsk({ key: 'k-again', tool: 'twg', argv: argv('--assignee', 'someone'), cwd: tmpdir() });
    await answerCard();
    const ok = await first;
    assert.deepEqual(ok.ticket, { project: 'PAY', version: null });
    const cards = events.filter((e) => e.type === 'permission').length;
    // twg refused it; the chat runs it again with another flag: no second card.
    const again = await brokerAsk({ key: 'k-again', tool: 'twg', argv: argv('--assignee', 'me@example.com'), cwd: tmpdir() });
    assert.deepEqual(again.ticket, { project: 'PAY', version: null });
    assert.equal(events.filter((e) => e.type === 'permission').length, cards);
    assert.match(events.at(-1).text, /same ticket again/);
    // Made: the same ticket once more is a new one, and asks.
    again.created();
    const third = brokerAsk({ key: 'k-again', tool: 'twg', argv: argv(), cwd: tmpdir() });
    await answerCard();
    await third;
    assert.equal(events.filter((e) => e.type === 'permission').length, cards + 1);
  } finally { acpChats.delete('again-chat'); }
});

test('`--assignee @me` becomes your own Jira account', () => {
  const out = ticketArgv(create('--space', 'X', '--assignee', '@me', '--summary', 'S'), { project: 'PAY', version: null, me: '712020:abc' }, { readFile: () => '' });
  assert.deepEqual(out, create('--assignee', '712020:abc', '--summary', 'S', '--space', 'PAY'));
  assert.deepEqual(ticketArgv(create('--assignee=@me', '--summary', 'S'), { project: 'PAY', version: null, me: 'id1' }, { readFile: () => '' }), create('--assignee=id1', '--summary', 'S', '--space', 'PAY'));
  assert.deepEqual(ticketArgv(create('--assignee', '@me', '--summary', 'S'), { project: 'PAY', version: null }, { readFile: () => '' }), create('--assignee', '@me', '--summary', 'S', '--space', 'PAY'), 'left as it is when Clearsky couldn\'t find you');
});
