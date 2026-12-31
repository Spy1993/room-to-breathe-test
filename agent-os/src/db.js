import { DatabaseSync } from 'node:sqlite';
import { AGENTS } from './agents.js';
import { localParts } from './schedule.js';

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY, text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'queued',
  result TEXT, error TEXT, budget REAL NOT NULL, spend REAL NOT NULL DEFAULT 0,
  schedule_id INTEGER, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY, goal_id INTEGER NOT NULL, parent_id INTEGER, tool_use_id TEXT,
  agent TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'working',
  config TEXT NOT NULL, messages TEXT NOT NULL, last_stop TEXT, container TEXT,
  turns INTEGER NOT NULL DEFAULT 0, result TEXT, UNIQUE (parent_id, tool_use_id));
CREATE TABLE IF NOT EXISTS tool_calls (
  task_id INTEGER NOT NULL, tool_use_id TEXT NOT NULL, content TEXT NOT NULL, is_error INTEGER NOT NULL,
  PRIMARY KEY (task_id, tool_use_id));
CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY, goal_id INTEGER NOT NULL, task_id INTEGER, tool_use_id TEXT NOT NULL,
  agent TEXT NOT NULL, tool TEXT NOT NULL, summary TEXT NOT NULL, payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', note TEXT, created_at TEXT NOT NULL, decided_at TEXT,
  UNIQUE (goal_id, tool_use_id));
CREATE TABLE IF NOT EXISTS files (
  goal_id INTEGER NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, updated_at TEXT NOT NULL,
  PRIMARY KEY (goal_id, name));
CREATE TABLE IF NOT EXISTS pages (slug TEXT PRIMARY KEY, html TEXT NOT NULL, goal_id INTEGER, published_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS notes (
  id INTEGER PRIMARY KEY, title TEXT NOT NULL UNIQUE, body TEXT NOT NULL, updated_by TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY, goal TEXT NOT NULL, days TEXT NOT NULL, time TEXT NOT NULL, tz TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, last_run TEXT);
CREATE TABLE IF NOT EXISTS connections (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, url TEXT NOT NULL, description TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS agents (name TEXT PRIMARY KEY, instructions TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY, goal_id INTEGER, agent TEXT, text TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0,
  day TEXT NOT NULL, at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS activity_day ON activity (day);
CREATE INDEX IF NOT EXISTS activity_goal ON activity (goal_id);
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

const DEFAULTS = {
  goal_limit: '2', daily_limit: '10', model: 'claude-opus-5-6', paused: '0', timezone: '',
};

export const now = () => new Date().toISOString();

export function openStore(path) {
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  const cache = new Map();
  const stmt = (sql) => {
    if (!cache.has(sql)) cache.set(sql, db.prepare(sql));
    return cache.get(sql);
  };
  const store = {
    all: (sql, ...p) => stmt(sql).all(...p),
    get: (sql, ...p) => stmt(sql).get(...p),
    run: (sql, ...p) => stmt(sql).run(...p),
    setting(key, value) {
      if (value !== undefined) {
        store.run('INSERT INTO settings VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, String(value));
      }
      return store.get('SELECT value FROM settings WHERE key = ?', key)?.value ?? DEFAULTS[key];
    },
    today: () => localParts(new Date(), store.setting('timezone') || 'UTC').date,
    log(goalId, agent, text, cost = 0) {
      store.run('INSERT INTO activity (goal_id, agent, text, cost, day, at) VALUES (?, ?, ?, ?, ?, ?)',
        goalId, agent, text, cost, store.today(), now());
    },
    spentToday: () => store.get('SELECT COALESCE(SUM(cost), 0) AS s FROM activity WHERE day = ?', store.today()).s,
    close: () => db.close(),
  };
  for (const [name, a] of Object.entries(AGENTS)) {
    store.run('INSERT OR IGNORE INTO agents VALUES (?, ?)', name, a.instructions);
  }
  return store;
}
