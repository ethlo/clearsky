// What the chat view gets from the agent: everything a terminal would show, not only words and step titles.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatEvent, historyCollector } from '../lib/acp.mjs';

test('a step carries its command and its output, with known secrets taken out', () => {
  const start = chatEvent({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Run tests', kind: 'execute', status: 'pending', rawInput: { command: 'mvn -q test' } });
  assert.equal(start.input, 'mvn -q test');
  assert.equal(start.output, undefined);
  const done = chatEvent({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed',
    content: [{ type: 'content', content: { type: 'text', text: 'Tests run: 12, Failures: 0\ntoken=abcdef123456' } }] });
  assert.match(done.output, /Tests run: 12/);
  assert.doesNotMatch(done.output, /abcdef123456/);
});

test('file edits show as -/+ lines, and raw output is the fallback', () => {
  const e = chatEvent({ sessionUpdate: 'tool_call_update', toolCallId: 't2', content: [{ type: 'diff', path: '/w/a.txt', oldText: 'one', newText: 'two' }] });
  assert.equal(e.output, '/w/a.txt\n- one\n+ two');
  assert.equal(chatEvent({ sessionUpdate: 'tool_call_update', toolCallId: 't3', rawOutput: { stdout: 'hello' } }).output, 'hello');
  assert.equal(chatEvent({ sessionUpdate: 'tool_call', toolCallId: 't4', rawInput: { path: '/w/b.md' } }).input, '/w/b.md');
});

test('long output keeps its end (where errors are)', () => {
  const e = chatEvent({ sessionUpdate: 'tool_call_update', toolCallId: 't5', rawOutput: `${'x'.repeat(10_000)}BUILD FAILURE` });
  assert.ok(e.output.length <= 4001);
  assert.ok(e.output.endsWith('BUILD FAILURE'));
  assert.ok(e.output.startsWith('…'));
});

test('thinking, pictures and links are no longer dropped', () => {
  assert.deepEqual(chatEvent({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Checking the port' } }), { type: 'thought', text: 'Checking the port' });
  assert.deepEqual(chatEvent({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'iVBOR' } }), { type: 'image', mime: 'image/png', data: 'iVBOR' });
  assert.equal(chatEvent({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/svg+xml', data: 'PHN2Zz4=' } }).type, 'text', 'only plain picture types');
  assert.deepEqual(chatEvent({ sessionUpdate: 'agent_message_chunk', content: { type: 'resource_link', uri: 'https://example.test/x', name: 'x' } }), { type: 'text', text: '[x](https://example.test/x)' });
});

test('a reopened chat keeps the steps\' input and output, its thinking and its pictures', () => {
  const messages = [];
  const add = historyCollector(messages);
  add({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'start it' } });
  add({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Need ' } });
  add({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'the script' } });
  add({ sessionUpdate: 'tool_call', toolCallId: 'a', title: 'Run', rawInput: { command: './run.sh' }, status: 'in_progress' });
  add({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'ready on 9090' } }] });
  add({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', mimeType: 'image/png', data: 'iVBOR' } });
  add({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done.' } });
  const segs = messages[1].segs;
  assert.deepEqual(segs.map((g) => g.type), ['thought', 'tool', 'image', 'text']);
  assert.equal(segs[0].text, 'Need the script');
  assert.equal(segs[1].input, './run.sh');
  assert.equal(segs[1].output, 'ready on 9090');
  assert.equal(segs[1].status, 'completed');
});
