const $ = (sel, root = document) => root.querySelector(sel);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const usd = (n) => `$${n.toFixed(2)}`;
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const TABS = { home: 'Home', team: 'Team', memory: 'Memory', schedules: 'Schedules', activity: 'Activity', settings: 'Settings' };
const TOOL_NAMES = {
  delegate: 'hand work to specialists', web_search: 'search the web', web_fetch: 'read web pages', list_files: 'list files', read_file: 'read files',
  write_file: 'write files', save_note: 'save notes', delete_file: 'delete files (asks you)', send_to_connection: 'send to connected apps (asks you)',
  publish_page: 'publish pages (asks you)', unpublish_page: 'take pages offline (asks you)',
};
const MODEL_NAMES = { 'claude-opus-5-6': 'Claude Opus 5.6 (more capable)', 'claude-sonnet-5-6': 'Claude Sonnet 5.6 (half the price)' };

let state;
let openGoal = null;

async function api(method, path, body) {
  const res = await fetch(`/api/${path}`, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body && JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && path !== 'login') { signedOut(); throw new Error('Please sign in.'); }
  if (!res.ok) throw new Error(data.error ?? 'Something went wrong.');
  return data;
}
function toast(message) {
  const t = $('#toast');
  t.textContent = message; t.hidden = false;
  clearTimeout(toast.timer); toast.timer = setTimeout(() => { t.hidden = true; }, 5000);
}
function signedOut() { state = undefined; $('#shell').hidden = true; $('#login').hidden = false; if ($('#dialog').open) $('#dialog').close(); }

const when = (iso) => {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
    : d.toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};
const agentName = (name) => state.agents.find((a) => a.name === name)?.label ?? 'You';

// A small, safe subset of Markdown: everything is escaped before any tag is added.
function prose(md) {
  const inline = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>')
    .replace(/(^|\s)(\/site\/[a-z0-9-]+\/)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');
  let html = '', list = '';
  const close = () => { if (list) html += `</${list}>`; list = ''; };
  for (const line of String(md ?? '').split('\n')) {
    const item = /^\s*(?:([-*])|\d+[.)])\s+(.*)/.exec(line);
    if (item) {
      const type = item[1] ? 'ul' : 'ol';
      if (list !== type) { close(); html += `<${type}>`; list = type; }
      html += `<li>${inline(item[2])}</li>`;
      continue;
    }
    if (!line.trim()) continue;
    close();
    const head = /^#{1,6}\s+(.*)/.exec(line);
    html += head ? `<h3>${inline(head[1])}</h3>` : `<p>${inline(line)}</p>`;
  }
  close();
  return html;
}

const approvalHtml = (a) => `<div class="approval">
  <div><strong>${esc(a.summary)}</strong><div class="soft">${esc(agentName(a.agent))}${a.host ? `, to ${esc(a.host)}` : ''}</div></div>
  ${a.details.text ? `<pre>${esc(a.details.text)}</pre>` : ''}
  ${a.preview ? `<a href="/api/approvals/${a.id}/preview" target="_blank" rel="noopener">Look at the page first</a>` : ''}
  <div class="row"><button class="primary" data-act="approve" data-id="${a.id}">${a.tool === 'raise_limit' ? 'Allow it' : 'Approve'}</button>
  <button data-act="deny" data-id="${a.id}" data-tool="${a.tool}">${a.tool === 'raise_limit' ? 'Stop the goal' : 'Say no'}</button></div></div>`;

const cardHtml = (g) => `<button class="card" data-act="open" data-id="${g.id}"><span class="text">${esc(g.text)}</span>
  ${g.tasks.length ? `<ul>${g.tasks.map((t) => `<li class="mark ${t.status}">${esc(agentName(t.agent))}: ${esc(t.title)}</li>`).join('')}</ul>` : ''}
  ${g.status === 'failed' ? `<span class="error">${esc(g.error)}</span>` : ''}
  <span class="soft">${g.status === 'stopped' ? 'Stopped, ' : ''}${g.schedule_id ? 'Scheduled, ' : ''}${when(g.updated_at)}, ${usd(g.spend)}</span></button>`;

function boardHtml() {
  const waiting = new Set(state.approvals.map((a) => a.goal_id));
  const column = (g) => (g.status === 'failed' || waiting.has(g.id) ? 'needs_you' : g.status === 'stopped' ? 'done' : g.status);
  const names = { queued: 'Queued', working: 'Working', needs_you: 'Needs you', done: 'Done' };
  return Object.entries(names).map(([key, name]) => {
    const goals = state.goals.filter((g) => column(g) === key);
    const body = goals.map((g) => (key === 'needs_you' ? state.approvals.filter((a) => a.goal_id === g.id).map(approvalHtml).join('') : '') + cardHtml(g)).join('');
    return `<section class="column ${key} ${goals.length ? '' : 'empty'}"><h2>${name} <span>${goals.length}</span></h2>${body || '<p class="soft">Nothing here.</p>'}</section>`;
  }).join('');
}

const EXAMPLES = ['Research three topics my customers care about right now and draft a week of social posts', 'Make a one-page website for a new product and publish it', 'Compare my three closest competitors and tell me what they do better'];

// page() is drawn once per visit so half-typed forms survive; live() is refreshed as data changes.
const VIEWS = {
  home: {
    page: () => `<form id="goal" class="stack"><label>What do you want done? <textarea name="text" required maxlength="20000" placeholder="${esc(EXAMPLES[0])}"></textarea></label>
      <div class="row"><button class="primary">Hand it over</button></div></form><div class="live board"></div>`,
    live: boardHtml,
  },
  team: {
    page: () => `<div class="stack narrow"><div><h1>Team</h1><p class="soft">Changes apply to work handed out from now on.</p></div>
      ${state.agents.map((a) => `<form class="panel stack" data-save="PUT agents/${a.name}"><h2>${esc(a.label)}</h2><p class="soft">Can ${a.tools.map((t) => TOOL_NAMES[t]).join(', ')}.</p>
      <label>Instructions <textarea name="instructions" rows="9" required>${esc(a.instructions)}</textarea></label><div><button>Save</button></div></form>`).join('')}</div>`,
  },
  memory: {
    page: () => `<div class="stack narrow"><div><h1>Memory</h1><p class="soft">Every agent reads these notes before starting. Tell them about your business, your customers and how you like things written.</p></div>
      <form class="panel stack" data-save="POST notes"><h2>Add a note</h2><label>Title <input name="title" required maxlength="200"></label><label>Note <textarea name="body" required maxlength="8000"></textarea></label><div><button class="primary">Add note</button></div></form>
      ${state.notes.map((n) => `<form class="panel stack" data-save="PUT notes/${n.id}"><label>Title <input name="title" value="${esc(n.title)}" required maxlength="200"></label><label>Note <textarea name="body" required maxlength="8000">${esc(n.body)}</textarea></label>
      <div class="row between"><div class="row"><button>Save</button><button type="button" class="danger" data-delete="notes/${n.id}" data-name="this note">Delete</button></div><span class="soft">Last changed by ${esc(n.updated_by === 'you' ? 'you' : agentName(n.updated_by))}, ${when(n.updated_at)}</span></div></form>`).join('')}</div>`,
  },
  schedules: {
    page: () => {
      const form = (s) => `<form class="panel stack" data-save="${s ? `PUT schedules/${s.id}` : 'POST schedules'}" data-kind="schedule" data-tz="${esc(s?.tz ?? zone)}"><h2>${s ? '' : 'Add a schedule'}</h2>
        <label>Goal <textarea name="goal" required>${esc(s?.goal)}</textarea></label>
        <fieldset class="days"><legend class="soft">Days</legend>${[1, 2, 3, 4, 5, 6, 0].map((d) => `<label><input type="checkbox" name="days" value="${d}" ${s?.days.includes(d) ? 'checked' : ''}> ${DAYS[d]}</label>`).join('')}</fieldset>
        <label>Time (${esc(s?.tz ?? zone)}) <input type="time" name="time" value="${esc(s?.time ?? '09:00')}" required></label>
        ${s ? `<fieldset class="days"><label><input type="checkbox" name="enabled" ${s.enabled ? 'checked' : ''}> On</label></fieldset>` : ''}
        <div class="row"><button class="${s ? '' : 'primary'}">${s ? 'Save' : 'Add schedule'}</button>${s ? `<button type="button" class="danger" data-delete="schedules/${s.id}" data-name="this schedule">Delete</button>` : ''}</div></form>`;
      return `<div class="stack narrow"><div><h1>Schedules</h1><p class="soft">Goals that start by themselves. Publishing and sending still wait for your yes.</p></div>${form()}${state.schedules.map(form).join('')}</div>`;
    },
  },
  activity: {
    page: () => `<div class="stack narrow"><h1>Activity</h1><table class="log"><tbody class="live"></tbody></table></div>`,
    live: () => state.activity.map((a) => `<tr><td>${when(a.at)}</td><td>${a.agent ? `<strong>${esc(agentName(a.agent))}</strong> ` : ''}${esc(a.text)}${a.goal ? `<div class="soft">${esc(a.goal.length > 90 ? `${a.goal.slice(0, 90)}…` : a.goal)}</div>` : ''}</td><td>${a.cost ? `$${a.cost.toFixed(3)}` : ''}</td></tr>`).join('') || '<tr><td>Nothing has happened yet.</td></tr>',
  },
  settings: {
    page: () => {
      const s = state.settings;
      return `<div class="stack narrow"><h1>Settings</h1>
      <form class="panel stack" data-save="PUT settings"><h2>Limits</h2><p class="soft">Agents check these before each step, so a step already under way can go slightly over.</p>
        <div class="two"><label>Per goal, before asking you ($) <input name="goal_limit" type="number" min="0.01" step="0.01" value="${s.goal_limit}" required></label><label>Per day, for everything ($) <input name="daily_limit" type="number" min="0.01" step="0.01" value="${s.daily_limit}" required></label>
        <label>Model <select name="model">${s.models.map((m) => `<option value="${m}" ${m === s.model ? 'selected' : ''}>${MODEL_NAMES[m] ?? m}</option>`).join('')}</select></label><label>Time zone <input name="timezone" value="${esc(s.timezone)}" required></label></div><div><button class="primary">Save</button></div></form>
      <form class="panel stack" data-save="POST connections"><h2>Connected apps</h2><p class="soft">Paste a webhook address, for example from a Zapier “Catch Hook” that adds posts to your Buffer queue. It receives a title and text. Nothing is sent without your approval.</p>
        ${state.connections.map((c) => `<div class="row between"><span><strong>${esc(c.name)}</strong> <span class="soft">${esc(c.host)}. ${esc(c.description)}</span></span><button type="button" class="danger" data-delete="connections/${c.id}" data-name="${esc(c.name)}">Remove</button></div>`).join('')}
        <div class="two"><label>Name <input name="name" required maxlength="60" placeholder="Buffer queue"></label><label>Webhook address <input name="url" type="url" required placeholder="https://"></label></div>
        <label>What it does <input name="description" required maxlength="300" placeholder="Adds a post to our Instagram queue"></label><div><button>Add</button></div></form>
      <section class="panel stack"><h2>Published pages</h2>${state.pages.map((p) => `<div><a href="/site/${p.slug}/" target="_blank" rel="noopener">/site/${p.slug}/</a> <span class="soft">${when(p.published_at)}</span></div>`).join('') || '<p class="soft">None yet. To take one offline, ask in a goal.</p>'}</section>
      <div><button id="logout">Sign out</button></div></div>`;
    },
  },
};

const tab = () => (VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : 'home');

function setHtml(el, html) { if (el && el.lastHtml !== html) { el.innerHTML = html; el.lastHtml = html; } }

function render(newPage = false) {
  const t = tab();
  const need = new Set([...state.approvals.map((a) => a.goal_id), ...state.goals.filter((g) => g.status === 'failed').map((g) => g.id)]).size;
  document.title = need ? `(${need}) Agent OS` : 'Agent OS';
  setHtml($('nav'), Object.entries(TABS).map(([k, v]) => `<a href="#${k}" ${k === t ? 'aria-current="page"' : ''}>${v}</a>`).join(''));
  $('#spend').textContent = `${usd(state.spentToday)} of ${usd(state.settings.daily_limit)} today`;
  $('#pause').textContent = state.paused ? 'Resume agents' : 'Stop all agents';
  $('#pause').className = state.paused ? 'primary' : 'danger';
  const banner = !state.hasKey ? 'No API key is set, so agents can’t work yet. Add ANTHROPIC_API_KEY on the server and restart it.'
    : state.paused ? 'All agents are stopped. Nothing will run until you resume them.'
      : state.spentToday >= state.settings.daily_limit ? 'Today’s spending limit is reached. Work continues tomorrow, or when you raise it in Settings.' : '';
  $('#banner').textContent = banner; $('#banner').hidden = !banner;
  if (newPage) $('#main').innerHTML = VIEWS[t].page();
  if (VIEWS[t].live) setHtml($('.live'), VIEWS[t].live());
}

async function refresh(newPage = false) {
  state = await api('GET', 'state');
  $('#login').hidden = true; $('#shell').hidden = false;
  render(newPage);
  if (openGoal) await renderGoal();
}

async function renderGoal() {
  const id = openGoal;
  const g = await api('GET', `goals/${id}`);
  if (openGoal !== id) return;
  const opened = new Set([...document.querySelectorAll('#dialog details[open]')].map((d) => d.dataset.key));
  const more = (key, title, body) => `<details data-key="${esc(key)}" ${opened.has(key) ? 'open' : ''}><summary>${title}</summary>${body}</details>`;
  setHtml($('#dialog'), `<div class="stack">
    <div class="row between"><span class="soft">${{ queued: 'Queued', working: 'Working', needs_you: 'Needs you', done: 'Done', failed: 'Ran into a problem', stopped: 'Stopped' }[g.status]}, ${usd(g.spend)} spent</span>
    <div class="row">${['queued', 'working', 'needs_you'].includes(g.status) ? `<button class="danger" data-act="stop" data-id="${g.id}">Stop this goal</button>` : ''}
    ${['failed', 'stopped'].includes(g.status) ? `<button class="primary" data-act="continue" data-id="${g.id}">Continue</button>` : ''}<button data-act="close">Close</button></div></div>
    <h2 class="prose">${esc(g.text)}</h2>
    ${g.error ? `<p class="error">${esc(g.error)}</p>` : ''}
    ${state.approvals.filter((a) => a.goal_id === g.id).map(approvalHtml).join('')}
    ${g.result ? `<div class="prose">${prose(g.result)}</div>` : ''}
    <div>${g.files.map((f) => more(`f${f.name}`, `File: ${esc(f.name)}`, `${/\.html$/i.test(f.name) ? `<p><a href="/api/goals/${g.id}/preview/${encodeURIComponent(f.name)}" target="_blank" rel="noopener">Open as a page</a></p>` : ''}<pre>${esc(f.content)}</pre>`)).join('')}
    ${g.tasks.map((t) => more(`t${t.id}`, `<span class="mark ${t.status}">${esc(agentName(t.agent))}: ${esc(t.title)}</span>`, `<div class="prose">${t.result ? prose(t.result) : '<p class="soft">Still working.</p>'}</div>`)).join('')}
    ${more('log', 'Everything that happened', `<table class="log">${g.activity.map((a) => `<tr><td>${when(a.at)}</td><td>${a.agent ? `<strong>${esc(agentName(a.agent))}</strong> ` : ''}${esc(a.text)}</td><td>${a.cost ? `$${a.cost.toFixed(3)}` : ''}</td></tr>`).join('')}</table>`)}</div></div>`);
  if (!$('#dialog').open) $('#dialog').showModal();
}

const attempt = async (fn) => { try { await fn(); } catch (e) { toast(e.message); } };

document.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  const { act, id } = b.dataset;
  if (b.id === 'pause') attempt(async () => { await api('POST', 'pause', { paused: !state.paused }); await refresh(); });
  if (b.id === 'logout') attempt(async () => { await api('POST', 'logout', {}); signedOut(); });
  if (b.dataset.delete && confirm(`Delete ${b.dataset.name}?`)) attempt(async () => { await api('DELETE', b.dataset.delete, {}); await refresh(true); });
  if (act === 'close') $('#dialog').close();
  if (act === 'open') { openGoal = Number(id); attempt(renderGoal); }
  if (act === 'approve' || act === 'deny') {
    const note = act === 'deny' && b.dataset.tool !== 'raise_limit' ? prompt('What should change? (optional)') : '';
    if (note === null) return;
    b.disabled = true;
    attempt(async () => { try { await api('POST', `approvals/${id}`, { approved: act === 'approve', note }); } finally { b.disabled = false; await refresh(); } });
  }
  if (act === 'stop' || act === 'continue') attempt(async () => { await api('POST', `goals/${id}/${act}`, {}); await refresh(); });
});

document.addEventListener('submit', (e) => {
  e.preventDefault();
  const form = e.target;
  const data = Object.fromEntries(new FormData(form));
  const button = $('button:not([type=button])', form);
  button.disabled = true;
  attempt(async () => {
    try {
      if (form.id === 'login') {
        try { await api('POST', 'login', { ...data, timezone: zone }); } catch (err) { $('.error', form).textContent = err.message; return; }
        form.reset(); $('.error', form).textContent = '';
        await refresh(true);
      } else if (form.id === 'goal') {
        await api('POST', 'goals', data);
        if (form.elements.text.value === data.text) form.reset(); // keep anything typed in the meantime
        await refresh();
      } else {
        const [method, path] = form.dataset.save.split(' ');
        const body = form.dataset.kind === 'schedule'
          ? { goal: data.goal, time: data.time, tz: form.dataset.tz, days: new FormData(form).getAll('days').map(Number), enabled: method === 'POST' || data.enabled === 'on' }
          : data;
        await api(method, path, body);
        toast('Saved.');
        if (method === 'POST') await refresh(true); else await refresh();
      }
    } finally { button.disabled = false; }
  });
});

$('#dialog').addEventListener('close', () => { openGoal = null; });
addEventListener('hashchange', () => { if (state) attempt(() => refresh(true)); });
setInterval(() => { if (state && !document.hidden) refresh().catch(() => {}); }, 2500);
refresh(true).catch((e) => { if (!$('#shell').hidden || $('#login').hidden) toast(e.message); });
