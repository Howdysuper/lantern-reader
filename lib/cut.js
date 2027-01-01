// Keeps only the part of an ONNX model that leads to the given outputs. Done in place, because
// a phone doesn't have room for two copies.
const text = new TextDecoder();
/** Walks the fields of a protobuf message: [field, start of the field, start of its content, end]. */
function* fields(b, at, end) {
  const varint = () => { let v = 0, m = 1, c; do { c = b[at++]; v += (c & 127) * m; m *= 128; } while (c > 127); return v; };
  while (at < end) {
    const from = at, key = varint(), kind = key & 7; let start = at;
    if (kind === 2) { const n = varint(); start = at; at += n; } else if (kind === 0) varint(); else at += kind === 5 ? 4 : 8;
    yield [key >>> 3, from, start, at];
  }
}
const strings = (b, [, , s, e], want) => { const out = []; for (const [f, , a, z] of fields(b, s, e)) if (f === want) out.push(text.decode(b.subarray(a, z))); return out; };
const varints = (n, size) => Array.from({ length: size }, (_, i) => (Math.floor(n / 128 ** i) & 127) | (i < size - 1 ? 128 : 0));

export function cutModel(b, outputs) {
  const top = [...fields(b, 0, b.length)], graph = top.find((f) => f[0] === 7), parts = [...fields(b, graph[2], graph[3])];
  const nodes = parts.filter((p) => p[0] === 1).map((p) => ({ p, takes: strings(b, p, 1), gives: strings(b, p, 2) }));
  const maker = new Map(nodes.flatMap((n) => n.gives.map((g) => [g, n]))), need = new Set(), keep = new Set(), todo = [...outputs];
  for (let name; (name = todo.pop()) !== undefined;) { if (need.has(name)) continue; need.add(name); const n = maker.get(name); if (n) { keep.add(n.p); todo.push(...n.takes); } }
  const wanted = (p) => p[0] === 1 ? keep.has(p) : p[0] === 5 ? need.has(strings(b, p, 8)[0]) : p[0] !== 12 && p[0] !== 13;
  let at = 0; const copy = (s, e) => { b.copyWithin(at, s, e); at += e - s; };
  const kept = parts.filter(wanted), after = top.filter((f) => f !== graph && f[1] > graph[1]).map((f) => b.slice(f[1], f[3]));
  for (const f of top) if (f[1] < graph[1]) copy(f[1], f[3]);
  const names = outputs.map((o) => new TextEncoder().encode(o)), extra = names.flatMap((n) => [98, ...varints(n.length + 6, 5), 10, ...varints(n.length, 5), ...n]);
  const size = kept.reduce((a, p) => a + p[3] - p[1], 0) + extra.length;
  const head = varints(size, graph[2] - graph[1] - 1); at += 1 + head.length; const start = at; b[start - head.length - 1] = 58; b.set(head, start - head.length);
  for (const p of kept) copy(p[1], p[3]);
  b.set(extra, at); at += extra.length;
  for (const a of after) { b.set(a, at); at += a.length; }
  return b.subarray(0, at);
}
