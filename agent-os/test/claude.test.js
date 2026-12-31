import test from 'node:test';
import assert from 'node:assert/strict';
import { costOf, createClaude } from '../src/claude.js';
import { fakeClaude } from './fake-claude.js';

test('cost counts tokens, caching and searches', () => {
  const usage = { input_tokens: 1e6, output_tokens: 1e6, cache_creation_input_tokens: 1e6, cache_read_input_tokens: 1e6, server_tool_use: { web_search_requests: 3 } };
  assert.ok(Math.abs(costOf({ model: 'claude-opus-5-6', usage }) - (4 + 20 + 5 + 0.2 + 0.03)) < 1e-9);
});

test('cost adds up every model that ran when a fallback answered', () => {
  const usage = { input_tokens: 1, output_tokens: 1, iterations: [
    { type: 'message', model: 'claude-opus-5-6', input_tokens: 1e6, output_tokens: 0 },
    { type: 'fallback_message', model: 'claude-opus-4-8', input_tokens: 1e6, output_tokens: 0 }] };
  assert.equal(costOf({ model: 'claude-opus-4-8', usage }), 9);
});

const ask = { model: 'claude-opus-5-6', system: 'S', tools: [], messages: [{ role: 'user', content: 'hi' }], signal: new AbortController().signal };

test('sends the request and reads back a tool call', async () => {
  const fake = await fakeClaude(() => ({ content: [{ type: 'tool_use', id: 'a', name: 'read_file', input: { name: 'x' } }], stop_reason: 'tool_use' }));
  const reply = await createClaude({ apiKey: 'k', baseURL: fake.url })({ ...ask, container: 'c1' });
  assert.equal(reply.stop_reason, 'tool_use');
  assert.deepEqual(reply.content[0].input, { name: 'x' });
  assert.ok(Math.abs(reply.cost - 0.008) < 1e-9);
  const [{ body, headers }] = fake.requests;
  assert.equal(body.container, 'c1');
  assert.equal(body.fallbacks, 'default');
  assert.match(headers['anthropic-beta'], /server-side-fallback-2026-07-01/);
  fake.close();
});

test('a bad key gives a message the owner can act on', async () => {
  const fake = await fakeClaude(() => ({ status: 401, type: 'authentication_error' }));
  await assert.rejects(createClaude({ apiKey: 'k', baseURL: fake.url })(ask), /did not accept the API key/);
  fake.close();
});
