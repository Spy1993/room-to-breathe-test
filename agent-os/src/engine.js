import { AGENTS, systemPrompt } from './agents.js';
import { now } from './db.js';
import { FREE, GATED, TOOLS, inputError, isToolError } from './tools.js';

const MAX_TURNS = 40;
const MAX_DELEGATIONS = 12;
const MAX_RUNNING = 2;
const WAITING = { state: 'waiting' };

// The engine can be killed at any point. Every model turn and tool result is saved before moving
// on, so running a goal again picks up where it stopped. Waiting for the owner is the same thing:
// stop, then run the goal again once they have answered.
export function createEngine({ store, callModel, fetch = globalThis.fetch }) {
  const running = new Map(); // goal id -> { controller, promise }

  const setGoal = (id, status, fields = {}) => {
    const keys = Object.keys(fields);
    store.run(`UPDATE goals SET status = ?, updated_at = ?${keys.map((k) => `, ${k} = ?`).join('')} WHERE id = ?`,
      status, now(), ...Object.values(fields), id);
  };
  const goalOf = (id) => store.get('SELECT * FROM goals WHERE id = ?', id);
  const overDailyLimit = () => store.spentToday() >= Number(store.setting('daily_limit'));

  function addGoal(text, scheduleId = null) {
    const { lastInsertRowid } = store.run('INSERT INTO goals (text, budget, schedule_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
      text, Number(store.setting('goal_limit')), scheduleId, now(), now());
    const id = Number(lastInsertRowid);
    store.log(id, null, scheduleId ? 'Scheduled goal added' : 'Goal added');
    kick();
    return id;
  }

  function kick() {
    if (store.setting('paused') === '1' || overDailyLimit()) return;
    for (const { id } of store.all("SELECT id FROM goals WHERE status = 'queued' ORDER BY id")) {
      if (running.size >= MAX_RUNNING) return;
      if (running.has(id)) continue;
      const controller = new AbortController();
      const entry = { controller };
      running.set(id, entry);
      setGoal(id, 'working', { error: null });
      entry.promise = runGoal(id, controller.signal).finally(() => { running.delete(id); kick(); });
    }
  }

  async function runGoal(id, signal) {
    try {
      const goal = goalOf(id);
      const root = store.get('SELECT * FROM tasks WHERE goal_id = ? AND parent_id IS NULL', id)
        ?? createTask({ goalId: id, agent: 'coordinator', title: 'Plan and coordinate', brief: goal.text });
      const outcome = await runTask(root.id, signal);
      signal.throwIfAborted();
      if (outcome.state === 'done') {
        setGoal(id, 'done', { result: outcome.text });
        store.log(id, 'coordinator', 'Finished the goal');
      } else if (outcome.state === 'failed') {
        setGoal(id, 'failed', { error: outcome.text });
        store.log(id, 'coordinator', `Stopped: ${outcome.text}`);
      } else {
        // An answer may have arrived while another specialist was still busy.
        const answered = store.get(`SELECT 1 FROM approvals a WHERE goal_id = ? AND status IN ('approved', 'denied') AND task_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM tool_calls t WHERE t.task_id = a.task_id AND t.tool_use_id = a.tool_use_id)`, id);
        const pending = store.get("SELECT 1 FROM approvals WHERE goal_id = ? AND status = 'pending'", id);
        setGoal(id, pending && !answered ? 'needs_you' : 'queued');
      }
    } catch (error) {
      if (signal.aborted) {
        if (goalOf(id).status === 'working') setGoal(id, 'queued');
        return;
      }
      setGoal(id, 'failed', { error: error.message });
      store.log(id, null, `Stopped by an error: ${error.message}`);
    }
  }

  function createTask({ goalId, agent, title, brief, parentId = null, toolUseId = null }) {
    const tools = AGENTS[agent].tools;
    const files = FREE.list_files({ store, goalId });
    const parts = [`Date: ${store.today()}`, `Files in this goal:\n${files}`];
    if (tools.includes('send_to_connection') || agent === 'coordinator') {
      const list = store.all('SELECT name, description FROM connections ORDER BY name');
      parts.push(`Connected apps:\n${list.map((c) => `- ${c.name}: ${c.description}`).join('\n') || 'None.'}`);
    }
    if (tools.includes('publish_page') || agent === 'coordinator') {
      parts.push(`Published pages:\n${store.all('SELECT slug FROM pages').map((p) => `- /site/${p.slug}/`).join('\n') || 'None.'}`);
    }
    parts.push(`${agent === 'coordinator' ? "The owner's goal" : 'Your brief'}:\n${brief}`);
    // Claude rejects a conversation whose earlier parts changed, so the setup is frozen per task.
    const config = { model: store.setting('model'), system: systemPrompt(store, agent), tools: tools.map((t) => TOOLS[t]) };
    const { lastInsertRowid } = store.run(
      'INSERT INTO tasks (goal_id, parent_id, tool_use_id, agent, title, config, messages) VALUES (?, ?, ?, ?, ?, ?, ?)',
      goalId, parentId, toolUseId, agent, title, JSON.stringify(config),
      JSON.stringify([{ role: 'user', content: parts.join('\n\n') }]));
    return { id: Number(lastInsertRowid) };
  }

  async function runTask(taskId, signal) {
    const task = store.get('SELECT * FROM tasks WHERE id = ?', taskId);
    if (task.status === 'done') return { state: 'done', text: task.result };
    if (task.status === 'failed') return { state: 'failed', text: task.result };
    const config = JSON.parse(task.config);
    const messages = JSON.parse(task.messages);
    const save = () => store.run('UPDATE tasks SET messages = ?, last_stop = ?, container = ?, turns = ? WHERE id = ?',
      JSON.stringify(messages), task.last_stop, task.container, task.turns, taskId);
    const finish = (state, text) => {
      store.run('UPDATE tasks SET status = ?, result = ? WHERE id = ?', state, text, taskId);
      return { state, text };
    };

    while (true) {
      signal.throwIfAborted();
      const last = messages.at(-1);
      if (last.role === 'assistant' && task.last_stop === 'tool_use') {
        const calls = last.content.filter((b) => b.type === 'tool_use');
        const settled = await Promise.allSettled(calls.map((c) => resolveCall(task, c, signal)));
        const broken = settled.find((s) => s.status === 'rejected');
        if (broken) throw broken.reason;
        const results = settled.map((s) => s.value);
        if (results.includes(WAITING)) return WAITING;
        messages.push({
          role: 'user',
          content: results.map((r, i) => ({ type: 'tool_result', tool_use_id: calls[i].id, content: r.content, ...(r.is_error && { is_error: true }) })),
        });
        save();
        continue;
      }

      if (task.turns >= MAX_TURNS) return finish('failed', `The ${AGENTS[task.agent].label} agent took too many steps without finishing.`);
      if (overDailyLimit() || overGoalLimit(task)) return WAITING;

      let reply;
      try {
        reply = await callModel({ ...config, messages, container: task.container, signal });
      } catch (error) {
        if (error.cost) charge(task, 'Interrupted while thinking', error.cost);
        throw error;
      }
      charge(task, describeTurn(reply.content), reply.cost);
      task.turns += 1;
      if (reply.stop_reason === 'refusal') return finish('failed', 'Claude declined to do this.');
      if (!['end_turn', 'stop_sequence', 'tool_use', 'pause_turn'].includes(reply.stop_reason)) {
        return finish('failed', reply.stop_reason === 'max_tokens' ? 'The answer was too long to finish in one go. Try a smaller goal.' : `Claude stopped early (${reply.stop_reason}).`);
      }
      messages.push({ role: 'assistant', content: reply.content });
      task.last_stop = reply.stop_reason;
      task.container = reply.container ?? task.container;
      save();
      if (reply.stop_reason === 'end_turn' || reply.stop_reason === 'stop_sequence') return finish('done', finalText(messages) || '(no written report)');
    }
  }

  function charge(task, text, cost) {
    store.run('UPDATE goals SET spend = spend + ? WHERE id = ?', cost, task.goal_id);
    store.log(task.goal_id, task.agent, text, cost);
  }

  function overGoalLimit(task) {
    const goal = goalOf(task.goal_id);
    if (goal.spend < goal.budget) return false;
    const extra = Number(store.setting('goal_limit'));
    store.run(`INSERT INTO approvals (goal_id, tool_use_id, agent, tool, summary, payload, created_at) VALUES (?, ?, ?, 'raise_limit', ?, ?, ?)
      ON CONFLICT (goal_id, tool_use_id) DO UPDATE SET status = 'pending'`,
    goal.id, `limit:${goal.budget}`, task.agent, `Spend up to $${extra.toFixed(2)} more on this goal`,
    JSON.stringify({ extra, text: `This goal has used $${goal.spend.toFixed(2)} of its $${goal.budget.toFixed(2)} limit.` }), now());
    return true;
  }

  async function resolveCall(task, call, signal) {
    const saved = store.get('SELECT content, is_error FROM tool_calls WHERE task_id = ? AND tool_use_id = ?', task.id, call.id);
    if (saved) return saved;
    const keep = (content, isError = false) => {
      store.run('INSERT INTO tool_calls VALUES (?, ?, ?, ?)', task.id, call.id, content, isError ? 1 : 0);
      return { content, is_error: isError ? 1 : 0 };
    };
    if (!AGENTS[task.agent].tools.includes(call.name)) return keep('You do not have that tool.', true);
    const problem = inputError(call.name, call.input);
    if (problem) return keep(problem, true);
    const ctx = { store, goalId: task.goal_id, agent: task.agent, fetch };
    try {
      if (call.name === 'delegate') return await delegate(task, call, signal, keep);
      if (GATED[call.name]) return await gated(task, call, signal, ctx, keep);
      return keep(FREE[call.name](ctx, call.input));
    } catch (error) {
      if (isToolError(error)) return keep(error.message, true);
      throw error;
    }
  }

  async function delegate(task, call, signal, keep) {
    let child = store.get('SELECT id FROM tasks WHERE parent_id = ? AND tool_use_id = ?', task.id, call.id);
    if (!child) {
      const { n } = store.get('SELECT COUNT(*) AS n FROM tasks WHERE goal_id = ? AND parent_id IS NOT NULL', task.goal_id);
      if (n >= MAX_DELEGATIONS) return keep('This goal has used all its delegations. Finish with what you have.', true);
      child = createTask({ goalId: task.goal_id, ...call.input, parentId: task.id, toolUseId: call.id });
      store.log(task.goal_id, call.input.agent, `Started: ${call.input.title}`);
    }
    const outcome = await runTask(child.id, signal);
    return outcome.state === 'waiting' ? WAITING : keep(outcome.text, outcome.state === 'failed');
  }

  async function gated(task, call, signal, ctx, keep) {
    const action = GATED[call.name];
    const approval = store.get('SELECT * FROM approvals WHERE goal_id = ? AND tool_use_id = ?', task.goal_id, call.id);
    if (!approval) {
      const { summary, payload } = action.prepare(ctx, call.input);
      store.run('INSERT INTO approvals (goal_id, task_id, tool_use_id, agent, tool, summary, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        task.goal_id, task.id, call.id, task.agent, call.name, summary, JSON.stringify(payload), now());
      store.log(task.goal_id, task.agent, `Asked for approval: ${summary}`);
      return WAITING;
    }
    if (approval.status === 'denied') return keep(`The owner said no.${approval.note ? ` Their reason: ${approval.note}` : ''}`);
    if (approval.status === 'executing') {
      return keep('The system restarted while this was happening, so it may or may not have gone through. Do not repeat it; tell the owner to check.', true);
    }
    if (approval.status !== 'approved') return WAITING;

    signal.throwIfAborted();
    const mark = (status) => store.run('UPDATE approvals SET status = ? WHERE id = ?', status, approval.id);
    mark('executing'); // Saved first: if we die now, the action is reported as uncertain and never repeated.
    let result;
    try {
      result = keep(await action.perform(ctx, JSON.parse(approval.payload)));
      mark('completed');
      store.log(task.goal_id, task.agent, `Done: ${approval.summary}`);
    } catch (error) {
      result = keep(isToolError(error) ? error.message : `It failed: ${error.message}`, true);
      mark('failed');
      store.log(task.goal_id, task.agent, `Failed: ${approval.summary}`);
    }
    return result;
  }

  function decide(id, approved, note = '') {
    const a = store.get("SELECT * FROM approvals WHERE id = ? AND status = 'pending'", id);
    if (!a) return false;
    store.run('UPDATE approvals SET status = ?, note = ?, decided_at = ? WHERE id = ?', approved ? 'approved' : 'denied', note, now(), id);
    store.log(a.goal_id, null, `You ${approved ? 'approved' : 'said no to'}: ${a.summary}`);
    if (a.tool === 'raise_limit') {
      if (!approved) return stopGoal(a.goal_id);
      store.run('UPDATE goals SET budget = MAX(budget, spend) + ? WHERE id = ?', JSON.parse(a.payload).extra, a.goal_id);
    }
    if (goalOf(a.goal_id).status === 'needs_you') setGoal(a.goal_id, 'queued');
    kick();
    return true;
  }

  function stopGoal(id) {
    if (!['queued', 'working', 'needs_you'].includes(goalOf(id)?.status)) return false;
    setGoal(id, 'stopped');
    store.run("UPDATE approvals SET status = 'cancelled' WHERE goal_id = ? AND status IN ('pending', 'approved') AND task_id IS NOT NULL", id);
    store.run("UPDATE approvals SET status = 'denied' WHERE goal_id = ? AND status = 'pending'", id);
    store.log(id, null, 'You stopped this goal');
    running.get(id)?.controller.abort();
    return true;
  }

  function retryGoal(id) {
    const goal = goalOf(id);
    if (!['failed', 'stopped'].includes(goal?.status)) return false;
    // A failed coordinator gets another go; anything cancelled by Stop is asked again.
    store.run("UPDATE tasks SET status = 'working', turns = 0 WHERE goal_id = ? AND parent_id IS NULL AND status = 'failed'", id);
    store.run("UPDATE approvals SET status = 'pending' WHERE goal_id = ? AND status = 'cancelled'", id);
    setGoal(id, 'queued', { error: null });
    store.log(id, null, 'You asked for this goal to continue');
    kick();
    return true;
  }

  function pause(on) {
    store.setting('paused', on ? '1' : '0');
    store.log(null, null, on ? 'You stopped all agents' : 'You let the agents carry on');
    if (on) for (const { controller } of running.values()) controller.abort();
    else kick();
  }

  // After a restart, anything that was mid-run goes back in the queue.
  function recover() {
    store.run("UPDATE goals SET status = 'queued' WHERE status = 'working'");
    kick();
  }

  async function idle() {
    while (running.size) await Promise.all([...running.values()].map((r) => r.promise));
  }

  return { addGoal, kick, decide, stopGoal, retryGoal, pause, recover, idle };
}

function describeTurn(content) {
  const names = content.filter((b) => b.type === 'tool_use' || b.type === 'server_tool_use').map((b) => b.name.replaceAll('_', ' '));
  const counts = names.reduce((m, n) => m.set(n, (m.get(n) ?? 0) + 1), new Map());
  return counts.size ? `Used ${[...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(', ')}` : 'Wrote up the result';
}

// A paused turn is continued in the next assistant message, so the last answer can span several.
function finalText(messages) {
  const tail = [];
  for (let i = messages.length - 1; messages[i]?.role === 'assistant'; i--) tail.unshift(...messages[i].content);
  return tail.filter((b) => b.type === 'text').map((b) => b.text).join('').trim();
}
