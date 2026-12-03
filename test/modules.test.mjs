import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hostAllowed, makeContext } from '../lib/sources.mjs';
import { workItems as githubItems } from '../lib/modules/github.mjs';
import { workItems as jiraItems } from '../lib/modules/jira.mjs';
import { ticketKeys, prNext } from '../lib/items.mjs';

test('a source reaches only the hosts in its manifest, and sees only its own settings', async () => {
  assert.ok(hostAllowed('https://api.foresatt.visma.no/v1/x', ['api.foresatt.visma.no']));
  assert.ok(hostAllowed('https://a.b.example.net/', ['*.example.net']));
  assert.ok(!hostAllowed('https://github.com/', ['*.example.net', 'api.foresatt.visma.no']));
  const ctx = makeContext({ label: 'School', settings: { FLYT_SCHOOL_KEY: {} }, manifest: { hosts: ['api.foresatt.visma.no'] } },
    { FLYT_SCHOOL_KEY: 'k', GITHUB_TOKEN: 'secret' });
  assert.deepEqual(ctx.env, { FLYT_SCHOOL_KEY: 'k' });
  await assert.rejects(ctx.json('https://api.github.com/user'), /not in its manifest/);
});

test('modules turn their data into work items with the next step', () => {
  const pr = { repo: 'acme/api', number: 1, title: 'ABC-5: Fix', url: 'u1', branch: 'feature/ops-1-x', issues: ['acme/api#9'], updatedAt: 'now', stamp: 's',
    status: { label: 'No reviewer yet', owner: 'me', tone: 'warn' }, approvals: [], changesRequested: [], pendingReviewers: [], botSuggestions: 0 };
  const [it] = githubItems({ myPrs: [pr] });
  assert.equal(it.kind, 'pr');
  assert.deepEqual(it.links, ['issue:ABC-5', 'issue:OPS-1', 'gh:acme/api#9']);
  assert.deepEqual(it.next, { label: 'Request review', run: 'review' });
  assert.equal(prNext({ ...pr, status: { label: '2 unresolved threads' } }).skill, 'continue');
  assert.equal(prNext({ ...pr, status: { label: 'In review rounds', owner: 'me' } }).label, 'Address Copilot\'s comments');
  assert.ok(prNext({ ...pr, status: { label: 'In review rounds', owner: 'others' } }).wait);
  const [t, w] = jiraItems({ assigned: [{ key: 'ABC-5', summary: 'x', url: 'j', status: 'In Progress', statusCategory: 'indeterminate' },
    { key: 'ABC-6', summary: 'y', url: 'k', status: 'In Review', statusCategory: 'indeterminate', waiting: true }] });
  assert.equal(t.next.run, 'start');
  assert.deepEqual(w.next, { label: 'Waiting: In Review', wait: true });
  assert.deepEqual(ticketKeys('UTF-8 and ABC-5', 'ops-2-y'), ['UTF-8', 'ABC-5', 'OPS-2']);
});

test('"Merge it" merges your PR the way the repo allows, and says why GitHub refused', async () => {
  const { createGitHub } = await import('../lib/modules/github.mjs');
  assert.deepEqual(prNext({ repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7', status: { label: 'Ready to merge' } }),
    { label: 'Merge it', run: 'merge', repo: 'acme/api', number: 7, url: 'https://github.com/acme/api/pull/7' });
  const calls = [];
  const http = async (url, o = {}) => { calls.push([o.method || 'GET', url, o.body]); return url.endsWith('/repos/acme/api') ? { allow_squash_merge: false, allow_merge_commit: true } : { merged: true }; };
  const gh = createGitHub({ config: { github: { api: 'https://gh.test', token: 't' } }, http, execFileP: async () => ({ stdout: '' }), daysAgoIso: () => '' });
  assert.deepEqual(await gh.mergePr('acme/api', 7), { method: 'merge' });
  assert.deepEqual(calls.at(-1), ['PUT', 'https://gh.test/repos/acme/api/pulls/7/merge', { merge_method: 'merge' }]);
});

test('prFacts says what GitHub knows of PRs by number or branch: open with its reviews, merged, closed, or none', async () => {
  const { createGitHub } = await import('../lib/modules/github.mjs');
  let query;
  const pr = (o) => ({ __typename: 'PullRequest', number: 1, url: 'u', state: 'OPEN', merged: false, isDraft: false, reviews: { nodes: [] }, reviewRequests: { nodes: [] }, ...o });
  const http = async (url, o) => { query = o.body.query; return { data: {
    viewer: { login: 'me' },
    p0: { issueOrPullRequest: pr({ reviewRequests: { nodes: [{ requestedReviewer: { __typename: 'User', login: 'sam' } }] } }) },
    p1: { issueOrPullRequest: pr({ number: 2, state: 'MERGED', merged: true, mergedAt: '2026-12-02T09:00:00Z' }) },
    p2: { issueOrPullRequest: pr({ number: 3, state: 'CLOSED' }) },
    p3: { issueOrPullRequest: { __typename: 'Issue' } },
    p4: null,
    // By branch: the newest PR opened since the chat started there, not an older one of the same name.
    p5: { pullRequests: { nodes: [pr({ number: 9, createdAt: '2026-11-01T00:00:00Z', state: 'MERGED', merged: true })] } },
    p6: { pullRequests: { nodes: [pr({ number: 11, createdAt: '2026-12-02T08:00:00Z', state: 'MERGED', merged: true, mergedAt: '2026-12-02T10:00:00Z' }), pr({ number: 9, createdAt: '2026-11-01T00:00:00Z' })] } },
  } }; };
  const gh = createGitHub({ config: { github: { api: 'https://gh.test', token: 't' } }, http, execFileP: async () => ({ stdout: '' }), daysAgoIso: () => '' });
  const since = '2026-12-02T07:00:00.000Z';
  const list = await gh.prFacts([...[1, 2, 3, 4, 5].map((number) => ({ repo: 'acme/app', number })), { repo: 'acme/app', branch: 'feat', since }, { repo: 'acme/app', branch: 'feat', since }]);
  assert.match(query, /p0: repository\(owner: "acme", name: "app"\) \{ issueOrPullRequest\(number: 1\)/);
  assert.match(query, /p5: repository\(owner: "acme", name: "app"\) \{ pullRequests\(headRefName: "feat"/);
  assert.equal(list[0].state, 'open');
  assert.deepEqual(list[0].pendingReviewers, ['sam']);
  assert.deepEqual(list.slice(1, 5).map((f) => f.state), ['merged', 'closed', 'none', 'none']);
  assert.equal(list[1].mergedAt, '2026-12-02T09:00:00Z');
  assert.equal(list[5].state, 'none', 'an older PR of the same branch name is not this chat\'s');
  assert.deepEqual([list[6].state, list[6].number, list[6].mergedAt], ['merged', 11, '2026-12-02T10:00:00Z']);
  // Names that could break the query, and main, aren't asked.
  assert.deepEqual(await gh.prFacts([{ repo: 'acme/app") { x }', number: 1 }, { repo: 'acme/app', branch: 'main' }]), [null, null]);
});
