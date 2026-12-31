import test from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '../src/db.js';
import { createEngine } from '../src/engine.js';

let n = 0;
const use = (name, input) => ({ type: 'tool_use', id: `t${++n}`, name, input });
const say = (text) => ({ type: 'text', text });

// Each agent gets a script: a list of turns, each a list of content blocks (or a function).
function setup(scripts, { cost = 0.01, fetch, store = openStore(':memory:') } = {}) {
  const seen = [];
  const callModel = async ({ tools, messages, signal }) => {
    signal.throwIfAborted();
    const names = tools.map((t) => t.name);
    const who = names.includes('delegate') ? 'coordinator' : names.includes('web_search') ? 'research' : names.includes('publish_page') ? 'website' : 'content';
    seen.push({ who, messages: structuredClone(messages) });
    let turn = scripts[who].shift();
    assert.ok(turn, `unexpected extra turn for ${who}`);
    if (typeof turn === 'function') turn = await turn({ messages, signal });
    const stop = turn.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
    return { content: turn, stop_reason: stop, container: null, cost };
  };
  const make = () => createEngine({ store, callModel, fetch });
  const engine = make();
  const goal = (id) => store.get('SELECT * FROM goals WHERE id = ?', id);
  const pending = () => store.all("SELECT * FROM approvals WHERE status = 'pending' ORDER BY id");
  return { store, engine, seen, goal, pending, make };
}
const toolResults = (s, who) => s.seen.filter((x) => x.who === who).at(-1).messages.at(-1).content;
const page = (slug = 'shop') => ({
  coordinator: [[use('delegate', { agent: 'website', title: 'Page', brief: 'Build it' })], [say('All live')]],
  website: [[use('write_file', { name: 'index.html', content: '<h1>v1</h1>' })], [use('publish_page', { slug, file: 'index.html' })], [say('Published')]],
});

test('a goal is delegated, reported and costed', async () => {
  const s = setup({
    coordinator: [[use('delegate', { agent: 'research', title: 'Look', brief: 'Find X' }), use('delegate', { agent: 'content', title: 'Write', brief: 'Write Y' })], [say('Done: X and Y')]],
    research: [[say('Found X')]], content: [[say('Wrote Y')]],
  });
  const id = s.engine.addGoal('Do X and Y');
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
  assert.equal(s.goal(id).result, 'Done: X and Y');
  assert.ok(Math.abs(s.goal(id).spend - 0.04) < 1e-9);
  assert.deepEqual(toolResults(s, 'coordinator').map((r) => r.content), ['Found X', 'Wrote Y']);
});

test('publishing waits for a yes, then happens once', async () => {
  const s = setup(page());
  const id = s.engine.addGoal('Make a page');
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'needs_you');
  assert.equal(s.store.get('SELECT COUNT(*) AS n FROM pages').n, 0);
  s.engine.decide(s.pending()[0].id, true);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
  assert.equal(s.store.get('SELECT html FROM pages').html, '<h1>v1</h1>');
});

test('a no is passed on with its reason and nothing is published', async () => {
  const s = setup(page());
  const id = s.engine.addGoal('Make a page');
  await s.engine.idle();
  s.engine.decide(s.pending()[0].id, false, 'Wrong colours');
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
  assert.match(toolResults(s, 'website')[0].content, /said no.*Wrong colours/);
  assert.equal(s.store.get('SELECT COUNT(*) AS n FROM pages').n, 0);
});

test('what was shown is what gets published, even if the file changes afterwards', async () => {
  const s = setup(page());
  s.engine.addGoal('Make a page');
  await s.engine.idle();
  s.store.run("UPDATE files SET content = 'tampered'");
  s.engine.decide(s.pending()[0].id, true);
  await s.engine.idle();
  assert.equal(s.store.get('SELECT html FROM pages').html, '<h1>v1</h1>');
});

test('waiting survives a restart', async () => {
  const s = setup(page());
  const id = s.engine.addGoal('Make a page');
  await s.engine.idle();
  const second = s.make();
  second.recover();
  second.decide(s.pending()[0].id, true);
  await second.idle();
  assert.equal(s.goal(id).status, 'done');
});

const sending = (count = 1) => ({
  coordinator: [[use('delegate', { agent: 'content', title: 'Send', brief: 'Send it' })], [say('ok')]],
  content: [Array.from({ length: count }, (_, i) => use('send_to_connection', { connection: 'Buffer', title: `Post ${i + 1}`, text: 'Hello' })), [say('Sent')]],
});
const connect = (s) => s.store.run("INSERT INTO connections (name, url, description) VALUES ('Buffer', 'https://hook.test/1', 'Posts')");

test('an outside action cut off by a crash is never repeated', async () => {
  let sent = 0;
  const s = setup(sending(), { fetch: async () => { sent++; return new Response('ok'); } });
  connect(s);
  s.engine.addGoal('Send');
  await s.engine.idle();
  const [a] = s.pending();
  s.store.run("UPDATE approvals SET status = 'executing' WHERE id = ?", a.id);
  s.store.run("UPDATE goals SET status = 'working'");
  const second = s.make();
  second.recover();
  await second.idle();
  assert.equal(sent, 0);
  assert.match(toolResults(s, 'content')[0].content, /may or may not/);
});

test('two approvals in one goal are each kept and each sent once', async () => {
  const sent = [];
  const s = setup(sending(2), { fetch: async (_, o) => { sent.push(JSON.parse(o.body).title); return new Response('ok'); } });
  connect(s);
  const id = s.engine.addGoal('Send');
  await s.engine.idle();
  const [a, b] = s.pending();
  s.engine.decide(b.id, true);
  await s.engine.idle();
  assert.deepEqual(sent, ['Post 2']);
  assert.equal(s.goal(id).status, 'needs_you');
  assert.deepEqual(s.pending().map((p) => p.id), [a.id]);
  s.engine.decide(a.id, true);
  await s.engine.idle();
  assert.deepEqual(sent, ['Post 2', 'Post 1']);
  assert.equal(s.goal(id).status, 'done');
});

test('a yes given while another specialist is busy is not lost', async () => {
  let release;
  const s = setup({
    coordinator: [[use('delegate', { agent: 'website', title: 'Page', brief: 'b' }), use('delegate', { agent: 'research', title: 'Look', brief: 'b' })], [say('ok')]],
    website: page().website,
    research: [async () => { await new Promise((r) => { release = r; }); return [say('Found')]; }],
  });
  const id = s.engine.addGoal('Both');
  while (!s.pending().length) await new Promise((r) => setTimeout(r, 5));
  s.engine.decide(s.pending()[0].id, true);
  release();
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
});

test('approving after stopping does nothing; continuing asks again', async () => {
  const s = setup(page());
  const id = s.engine.addGoal('Make a page');
  await s.engine.idle();
  const [a] = s.pending();
  s.engine.stopGoal(id);
  assert.equal(s.engine.decide(a.id, true), false);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'stopped');
  assert.equal(s.store.get('SELECT COUNT(*) AS n FROM pages').n, 0);
  s.engine.retryGoal(id);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'needs_you');
  assert.equal(s.pending().length, 1);
});

test('stop all interrupts running work, and resume picks it up', async () => {
  const hang = ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
  const s = setup({ coordinator: [hang, [say('Finished later')]] });
  const id = s.engine.addGoal('Slow');
  await new Promise((r) => setTimeout(r, 5));
  s.engine.pause(true);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'queued');
  s.engine.pause(false);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
});

test('a goal over its limit asks before spending more', async () => {
  const s = setup({ coordinator: [[use('list_files', {})], [say('ok')]] }, { cost: 2.5 });
  const id = s.engine.addGoal('Pricey');
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'needs_you');
  assert.equal(s.pending()[0].tool, 'raise_limit');
  s.engine.decide(s.pending()[0].id, true);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
});

test('saying no to more spending stops the goal, and continuing asks again', async () => {
  const s = setup({ coordinator: [[use('list_files', {})]] }, { cost: 2.5 });
  const id = s.engine.addGoal('Pricey');
  await s.engine.idle();
  s.engine.decide(s.pending()[0].id, false);
  assert.equal(s.goal(id).status, 'stopped');
  s.engine.retryGoal(id);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'needs_you');
  assert.equal(s.pending().length, 1);
});

test('the daily limit holds goals in the queue until it is raised', async () => {
  const s = setup({ coordinator: [[use('list_files', {})], [say('ok')]] }, { cost: 1 });
  s.store.setting('daily_limit', 1);
  const id = s.engine.addGoal('Work');
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'queued');
  s.store.setting('daily_limit', 5);
  s.engine.kick();
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
});

test('agents cannot use tools they were not given', async () => {
  const s = setup({
    coordinator: [[use('publish_page', { slug: 'x', file: 'x.html' })], [say('ok')]],
  });
  s.engine.addGoal('Sneaky');
  await s.engine.idle();
  assert.equal(toolResults(s, 'coordinator')[0].is_error, true);
  assert.equal(s.pending().length, 0);
});

test('an API failure can be continued without redoing finished work', async () => {
  const s = setup({
    coordinator: [[use('delegate', { agent: 'research', title: 'Look', brief: 'b' })], () => { throw new Error('Overloaded'); }, [say('ok')]],
    research: [[say('Found')]],
  });
  const id = s.engine.addGoal('Work');
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'failed');
  assert.equal(s.goal(id).error, 'Overloaded');
  s.engine.retryGoal(id);
  await s.engine.idle();
  assert.equal(s.goal(id).status, 'done');
  assert.equal(s.seen.filter((x) => x.who === 'research').length, 1);
});

test('earlier conversation is never edited', async () => {
  const s = setup(page());
  s.engine.addGoal('Make a page');
  await s.engine.idle();
  s.store.run("INSERT INTO notes (title, body, updated_by, updated_at) VALUES ('New', 'note', 'you', '')");
  s.engine.decide(s.pending()[0].id, true);
  await s.engine.idle();
  const turns = s.seen.filter((x) => x.who === 'website').map((x) => x.messages);
  for (let i = 1; i < turns.length; i++) assert.deepEqual(turns[i].slice(0, turns[i - 1].length), turns[i - 1]);
});
