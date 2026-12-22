// The app on its own, with no cloud storage, in a phone-sized browser. Start with: npm test
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright';
import { makeEpub } from './make-epub.mjs';

// BROWSER=webkit uses the engine behind Safari, if Playwright has it installed.
const engine = playwright[process.env.BROWSER || 'chromium'];
const PORT = 8799;
const URL_ = `http://localhost:${PORT}/`;
let server, browser, context, page, errors;

const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', webmanifest: 'application/manifest+json' };
const dist = new URL('../dist/', import.meta.url);

before(async () => {
  execFileSync('node', [fileURLToPath(new URL('../scripts/build.mjs', import.meta.url))]);
  // Send the same security headers as the live site.
  const headers = Object.fromEntries(readFileSync(new URL('_headers', dist), 'utf8').split('\n')
    .filter(l => l.startsWith('  ')).map(l => l.trim().split(/: (.*)/)));
  server = createServer((req, res) => {
    const path = new URL(req.url, URL_).pathname;
    const name = path === '/' ? 'index.html' : path.slice(1);
    try {
      const body = readFileSync(new URL(name, dist));
      res.writeHead(200, { ...headers, 'Content-Type': TYPES[name.split('.').pop()] || 'application/octet-stream' }).end(body);
    } catch { res.writeHead(404).end(); }
  }).listen(PORT);
  browser = await engine.launch();
});
after(async () => {
  await browser?.close();
  server?.closeAllConnections();
  server?.close();
});
beforeEach(async () => {
  context = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
  page = await context.newPage();
  errors = [];
  page.on('pageerror', e => errors.push(String(e)));
  page.on('console', m => m.type() === 'error' && !m.text().startsWith('Failed to load resource') && errors.push(m.text()));
  await page.goto(URL_);
});
afterEach(() => context.close());

const add = (name, buffer) => page.setInputFiles('#epub-input', [].concat(buffer).map((b, i) => ({ name: `${i}-${name}`, mimeType: 'application/epub+zip', buffer: b })));
const openFirst = async () => { await page.locator('.open').first().click(); await page.locator('#where:not(:empty)').waitFor(); };
const where = () => page.textContent('#where');
const shot = name => process.env.SHOTS && page.screenshot({ path: `${process.env.SHOTS}/${name}.png` });
/** The text at the reading line. */
const reading = () => page.evaluate(() => {
  const top = document.getElementById('scroller').getBoundingClientRect().top + 64;
  return [...document.querySelectorAll('#content p')].find(p => p.getBoundingClientRect().bottom > top)?.textContent.slice(0, 26);
});
const scrollTo = async y => { await page.evaluate(v => { document.getElementById('scroller').scrollTop = v; }, y); await page.waitForTimeout(500); };
const showBars = async () => { if (!await page.locator('#reader.bars').count()) await page.locator('#content').click({ position: { x: 150, y: await page.evaluate(() => document.getElementById('scroller').scrollTop + 200) } }); };

test('adds a book, reads it and remembers the exact place', async () => {
  await shot('1-empty');
  await add('a.epub', makeEpub());
  await openFirst();
  await shot('2-reader');
  assert.match(await where(), /^1 of 30/);
  await page.click('#next');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of'));
  await scrollTo(1500);
  const place = await reading();
  assert.match(place, /Chapter 2, paragraph (?!1\.)/);

  await page.reload();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of'));
  assert.equal(await reading(), place, 'after iOS closes and reopens the app');

  await showBars();
  await page.click('#open-look');
  for (let i = 0; i < 5; i++) await page.click('#larger');
  await page.click('#look [value=dark]');
  await shot('3-look');
  await page.click('#look [data-close]');
  assert.equal(await reading(), place, 'after changing the text size');
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), 'dark');

  await page.setViewportSize({ width: 844, height: 390 });
  await page.waitForTimeout(400);
  assert.equal(await reading(), place, 'after rotating');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForTimeout(400);
  assert.equal(await reading(), place, 'after rotating back');

  await page.click('#close-book');
  await page.locator('.ribbon').waitFor();
  assert.match(await page.textContent('.meta'), /Chapter 2/);
  await shot('4-library-dark');
  await openFirst();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of'));
  assert.equal(await reading(), place, 'after going back to the library');
  assert.deepEqual(errors, []);
});

test('finds chapters in a very long book', async () => {
  await add('long.epub', makeEpub({ chapters: 2500, ncx: true, title: 'Long & Winding'.replace('&', '&amp;') }));
  await page.locator('.open').waitFor({ timeout: 20000 });
  await openFirst();
  await page.click('#open-toc');
  assert.equal(await page.locator('#toc-list li').count(), 2500);
  await page.fill('#toc-filter', 'chapter 1999');
  await shot('5-toc');
  const start = Date.now();
  await page.click('#toc-list li:not([hidden]) button');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('1999 of'));
  assert.ok(Date.now() - start < 1500);
  await page.click('#open-toc');
  assert.match(await page.textContent('#toc-list [aria-current]'), /Chapter 1999/);
  assert.deepEqual(errors, []);
});

test('blocks scripts and remote content but keeps meaningful styling, images and links', async () => {
  const first = `<script>window.hacked=1</script><p onclick="window.hacked=1" class="thought">Thinking</p><p style="text-align:center">***</p>
    <img src="../images/cover.png" onerror="window.hacked=1" alt="map"/><img src="https://example.com/track.png" alt="remote"/><iframe src="https://example.com"/>
    <svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><script>window.hacked=1</script><image xlink:href="../images/cover.png"/></svg>
    <a id="note" href="javascript:window.hacked=1">bad</a><a class="go" href="ch%203.xhtml#x">note</a>`;
  await add('x.epub', makeEpub({ first }));
  await openFirst();
  const found = await page.evaluate(() => ({
    hacked: window.hacked, bad: document.querySelectorAll('#content :is(script,iframe,svg,[onclick],[onerror])').length,
    italic: getComputedStyle(document.querySelector('#content p')).fontStyle,
    colour: getComputedStyle(document.querySelector('#content p')).color !== 'rgb(255, 0, 0)',
    centred: getComputedStyle(document.querySelectorAll('#content p')[1]).textAlign,
    images: [...document.querySelectorAll('#content img')].map(i => i.src.split(':')[0]),
    badLink: document.querySelector('#c-note').hasAttribute('href'),
  }));
  assert.deepEqual(found, { hacked: undefined, bad: 0, italic: 'italic', colour: true, centred: 'center', images: ['blob', 'blob'], badLink: false });
  await page.click('#content a[data-path]');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('3 of'));
  await page.click('#return-link');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('1 of'));
  assert.deepEqual(errors, []);
});

test('reads broken chapters and adds missing chapter names', async () => {
  await add('x.epub', makeEpub({ headings: false, first: '<p>Loose<br>break &nbsp; and <b>unclosed</p><a id="empty"/>' }));
  await openFirst();
  assert.match(await page.textContent('#content'), /Loose/);
  assert.match(await page.textContent('#content'), /paragraph 40/);
  assert.match(await page.textContent('#content h2'), /Chapter 1/);
});

test('updating to a newer EPUB keeps the place', async () => {
  await add('a.epub', makeEpub({ chapters: 10 }));
  await openFirst();
  for (let c = 2; c <= 5; c++) {
    await page.click('#next');
    await page.waitForFunction(n => document.querySelector('#where').textContent.startsWith(`${n} of`), c);
  }
  await scrollTo(1200);
  const place = await reading();
  await showBars();
  await page.click('#close-book');
  await add('b.epub', makeEpub({ chapters: 20 }));
  await page.getByRole('button', { name: 'Update it' }).click();
  await page.waitForFunction(() => /^2\d%$/.test(document.querySelector('.ribbon')?.textContent));
  assert.equal(await page.locator('.book').count(), 1);
  await openFirst();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('5 of 20'));
  assert.equal(await reading(), place);
});

test('explains files it cannot open, and skips duplicates', async () => {
  const good = makeEpub();
  await add('mix.epub', [Buffer.from('not a zip'), makeEpub({ drm: true, title: 'Locked' }), good, good]);
  await page.locator('.open').waitFor();
  const message = await page.textContent('#import-status');
  assert.match(message, /isn't a readable EPUB/);
  assert.match(message, /copy-protected/);
  assert.equal(await page.locator('.book').count(), 1);
  await shot('6-problems');
});

test('saves progress to a file and restores it on a fresh device', async () => {
  const book = makeEpub();
  await add('a.epub', book);
  await openFirst();
  await page.click('#next');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of'));
  await page.click('#close-book');
  await page.click('#open-data');
  await page.evaluate(() => { navigator.canShare = undefined; });
  await shot('7-backup');
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const saved = readFileSync(await download.path());

  await page.click('#data [data-close]');
  await page.click('.more');
  await page.getByRole('button', { name: 'Remove from library' }).click();
  await page.getByRole('button', { name: 'Remove book', exact: true }).click();
  await page.locator('#empty').waitFor();
  await page.evaluate(() => localStorage.clear());
  await page.click('#open-data');
  await page.setInputFiles('#progress-input', { name: 'p.json', mimeType: 'application/json', buffer: Buffer.from('{}') });
  await page.getByText("isn't a progress file").waitFor();
  await page.setInputFiles('#progress-input', { name: 'p.json', mimeType: 'application/json', buffer: saved });
  await page.getByText('Restored 1 book.').waitFor();
  await page.click('#data [data-close]');
  await add('a.epub', book);
  await openFirst();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of'));
});

test('works offline, and offers new versions', async () => {
  await add('a.epub', makeEpub());
  await page.locator('.open').waitFor();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.reload();
  await openFirst();
  assert.match(await where(), /^1 of 30/);
  await context.setOffline(false);

  const sw = new URL('../dist/sw.js', import.meta.url);
  const original = readFileSync(sw, 'utf8');
  try {
    writeFileSync(sw, original.replace(/VERSION = '\w+'/, "VERSION = 'newer'"));
    await page.waitForTimeout(1500);
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await page.getByText('A new version is ready.').waitFor();
    await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Update', exact: true }).click()]);
    await page.waitForFunction(async () => (await caches.keys()).join() === 'newer');
  } finally {
    writeFileSync(sw, original);
  }
});

test('the strip behind the clock matches the page in every theme', async () => {
  await page.addStyleTag({ content: '#status-strip{display:block!important}' }).catch(() => {});
  await add('a.epub', makeEpub());
  await openFirst();
  for (const theme of ['sepia', 'dark', 'black', 'light', 'auto']) {
    await showBars();
    await page.click('#open-look');
    await page.click(`#look [value=${theme}]`);
    await page.evaluate(() => { document.querySelector('#status-strip').old = true; });
    await page.click('#look [data-close]');
    await page.waitForFunction(() => !document.querySelector('#status-strip').old);
    const colours = await page.evaluate(() => {
      const probe = document.createElement('i');
      probe.style.color = document.querySelector('meta[name=theme-color]').content;
      document.body.append(probe);
      const list = [getComputedStyle(probe).color, ...['#status-strip', '#reader', '#library', '.bar.top', 'body']
        .map(s => getComputedStyle(document.querySelector(s)).backgroundColor)];
      probe.remove();
      return list;
    });
    assert.equal(new Set(colours).size, 1, `${theme}: ${colours}`);
    await scrollTo(0);
    await scrollTo(712);
    await shot(`strip-${theme}`);
  }
});
