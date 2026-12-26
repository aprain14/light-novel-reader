import { buildChapter } from './chapter.js';
import { openZip } from './epub.js';
import { closeMarks, drawMarks, findMark, listMarks, openMarks, prepareSection, setMarking, setupMarks } from './marks.js';
import * as stats from './stats.js';
import * as store from './store.js';
import { download, pushPlace } from './sync.js';
import { $, toast } from './ui.js';
import { keepAwake, letSleep } from './awake.js';

const scroller = $('scroller');
const content = $('content');
// { book, zip, css, sections, index, anchor, ratio, moved }
// `sections` are the chapters on the page, in order: [{ index, el, release }].
// `index` is the chapter you're reading, or null while one is loading.
let current = null;
let loading = 0;    // Goes up with each chapter load, so a slow one can't overwrite a newer one.
let returnTo = null;
let saveTimer;
let settled = 0;         // Where the app itself last put the page, to tell your scrolling from its own.

/* Position. A place is a paragraph plus how far through it you are,
   so it survives changes of text size, margins and screen rotation. */

const LEAF = 'p,h1,h2,h3,h4,h5,h6,li,pre,tr,hr,img,div,dt,dd';
const reading = () => current.sections.find(s => s.index === current.index)?.el;
const blocks = () => [...reading().querySelectorAll(LEAF)].filter(el => !el.querySelector(LEAF));
// The reading line sits just under the top bar.
const line = () => scroller.getBoundingClientRect().top + parseFloat(getComputedStyle(scroller).paddingTop);

function measure() {
  const top = line();
  const list = blocks();
  const i = list.findIndex(el => { const box = el.getBoundingClientRect(); return box.height && box.bottom > top; });
  const box = list[i]?.getBoundingClientRect();
  current.anchor = box ? { i, f: Math.max(0, (top - box.top) / box.height) } : null;
  current.ratio = chapterRatio();
}

/** How far the chapter can scroll: from its first line at the top to its last line at the bottom. */
const travel = box => box.height - (scroller.getBoundingClientRect().bottom - line());

function chapterRatio() {
  const box = reading().getBoundingClientRect();
  return travel(box) > 1 ? Math.min(1, Math.max(0, (line() - box.top) / travel(box))) : 1;
}

function moveTo({ anchor, ratio }) {
  const el = ratio !== 0 && anchor && blocks()[anchor.i];
  const box = (el || reading()).getBoundingClientRect();
  const past = el ? anchor.f * box.height : (ratio || 0) * Math.max(0, travel(box));
  scroller.scrollTop += box.top + past - line();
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

/** Fills the progress line. Runs on every scroll, so it only does cheap work. */
function showChapterPlace() {
  const ratio = chapterRatio();
  $('line').style.setProperty('--done', ratio);
  $('line').setAttribute('aria-valuenow', Math.round(ratio * 100));
}

function showWhere() {
  showChapterPlace();
  const { book, index, ratio } = current;
  const percent = Math.round(((index + ratio) / book.spine.length) * 100);
  $('where').textContent = `${index + 1} of ${book.spine.length} · ${percent}%`;
}

/* Chapters */

/** Waits for whatever could still move the text: pictures, and fonts being used for the first time. */
async function layoutReady() {
  const waits = [...content.querySelectorAll('img')].map(img => img.decode().catch(() => {}));
  waits.push(fontsReady());
  await Promise.race([Promise.all(waits), new Promise(done => setTimeout(done, 2500))]);
}

function fontsReady() {
  void content.offsetHeight; // Laying out the text is what makes the browser ask for its fonts.
  return document.fonts.ready;
}

function buildSection(index) {
  const { book, zip, css } = current;
  let built;
  try {
    built = buildChapter(zip, book.spine[index].path, css);
  } catch (err) {
    console.error(err);
    const note = document.createElement('p');
    note.textContent = "This chapter is damaged and can't be shown. You can still move to another chapter.";
    built = { content: note, release() {} };
  }
  const el = document.createElement('section');
  el.className = 'chapter';
  el.append(built.content);
  addHeading(el, book.spine[index]);
  prepareSection(el);
  drawMarks({ index, el });
  return { index, el, release: built.release };
}

function clearSections(sections) {
  for (const { el, release } of sections) { el.remove(); release(); }
  current.sections = current.sections.filter(s => !sections.includes(s));
}

/** Removes other chapters from the page without moving the one you're reading. */
function dropSections(sections) {
  // Follows the text, because the first chapter on the page has no divider above it.
  const text = blocks()[0] || reading();
  const before = text.getBoundingClientRect().top;
  clearSections(sections);
  loadAhead();
  scroller.scrollTop += text.getBoundingClientRect().top - before;
  settled = scroller.scrollTop;
}

/** With continuous scroll on, keeps the next chapter ready below the one you're reading. */
function loadAhead() {
  const { sections, book } = current;
  const lastChapter = book.spine.length - 1;
  // A few at a time at most, in case a book has many empty chapters.
  for (let added = 0; store.settings.continuous && added < 5; added++) {
    const end = sections.at(-1);
    const below = end.el.getBoundingClientRect().bottom - scroller.getBoundingClientRect().bottom;
    const enough = end.index > current.index && below > scroller.clientHeight * 2;
    if (end.index >= lastChapter || enough) break;
    const next = buildSection(end.index + 1);
    sections.push(next);
    content.append(next.el);
  }
  const atEnd = sections.at(-1).index === lastChapter;
  $('end-note').hidden = !atEnd;
  $('next-big').hidden = atEnd;
  document.querySelector('.chapter-end').hidden = store.settings.continuous && !atEnd;
}

/** Notices when scrolling has carried you into another chapter. */
function followScroll() {
  const top = line() + 1;
  const here = current.sections.findLast(s => s.el.getBoundingClientRect().top <= top) || current.sections[0];
  if (here.index === current.index) return;
  clearReturn(); // You've read on, so there's no need to go back.
  current.index = here.index;
  current.ratio = chapterRatio();
  showControls(here.index);
  showWhere();
}

function showControls(index) {
  const { spine, title } = current.book;
  $('bar-title').textContent = spine[index].title || title;
  $('prev').disabled = $('prev-big').disabled = index === 0;
  $('next').disabled = index === spine.length - 1;
}

const findTarget = (el, frag) => el.querySelector(`#${CSS.escape(`c-${frag}`)}`);

/** Opens a chapter at `place` ({anchor, ratio}), at `frag` (an id inside it), at the bookmark `mark`, or at the top.
    `restoring` means this is the place already saved, not a new one. */
async function showChapter(index, { place, frag, mark, restoring = false } = {}) {
  const book = current;
  const ticket = ++loading;
  clearTimeout(saveTimer);
  clearSections(book.sections);
  // Unset until the place is restored, so nothing saves a half-loaded position.
  book.index = null;
  const section = buildSection(index);
  book.sections = [section];
  content.replaceChildren(section.el);
  scroller.scrollTop = 0;
  showControls(index);

  if (place || frag || mark) await layoutReady();
  if (ticket !== loading || current !== book) return;
  book.index = index;
  const go = () => {
    const target = frag ? findTarget(section.el, frag) : mark && findMark(section.el, mark);
    // Leaves the end of the paragraph above a bookmark in view.
    if (target) scroller.scrollTop += target.getBoundingClientRect().top - line() - (mark ? 90 : 0);
    else if (place) moveTo(place);
  };
  go();
  loadAhead();
  go(); // A place near the end of a chapter can only be reached once the next one is below it.
  settled = scroller.scrollTop;
  book.moved = !restoring;
  save();
}

/** Some webnovel files leave the chapter name out of the text, so add it from the contents list. */
function addHeading(el, { title, continued }) {
  if (!title || continued || /^Section \d+$/.test(title) || el.querySelector('h1,h2,h3,h4,h5,h6')) return;
  const start = el.textContent.trim().replace(/\s+/g, ' ').slice(0, 300).toLowerCase();
  if (!start || start.includes(title.toLowerCase())) return;
  const heading = document.createElement('h2');
  heading.textContent = title;
  heading.dataset.added = '';
  el.prepend(heading);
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
  offerReturn();
  showChapter(index, { frag: link.dataset.frag });
}

function offerReturn() {
  save();
  returnTo ??= { index: current.index, place: { anchor: current.anchor, ratio: current.ratio } };
  $('return-link').hidden = false;
}

/* Bookmark list, beside the contents list */

function showTab(name) {
  for (const tab of $('toc-tabs').children) tab.setAttribute('aria-pressed', tab.value === name);
  $('toc-list').hidden = $('toc-filter').hidden = name !== 'chapters';
  $('mark-list').hidden = name !== 'bookmarks';
}

function fillMarkList() {
  const { spine } = current.book;
  const items = listMarks().map(({ key, index, text }) => {
    const button = document.createElement('button');
    const chapter = document.createElement('small');
    chapter.textContent = spine[index].title || `Part ${index + 1}`;
    button.append(text ? `After “${text.length === 40 ? `${text.replace(/ \S*$/, '')}…` : text}”` : 'After a picture', chapter);
    button.onclick = () => {
      $('toc').close();
      offerReturn();
      showChapter(index, { mark: key });
    };
    const item = document.createElement('li');
    item.append(button);
    return item;
  });
  if (!items.length) {
    const none = document.createElement('li');
    none.className = 'none';
    none.textContent = 'No bookmarks in this book yet. Hold down between two paragraphs to add one.';
    items.push(none);
  }
  $('mark-list').replaceChildren(...items);
}

/* Contents list */

function currentTocEntry() {
  const { toc } = current.book;
  let found = -1;
  toc.forEach((entry, i) => {
    if (entry.index > current.index) return;
    if (entry.index === current.index && entry.frag) {
      const target = findTarget(reading(), entry.frag);
      if (target && target.getBoundingClientRect().top > line() + 4) return;
    }
    if (found < 0 || entry.index >= toc[found].index) found = i;
  });
  return found;
}

/* A webnovel can have thousands of chapters, so the list is built once per book, in groups. The browser
   skips the groups that are off the screen, using a guess at their height until you scroll there. */
const GROUP = 100;
let tocFor = null;   // The book the list was built for.
let tocItems = [];   // [{ item, button, label }]

function buildToc() {
  if (tocFor === current.book) return;
  tocFor = current.book;
  tocItems = tocFor.toc.map((entry, i) => {
    const button = document.createElement('button');
    button.textContent = entry.label;
    if (entry.depth) button.style.setProperty('--d', Math.min(entry.depth, 3));
    button.value = i;
    const item = document.createElement('li');
    item.append(button);
    return { item, button, label: entry.label.toLowerCase() };
  });
  const groups = [];
  for (let i = 0; i < tocItems.length; i += GROUP) {
    const group = document.createElement('ol');
    group.start = i + 1;
    group.append(...tocItems.slice(i, i + GROUP).map(({ item }) => item));
    groups.push(group);
  }
  $('toc-groups').replaceChildren(...groups);
}

function pickChapter(event) {
  const button = event.target.closest('button');
  if (!button) return;
  const entry = current.book.toc[button.value];
  $('toc').close();
  clearReturn();
  showChapter(entry.index, { frag: entry.frag });
}

function openToc() {
  if (current.index === null) return;
  const now = currentTocEntry();
  buildToc();
  $('toc-filter').value = '';
  filterToc();
  $('toc-list').querySelector('[aria-current]')?.removeAttribute('aria-current');
  tocItems[now]?.button.setAttribute('aria-current', 'true');
  fillMarkList();
  showTab('chapters');
  $('toc').showModal();
  // Without this, iOS opens the keyboard over the list straight away.
  const active = $('toc-list').querySelector('[aria-current]');
  (active || $('toc').querySelector('[data-close]')).focus({ preventScroll: true });
  active?.scrollIntoView({ block: 'center' });
}

function filterToc() {
  const query = $('toc-filter').value.trim().toLowerCase();
  let shown = 0;
  for (const group of $('toc-groups').children) {
    let here = 0;
    for (const item of group.children) {
      const { label } = tocItems[item.firstElementChild.value];
      item.hidden = !label.includes(query);
      if (!item.hidden) here++;
    }
    group.hidden = !here;
    group.style.containIntrinsicHeight = `${here * 44}px`;
    shown += here;
  }
  $('toc-none').hidden = shown > 0;
}

/* Appearance */

function applyLook() {
  const { style } = document.documentElement;
  style.setProperty('--size', `${store.settings.size}px`);
  style.setProperty('--spacing', store.settings.spacing);
  style.setProperty('--margin', `${store.settings.margin}px`);
  style.setProperty('--font', {
    sans: 'var(--ui)', literata: 'Literata,var(--serif)', atkinson: 'Atkinson,var(--ui)',
  }[store.settings.font] || 'var(--serif)');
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
  if (!ready) return;
  const { anchor, ratio, index } = current;
  hold(current);
  if (key !== 'font') return;
  // A bundled font can arrive a moment later and shift the text again.
  const before = current;
  const top = scroller.scrollTop;
  fontsReady().then(() => {
    if (current === before && before.index === index && scroller.scrollTop === top) hold({ anchor, ratio });
  });
}

/** Moves back to a known place after the layout shifts, without counting it as scrolling. */
function hold(place) {
  moveTo(place);
  loadAhead();
  moveTo(place);
  settled = scroller.scrollTop;
  showChapterPlace();
}

/** You're still reading: keep the screen on and count the time. */
function active() {
  keepAwake();
  stats.noteReading();
}

/* Settings */

function changeSetting(key, on) {
  store.settings[key] = on;
  store.saveSettings();
  if (key === 'awake') { if (on) keepAwake(); else letSleep(); }
  if (key === 'continuous' && current && current.index !== null) {
    save();
    dropSections(on ? [] : current.sections.filter(s => s.index !== current.index));
    showChapterPlace();
  }
}

/** After a long read, drops chapters far above you. Only while the app is hidden, because
    moving the page during a scroll would make it jump. */
function tidy() {
  if (!current || current.index === null) return;
  const old = current.sections.filter(s => s.index < current.index - 5);
  if (old.length) dropSections(old);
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

/** `beforeLeaving` runs once the book is ready, while the library is still showing. */
export async function openReader({ id }, beforeLeaving) {
  const [book, saved] = await Promise.all([store.getBook(id), store.getFile(id)]);
  if (!book) throw new Error('This book is no longer in the library');
  const file = saved || await download(id);
  const zip = openZip(file);
  await beforeLeaving?.();
  store.noteOpened(book.id);
  const progress = store.getProgress(book.id);
  current = { book, zip, css: new Map(), sections: [], index: null };
  openMarks(book, () => current?.sections || []);
  clearReturn();
  store.setOpenBook(book.id);
  $('library').hidden = true;
  $('reader').hidden = false;
  $('reader').classList.add('bars');
  scroller.focus({ preventScroll: true });
  keepAwake();
  stats.startReading(book);
  await showChapter(progress ? store.locate(book, progress) : 0, { place: progress, restoring: Boolean(progress) });
}

export function closeReader() {
  if (!current) return;
  save();
  pushPlace(current.book.id, true);
  loading++;
  closeMarks();
  clearSections(current.sections);
  current = null;
  letSleep();
  stats.stopReading();
  store.setOpenBook(null);
  content.replaceChildren();
  for (const id of ['toc', 'look', 'settings']) $(id).close();
  $('reader').hidden = true;
  $('library').hidden = false;
}

export function setupReader() {
  applyLook();
  setupMarks(); // Before the tap handler below, so a hold isn't also taken as a tap.
  $('close-book').onclick = () => history.back();
  $('prev').onclick = $('prev-big').onclick = () => step(-1);
  $('next').onclick = $('next-big').onclick = () => step(1);
  $('open-toc').onclick = openToc;
  $('toc-groups').onclick = pickChapter;
  $('toc-filter').oninput = filterToc;
  $('toc-tabs').onclick = event => event.target.value && showTab(event.target.value);
  $('open-look').onclick = () => $('look').showModal();
  $('open-settings').onclick = () => $('settings').showModal();
  for (const box of document.querySelectorAll('[data-toggle]')) {
    box.checked = store.settings[box.dataset.toggle];
    box.onchange = () => changeSetting(box.dataset.toggle, box.checked);
  }
  if (!navigator.wakeLock) {
    const box = document.querySelector('[data-toggle=awake]');
    box.checked = false;
    box.disabled = true;
    $('awake-note').textContent = 'This phone or browser version does not support it.';
  }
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
    if (current) active();
    if (event.target.closest('a,button') || !getSelection().isCollapsed) return;
    $('reader').classList.toggle('bars');
  });

  let lastTop = 0;
  scroller.addEventListener('scroll', () => {
    const down = scroller.scrollTop - lastTop;
    lastTop = scroller.scrollTop;
    if (!current || current.index === null) return;
    if (Math.abs(lastTop - settled) < 2) { showChapterPlace(); return; }
    settled = -10;
    current.moved = true;
    followScroll();
    loadAhead();
    showChapterPlace();
    active();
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
  document.addEventListener('visibilitychange', () => { 
    if (document.hidden) { leaving(); tidy(); stats.pauseReading(); }
    else if (current) { stats.resumeReading(); keepAwake(); }
  });
  addEventListener('pagehide', () => { leaving(); if (!document.hidden) stats.pauseReading(); });
  document.addEventListener('keydown', event => {
    if (!current || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape') setMarking(false);
    if (event.key === 'ArrowLeft') step(-1);
    if (event.key === 'ArrowRight') step(1);
  });
}
