import { buildChapter } from './chapter.js';
import { openZip } from './epub.js';
import * as store from './store.js';
import { download, pushPlace } from './sync.js';
import { $, toast } from './ui.js';

const scroller = $('scroller');
const content = $('content');
let current = null; // { book, zip, css, index, release, anchor, ratio }
let loading = 0;    // Goes up with each chapter load, so a slow one can't overwrite a newer one.
let returnTo = null;
let saveTimer;
let settled = 0;         // Where the app itself last put the page, to tell your scrolling from its own.

/* Position. A place is a paragraph plus how far through it you are,
   so it survives changes of text size, margins and screen rotation. */

const LEAF = 'p,h1,h2,h3,h4,h5,h6,li,pre,tr,hr,img,div,dt,dd';
const blocks = () => [...content.querySelectorAll(LEAF)].filter(el => !el.querySelector(LEAF));
// The reading line sits just under the top bar.
const line = () => scroller.getBoundingClientRect().top + parseFloat(getComputedStyle(scroller).paddingTop);

function measure() {
  const top = line();
  const list = blocks();
  const i = list.findIndex(el => { const box = el.getBoundingClientRect(); return box.height && box.bottom > top; });
  const box = list[i]?.getBoundingClientRect();
  current.anchor = box ? { i, f: Math.max(0, (top - box.top) / box.height) } : null;
  const room = scroller.scrollHeight - scroller.clientHeight;
  current.ratio = room > 1 ? Math.min(1, Math.max(0, scroller.scrollTop / room)) : 1;
}

function moveTo({ anchor, ratio }) {
  const el = anchor && blocks()[anchor.i];
  if (scroller.scrollHeight && ratio === 0) scroller.scrollTop = 0;
  else if (el) {
    const box = el.getBoundingClientRect();
    scroller.scrollTop += box.top + anchor.f * box.height - line();
  } else scroller.scrollTop = (ratio || 0) * (scroller.scrollHeight - scroller.clientHeight);
}

function save() {
  clearTimeout(saveTimer);
  if (!current || current.index === null) return;
  measure();
  showWhere();
  // Only a place you moved to counts as new. Otherwise just opening a book here could
  // overwrite the place you reached on another device.
  if (!current.moved) return;
  current.moved = false;
  const { book, index, anchor, ratio } = current;
  try {
    store.setProgress({
      id: book.id, title: book.title, author: book.author,
      index, path: book.spine[index].path, chapter: book.spine[index].title,
      anchor, ratio, percent: (index + ratio) / book.spine.length, updatedAt: Date.now(),
    });
  } catch {
    toast("Your place couldn't be saved because this device is out of storage.");
  }
  pushPlace(book.id);
}

function showWhere() {
  const { book, index, ratio } = current;
  const percent = Math.round(((index + ratio) / book.spine.length) * 100);
  $('where').textContent = `${index + 1} of ${book.spine.length} · ${percent}%`;
}

/* Chapters */

async function imagesReady() {
  const waits = [...content.querySelectorAll('img')].map(img => img.decode().catch(() => {}));
  await Promise.race([Promise.all(waits), new Promise(done => setTimeout(done, 2500))]);
}

/** Opens a chapter at `place` ({anchor, ratio}), at `frag` (an id inside it), or at the top.
    `restoring` means this is the place already saved, not a new one. */
async function showChapter(index, { place, frag, restoring = false } = {}) {
  const book = current;
  const ticket = ++loading;
  clearTimeout(saveTimer);
  const spine = book.book.spine;
  let built;
  try {
    built = buildChapter(book.zip, spine[index].path, book.css);
  } catch (err) {
    console.error(err);
    const note = document.createElement('p');
    note.textContent = "This chapter is damaged and can't be shown. You can still move to another chapter.";
    built = { content: note, release() {} };
  }
  book.release?.();
  book.release = built.release;
  // Unset until the place is restored, so nothing saves a half-loaded position.
  book.index = null;
  content.replaceChildren(built.content);
  addHeading(spine[index]);
  scroller.scrollTop = 0;

  $('bar-title').textContent = spine[index].title || book.book.title;
  $('prev').disabled = $('prev-big').disabled = index === 0;
  $('next').disabled = index === spine.length - 1;
  $('next-big').hidden = index === spine.length - 1;
  $('end-note').hidden = index !== spine.length - 1;

  if (place || frag) await imagesReady();
  if (ticket !== loading || current !== book) return;
  if (frag) {
    const target = document.getElementById(`c-${frag}`);
    if (target) scroller.scrollTop += target.getBoundingClientRect().top - line();
  } else if (place) moveTo(place);
  settled = scroller.scrollTop;
  book.index = index;
  book.moved = !restoring;
  save();
}

/** Some webnovel files leave the chapter name out of the text, so add it from the contents list. */
function addHeading({ title, continued }) {
  if (!title || continued || /^Section \d+$/.test(title) || content.querySelector('h1,h2,h3,h4,h5,h6')) return;
  const start = content.textContent.trim().replace(/\s+/g, ' ').slice(0, 300).toLowerCase();
  if (!start || start.includes(title.toLowerCase())) return;
  const heading = document.createElement('h2');
  heading.textContent = title;
  heading.dataset.added = '';
  content.prepend(heading);
}

function step(by) {
  if (!current || current.index === null) return;
  const index = current.index + by;
  if (index < 0 || index >= current.book.spine.length) return;
  clearReturn();
  showChapter(index);
  scroller.focus({ preventScroll: true });
}

function clearReturn() {
  returnTo = null;
  $('return-link').hidden = true;
}

function followLink(link) {
  const { spine } = current.book;
  const index = spine.findIndex(s => s.path.toLowerCase() === link.dataset.path.toLowerCase());
  if (index < 0) { toast("That link points to a page this book doesn't include."); return; }
  save();
  returnTo ??= { index: current.index, place: { anchor: current.anchor, ratio: current.ratio } };
  $('return-link').hidden = false;
  showChapter(index, { frag: link.dataset.frag });
}

/* Contents list */

function currentTocEntry() {
  const { toc } = current.book;
  let found = -1;
  toc.forEach((entry, i) => {
    if (entry.index > current.index) return;
    if (entry.index === current.index && entry.frag) {
      const target = document.getElementById(`c-${entry.frag}`);
      if (target && target.getBoundingClientRect().top > line() + 4) return;
    }
    if (found < 0 || entry.index >= toc[found].index) found = i;
  });
  return found;
}

function openToc() {
  if (current.index === null) return;
  const now = currentTocEntry();
  $('toc-filter').value = '';
  $('toc-list').replaceChildren(...current.book.toc.map((entry, i) => {
    const button = document.createElement('button');
    button.textContent = entry.label;
    button.style.setProperty('--d', Math.min(entry.depth, 3));
    if (i === now) button.setAttribute('aria-current', 'true');
    button.onclick = () => {
      $('toc').close();
      clearReturn();
      showChapter(entry.index, { frag: entry.frag });
    };
    const item = document.createElement('li');
    item.append(button);
    return item;
  }));
  $('toc').showModal();
  // Without this, iOS opens the keyboard over the list straight away.
  const active = $('toc-list').querySelector('[aria-current]');
  (active || $('toc').querySelector('[data-close]')).focus({ preventScroll: true });
  active?.scrollIntoView({ block: 'center' });
}

function filterToc() {
  const query = $('toc-filter').value.trim().toLowerCase();
  $('toc-list').querySelector('.none')?.remove();
  let shown = 0;
  for (const item of $('toc-list').children) {
    item.hidden = !item.textContent.toLowerCase().includes(query);
    if (!item.hidden) shown++;
  }
  if (!shown) {
    const none = document.createElement('li');
    none.className = 'none';
    none.textContent = 'No chapters match that.';
    $('toc-list').append(none);
  }
}

/* Appearance */

function applyLook() {
  const { style } = document.documentElement;
  style.setProperty('--size', `${store.settings.size}px`);
  style.setProperty('--spacing', store.settings.spacing);
  style.setProperty('--margin', `${store.settings.margin}px`);
  style.setProperty('--font', store.settings.font === 'sans' ? 'var(--ui)' : 'var(--serif)');
  window.applyTheme(store.settings.theme);
  $('size-out').textContent = `${store.settings.size}`;
  $('smaller').disabled = store.settings.size <= 13;
  $('larger').disabled = store.settings.size >= 34;
  for (const group of document.querySelectorAll('[data-setting]')) {
    for (const button of group.children) button.setAttribute('aria-pressed', button.value === store.settings[group.dataset.setting]);
  }
}

function changeLook(key, value) {
  const ready = current && current.index !== null;
  if (ready) save();
  store.settings[key] = value;
  store.saveSettings();
  applyLook();
  if (ready) hold(current);
}

/** Moves back to a known place after the layout shifts, without counting it as scrolling. */
function hold(place) {
  moveTo(place);
  settled = scroller.scrollTop;
}

/* Opening and closing */

export const openBookId = () => current?.book.id ?? null;

/** Offers to jump to a newer place reached on another device. */
export function offerPlace(theirs) {
  if (!current || current.index === null || current.book.id !== theirs.id) return;
  const index = store.locate(current.book, theirs);
  if (index === current.index && Math.abs(theirs.ratio - current.ratio) < 0.02) return;
  toast(`On another device you were at ${theirs.chapter || `part ${index + 1}`}.`, {
    label: 'Go there', seconds: 15,
    run: () => { if (openBookId() === theirs.id) { clearReturn(); showChapter(index, { place: theirs }); } },
  });
}

export async function openReader(book) {
  const file = await store.getFile(book.id) || await download(book.id);
  store.noteOpened(book.id);
  const progress = store.getProgress(book.id);
  current = { book, zip: openZip(file), css: new Map(), index: null };
  clearReturn();
  store.setOpenBook(book.id);
  $('library').hidden = true;
  $('reader').hidden = false;
  $('reader').classList.add('bars');
  scroller.focus({ preventScroll: true });
  await showChapter(progress ? store.locate(book, progress) : 0, { place: progress, restoring: Boolean(progress) });
}

export function closeReader() {
  if (!current) return;
  save();
  pushPlace(current.book.id, true);
  loading++;
  current.release?.();
  current = null;
  store.setOpenBook(null);
  content.replaceChildren();
  for (const id of ['toc', 'look']) $(id).close();
  $('reader').hidden = true;
  $('library').hidden = false;
}

export function setupReader() {
  applyLook();
  $('close-book').onclick = () => history.back();
  $('prev').onclick = $('prev-big').onclick = () => step(-1);
  $('next').onclick = $('next-big').onclick = () => step(1);
  $('open-toc').onclick = openToc;
  $('toc-filter').oninput = filterToc;
  $('open-look').onclick = () => $('look').showModal();
  $('smaller').onclick = () => changeLook('size', store.settings.size - 1);
  $('larger').onclick = () => changeLook('size', store.settings.size + 1);
  for (const group of document.querySelectorAll('[data-setting]')) {
    group.onclick = e => e.target.value && changeLook(group.dataset.setting, e.target.value);
  }
  $('return-link').onclick = () => {
    const { index, place } = returnTo;
    clearReturn();
    showChapter(index, { place });
  };

  content.addEventListener('click', event => {
    const link = event.target.closest('a[data-path]');
    if (!link) return;
    event.preventDefault();
    followLink(link);
  });
  // A tap on the page shows or hides the bars, unless it hit a control or selected text.
  scroller.addEventListener('click', event => {
    if (event.target.closest('a,button') || !getSelection().isCollapsed) return;
    $('reader').classList.toggle('bars');
  });

  let lastTop = 0;
  scroller.addEventListener('scroll', () => {
    const down = scroller.scrollTop - lastTop;
    lastTop = scroller.scrollTop;
    if (!current || current.index === null || Math.abs(lastTop - settled) < 2) return;
    settled = -10;
    current.moved = true;
    if (down > 6) $('reader').classList.remove('bars');
    clearTimeout(saveTimer);
    saveTimer = setTimeout(save, 250);
  }, { passive: true });

  let width = 0;
  new ResizeObserver(() => {
    const changed = width && scroller.clientWidth && scroller.clientWidth !== width;
    width = scroller.clientWidth || width;
    if (changed && current && current.index !== null) hold(current);
  }).observe(scroller);

  const leaving = () => { save(); if (current) pushPlace(current.book.id, true); };
  document.addEventListener('visibilitychange', () => { if (document.hidden) leaving(); });
  addEventListener('pagehide', leaving);
  document.addEventListener('keydown', event => {
    if (!current || document.querySelector('dialog[open]')) return;
    if (event.key === 'ArrowLeft') step(-1);
    if (event.key === 'ArrowRight') step(1);
  });
}
