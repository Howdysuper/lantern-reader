// The last and heaviest stage of the voice: turns Kokoro's plan for a line into sound.
// The arithmetic is in core/core.c. This lays out its memory, starts its helpers, and runs
// the network's steps in order. Same network and precision as the original, only quicker.
const PAGE = 65536, STACK = 65536, up = (n) => (n + 63) & ~63;

/** Blocks per piece of work, so that each piece is a good size for the processor's cache. */
const blocks = (d) => Math.max(1, Math.round(20 / d));

/** plan: voice-map.js. weights(bytes): fills in the network's numbers. spawn(message): starts a helper. limits: how much memory to ask for, in the order to try. */
export async function openVocoder({ module, plan, weights, threads, spawn, limits }) {
  const { table } = plan, wide = 256, spare = 24 * 1024 * 1024;
  let memory, problem;
  const first = Math.ceil((plan.size + spare) / PAGE);
  for (const maximum of limits) try { memory = new WebAssembly.Memory({ initial: first, maximum, shared: true }); break; } catch (e) { problem = e; }
  if (!memory) throw problem;
  const core = (await WebAssembly.instantiate(module, { env: { memory } })).exports;
  let at = up(core.__heap_base.value);
  const put = (n) => { const p = at; at = up(at + n); return p; };
  const reserve = (end) => { const more = Math.ceil((end - memory.buffer.byteLength) / PAGE); if (more > 0) memory.grow(more); };
  const floats = (p, n) => new Float32Array(memory.buffer, p, n);

  const stacks = put(threads * STACK), data = put(plan.size), matrix = put(core.spectrum_size(wide));
  const tables = put(4 * 316), base = put(24 * 22 * 4), shape = put(wide * 16), size = Math.max(...Object.values(plan.blocks).map(([C, K, d]) => core.scratch_need(C, K, d, blocks(d)))), scratch = put(size * threads), lines = at;
  reserve(lines);
  await weights(new Uint8Array(memory.buffer, data, plan.size));
  core.setup(scratch, size);
  await Promise.all(Array.from({ length: threads - 1 }, (_, i) => spawn({ module, memory, who: i + 1, stack: stacks + (i + 2) * STACK })));
  floats(tables, 316).set(pitchTables());
  { const f = floats(base, 24 * 22), [p, n] = table.basis, b = floats(data + p, n); f.fill(0); for (let k = 0; k < 22; k++) for (let i = 0; i < 20; i++) f[((i >> 3) * 22 + k) * 8 + (i & 7)] = b[k * 20 + i]; }

  const small = (name) => { const [p, n] = table[name]; return floats(data + p, n); };
  const full = (name) => { const [p, n] = table[name]; core.to_full(data + p, matrix, n); };

  /** The numbers that normalise a feature map and give it the voice's style. */
  function style(name, voice, from, T, C, rows) {
    const [p, n] = table[name + '.f'], f = half(new Uint16Array(memory.buffer, data + p, n)), g = small(name + '.g'), a = small(name + '.a'), s = floats(from, 2 * C * Math.ceil(T / rows)), out = floats(shape, 4 * C);
    for (let c = 0; c < C; c++) {
      let mean = 0, spread = 0, gamma = g[c], beta = g[C + c];
      for (let i = 0, t = 0; t < T; i++, t += rows) mean += s[2 * i * C + c] * Math.min(rows, T - t);
      mean /= T;
      for (let i = 0, t = 0; t < T; i++, t += rows) spread += s[(2 * i + 1) * C + c] + (s[2 * i * C + c] - mean) ** 2 * Math.min(rows, T - t);
      for (let k = 0; k < 128; k++) { gamma += f[c * 128 + k] * voice[k]; beta += f[(C + c) * 128 + k] * voice[k]; }
      const mul = (1 + gamma) / Math.sqrt(spread / T + 1e-5);
      out[c] = mul; out[C + c] = beta - mean * mul; out[2 * C + c] = a[c] / Math.PI; out[3 * C + c] = 1 / a[c];
    }
  }

  /** One residual block, done in place on x. `info` describes how x's statistics were gathered. */
  function block(name, voice, x, tmp, stats, T, info) {
    for (let j = 0; j < 3; j++) for (const s of [1, 2]) {
      const n = `${name}.${s}${j}`, [C, K, d] = plan.blocks[n], Q = blocks(d);
      style(n, voice, info.at, T, C, info.rows);
      core.filter(data + table[n + '.w'][0], matrix, C, K);
      if (s === 1) core.conv(x, tmp, matrix, shape, data + table[n + '.b'][0], stats, T, C, K, d, Q, 0);
      else core.conv(tmp, x, matrix, shape, data + table[n + '.b'][0], stats, T, C, K, d, Q, 1);
      info = { at: stats, rows: core.rows_each(K, d, Q) };
    }
  }

  /** x: [512, T] plan, hum: the pitch of the voice as a wave, voice: 128 numbers. Returns the sound. */
  function run(x, hum, voice) {
    const T0 = x.length / 512, H = hum.length / 5 + 1;
    let end = lines; const lay = (rows, C) => { const p = end; end = up(end + rows * C * 4); return p; };
    // Rows of nothing around these two, for the filters that look past the ends.
    const X = lay(T0 + 2, 512) + 512 * 4, N = lay(H + 24, 22) + 12 * 22 * 4;
    const T1 = T0 * 10, T2 = T1 * 6 + 1;
    const S1 = 256, S2 = 128, most = Math.max(T1 * S1, T2 * S2);
    const stats = lay(2 * Math.ceil(T2 / 16), S2), whole = lay(2 * Math.ceil(T2 / 256), S2);
    const [A, B, D, E] = Array.from({ length: 4 }, () => lay(most / 128 + 16, 128) + 8 * 128 * 4);
    reserve(end);
    if (T2 !== H) throw new Error('The voice plan has an odd length.');
    let f = floats(X - 2048, (T0 + 2) * 512); f.fill(0, 0, 512); f.fill(0, (T0 + 1) * 512);
    for (let c = 0; c < 512; c++) for (let t = 0, o = 512 + c, i = c * T0; t < T0; t++, o += 512) f[o] = x[i + t];
    f = floats(N - 12 * 88, (H + 24) * 22); f.fill(0, 0, 264); f.fill(0, (H + 12) * 22);
    const L = hum.length; f = floats(A, L + 20); f.set(hum, 10); for (let i = 0; i < 10; i++) { f[i] = hum[10 - i]; f[L + 10 + i] = hum[L - 2 - i]; }
    core.hum(A, tables, N, H);

    const addUp = (T, C, x, sum, cur, tmp, names) => {      // (r0(x) + r1(x) + r2(x)), left in `sum`
      core.stats(x, T, C, whole, 256);
      const bytes = T * C * 4, all = () => new Uint8Array(memory.buffer);
      all().copyWithin(sum, x, x + bytes); block(names[0], voice, sum, tmp, stats, T, { at: whole, rows: 256 });
      all().copyWithin(cur, x, x + bytes); block(names[1], voice, cur, tmp, stats, T, { at: whole, rows: 256 }); core.blend(sum, cur, sum, T * C, 1, 1);
      block(names[2], voice, x, tmp, stats, T, { at: whole, rows: 256 });
    };
    /** Stretches x in time. */
    const stretch = (i, x, T, inC, C, by, out) => {
      const w = table[`u${i}.w`], each = w[1] / by * 4, pad = by / 2; full(`u${i}.w`);
      for (let q = 0; q < by; q++) { const a = q < pad ? 1 : 0; core.matmul(x + (a - 1) * inC * 4, matrix + q * each, data + table[`u${i}.b`][0], out + (a * by + q - pad) * C * 4, inC, 2 * inC, C, by * C, T); }
    };

    core.blend(X, 0, X, T0 * 512, 1, 0.1);
    full('h0.w'); core.matmul(N - 3 * 88, matrix, data + table['h0.b'][0], A, 6 * 22, 12 * 22, S1, S1, T1);
    core.stats(A, T1, S1, whole, 256); block('n0', voice, A, B, stats, T1, { at: whole, rows: 256 });
    stretch(0, X, T0, 512, S1, 10, B); core.blend(A, B, A, T1 * S1, 1, 1);
    addUp(T1, S1, A, B, D, E, ['r0', 'r1', 'r2']); core.blend(A, B, A, T1 * S1, 1 / 3, 0.1);
    floats(A - S1 * 4, S1).fill(0); floats(A + T1 * S1 * 4, S1).fill(0);

    stretch(1, A, T1, S1, S2, 6, B + S2 * 4);
    { const m = new Uint8Array(memory.buffer); m.copyWithin(B, B + 2 * S2 * 4, B + 3 * S2 * 4); }
    full('h1.w'); core.matmul(N, matrix, data + table['h1.b'][0], A, 22, 22, S2, S2, T2);
    core.stats(A, T2, S2, whole, 256); block('n1', voice, A, D, stats, T2, { at: whole, rows: 256 });
    core.blend(A, B, A, T2 * S2, 1, 1);
    addUp(T2, S2, A, B, D, E, ['r3', 'r4', 'r5']); core.blend(A, B, A, T2 * S2, 1 / 3, 0.01);
    floats(A - 3 * S2 * 4, 3 * S2).fill(0); floats(A + T2 * S2 * 4, 3 * S2).fill(0);
    full('p.w'); core.matmul(A - 3 * S2 * 4, matrix, data + table['p.b'][0], B, S2, 7 * S2, 24, 24, T2);

    // Loudness and phase for 11 pitches at each step, back to a wave. Steps overlap by three quarters.
    core.wave(B, base, A, T2);
    const p = floats(A, T2 * 24), win = small('window'), out = new Float32Array((T2 - 1) * 5 + 20);
    for (let t = 0, o = 0; t < T2; t++, o += 5) for (let i = 0, k = t * 24; i < 20; i++) out[o + i] += p[k + i];
    for (let i = 0; i < out.length; i++) out[i] *= i < win.length && win[i] > 1.2e-38 ? 4 / win[i] : 4;
    return out.slice(10, -10);
  }
  return { run, memory };
}

const table16 = (() => { let t; return () => { if (t) return t; t = new Float32Array(65536); for (let i = 0; i < 65536; i++) { const e = (i >> 10) & 31, m = i & 1023; t[i] = (i >> 15 ? -1 : 1) * (e ? (1 + m / 1024) * 2 ** (e - 15) : m * 2 ** -24); } return t; }; })();
const half = (a) => { const t = table16(), o = new Float32Array(a.length); for (let i = 0; i < a.length; i++) o[i] = t[a[i]]; return o; };

/** The numbers core.hum works with, rounded at the same places as ONNX Runtime does. */
function pitchTables() {
  const f = Math.fround, M = 64, N = 20, pi = f(Math.PI), all = new Float32Array(316), turn = all.subarray(0, 128), spectrum = all.subarray(128, 256), chirp = all.subarray(256, 296), window = all.subarray(296);
  const rev = (n, bits) => { let r = 0; for (let i = 0; i < bits; i++) r = r << 1 | (n >> i) & 1; return r; }, speed = f(f(-2 * pi) / M);
  for (let i = 0; i < M; i++) { const a = f(i * speed), r = 2 * rev(i, 6); turn[r] = Math.cos(a); turn[r + 1] = Math.sin(a); }
  const b = new Float32Array(2 * M), y = spectrum;
  for (let n = 0; n < N; n++) { const e = f(f(f(-pi * n) * n) / N); b[2 * n] = chirp[2 * n] = Math.cos(e); b[2 * n + 1] = -(chirp[2 * n + 1] = Math.sin(e)); window[n] = 0.5 - 0.5 * Math.cos(2 * Math.PI * n / N); }
  for (let n = M - N + 1; n < M; n++) { b[2 * n] = b[2 * (M - n)]; b[2 * n + 1] = b[2 * (M - n) + 1]; }
  for (let i = 0; i < M; i++) { const r = rev(i, 6); y[2 * i] = b[2 * r]; y[2 * i + 1] = b[2 * r + 1]; }
  for (let i = 2, bits = 1; i <= M; i *= 2, bits++) for (let k = 0; k < i / 2; k++) for (let j = k; j < M; j += i) {
    const e = 2 * j, o = e + i, re = y[e], im = y[e + 1], x = y[o], z = y[o + 1];
    const by = (v) => [f(f(turn[2 * v] * x) - f(turn[2 * v + 1] * z)), f(f(turn[2 * v] * z) + f(turn[2 * v + 1] * x))], [ar, ai] = by(rev(k, bits)), [br, bi] = by(rev(i / 2 + k, bits));
    y[e] = re + ar; y[e + 1] = im + ai; y[o] = re + br; y[o + 1] = im + bi;
  }
  return all;
}

