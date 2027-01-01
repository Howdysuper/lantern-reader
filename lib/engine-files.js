// Shared by the two voice workers: reading the engine's files, and keeping its memory small.
/** Reads a file from what was downloaded for offline use, or from the internet. */
export async function open(cacheName, url) {
  let cache = null, res = null;
  try { cache = await caches.open(cacheName); res = await cache.match(url); } catch { /* private mode */ }
  if (res) return res;
  res = await fetch(url);
  if (!res.ok) throw new Error(`The voice download failed (${res.status}).`);
  if (cache) await cache.put(url, res.clone()).catch(() => {});
  return res;
}

/** Reads a file that comes in pieces into `into`. */
export async function fill(into, cacheName, pieces, onpart) {
  let at = 0;
  for (const [url, size] of pieces) {
    const from = at, r = (await open(cacheName, url)).body.getReader();
    for (let p; !(p = await r.read()).done;) { into.set(p.value, at); at += p.value.length; onpart(p.value.length); }
    if (at - from !== size) throw new Error('The voice download was cut short.');
  }
}
export const sum = (pieces) => pieces.reduce((a, p) => a + p[1], 0);

export const memories = [];                 // what the engine holds, for the heap figure
/** Runtimes ask for 4 GB of address space. Phones refuse that, so this asks for less. */
export function limitMemory(limits) {
  const Memory = WebAssembly.Memory;
  WebAssembly.Memory = function (d) {
    if (!d.shared) return new Memory(d);
    let problem;
    for (const most of limits ?? [d.maximum]) try { const m = new Memory({ ...d, maximum: Math.min(most, d.maximum) }); memories.push(m); return m; } catch (e) { problem = e; }
    throw problem;
  };
  WebAssembly.Memory.prototype = Memory.prototype;
}
