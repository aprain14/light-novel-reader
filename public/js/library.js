import { EpubError, readBook } from './epub.js';
import * as stats from './stats.js';
import * as store from './store.js';
import * as cloud from './sync.js';
import { $, ask, giveFile, setupPicker, toast } from './ui.js';

let onOpen;

/* Sorting and filtering */

const statusOf = book => stats.statusOf(book, store.getProgress(book.id));
const byName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
/** Looks everything up once per book, so sorting doesn't have to. */
function view(book, onDevice) {
  const progress = store.getProgress(book.id);
  return {
    book, progress, onDevice,
    status: stats.statusOf(book, progress),
    used: Math.max(book.addedAt, store.getOpened(book.id), progress?.updatedAt || 0),
    percent: progress?.percent ?? -1, // Not started goes below 0%.
  };
}
const byTitle = (a, b) => byName(a.book.title, b.book.title);
const ORDER = {
  recent: (a, b) => b.used - a.used,
  added: (a, b) => b.book.addedAt - a.book.addedAt,
  title: byTitle,
  author: (a, b) => byName(a.book.author, b.book.author) || byTitle(a, b),
  progress: (a, b) => b.percent - a.percent || byTitle(a, b),
};
const NONE = {
  reading: "You're not in the middle of any books.",
  new: "You've started every book in your library.",
  hold: 'No books on hold. To put one on hold, open its three-dots menu.',
  finished: "You haven't finished any books yet.",
};

const showChoice = {}; // Filled in by setupLibrary.
function arrange(key, value) {
  store.settings[key] = value;
  store.saveSettings();
  showChoice[key](value);
  showLibrary();
}

export async function showLibrary() {
  let books, onDevice;
  try {
    [books, onDevice] = await Promise.all([store.listBooks(), store.listFiles()]);
  } catch {
    status("Your library couldn't be opened. Close the app completely and open it again.");
    return;
  }
  const { filter, sort } = store.settings;
  const shown = books.map(b => view(b, onDevice.has(b.id)))
    .filter(v => filter === 'all' || v.status === filter).sort(ORDER[sort] || ORDER.recent);
  dropCards(books);
  $('empty').hidden = books.length > 0;
  $('arrange').hidden = !books.length;
  $('no-matches').hidden = !books.length || shown.length > 0;
  $('no-matches').firstElementChild.textContent = NONE[filter] || '';
  $('books').replaceChildren(...shown.map(card));
}

/* Cards are kept and moved around. Only a card whose details changed is made again. */

const cards = new Map(); // id -> { item, looks, picture }

function dropCards(books) {
  const ids = new Set(books.map(b => b.id));
  for (const [id, { picture }] of cards) {
    if (ids.has(id)) continue;
    if (picture) URL.revokeObjectURL(picture.src);
    cards.delete(id);
  }
}

function card(details) {
  const { book, progress, onDevice, status: state } = details;
  const place = (state === 'hold' ? 'On hold · ' : '') + (progress?.chapter || book.author || 'Not started');
  const percent = progress ? `${Math.round(progress.percent * 100)}%` : '';
  const looks = JSON.stringify([book.title, place, percent, onDevice]);
  const old = cards.get(book.id);
  if (old?.looks === looks) return old.item;
  const picture = old?.picture || coverPicture(book);
  const item = makeCard(book, { place, percent, onDevice, picture });
  cards.set(book.id, { item, looks, picture });
  return item;
}

function coverPicture(book) {
  if (!book.cover) return null;
  const img = document.createElement('img');
  img.alt = '';
  img.src = URL.createObjectURL(new Blob([book.cover], { type: 'image/jpeg' }));
  return img;
}

function makeCard(book, { place, percent, onDevice, picture }) {
  const el = (tag, className, content) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content) node.append(content);
    return node;
  };
  const cover = el('span', 'cover');
  cover.append(picture || el('span', 'plain', book.title));
  if (percent) cover.append(el('span', 'ribbon', percent));
  if (!onDevice) {
    const away = el('span', 'away');
    away.innerHTML = '<svg viewBox="0 0 24 24" role="img" aria-label="Downloads when opened"><path d="M7 18a4.5 4.5 0 0 1-.6-9A6 6 0 0 1 18 9.5a4 4 0 0 1 0 8.5M12 12v8m0 0l-3-3m3 3l3-3"/></svg>';
    cover.append(away);
  }

  const meta = el('span', 'meta');
  meta.append(el('b', '', book.title), el('span', '', place));
  const open = el('button', 'open');
  open.append(cover, meta);
  open.onclick = () => onOpen(book);

  const more = el('button', 'icon-btn more');
  more.setAttribute('aria-label', `Options for ${book.title}`);
  more.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
  more.onclick = () => menu(book);

  const item = el('li', 'book');
  item.append(open, more);
  return item;
}

// Books added from now on record their size. Older ones are measured the first time you look.
const sizes = new Map();
async function sizeOf(book) {
  if (book.size) return book.size;
  if (!sizes.has(book.id)) {
    // Asking the cloud is lighter than reading a whole book from the phone's storage.
    const known = store.getAccount() && await cloud.cloudSize(book.id).catch(() => 0);
    const size = known || (await store.getFile(book.id))?.byteLength;
    if (!size) throw new Error('Size unknown');
    sizes.set(book.id, size);
  }
  return sizes.get(book.id);
}
const readable = bytes => (bytes < 999_500 ? `${Math.max(1, Math.round(bytes / 1000))} KB` : `${(bytes / 1e6).toFixed(1)} MB`);

function duration(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return seconds ? 'Under a minute' : 'None yet';
  if (minutes < 60) return `${minutes} min`;
  return `${Math.floor(minutes / 60).toLocaleString()} h${minutes % 60 ? ` ${minutes % 60} min` : ''}`;
}

function factsAbout(book) {
  const progress = store.getProgress(book.id);
  // Counts the chapters before your place, plus this one once you reach its end.
  const chapters = progress ? Math.min(progress.index, book.chapters - 1) + (progress.ratio >= 0.98 ? 1 : 0) : 0;
  return [
    ['Chapters read', `${chapters.toLocaleString()} of ${book.chapters.toLocaleString()}`],
    ['Time read', duration(stats.secondsRead(book))],
  ];
}

let menuFor = null;
async function menu(book) {
  const describe = size => [book.author, size].filter(Boolean).join('\n');
  menuFor = book.id;
  const onHold = statusOf(book) === 'hold';
  sizeOf(book).then(readable, () => 'File size unavailable right now').then(size => {
    if (menuFor === book.id) $('ask-body').textContent = describe(size);
  });
  const choice = await ask(book.title, describe('Checking file size…'), [
    onHold ? { label: 'Take off hold', value: 'resume' } : { label: 'Put on hold', value: 'hold' },
    { label: 'Save a copy of the EPUB', value: 'copy' },
    { label: 'Remove from library', value: 'remove' },
    { label: 'Cancel', value: null },
  ], factsAbout(book));
  menuFor = null; // The next question reuses the same sheet.
  if (choice === 'hold' || choice === 'resume') {
    stats.setHold(book, choice === 'hold');
    await showLibrary();
    cloud.sync();
  }
  if (choice === 'copy') await saveCopy(book);
  if (choice === 'remove') await remove(book);
}

async function saveCopy(book) {
  try {
    const buffer = await store.getFile(book.id) || await cloud.download(book.id);
    const name = book.title.replace(/[\\/:*?"<>|]/g, '').trim().slice(0, 100) || 'book';
    await giveFile(new File([buffer], `${name}.epub`, { type: 'application/epub+zip' }));
  } catch {
    toast("That book couldn't be downloaded. Check your connection and try again.");
  }
}

async function remove(book) {
  const everywhere = store.getAccount() ? 'from this device and from your cloud library' : 'from this device';
  const choice = await ask('Remove this book?',
    `“${book.title}” will be removed ${everywhere}. Your place is kept in case you add it again.`,
    [{ label: 'Remove book', value: 'remove', primary: true }, { label: 'Cancel', value: null }]);
  if (choice !== 'remove') return;
  await store.deleteBook(book.id);
  if (store.getAccount()) store.noteRemoval(book.id);
  await showLibrary();
  cloud.sync();
}

export function status(message) {
  $('import-status').textContent = message;
  $('import-status').hidden = !message;
}

async function thumbnail(blob) {
  if (!blob) return null;
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    const scale = Math.min(1, 480 / (img.naturalWidth || 480));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round((img.naturalWidth || 480) * scale));
    canvas.height = Math.max(1, Math.round((img.naturalHeight || 720) * scale));
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const jpeg = await new Promise(done => canvas.toBlob(done, 'image/jpeg', 0.82));
    return jpeg && await jpeg.arrayBuffer();
  } catch {
    return null; // The library shows the title instead.
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function importOne(file, books) {
  const buffer = await file.arrayBuffer();
  const id = await store.idFor(buffer);
  if (books.some(b => b.id === id)) return 'duplicate';

  const { cover, ...details } = readBook(buffer);
  const book = { id, ...details, cover: await thumbnail(cover), addedAt: Date.now(), size: buffer.byteLength };

  const existing = books.find(b => store.sameWork(b, book));
  let replaces = null;
  if (existing) {
    const choice = await ask('Update this book?',
      `“${book.title}” is already in your library with ${existing.chapters} sections. This file has ${book.spine.length}. Updating keeps your place.`,
      [{ label: 'Update it', value: 'update', primary: true }, { label: 'Keep both', value: 'both' }, { label: 'Skip this file', value: null }]);
    if (!choice) return 'skipped';
    if (choice === 'update') replaces = existing.id;
  }

  await store.saveBook(book, buffer, replaces);
  store.clearRemoval(id);
  if (replaces && store.getAccount()) store.noteRemoval(replaces);
  // Carry over the place from the copy being replaced, or from a restored progress file.
  const own = store.getProgress(id);
  const earlier = replaces ? store.getProgress(replaces)
    : !own && !existing && store.allProgress().filter(p => store.sameWork(p, book)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (earlier) {
    const index = store.locate(book, earlier);
    store.setProgress({ ...earlier, id, index, path: book.spine[index].path, chapter: book.spine[index].title,
      percent: (index + earlier.ratio) / book.spine.length });
  }
  if (replaces) books.splice(books.indexOf(existing), 1);
  books.push({ ...book, chapters: book.spine.length });
  return replaces ? 'updated' : 'added';
}

async function importFiles(files) {
  const counts = { added: 0, updated: 0, duplicate: 0, skipped: 0 };
  const problems = [];
  $('add-books').disabled = $('add-first').disabled = true;
  try {
    const books = await store.listBooks();
    for (const [i, file] of files.entries()) {
      status(files.length > 1 ? `Adding ${i + 1} of ${files.length}…` : 'Adding your book…');
      try {
        counts[await importOne(file, books)]++;
      } catch (err) {
        console.error(err);
        const why = err instanceof EpubError ? err.message
          : err?.name === 'QuotaExceededError' ? "There isn't enough storage left on this device."
          : "It couldn't be read or saved. Try adding it again.";
        problems.push(`${file.name}: ${why}`);
      }
    }
  } catch {
    problems.push("Your library couldn't be opened. Close the app completely and open it again.");
  }
  $('add-books').disabled = $('add-first').disabled = false;
  status(problems.join('\n'));
  const done = [
    counts.added && `${counts.added} added`,
    counts.updated && `${counts.updated} updated`,
    counts.duplicate && `${counts.duplicate} already in your library`,
  ].filter(Boolean).join(', ');
  if (done) toast(done);
  // Otherwise a new book could be hidden by the filter you left on.
  if (counts.added && store.settings.filter !== 'all') arrange('filter', 'all');
  if (counts.added || counts.updated) navigator.storage?.persist?.().catch(() => {});
  await showLibrary();
  cloud.sync();
}

async function exportProgress() {
  // Built without waiting on anything first: iOS only allows sharing straight after a tap.
  const data = { app: 'light-novel-reader', version: 1, savedAt: new Date().toISOString(), progress: store.allProgress(), stats: stats.exportStats() };
  if (!data.progress.length) { $('data-status').textContent = "There's no reading progress to save yet."; return; }
  const now = new Date();
  const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map(n => String(n).padStart(2, '0')).join('-');
  const file = new File([JSON.stringify(data, null, 2)], `reading-progress-${day}.json`, { type: 'application/json' });
  $('data-status').textContent = '';
  giveFile(file);
}

async function restoreProgress(file) {
  let entries, times;
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'light-novel-reader') throw new Error('Not a progress file');
    entries = data.progress.filter(store.validProgress);
    times = Array.isArray(data.stats) ? data.stats : []; // Older files don't have them.
  } catch {
    $('data-status').textContent = "That isn't a progress file from this app.";
    return;
  }
  const books = await store.listBooks();
  stats.restoreStats(times);
  let restored = 0, newer = 0;
  for (const entry of entries) {
    const book = books.find(b => b.id === entry.id) || books.find(b => store.sameWork(b, entry));
    const id = book?.id || entry.id;
    if ((store.getProgress(id)?.updatedAt || 0) >= entry.updatedAt) { newer++; continue; }
    store.setProgress({ ...entry, id });
    restored++;
  }
  $('data-status').textContent = `Restored ${restored} ${restored === 1 ? 'book' : 'books'}.`
    + (newer ? ` ${newer} already had the same or newer progress here.` : '')
    + ' Books you add later will pick up their saved place.';
  await showLibrary();
  cloud.sync();
}

async function showUsage() {
  $('usage').textContent = '';
  const { usage } = await navigator.storage?.estimate?.() || {};
  if (usage) $('usage').textContent = `Using about ${(usage / 1e6).toFixed(usage < 1e7 ? 1 : 0)} MB on this device.`;
}

/* Account and sync */

export function showAccount() {
  const { status, detail, tooBig } = cloud.state;
  const known = Boolean(store.getAccount());
  const signedIn = known && !['signed-out', 'not-set-up'].includes(status);

  const notice = {
    'signed-out': known ? 'You were signed out, so new books and progress are only on this device.' : 'Sign in to keep your books and progress in your private cloud library.',
    'not-set-up': "Cloud storage isn't set up yet. Add the READER_PASSWORD secret in Cloudflare, with at least 10 characters.",
  }[status];
  // Leave the notice as it was while checking, so it doesn't flicker.
  if (status !== 'syncing') {
    $('account-notice').hidden = !notice;
    $('account-notice').firstElementChild.textContent = notice || '';
    $('sign-in-notice').hidden = status !== 'signed-out';
  }

  $('where-kept').textContent = signedIn
    ? 'Your books and progress are in your private cloud library. The books you opened most recently are also on this device, so you can read them offline.'
    : 'Your books and progress are only on this device. Deleting the app can erase them.';
  const stuck = tooBig.length ? ` Over the 100 MB upload limit, so only on this device: ${tooBig.join(', ')}.` : '';
  $('sync-status').textContent = ({
    syncing: detail || 'Syncing…',
    done: 'Everything is synced.',
    offline: "You're offline. Changes will sync when you're back online.",
    error: "Sync isn't working right now. Your changes are safe on this device.",
  }[status] || '') + (status === 'done' && stuck ? stuck : '');
  $('sync-now').hidden = $('sign-out').hidden = !signedIn;
  $('sync-now').disabled = status === 'syncing';
  $('sign-in').hidden = signedIn || status === 'not-set-up';
}

function openLogin() {
  $('data').close();
  $('login-error').textContent = '';
  $('password').value = '';
  $('login').showModal();
  $('password').focus();
}

async function submitLogin(event) {
  event.preventDefault();
  $('login-go').disabled = true;
  $('login-error').textContent = '';
  const problem = await cloud.signIn($('password').value, async () => await ask('Replace the library on this device?',
    "This device holds someone else's library. Anything they haven't synced will be lost.",
    [{ label: 'Replace it', value: true, primary: true }, { label: 'Cancel', value: null }]));
  $('login-go').disabled = false;
  if (problem) { $('login-error').textContent = problem; return; }
  $('login').close();
}

async function signOut() {
  $('sign-out').disabled = true;
  await cloud.sync();
  const synced = cloud.state.status === 'done' && !cloud.state.tooBig.length;
  $('sign-out').disabled = false;
  const go = await ask('Sign out?', synced
    ? 'Your books and progress will be removed from this device. They stay in your cloud library.'
    : "Some books or progress haven't been backed up. Signing out removes them from this device for good.",
  [{ label: synced ? 'Sign out' : 'Sign out and lose them', value: true, primary: synced }, { label: 'Cancel', value: null }]);
  if (!go) return;
  if (await cloud.signOut()) $('data').close();
  else $('data-status').textContent = 'Signing out needs a connection. Try again when you are online.';
}

export function setupLibrary(open) {
  onOpen = open;
  const pick = input => { input.value = ''; input.click(); };
  $('add-books').onclick = $('add-first').onclick = () => pick($('epub-input'));
  $('epub-input').onchange = e => e.target.files.length && importFiles([...e.target.files]);
  for (const key of ['filter', 'sort']) {
    showChoice[key] = setupPicker(key, value => arrange(key, value));
    showChoice[key](store.settings[key]);
  }
  $('show-all').onclick = () => arrange('filter', 'all');
  $('open-data').onclick = () => { $('data-status').textContent = ''; $('data').showModal(); showUsage(); };
  $('sign-in').onclick = $('sign-in-notice').onclick = openLogin;
  $('login-form').onsubmit = submitLogin;
  $('sync-now').onclick = () => cloud.sync();
  $('sign-out').onclick = signOut;
  $('export').onclick = exportProgress;
  $('library').addEventListener('scroll', () => $('fade').classList.toggle('on', $('library').scrollTop > 8), { passive: true });
  $('restore').onclick = () => pick($('progress-input'));
  $('progress-input').onchange = e => e.target.files[0] && restoreProgress(e.target.files[0]);

  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const installed = navigator.standalone || matchMedia('(display-mode: standalone)').matches;
  $('install-hint').hidden = !ios || installed;
}
