#!/usr/bin/env node
// Stand-in for Atlassian's Teamwork Graph CLI (twg) in tests. Logs its arguments and prints
// canned JSON in twg's { apiVersion, command, data, meta } envelope. Made-up tickets only.
import { appendFileSync } from 'node:fs';

const args = process.argv.slice(2);
if (process.env.FAKE_TWG_LOG) appendFileSync(process.env.FAKE_TWG_LOG, JSON.stringify(args) + '\n');
const arg = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const hoursAgo = (h) => new Date(Date.now() - h * 36e5).toISOString();
// Like real Jira, `self` points at an API host, not the site.
const self = (key) => `https://api.atlassian.com/ex/jira/0000/rest/api/3/issue/${key}`;
const command = args.filter((a) => !a.startsWith('-')).slice(0, 4).join(' ');
const print = (data) => process.stdout.write(JSON.stringify({ apiVersion: '1', command, data, meta: {} }));
const fail = (message) => { process.stdout.write(`ok: false\nerror:\n  code: "TWG_COMMAND_FAILED"\n  message: "${message}"\n---END---\n`); process.exit(1); };
const is = (...words) => words.every((w, i) => args[i] === w);

if (is('auth', 'profile', 'list')) {
  process.stdout.write(JSON.stringify({ profiles: [{ name: 'default', site: 'acme.atlassian.net', default: true }] }));
} else if (is('jira', 'space', 'query')) {
  print({ spaces: [{ key: 'OPS', name: 'Operations' }, { key: 'ABC', name: 'Alpha' }, { name: 'no key' }] });
} else if (is('jira', 'space', 'versions', 'query')) {
  // OPS lists its versions; ABC's come from its tickets.
  if (arg('--space') === 'OPS') print({ versions: [{ name: '1.0', released: true, releaseDate: '2026-01-10' }, { name: '1.1', releaseDate: '2026-12-01' }, { name: '0.9', archived: true }] });
  else fail('No versions for this space.');
} else if (is('jira', 'workitem', 'query')) {
  const jql = arg('--jql');
  if (jql.startsWith('project = "ABC" AND fixVersion is not EMPTY')) {
    print({ issues: [{ key: 'ABC-1', fields: { fixVersions: [{ name: '2.0' }] } }, { key: 'ABC-2', fields: { fixVersions: [{ name: '2.0' }, { name: '2.1', released: true }] } }] });
  } else if (jql.startsWith('project = "OPS" AND fixVersion = "1.1')) {
    print({ issues: [
      { key: 'OPS-1', self: self('OPS-1'), fields: { summary: 'Rotate certs', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, issuetype: { name: 'Task' }, priority: { name: 'High' }, assignee: { displayName: 'Alex' } } },
      { key: 'OPS-3', self: self('OPS-3'), fields: { summary: 'New runbook', status: { name: 'Done', statusCategory: { key: 'done' } }, issuetype: { name: 'Story' }, assignee: null } },
      { key: 'OPS-4', self: self('OPS-4'), fields: { summary: 'Alerts', status: { name: 'To Do', statusCategory: { key: 'new' } }, issuetype: { name: 'Bug' } } },
    ] });
  } else if (jql.startsWith('assignee = currentUser() ORDER')) {
    print({ issues: [{ key: 'OPS-1', self: self('OPS-1'), fields: { assignee: { accountId: 'abc123', displayName: 'Alex' } } }] });
  } else if (jql.startsWith('assignee')) {
    print({ issues: [{ key: 'OPS-1', self: self('OPS-1'), fields: { summary: 'Rotate certs',
      status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } }, priority: { name: 'High' },
      duedate: null, updated: hoursAgo(1), issuetype: { name: 'Task' }, project: { key: 'OPS' }, fixVersions: [{ name: '1.1' }] } }] });
  } else if (jql.startsWith('issuekey IN updatedBy(')) {
    print({ issues: [{ key: 'OPS-9', self: self('OPS-9'), fields: { summary: 'Pager rotation', status: { name: 'In Review', statusCategory: { key: 'indeterminate' } } } }] });
  } else if (jql.startsWith('comment ~ currentUser()')) {
    print({ issues: [{ key: 'OPS-2', self: self('OPS-2'), fields: { summary: 'Outage follow-up', status: { name: 'Open' } } }] });
  } else {
    print({ issues: [] });
  }
} else if (is('jira', 'workitem', 'get') && args.includes('--comments')) {
  print({ issues: [{ key: args[3], fields: { comment: { comments: [
    { id: '10', author: { accountId: 'zzz', displayName: 'Anna' }, created: hoursAgo(2), body: { type: 'doc', content: [
      { type: 'paragraph', content: [
        { type: 'text', text: 'Hi ' }, { type: 'mention', attrs: { id: 'abc123', text: '@Alex' } },
        { type: 'text', text: ', can you ' }, { type: 'text', text: 'check', marks: [{ type: 'strong' }] }, { type: 'text', text: ' this?' },
      ] },
    ] } },
    { id: '11', author: { accountId: 'zzz', displayName: 'Anna' }, created: hoursAgo(1), body: 'No mention here' },
    { id: '12', author: { accountId: 'abc123', displayName: 'Alex' }, created: hoursAgo(1), body: 'me: [~accountid:abc123]' },
    { id: '13', author: { accountId: 'yyy', displayName: 'Bob' }, created: hoursAgo(24 * 30), body: 'old [~accountid:abc123]' },
  ] } } }] });
} else if (is('jira', 'workitem', 'get') && args[3] !== 'OPS-1') {
  print({ issues: [{ key: args[3], fields: {} }] });
} else if (is('jira', 'workitem', 'get')) {
  print({ issues: [{ key: args[3], self: self(args[3]), fields: { summary: 'Rotate certs', status: { name: 'In Progress', statusCategory: { key: 'indeterminate' } },
    issuetype: { name: 'Task' }, priority: { name: 'High' }, fixVersions: [{ name: '1.1' }], description: 'Rotate the certs before they expire.' } }] });
} else if (is('jira', 'workitem', 'transition')) {
  const to = { 21: 'In Progress', 31: 'QA', 41: 'Done' };
  if (arg('--transition-id')) {
    if (!to[arg('--transition-id')]) fail('That transition is not available.');
    print({ key: arg('--id'), status: { name: to[arg('--transition-id')] } });
  } else {
    print({ key: arg('--id'), transitions: [{ id: '21', name: 'Start work', to: { name: 'In Progress' } }, { id: '31', name: 'Send to QA', to: { name: 'QA' } }, { id: '41', name: 'Close', to: { name: 'Done' } }] });
  }
} else {
  process.stderr.write(`unexpected: ${args.join(' ')}\n`);
  process.exit(2);
}
