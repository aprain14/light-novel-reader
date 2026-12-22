// Turns one chapter of a book into safe page content.
// Book files are untrusted: elements are rebuilt from an allowlist, so scripts, embedded
// frames, event handlers and remote images never reach the page.
import { all, decodeText, parseChapter, resolvePath } from './epub.js';

const KEEP = new Set(`p div section article aside header footer span em i b strong u s del ins sub sup small mark
  br hr h1 h2 h3 h4 h5 h6 blockquote q cite ul ol li dl dt dd pre code table thead tbody tfoot tr td th caption
  figure figcaption a ruby rt rp abbr`.split(/\s+/));
const DROP = new Set(`script style link meta title head iframe frame object embed form input button select textarea
  audio video canvas template noscript math`.split(/\s+/));
const TYPES = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp' };
const XLINK = 'http://www.w3.org/1999/xlink';

// Only styling that carries meaning is kept from the book. Fonts, colours and sizes stay the reader's choice.
function meaningful(style) {
  const out = {};
  if (/italic|oblique/.test(style.fontStyle)) out.fontStyle = 'italic';
  else if (style.fontStyle === 'normal') out.fontStyle = 'normal';
  if (/^(bold|bolder|[6-9]00)$/.test(style.fontWeight)) out.fontWeight = 'bold';
  else if (/^(normal|[34]00)$/.test(style.fontWeight)) out.fontWeight = 'normal';
  if (/center|right/.test(style.textAlign)) out.textAlign = style.textAlign;
  else if (style.textAlign) out.textAlign = '';
  const line = style.textDecorationLine || style.textDecoration;
  if (/underline|line-through/.test(line)) out.textDecoration = line.match(/underline|line-through/)[0];
  if (style.display === 'none') out.display = 'none';
  else if (style.display) out.display = '';
  return Object.keys(out).length ? out : null;
}

function parseCss(source) {
  const sheet = new CSSStyleSheet();
  try { sheet.replaceSync(source); } catch { return []; }
  return [...sheet.cssRules].flatMap(rule => {
    const style = rule.selectorText && meaningful(rule.style);
    return style ? [{ selector: rule.selectorText, style }] : [];
  });
}

function collectStyles(doc, path, zip, cssCache) {
  const styles = new Map();
  const add = (el, style) => styles.set(el, { ...styles.get(el), ...style });
  const sources = [...all(doc, 'link'), ...all(doc, 'style')];
  for (const el of sources) {
    let rules;
    if (el.localName === 'style') rules = parseCss(el.textContent);
    else {
      if (!/stylesheet/i.test(el.getAttribute('rel') || '')) continue;
      const css = resolvePath(path, el.getAttribute('href'))?.path;
      if (!css) continue;
      if (!cssCache.has(css)) {
        const file = zip.read(css);
        cssCache.set(css, file ? parseCss(decodeText(file)) : []);
      }
      rules = cssCache.get(css);
    }
    for (const { selector, style } of rules) {
      let matches = [];
      try { matches = doc.querySelectorAll(selector); } catch { /* selector this browser doesn't know */ }
      for (const match of matches) add(match, style);
    }
  }
  const probe = document.createElement('span');
  for (const el of doc.querySelectorAll('[style]')) {
    probe.style.cssText = el.getAttribute('style');
    const style = meaningful(probe.style);
    if (style) add(el, style);
  }
  return styles;
}

/** @returns {{content: DocumentFragment, release: () => void}} */
export function buildChapter(zip, path, cssCache) {
  const file = zip.read(path);
  const content = document.createDocumentFragment();
  const urls = new Map();
  if (!file) return { content, release() {} };
  const doc = parseChapter(decodeText(file));
  const styles = collectStyles(doc, path, zip, cssCache);

  const image = (href, alt) => {
    const target = resolvePath(path, href)?.path;
    if (!target) return alt ? document.createTextNode(`[${alt}]`) : null;
    if (!urls.has(target)) {
      const bytes = zip.read(target);
      const type = TYPES[target.split('.').pop().toLowerCase()];
      urls.set(target, bytes && type ? URL.createObjectURL(new Blob([bytes], { type })) : null);
    }
    const url = urls.get(target);
    if (!url) return alt ? document.createTextNode(`[${alt}]`) : null;
    const img = document.createElement('img');
    img.src = url;
    img.alt = alt || '';
    return img;
  };

  const copy = (from, to) => {
    for (const node of from.childNodes) {
      if (node.nodeType === Node.TEXT_NODE || node.nodeType === Node.CDATA_SECTION_NODE) {
        to.append(node.data);
        continue;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) continue;
      const name = node.localName.toLowerCase();
      if (DROP.has(name)) continue;
      if (name === 'img') {
        const img = image(node.getAttribute('src'), node.getAttribute('alt'));
        if (img) to.append(img);
        continue;
      }
      if (name === 'svg') {
        for (const pic of all(node, 'image')) {
          const img = image(pic.getAttribute('href') || pic.getAttributeNS(XLINK, 'href') || pic.getAttribute('xlink:href'), '');
          if (img) to.append(img);
        }
        continue;
      }
      const el = document.createElement(KEEP.has(name) ? name : name === 'center' ? 'div' : 'span');
      if (name === 'center') el.style.textAlign = 'center';
      Object.assign(el.style, styles.get(node));
      const id = node.getAttribute('id') || (name === 'a' && node.getAttribute('name'));
      if (id) el.id = `c-${id}`;
      for (const attr of ['colspan', 'rowspan', 'start', 'lang', 'dir']) {
        if (node.hasAttribute(attr)) el.setAttribute(attr, node.getAttribute(attr));
      }
      if (name === 'a' && node.hasAttribute('href')) {
        const href = node.getAttribute('href').trim();
        const target = resolvePath(path, href);
        if (target) {
          el.href = '#';
          el.dataset.path = target.path;
          el.dataset.frag = target.frag;
        } else if (/^(https?|mailto):/i.test(href)) {
          el.href = href;
          el.target = '_blank';
          el.rel = 'noopener noreferrer';
        }
      }
      copy(node, el);
      to.append(el);
    }
  };
  const body = all(doc, 'body')[0];
  if (body) copy(body, content);

  for (const img of content.querySelectorAll('img')) {
    const block = img.closest('p,div,figure,section') || img.parentNode;
    if (!block.textContent.trim()) img.className = 'lone';
  }
  return { content, release: () => urls.forEach(url => url && URL.revokeObjectURL(url)) };
}
