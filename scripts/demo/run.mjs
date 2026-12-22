#!/usr/bin/env node
// Clearsky with made-up data, for screenshots and trying it out: `node scripts/demo/run.mjs`
// (port 7790, or the first argument). It runs a stand-in for GitHub, Slack and the calendar,
// a fake twg and Copilot (this folder), in a throw-away home folder, so nothing of yours is
// read or touched and nothing leaves this machine.

import { HOME as home, MADE } from './home.mjs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, rmSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { github, standup, slack, calendar, ago, ME, standupAt, hhmm, READ_MARKS } from './data.mjs';
import { CHAT, SESSIONS } from './chat.mjs';
import { useGitHubIssues, milestones, milestoneRows, standupIssues } from './github-issues.mjs';

// CLEARSKY_DEMO_TRACKER=github: GitHub Issues as the tracker instead of Jira (lib/tracker.mjs).
const ghIssues = process.env.CLEARSKY_DEMO_TRACKER === 'github';
// CLEARSKY_DEMO_AGENT=claude: chats in Claude Code instead of Copilot (lib/agents.mjs), with the
// same stand-in; =both: both installed, Copilot by default and Claude Code for ~/dev/private.
const claude = process.env.CLEARSKY_DEMO_AGENT === 'claude', both = process.env.CLEARSKY_DEMO_AGENT === 'both';
if (ghIssues) useGitHubIssues();

process.env.TZ ||= 'Europe/Oslo'; // the demo's clock, for Clearsky and the made-up meetings alike
const here = dirname(fileURLToPath(import.meta.url));
const port = Number(process.argv[2]) || 7790;
let demoBudget = 3620;

const fake = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  // GitHub's answers say what is left of the hour's budget (Usage → GitHub API).
  const rate = req.url.endsWith('/graphql') ? { 'x-ratelimit-resource': 'graphql', 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': String(demoBudget = Math.max(0, demoBudget - 2)), 'x-ratelimit-reset': String(Math.floor(Date.now() / 36e5 + 1) * 3600) } : {};
  const send = (o, type = 'application/json') => { res.writeHead(200, { 'Content-Type': type, ...rate }); res.end(typeof o === 'string' ? o : JSON.stringify(o)); };
  const q = body ? JSON.parse(body).query || '' : '';
  if (req.url === '/graphql') {
    if (q.includes('defaultBranchRef')) {
      // Builds: made-up main branches, one failing and one still building.
      const repos = [...q.matchAll(/(r\d+): repository\(owner: "([^"]+)", name: "([^"]+)"\)/g)];
      const look = { 'payments-api': ['SUCCESS', 'v2.14.0', 'Round split refunds once'], 'web-shop': ['FAILURE', 'v5.3.1', 'Show refund status on orders'], infra: ['PENDING', null, 'Bump the base image'] };
      return send({ data: Object.fromEntries(repos.map(([, alias, owner, name], i) => {
        const [state, tag, title] = look[name] || ['SUCCESS', null, 'Update dependencies'];
        const checks = [{ __typename: 'CheckRun', name: 'build', status: state === 'PENDING' ? 'IN_PROGRESS' : 'COMPLETED', conclusion: state === 'PENDING' ? null : state, detailsUrl: `https://github.com/${owner}/${name}/actions/runs/${900 + i}` }];
        return [alias, { nameWithOwner: `${owner}/${name}`, url: `https://github.com/${owner}/${name}`,
          defaultBranchRef: { name: 'main', target: { oid: `abc${i}def0123`, abbreviatedOid: `abc${i}def`, committedDate: new Date(Date.now() - (i + 1) * 36e5).toISOString(), messageHeadline: title,
            url: `https://github.com/${owner}/${name}/commit/abc${i}def`, author: { user: { login: ['anna', 'bob', ME][i % 3] } }, statusCheckRollup: { state, contexts: { nodes: checks } } } },
          latestRelease: tag ? { tagName: tag, name: tag, publishedAt: new Date(Date.now() - (i + 2) * 864e5).toISOString(), url: `https://github.com/${owner}/${name}/releases/tag/${tag}` } : null,
          refs: { nodes: tag ? [{ name: tag }] : [{ name: 'v0.9.2' }] } }];
      })) });
    }
    if (q.includes('closed: search')) { const d = standupIssues(); return send({ data: { closed: { nodes: d.closed }, touched: { nodes: d.touched } } }); }
    if (q.includes('milestones(first')) { const v = JSON.parse(body).variables || {}; return send({ data: { repository: { milestones: { nodes: milestones[`${v.o}/${v.n}`] || [] } } } }); }
    if (q.includes('issueCount')) {
      const m = (JSON.parse(body).variables?.q || '').match(/^repo:(\S+) milestone:"(.*)"$/);
      const nodes = m ? milestoneRows(m[1], m[2]) : [];
      return send({ data: { search: { issueCount: nodes.length, nodes } } });
    }
    if (q.includes('viewer { repositories(')) return send({ data: { viewer: { repositories: { nodes: ['payments-api', 'web-shop', 'infra', 'docs'].map((n) => ({ nameWithOwner: `acme/${n}`, isArchived: false })) } } } });
    if (q.includes('reviewed: search')) return send({ data: { mine: { nodes: standup.mine }, reviewed: { nodes: standup.reviewed } } });
    if (q.includes('nodes(ids:')) { const ids = JSON.parse(body).variables.ids; return send({ data: { nodes: ids.map((id) => github.myPrs.find((x) => x.id === id) || null) } }); }
    if (q.includes('reviewRequested: search')) return send({ data: { reviewRequested: { nodes: github.reviewRequested }, myPrs: { nodes: github.myPrs }, mentions: { nodes: github.mentions }, assigned: { nodes: github.assigned } } });
    if (q.includes('assignableUsers')) return send({ data: { viewer: { login: ME }, repository: { assignableUsers: { nodes: ['anna', 'bob', 'carla', 'dev'].map((login) => ({ login, name: login })) }, pullRequest: { author: { login: ME }, suggestedReviewers: [{ reviewer: { login: 'anna', name: 'Anna Berg' } }], reviewRequests: { nodes: [] }, reviews: { nodes: [] } } } } });
    if (q.includes('pullRequest(number')) {
      const { number } = JSON.parse(body).variables || {};
      const p = [...github.reviewRequested, ...github.myPrs].find((x) => x.number === Number(number)) || github.myPrs[0];
      return send({ data: { repository: { pullRequest: { ...p, bodyText: `${p.title}. Splits the refund across the payment methods in proportion, and books each part in the ledger.`, author: p.author } } } });
    }
    if (q.includes('search(query: $q')) return send({ data: { viewer: { login: ME }, search: { nodes: [] } } });
    if (q.includes('viewer { login }')) return send({ data: { viewer: { login: ME } } });
    return send({ data: {} });
  }
  if (req.url === '/slack/auth.test') return send({ ok: true, user_id: 'U1', user: ME, team: 'Acme' });
  if (req.url.startsWith('/slack/search.messages')) {
    return send({ ok: true, messages: { matches: slack.map((m, i) => ({ ts: String((Date.now() - m.h * 36e5) / 1000), user: `U${i + 2}`, username: m.user, text: m.text,
      channel: m.channel ? { name: m.channel, is_im: false } : { is_im: true }, permalink: `https://acme.slack.com/archives/C${i}/p${i}` })) } });
  }
  if (req.url === '/calendar.ics') return send(calendar(), 'text/calendar');
  const arts = req.url.match(/^\/repos\/[^/]+\/([^/]+)\/actions\/artifacts/);
  if (arts) {
    const i = { 'payments-api': 0, 'web-shop': 1, infra: 2 }[arts[1]] ?? 3;
    return send({ artifacts: i === 2 ? [] : [{ name: `${arts[1]}-dist`, size_in_bytes: 18_400_000 + i * 3e6, created_at: new Date(Date.now() - (i + 1) * 36e5 - 6e5).toISOString(), expired: false,
      workflow_run: { id: 900 + i, head_branch: 'main', head_sha: i === 1 ? 'f00ba47c' : `abc${i}def0` } },
    { name: `${arts[1]}-dist`, size_in_bytes: 1e6, created_at: new Date().toISOString(), expired: false, workflow_run: { id: 1, head_branch: 'feature-x', head_sha: '1234567' } }] });
  }
  if (req.url.startsWith('/repos/')) return send([]);
  res.writeHead(404); res.end();
});
await new Promise((r) => fake.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${fake.address().port}`;

// A home folder of its own: settings, the agent's log, and Copilot's session folders.
const conf = join(home, '.config', 'clearsky');
mkdirSync(conf, { recursive: true });
// A small SSH config for the Servers page: two customers behind jump servers.
mkdirSync(join(home, '.ssh', 'config.d'), { recursive: true });
writeFileSync(join(home, '.ssh', 'config'), 'Include ~/.ssh/config.d/*\n\nHost *\n  ServerAliveInterval 30\n');
writeFileSync(join(home, '.ssh', 'config.d', 'acme'), `Host acme-jump
  HostName jump.acme.example.com
  User alex

Host acme-test-* acme-dr-*
  ProxyJump acme-jump
  User ops

# Test environment, gets the snapshots first
Host acme-test-core
  HostName 10.20.1.10
Host acme-test-clickhouse
  HostName 10.20.1.20
# Disaster recovery, used for load tests
Host acme-dr-core
  HostName 10.30.1.10
Host acme-dr-clickhouse
  HostName 10.30.1.20
  LocalForward 8123 localhost:8123
`);
writeFileSync(join(home, '.ssh', 'config.d', 'globex'), `Host globex-bastion
  HostName bastion.globex.example.net
  Port 2222

Host globex-prod-api globex-prod-db
  ProxyJump globex-bastion
Host globex-prod-api
  HostName 172.16.4.11
Host globex-prod-db
  HostName 172.16.4.12
`);
// Slack mentions come from a made-up Slack through a source of the demo's own (no plugin, no token).
mkdirSync(join(conf, 'sources'), { recursive: true, mode: 0o700 });
copyFileSync(join(here, 'sources', 'slack.mjs'), join(conf, 'sources', 'slack.mjs'));
writeFileSync(join(conf, '.env'), [
  'GITHUB_TOKEN=demo', `GITHUB_API_URL=${base}`, 'GITHUB_ORGS=acme', `TWG_BIN=${join(here, 'twg.mjs')}`, 'JIRA_URL=https://acme.atlassian.net', 'JIRA_ACCOUNT_ID=me-1', 'JIRA_STARRED_PROJECTS=PAY, WEB',
  `SLACK_API_URL=${base}/slack`, `GOOGLE_CALENDAR_ICS=${base}/calendar.ics`, 'CLEARSKY_POLL_MINUTES=0', `CLEARSKY_STANDUP_TIME=${hhmm(standupAt())}`, 'CLEARSKY_NOTIFY=off',
  `COPILOT_BIN=${join(here, 'copilot.mjs')}`, 'GRAFANA_INSTANCES=test=https://grafana.test.example.com,prod=https://grafana.example.com',
  'CLEARSKY_CURRENCY=EUR', 'CLEARSKY_FX_RATE=0.92', // made-up costs on the Usage page
  ...(claude ? ['CLEARSKY_AGENT=claude', `CLAUDE_ACP_BIN=${join(here, 'copilot.mjs')}`] : []),
  ...(both ? [`CLAUDE_ACP_BIN=${join(here, 'copilot.mjs')}`, 'AGENT_CLAUDE_FOR=~/dev/private'] : []),
  ...(ghIssues ? ['TRACKER=github', 'GITHUB_STARRED_REPOS=acme/payments-api, acme/web-shop'] : []),
  `VPN_CHECK=127.0.0.1:${fake.address().port}`, // the made-up VPN is always on
].join('\n'), { mode: 0o600 });
const copilotHome = join(home, '.copilot');
// Made-up model calls for the Usage page and each chat's info: a few weeks of work, more on
// weekdays, the most on the chat that's open. Only numbers, like Copilot's own session log.
function demoUsage(s) {
  let seed = [...s.sessionId].reduce((n, c) => n * 31 + c.charCodeAt(0), 7) >>> 0;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32);
  const weight = { [CHAT.id]: 3, 'demo-review-482': 1.2 }[s.sessionId] || 0.6;
  const lines = [];
  const end = Date.parse(s.updatedAt) || Date.now();
  for (let day = 34; day >= 0; day--) {
    const t0 = end - day * 864e5;
    const dow = new Date(t0).getDay();
    if ((dow === 0 || dow === 6) && rnd() < 0.8) continue;
    const calls = Math.round(rnd() * 14 * weight);
    for (let i = 0; i < calls; i++) {
      const at = new Date(Math.min(end, t0 - rnd() * 8 * 36e5)).toISOString();
      const model = rnd() < 0.8 ? 'Claude Opus 5.5' : 'GPT-5.4';
      const input = 20_000 + Math.round(rnd() * 60_000);
      lines.push(JSON.stringify({ type: 'session.usage_record', timestamp: at, data: { usage: { model, modelDisplayName: model, inputTokens: input, cacheReadTokens: Math.round(input * 0.8), outputTokens: 400 + Math.round(rnd() * 3000),
        accounting: { usageId: `${s.sessionId}-${day}-${i}` }, copilotUsage: { totalNanoAiu: Math.round((1 + rnd() * 9) * 1e9) } } } }));
    }
  }
  lines.sort((a, b) => JSON.parse(a).timestamp.localeCompare(JSON.parse(b).timestamp));
  return `${lines.join('\n')}\n`;
}
for (const s of SESSIONS) {
  const d = join(copilotHome, 'session-state', s.sessionId);
  mkdirSync(join(d, 'files'), { recursive: true });
  mkdirSync(join(d, 'research'), { recursive: true });
  mkdirSync(s.cwd, { recursive: true });
  writeFileSync(join(d, 'events.jsonl'), demoUsage(s));
  writeFileSync(join(d, 'workspace.yaml'), `id: ${s.sessionId}\ncwd: ${s.cwd}\n${s.branch ? `repository: acme/payments-api\nbranch: ${s.branch}\n` : ''}`);
}
const files = join(copilotHome, 'session-state', CHAT.id);
writeFileSync(join(files, 'research', 'rounding.md'), `# Rounding in split refunds

Each part was rounded on its own (\`HALF_EVEN\`), so 100.00 split three ways gave 33.33 × 3 = **99.99**. See [the fix](#the-fix) and [the design notes](${CHAT.cwd}/docs/refunds.md).

## What we found

- PAY-412 refunds across two methods lose a cent now and then
- Dev's review on acme/payments-api#479 asked for a test that proves the parts add up
- [x] Reproduced with 3 × 33.33
- [ ] Check the CSV ledger export (PAY-420)

## The fix

Round every part but the last, and give the last part what is left.

\`\`\`java
// The last part takes what the others left, so the parts always add up.
BigDecimal left = total;
for (int i = 0; i < parts - 1; i++) {
  BigDecimal p = share.setScale(2, RoundingMode.HALF_EVEN);
  out.add(p);
  left = left.subtract(p);
}
out.add(left);
\`\`\`

| parts | before | after |
|---|---|---|
| 3 × 33.33 | 99.99 | 100.00 |
| 7 × 14.29 | 100.03 | 100.00 |

> Rounding each part is fine; rounding the *total* twice is not.
`);
writeFileSync(join(files, 'files', 'refund-cases.csv'), 'payment,methods,refund,expected\nP-1001,card+giftcard,40.00,card 30.00 / giftcard 10.00\nP-1002,card,100.00,card 100.00\nP-1003,card+invoice,33.33,card 16.67 / invoice 16.66\n');
const chat = [{ id: CHAT.id }];
const log = [
  { at: ago(1.5), where: 'build', kind: 'test', what: './mvnw -q test -pl refunds', repo: 'acme/payments-api', target: '~/dev/acme/payments-api', chats: chat, decided: 'failed', ms: 81_000 },
  { at: ago(1.1), where: 'build', kind: 'test', what: './mvnw -q test -pl refunds', repo: 'acme/payments-api', target: '~/dev/acme/payments-api', chats: chat, decided: 'passed', ms: 78_000 },
  { at: ago(0.9), where: 'review', what: 'review --ticket PAY-412', repo: 'acme/payments-api', target: '~/dev/acme/payments-api', chats: chat, decided: 'reviewed', verdict: 'fix first' },
  { at: ago(0.7), where: 'review', what: 'review --ticket PAY-412', repo: 'acme/payments-api', target: '~/dev/acme/payments-api', chats: chat, decided: 'reviewed', verdict: 'ready' },
  { at: ago(0.6), where: 'github', what: 'git push to acme/payments-api (PAY-412-partial-refunds)', target: 'acme/payments-api', chats: chat, decided: 'auto' },
  { at: ago(0.5), where: 'github', what: 'POST acme/payments-api/pulls/479/comments/9911/replies', target: 'acme/payments-api', chats: chat, decided: 'auto' },
  { at: ago(0.5), where: 'github', what: 'POST acme/payments-api/pulls/479/comments/9912/replies', target: 'acme/payments-api', chats: chat, decided: 'auto' },
  { at: ago(0.4), where: 'jira', what: 'twg jira workitem transition --id PAY-412 --transition-id 21', target: 'PAY-412', chats: chat, decided: 'auto' },
  { at: ago(0.3), where: 'grafana', what: "grafana logs test '{app=\"payments-api\"} |= \"refund\"'", target: 'test', chats: chat, decided: 'read', removed: 0 },
  { at: ago(0.2), where: 'jira', what: "twg jira workitem create --space PAY --type Bug --summary 'Ledger CSV export rounds each line on its own'", target: 'PAY', chats: chat, decided: 'allowed' },
  { at: ago(3), where: 'github', what: 'POST acme/payments-api/pulls/482/reviews', target: 'acme/payments-api', chats: [{ id: 'demo-review-482' }], decided: 'allowed' },
];
writeFileSync(join(conf, 'agent-writes.jsonl'), log.map((e) => JSON.stringify(e)).join('\n') + '\n');
// The files the chat wrote, so its Outputs list them as there.
const src = join(CHAT.cwd, 'src', 'main', 'java', 'com', 'acme', 'pay', 'refund'), test = src.replace(`${join('src', 'main')}`, join('src', 'test'));
mkdirSync(src, { recursive: true }); mkdirSync(test, { recursive: true });
// A git clone where the chat changed RefundSplitter on its branch, so the file viewer has a diff.
const SPLITTER = (fix) => `package com.acme.pay.refund;

import java.math.BigDecimal;
import java.math.RoundingMode;
import java.util.ArrayList;
import java.util.List;

/** Splits a refund across the payment methods of a split payment, in proportion. */
final class RefundSplitter {
    private static final int SCALE = 2;

    List<BigDecimal> split(BigDecimal refund, List<BigDecimal> paid) {
        BigDecimal total = paid.stream().reduce(BigDecimal.ZERO, BigDecimal::add);
        List<BigDecimal> parts = new ArrayList<>();
${fix ? `        BigDecimal left = refund;
        for (int i = 0; i < paid.size(); i++) {
            // The last part gets what is left, so the parts always add up to the refund.
            BigDecimal part = i == paid.size() - 1 ? left
                : refund.multiply(paid.get(i)).divide(total, SCALE, RoundingMode.HALF_EVEN);
            parts.add(part);
            left = left.subtract(part);
        }` : `        for (BigDecimal p : paid) {
            parts.add(refund.multiply(p).divide(total, SCALE, RoundingMode.HALF_EVEN));
        }`}
        return parts;
    }
}
`;
mkdirSync(join(CHAT.cwd, 'docs'), { recursive: true });
writeFileSync(join(CHAT.cwd, 'docs', 'refunds.md'), '# Refunds\n\nA refund can be split across the methods a payment was made with: card first, then gift card, then invoice.\n\n## Rules\n\n1. A part never exceeds what that method paid.\n2. The parts add up to the refund, to the cent ([why](../README.md)).\n3. A refund larger than the payment is refused.\n\n## Endpoints\n\n| Method | Path | What |\n|---|---|---|\n| `POST` | `/payments/{id}/refunds` | Start a refund |\n| `GET` | `/refunds/{id}` | Its parts and status |\n');
writeFileSync(join(CHAT.cwd, 'README.md'), '# payments-api\n\nPayments and refunds for Acme. Design notes are in [docs/refunds.md](docs/refunds.md).\n');
const git = (...a) => execFileSync('git', ['-C', CHAT.cwd, ...a], { stdio: 'ignore', env: { ...process.env, GIT_AUTHOR_NAME: 'Alex', GIT_AUTHOR_EMAIL: 'alex@example.com', GIT_COMMITTER_NAME: 'Alex', GIT_COMMITTER_EMAIL: 'alex@example.com' } });
writeFileSync(join(src, 'RefundSplitter.java'), SPLITTER(false));
try { git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'Refunds'); git('remote', 'add', 'origin', 'https://github.com/acme/payments-api.git'); git('branch', 'PAY-420-ledger-csv'); git('checkout', '-q', '-b', 'PAY-412-partial-refunds'); } catch { /* no git: no diff */ }
writeFileSync(join(src, 'RefundSplitter.java'), SPLITTER(true));
writeFileSync(join(test, 'RefundSplitterTest.java'), 'package com.acme.pay.refund;\n\nclass RefundSplitterTest {}\n');
writeFileSync(join(conf, 'agent-files.jsonl'), [
  { at: ago(1.3), where: 'file', what: `${CHAT.cwd}/src/main/java/com/acme/pay/refund/RefundSplitter.java`, kind: 'wrote', chats: chat, decided: 'done' },
  { at: ago(1.2), where: 'file', what: `${CHAT.cwd}/src/test/java/com/acme/pay/refund/RefundSplitterTest.java`, kind: 'wrote', chats: chat, decided: 'done' },
].map((e) => JSON.stringify(e)).join('\n') + '\n');
writeFileSync(join(conf, 'state.json'), JSON.stringify({ sessionNames: Object.fromEntries(SESSIONS.map((s) => [s.sessionId, s.title])), sessionRefs: { [CHAT.id]: ['pr:acme/payments-api#479', 'issue:PAY-412'] }, read: READ_MARKS }));

// Hand-offs: one Copilot finished with a draft PR, one that needs a decision, and one waiting
// for tomorrow's first meeting (far enough ahead that the demo never tries to start it).
writeFileSync(join(conf, 'handoffs.json'), JSON.stringify([
  { id: 'demo01', ref: { kind: 'issue', key: 'PAY-420', title: 'Ledger export as CSV' }, label: 'PAY-420', status: 'done', addedAt: ago(5), startedAt: ago(4.9), endedAt: ago(4.1),
    session: CHAT.id, cwd: CHAT.cwd, pr: 'https://github.com/acme/payments-api/pull/481', note: '' },
  { id: 'demo02', ref: { kind: 'gh', repo: 'acme/payments-api', number: 230, title: 'Flaky test: RefundServiceIT' }, label: 'acme/payments-api#230', status: 'blocked', addedAt: ago(3), startedAt: ago(2.9), endedAt: ago(2.5),
    note: 'The test needs a running Postgres; should it move to Testcontainers or be tagged as an integration test?' },
  { id: 'demo03', ref: { kind: 'issue', key: 'PAY-422', title: 'Show refunds in the order history' }, label: 'PAY-422', status: 'queued', addedAt: ago(0.2),
    after: new Date(Date.now() + 20 * 36e5).toISOString() },
]), { mode: 0o600 });

// Links: a few favourites on each side.
const L = (title, url) => ({ title, url });
writeFileSync(join(conf, 'links.json'), JSON.stringify({ groups: [
  { name: 'Daily', area: 'work', links: [L('Payments board', 'https://acme.atlassian.net/jira/software/projects/PAY/boards/12'), L('payments-api', 'https://github.com/acme/payments-api'), L('web-shop', 'https://github.com/acme/web-shop'), L('On-call schedule', 'https://acme.pagerduty.example.com/schedules')] },
  { name: 'Environments', area: 'work', links: [L('Grafana test', 'https://grafana.test.example.com'), L('Grafana prod', 'https://grafana.example.com'), L('Admin (test)', 'https://admin.test.example.com'), L('Status page', 'https://status.example.com')] },
  { name: 'Docs', area: 'work', links: [L('Engineering handbook', 'https://handbook.example.com'), L('Payments API reference', 'https://docs.example.com/payments'), L('Runbooks', 'https://acme.atlassian.net/wiki/spaces/OPS/runbooks'), L('Architecture decisions', 'https://github.com/acme/adr')] },
  { name: 'Home', area: 'personal', links: [L('Bank', 'https://bank.example.no'), L('Football club', 'https://club.example.no'), L('Recipes', 'https://recipes.example.org')] },
] }), { mode: 0o600 });

// Restart in the demo (Settings → System) exits with 75, as under systemd, and the demo starts
// it again here, so its made-up home and services stay.
let app;
const start = () => {
  app = spawn(process.execPath, [join(here, '..', '..', 'bin', 'clearsky.mjs'), 'serve', '--port', String(port)], {
    stdio: 'inherit', env: { PATH: process.env.PATH, HOME: home, CLEARSKY_DEMO: '1', CLEARSKY_DEMO_HOME: home, CLEARSKY_COPILOT_HOME: copilotHome, CLEARSKY_SUPERVISED: '1', TZ: process.env.TZ, LANG: 'en_GB.UTF-8',
      // The demo behind a tunnel, as Clearsky itself would be (lib/access.mjs).
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => k === 'CLEARSKY_ALLOWED_HOSTS' || k.startsWith('CLEARSKY_CF_ACCESS_'))) },
  });
  app.on('exit', (code) => {
    if (code === 75) return start();
    fake.close(); setTimeout(() => { tidy(); process.exit(0); }, 100);
  });
};
start();
console.log(`Clearsky demo: http://127.0.0.1:${port}  (made-up data in ${home}; Ctrl+C stops it)`);
// The made-up home folder goes when the demo does (Ctrl+C, or Leave demo in its menu).
const tidy = () => { if (MADE) try { rmSync(home, { recursive: true, force: true }); } catch {} };
const stop = () => { app.kill(); fake.close(); tidy(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
