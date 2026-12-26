// Keeps this device and the private cloud library in step.
// The device always works from its own copy. Sync compares the two and moves whatever is missing.
import * as stats from './stats.js';
import * as store from './store.js';

// The most recently opened books stay on the device for offline reading. Others download when opened.
const KEEP_ON_DEVICE = 5;

class ApiError extends Error {
  constructor(status) { super(`Request failed (${status})`); this.status = status; }
}

async function call(path, options = {}) {
  let response;
  try {
    response = await fetch(`/api/${path}`, { cache: 'no-store', ...options });
  } catch {
    throw new ApiError(0); // No connection.
  }
  if (!response.ok) throw new ApiError(response.status);
  return response;
}
const sendJson = (path, body, method = 'POST', extra = {}) =>
  call(path, { method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' }, ...extra });

/* State the screens can show */

/** status: idle, syncing, done, offline, signed-out, not-set-up or error */
export const state = { status: 'idle', detail: '', tooBig: [] };
const hooks = { onState() {}, onLibrary() {}, onPlace() {}, onMarks() {}, openBook: () => null };
export const connect = given => Object.assign(hooks, given);
function set(status, detail = '') {
  Object.assign(state, { status, detail });
  hooks.onState();
}

/* Sync */

let running = null;
let again = false;
let paused = false;

/** Safe to call at any time. Calls made during a sync lead to one more pass afterwards. */
export function sync() {
  if (paused) return Promise.resolve();
  if (running) { again = true; return running; }
  running = (async () => {
    do {
      again = false;
      set('syncing');
      try {
        await pass();
        set('done');
      } catch (err) {
        if (!(err instanceof ApiError)) console.error(err);
        set({ 0: 'offline', 401: 'signed-out', 503: 'not-set-up' }[err.status] || 'error');
        again = false;
      }
    } while (again && !paused);
    running = null;
  })();
  return running;
}

async function pass() {
  const cloud = await (await call('library')).json();
  if (store.getAccount() && store.getAccount() !== cloud.user) throw new ApiError(401);
  store.setAccount(cloud.user);

  // Independent of each other, so they share one round trip.
  await Promise.all([
    syncProgress(cloud.progress.filter(store.validProgress)),
    syncStats((cloud.stats || []).filter(stats.validStats)),
  ]);

  const local = new Map((await store.listBooks()).map(b => [b.id, b]));
  const removed = new Set(store.removals().map(r => r.id));
  const inCloud = new Map(cloud.books.filter(b => !b.deletedAt).map(b => [b.id, b]));

  // Removed on another device.
  for (const { id, deletedAt } of cloud.books) {
    if (deletedAt && local.get(id)?.addedAt <= deletedAt && hooks.openBook() !== id) {
      await store.deleteBook(id);
      local.delete(id);
      hooks.onLibrary();
    }
  }

  // Added on another device. Only the details come down now, and the book itself when it's opened.
  const missing = [...inCloud.values()].filter(b => !local.has(b.id) && !removed.has(b.id));
  await Promise.all(Array.from({ length: 12 }, async () => {
    for (let book; (book = missing.pop());) {
      const details = await (await call(`books/${book.id}/details`)).json();
      if (store.removals().some(r => r.id === book.id)) continue;
      await store.saveBook({ ...details, id: book.id, addedAt: book.addedAt, cover: unpackCover(details.cover) });
      hooks.onLibrary();
    }
  }));

  // Added here.
  const onDevice = await store.listFiles();
  const waiting = [...local.values()].filter(b => !inCloud.has(b.id) && onDevice.has(b.id)
    && !(cloud.books.some(c => c.id === b.id && c.deletedAt >= b.addedAt)));
  state.tooBig = [];
  for (const [i, book] of waiting.entries()) {
    set('syncing', `Backing up ${i + 1} of ${waiting.length}…`);
    try {
      if (await upload(book)) inCloud.set(book.id, book);
    } catch (err) {
      if (err.status !== 413) throw err;
      state.tooBig.push(book.title);
    }
  }

  // Removals go last, so an updated book is safely stored before its older copy is deleted.
  for (const { id, at } of store.removals()) {
    await call(`books/${id}?at=${at}`, { method: 'DELETE' });
    store.clearRemoval(id);
    inCloud.delete(id);
  }

  await makeRoom(inCloud);
}

async function upload(book) {
  const [full, buffer] = await Promise.all([store.getBook(book.id), store.getFile(book.id)]);
  if (!full || !buffer) return false; // Removed while waiting its turn.
  const { id, addedAt, cover, ...details } = full;
  await Promise.all([
    call(`books/${id}/file`, { method: 'PUT', body: buffer }),
    sendJson(`books/${id}/details`, { ...details, cover: packCover(cover) }, 'PUT'),
  ]);
  await sendJson(`books/${id}`, { title: book.title.slice(0, 1000), author: book.author.slice(0, 1000), addedAt }, 'PUT');
  return true;
}

function packCover(buffer) {
  if (!buffer) return null;
  let text = '';
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte);
  return btoa(text);
}
const unpackCover = text => (text ? Uint8Array.from(atob(text), c => c.charCodeAt(0)).buffer : null);

async function makeRoom(inCloud) {
  const files = await store.listFiles();
  const used = b => Math.max(store.getOpened(b.id), b.addedAt);
  const extra = (await store.listBooks()).filter(b => files.has(b.id)).sort((a, b) => used(b) - used(a)).slice(KEEP_ON_DEVICE);
  for (const { id } of extra) if (inCloud.has(id) && hooks.openBook() !== id) await store.dropFile(id);
  if (extra.length) hooks.onLibrary();
}

/** The newest place wins. If another device moved the book that's open here, the reader offers to jump there. */
async function syncProgress(entries) {
  const cloud = new Map(entries.map(e => [e.id, e]));
  let changed = false;
  for (const theirs of entries) {
    const mine = store.getProgress(theirs.id);
    const news = theirs.updatedAt > store.getSeen(theirs.id) && theirs.updatedAt !== mine?.updatedAt;
    if (!mine || theirs.updatedAt > mine.updatedAt) { store.setProgress(theirs); changed = true; }
    store.setSeen(theirs.id, Math.max(theirs.updatedAt, store.getSeen(theirs.id)));
    if (news && hooks.openBook() === theirs.id) hooks.onPlace(theirs);
  }
  await push(store.allProgress().filter(mine => !(cloud.get(mine.id)?.updatedAt >= mine.updatedAt)));
  if (changed) hooks.onLibrary();
}

async function syncStats(records) {
  const device = stats.device();
  if (stats.setElsewhere(records.filter(r => r.device !== device))) { hooks.onLibrary(); hooks.onMarks(); }
  const sent = new Map(records.filter(r => r.device === device).map(r => [r.id, r.updatedAt]));
  const waiting = stats.ownRecords().filter(r => r.updatedAt > (sent.get(r.id) || 0));
  for (let i = 0; i < waiting.length; i += 10) await sendJson('stats', { device, entries: waiting.slice(i, i + 10) });
}

async function push(entries, extra) {
  for (let i = 0; i < entries.length; i += 100) {
    const group = entries.slice(i, i + 100);
    await sendJson('progress', { entries: group }, 'POST', extra);
    for (const e of group) store.setSeen(e.id, Math.max(e.updatedAt, store.getSeen(e.id)));
  }
}

let pushTimer;
/** Sends one book's place shortly after you stop scrolling, or at once when the app is being closed. */
export function pushPlace(id, now = false) {
  clearTimeout(pushTimer);
  if (!store.getAccount() || paused || ['signed-out', 'not-set-up'].includes(state.status)) return;
  const send = () => {
    const mine = store.getProgress(id);
    // If this fails, the next sync sends it.
    if (mine && mine.updatedAt > store.getSeen(id)) push([mine], { keepalive: true }).catch(() => {});
  };
  if (now) send(); else pushTimer = setTimeout(send, 3000);
}

/* Opening a book that isn't on this device */

export async function download(id) {
  const buffer = await (await call(`books/${id}/file`)).arrayBuffer();
  // A book's id comes from its contents, so this catches a broken download.
  if (await store.idFor(buffer) !== id) throw new Error('Incomplete download');
  // Saved while the book opens. It's still readable now, even with no space to keep it.
  store.saveFile(id, buffer).catch(() => {});
  return buffer;
}

/** A book's file size in bytes, for books that aren't on this device. */
export const cloudSize = async id => (await (await call(`books/${id}/size`)).json()).size;

/* Account */

/** `confirmSwitch` is asked before replacing another person's library on this device. */
export async function signIn(password, confirmSwitch) {
  let user;
  try {
    ({ user } = await (await sendJson('login', { password })).json());
  } catch (err) {
    return { 0: 'You seem to be offline. Try again when you have a connection.', 403: "That password isn't right.",
      429: 'Too many tries. Wait 15 minutes, then try again.', 503: 'No password is set up in Cloudflare yet, or it has fewer than 10 characters.',
    }[err.status] || "Sign-in isn't working right now. Try again in a minute.";
  }
  const account = store.getAccount();
  if (account && account !== user) {
    if (!await confirmSwitch()) {
      await sendJson('logout', {}).catch(() => {});
      return 'Sign-in cancelled.';
    }
    await store.wipe();
    hooks.onLibrary();
  }
  store.setAccount(user);
  sync();
  return null;
}

/** Returns false if there's no connection, because the server has to end the session. */
export async function signOut() {
  paused = true;
  try {
    await running;
    await sendJson('logout', {});
    await store.wipe();
    set('signed-out');
    hooks.onLibrary();
    return true;
  } catch {
    return false;
  } finally {
    paused = false;
  }
}
