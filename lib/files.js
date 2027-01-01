// Opens EPUB, TXT, HTML, MD and DOCX files, finds the chapters, and writes EPUBs.

const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', eacute: 'é', copy: '©' };
export const unescapeHtml = (s) => s.replace(/&(#x[\da-f]+|#\d+|\w+);/gi, (m, e) => {
  if (e[0] !== '#') return NAMED[e.toLowerCase()] ?? m;
  const n = /^#x/i.test(e) ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
});

export function htmlToText(html) {
  return unescapeHtml(html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|head|nav|noscript|svg|iframe)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\s+/g, ' ')
    .replace(/<hr\b[^>]*>/gi, '\n***\n')
    .replace(/<br\b[^>]*>|<\/?(?:p|div|h[1-6]|li|tr|section|article|blockquote|title|body)\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ''))
    .split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n');
}

export function decodeText(buf) {
  const b = new Uint8Array(buf);
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b);
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(b); } catch { return new TextDecoder('windows-1252').decode(b); }
}

async function pipe(bytes, stream) {
  // Reading the pieces by hand is about 40 times faster than Response in Safari.
  const w = stream.writable.getWriter(), r = stream.readable.getReader(), got = [];
  const sent = Promise.all([w.write(bytes), w.close()]);
  sent.catch(() => {});                          // a damaged file is reported by the read below
  let size = 0;
  for (let p; !(p = await r.read()).done;) { got.push(p.value); size += p.value.length; }
  await sent;
  const all = new Uint8Array(size);
  let at = 0;
  for (const g of got) { all.set(g, at); at += g.length; }
  return all;
}

export async function unzip(buf) {
  const v = new DataView(buf), b = new Uint8Array(buf);
  let e = b.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('This file is damaged or is not a real EPUB or DOCX.');
  const files = new Map();
  let at = v.getUint32(e + 16, true);
  for (let n = v.getUint16(e + 10, true); n > 0; n--) {
    const method = v.getUint16(at + 10, true), size = v.getUint32(at + 20, true);
    const nl = v.getUint16(at + 28, true), xl = v.getUint16(at + 30, true), cl = v.getUint16(at + 32, true);
    const local = v.getUint32(at + 42, true);
    const name = new TextDecoder().decode(b.subarray(at + 46, at + 46 + nl));
    files.set(name, async () => {
      const s = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      const raw = b.subarray(s, s + size);
      return method === 0 ? raw : pipe(raw, new DecompressionStream('deflate-raw'));
    });
    at += 46 + nl + xl + cl;
  }
  return files;
}

const attr = (tag, name) => unescapeHtml(tag.match(new RegExp(`\\b${name}\\s*=\\s*["']([^"']*)["']`, 'i'))?.[1] ?? '');

// Chapter names from the book's contents page, by file path.
function contentsNames(source, dir) {
  const names = new Map();
  const add = (href, label) => {
    const path = decodeURIComponent(new URL(unescapeHtml(href), 'http://x/' + dir).pathname.slice(1));
    const clean = unescapeHtml(label.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();
    if (clean && !names.has(path)) names.set(path, clean);
  };
  for (const m of source.matchAll(/<(?:\w+:)?text\b[^>]*>([^<]*)<\/(?:\w+:)?text>\s*<\/(?:\w+:)?navLabel>\s*<(?:\w+:)?content\b[^>]*?\bsrc=["']([^"'#]+)/gi)) add(m[2], m[1]);
  for (const m of source.matchAll(/<a\b[^>]*?\bhref=["']([^"'#]+)[^>]*>([\s\S]*?)<\/a>/gi)) add(m[1], m[2]);
  return names;
}

async function readEpub(buf, onprogress) {
  const zip = await unzip(buf);
  const text = async (n) => { const f = zip.get(n); return f ? decodeText(await f()) : ''; };
  const locked = await text('META-INF/encryption.xml');
  // Hidden fonts are normal. Anything else encrypted means a store lock.
  if (locked && /<(?:\w+:)?EncryptionMethod\b[^>]*Algorithm="(?![^"]*(?:idpf\.org|adobe\.com\/pdf\/enc))/i.test(locked)) {
    throw new Error('This ebook is locked by the store that sold it, so only that store’s app can open it.');
  }
  const opfPath = attr((await text('META-INF/container.xml')).match(/<(?:\w+:)?rootfile\b[^>]*>/i)?.[0] ?? '', 'full-path');
  const opf = await text(opfPath);
  if (!opf) throw new Error('This EPUB has no table of contents file, so it can’t be read.');
  const dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : '';
  const items = new Map((opf.match(/<(?:\w+:)?item\b[^>]*>/gi) || []).map((t) => [attr(t, 'id'), t]));
  const toc = [...items.values()].find((t) => /\bnav\b/.test(attr(t, 'properties'))) ?? [...items.values()].find((t) => /dtbncx/.test(attr(t, 'media-type')));
  const tocPath = toc ? decodeURIComponent(new URL(attr(toc, 'href'), 'http://x/' + dir).pathname.slice(1)) : '';
  const names = contentsNames(await text(tocPath), tocPath.slice(0, tocPath.lastIndexOf('/') + 1));
  const docs = [];
  const spine = opf.match(/<(?:\w+:)?itemref\b[^>]*>/gi) || [];
  for (const [i, ref] of spine.entries()) {
    if (i % 25 === 0) onprogress?.(i / spine.length);
    const item = items.get(attr(ref, 'idref'));
    if (!item || /\bnav\b/.test(attr(item, 'properties'))) continue;
    const path = new URL(attr(item, 'href'), 'http://x/' + dir).pathname.slice(1);
    const html = (await text(decodeURIComponent(path))) || (await text(path));
    if (!html) continue;
    const heading = htmlToText(html.match(/<h[1-3]\b[\s\S]*?<\/h[1-3]>/i)?.[0] ?? '').replace(/\n/g, ' ');
    let body = htmlToText(html);
    const name = names.get(decodeURIComponent(path)) ?? '';
    // Some books only number chapters on the contents page.
    if (headingOf(name) && !body.split('\n', 6).some(headingOf)) body = name + '\n' + body;
    docs.push({ heading: heading || name, text: body });
  }
  return { title: unescapeHtml(opf.match(/<dc:title\b[^>]*>([\s\S]*?)<\/dc:title>/i)?.[1]?.trim() ?? ''), docs };
}

export async function readDocx(buf) {
  const doc = (await unzip(buf)).get('word/document.xml');
  if (!doc) throw new Error('This DOCX has no text in it.');
  return unescapeHtml(decodeText(await doc()).replace(/<w:(?:br|cr)\b[^>]*>/g, '\n').replace(/<w:tab\b[^>]*>/g, ' ').replace(/<\/w:p>/g, '\n').replace(/<[^>]+>/g, ''));
}

const HEAD = /^#{0,6}\s*(?:\S.{0,60}?\s[-–—:|]\s*)?(?:chapter|chap\.?|ch\.?|episode|ep\.?)\s*#?\s*(\d{1,5})\b\s*(?:[:.\-–—)|]+\s*)?(.{0,120})$/i;

export function headingOf(line) {
  // Quick check first, because a long book has hundreds of thousands of lines.
  if (line.length > 240 || !/\d/.test(line) || !/\b(?:ch|ep)/i.test(line)) return null;
  const m = line.trim().match(HEAD);
  if (!m) return null;
  const title = m[2].trim();
  // "Chapter 3 was the hardest one to write, and..." is a sentence, not a heading
  if (/^[a-z]/.test(title) || (title.length > 60 && /[.,;]\s/.test(title))) return null;
  return { n: Number(m[1]), title };
}

export const toParas = (t) => t.split(/\r?\n/).map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);

export function splitChapters(text, startAt = 1) {
  const chapters = [];
  let cur = null;
  const front = [];
  for (const line of toParas(text)) {
    const h = headingOf(line);
    if (h) {
      // Many files print the heading twice. Treat the second one as the same chapter.
      if (cur && cur.n === h.n && cur.paras.length < 3) { cur.title ||= h.title; continue; }
      cur = { n: h.n, title: h.title, paras: [] };
      chapters.push(cur);
    } else (cur ? cur.paras : front).push(line);
  }
  if (!chapters.length) return front.length ? [{ n: startAt, title: '', paras: front, guessed: true }] : [];
  return chapters.filter((c) => c.paras.length);
}

/** Reads one file into { title, chapters:[{n,title,paras}] }. */
export async function readFile(name, buf, startAt = 1, onprogress) {
  const ext = name.toLowerCase().split('.').pop();
  const base = name.replace(/\.[^.]+$/, '');
  if (ext === 'epub') {
    const { title, docs } = await readEpub(buf, onprogress);
    let chapters = splitChapters(docs.map((d) => d.text).join('\n'), startAt);
    if (!chapters.length || chapters[0].guessed) {
      let n = startAt;
      // Headings such as "1614. The Gate" carry the number without the word chapter.
      const real = docs.filter((d) => d.text.length > 200);
      const own = real.map((d) => d.heading.match(/^(\d{1,5})(?:\s*[.:)\-–—]\s*(.*)|\s+(\D.*))?$/));
      const numbered = own.filter(Boolean).length > real.length / 2;
      chapters = real.map((d, i) => {
        const paras = toParas(d.text);
        while (paras.length > 1 && paras[0] === d.heading) paras.shift();
        if (numbered && own[i]) return { n: Number(own[i][1]), title: (own[i][2] ?? own[i][3] ?? '').slice(0, 120), paras };
        return numbered ? null : { n: n++, title: d.heading.slice(0, 120), paras };
      }).filter(Boolean);
    }
    return { title: title || base, chapters };
  }
  if (['azw', 'azw3', 'mobi', 'kfx', 'pdf'].includes(ext)) throw new Error(`${ext.toUpperCase()} files can’t be opened here. Use EPUB, TXT, HTML, MD or DOCX.`);
  let text = ext === 'docx' ? await readDocx(buf) : decodeText(buf);
  if (/^x?html?$/.test(ext)) text = htmlToText(text);
  const chapters = splitChapters(text, startAt);
  if (chapters.length === 1 && chapters[0].guessed) {
    const m = base.match(/(\d{1,5})(?!.*\d)/);        // "ch-0012.txt" is chapter 12
    if (m) chapters[0].n = Number(m[1]);
  }
  return { title: base, chapters };
}

/** Finds holes in the numbering, as [from, to] pairs. */
export function gaps(numbers) {
  const s = [...new Set(numbers)].sort((a, b) => a - b), out = [];
  for (let i = 1; i < s.length; i++) if (s[i] > s[i - 1] + 1) out.push([s[i - 1] + 1, s[i] - 1]);
  return out;
}

export const chapterLabel = (c) => `Chapter ${c.n}` + (c.title ? `: ${c.title}` : '');

// ---- EPUB writer ----
const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc = (b) => { let c = ~0; for (const x of b) c = TABLE[(c ^ x) & 255] ^ (c >>> 8); return ~c >>> 0; };

export async function zip(entries) {
  const parts = [], central = [];
  let offset = 0;
  for (const [name, content, store] of entries) {
    const raw = new TextEncoder().encode(content), nm = new TextEncoder().encode(name);
    const data = store ? raw : await pipe(raw, new CompressionStream('deflate-raw'));
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x800, 2], [8, store ? 0 : 8, 2], [12, 0x21, 2], [14, crc(raw), 4], [18, data.length, 4], [22, raw.length, 4], [26, nm.length, 2]]
      .forEach(([p, val, w]) => (w === 4 ? h.setUint32(p, val, true) : h.setUint16(p, val, true)));
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true);
    new Uint8Array(c.buffer).set(new Uint8Array(h.buffer).subarray(4, 30), 6);
    c.setUint32(42, offset, true);
    parts.push(h, nm, data); central.push(c, nm);
    offset += 30 + nm.length + data.length;
  }
  const size = central.reduce((a, x) => a + x.byteLength, 0);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
  end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: 'application/epub+zip' });
}

const x = (s) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');

export function buildEpub(title, chapters) {
  const page = (t, body) => `<?xml version="1.0" encoding="utf-8"?>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="en"><head><title>${x(t)}</title></head><body>${body}</body></html>`;
  const id = (i) => `c${String(i + 1).padStart(5, '0')}`;
  return zip([
    ['mimetype', 'application/epub+zip', true],
    ['META-INF/container.xml', '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>'],
    ['book.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:uuid:${crypto.randomUUID()}</dc:identifier><dc:title>${x(title)}</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">${new Date().toISOString().slice(0, 19)}Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${chapters.map((_, i) => `<item id="${id(i)}" href="${id(i)}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${chapters.map((_, i) => `<itemref idref="${id(i)}"/>`).join('')}</spine></package>`],
    ['nav.xhtml', page('Contents', `<nav epub:type="toc"><h1>Contents</h1><ol>${chapters.map((c, i) => `<li><a href="${id(i)}.xhtml">${x(chapterLabel(c))}</a></li>`).join('')}</ol></nav>`)],
    ...chapters.map((c, i) => [`${id(i)}.xhtml`, page(chapterLabel(c), `<h1>${x(chapterLabel(c))}</h1>${c.paras.map((p) => `<p>${x(p)}</p>`).join('')}`)]),
  ]);
}
