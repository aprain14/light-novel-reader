// Copies public/ to dist/ and gives the service worker its file list and a version based on
// the files' contents. Phones notice the new version and offer the update.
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
const hash = createHash('sha256');
for (const file of files) hash.update(relative(from, file)).update(readFileSync(file));
const version = hash.digest('hex').slice(0, 12);

// Cloudflare redirects /index.html to /, and a redirected page can't be served offline, so cache "/" instead.
const cached = files.map(f => `/${relative(from, f).replaceAll('\\', '/')}`)
  .filter(f => !['/_headers', '/sw.js'].includes(f))
  .map(f => (f === '/index.html' ? '/' : f));

const sw = join(to, 'sw.js');
writeFileSync(sw, readFileSync(sw, 'utf8').replace("'__VERSION__'", `'${version}'`).replace("['__FILES__']", JSON.stringify(cached)));
console.log(`Built ${cached.length} files, version ${version}`);
