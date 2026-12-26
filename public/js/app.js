import { setupLibrary, showAccount, showLibrary, status } from './library.js';
import { closeReader, offerPlace, openBookId, openReader, setupReader } from './reader.js';
import { refreshMarks } from './marks.js';
import { showNews } from './news.js';
import * as store from './store.js';
import * as cloud from './sync.js';
import { toast } from './ui.js';

/** Waits until what's on the page has been drawn. Hidden pages aren't drawn, so it doesn't wait long. */
const painted = () => new Promise(done => {
  requestAnimationFrame(() => requestAnimationFrame(done));
  setTimeout(done, 200);
});

let opening = false;
async function open(book) {
  if (opening) return;
  opening = true;
  let drawn = painted(); // Runs while the book is read from storage.
  try {
    const here = (await store.listFiles()).has(book.id);
    if (!here) status(`Downloading “${book.title}”…`);
    await openReader(book, async () => {
      // Gives the iPhone's swipe-back gesture somewhere to go. While you swipe, and for a moment after,
      // iOS shows a picture of the page taken at this point, so the library has to be on the screen.
      if (!here) { status(''); drawn = painted(); }
      await drawn;
      history.pushState({ reading: book.id }, '');
    });
  } catch (err) {
    console.error(err);
    store.setOpenBook(null);
    if (history.state?.reading) history.back(); // It failed after leaving the library.
    toast(err.status === 0 ? "That book isn't on this device yet. Connect to the internet to open it."
      : err.status === 401 ? 'Sign in to download that book.'
      : "That book couldn't be opened. Try again, or add its EPUB again.");
  } finally {
    opening = false;
    status('');
  }
}

let syncTimer;
addEventListener('popstate', async event => {
  if (event.state?.reading) {
    const book = (await store.listBooks()).find(b => b.id === event.state.reading);
    if (book) { await openReader(book).catch(() => history.back()); return; }
    history.back();
    return;
  }
  closeReader();
  showLibrary();
  // Going in and out of books quickly leads to one sync, not one for each.
  clearTimeout(syncTimer);
  syncTimer = setTimeout(cloud.sync, 1500);
});

setupReader();
setupLibrary(open);
cloud.connect({
  onState: showAccount,
  onLibrary: () => { if (!openBookId()) showLibrary(); },
  onPlace: offerPlace,
  onMarks: refreshMarks,
  openBook: openBookId,
});
showAccount();
history.replaceState(null, '');
await showLibrary();
const resume = store.getOpenBook();
if (resume) {
  const book = (await store.listBooks().catch(() => [])).find(b => b.id === resume);
  if (book) await open(book);
}
showNews();

cloud.sync();
addEventListener('online', () => cloud.sync());
document.addEventListener('visibilitychange', () => { if (!document.hidden) cloud.sync(); });

if ('serviceWorker' in navigator) {
  const offer = worker => toast('A new version is ready.', { label: 'Update', run: () => worker.postMessage('activate') });
  const hadWorker = Boolean(navigator.serviceWorker.controller);
  let reloading = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadWorker || reloading) return;
    reloading = true;
    location.reload();
  });
  try {
    const registration = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    if (registration.waiting && hadWorker) offer(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const worker = registration.installing;
      worker.addEventListener('statechange', () => {
        if (worker.state === 'installed' && navigator.serviceWorker.controller) offer(worker);
      });
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) registration.update().catch(() => {});
    });
  } catch (err) {
    console.error('Offline support is unavailable', err);
  }
}
