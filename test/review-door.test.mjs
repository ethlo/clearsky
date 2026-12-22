import { test } from 'node:test';
import assert from 'node:assert/strict';
import { githubFilter, prOpening, githubWrite } from '../lib/github-gate.mjs';
import { reviewRequired, needsReview, readyFor, HOLD_REASON } from '../lib/review-loop.mjs';

const req = (method, url, body) => new Request(url, { method, body: body == null ? undefined : JSON.stringify(body) });
const gql = (query, variables = {}) => req('POST', 'https://api.github.com/graphql', { query, variables });
const opening = async (r) => prOpening(r, await githubWrite(r));

test('what opens a PR: gh pr create, gh pr ready, REST POST …/pulls, with draft read from the request', async () => {
  const create = 'mutation PullRequestCreate($input:CreatePullRequestInput!){createPullRequest(input:$input){pullRequest{id url}}}';
  assert.deepEqual(await opening(gql(create, { input: { repositoryId: 'R_kgDOabc', title: 't', draft: false } })), { kind: 'create', draft: false });
  assert.deepEqual(await opening(gql(create, { input: { repositoryId: 'R_kgDOabc', title: 't', draft: true } })), { kind: 'create', draft: true });
  assert.deepEqual(await opening(gql('mutation { createPullRequest(input: {repositoryId: "R_kgDOabc", baseRefName: "main", headRefName: "x", title: "t", draft: true}) { pullRequest { id } } }')), { kind: 'create', draft: true });
  assert.deepEqual(await opening(gql('mutation PullRequestReadyForReview($input:MarkPullRequestReadyForReviewInput!){markPullRequestReadyForReview(input:$input){clientMutationId}}', { input: { pullRequestId: 'PR_kwDOx' } })), { kind: 'ready', draft: false });
  assert.deepEqual(await opening(req('POST', 'https://api.github.com/repos/acme/api/pulls', { title: 't', head: 'x', base: 'main' })), { kind: 'create', draft: false });
  assert.deepEqual(await opening(req('POST', 'https://api.github.com/repos/acme/api/pulls', { title: 't', head: 'x', base: 'main', draft: true })), { kind: 'create', draft: true });
  assert.equal(await opening(gql('mutation { addComment(input: {subjectId: "PR_kwDOx", body: "hi"}) { clientMutationId } }')), null);
  assert.equal(await opening(req('POST', 'https://api.github.com/repos/acme/api/pulls/3/comments', { body: 'x' })), null);
  assert.equal(await opening(req('PATCH', 'https://api.github.com/repos/acme/api/pulls/3', { title: 'x' })), null);
});

test('which PRs need a ready review: ready ones by default, all, or none', () => {
  assert.equal(reviewRequired({}), 'ready-prs');
  assert.equal(reviewRequired({ AGENT_REVIEW_REQUIRED: 'all-prs' }), 'all-prs');
  assert.equal(reviewRequired({ AGENT_REVIEW_REQUIRED: 'off' }), 'off');
  assert.equal(reviewRequired({ AGENT_REVIEW_REQUIRED: 'nonsense' }), 'ready-prs');
  assert.equal(needsReview({ kind: 'create', draft: false }, 'ready-prs'), true);
  assert.equal(needsReview({ kind: 'create', draft: true }, 'ready-prs'), false, 'drafts go up so CI can run early');
  assert.equal(needsReview({ kind: 'create', draft: true }, 'all-prs'), true);
  assert.equal(needsReview({ kind: 'ready', draft: false }, 'off'), false);
  assert.equal(needsReview(null, 'all-prs'), false);
});

test('ready means ready for exactly this change', () => {
  const id = 'a'.repeat(40);
  assert.equal(readyFor({ changeId: id, verdict: 'ready' }, id), true);
  assert.equal(readyFor({ changeId: id, verdict: 'ready' }, 'b'.repeat(40)), false, 'changed since the verdict');
  assert.equal(readyFor({ changeId: id, verdict: 'fix_first' }, id), false);
  assert.equal(readyFor(undefined, id), false);
  assert.equal(readyFor({ changeId: id, verdict: 'ready' }, null), false);
});

test('the gate holds a PR the hold names, asks you, and says why when you decline', async () => {
  const asked = [], told = [];
  const create = gql('mutation($input:CreatePullRequestInput!){createPullRequest(input:$input){pullRequest{id}}}', { input: { repositoryId: 'R_kgDOabc', title: 't' } });
  let answer = false;
  const f = githubFilter(async (what, info) => { asked.push([what, info.why]); return answer; }, { told: (w) => told.push(w), hold: async ({ opening: o }) => (o.draft ? null : HOLD_REASON) });
  const no = await f(create);
  assert.equal(no.action, 'deny');
  assert.match(no.reason, /The user declined: GitHub change \(createPullRequest\)\. no ready review for this change yet/);
  assert.deepEqual(asked, [[`GitHub change (createPullRequest) (${HOLD_REASON})`, HOLD_REASON]]);
  answer = true;
  assert.equal((await f(gql('mutation($input:CreatePullRequestInput!){createPullRequest(input:$input){pullRequest{id}}}', { input: { title: 't' } }))).action, 'allow', 'Allow opens it anyway');
  assert.equal(told.length, 0, 'a held PR is asked, not just told');
  asked.length = 0;
  assert.equal((await f(gql('mutation($input:CreatePullRequestInput!){createPullRequest(input:$input){pullRequest{id}}}', { input: { title: 't', draft: true } }))).action, 'allow');
  assert.equal(asked.length, 0, 'a draft the hold lets through asks nothing');
  assert.deepEqual(told, ['GitHub change (createPullRequest)']);
});
