import { now } from './db.js';

const str = (description) => ({ type: 'string', description });
const schema = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false });

export const TOOLS = {
  web_search: { type: 'web_search_20260318', name: 'web_search', max_uses: 8 },
  web_fetch: { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 8, max_content_tokens: 30000 },
  delegate: {
    name: 'delegate',
    description: 'Give one piece of work to a specialist and get their report back.',
    input_schema: schema({
      agent: { type: 'string', enum: ['research', 'content', 'website'] },
      title: str('A few words naming the task, shown to the owner'),
      brief: str('Everything the specialist needs to know, including the expected result'),
    }),
  },
  list_files: { name: 'list_files', description: "List this goal's files.", input_schema: schema({}) },
  read_file: { name: 'read_file', description: 'Read a file.', input_schema: schema({ name: str('File name') }) },
  write_file: {
    name: 'write_file', description: 'Create a file or replace its whole contents.',
    input_schema: schema({ name: str('File name, such as posts.md'), content: str('Full contents') }),
  },
  delete_file: {
    name: 'delete_file', description: 'Delete a file. The owner must approve.',
    input_schema: schema({ name: str('File name') }),
  },
  save_note: {
    name: 'save_note', description: 'Save a lasting fact or preference to shared memory. An existing note with the same title is replaced.',
    input_schema: schema({ title: str('Short title'), body: str('The note') }),
  },
  publish_page: {
    name: 'publish_page', description: 'Publish an .html file to the public web at /site/<slug>/. The owner must approve. The file is published exactly as it is when you call this.',
    input_schema: schema({ slug: str('Lowercase letters, numbers and hyphens'), file: str('Name of the .html file') }),
  },
  unpublish_page: {
    name: 'unpublish_page', description: 'Take a published page offline. The owner must approve.',
    input_schema: schema({ slug: str('The page slug') }),
  },
  send_to_connection: {
    name: 'send_to_connection', description: 'Send finished text to one of the connected apps. The owner must approve. Send one item per call.',
    input_schema: schema({
      connection: str('Connection name, exactly as listed'), title: str('Short title'), text: str('The exact text to send'),
    }),
  },
};

export function inputError(name, input) {
  const { properties, required } = TOOLS[name].input_schema;
  if (!input || typeof input !== 'object') return 'Input must be an object.';
  for (const key of required) if (typeof input[key] !== 'string' || !input[key].trim()) return `"${key}" is required and must be text.`;
  for (const [key, p] of Object.entries(properties)) if (p.enum && !p.enum.includes(input[key])) return `"${key}" must be one of: ${p.enum.join(', ')}.`;
  return null;
}

class ToolError extends Error {}
const fail = (message) => { throw new ToolError(message); };
export const isToolError = (e) => e instanceof ToolError;

const fileOf = (store, goalId, name) =>
  store.get('SELECT name, content FROM files WHERE goal_id = ? AND name = ?', goalId, name) ?? fail(`There is no file called ${name}.`);

// Run straight away. All are safe to repeat after a crash.
export const FREE = {
  list_files: ({ store, goalId }) =>
    store.all('SELECT name, length(content) AS n FROM files WHERE goal_id = ? ORDER BY name', goalId)
      .map((f) => `${f.name} (${f.n} characters)`).join('\n') || 'No files yet.',
  read_file: ({ store, goalId }, { name }) => fileOf(store, goalId, name).content || '(empty file)',
  write_file: ({ store, goalId }, { name, content }) => {
    if (!/^[A-Za-z0-9_][A-Za-z0-9_ .-]{0,99}$/.test(name)) fail('Use a plain file name with letters, numbers, dots, hyphens or spaces.');
    if (content.length > 1_000_000) fail('Files can be at most 1,000,000 characters.');
    store.run('INSERT INTO files VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at',
      goalId, name, content, now());
    return `Saved ${name}.`;
  },
  save_note: ({ store, agent }, { title, body }) => {
    if (body.length > 8000 || title.length > 200) fail('Notes can be at most 8,000 characters, with a title of 200 or fewer.');
    store.run(`INSERT INTO notes (title, body, updated_by, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (title) DO UPDATE SET body = excluded.body, updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
    title.trim(), body, agent, now());
    return 'Saved.';
  },
};

// Wait for the owner. prepare() captures exactly what will happen; perform() uses only that capture.
export const GATED = {
  publish_page: {
    prepare: ({ store, goalId }, { slug, file }) => {
      if (!/^[a-z0-9][a-z0-9-]{0,59}$/.test(slug)) fail('The slug can only have lowercase letters, numbers and hyphens.');
      if (!file.toLowerCase().endsWith('.html')) fail('Only .html files can be published.');
      const { content } = fileOf(store, goalId, file);
      const replaces = !!store.get('SELECT 1 FROM pages WHERE slug = ?', slug);
      return { summary: `${replaces ? 'Replace the live page' : 'Publish a page'} at /site/${slug}/`, payload: { slug, html: content } };
    },
    perform: ({ store, goalId }, { slug, html }) => {
      store.run('INSERT INTO pages VALUES (?, ?, ?, ?) ON CONFLICT (slug) DO UPDATE SET html = excluded.html, goal_id = excluded.goal_id, published_at = excluded.published_at',
        slug, html, goalId, now());
      return `Published at /site/${slug}/`;
    },
  },
  unpublish_page: {
    prepare: ({ store }, { slug }) => {
      if (!store.get('SELECT 1 FROM pages WHERE slug = ?', slug)) fail('There is no published page with that slug.');
      return { summary: `Take /site/${slug}/ offline`, payload: { slug } };
    },
    perform: ({ store }, { slug }) => { store.run('DELETE FROM pages WHERE slug = ?', slug); return 'The page is offline.'; },
  },
  delete_file: {
    prepare: ({ store, goalId }, { name }) => { fileOf(store, goalId, name); return { summary: `Delete the file ${name}`, payload: { name } }; },
    perform: ({ store, goalId }, { name }) => { store.run('DELETE FROM files WHERE goal_id = ? AND name = ?', goalId, name); return `Deleted ${name}.`; },
  },
  send_to_connection: {
    prepare: ({ store }, { connection, title, text }) => {
      const c = store.get('SELECT name, url FROM connections WHERE name = ?', connection);
      if (!c) fail(`There is no connection called "${connection}". Report the text back instead so the owner can send it.`);
      return { summary: `Send "${title}" to ${c.name}`, payload: { connection: c.name, url: c.url, title, text } };
    },
    perform: async ({ store, goalId, fetch }, { connection, url, title, text }) => {
      const c = store.get('SELECT url FROM connections WHERE name = ?', connection);
      if (c?.url !== url) fail('The connection was changed or removed after this was requested, so nothing was sent.');
      let res;
      try {
        res = await fetch(url, {
          method: 'POST', redirect: 'manual', signal: AbortSignal.timeout(20_000),
          headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, text, goal_id: goalId }),
        });
      } catch {
        fail(`Could not confirm delivery to ${connection}. It may or may not have arrived. Do not resend; tell the owner to check.`);
      }
      if (!res.ok) fail(`${connection} answered with an error (${res.status}). It was probably not accepted; tell the owner.`);
      return `Sent to ${connection}.`;
    },
  },
};
