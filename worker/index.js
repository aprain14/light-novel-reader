// The private part of the reader: sign-in, book files (R2) and reading progress (D1).
// Everything is stored under the signed-in person's name, so libraries never mix.
import { endCookie, people, sessionCookie, signIn, whoIs } from './auth.js';

let ready;
/** Runs a database query. The tables are created the first time one is missing, so there's no separate
    setup step, and no extra trip to the database once they exist. */
async function query(env, run) {
  try {
    return await run();
  } catch (err) {
    if (!/no such table/i.test(err.message)) throw err;
    await prepare(env);
    return run();
  }
}

function prepare(env) {
  ready ??= env.DB.batch([
    `CREATE TABLE IF NOT EXISTS books (user TEXT, id TEXT, title TEXT NOT NULL, author TEXT NOT NULL,
      added_at INTEGER NOT NULL, deleted_at INTEGER, PRIMARY KEY (user, id))`,
    `CREATE TABLE IF NOT EXISTS progress (user TEXT, id TEXT, updated_at INTEGER NOT NULL, data TEXT NOT NULL, PRIMARY KEY (user, id))`,
    `CREATE TABLE IF NOT EXISTS stats (user TEXT, id TEXT, device TEXT, updated_at INTEGER NOT NULL, data TEXT NOT NULL,
      PRIMARY KEY (user, id, device))`,
    'CREATE TABLE IF NOT EXISTS attempts (visitor TEXT PRIMARY KEY, count INTEGER NOT NULL, since INTEGER NOT NULL)',
  ].map(sql => env.DB.prepare(sql))).catch(err => { ready = null; throw err; });
  return ready;
}

const reply = (body, status = 200, headers = {}) => new Response(body === null ? null : JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', ...headers },
});
const fail = (status, error) => reply({ error }, status);

async function readJson(request, limit) {
  if (Number(request.headers.get('Content-Length')) > limit) return null;
  const text = await request.text();
  if (text.length > limit) return null;
  try { return JSON.parse(text); } catch { return null; }
}

const FILES = { file: 'book.epub', details: 'details.json' };
const keyFor = (user, id, part) => `users/${user}/${id}/${FILES[part]}`;

async function library(user, env) {
  const [books, progress, stats] = await query(env, () => env.DB.batch([
    env.DB.prepare('SELECT id, title, author, added_at AS addedAt, deleted_at AS deletedAt FROM books WHERE user = ?').bind(user),
    env.DB.prepare('SELECT data FROM progress WHERE user = ?').bind(user),
    env.DB.prepare('SELECT device, data FROM stats WHERE user = ?').bind(user),
  ]));
  return reply({
    user, books: books.results,
    progress: progress.results.map(row => JSON.parse(row.data)),
    stats: stats.results.map(row => ({ ...JSON.parse(row.data), device: row.device })),
  });
}

async function saveProgress(request, user, env) {
  const entries = (await readJson(request, 500_000))?.entries;
  const ok = Array.isArray(entries) && entries.length <= 200 && entries.every(e =>
    e && typeof e.id === 'string' && e.id.length <= 64 && Number.isInteger(e.updatedAt) && JSON.stringify(e).length < 4000);
  if (!ok) return fail(400, 'Bad progress data');
  // One statement for the whole list: the free plan allows 50 database queries per request.
  await query(env, () => env.DB.prepare(`INSERT INTO progress (user, id, updated_at, data)
    SELECT ?1, value ->> 'id', value ->> 'updatedAt', json(value) FROM json_each(?2) WHERE true
    ON CONFLICT (user, id) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data
    WHERE excluded.updated_at > progress.updated_at`).bind(user, JSON.stringify(entries)).run());
  return reply({ ok: true });
}

/** Each device sends its own reading time, and never touches another device's. */
async function saveStats(request, user, env) {
  const { device, entries } = (await readJson(request, 1_500_000)) || {};
  const ok = /^[\w-]{8,64}$/.test(device) && Array.isArray(entries) && entries.length <= 50 && entries.every(e =>
    e && typeof e.id === 'string' && e.id.length <= 300 && Number.isInteger(e.updatedAt) && JSON.stringify(e).length < 100_000);
  if (!ok) return fail(400, 'Bad statistics');
  await query(env, () => env.DB.prepare(`INSERT INTO stats (user, id, device, updated_at, data)
    SELECT ?1, value ->> 'id', ?2, value ->> 'updatedAt', json(value) FROM json_each(?3) WHERE true
    ON CONFLICT (user, id, device) DO UPDATE SET updated_at = excluded.updated_at, data = excluded.data
    WHERE excluded.updated_at > stats.updated_at`).bind(user, device, JSON.stringify(entries)).run());
  return reply({ ok: true });
}

async function registerBook(request, user, id, env) {
  const book = await readJson(request, 20_000);
  if (typeof book?.title !== 'string' || typeof book.author !== 'string' || !Number.isInteger(book.addedAt)) return fail(400, 'Bad book data');
  const parts = await Promise.all(Object.keys(FILES).map(part => env.BOOKS.head(keyFor(user, id, part))));
  if (!parts.every(Boolean)) return fail(409, 'Upload the book first');
  await query(env, () => env.DB.prepare(`INSERT INTO books (user, id, title, author, added_at) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT (user, id) DO UPDATE SET title = excluded.title, author = excluded.author, added_at = excluded.added_at, deleted_at = NULL`)
    .bind(user, id, book.title, book.author, book.addedAt).run());
  return reply({ ok: true });
}

async function removeBook(url, user, id, env) {
  const at = Number(url.searchParams.get('at'));
  if (!Number.isInteger(at) || at <= 0) return fail(400, 'Missing time');
  // Ignored if the book was added again after this removal.
  const { meta } = await query(env, () => env.DB.prepare('UPDATE books SET deleted_at = ?3 WHERE user = ?1 AND id = ?2 AND added_at <= ?3 AND deleted_at IS NULL')
    .bind(user, id, at).run());
  if (meta.changes) await env.BOOKS.delete(Object.keys(FILES).map(part => keyFor(user, id, part)));
  return reply({ ok: true });
}

async function transfer(request, user, id, part, env) {
  const key = keyFor(user, id, part);
  if (request.method === 'PUT') {
    if (!(Number(request.headers.get('Content-Length')) > 0)) return fail(400, 'Empty upload');
    await env.BOOKS.put(key, request.body);
    return reply({ ok: true });
  }
  const object = await env.BOOKS.get(key);
  if (!object) return fail(404, 'Not found');
  return new Response(object.body, {
    headers: {
      'Content-Type': 'application/octet-stream', 'Content-Length': String(object.size),
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'attachment',
    },
  });
}

async function route(request, env) {
  const url = new URL(request.url);
  const { method } = request;
  const { pathname } = url;
  if (!pathname.startsWith('/api/')) return fail(404, 'Not found');
  // Only this site's own pages may change anything.
  if (method !== 'GET' && request.headers.get('Origin') !== url.origin) return fail(403, 'Wrong origin');
  if (!people(env).size) return fail(503, 'No password set');

  if (pathname === '/api/login' && method === 'POST') {
    const password = (await readJson(request, 2000))?.password;
    if (typeof password !== 'string') return fail(400, 'Missing password');
    const { user, blocked } = await query(env, () => signIn(request, env, password));
    if (blocked) return fail(429, 'Too many tries');
    if (!user) return fail(403, 'Wrong password');
    return reply({ user }, 200, { 'Set-Cookie': await sessionCookie(user, env) });
  }
  if (pathname === '/api/logout' && method === 'POST') return reply({ ok: true }, 200, { 'Set-Cookie': endCookie });

  const user = await whoIs(request, env);
  if (!user) return fail(401, 'Sign in');
  if (pathname === '/api/library' && method === 'GET') return library(user, env);
  if (pathname === '/api/progress' && method === 'POST') return saveProgress(request, user, env);

  if (pathname === '/api/stats' && method === 'POST') return saveStats(request, user, env);

  const [, sized] = pathname.match(/^\/api\/books\/([0-9a-f]{32})\/size$/) || [];
  if (sized && method === 'GET') {
    const file = await env.BOOKS.head(keyFor(user, sized, 'file'));
    return file ? reply({ size: file.size }) : fail(404, 'Not found');
  }
  const [, id, part] = pathname.match(/^\/api\/books\/([0-9a-f]{32})(?:\/(file|details))?$/) || [];
  if (id && part && (method === 'PUT' || method === 'GET')) return transfer(request, user, id, part, env);
  if (id && !part && method === 'PUT') return registerBook(request, user, id, env);
  if (id && !part && method === 'DELETE') return removeBook(url, user, id, env);
  return fail(404, 'Not found');
}

export default {
  async fetch(request, env) {
    try {
      return await route(request, env);
    } catch (err) {
      console.error(err);
      return fail(500, 'Something went wrong');
    }
  },
};
