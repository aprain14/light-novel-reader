// Sign-in. Each person has one secret in the Cloudflare dashboard:
//   READER_PASSWORD        the owner
//   READER_PASSWORD_ALEX   a second person, with their own separate library
// Sessions are signed with that person's password, so changing it signs them out everywhere.

const COOKIE = '__Host-session';
const LIFETIME = 365 * 24 * 60 * 60; // seconds
const MIN_LENGTH = 10;
const MAX_FAILURES = 10;
const WINDOW = 15 * 60 * 1000;

const bytes = text => new TextEncoder().encode(text);

export function people(env) {
  const found = new Map();
  for (const [name, value] of Object.entries(env)) {
    const match = name.match(/^READER_PASSWORD(?:_([A-Z0-9_]+))?$/);
    if (match && typeof value === 'string' && value.length >= MIN_LENGTH) found.set((match[1] || 'owner').toLowerCase(), value);
  }
  return found;
}

const signingKey = password => crypto.subtle.importKey('raw', bytes(`session:${password}`), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
const toHex = buffer => [...new Uint8Array(buffer)].map(b => b.toString(16).padStart(2, '0')).join('');
const fromHex = hex => Uint8Array.from(hex.match(/../g) || [], pair => parseInt(pair, 16));

async function same(a, b) {
  const [x, y] = await Promise.all([a, b].map(v => crypto.subtle.digest('SHA-256', bytes(v))));
  return crypto.subtle.timingSafeEqual(x, y);
}

/** Returns the signed-in person's name, or null. */
export async function whoIs(request, env) {
  const cookie = (request.headers.get('Cookie') || '').split(/;\s*/).find(c => c.startsWith(`${COOKIE}=`));
  const [user, expires, signature] = cookie?.slice(COOKIE.length + 1).split('.') || [];
  if (!signature || !(Number(expires) > Date.now() / 1000)) return null;
  const password = people(env).get(user);
  if (!password) return null;
  const valid = await crypto.subtle.verify('HMAC', await signingKey(password), fromHex(signature), bytes(`${user}.${expires}`));
  return valid ? user : null;
}

export async function sessionCookie(user, env) {
  const value = `${user}.${Math.floor(Date.now() / 1000) + LIFETIME}`;
  const signature = await crypto.subtle.sign('HMAC', await signingKey(people(env).get(user)), bytes(value));
  return `${COOKIE}=${value}.${toHex(signature)}; Path=/; Max-Age=${LIFETIME}; HttpOnly; Secure; SameSite=Strict`;
}
export const endCookie = `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Strict`;

// Home internet connections usually own a whole IPv6 /64, so count that as one visitor.
function visitor(request) {
  const ip = request.headers.get('CF-Connecting-IP') || 'local';
  if (!ip.includes(':')) return ip;
  const [head, tail] = ip.split('::');
  const left = head.split(':');
  const right = tail ? tail.split(':') : [];
  return [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right].slice(0, 4).join(':');
}

/** @returns {{user?: string, blocked?: boolean}} */
export async function signIn(request, env, password) {
  const now = Date.now();
  const from = visitor(request);
  // Count the attempt before checking it, so parallel guesses can't slip past the limit.
  const row = await env.DB.prepare(`INSERT INTO attempts (visitor, count, since) VALUES (?1, 1, ?2)
    ON CONFLICT (visitor) DO UPDATE SET
      count = CASE WHEN since < ?3 THEN 1 ELSE count + 1 END,
      since = CASE WHEN since < ?3 THEN ?2 ELSE since END
    RETURNING count`).bind(from, now, now - WINDOW).first();
  if (row.count > MAX_FAILURES) return { blocked: true };
  let user;
  for (const [name, expected] of people(env)) if (await same(password, expected)) user ??= name;
  if (user) await env.DB.prepare('DELETE FROM attempts WHERE visitor = ?1 OR since < ?2').bind(from, now - WINDOW).run();
  return { user };
}
