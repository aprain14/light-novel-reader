// The "What's new" pop-up, shown once on each device after an update.
import * as store from './store.js';
import { $ } from './ui.js';

/** Newest first. For each update, add an entry with a new `id` at the top. */
const NEWS = [
  {
    id: '2026-12-26',
    title: 'Faster',
    points: [
      'The chapter list opens and searches much faster in long novels.',
      'The app starts faster, especially with a big library.',
      'Quick taps in a row no longer pile up.',
    ],
  },
  {
    id: '2026-12-25-swipe',
    title: 'Fixes',
    points: ['The chapter text no longer stays on the screen after you swipe back to the library.'],
  },
  {
    id: '2026-12-25',
    title: 'Bookmarks',
    points: [
      'Hold down between two paragraphs to add a bookmark, or tap Add bookmarks in Settings.',
      'Tap the red x beside a bookmark to remove it.',
      'Find your bookmarks beside the chapter list.',
      'A fast scroll stops when it reaches a bookmark.',
    ],
  },
];

// Checked before the app saves anything, to tell a first visit from an update.
const firstVisit = !localStorage.length;

export async function showNews() {
  const seen = store.read('news');
  if (seen === NEWS[0].id) return;
  const done = () => { try { store.write('news', NEWS[0].id); } catch { /* Storage is full, so it shows again next time. */ } };
  // Everything is new to someone who has just arrived.
  if (firstVisit && !(await store.listBooks().catch(() => [])).length) { done(); return; }

  const last = NEWS.findIndex(entry => entry.id === seen);
  $('news-list').replaceChildren(...NEWS.slice(0, last < 0 ? NEWS.length : last).flatMap(({ title, points }) => {
    const heading = document.createElement('h3');
    heading.textContent = title;
    const list = document.createElement('ul');
    list.append(...points.map(point => {
      const item = document.createElement('li');
      item.textContent = point;
      return item;
    }));
    return [heading, list];
  }));
  $('news').addEventListener('close', done, { once: true });
  $('news').showModal();
  $('news').focus(); // Otherwise the x starts with an outline around it.
}
