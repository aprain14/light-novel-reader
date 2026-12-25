// Sign-in and sync, with separate browsers standing in for separate phones.
// Uses Cloudflare's local simulator, so nothing touches a real account.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import * as playwright from 'playwright';
import { makeEpub } from './make-epub.mjs';

const PORT = 8798;
const SITE = `http://localhost:${PORT}`;
const MINE = 'correct horse battery';
const FRIEND = 'a different long one';
let server, browser, data;
let phones = [];

before(async () => {
  data = mkdtempSync(join(tmpdir(), 'reader-'));
  server = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--persist-to', data,
    '--var', `READER_PASSWORD:${MINE}`, '--var', `READER_PASSWORD_ALEX:${FRIEND}`, '--var', 'READER_PASSWORD_SHORT:tiny'], { stdio: 'ignore', detached: true });
  for (let i = 0; ; i++) {
    try { if ((await fetch(SITE)).ok) break; } catch { /* still starting */ }
    if (i > 120) throw new Error('The local server did not start');
    await new Promise(r => setTimeout(r, 250));
  }
  browser = await playwright[process.env.BROWSER || 'chromium'].launch();
});
after(async () => {
  await browser?.close();
  if (server) process.kill(-server.pid);
  rmSync(data, { recursive: true, force: true });
});
afterEach(async () => { await Promise.all(phones.map(p => p.context().close())); phones = []; });

async function phone(password) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  const page = await context.newPage();
  page.setDefaultTimeout(12000);
  phones.push(page);
  await page.goto(SITE);
  await page.locator('#account-notice').waitFor();
  if (password) await signIn(page, password);
  return page;
}
async function signIn(page, password) {
  await page.click('#sign-in-notice');
  await page.fill('#password', password);
  await page.click('#login-go');
  await page.locator('#login').waitFor({ state: 'hidden' });
  await synced(page);
}
const synced = page => page.waitForFunction(() => /^Everything is synced/.test(document.getElementById('sync-status').textContent));
const syncNow = async page => {
  await page.evaluate(async () => { await (await import('/js/sync.js')).sync(); });
  await synced(page);
};
const add = (page, ...buffers) => page.setInputFiles('#epub-input', buffers.map((buffer, i) => ({ name: `${i}.epub`, mimeType: 'application/epub+zip', buffer })));
const at = (page, n) => page.waitForFunction(v => document.querySelector('#where').textContent.startsWith(`${v} of`), n);
const book = (page, title) => page.locator('.open', { hasText: title });
const shot = (page, name) => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
const cookieOf = async page => (await page.context().cookies()).map(c => `${c.name}=${c.value}`).join('; ');
const api = (path, options = {}) => fetch(`${SITE}/api/${path}`, { ...options, headers: { Origin: SITE, ...options.headers } });

test('the private library is closed to anyone without a valid session', async () => {
  const id = 'a'.repeat(32);
  for (const [method, path] of [['GET', 'library'], ['POST', 'progress'], ['POST', 'stats'], ['GET', `books/${id}/file`], ['PUT', `books/${id}/file`], ['PUT', `books/${id}`], ['DELETE', `books/${id}?at=1`]]) {
    assert.equal((await api(path, { method, body: method === 'GET' ? undefined : 'x' })).status, 401, `${method} ${path}`);
  }
  const page = await phone(MINE);
  const cookie = await cookieOf(page);
  assert.equal((await api('library', { headers: { Cookie: cookie } })).status, 200);
  assert.equal((await api('library', { headers: { Cookie: cookie.replace('owner', 'alex') } })).status, 401, 'a session cannot be changed to another person');
  assert.equal((await api('library', { headers: { Cookie: cookie.replace(/\.(\d+)\./, (_, t) => `.${+t + 9}.`) } })).status, 401, 'or extended');
  assert.equal((await api('progress', { method: 'POST', body: '{"entries":[]}', headers: { Cookie: cookie, Origin: 'https://evil.example' } })).status, 403);
  const [session] = await page.context().cookies();
  assert.ok(session.httpOnly && session.secure && session.sameSite === 'Strict');
  assert.equal((await api('login', { method: 'POST', body: '{"password":"tiny"}' })).status, 403, 'short passwords are never accepted');
});

test('books and places follow you to another phone', async () => {
  const one = await phone();
  await shot(one, 'c1-signed-out');
  // Added before signing in, as in the first version of the app.
  await add(one, makeEpub({ title: 'Follow Me', chapters: 12 }));
  await book(one, 'Follow Me').waitFor();
  await signIn(one, MINE);

  const two = await phone(MINE);
  await book(two, 'Follow Me').waitFor();
  assert.equal(await two.locator('.away').count(), 1, 'not downloaded until opened');
  await shot(two, 'c2-second-phone');
  await book(two, 'Follow Me').click();
  await at(two, 1);
  await two.click('#next');
  await at(two, 2);
  await two.click('#next');
  await at(two, 3);
  await two.click('#close-book');
  await syncNow(two);
  assert.equal(await two.locator('.away').count(), 0);

  await syncNow(one);
  await one.getByText('Chapter 3').waitFor();
  await book(one, 'Follow Me').click();
  await at(one, 3);

  // Only opening the book on phone one must not undo progress made on phone two.
  await book(two, 'Follow Me').click();
  await at(two, 3);
  await two.click('#next');
  await at(two, 4);
  await two.click('#close-book');
  await syncNow(two);
  await one.evaluate(() => document.getElementById('scroller').dispatchEvent(new Event('scroll')));
  await syncNow(one);
  await one.getByText('On another device you were at Chapter 4').waitFor();
  await shot(one, 'c3-offer');
  await one.getByRole('button', { name: 'Go there' }).click();
  await at(one, 4);

  await one.click('#close-book');
  await one.click('.more');
  await one.getByRole('button', { name: 'Remove from library' }).click();
  await one.getByRole('button', { name: 'Remove book' }).click();
  await one.locator('#empty').waitFor();
  await syncNow(one);
  await syncNow(two);
  await two.locator('#empty').waitFor();

  // Adding it again brings it back everywhere, with its place.
  await add(two, makeEpub({ title: 'Follow Me', chapters: 12 }));
  await book(two, 'Follow Me').waitFor();
  await syncNow(two);
  await syncNow(one);
  await book(one, 'Follow Me').click();
  await at(one, 4);
});

test("a friend's library is separate, and swapping people on one phone doesn't mix them", async () => {
  const me = await phone(MINE);
  await add(me, makeEpub({ title: 'Mine Only' }));
  await book(me, 'Mine Only').waitFor();
  await syncNow(me);
  const { books } = await (await api('library', { headers: { Cookie: await cookieOf(me) } })).json();
  const { id } = books.find(b => b.title === 'Mine Only');

  const friend = await phone(FRIEND);
  assert.equal(await friend.locator('.book').count(), 0);
  const headers = { Cookie: await cookieOf(friend) };
  assert.equal((await api(`books/${id}/file`, { headers })).status, 404);
  await api(`books/${id}?at=${Date.now() + 1e6}`, { method: 'DELETE', headers });
  assert.equal((await api(`books/${id}/file`, { headers: { Cookie: await cookieOf(me) } })).status, 200);

  await me.click('#open-data');
  await shot(me, 'c4-account');
  await me.click('#sign-out');
  await me.locator('#ask-actions').getByRole('button', { name: 'Sign out', exact: true }).click();
  await me.locator('#account-notice').waitFor();
  assert.equal(await me.locator('.book').count(), 0);
  await signIn(me, FRIEND);
  assert.equal(await me.locator('.book').count(), 0);
});

test('reading offline is saved and sent later', async () => {
  const one = await phone(MINE);
  await add(one, makeEpub({ title: 'Tunnel', chapters: 9 }));
  await book(one, 'Tunnel').waitFor();
  await syncNow(one);
  await one.evaluate(() => navigator.serviceWorker.ready);
  await one.context().setOffline(true);
  await one.reload();
  await book(one, 'Tunnel').click();
  await at(one, 1);
  await one.click('#next');
  await at(one, 2);
  await one.click('#close-book');
  await add(one, makeEpub({ title: 'Added Offline', chapters: 3 }));
  await book(one, 'Added Offline').waitFor();
  await one.context().setOffline(false);
  await syncNow(one);
  const two = await phone(MINE);
  await book(two, 'Added Offline').waitFor();
  await book(two, 'Tunnel').click();
  await at(two, 2);
});

test('only recent books stay on the phone, and the rest still open', async () => {
  const page = await phone(FRIEND);
  const titles = Array.from({ length: 8 }, (_, i) => `Shelf ${i}`);
  await add(page, ...titles.map(title => makeEpub({ title, chapters: 3 })));
  await page.locator('.book').nth(7).waitFor();
  await syncNow(page);
  await page.waitForFunction(() => document.querySelectorAll('.away').length === 3);
  await page.locator('.book:has(.away) .open').first().click();
  await at(page, 1);
});

test('updating a book replaces it on the other phone too', async () => {
  const one = await phone(MINE);
  const two = await phone(MINE);
  await add(one, makeEpub({ title: 'Ongoing', chapters: 4 }));
  await book(one, 'Ongoing').click();
  await at(one, 1);
  await one.click('#next');
  await at(one, 2);
  await one.click('#close-book');
  await syncNow(one);
  await syncNow(two);
  await add(one, makeEpub({ title: 'Ongoing', chapters: 6 }));
  await one.getByRole('button', { name: 'Update it' }).click();
  await one.getByText('1 updated').waitFor();
  await syncNow(one);
  await syncNow(two);
  assert.equal(await book(two, 'Ongoing').count(), 1);
  await book(two, 'Ongoing').click();
  await two.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of 6'));
});

test("a book's menu shows its file size, on the phone or in the cloud", async () => {
  const file = makeEpub({ title: 'Weighed', chapters: 5 });
  const expected = `A. Writer\n${Math.round(file.length / 1000)} KB`;
  const size = async page => {
    await page.getByRole('button', { name: 'Options for Weighed' }).click();
    await page.waitForFunction(t => document.getElementById('ask-body').textContent === t, expected);
    await shot(page, 'c6-size');
    await page.locator('#ask-actions').getByText('Cancel').click();
  };
  const one = await phone(MINE);
  await add(one, file);
  await book(one, 'Weighed').waitFor();
  await size(one);
  await syncNow(one);
  // Books added before sizes were recorded have to be measured.
  const forget = page => page.evaluate(() => new Promise(done => {
    const open = indexedDB.open('light-novel-reader');
    open.onsuccess = () => {
      const tx = open.result.transaction('books', 'readwrite');
      const store = tx.objectStore('books');
      store.getAll().onsuccess = e => e.target.result.forEach(({ size, ...rest }) => store.put(rest));
      tx.oncomplete = () => { open.result.close(); done(); };
    };
  }));
  await forget(one);
  await one.reload();
  await synced(one);
  await size(one);
  const two = await phone(MINE);
  await book(two, 'Weighed').waitFor();
  await forget(two);
  await two.reload();
  await synced(two);
  assert.equal(await two.locator('.book', { hasText: 'Weighed' }).locator('.away').count(), 1);
  await size(two);
});

test('reading time from two phones adds up, and on hold follows you', async () => {
  const [one, two] = [await phone(MINE), await phone(MINE)];
  await add(one, makeEpub({ title: 'Timed', chapters: 4 }));
  await book(one, 'Timed').waitFor();
  await syncNow(one);
  await syncNow(two);
  const readFor = async (page, minutes) => {
    await book(page, 'Timed').click();
    await page.locator('#reader .chapter').first().waitFor();
    await page.waitForTimeout(200);
    for (let i = 0; i < minutes; i++) {
      await page.evaluate(() => { const now = Date.now; Date.now = () => now() + 60000; document.getElementById('content').click(); });
    }
    if (!await page.locator('#reader.bars').count()) await page.evaluate(() => document.getElementById('content').click());
    await page.click('#close-book');
    await page.locator('#library').waitFor();
    await syncNow(page);
  };
  const time = async page => {
    await page.getByRole('button', { name: 'Options for Timed' }).click();
    const text = await page.locator('#ask-facts div', { hasText: 'Time read' }).locator('dd').textContent();
    await page.locator('#ask-actions').getByText('Cancel').click();
    return text;
  };
  await readFor(one, 4);
  await readFor(two, 3);
  await syncNow(one);
  assert.equal(await time(one), '7 min');
  assert.equal(await time(two), '7 min');
  await syncNow(one);
  await syncNow(two);
  assert.equal(await time(two), '7 min', 'syncing again adds nothing');

  await one.getByRole('button', { name: 'Options for Timed' }).click();
  await one.getByRole('button', { name: 'Put on hold' }).click();
  await one.locator('.meta').getByText('On hold').waitFor();
  await syncNow(one);
  await syncNow(two);
  await two.locator('.meta', { hasText: 'Timed' }).getByText('On hold').waitFor();

  // Signing out and in again must not replace what this phone sent before.
  await one.click('#open-data');
  await one.click('#sign-out');
  await one.locator('#ask-actions').getByRole('button', { name: 'Sign out', exact: true }).click();
  await one.locator('#account-notice').waitFor();
  await signIn(one, MINE);
  await readFor(one, 2);
  assert.equal(await time(one), '9 min');

  const friend = await phone(FRIEND);
  const { stats } = await (await api('library', { headers: { Cookie: await cookieOf(friend) } })).json();
  assert.ok(!stats.some(r => r.id.startsWith('timed')), 'and a friend never sees them');
});

test('bookmarks appear on the other phone, and removing one there removes it everywhere', async () => {
  const [one, two] = [await phone(MINE), await phone(MINE)];
  await add(one, makeEpub({ title: 'Marked', chapters: 3 }));
  await book(one, 'Marked').click();
  await at(one, 1);
  await one.click('#open-settings');
  await one.click('#start-marking');
  for (const n of [1, 3]) await one.locator('.mark-line').nth(n).click();
  await one.click('#exit-marking');
  await syncNow(one);
  await syncNow(two);
  await book(two, 'Marked').click();
  await two.locator('.mark-remove').nth(1).waitFor();
  await two.getByRole('button', { name: 'Remove bookmark' }).first().click();
  assert.equal(await two.locator('.mark.on').count(), 1);
  await syncNow(two);
  await syncNow(one); // The book is still open there.
  assert.equal(await one.locator('.mark.on').count(), 1);
  await syncNow(two);
  assert.equal(await two.locator('.mark.on').count(), 1);
});

test('guessing passwords gets blocked', async () => {
  const page = await phone();
  await page.click('#sign-in-notice');
  await page.fill('#password', 'not the password');
  await page.click('#login-go');
  await page.getByText("That password isn't right.").waitFor();
  await shot(page, 'c5-login');
  const guesses = await Promise.all(Array.from({ length: 12 }, () => api('login', { method: 'POST', body: '{"password":"wrong wrong wrong"}' })));
  assert.ok(guesses.some(r => r.status === 429));
  assert.equal((await api('login', { method: 'POST', body: JSON.stringify({ password: MINE }) })).status, 429);
});
