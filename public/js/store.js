// Books live in IndexedDB. Progress and settings live in localStorage, because its writes
// finish immediately, even when iOS is about to suspend the app.

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('light-novel-reader', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('books', { keyPath: 'id' });
      req.result.createObjectStore('files');
    };
    req.onsuccess = () => {
      const conn = req.result;
      // iOS can drop the connection while the app is in the background.
      conn.onclose = () => { dbPromise = null; };
      conn.onversionchange = () => { conn.close(); dbPromise = null; };
      resolve(conn);
    };
    req.onerror = () => reject(req.error);
  }).catch(err => { dbPromise = null; throw err; });
  return dbPromise;
}

async function run(stores, mode, work) {
  let conn = await db();
  let tx;
  try {
    tx = conn.transaction(stores, mode);
  } catch (err) {
    if (err.name !== 'InvalidStateError') throw err;
    dbPromise = null;
    conn = await db();
    tx = conn.transaction(stores, mode);
  }
  return new Promise((resolve, reject) => {
    const req = work(tx);
    tx.oncomplete = () => resolve(req?.result);
    tx.onabort = tx.onerror = () => reject(tx.error || new Error('Storage was interrupted.'));
  });
}

export const listBooks = () => run(['books'], 'readonly', tx => tx.objectStore('books').getAll());
/** Which books have their EPUB on this device, not just in the cloud. */
export const listFiles = () => run(['files'], 'readonly', tx => tx.objectStore('files').getAllKeys());
export const saveFile = (id, buffer) => run(['files'], 'readwrite', tx => { tx.objectStore('files').put(buffer, id); });
export const dropFile = id => run(['files'], 'readwrite', tx => { tx.objectStore('files').delete(id); });
export const getFile = id => run(['files'], 'readonly', tx => tx.objectStore('files').get(id));

/** Saves a book and, in the same step, removes the older copy it replaces. */
export const saveBook = (book, buffer, replacesId) => run(['books', 'files'], 'readwrite', tx => {
  if (replacesId) {
    tx.objectStore('books').delete(replacesId);
    tx.objectStore('files').delete(replacesId);
  }
  if (buffer) tx.objectStore('files').put(buffer, book.id);
  tx.objectStore('books').put(book);
});

export const deleteBook = id => run(['books', 'files'], 'readwrite', tx => {
  tx.objectStore('books').delete(id);
  tx.objectStore('files').delete(id);
});

function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const defaults = { theme: 'auto', size: 19, font: 'serif', spacing: '1.65', margin: '22' };
export const settings = { ...defaults, ...read('settings') };
export function saveSettings() { write('settings', settings); }

export const getProgress = id => read(`progress:${id}`);
export const setProgress = entry => write(`progress:${entry.id}`, entry);
const keysWith = prefix => Object.keys(localStorage).filter(k => k.startsWith(prefix));
export const allProgress = () => keysWith('progress:').map(read).filter(Boolean);

/* Notes that sync needs. */
// The version of each book's progress that this device last saw in the cloud.
export const getSeen = id => read(`seen:${id}`) || 0;
export const setSeen = (id, time) => write(`seen:${id}`, time);
// Books removed here that the cloud hasn't been told about yet.
export const removals = () => keysWith('removed:').map(k => ({ id: k.slice(8), at: read(k) }));
export const noteRemoval = id => write(`removed:${id}`, Date.now());
export const clearRemoval = id => localStorage.removeItem(`removed:${id}`);
export const getOpened = id => read(`opened:${id}`) || 0;
export const noteOpened = id => write(`opened:${id}`, Date.now());
export const getAccount = () => read('account');
export const setAccount = name => write('account', name);

/** Clears one person's library from this device. Text and theme settings stay. */
export async function wipe() {
  await run(['books', 'files'], 'readwrite', tx => { tx.objectStore('books').clear(); tx.objectStore('files').clear(); });
  for (const key of ['progress:', 'seen:', 'removed:', 'opened:'].flatMap(keysWith)) localStorage.removeItem(key);
  localStorage.removeItem('account');
  localStorage.removeItem('open-book');
}

// Which book to reopen if iOS closed the app in the background.
export const getOpenBook = () => read('open-book');
export const setOpenBook = id => write('open-book', id);

/** Finds where a saved place falls in a book, even if a newer EPUB has added or renamed chapters. */
export function locate(book, progress) {
  const { spine } = book;
  const samePath = spine.findIndex(s => s.path === progress.path);
  if (samePath >= 0 && spine[samePath].title === progress.chapter) return samePath;
  const sameTitle = progress.chapter ? spine.filter(s => s.title === progress.chapter) : [];
  if (sameTitle.length === 1) return spine.indexOf(sameTitle[0]);
  if (samePath >= 0) return samePath;
  return Math.max(0, Math.min(progress.index || 0, spine.length - 1));
}

export const sameWork = (a, b) => {
  const key = x => `${x.title}|${x.author}`.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  return key(a) === key(b);
};

const isText = v => typeof v === 'string';
const isNumber = v => typeof v === 'number' && Number.isFinite(v);
export function validProgress(p) {
  return p && isText(p.id) && isText(p.title) && isText(p.author) && isText(p.path) && isText(p.chapter)
    && isNumber(p.index) && isNumber(p.percent) && isNumber(p.updatedAt) && isNumber(p.ratio)
    && (p.anchor === null || (isNumber(p.anchor?.i) && isNumber(p.anchor?.f)));
}

/** A book's id comes from its contents, so the same file always gets the same id. */
export async function idFor(buffer) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', buffer));
  return [...digest.subarray(0, 16)].map(b => b.toString(16).padStart(2, '0')).join('');
}
