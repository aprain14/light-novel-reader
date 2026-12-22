// Opens EPUB files: the zip container, the package document and the table of contents.
import { unzipSync } from './vendor/fflate.js';

export class EpubError extends Error {}

export function openZip(buffer) {
  const bytes = new Uint8Array(buffer);
  const names = new Map();
  try {
    unzipSync(bytes, { filter: f => { names.set(f.name.toLowerCase(), f.name); return false; } });
  } catch {
    throw new EpubError("This file isn't a readable EPUB. It may be damaged or only partly downloaded.");
  }
  return {
    has: path => names.has(path.toLowerCase()),
    /** Unpacks one file only, so books with thousands of chapters still open quickly. */
    read(path) {
      const name = names.get(path.toLowerCase());
      if (!name) return null;
      return unzipSync(bytes, { filter: f => f.name === name })[name];
    },
  };
}

export function decodeText(bytes) {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  else {
    const start = String.fromCharCode(...bytes.subarray(0, 200));
    encoding = start.match(/^[^<]*<\?xml[^>]*encoding=["']([\w-]+)["']/i)?.[1] || encoding;
  }
  try { return new TextDecoder(encoding).decode(bytes); } catch { return new TextDecoder().decode(bytes); }
}

export const all = (node, name) => [...node.getElementsByTagNameNS('*', name)];
const first = (node, name) => node.getElementsByTagNameNS('*', name)[0];
const text = node => (node?.textContent || '').replace(/\s+/g, ' ').trim();

function parseXml(source) {
  const parse = s => new DOMParser().parseFromString(s, 'application/xml');
  const clean = source.replace(/^[^<]+/, '');
  let doc = parse(clean);
  // A bare "&" in a title is a common mistake in generated EPUBs.
  if (first(doc, 'parsererror')) doc = parse(clean.replace(/&(?!#?\w+;)/g, '&amp;').replace(/&nbsp;/g, '&#160;'));
  return doc;
}

/** Chapters should be strict XHTML but often aren't, so fall back to the forgiving HTML parser. */
export function parseChapter(source) {
  const doc = new DOMParser().parseFromString(source.replace(/^[^<]+/, ''), 'application/xhtml+xml');
  if (!first(doc, 'parsererror') && first(doc, 'body')) return doc;
  const voids = /^(area|base|br|col|embed|hr|img|input|link|meta|source|track|wbr)$/i;
  const closed = source.replace(/<([a-z][\w:-]*)((?:\s[^<>]*?)?)\/>/gi, (tag, name, attrs) =>
    voids.test(name) ? tag : `<${name}${attrs}></${name}>`);
  return new DOMParser().parseFromString(closed, 'text/html');
}

/** Resolves a link inside the book. Returns null for anything that points outside it. */
export function resolvePath(from, href) {
  if (!href || /^[a-z][a-z\d+.-]*:/i.test(href) || href.startsWith('//')) return null;
  const [pathPart, frag = ''] = href.split('#');
  const decode = s => { try { return decodeURIComponent(s); } catch { return s; } };
  const target = decode(pathPart.split('?')[0]);
  if (!target) return { path: from, frag: decode(frag) };
  const parts = target.startsWith('/') ? [] : from.split('/').slice(0, -1);
  for (const part of target.split('/')) {
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  }
  return { path: parts.join('/'), frag: decode(frag) };
}

function checkProtection(zip) {
  const file = zip.read('META-INF/encryption.xml');
  if (!file) return;
  const fontOnly = ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC'];
  const locked = all(parseXml(decodeText(file)), 'EncryptedData')
    .some(d => !fontOnly.includes(first(d, 'EncryptionMethod')?.getAttribute('Algorithm')));
  if (locked) throw new EpubError("This book is copy-protected (DRM), so it can't be opened here.");
}

function readNav(zip, path) {
  const file = zip.read(path);
  if (!file) return [];
  const doc = parseChapter(decodeText(file));
  const navs = all(doc, 'nav');
  const isToc = n => /\btoc\b/.test(n.getAttribute('epub:type') || n.getAttributeNS('http://www.idpf.org/2007/ops', 'type') || '');
  const nav = navs.find(isToc) || navs[0];
  const out = [];
  const walk = (list, depth) => {
    for (const li of list.children) {
      if (li.localName !== 'li') continue;
      const label = [...li.children].find(c => c.localName !== 'ol' && c.localName !== 'ul');
      const link = label && (label.localName === 'a' ? label : first(label, 'a'));
      const target = link && resolvePath(path, link.getAttribute('href'));
      if (target) out.push({ label: text(link), ...target, depth });
      for (const sub of li.children) if (sub.localName === 'ol' || sub.localName === 'ul') walk(sub, depth + 1);
    }
  };
  const root = nav && (first(nav, 'ol') || first(nav, 'ul'));
  if (root) walk(root, 0);
  return out;
}

function readNcx(zip, path) {
  const file = zip.read(path);
  if (!file) return [];
  const out = [];
  const walk = (node, depth) => {
    for (const point of node.children) {
      if (point.localName !== 'navPoint') continue;
      const kids = [...point.children];
      const target = resolvePath(path, kids.find(k => k.localName === 'content')?.getAttribute('src'));
      if (target) out.push({ label: text(kids.find(k => k.localName === 'navLabel')), ...target, depth });
      walk(point, depth + 1);
    }
  };
  const map = first(parseXml(decodeText(file)), 'navMap');
  if (map) walk(map, 0);
  return out;
}

/** Reads everything the library and chapter list need, without unpacking the chapters. */
export function readBook(buffer) {
  const zip = openZip(buffer);
  const container = zip.read('META-INF/container.xml');
  const opfPath = container && resolvePath('', first(parseXml(decodeText(container)), 'rootfile')?.getAttribute('full-path'))?.path;
  const opfFile = opfPath && zip.read(opfPath);
  if (!opfFile) throw new EpubError("This file isn't a valid EPUB. Its contents list is missing.");
  checkProtection(zip);

  const opf = parseXml(decodeText(opfFile));
  const items = all(opf, 'item').map(el => ({
    id: el.getAttribute('id'),
    path: resolvePath(opfPath, el.getAttribute('href'))?.path,
    type: el.getAttribute('media-type') || '',
    props: (el.getAttribute('properties') || '').split(/\s+/),
  })).filter(item => item.path);
  const byId = new Map(items.map(item => [item.id, item]));

  const seen = new Set();
  const spine = [];
  for (const ref of all(opf, 'itemref')) {
    const path = byId.get(ref.getAttribute('idref'))?.path;
    if (!path || seen.has(path) || !zip.has(path) || ref.getAttribute('linear') === 'no') continue;
    seen.add(path);
    spine.push({ path, title: '' });
  }
  if (!spine.length) throw new EpubError('This EPUB has no readable chapters.');

  const nav = items.find(i => i.props.includes('nav'));
  const ncx = byId.get(first(opf, 'spine')?.getAttribute('toc')) || items.find(i => i.type === 'application/x-dtbncx+xml');
  let entries = nav ? readNav(zip, nav.path) : [];
  if (!entries.length && ncx) entries = readNcx(zip, ncx.path);

  const indexOf = new Map(spine.map((s, i) => [s.path.toLowerCase(), i]));
  let toc = entries
    .filter(e => indexOf.has(e.path.toLowerCase()))
    .map(e => ({ label: e.label || 'Untitled', index: indexOf.get(e.path.toLowerCase()), frag: e.frag, depth: e.depth }));
  if (!toc.length) toc = spine.map((_, i) => ({ label: `Section ${i + 1}`, index: i, frag: '', depth: 0 }));
  for (const entry of toc) spine[entry.index].title ||= entry.label;
  // Files between two contents entries belong to the chapter before them.
  let last = '';
  for (const s of spine) { s.continued = !s.title; last = s.title ||= last; }

  const coverId = all(opf, 'meta').find(m => m.getAttribute('name') === 'cover')?.getAttribute('content');
  const isImage = i => i?.type.startsWith('image/');
  const cover = [
    items.find(i => i.props.includes('cover-image')),
    byId.get(coverId),
    items.find(i => isImage(i) && /cover/i.test(`${i.id} ${i.path}`)),
  ].find(isImage);
  const coverBytes = cover && zip.read(cover.path);

  return {
    title: text(first(opf, 'title')) || 'Untitled',
    author: all(opf, 'creator').map(text).filter(Boolean).join(', '),
    spine,
    toc,
    cover: coverBytes ? new Blob([coverBytes], { type: cover.type }) : null,
  };
}
