// Bookmarks between paragraphs. A bookmark belongs to the paragraph above it.
// The lines take up no space, so adding one never moves the text.
import * as stats from './stats.js';
import * as store from './store.js';
import { sync } from './sync.js';
import { $, toast } from './ui.js';

const HOLD = 450;     // Milliseconds. Just before the iPhone would start selecting text.
const REACH = 16;     // How far from the middle of a gap a finger may land, in pixels.
const WOBBLE = 10;    // How far a finger may drift while holding.
const FAST = 1.5;     // Pixels per millisecond. Quicker than this, a scroll stops at the next bookmark.
const PARAGRAPH = 'p,h1,h2,h3,h4,h5,h6,li,pre,hr,div,dt,dd,figure,table';

let book = null;
let sections = () => [];
let byChapter = new Map(); // Chapter index -> [{ key, i, text, mark }]
let marking = false;

/** The paragraphs you can put a bookmark after. Empty ones, often used as spacing, don't count. */
const paragraphs = el => [...el.querySelectorAll(PARAGRAPH)].filter(p => !p.querySelector(PARAGRAPH)
  && !p.parentElement.closest('table,figure') && (p.localName === 'hr' || p.textContent.trim() || p.querySelector('img')));
const opening = p => p.textContent.trim().replace(/\s+/g, ' ').slice(0, 40);

/** Stops the space between paragraphs from being selectable, so holding there is free for bookmarks. */
export function prepareSection(el) {
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    if (walker.currentNode.data.trim()) walker.currentNode.parentElement.closest(`${PARAGRAPH},td,th,section`)?.classList.add('words');
  }
}

function load() {
  byChapter = new Map();
  for (const [key, mark] of stats.marksOf(book)) {
    const cut = key.lastIndexOf('#');
    const index = store.locate(book, { path: key.slice(0, cut), chapter: mark.chapter, index: mark.index });
    byChapter.set(index, [...(byChapter.get(index) || []), { key, i: Number(key.slice(cut + 1)), text: mark.text, mark }]);
  }
}

/** Matches saved bookmarks to paragraphs. If a newer EPUB moved the text, the paragraph's opening words find it. */
function place(marks, list) {
  const found = new Map(); // Paragraph number -> key
  for (const { key, i, text } of marks) {
    let at = i;
    if (!list[i] || opening(list[i]) !== text) {
      const same = list.flatMap((p, n) => (text && opening(p) === text ? [n] : []));
      if (same.length) at = same.reduce((a, b) => (Math.abs(b - i) < Math.abs(a - i) ? b : a));
    }
    if (at < list.length - 1) found.set(at, key);
  }
  return found;
}

/** Draws one chapter's lines: every gap in bookmark mode, otherwise only the bookmarks. */
export function drawMarks({ index, el }) {
  for (const old of el.querySelectorAll('.mark')) old.remove();
  const saved = byChapter.get(index) || [];
  if (!marking && !saved.length) return;
  const list = paragraphs(el);
  const placed = place(saved, list);
  for (let i = 0; i < list.length - 1; i++) {
    const on = placed.has(i);
    if (!on && !marking) continue;
    const line = makeLine(index, i, on, opening(list[i]));
    if (on) line.dataset.key = placed.get(i);
    list[i].after(line);
  }
}

function makeLine(index, i, on, text) {
  // Not a div, because saved reading places count the divs in a chapter.
  const mark = document.createElement('span');
  mark.className = `mark${on ? ' on' : ''}`;
  const line = document.createElement(marking ? 'button' : 'span');
  line.className = 'mark-line';
  if (marking) {
    line.setAttribute('aria-label', `Bookmark after “${text}”`);
    line.setAttribute('aria-pressed', on);
    line.onclick = () => toggle(index, i);
  }
  mark.append(line);
  if (on) {
    const remove = document.createElement('button');
    remove.className = 'mark-remove';
    remove.setAttribute('aria-label', 'Remove bookmark');
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 5l14 14M19 5L5 19"/></svg>';
    remove.onclick = () => toggle(index, i);
    mark.append(remove);
  }
  return mark;
}

let syncTimer;
function toggle(index, i) {
  const section = sections().find(s => s.index === index);
  if (!section) return;
  const list = paragraphs(section.el);
  const existing = place(byChapter.get(index) || [], list).get(i);
  const { path, title } = book.spine[index];
  try {
    if (existing) remove(existing);
    else if (!stats.addMark(book, `${path}#${i}`, { chapter: title, index, text: opening(list[i]) })) {
      toast('This book already has 200 bookmarks. Remove one to add another.');
      return;
    }
  } catch {
    toast("The bookmark couldn't be saved because this device is out of storage.");
    return;
  }
  changed();
}

function changed() {
  refreshMarks();
  clearTimeout(syncTimer);
  syncTimer = setTimeout(sync, 3000);
}

function remove(key) {
  const from = book;
  const { mark } = [...byChapter.values()].flat().find(m => m.key === key);
  stats.removeMark(from, key);
  toast('Bookmark removed', {
    label: 'Undo', seconds: 6,
    run: () => {
      stats.addMark(from, key, { chapter: mark.chapter, index: mark.index, text: mark.text });
      changed();
    },
  });
}

/** Every bookmark in the open book, in reading order: [{ key, index, text }]. */
export const listMarks = () => [...byChapter].sort(([a], [b]) => a - b)
  .flatMap(([index, marks]) => marks.sort((a, b) => a.i - b.i).map(({ key, text }) => ({ key, index, text })));

export const findMark = (el, key) => [...el.querySelectorAll('.mark.on')].find(m => m.dataset.key === key);

export function refreshMarks() {
  if (!book) return;
  load();
  sections().forEach(drawMarks);
}

/** `getSections` returns the chapters on the page, as [{ index, el }]. */
export function openMarks(opened, getSections) {
  book = opened;
  sections = getSections;
  load();
}
export function closeMarks() {
  setMarking(false);
  book = null;
  sections = () => [];
}

export function setMarking(on) {
  if (marking === on) return;
  marking = on;
  $('reader').classList.toggle('marking', on);
  $('exit-marking').hidden = !on;
  sections().forEach(drawMarks);
  if (on && !$('content').querySelector('.mark')) toast('This chapter has no gaps between paragraphs to bookmark.');
}

/* Holding down on a gap */

function gapAt(y) {
  for (const { index, el } of sections()) {
    const box = el.getBoundingClientRect();
    if (y < box.top || y > box.bottom) continue;
    const list = paragraphs(el);
    const boxes = list.map(p => p.getBoundingClientRect());
    let best = null;
    for (let i = 0; i < list.length - 1; i++) {
      const top = boxes[i].bottom;
      const bottom = boxes[i + 1].top;
      const away = Math.abs(y - (top + bottom) / 2);
      if (away <= Math.max(REACH, (bottom - top) / 2) && (!best || away < best.away)) best = { index, i, away };
    }
    return best;
  }
  return null;
}

export function setupMarks() {
  const scroller = $('scroller');
  let timer, start, held = false;
  const stop = () => {
    clearTimeout(timer);
    start = null;
    scroller.classList.remove('holding');
  };
  scroller.addEventListener('pointerdown', event => {
    stop();
    held = false;
    if (!book || marking || !event.isPrimary || event.button || event.target.closest('a,button')) return;
    const gap = gapAt(event.clientY);
    if (!gap) return;
    start = event;
    scroller.classList.add('holding');
    timer = setTimeout(() => {
      stop();
      held = true;
      getSelection().removeAllRanges();
      toggle(gap.index, gap.i);
    }, HOLD);
  });
  scroller.addEventListener('pointermove', event => {
    if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > WOBBLE) stop();
  });
  for (const type of ['pointerup', 'pointercancel', 'scroll']) scroller.addEventListener(type, stop, { passive: true });
  scroller.addEventListener('contextmenu', event => { if (start || held) event.preventDefault(); });
  // Letting go after a hold is not a tap, so it must not show or hide the bars.
  scroller.addEventListener('click', event => {
    if (!held) return;
    held = false;
    event.preventDefault();
    event.stopImmediatePropagation();
  }, true);

  stopAtMarks(scroller);
  $('start-marking').onclick = () => { $('settings').close(); setMarking(true); };
  $('exit-marking').onclick = () => setMarking(false);
}

/* Stopping a fast scroll at a bookmark */

function stopAtMarks(scroller) {
  let lastTop = 0, lastTime = 0, speed = 0;
  let yours = false;   // Moved by a finger or a wheel, rather than by the app.
  let fast = false;    // Stays on while the page glides to a stop.
  let finger = false;
  let caught = null;   // While the page is held still: { top, until, latest, finger }
  let last = null;     // The line it stopped at last.
  let idle;

  const middle = () => {
    const box = scroller.getBoundingClientRect();
    return box.top + box.height / 2;
  };
  /** How far a line is below the middle of the screen. */
  const below = line => {
    const box = line.getBoundingClientRect();
    return box.top + box.height / 2 - middle();
  };
  const rest = () => {
    yours = fast = false;
    speed = 0;
    if (last && Math.abs(below(last)) > 40) last = null;
  };

  function hold(top) {
    const now = performance.now();
    caught = { top, until: now + 120, latest: now + 1500, finger };
    rest();
    // An iPhone ignores a new scroll position while the page glides, unless scrolling is switched off.
    scroller.classList.add('caught');
    scroller.scrollTop = top;
    requestAnimationFrame(letGo);
  }
  function letGo() {
    const now = performance.now();
    if (book && now < caught.latest && (now < caught.until || caught.finger)) { requestAnimationFrame(letGo); return; }
    scroller.classList.remove('caught');
    caught = null;
  }

  scroller.addEventListener('touchstart', () => { finger = true; rest(); }, { passive: true });
  scroller.addEventListener('touchmove', () => { yours = !caught; }, { passive: true });
  for (const type of ['touchend', 'touchcancel']) {
    scroller.addEventListener(type, event => {
      finger = event.touches.length > 0;
      if (caught && !finger) caught.finger = false;
    }, { passive: true });
  }
  scroller.addEventListener('wheel', () => {
    // A trackpad keeps sending its glide, so wait for that to end.
    if (caught) caught.until = performance.now() + 120;
    else yours = true;
  }, { passive: true });

  scroller.addEventListener('scroll', event => {
    const top = scroller.scrollTop;
    const moved = top - lastTop;
    const time = Math.min(50, Math.max(8, event.timeStamp - lastTime));
    lastTop = top;
    lastTime = event.timeStamp;
    if (caught) {
      if (Math.abs(top - caught.top) > 1) scroller.scrollTop = caught.top;
      return;
    }
    clearTimeout(idle);
    idle = setTimeout(rest, 200);
    if (!yours || !book || marking) return;
    const pace = Math.abs(moved) / time;
    speed = speed ? (speed + pace) / 2 : pace;
    fast ||= speed > FAST;
    if (!fast) return;

    const passed = [...scroller.querySelectorAll('.mark.on .mark-line')].flatMap(line => {
      const now = below(line);
      const before = now + moved;
      if (line === last && Math.abs(before) < 40) return []; // The next swipe carries on past it.
      return (moved > 0 ? before > 1 && now <= 0 : before < -1 && now >= 0) ? [{ line, now }] : [];
    });
    if (!passed.length) return;
    // If one frame went past several, stop at the one that came first.
    const first = passed.reduce((a, b) => (Math.abs(b.now) > Math.abs(a.now) ? b : a));
    hold(top + first.now);
    last = first.line;
  }, { passive: true });
}
