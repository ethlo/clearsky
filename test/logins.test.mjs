import { test } from 'node:test';
import assert from 'node:assert/strict';
import { problems } from '../lib/logins.mjs';

test('a source that lost its login, and CLI and plugin logins that are off, each show once', () => {
  const list = problems({
    cache: [['jira', { data: { needsLogin: true } }], ['jiraMentions', { data: { needsLogin: true } }], ['github', { data: { items: [] } }], ['grafana', { data: { needsLogin: true } }]],
    cli: { github: 'logged-in', jira: 'logged-out' },
    plugin: [{ name: 'slack-mcp', label: 'Slack', button: 'Log in', loggedIn: false }, { name: 'flyt', label: 'School', button: 'Log in', loggedIn: true }, { name: 'x', label: 'X', button: 'Log in', loggedIn: false, running: true }],
    label: (n) => ({ grafana: 'Grafana' }[n]),
  });
  assert.deepEqual(list, [
    { label: 'Jira', page: 'jira', why: 'login expired' },
    { label: 'Grafana', page: 'grafana', why: 'login expired' },
    { label: 'Slack', page: 'slack-mcp', why: 'not logged in' },
  ]);
});

test('nothing to show when every login works', () => {
  assert.deepEqual(problems({ cache: [['github', { data: {} }]], cli: { github: 'logged-in', jira: null } }), []);
});
