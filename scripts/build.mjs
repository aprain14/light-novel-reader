// Copies public/ to dist/, and fills in two things:
// - The page gets a list of every script, so browsers fetch them all at once. Otherwise they find each
//   one only after reading the script that imports it, and every step costs another trip to the server.
// - The service worker gets its file list, with a fingerprint of each file, and a version based on them.
//   Phones notice the new version and offer the update.
import { createHash } from 'node:crypto';
import { cpSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const from = join(root, 'public');
const to = join(root, 'dist');
rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });

const files = readdirSync(from, { recursive: true }).map(f => join(from, f)).filter(f => statSync(f).isFile()).sort();
const hash = data => createHash('sha256').update(data).digest('hex').slice(0, 12);
const served = file => relative(from, file).replaceAll('\\', '/');

const page = join(to, 'index.html');
const preloads = files.map(served).filter(f => f.startsWith('js/') && f !== 'js/theme.js')
  .map(f => `  <link rel="modulepreload" href="${f}">\n`).join('');
writeFileSync(page, readFileSync(page, 'utf8').replace('  <script type="module"', `${preloads}  <script type="module"`));

// Cloudflare redirects /index.html to /, and a redirected page can't be served offline, so cache "/" instead.
const cached = Object.fromEntries(files.map(served).filter(f => !['_headers', 'sw.js'].includes(f))
  .map(f => [f === 'index.html' ? '/' : `/${f}`, hash(readFileSync(join(to, f)))]));

const sw = join(to, 'sw.js');
const source = readFileSync(sw, 'utf8');
const version = hash(source + JSON.stringify(cached));
writeFileSync(sw, source.replace("'__VERSION__'", `'${version}'`).replace("{ '__FILE__': '__FINGERPRINT__' }", JSON.stringify(cached)));
console.log(`Built ${Object.keys(cached).length} files, version ${version}`);
