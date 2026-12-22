import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { modelsFrom, currentFrom, remember, known, probe } from '../lib/agent-models.mjs';
import { AGENTS, claudeModel } from '../lib/agents.mjs';
import { AcpAgent } from '../lib/acp.mjs';
import { validModel } from '../lib/copilot.mjs';

const fake = fileURLToPath(new URL('./fake-copilot.mjs', import.meta.url));
const tmp = () => join(mkdtempSync(join(tmpdir(), 'models-')), 'agent-models.json');

test('models come from session/new: the models list or the model config option', () => {
  assert.deepEqual(modelsFrom({ models: { currentModelId: 'default', availableModels: [{ modelId: 'default', name: 'Default (recommended)', description: 'Opus' }, { modelId: 'sonnet[1m]', name: 'Sonnet (1M context)' }] } }),
    [{ id: 'default', name: 'Default (recommended)', description: 'Opus' }, { id: 'sonnet[1m]', name: 'Sonnet (1M context)' }]);
  const grouped = { configOptions: [{ id: 'mode', category: 'mode', options: [{ value: 'ask', name: 'Ask' }] },
    { id: 'model', category: 'model', currentValue: 'gpt-5', options: [{ group: 'openai', name: 'OpenAI', options: [{ value: 'gpt-5', name: 'GPT-5' }] }, { value: 'claude-sonnet-4.5', name: 'Claude Sonnet 4.5' }] }] };
  assert.deepEqual(modelsFrom(grouped).map((m) => m.id), ['gpt-5', 'claude-sonnet-4.5'], 'groups flattened; other options left out');
  assert.equal(currentFrom(grouped), 'gpt-5');
  assert.deepEqual(modelsFrom({ sessionId: 'x' }), []);
  assert.deepEqual(modelsFrom(undefined), []);
  assert.deepEqual(modelsFrom({ models: { availableModels: [{ modelId: '' }, null, { modelId: 'a' }, { modelId: 'a', name: 'again' }] } }), [{ id: 'a', name: 'a' }], 'blank and repeated ids dropped');
});

test('a listed model is kept per agent; an answer without models keeps the list', () => {
  const file = tmp();
  assert.equal(known('copilot', { file }), null);
  assert.equal(remember('copilot', { models: { availableModels: [{ modelId: 'gpt-5', name: 'GPT-5' }] } }, { file, now: 5, version: '1.0.129' }), true);
  assert.equal(remember('copilot', { sessionId: 'x' }, { file }), false);
  assert.deepEqual(known('copilot', { file }), { models: [{ id: 'gpt-5', name: 'GPT-5' }], current: null, at: 5, version: '1.0.129' });
  assert.equal(known('claude', { file }), null);
  writeFileSync(file, 'not json');
  assert.equal(known('copilot', { file }), null, 'a broken file counts as nothing listed');
});

test('asking an agent for its models starts a session and stops it', async () => {
  const file = tmp();
  let agent;
  const got = await probe('copilot', async () => (agent = new AcpAgent(process.execPath, [fake, '--acp'], { acp: false })), tmpdir(), { file });
  assert.deepEqual(got.models.map((m) => m.id), ['auto', 'claude-sonnet-4.5', 'gpt-5']);
  assert.equal(got.current, 'auto');
  assert.ok(agent.closed, 'the agent is stopped');
  await assert.rejects(probe('claude', async () => new AcpAgent(process.execPath, ['-e', 'process.exit(3)'], { acp: false, label: 'Claude Code' }), tmpdir(), { file }), /stopped|not running/);
});

test('the pickers show what the agent listed, else the fallbacks; Claude Code takes any id it listed', () => {
  const file = tmp(), was = process.env.CLEARSKY_MODELS_CACHE;
  process.env.CLEARSKY_MODELS_CACHE = file;
  try {
    assert.deepEqual(AGENTS.claude.models().map((m) => m.id), ['default', 'opus', 'sonnet', 'haiku']);
    assert.equal(claudeModel('sonnet[1m]'), false);
    remember('claude', { models: { availableModels: [{ modelId: 'default', name: 'Default' }, { modelId: 'sonnet[1m]', name: 'Sonnet (1M context)' }] } }, { file });
    assert.deepEqual(AGENTS.claude.models(), [{ id: 'default', name: 'Default' }, { id: 'sonnet[1m]', name: 'Sonnet (1M context)' }]);
    assert.equal(claudeModel('sonnet[1m]'), true);
    assert.deepEqual(AGENTS.claude.env({ model: 'sonnet[1m]' }), { ANTHROPIC_MODEL: 'sonnet[1m]' });
    assert.equal(validModel('a b'), false);
    assert.equal(validModel('x;rm'), false);
  } finally { if (was == null) delete process.env.CLEARSKY_MODELS_CACHE; else process.env.CLEARSKY_MODELS_CACHE = was; }
});

test('Settings can narrow the models chats offer; no model (the default) is always allowed', async () => {
  const { allowedModels, modelAllowed, offeredModels } = await import('../lib/agents.mjs');
  const { validate } = await import('../lib/settings.mjs');
  const ms = [{ id: 'auto', name: 'Auto' }, { id: 'gpt-5', name: 'GPT-5' }, { id: 'sonnet[1m]', name: 'Sonnet' }];
  assert.deepEqual(offeredModels(ms, {}), ms, 'nothing set: all of them');
  const env = { AGENT_MODELS: ' gpt-5, sonnet[1m] ,' };
  assert.deepEqual(allowedModels(env), ['gpt-5', 'sonnet[1m]']);
  assert.deepEqual(offeredModels(ms, env).map((m) => m.id), ['gpt-5', 'sonnet[1m]']);
  assert.equal(modelAllowed('gpt-5', env), true);
  assert.equal(modelAllowed('auto', env), false);
  assert.equal(modelAllowed('', env), true);
  assert.equal(modelAllowed('anything', {}), true);
  assert.doesNotThrow(() => validate({ AGENT_MODELS: 'gpt-5, sonnet[1m]' }));
  assert.throws(() => validate({ AGENT_MODELS: 'gpt 5' }), /model names/);
});
