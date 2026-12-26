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
let asked = []; // Files the server was asked for.

const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', png: 'image/png', woff2: 'font/woff2', webmanifest: 'application/manifest+json' };
const dist = new URL('../dist/', import.meta.url);

before(async () => {
  execFileSync('node', [fileURLToPath(new URL('../scripts/build.mjs', import.meta.url))]);
  // Send the same security headers as the live site.
  const headers = Object.fromEntries(readFileSync(new URL('_headers', dist), 'utf8').split('\n')
    .filter(l => l.startsWith('  ')).map(l => l.trim().split(/: (.*)/)));
  server = createServer((req, res) => {
    const path = new URL(req.url, URL_).pathname;
    const name = path === '/' ? 'index.html' : path.slice(1);
    asked.push(name);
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
  await shot('toc-search');
  await page.click('#toc-list li:not([hidden]) button');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('1999 of'));
  assert.ok(Date.now() - start < 1500);
  await page.click('#open-toc');
  assert.match(await page.textContent('#toc-list [aria-current]'), /Chapter 1999/);
  const now = await page.locator('#toc-list [aria-current]').boundingBox();
  assert.ok(now.y > 200 && now.y < 800, `the current chapter is in view, at ${now.y}`);
  await shot('toc-long');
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

test('the progress line fills through the chapter, and shows only with the bars', async () => {
  await add('a.epub', makeEpub());
  await openFirst();
  const filled = () => page.evaluate(() => Number(document.getElementById('line').style.getPropertyValue('--done')));
  assert.equal(await filled(), 0);
  await scrollTo(2000);
  assert.equal(await page.locator('#line').isVisible(), false, 'hidden while reading');
  await showBars();
  await page.locator('#line').waitFor({ state: 'visible' }); // A tap brings it back.
  await page.waitForTimeout(250);
  await shot('line');
  const part = await filled();
  assert.ok(part > 0.2 && part < 0.6);
  assert.equal(await page.textContent('#where'), '1 of 30 · 1%', 'the line has no numbers of its own');
  await page.locator('#line').click({ position: { x: 380, y: 1 }, force: true });
  await page.waitForTimeout(300);
  assert.equal(await filled(), part, 'tapping it does nothing');
  await page.evaluate(() => { const end = document.querySelector('.chapter').getBoundingClientRect().bottom; document.getElementById('scroller').scrollTop += end - innerHeight + 5; });
  await page.waitForTimeout(400);
  assert.equal(await filled(), 1);
  await showBars();
  await page.click('#next');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('2 of'));
  assert.equal(await filled(), 0, 'starts again in the next chapter');
  assert.deepEqual(errors, []);
});

test('all four fonts load, work offline and keep the place', async () => {
  await add('a.epub', makeEpub({ first: '<p><i>Slanted</i> <b>heavy</b></p>' }));
  await openFirst();
  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.reload();
  await page.locator('#where:not(:empty)').waitFor(); // It reopens the book by itself.
  await scrollTo(1500);
  const place = await reading();
  for (const font of ['literata', 'atkinson', 'sans', 'serif']) {
    await showBars();
    await page.click('#open-look');
    await page.click(`#look [value=${font}]`);
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(100);
    if (font === 'atkinson') await shot('fonts');
    await page.click('#look [data-close]');
    assert.equal(await reading(), place, font);
    await shot(`font-${font}`);
  }
  const loaded = await page.evaluate(() => [...document.fonts].filter(f => f.status === 'loaded').map(f => f.family));
  assert.ok(loaded.includes('Literata') && loaded.includes('Atkinson'));
  assert.deepEqual(errors, []);
});

const setting = async (name, on) => {
  await showBars();
  await page.click('#open-settings');
  await page.locator(`[data-toggle=${name}]`).setChecked(on);
  await page.click('#settings [data-close]');
};
const title = () => page.textContent('#bar-title');
/** Scrolls like a finger would, in small steps, until a chapter comes up. */
const scrollInto = chapter => page.evaluate(async n => {
  const scroller = document.getElementById('scroller');
  for (let i = 0; i < 400; i++) {
    if (document.getElementById('where').textContent.startsWith(`${n} of`)) return true;
    scroller.scrollTop += 300;
    await new Promise(done => setTimeout(done, 16));
  }
  return false;
}, chapter);

test('continuous scroll carries on into the next chapters and remembers the place', async () => {
  await add('a.epub', makeEpub({ chapters: 12 }));
  await openFirst();
  assert.equal(await page.locator('.chapter-end').isVisible(), false);
  assert.ok(await scrollInto(4));
  await page.waitForTimeout(400);
  assert.match(await title(), /^Chapter 4/);
  await scrollTo(await page.evaluate(() => document.getElementById('scroller').scrollTop + 900));
  const place = await page.evaluate(() => {
    const top = document.getElementById('scroller').getBoundingClientRect().top + 64;
    return [...document.querySelectorAll('.chapter p')].find(p => p.getBoundingClientRect().bottom > top).textContent.slice(0, 26);
  });
  assert.match(place, /^Chapter 4/);
  await showBars();
  await page.waitForTimeout(250);
  await shot('settings-bars');
  await page.click('#open-settings');
  await shot('settings');
  await page.click('#settings [data-close]');

  // Changing the text size reflows every loaded chapter, and must not move the page.
  const here = () => page.evaluate(() => {
    const top = document.getElementById('scroller').getBoundingClientRect().top + 64;
    return [...document.querySelectorAll('.chapter p')].find(p => p.getBoundingClientRect().bottom > top).textContent.slice(0, 26);
  });
  await page.click('#open-look');
  for (let i = 0; i < 3; i++) await page.click('#larger');
  await page.click('#look [data-close]');
  assert.equal(await here(), place);

  const top = () => page.evaluate(t => [...document.querySelectorAll('.chapter p')].find(p => p.textContent.startsWith(t)).getBoundingClientRect().top, place);
  const before = await top();
  await setting('continuous', false);
  assert.equal(await here(), place, 'turning it off keeps the place');
  assert.ok(Math.abs(await top() - before) < 2, 'to the line');
  assert.equal(await page.locator('.chapter').count(), 1);
  assert.equal(await page.locator('.chapter-end').isHidden(), false);
  await setting('continuous', true);
  assert.equal(await here(), place, 'and so does turning it back on');
  assert.ok(await page.locator('.chapter').count() > 1);

  await page.reload();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('4 of'));
  assert.equal(await here(), place, 'after reopening');

  assert.ok(await scrollInto(12));
  await scrollTo(999999);
  assert.equal(await page.locator('#end-note').isVisible(), true);
  await showBars();
  assert.match(await where(), /^12 of 12 · 100%/);
  assert.deepEqual(errors, []);
});

test('a place at the very end of a chapter is restored', async () => {
  await add('a.epub', makeEpub({ chapters: 5 }));
  await openFirst();
  // The last line of chapter 1 sits at the reading line, with chapter 2 filling the screen.
  await page.evaluate(() => {
    const last = [...document.querySelectorAll('.chapter')][0].lastElementChild;
    document.getElementById('scroller').scrollTop += last.getBoundingClientRect().bottom - 64 - 20;
  });
  await page.waitForTimeout(500);
  assert.match(await reading(), /Chapter 1, paragraph 40/);
  await page.reload();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('1 of'));
  assert.match(await reading(), /Chapter 1, paragraph 40/);
});

test('long sessions drop old chapters without moving the page', async () => {
  await add('a.epub', makeEpub({ chapters: 15 }));
  await openFirst();
  assert.ok(await scrollInto(9));
  await page.waitForTimeout(400);
  const before = await page.evaluate(() => {
    const read = () => { const p = [...document.querySelectorAll('.chapter p')].find(e => e.getBoundingClientRect().bottom > 64); return [p.textContent.slice(0, 26), Math.round(p.getBoundingClientRect().top)]; };
    const first = read();
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    return { first, second: read(), chapter: document.querySelector('.chapter').textContent.trim().slice(0, 9) };
  });
  assert.equal(before.first[0], before.second[0]);
  assert.ok(Math.abs(before.first[1] - before.second[1]) <= 1);
  assert.equal(before.chapter, 'Chapter 4');
});

test('the screen stays on while reading, unless turned off', async () => {
  await page.addInitScript(() => {
    window.held = 0;
    Object.defineProperty(navigator, 'wakeLock', { value: { request: async () => {
      window.held++;
      return { released: false, async release() { if (!this.released) { this.released = true; window.held--; } } };
    } } });
  });
  await page.reload();
  await add('a.epub', makeEpub());
  const held = () => page.evaluate(() => window.held);
  await page.locator('.open').waitFor();
  assert.equal(await held(), 0, 'not in the library');
  await openFirst();
  assert.equal(await held(), 1);
  await setting('awake', false);
  assert.equal(await held(), 0);
  await scrollTo(500);
  assert.equal(await held(), 0);
  await setting('awake', true);
  assert.equal(await held(), 1);
  await page.click('#close-book');
  await page.locator('#library').waitFor();
  assert.equal(await held(), 0);
  await page.reload();
  await openFirst();
  assert.equal(await page.locator('[data-toggle=awake]').isChecked(), true);
  assert.deepEqual(errors, []);
});

/** Pretends some time has passed. */
const wait = minutes => page.evaluate(m => { const now = Date.now; const extra = m * 60000; Date.now = () => now() + extra; }, minutes);
const facts = async title => {
  await page.getByRole('button', { name: `Options for ${title}` }).click();
  const found = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll('#ask-facts div')].map(d => [d.children[0].textContent, d.children[1].textContent])));
  return found;
};
const cancel = () => page.locator('#ask-actions').getByText('Cancel').click();
const pick = async (menu, value) => { await page.click(`#${menu}-now`); await page.click(`#${menu} [value=${value}]`); };
const titles = () => page.evaluate(() => [...document.querySelectorAll('.book b')].map(b => b.textContent));

test('sorts and filters the library', async () => {
  for (const [title, author] of [['Volume 10', 'Zed'], ['Volume 2', 'Ada'], ['apple', 'Moe']]) {
    await add('a.epub', makeEpub({ title, author, chapters: 3 }));
    await page.locator('.open', { hasText: title }).waitFor();
  }
  const sort = async by => { await pick('sort', by); await page.waitForTimeout(150); return titles(); };
  const filter = async by => { await pick('filter', by); await page.waitForTimeout(150); return titles(); };
  assert.deepEqual(await sort('added'), ['apple', 'Volume 2', 'Volume 10']);
  assert.deepEqual(await sort('title'), ['apple', 'Volume 2', 'Volume 10'], '2 comes before 10');
  assert.deepEqual(await sort('author'), ['Volume 2', 'apple', 'Volume 10']);

  const openBook = async title => { await page.locator('.open', { hasText: title }).click(); await page.locator('#where:not(:empty)').waitFor(); };
  await openBook('Volume 10');
  await page.click('#close-book');
  await openBook('Volume 2');
  await scrollInto(3);
  await scrollTo(999999);
  await showBars();
  await page.click('#close-book');
  await page.locator('.ribbon', { hasText: '100%' }).waitFor();
  assert.deepEqual(await sort('progress'), ['Volume 2', 'Volume 10', 'apple']);
  assert.deepEqual(await filter('finished'), ['Volume 2']);
  assert.deepEqual(await filter('reading'), ['Volume 10']);
  assert.deepEqual(await filter('new'), ['apple']);
  assert.deepEqual(await filter('hold'), []);
  await page.getByText('No books on hold').waitFor();
  await shot('no-matches');
  await page.click('#show-all');
  await page.locator('.book').nth(2).waitFor();
  await shot('arrange');

  await facts('Volume 10');
  await page.getByRole('button', { name: 'Put on hold' }).click();
  await page.getByText('On hold · Chapter 1').waitFor();
  assert.deepEqual(await filter('hold'), ['Volume 10']);
  await page.reload();
  await page.locator('.book').waitFor();
  assert.deepEqual(await titles(), ['Volume 10'], 'the choice is remembered');

  // Reading it again takes it off hold, but only opening it does not.
  await openBook('Volume 10');
  await page.click('#close-book');
  await page.locator('#library').waitFor();
  assert.deepEqual(await titles(), ['Volume 10']);
  await openBook('Volume 10');
  await scrollTo(900);
  await showBars();
  await page.click('#close-book');
  await page.getByText('No books on hold').waitFor();

  await add('a.epub', makeEpub({ title: 'Brand New', chapters: 2 }));
  await page.locator('.open', { hasText: 'Brand New' }).waitFor();
  assert.equal(await page.textContent('#filter-now'), 'All books', 'a new book is never hidden by the filter');
  assert.deepEqual(errors, []);
});

test('counts reading time and chapters for each book', async () => {
  await add('a.epub', makeEpub({ chapters: 5 }));
  await page.locator('.open').waitFor();
  assert.deepEqual(await facts('The Lantern Road'), { 'Chapters read': '0 of 5', 'Time read': 'None yet' });
  await cancel();
  await openFirst();
  for (const y of [300, 600, 900]) { await wait(1); await scrollTo(y); }
  await wait(45); // Asleep: only two minutes of this count.
  await scrollTo(1200);
  await scrollInto(3);
  await page.waitForTimeout(400);
  await showBars();
  await page.click('#close-book');
  await page.locator('.ribbon').waitFor();
  const first = await facts('The Lantern Road');
  assert.deepEqual(first, { 'Chapters read': '2 of 5', 'Time read': '5 min' });
  await cancel();

  // Time from earlier days adds up.
  await page.evaluate(() => {
    const key = Object.keys(localStorage).find(k => k.startsWith('stats:'));
    const record = JSON.parse(localStorage.getItem(key));
    const day = back => { const d = new Date(); d.setDate(d.getDate() - back); return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map(n => String(n).padStart(2, '0')).join('-'); };
    for (const back of [1, 2, 5, 6, 7, 8]) record.days[day(back)] = 3600;
    record.days[day(3)] = 5;
    localStorage.setItem(key, JSON.stringify(record));
  });
  const later = await facts('The Lantern Road');
  assert.deepEqual(later, { 'Chapters read': '2 of 5', 'Time read': '6 h 5 min' });
  await shot('stats');
  await cancel();

  // A newer EPUB of the same novel keeps them, and so does a progress file.
  await add('b.epub', makeEpub({ chapters: 9 }));
  await page.getByRole('button', { name: 'Update it' }).click();
  await page.getByText('1 updated').waitFor();
  assert.deepEqual(await facts('The Lantern Road'), { ...later, 'Chapters read': '2 of 9' });
  await cancel();
  await page.click('#open-data');
  await page.evaluate(() => { navigator.canShare = undefined; });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const file = { name: 'p.json', mimeType: 'application/json', buffer: readFileSync(await download.path()) };
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (/^(stats|progress):/.test(k)) localStorage.removeItem(k); });
  for (let i = 0; i < 2; i++) { await page.setInputFiles('#progress-input', file); await page.waitForTimeout(300); }
  await page.click('#data [data-close]');
  assert.deepEqual(await facts('The Lantern Road'), { ...later, 'Chapters read': '2 of 9' }, 'restoring twice does not double anything');
  assert.deepEqual(errors, []);
});

test('sorting, filtering and holding never wait for storage or redraw unchanged books', async () => {
  for (const title of ['One', 'Two', 'Three']) {
    await add('a.epub', makeEpub({ title, chapters: 3 }));
    await page.locator('.open', { hasText: title }).waitFor();
  }
  await page.waitForTimeout(300);
  await page.evaluate(() => {
    window.reads = 0;
    const real = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (...args) { window.reads++; return real.apply(this, args); };
    window.kept = [...document.querySelectorAll('.book')];
    window.pictures = [...document.querySelectorAll('.cover img')];
  });
  await pick('sort', 'title');
  await pick('filter', 'finished');
  await pick('filter', 'all');
  await page.waitForFunction(() => document.querySelectorAll('.book').length === 3);
  assert.deepEqual(await titles(), ['One', 'Three', 'Two']);
  assert.ok(await page.evaluate(() => window.kept.every(card => card.isConnected)));
  await facts('Two');
  await page.waitForFunction(() => /KB$/.test(document.getElementById('ask-body').textContent));
  await page.getByRole('button', { name: 'Put on hold' }).click();
  await page.locator('.meta').getByText('On hold').waitFor();
  assert.equal(await page.evaluate(() => window.reads), 0);
  assert.equal(await page.evaluate(() => window.kept.filter(card => card.isConnected).length), 2, 'only the held book is redrawn');
  assert.ok(await page.evaluate(() => window.pictures.every(img => img.isConnected)), 'and its cover is reused');
  assert.deepEqual(errors, []);
});

test('the show and sort menus keep up with quick taps', async () => {
  for (const title of ['One', 'Two']) {
    await add('a.epub', makeEpub({ title, chapters: 2 }));
    await page.locator('.open', { hasText: title }).waitFor();
  }
  await page.waitForTimeout(200);
  // Real taps with no pause at all between them.
  const spots = await page.evaluate(() => {
    const middle = el => { const b = el.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const spot = {};
    for (const id of ['filter', 'sort']) {
      const list = document.querySelector(`#${id} .options`);
      spot[id] = middle(document.querySelector(`#${id}-now`));
      list.hidden = false;
      for (const o of list.children) spot[o.value] = middle(o);
      list.hidden = true;
    }
    return spot;
  });
  const tap = name => page.touchscreen.tap(...spots[name]);
  for (const name of ['sort', 'title', 'sort', 'author', 'filter', 'hold', 'filter', 'all', 'sort', 'progress']) await tap(name);
  assert.equal(await page.textContent('#sort-now'), 'Progress');
  assert.equal(await page.textContent('#filter-now'), 'All books');
  await tap('sort');
  await shot('picker');
  await tap('filter'); // Straight from one open menu to the other.
  assert.deepEqual(await page.evaluate(() => ['sort', 'filter'].map(id => document.querySelector(`#${id} .options`).hidden)), [true, false]);
  await page.touchscreen.tap(100, 600); // A book is here.
  assert.equal(await page.locator('.options:visible').count(), 0);
  assert.equal(await page.locator('#reader').isVisible(), false, 'closing the menu does not open the book behind it');
  await page.touchscreen.tap(100, 400);
  await page.locator('#reader').waitFor();
  await page.click('#close-book');

  await page.locator('#sort-now').press('Enter');
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Enter');
  assert.equal(await page.textContent('#sort-now'), 'Author');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('.options:visible').count(), 0);
  assert.deepEqual(errors, []);
});

/** Presses at a point for a while, as a finger would. */
const press = async (x, y, ms) => {
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await page.waitForTimeout(ms);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
};
/** The middle of the gap after a paragraph that's on the screen. */
const gapAfter = text => page.evaluate(t => {
  const all = [...document.querySelectorAll('.chapter p')];
  const i = all.findIndex(p => p.textContent.includes(t));
  return (all[i].getBoundingClientRect().bottom + all[i + 1].getBoundingClientRect().top) / 2;
}, text);
const marked = () => page.evaluate(() => [...document.querySelectorAll('.mark.on')].map(m => m.previousElementSibling.textContent.slice(0, 25)));
const tops = () => page.evaluate(() => [...document.querySelectorAll('.chapter p')].slice(0, 80).map(p => Math.round(p.getBoundingClientRect().top)));

test('bookmark mode shows a line in every gap, and bookmarks stay in reading mode', async () => {
  await add('a.epub', makeEpub({ chapters: 6 }));
  await openFirst();
  const before = await tops();
  await page.click('#open-settings');
  await shot('marks-settings');
  await page.click('#start-marking');
  assert.equal(await page.locator('.chapter').first().locator('.mark').count(), 40, 'one line for each gap: a heading and 40 paragraphs');
  assert.deepEqual(await tops(), before, 'the text does not move');
  await page.locator('.mark-line').nth(2).click();
  assert.deepEqual(await marked(), ['Chapter 1, paragraph 2. T']);
  await shot('marks-mode');
  const exit = await page.locator('#exit-marking').boundingBox();
  const gear = await page.locator('#open-settings').boundingBox();
  assert.ok(exit.y >= gear.y + gear.height && exit.x > 280, 'exit sits at the top right, below settings');
  // Chapters that load later get lines too, and exit stays in reach.
  await scrollInto(3);
  await page.waitForTimeout(300);
  assert.ok(await page.locator('.chapter').nth(2).locator('.mark').count() >= 40);
  await page.click('#exit-marking');
  assert.equal(await page.locator('.mark').count(), 1);
  await scrollTo(0);
  for (const theme of ['light', 'sepia', 'dark', 'black']) {
    await page.evaluate(t => window.applyTheme(t), theme);
    await shot(`marks-${theme}`);
  }
  await page.reload();
  await page.locator('.mark-remove').waitFor();
  assert.deepEqual(await marked(), ['Chapter 1, paragraph 2. T']);
  await page.getByRole('button', { name: 'Remove bookmark' }).click();
  assert.equal(await page.locator('.mark').count(), 0);
  await page.reload();
  await page.locator('.chapter').first().waitFor();
  assert.equal(await page.locator('.mark').count(), 0);
  assert.deepEqual(errors, []);
});

test('holding down between paragraphs adds and removes a bookmark', async () => {
  await add('a.epub', makeEpub({ chapters: 3 }));
  await openFirst();
  const y = await gapAfter('paragraph 3.');
  await press(200, y, 700);
  assert.deepEqual(await marked(), ['Chapter 1, paragraph 3. T']);
  assert.ok(await page.locator('#reader.bars').count(), 'letting go does not hide the bars');
  await press(200, y + 8, 700);
  assert.deepEqual(await marked(), [], 'holding again removes it, even slightly off the line');
  await press(200, y, 150);
  assert.deepEqual(await marked(), [], 'a short tap does not');
  await press(200, y - 60, 700);
  assert.deepEqual(await marked(), [], 'and neither does holding on the text');

  // Scrolling from a gap is still scrolling.
  const cdp = await context.newCDPSession(page);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 200, y }] });
  for (let moved = 10; moved <= 200; moved += 10) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 200, y: y - moved }] });
    await page.waitForTimeout(30); // Takes longer in all than a hold does.
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.deepEqual(await marked(), []);
  assert.ok(await page.evaluate(() => document.getElementById('scroller').scrollTop > 100));

  assert.equal(await page.evaluate(() => {
    getSelection().selectAllChildren(document.querySelector('.chapter p'));
    return getSelection().toString().slice(0, 22);
  }), 'Chapter 1, paragraph 1', 'text can still be selected');
  assert.deepEqual(errors, []);
});

test('bookmarks and the saved place survive each other, a newer EPUB and a backup', async () => {
  await add('a.epub', makeEpub({ chapters: 4 }));
  await openFirst();
  await press(200, await gapAfter('paragraph 2.'), 700);
  await scrollTo(2000);
  const place = await reading();
  await showBars();
  await page.click('#open-settings');
  await page.click('#start-marking');
  await scrollTo(2300);
  await scrollTo(2000);
  await page.reload();
  await page.locator('.mark-remove').first().waitFor();
  assert.equal(await reading(), place, 'the lines do not shift the saved place');

  // The newer file has an extra paragraph near the start.
  await showBars();
  await page.click('#close-book');
  await add('b.epub', makeEpub({ chapters: 8, first: '<p>A new translator note.</p>' }));
  await page.getByRole('button', { name: 'Update it' }).click();
  await page.getByText('1 updated').waitFor();
  await openFirst();
  await page.locator('.mark-remove').first().waitFor();
  assert.deepEqual(await marked(), ['Chapter 1, paragraph 2. T']);

  await showBars();
  await page.click('#close-book');
  await page.click('#open-data');
  await page.evaluate(() => { navigator.canShare = undefined; });
  const [download] = await Promise.all([page.waitForEvent('download'), page.click('#export')]);
  const file = { name: 'p.json', mimeType: 'application/json', buffer: readFileSync(await download.path()) };
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('stats:')) localStorage.removeItem(k); });
  await page.setInputFiles('#progress-input', file);
  await page.getByText(/^Restored/).waitFor();
  await page.click('#data [data-close]');
  await openFirst();
  await page.locator('.mark-remove').first().waitFor();
  assert.deepEqual(await marked(), ['Chapter 1, paragraph 2. T']);
  assert.deepEqual(errors, []);
});

test('jumps to bookmarks from the list, and undoes a removal', async () => {
  await add('a.epub', makeEpub({ chapters: 9 }));
  await openFirst();
  await page.click('#open-toc');
  await page.click('#toc-tabs [value=bookmarks]');
  await page.getByText('No bookmarks in this book yet').waitFor();
  await page.click('#toc [data-close]');
  await press(200, await gapAfter('paragraph 4.'), 700);
  await page.click('#open-toc');
  await page.click('#toc-list button >> text=/^Chapter 7/');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('7 of'));
  await scrollTo(3000);
  await press(200, await page.evaluate(() => {
    const p = [...document.querySelectorAll('.chapter p')].find(e => e.getBoundingClientRect().bottom > 300);
    return (p.getBoundingClientRect().bottom + p.nextElementSibling.getBoundingClientRect().top) / 2;
  }), 700);
  const [second] = await marked();
  await showBars();
  await page.click('#open-toc');
  await page.click('#toc-tabs [value=bookmarks]');
  await page.waitForTimeout(100);
  await shot('mark-list');
  const list = await page.locator('#mark-list button').allTextContents();
  assert.equal(list.length, 2);
  assert.match(list[0], /Chapter 1, paragraph 4.*Chapter 1: /);
  assert.ok(list[1].includes(second));
  await page.locator('#mark-list button').first().click();
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('1 of'));
  const spot = await page.evaluate(() => document.querySelector('.mark.on').getBoundingClientRect().top);
  assert.ok(spot > 64 && spot < 300, `the bookmark is on the screen, at ${spot}`);
  await page.click('#return-link');
  await page.waitForFunction(() => document.querySelector('#where').textContent.startsWith('7 of'));
  assert.deepEqual(await marked(), [second]);

  await page.getByRole('button', { name: 'Remove bookmark' }).click();
  assert.deepEqual(await marked(), []);
  await shot('mark-undo');
  await page.getByRole('button', { name: 'Undo' }).click();
  assert.deepEqual(await marked(), [second]);
  await page.reload();
  await page.locator('.mark-remove').first().waitFor();
  assert.deepEqual(await marked(), [second]);
  assert.deepEqual(errors, []);
});

test('a fast scroll stops when a bookmark reaches the middle of the screen', async () => {
  await add('a.epub', makeEpub({ chapters: 5 }));
  await openFirst();
  const cdp = await context.newCDPSession(page);
  const touch = (type, y) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: y === undefined ? [] : [{ x: 200, y }] });
  const swipe = async (by, steps, pause) => {
    const from = by < 0 ? 700 : 150;
    await touch('touchStart', from);
    for (let n = 1; n <= steps; n++) { await touch('touchMove', from + (by * n) / steps); await page.waitForTimeout(pause); }
    await touch('touchEnd');
    await page.waitForTimeout(1200);
  };
  const flick = by => swipe(by, 8, 8);
  const drag = by => swipe(by, 60, 16);
  /** How far each bookmark is below the middle of the screen. */
  const offsets = () => page.evaluate(() => [...document.querySelectorAll('.mark.on .mark-line')].map(l => {
    const box = l.getBoundingClientRect();
    return Math.round(box.top + box.height / 2 - 422);
  }));
  const top = () => page.evaluate(() => document.getElementById('scroller').scrollTop);
  const bookmark = async n => {
    await scrollTo(await page.evaluate(t => {
      const p = [...document.querySelectorAll('.chapter p')].find(e => e.textContent.includes(t));
      return document.getElementById('scroller').scrollTop + p.getBoundingClientRect().top - 300;
    }, `Chapter 1, paragraph ${n}.`));
    await press(200, await gapAfter(`Chapter 1, paragraph ${n}.`), 700);
  };
  await bookmark(7);
  await bookmark(9);
  assert.equal((await marked()).length, 2);
  await scrollTo(0);
  await page.evaluate(() => { document.getElementById('scroller').scrollTop += document.querySelector('.mark.on').getBoundingClientRect().top - 422 - 250; });
  await page.waitForTimeout(400);
  const start = await top();

  await flick(-500);
  assert.ok(Math.abs((await offsets())[0]) <= 1, `stops at the first, ${await offsets()}`);
  await flick(-500);
  assert.ok(Math.abs((await offsets())[1]) <= 1, `the next swipe goes on to the second, ${await offsets()}`);
  await flick(-500);
  assert.ok((await offsets())[1] < -300, `and then past it, ${await offsets()}`);
  await scrollTo(await top() + (await offsets())[1] + 250);
  await flick(500);
  assert.ok(Math.abs((await offsets())[1]) <= 1, `it works upwards too, ${await offsets()}`);

  await scrollTo(start);
  await drag(-450);
  assert.ok((await offsets())[0] < -100, `a slow scroll passes by, ${await offsets()}`);
  await scrollTo(start);
  await scrollTo(start + 1000);
  assert.equal(await top(), start + 1000, 'and so does the app moving the page');

  await scrollTo(start);
  await page.mouse.move(200, 400);
  for (let n = 0; n < 12; n++) { await page.mouse.wheel(0, 120); await page.waitForTimeout(16); }
  await page.waitForTimeout(500);
  assert.ok(Math.abs((await offsets())[0]) <= 1, `a trackpad stops too, ${await offsets()}`);
  assert.equal(await page.locator('.caught').count(), 0);
  assert.deepEqual(errors, []);
});

test("what's new shows once after an update, and never to someone new", async () => {
  const news = page.locator('#news');
  await page.waitForFunction(() => localStorage.getItem('news'));
  assert.equal(await news.isVisible(), false, 'not on a first visit');
  await page.reload();
  await page.waitForTimeout(400);
  assert.equal(await news.isVisible(), false);

  // Someone updating from before the pop-up existed, in the middle of a book.
  await add('a.epub', makeEpub({ chapters: 3 }));
  await openFirst();
  const seen = await page.evaluate(() => { const id = localStorage.getItem('news'); localStorage.removeItem('news'); return id; });
  await page.reload();
  await news.waitFor();
  assert.ok(await news.locator('li').count() > 0);
  const box = await news.boundingBox();
  assert.ok(box.x >= 0 && box.y > 60 && box.x + box.width <= 390 && box.y + box.height < 784, 'fits on the screen');
  for (const theme of ['light', 'sepia', 'dark', 'black']) {
    await page.evaluate(t => window.applyTheme(t), theme);
    await shot(`news-${theme}`);
  }
  await page.reload();
  await news.waitFor(); // It was never closed.
  await news.getByRole('button', { name: 'Close' }).click();
  assert.equal(await news.isVisible(), false);
  await page.waitForFunction(id => localStorage.getItem('news') === id, seen);
  assert.match(await where(), /^1 of 3/, 'the book is still open behind it');
  await page.reload();
  await page.locator('#where:not(:empty)').waitFor();
  await page.waitForTimeout(400);
  assert.equal(await news.isVisible(), false, 'closed for good');
  assert.deepEqual(errors, []);
});

test('the library is on the screen when iOS takes its picture for swiping back', async () => {
  await add('a.epub', makeEpub({ chapters: 3 }));
  await page.locator('.open').waitFor();
  await context.addInitScript(() => {
    const push = history.pushState;
    window.pushes = [];
    history.pushState = function (...args) {
      window.pushes.push(!document.getElementById('library').hidden && document.querySelectorAll('.open').length === 1);
      return push.apply(this, args);
    };
  });
  await page.reload();
  await openFirst();
  assert.deepEqual(await page.evaluate(() => window.pushes), [true]);
  await page.goBack();
  await page.locator('.open').waitFor();
  assert.equal(await page.locator('#reader').isVisible(), false);
  await page.goForward();
  await page.locator('.chapter').first().waitFor();
  await page.goBack();
  await page.locator('.open').waitFor();

  // Reopening the app in the middle of a book.
  await openFirst();
  await page.reload();
  await page.locator('.chapter').first().waitFor();
  assert.deepEqual(await page.evaluate(() => window.pushes), [true]);
  await page.goBack();
  await page.locator('.open').waitFor();

  // A book that fails while it's opening leaves you in the library.
  await page.evaluate(() => {
    const content = document.getElementById('content');
    content.replaceChildren = () => { delete content.replaceChildren; throw new Error('broken'); };
  });
  await page.locator('.open').first().click();
  await page.getByText("That book couldn't be opened").waitFor();
  await page.locator('.open').waitFor();
  assert.equal(await page.locator('#reader').isVisible(), false);
  assert.equal(await page.evaluate(() => history.state), null);
  await openFirst(); // And it can be tried again.
});

test('a library saved by the older app opens, with nothing lost', async () => {
  await add('a.epub', makeEpub({ title: 'Kept', chapters: 3 }));
  await page.locator('.open').waitFor();
  // Puts the database back to how the older version left it.
  await page.route('**/*.js', route => route.abort());
  await page.evaluate(async () => { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); });
  await page.reload();
  await page.evaluate(async () => {
    const done = req => new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = req.onblocked = reject; });
    const now = await done(indexedDB.open('light-novel-reader'));
    const read = name => done(now.transaction(name).objectStore(name).getAll());
    const [[book], [file]] = [await read('books'), await read('files')];
    now.close();
    await done(indexedDB.deleteDatabase('light-novel-reader'));
    const open = indexedDB.open('light-novel-reader', 1);
    open.onupgradeneeded = () => {
      open.result.createObjectStore('books', { keyPath: 'id' }).put(book);
      open.result.createObjectStore('files').put(file, book.id);
    };
    (await done(open)).close();
  });
  await page.unroute('**/*.js');
  errors = [];
  await page.reload();
  await page.locator('.open', { hasText: 'Kept' }).waitFor();
  await openFirst();
  assert.match(await where(), /^1 of 3/);
  assert.deepEqual(errors, []);
});

test('an update downloads only the files that changed', async () => {
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  const css = new URL('style.css', dist);
  const sw = new URL('sw.js', dist);
  const [oldCss, oldSw] = [css, sw].map(f => readFileSync(f, 'utf8'));
  asked = [];
  try {
    writeFileSync(css, `${oldCss}\nbody{--updated:1}`);
    writeFileSync(sw, oldSw.replace(/VERSION = '\w+'/, "VERSION = 'newer'").replace(/("\/style.css":")\w+/, '$1changed'));
    await page.evaluate(async () => (await navigator.serviceWorker.getRegistration()).update());
    await page.getByText('A new version is ready.').waitFor();
    assert.deepEqual(asked.filter(f => f !== 'sw.js' && !f.startsWith('api/')), ['style.css']);
    await Promise.all([page.waitForEvent('load'), page.getByRole('button', { name: 'Update', exact: true }).click()]);
    assert.equal(await page.evaluate(() => getComputedStyle(document.body).getPropertyValue('--updated')), '1');
    await page.waitForFunction(async () => (await caches.keys()).join() === 'newer');
    // Every file made it across, so it still works offline.
    await context.setOffline(true);
    await page.reload();
    await page.locator('#empty').waitFor();
    assert.equal(await page.evaluate(async () => (await (await caches.open('newer')).keys()).length),
      Object.keys(JSON.parse(oldSw.match(/FILES = (\{.*?\})/)[1])).length + 1);
  } finally {
    writeFileSync(css, oldCss);
    writeFileSync(sw, oldSw);
  }
});
