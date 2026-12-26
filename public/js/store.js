// Books live in IndexedDB. Progress and settings live in localStorage, because its writes
// finish immediately, even when iOS is about to suspend the app.

let dbPromise;
function db() {
  dbPromise ??= new Promise((resolve, reject) => {
    const req = indexedDB.open('light-novel-reader', 2);
    req.onupgradeneeded = ({ oldVersion }) => {
      if (oldVersion < 1) {
        req.result.createObjectStore('books', { keyPath: 'id' });
        req.result.createObjectStore('files');
      }
      // Fills the light copies from the books already here, one at a time.
      const light = req.result.createObjectStore('shelf', { keyPath: 'id' });
      req.transaction.objectStore('books').openCursor().onsuccess = ({ target: { result: cursor } }) => {
        if (!cursor) return;
        light.put(lightCopy(cursor.value));
        cursor.continue();
      };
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

/* The library screen works from light copies, without the chapter lists. Those can hold thousands of
   entries per book, which made starting the app slow. The copies are saved in "shelf" and kept in
   memory, so sorting, filtering and holding never wait for storage. */
let shelf = null; // Promise of a Map: id -> light copy
let files = null; // Promise of a Set: ids of the books whose EPUB is on this device

const lightCopy = ({ id, title, author, addedAt, size, cover, spine }) => ({ id, title, author, addedAt, size, cover, chapters: spine.length });
const forget = () => { shelf = files = null; };

// Another open tab may change the library too.
const tabs = 'BroadcastChannel' in globalThis ? new BroadcastChannel('library') : null;
if (tabs) tabs.onmessage = forget;

/** Saves to the database, then makes the same change to the copies in memory. */
async function change(work, update) {
  try {
    await run(['books', 'files', 'shelf'], 'readwrite', work);
    if (shelf || files) update(await shelf ?? new Map(), await files ?? new Set());
  } catch (err) {
    forget();
    throw err;
  } finally {
    tabs?.postMessage('changed');
  }
}

/** Every book, as light copies. Use getBook for the chapters. */
export async function listBooks() {
  shelf ??= run(['shelf'], 'readonly', tx => tx.objectStore('shelf').getAll())
    .then(books => new Map(books.map(b => [b.id, b])));
  try { return [...(await shelf).values()]; } catch (err) { forget(); throw err; }
}
export const getBook = id => run(['books'], 'readonly', tx => tx.objectStore('books').get(id));

/** The ids of the books that have their EPUB on this device, not just in the cloud. */
export async function listFiles() {
  files ??= run(['files'], 'readonly', tx => tx.objectStore('files').getAllKeys()).then(ids => new Set(ids));
  try { return new Set(await files); } catch (err) { forget(); throw err; }
}
export const getFile = id => run(['files'], 'readonly', tx => tx.objectStore('files').get(id));
export const saveFile = (id, buffer) => change(tx => { tx.objectStore('files').put(buffer, id); }, (_, has) => has.add(id));
export const dropFile = id => change(tx => { tx.objectStore('files').delete(id); }, (_, has) => has.delete(id));

/** Saves a book and, in the same step, removes the older copy it replaces. */
export const saveBook = (book, buffer, replacesId) => change(tx => {
  if (replacesId) {
    tx.objectStore('books').delete(replacesId);
    tx.objectStore('shelf').delete(replacesId);
    tx.objectStore('files').delete(replacesId);
  }
  if (buffer) tx.objectStore('files').put(buffer, book.id);
  tx.objectStore('books').put(book);
  tx.objectStore('shelf').put(lightCopy(book));
}, (books, has) => {
  books.delete(replacesId);
  has.delete(replacesId);
  books.set(book.id, lightCopy(book));
  if (buffer) has.add(book.id);
});

export const deleteBook = id => change(tx => {
  tx.objectStore('books').delete(id);
  tx.objectStore('shelf').delete(id);
  tx.objectStore('files').delete(id);
}, (books, has) => { books.delete(id); has.delete(id); });

export function read(key) {
  try { return JSON.parse(localStorage.getItem(key)); } catch { return null; }
}
export const write = (key, value) => localStorage.setItem(key, JSON.stringify(value));

const defaults = { theme: 'auto', size: 19, font: 'serif', spacing: '1.65', margin: '22', continuous: true, awake: true, sort: 'recent', filter: 'all' };
export const settings = { ...defaults, ...read('settings') };
export function saveSettings() { write('settings', settings); }

export const getProgress = id => read(`progress:${id}`);
export const setProgress = entry => write(`progress:${entry.id}`, entry);
const keysWith = prefix => Object.keys(localStorage).filter(k => k.startsWith(prefix));
export const valuesOf = prefix => keysWith(prefix).map(read).filter(Boolean);
export const removeKeys = prefix => keysWith(prefix).forEach(key => localStorage.removeItem(key));
export const allProgress = () => valuesOf('progress:');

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
  await change(tx => { for (const name of ['books', 'files', 'shelf']) tx.objectStore(name).clear(); }, (books, has) => { books.clear(); has.clear(); });
  ['progress:', 'seen:', 'removed:', 'opened:', 'stats:', 'stats-elsewhere:'].forEach(removeKeys);
  // A new name, so this device's next statistics don't replace the ones already in the cloud.
  localStorage.removeItem('device');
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

/** The same for every EPUB of one novel, however many chapters each has. */
export const workKey = x => `${x.title}|${x.author}`.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').slice(0, 300);
export const sameWork = (a, b) => workKey(a) === workKey(b);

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
