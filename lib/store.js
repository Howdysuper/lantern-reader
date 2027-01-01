// Books, chapters and prepared audio, kept in this browser only.
//
// Chapters are saved in blocks of 50. Safari takes about 30 seconds to save a
// 2,000 chapter book one chapter at a time, and under a second in blocks.
// The first version saved them one at a time in "chapters", so that is still read.
const BLOCK = 50;
let opening;
function db() {
  return opening ??= new Promise((ok, no) => {
    const r = indexedDB.open('lantern-reader', 5);
    r.onupgradeneeded = (e) => {
      // Older audio was named and cut up differently, so nothing would find it.
      if (e.oldVersion && e.oldVersion < 5) for (const n of ['audio', 'audiometa']) if (r.result.objectStoreNames.contains(n)) r.transaction.objectStore(n).clear();
      const have = r.result.objectStoreNames;
      if (!have.contains('books')) r.result.createObjectStore('books', { keyPath: 'id' });
      for (const name of ['chapters', 'audio', 'blocks', 'audiometa', 'sync']) if (!have.contains(name)) r.result.createObjectStore(name);
    };
    r.onblocked = () => no(new Error('Close other Lantern Reader windows, then open this again.'));
    r.onsuccess = () => { r.result.onversionchange = () => { r.result.close(); opening = null; }; ok(r.result); };
    r.onerror = () => { opening = null; no(r.error); };
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((ok, no) => {
    const t = d.transaction(store, mode);
    const req = Array.isArray(store) ? fn(...store.map((s) => t.objectStore(s))) : fn(t.objectStore(store));
    t.oncomplete = () => ok(req?.result);
    t.onerror = t.onabort = () => no(t.error?.name === 'QuotaExceededError' ? new Error('This device is out of storage space.') : t.error);
  });
}
const range = (id) => IDBKeyRange.bound([id], [id, []]);
const unpack = (c) => c && (c.paras ? c : { n: c.n, title: c.title, paras: c.text.split('\n') });

export const listBooks = () => tx('books', 'readonly', (s) => s.getAll());
export const saveBook = (b) => tx('books', 'readwrite', (s) => s.put(b));

export async function getChapter(id, n) {
  const block = await tx('blocks', 'readonly', (s) => s.get([id, Math.floor(n / BLOCK)]));
  return unpack(block?.find((c) => c.n === n) ?? await tx('chapters', 'readonly', (s) => s.get([id, n])));
}
export async function allChapters(id) {
  const all = new Map();
  for (const c of await tx('chapters', 'readonly', (s) => s.getAll(range(id)))) all.set(c.n, c);
  for (const c of (await tx('blocks', 'readonly', (s) => s.getAll(range(id)))).flat()) all.set(c.n, c);
  return [...all.values()].sort((a, b) => a.n - b.n).map(unpack);
}
export function putChapters(id, list) {
  const groups = new Map();
  for (const c of list) {
    const k = Math.floor(c.n / BLOCK);
    if (!groups.has(k)) groups.set(k, new Map());
    groups.get(k).set(c.n, { n: c.n, title: c.title, text: c.paras.join('\n') });
  }
  return tx('blocks', 'readwrite', (s) => {
    for (const [k, fresh] of groups) {
      const old = s.get([id, k]);
      old.onsuccess = () => s.put([...(old.result ?? []).filter((c) => !fresh.has(c.n)), ...fresh.values()], [id, k]);
    }
  });
}
// Prepared audio takes about 29 MB an hour. The oldest is removed past a limit.
const BOTH = ['audio', 'audiometa'];
let limit = 3e9, puts = 0;
export const setAudioLimit = (bytes) => { limit = bytes; };
/** Every saved clip as [key, size, book, chapter]. The chapter is the last one that needs it. */
export async function audioSizes() {
  let keys, meta;
  await tx('audiometa', 'readonly', (s) => { keys = s.getAllKeys(); meta = s.getAll(); });
  return keys.result.map((k, i) => { const m = meta.result[i]; return [k, m.size, m.b, m.n]; });
}
export async function getClips(keys) {
  const got = new Map();
  await tx('audio', 'readonly', (s) => { for (const k of keys) { const r = s.get(k); r.onsuccess = () => { if (r.result) got.set(k, r.result); }; } });
  return got;
}
/** Saves [key, clip, book, chapter] rows. Returns the keys of any old clips removed to make room. */
export async function putAudio(pairs) {
  const t = Date.now();
  await tx(BOTH, 'readwrite', (a, m) => { for (const [k, c, b, n] of pairs) { a.put(c, k); m.put({ size: c.byteLength, t, b, n }, k); } });
  puts += pairs.length;
  if (puts < 150) return [];
  puts = 0;
  return trimAudio();
}
/** Notes that a later chapter needs these clips too. Takes [key, book, chapter] rows. */
export const tagAudio = (rows) => tx('audiometa', 'readwrite', (s) => { for (const [k, b, n] of rows) { const r = s.get(k); r.onsuccess = () => { if (r.result) s.put({ ...r.result, b, n }, k); }; } });
export const deleteAudio = (keys) => tx(BOTH, 'readwrite', (a, m) => { for (const k of keys) { a.delete(k); m.delete(k); } });
export const clearAudio = () => tx(BOTH, 'readwrite', (a, m) => { a.clear(); m.clear(); });
export async function trimAudio() {
  let keys, meta;
  await tx('audiometa', 'readonly', (s) => { keys = s.getAllKeys(); meta = s.getAll(); });
  let total = meta.result.reduce((a, m) => a + m.size, 0);
  if (total <= limit) return [];
  const oldest = keys.result.map((k, i) => [k, meta.result[i]]).sort((a, b) => a[1].t - b[1].t), gone = [];
  while (total > limit * 0.8 && oldest.length) { const [k, m] = oldest.shift(); gone.push(k); total -= m.size; }
  await tx(BOTH, 'readwrite', (a, m) => { for (const k of gone) { a.delete(k); m.delete(k); } });
  return gone;
}

// ---- for sync ----
export async function blockIds(id) {
  const old = await tx('chapters', 'readonly', (s) => s.getAll(range(id)));       // saved by the first version
  if (old.length) { await putChapters(id, old.map(unpack)); await tx('chapters', 'readwrite', (s) => s.delete(range(id))); }
  return (await tx('blocks', 'readonly', (s) => s.getAllKeys(range(id)))).map((k) => k[1]);
}
export const getBlock = (id, k) => tx('blocks', 'readonly', (s) => s.get([id, k]));
export const putBlock = (id, k, list) => tx('blocks', 'readwrite', (s) => s.put(list, [id, k]));
export const blockOf = (n) => Math.floor(n / BLOCK);
/** Each item that syncs: which version the server has, and whether this device has changed it since. */
export const getSync = (key) => tx('sync', 'readonly', (s) => s.get(key));
export const putSync = (key, value) => tx('sync', 'readwrite', (s) => s.put(value, key));
export const deleteSync = (key) => tx('sync', 'readwrite', (s) => s.delete(key));
export const clearSync = () => tx('sync', 'readwrite', (s) => s.clear());
export async function allSync() {
  let keys, vals;
  await tx('sync', 'readonly', (s) => { keys = s.getAllKeys(); vals = s.getAll(); });
  return new Map(keys.result.map((k, i) => [k, vals.result[i]]));
}
export async function deleteBook(id) {
  await tx('chapters', 'readwrite', (s) => s.delete(range(id)));
  await tx('blocks', 'readwrite', (s) => s.delete(range(id)));
  await tx('books', 'readwrite', (s) => s.delete(id));
}

