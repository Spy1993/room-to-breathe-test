import { createHmac, createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENTS } from './agents.js';
import { MODELS, createClaude } from './claude.js';
import { now, openStore } from './db.js';
import { createEngine } from './engine.js';
import { initialLastRun, runDueSchedules, validTimezone } from './schedule.js';

const PUBLIC = fileURLToPath(new URL('../public/', import.meta.url));
const STATIC = Object.fromEntries([
  ['/', 'index.html', 'text/html'], ['/app.js', 'app.js', 'text/javascript'], ['/style.css', 'style.css', 'text/css'],
].map(([path, file, type]) => [path, { body: readFileSync(PUBLIC + file), type: `${type}; charset=utf-8` }]));

const SESSION_DAYS = 30;
const DASHBOARD_CSP = "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
// Agent-made pages get an origin of their own, so their scripts can't act as the logged-in owner.
const PAGE_CSP = 'sandbox allow-scripts allow-forms allow-popups';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const bad = (message) => { throw new HttpError(400, message); };
const missing = () => { throw new HttpError(404, 'Not found'); };
const text = (value, label, max = 20_000) => {
  if (typeof value !== 'string' || !value.trim()) bad(`${label} is required.`);
  if (value.length > max) bad(`${label} is too long.`);
  return value.trim();
};
const money = (value, label) => {
  const n = Number(value);
  if (value === '' || !Number.isFinite(n) || n <= 0 || n > 10_000) bad(`${label} must be more than 0.`);
  return n;
};

export function createApp({ store, engine, password, hasKey = true }) {
  if (!store.setting('secret')) store.setting('secret', randomBytes(32).toString('hex'));
  const hash = (s) => createHash('sha256').update(s).digest();
  // The password is part of the signing key, so changing it signs everyone out.
  const sign = (s) => createHmac('sha256', store.setting('secret') + password).update(s).digest('hex');
  let failures = [];

  const signedIn = (req) => {
    const token = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie ?? '')?.[1] ?? '';
    const [expires, mac = ''] = token.split('.');
    return timingSafeEqual(hash(mac), hash(sign(expires))) && Number(expires) > Date.now();
  };
  const cookie = (req, value, age) =>
    `session=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${age}${req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''}`;

  function login(req, res, body) {
    failures = failures.filter((t) => t > Date.now() - 15 * 60_000);
    if (failures.length >= 20) throw new HttpError(429, 'Too many wrong passwords. Try again in 15 minutes.');
    if (!timingSafeEqual(hash(String(body.password ?? '')), hash(password))) {
      failures.push(Date.now());
      throw new HttpError(401, 'That password is not right.');
    }
    if (!store.setting('timezone') && validTimezone(body.timezone)) store.setting('timezone', body.timezone);
    const expires = String(Date.now() + SESSION_DAYS * 86_400_000);
    res.setHeader('set-cookie', cookie(req, `${expires}.${sign(expires)}`, SESSION_DAYS * 86_400));
    return { ok: true };
  }

  const saveSchedule = (b, id) => {
    const goal = text(b.goal, 'The goal');
    const days = Array.isArray(b.days) ? [...new Set(b.days)].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6) : [];
    if (!days.length) bad('Pick at least one day.');
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(b.time)) bad('Pick a time.');
    if (!validTimezone(b.tz)) bad('Unknown time zone.');
    const row = [goal, JSON.stringify(days), b.time, b.tz, b.enabled === false ? 0 : 1, initialLastRun(b.time, b.tz, new Date())];
    if (id) store.run('UPDATE schedules SET goal = ?, days = ?, time = ?, tz = ?, enabled = ?, last_run = ? WHERE id = ?', ...row, id);
    else store.run('INSERT INTO schedules (goal, days, time, tz, enabled, last_run) VALUES (?, ?, ?, ?, ?, ?)', ...row);
  };
  const unique = (label, fn) => {
    try { return fn(); } catch (e) { if (/UNIQUE/.test(e.message)) bad(`There is already a ${label} with that name.`); throw e; }
  };
  const settings = () => ({
    goal_limit: Number(store.setting('goal_limit')), daily_limit: Number(store.setting('daily_limit')),
    model: store.setting('model'), timezone: store.setting('timezone') || 'UTC', models: MODELS,
  });

  const routes = {
    'GET /api/state': () => ({
      paused: store.setting('paused') === '1', hasKey, spentToday: store.spentToday(), settings: settings(),
      goals: store.all('SELECT id, text, status, error, spend, schedule_id, created_at, updated_at FROM goals ORDER BY id DESC LIMIT 100').map((g) => ({
        ...g,
        tasks: store.all('SELECT agent, title, status FROM tasks WHERE goal_id = ? AND parent_id IS NOT NULL ORDER BY id', g.id),
      })),
      approvals: store.all("SELECT id, goal_id, agent, tool, summary, payload, created_at FROM approvals WHERE status = 'pending' ORDER BY id").map(showApproval),
      agents: store.all('SELECT name, instructions FROM agents').map((a) => ({ ...a, label: AGENTS[a.name].label, tools: AGENTS[a.name].tools })),
      notes: store.all('SELECT * FROM notes ORDER BY title'),
      schedules: store.all('SELECT * FROM schedules ORDER BY id').map((s) => ({ ...s, days: JSON.parse(s.days), enabled: !!s.enabled })),
      connections: store.all('SELECT id, name, url, description FROM connections ORDER BY name').map(({ url, ...c }) => ({ ...c, host: new URL(url).host })),
      pages: store.all('SELECT slug, published_at FROM pages ORDER BY published_at DESC'),
      activity: store.all('SELECT a.*, g.text AS goal FROM activity a LEFT JOIN goals g ON g.id = a.goal_id ORDER BY a.id DESC LIMIT 150'),
    }),
    'POST /api/goals': (b) => ({ id: engine.addGoal(text(b.text, 'The goal')) }),
    'GET /api/goals/:id': (_, id) => {
      const goal = store.get('SELECT * FROM goals WHERE id = ?', id) ?? missing();
      return {
        ...goal,
        tasks: store.all('SELECT id, agent, title, status, result FROM tasks WHERE goal_id = ? AND parent_id IS NOT NULL ORDER BY id', id),
        files: store.all('SELECT name, content FROM files WHERE goal_id = ? ORDER BY name', id),
        activity: store.all('SELECT agent, text, cost, at FROM activity WHERE goal_id = ? ORDER BY id', id),
      };
    },
    'POST /api/goals/:id/stop': (_, id) => { if (!engine.stopGoal(id)) bad('That goal is not running.'); },
    'POST /api/goals/:id/continue': (_, id) => { if (!engine.retryGoal(id)) bad('That goal cannot be continued.'); },
    'POST /api/approvals/:id': (b, id) => {
      if (typeof b.approved !== 'boolean') bad('Say yes or no.');
      if (!engine.decide(id, b.approved, typeof b.note === 'string' ? b.note.slice(0, 2000) : '')) throw new HttpError(409, 'That request is no longer waiting.');
    },
    'POST /api/pause': (b) => engine.pause(b.paused === true),
    'PUT /api/agents/:name': (b, name) => {
      if (!store.run('UPDATE agents SET instructions = ? WHERE name = ?', text(b.instructions, 'The instructions'), name).changes) missing();
    },
    'POST /api/notes': (b) => unique('note', () => store.run('INSERT INTO notes (title, body, updated_by, updated_at) VALUES (?, ?, ?, ?)',
      text(b.title, 'The title', 200), text(b.body, 'The note', 8000), 'you', now())) && null,
    'PUT /api/notes/:id': (b, id) => unique('note', () => store.run('UPDATE notes SET title = ?, body = ?, updated_by = ?, updated_at = ? WHERE id = ?',
      text(b.title, 'The title', 200), text(b.body, 'The note', 8000), 'you', now(), id)) && null,
    'DELETE /api/notes/:id': (_, id) => { store.run('DELETE FROM notes WHERE id = ?', id); },
    'POST /api/schedules': (b) => saveSchedule(b),
    'PUT /api/schedules/:id': (b, id) => saveSchedule(b, id),
    'DELETE /api/schedules/:id': (_, id) => { store.run('DELETE FROM schedules WHERE id = ?', id); },
    'POST /api/connections': (b) => {
      const url = text(b.url, 'The webhook address', 2000);
      if (!/^https:\/\//.test(url) || !URL.canParse(url)) bad('The webhook address must start with https://');
      unique('connection', () => store.run('INSERT INTO connections (name, url, description) VALUES (?, ?, ?)', text(b.name, 'The name', 60), url, text(b.description, 'What it does', 300)));
    },
    'DELETE /api/connections/:id': (_, id) => { store.run('DELETE FROM connections WHERE id = ?', id); },
    'PUT /api/settings': (b) => {
      const goal = money(b.goal_limit, 'The limit per goal');
      const day = money(b.daily_limit, 'The limit per day');
      if (!MODELS.includes(b.model)) bad('Unknown model.');
      if (!validTimezone(b.timezone)) bad('Unknown time zone.');
      store.setting('goal_limit', goal); store.setting('daily_limit', day);
      store.setting('model', b.model); store.setting('timezone', b.timezone);
      engine.kick();
    },
  };

  function match(method, path) {
    for (const [key, handler] of Object.entries(routes)) {
      const [m, pattern] = key.split(' ');
      if (m !== method) continue;
      const hit = new RegExp(`^${pattern.replace(':id', '(\\d+)').replace(':name', '([a-z]+)')}$`).exec(path);
      if (hit) return [handler, pattern.includes(':id') ? Number(hit[1]) : hit[1]];
    }
    return missing();
  }

  async function readJson(req) {
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
    let raw = '';
    for await (const chunk of req.setEncoding('utf8')) {
      raw += chunk;
      if (raw.length > 1_000_000) throw new HttpError(413, 'That is too large.');
    }
    try {
      const body = JSON.parse(raw || '{}');
      return body && typeof body === 'object' ? body : bad('Send JSON.');
    } catch { return bad('Send JSON.'); }
  }

  const page = (res, html) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': PAGE_CSP, 'cache-control': 'no-cache' });
    res.end(html);
  };

  return createServer(async (req, res) => {
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    try {
      const path = URL.canParse(req.url, 'http://x') ? new URL(req.url, 'http://x').pathname : bad('Bad address');
      if (path === '/health') return res.end('ok');

      const site = /^\/site\/([a-z0-9-]+)(\/?)$/.exec(path);
      if (site) {
        const found = store.get('SELECT html FROM pages WHERE slug = ?', site[1]) ?? missing();
        if (!site[2]) { res.writeHead(301, { location: `/site/${site[1]}/` }); return res.end(); }
        return page(res, found.html);
      }
      if (STATIC[path] && req.method === 'GET') {
        res.writeHead(200, { 'content-type': STATIC[path].type, 'content-security-policy': DASHBOARD_CSP, 'cache-control': 'no-cache' });
        return res.end(STATIC[path].body);
      }
      if (!path.startsWith('/api/')) missing();

      let body = {};
      if (req.method !== 'GET') {
        const from = req.headers['sec-fetch-site'];
        if ((from && from !== 'same-origin') || req.headers.origin === 'null') throw new HttpError(403, 'Not allowed.');
        body = await readJson(req);
      }
      let result;
      if (path === '/api/login' && req.method === 'POST') result = login(req, res, body);
      else {
        if (!signedIn(req)) throw new HttpError(401, 'Please sign in.');
        if (path === '/api/logout' && req.method === 'POST') res.setHeader('set-cookie', cookie(req, '', 0));
        else {
          const approval = req.method === 'GET' && /^\/api\/approvals\/(\d+)\/preview$/.exec(path);
          if (approval) {
            const row = store.get("SELECT payload FROM approvals WHERE id = ? AND tool = 'publish_page'", Number(approval[1])) ?? missing();
            return page(res, JSON.parse(row.payload).html);
          }
          const file = req.method === 'GET' && /^\/api\/goals\/(\d+)\/preview\/([^/]+)$/.exec(path);
          if (file) {
            const row = store.get('SELECT content FROM files WHERE goal_id = ? AND name = ?', Number(file[1]), decodeURIComponent(file[2])) ?? missing();
            return page(res, row.content);
          }
          const [handler, param] = match(req.method, path);
          result = handler(body, param);
        }
      }
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result ?? { ok: true }));
    } catch (error) {
      if (!error.status) console.error(error);
      res.writeHead(error.status ?? 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.status ? error.message : 'Something went wrong on the server.' }));
    }
  });
}

// Webhook addresses often contain a secret, and pages can be large, so neither goes to the browser here.
function showApproval({ payload, ...a }) {
  const { url, html, ...details } = JSON.parse(payload);
  return { ...a, details, ...(url && { host: new URL(url).host }), preview: html !== undefined };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const password = process.env.AGENT_OS_PASSWORD ?? '';
  if (password.length < 10) {
    console.error('Set AGENT_OS_PASSWORD to a password of at least 10 characters, then start again.');
    process.exit(1);
  }
  const dir = process.env.DATA_DIR ?? 'data';
  mkdirSync(dir, { recursive: true });
  const store = openStore(join(dir, 'agent-os.db'));
  const engine = createEngine({ store, callModel: createClaude() });
  const port = Number(process.env.PORT ?? 3000);
  createApp({ store, engine, password, hasKey: !!process.env.ANTHROPIC_API_KEY }).listen(port, () => console.log(`Agent OS is running on port ${port}`));
  engine.recover();
  const tick = () => { runDueSchedules(store, engine); engine.kick(); };
  tick();
  setInterval(tick, 15_000);
  // All progress is already saved, so stopping needs no clean-up.
  for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => process.exit(0));
}
