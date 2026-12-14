import { test } from 'node:test';
import assert from 'node:assert/strict';
import { commandAction, parseEvents, parseUsage } from '../lib/copilot-events.mjs';

test("Copilot's own steps, from its session log", () => {
  assert.deepEqual(commandAction('cd ~/dev/abc && git push -u origin ABC-1'), { text: 'pushed' });
  assert.deepEqual(commandAction('gh pr edit 12 --add-reviewer anna,bob'), { text: 'asked anna, bob to review' });
  assert.deepEqual(commandAction('twg jira workitem transition --id ABC-6519 --transition-id 21'), { text: 'moved ABC-6519', key: 'issue:ABC-6519' });
  assert.equal(commandAction('twg jira workitem transition --id ABC-6519'), null, 'only lists the moves');
  assert.equal(commandAction('git status && gh pr view 12'), null);

  const ev = (o) => JSON.stringify(o);
  const log = [
    ev({ type: 'session.start', timestamp: '2026-10-29T10:00:00Z', data: { context: { branch: 'main' } } }),
    ev({ type: 'tool.execution_start', timestamp: '2026-10-29T10:05:00Z', data: { toolCallId: 'a', toolName: 'bash', arguments: { command: 'git push' } } }),
    ev({ type: 'tool.execution_complete', timestamp: '2026-10-29T10:05:03Z', data: { toolCallId: 'a', success: true, shellExecution: { exitCode: 0 } } }),
    ev({ type: 'tool.execution_start', timestamp: '2026-10-29T10:06:00Z', data: { toolCallId: 'b', toolName: 'bash', arguments: { command: 'gh pr merge 12' } } }),
    ev({ type: 'tool.execution_complete', timestamp: '2026-10-29T10:06:01Z', data: { toolCallId: 'b', success: false, error: { code: 'denied' } } }),
    ev({ type: 'session.resume', timestamp: '2026-10-29T11:00:00Z', data: { context: { branch: 'feature/ABC-1-x' } } }),
    'not json',
  ].join('\n');
  const r = parseEvents(log);
  assert.deepEqual(r.branches, ['main', 'feature/ABC-1-x'], 'every branch it started or resumed on');
  assert.deepEqual(r.actions, [{ text: 'pushed', at: '2026-10-29T10:05:03Z' }], 'only steps that succeeded');
  assert.deepEqual(r.times.a, { start: Date.parse('2026-10-29T10:05:00Z'), end: Date.parse('2026-10-29T10:05:03Z') }, 'when each step ran, for a reopened chat');
});

test('parseUsage sums model calls once and keeps the latest checkpoint and context', () => {
  const rec = (id, i, o) => JSON.stringify({ type: 'session.usage_record', data: { usage: { inputTokens: i, outputTokens: o, cacheReadTokens: i - 10, cacheWriteTokens: 5, accounting: { usageId: id } } } });
  const text = [rec('a', 100, 3), rec('b', 200, 7), rec('a', 100, 3),
    JSON.stringify({ type: 'session.usage_checkpoint', data: { totalPremiumRequests: 4 } }),
    JSON.stringify({ type: 'tool.execution_complete', data: { toolTelemetry: { metrics: { context_current_tokens: 900, context_token_limit: 200000 } } } })].join('\n');
  assert.deepEqual(parseUsage(text), { input: 300, cached: 280, output: 10, calls: 2, premium: 4, context: 900, limit: 200000, models: [], credits: null });
  assert.equal(parseUsage(''), null);
});

test('parseUsage takes the context from a compaction that came after the last tool step', () => {
  const rec = JSON.stringify({ type: 'session.usage_record', data: { usage: { inputTokens: 10, outputTokens: 1, accounting: { usageId: 'a' } } } });
  const tool = (n) => JSON.stringify({ type: 'tool.execution_complete', data: { toolTelemetry: { metrics: { context_current_tokens: n, context_token_limit: 100000 } } } });
  const done = (d) => JSON.stringify({ type: 'session.compaction_complete', data: d });
  assert.equal(parseUsage([rec, tool(70000), done({ success: true, preCompactionTokens: 70000, postCompactionTokens: 12000 })].join('\n')).context, 12000);
  assert.equal(parseUsage([rec, tool(70000), done({ success: true, postCompactionTokens: 12000 }), tool(15000)].join('\n')).context, 15000, 'a later step wins');
  assert.equal(parseUsage([rec, tool(70000), done({ success: false, error: 'Nothing to compact' })].join('\n')).context, 70000, 'a failed one changes nothing');
  assert.equal(parseUsage([rec, tool(70000), done({ success: true, postCompactionTokens: 12000 })].join('\n')).limit, 100000);
});

test('parseUsage counts only cache reads as cached input', () => {
  const rec = (id, usage) => JSON.stringify({ type: 'session.usage_record', data: { usage: { outputTokens: 1, accounting: { usageId: id }, ...usage } } });
  // First call writes the cache, the second reads it back: half the input was cached, not all.
  const u = parseUsage([rec('a', { inputTokens: 1000, cacheWriteTokens: 1000 }), rec('b', { inputTokens: 1000, cacheReadTokens: 1000 })].join('\n'));
  assert.equal(u.input, 2000);
  assert.equal(u.cached, 1000);
  // A log whose inputTokens leaves the cached part out still adds up to at most 100%.
  const v = parseUsage(rec('c', { inputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 50 }));
  assert.equal(v.input, 1000);
  assert.equal(v.cached, 900);
});
