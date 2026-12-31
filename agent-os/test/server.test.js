import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/db.js';
import { createEngine } from '../src/engine.js';
import { createApp } from '../src/server.js';

async function start(t) {
  const store = openStore(':memory:');
  const engine = createEngine({ store, callModel: async () => ({ content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', cost: 0 }) });
  const app = createApp({ store, engine, password: 'correct horse' });
  await new Promise((r) => app.listen(0, '127.0.0.1', r));
  t.after(() => app.close());
  const base = `http://127.0.0.1:${app.address().port}`;
  const call = (method, path, body, headers = {}) => fetch(base + path, {
    method, redirect: 'manual', headers: { ...(body && { 'content-type': 'application/json' }), ...headers }, body: body && JSON.stringify(body),
  });
  const login = await call('POST', '/api/login', { password: 'correct horse', timezone: 'Asia/Kolkata' });
  const auth = { cookie: login.headers.get('set-cookie').split(';')[0] };
  return { store, engine, call, auth };
}

test('everything private needs a login', async (t) => {
  const { store, call, auth } = await start(t);
  store.run("INSERT INTO files VALUES (1, 'a.html', 'secret', '')");
  for (const [m, p] of [['GET', '/api/state'], ['GET', '/api/goals/1/preview/a.html'], ['POST', '/api/goals'], ['POST', '/api/pause']]) {
    assert.equal((await call(m, p, m === 'POST' ? { text: 'x' } : undefined)).status, 401, p);
  }
  assert.equal((await call('GET', '/api/state', undefined, { cookie: `session=${Date.now() + 1e9}.forged` })).status, 401);
  assert.equal((await call('POST', '/api/login', { password: 'nope' })).status, 401);
  assert.equal((await call('GET', '/api/state', undefined, auth)).status, 200);
});

test('repeated wrong passwords are blocked', async (t) => {
  const { call } = await start(t);
  for (let i = 0; i < 20; i++) await call('POST', '/api/login', { password: 'nope' });
  assert.equal((await call('POST', '/api/login', { password: 'correct horse' })).status, 429);
});

test('other sites and published pages cannot act as the owner', async (t) => {
  const { store, call, auth } = await start(t);
  assert.equal((await call('POST', '/api/pause', { paused: true }, { ...auth, 'sec-fetch-site': 'cross-site' })).status, 403);
  assert.equal((await call('POST', '/api/pause', { paused: true }, { ...auth, origin: 'null' })).status, 403);
  store.run("INSERT INTO pages VALUES ('shop', '<h1>Hi</h1>', 1, '')");
  const res = await call('GET', '/site/shop/');
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-security-policy'), /^sandbox (?!.*allow-same-origin)/);
  assert.equal((await call('GET', '/site/other/')).status, 404);
});

test('webhook addresses are never sent back to the browser', async (t) => {
  const { call, auth } = await start(t);
  assert.equal((await call('POST', '/api/connections', { name: 'Z', url: 'http://plain.test', description: 'd' }, auth)).status, 400);
  assert.equal((await call('POST', '/api/connections', { name: 'Z', url: 'https://hooks.test/s3cret', description: 'd' }, auth)).status, 200);
  const state = await (await call('GET', '/api/state', undefined, auth)).text();
  assert.ok(state.includes('hooks.test') && !state.includes('s3cret'));
});

test('bad input is explained, not crashed on', async (t) => {
  const { call, auth } = await start(t);
  for (const [m, p, b] of [
    ['POST', '/api/goals', { text: '  ' }], ['POST', '/api/schedules', { goal: 'g', days: [], time: '09:00', tz: 'UTC' }],
    ['POST', '/api/schedules', { goal: 'g', days: [1], time: '25:00', tz: 'UTC' }],
    ['PUT', '/api/settings', { goal_limit: -1, daily_limit: 5, model: 'claude-opus-5-6', timezone: 'UTC' }],
  ]) assert.equal((await call(m, p, b, auth)).status, 400, p);
  const note = { title: 'Voice', body: 'Warm' };
  assert.equal((await call('POST', '/api/notes', note, auth)).status, 200);
  assert.equal((await call('POST', '/api/notes', note, auth)).status, 400);
  assert.equal((await call('POST', '/api/approvals/99', { approved: true }, auth)).status, 409);
});
