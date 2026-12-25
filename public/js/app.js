import { setupLibrary, showAccount, showLibrary, status } from './library.js';
import { closeReader, offerPlace, openBookId, openReader, setupReader } from './reader.js';
import { refreshMarks } from './marks.js';
import * as store from './store.js';
import * as cloud from './sync.js';
import { toast } from './ui.js';

let opening = false;
async function open(book) {
  if (opening) return;
  opening = true;
  try {
    if (!(await store.listFiles()).has(book.id)) status(`Downloading “${book.title}”…`);
    await openReader(book);
    // Gives the iPhone's swipe-back gesture somewhere to go.
    history.pushState({ reading: book.id }, '');
  } catch (err) {
    console.error(err);
    store.setOpenBook(null);
    toast(err.status === 0 ? "That book isn't on this device yet. Connect to the internet to open it."
      : err.status === 401 ? 'Sign in to download that book.'
      : "That book couldn't be opened. Try again, or add its EPUB again.");
  } finally {
    opening = false;
    status('');
  }
}

addEventListener('popstate', async event => {
  if (event.state?.reading) {
    const book = (await store.listBooks()).find(b => b.id === event.state.reading);
    if (book) { await openReader(book).catch(() => history.back()); return; }
    history.back();
    return;
  }
  closeReader();
  showLibrary();
  cloud.sync();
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
