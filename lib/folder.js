// Turns a folder of files into the chapters of one book, including the folders inside it.
import { decodeText, headingOf, htmlToText, readDocx, splitChapters, toParas, unzip } from './files.js';

const name = (path) => path.slice(path.lastIndexOf('/') + 1);
/** The ending of a file name. "Chapter 1.5" and "index" don't have one. */
const ending = (path) => /\.([a-z][a-z\d]{0,7})$/i.exec(name(path))?.[1].toLowerCase() ?? '';
const READABLE = /^(txt|text|md|markdown|html?|xhtml|docx)$/;
const hidden = (path) => path.split('/').some((s) => s.startsWith('.') || s === '__MACOSX');
const natural = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }).compare;
const size = (paras) => paras.reduce((a, p) => a + p.length, 0);

/** Opens zip files, so what is inside them counts as a folder. Entries are { path, read() }. */
export async function openZips(entries) {
  const out = [];
  for (const e of entries) {
    if (ending(e.path) !== 'zip') { out.push(e); continue; }
    for (const [path, read] of await unzip(await e.read())) if (!path.endsWith('/')) out.push({ path: `${e.path.replace(/\.zip$/i, '')}/${path}`, read: async () => (await read()).slice().buffer });
  }
  return out;
}
export const isBook = (e) => ending(e.path) === 'epub' && !hidden(e.path);
export const isChapter = (e) => !hidden(e.path) && (READABLE.test(ending(e.path)) || !ending(e.path));

/** One file is one chapter, unless it holds several full chapters with their own headings. */
async function readOne({ path, read }) {
  const buf = await read(), kind = ending(path);
  if (!kind && new Uint8Array(buf, 0, Math.min(1000, buf.byteLength)).includes(0)) return [];      // not text
  let text = kind === 'docx' ? await readDocx(buf) : decodeText(buf);
  if (/^x?html?$/.test(kind) || /^\s*<(?:!doctype|\?xml|html|head|body|div|p|h[1-6])\b/i.test(text)) text = htmlToText(text);

  const several = splitChapters(text).filter((c) => !c.guessed && size(c.paras) > 600);
  if (several.length > 1 && new Set(several.map((c) => c.n)).size === several.length) return several.map((c) => ({ ...c, path }));

  let paras = toParas(text), n = null, title = '';
  const at = paras.slice(0, 12).findIndex(headingOf);
  if (at >= 0 && size(paras.slice(0, at)) < 300) {
    ({ n, title } = headingOf(paras[at]));
    paras = paras.slice(at + 1);
    for (let h; (h = headingOf(paras[0] ?? '')) && h.n === n;) { title ||= h.title; paras.shift(); }   // printed twice
  }
  // Links to the chapters before and after this one.
  for (let k = Math.max(0, paras.length - 6); k < paras.length;) { const h = headingOf(paras[k]); if (h && h.n !== n) paras.splice(k, 1); else k++; }
  return paras.length ? [{ n, title, paras, path }] : [];
}

/** Lines such as "Next chapter" that sit at the top or bottom of most files. Speech and messages are always story. */
function repeated(list) {
  const seen = new Map();
  if (list.length < 20) return new Set();
  for (const { paras } of list) for (const p of new Set([...paras.slice(0, 8), ...paras.slice(-12)])) if (p.length < 200 && /\p{L}/u.test(p) && !/^[\[【<“"‘']/.test(p)) seen.set(p, (seen.get(p) ?? 0) + 1);
  return new Set([...seen].filter(([, n]) => n > list.length * 0.6).map(([p]) => p));
}
function trimEnds(paras, common) {
  const last = paras.length - 12;
  return paras.filter((p, i) => !((i < 8 || i >= last) && common.has(p)));
}

const PLACES = [/(?:chapter|chap|ch|episode|ep)[^\da-z]*(\d{1,5})(?!\d)/i, /(?<!\d)(\d{1,5})(?!\d)/, /(?<!\d)(\d{1,5})(?!\d)(?!.*\d)/];
/**
 * Works out chapter numbers. They can be in the headings, the file names, or the names of the
 * folders the files are in. This picks whichever gives the most files a number of their own.
 */
export function numberFiles(list) {
  const parts = list.map((c) => { const p = c.path.split('/'); p[p.length - 1] = p.at(-1).replace(/\.[a-z][a-z\d]{0,7}$/i, ''); return p.reverse(); });
  const ways = [list.map((c) => c.n)];
  for (let up = 0; up < Math.max(...parts.map((p) => p.length)); up++) for (const re of PLACES) ways.push(parts.map((p) => { const m = p[up]?.match(re); return m ? Number(m[1]) : null; }));
  let best = null, most = 0;
  for (const w of ways) { const own = new Set(w.filter((n) => n > 0)).size; if (own > most) { best = w; most = own; } }
  // No clear numbers anywhere, so the order of the files is all there is to go on.
  if (!best || most < list.length * 0.9) return { numbers: list.map((_, i) => i + 1), extra: [] };
  const used = new Set(), extra = [];
  const numbers = best.map((n, i) => { if (n > 0 && !used.has(n)) { used.add(n); return n; } extra.push(i); return 0; });
  let next = [...used].reduce((a, b) => Math.max(a, b), 0);
  for (const i of extra) numbers[i] = ++next;
  return { numbers, extra };
}

/** Names from files such as "012 The Gate.txt", for chapters that have no heading. */
function nameTitles(list) {
  const rest = list.map((c) => (/\d/.test(name(c.path)) ? name(c.path).replace(/\.[a-z][a-z\d]{0,7}$/i, '').replace(/_/g, ' ').replace(/^.*?(?:chapter|chap|ch|episode|ep)?\W*\d{1,5}\W*/i, '').trim() : ''));
  const count = new Map();
  for (const r of rest) count.set(r, (count.get(r) ?? 0) + 1);
  return rest.map((r) => (/\p{L}{2}/u.test(r) && (count.get(r) === 1 || list.length < 3) ? r.slice(0, 120) : ''));
}

/** Reads every chapter file. Returns { title, chapters, notes }, where notes are things worth telling the reader. */
export async function readFolder(entries, onprogress) {
  const files = entries.filter(isChapter).sort((a, b) => natural(a.path, b.path));
  let list = [];
  const failed = [], notes = [];
  for (let i = 0; i < files.length; i += 8) {
    onprogress?.(i, files.length);
    const got = await Promise.all(files.slice(i, i + 8).map((f) => readOne(f).then((r) => { if (!r.length) failed.push(f.path); return r; }, () => { failed.push(f.path); return []; })));
    list.push(...got.flat());
  }
  const common = repeated(list);
  if (common.size) list = list.map((c) => ({ ...c, paras: trimEnds(c.paras, common) })).filter((c) => c.paras.length);
  if (!list.length) throw new Error('No chapters were found in that folder.');

  let { numbers, extra } = numberFiles(list);
  const same = new Set();                             // the same chapter saved twice
  if (extra.length) {
    const text = (c) => c.paras.join('\n'), first = new Map(list.filter((_, i) => !extra.includes(i)).map((c) => [size(c.paras) + c.paras[0], c]));
    for (const i of extra) { const twin = first.get(size(list[i].paras) + list[i].paras[0]); if (twin && text(twin) === text(list[i])) same.add(i); }
    if (same.size) { list = list.filter((_, i) => !same.has(i)); ({ numbers, extra } = numberFiles(list)); }
  }
  const titles = nameTitles(list);
  const chapters = list.map((c, i) => ({ n: numbers[i], title: c.title || titles[i], paras: c.paras })).sort((a, b) => a.n - b.n);
  const files_ = (n) => `${n.toLocaleString()} ${n === 1 ? 'file' : 'files'}`;
  if (extra.length) notes.push(`${files_(extra.length)} had no clear chapter number, so ${extra.length === 1 ? 'it is' : 'they are'} at the end.`);
  if (same.size) notes.push(`${files_(same.size)} ${same.size === 1 ? 'was a copy' : 'were copies'} and ${same.size === 1 ? 'was' : 'were'} skipped.`);
  if (failed.length) notes.push(`${files_(failed.length)} had no text: ${failed.slice(0, 3).map(name).join(', ')}${failed.length > 3 ? ' and more' : ''}.`);
  const top = files[0].path.includes('/') ? files[0].path.split('/')[0] : '';
  const title = top && files.every((f) => f.path.startsWith(top + '/')) ? top : name(files[0].path).replace(/\.[^.]+$/, '').replace(/[\s._-]*(?:chapter|ch)?[\s._-]*\d+.*$/i, '');
  return { title: title.replace(/[_]+/g, ' ').trim() || 'New book', chapters, notes };
}
/** Whether a name says nothing about the book, such as "2" or "index". */
export const vague = (title) => /^(?:[\d\s._-]*|index|new book|untitled.*|chapters?|books?|novels?|files?|downloads?|new folder.*)$/i.test(title) || title.length < 2;

/** Every file in a drop, including the ones inside dropped folders. */
export async function dropped(data) {
  const roots = [...data.items].map((i) => i.webkitGetAsEntry?.()).filter(Boolean), out = [];
  if (!roots.some((r) => r.isDirectory)) return [...data.files].map(entry);
  const walk = async (e) => {
    if (e.isFile) { out.push({ path: e.fullPath.replace(/^\//, ''), read: () => new Promise((ok, no) => e.file((f) => f.arrayBuffer().then(ok, no), no)) }); return; }
    const from = e.createReader();
    // A browser hands back at most 100 at a time.
    for (let some; (some = await new Promise((ok, no) => from.readEntries(ok, no))).length;) for (const x of some) await walk(x);
  };
  for (const r of roots) await walk(r);
  return out;
}
export const entry = (f) => ({ path: f.webkitRelativePath || f.name, read: () => f.arrayBuffer() });
