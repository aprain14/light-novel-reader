// Builds small EPUB files for the tests.
import { strToU8, zipSync } from '../public/js/vendor/fflate.js';

const PNG = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='), c => c.charCodeAt(0));

export function makeEpub({ title = 'The Lantern Road', author = 'A. Writer', chapters = 30, ncx = false, drm = false, first = '', headings = true } = {}) {
  const para = (c, p) => `<p>Chapter ${c}, paragraph ${p}. The road went on past the last lantern, and nobody in the village could say who had lit it or why it never burned down.</p>`;
  const name = c => `Chapter ${c}: The ${c}th Lantern`;
  const files = {
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8('<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'),
    'OEBPS/style.css': strToU8('.thought{font-style:italic}.mid{text-align:center}body{color:red}'),
    'OEBPS/images/cover.png': PNG,
  };
  const numbers = Array.from({ length: chapters }, (_, i) => i + 1);
  for (const c of numbers) {
    files[`OEBPS/text/ch ${c}.xhtml`] = strToU8(`<?xml version="1.0" encoding="utf-8"?><!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml"><head><title>x</title><link rel="stylesheet" href="../style.css"/></head><body>
${headings ? `<h2>${name(c)}</h2>` : ''}${c === 1 ? first : ''}${Array.from({ length: 40 }, (_, p) => para(c, p + 1)).join('\n')}</body></html>`);
  }
  if (drm) files['META-INF/encryption.xml'] = strToU8('<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>');
  if (ncx) files['OEBPS/toc.ncx'] = strToU8(`<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/"><navMap>${numbers.map(c => `<navPoint><navLabel><text>${name(c)}</text></navLabel><content src="text/ch%20${c}.xhtml"/></navPoint>`).join('')}</navMap></ncx>`);
  else files['OEBPS/nav.xhtml'] = strToU8(`<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body><nav epub:type="toc"><ol>${numbers.map(c => `<li><a href="text/ch%20${c}.xhtml">${name(c)}</a></li>`).join('')}</ol></nav></body></html>`);
  files['OEBPS/content.opf'] = strToU8(`<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><meta name="cover" content="cov"/></metadata>
<manifest><item id="cov" href="images/cover.png" media-type="image/png"/>${ncx ? '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>' : '<item id="nav" href="nav.xhtml" properties="nav" media-type="application/xhtml+xml"/>'}
${numbers.map(c => `<item id="c${c}" href="text/ch%20${c}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest>
<spine${ncx ? ' toc="ncx"' : ''}>${numbers.map(c => `<itemref idref="c${c}"/>`).join('')}</spine></package>`);
  return Buffer.from(zipSync(files));
}
