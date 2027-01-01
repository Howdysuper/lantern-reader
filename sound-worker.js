// The second half of the voice: turns the plan for a line into sound, and packs it as an MP3 clip.
// It works on one line while tts-worker.js plans the next one. The sound comes from Lantern's own
// core (lib/vocoder.js). If the core can't run here, tts-worker.js sends finished sound instead.
import { Mp3Encoder } from './vendor/lamejs.js';
import { fill, limitMemory, memories, open } from './lib/engine-files.js';
import { openVocoder } from './lib/vocoder.js';
import map from './lib/voice-map.js';

const RATE = 24000;
let vocoder = null, page = null, last = 0;

/** A newer instruction does a multiplication and an addition in one step. Not every browser has it. */
const FUSED = WebAssembly.validate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 19, 1, 17, 0, 65, 0, 253, 15, 65, 0, 253, 15, 65, 0, 253, 15, 253, 133, 2, 11));

/** Starts Lantern's core. Throws if this device can't run it. */
async function openCore(core, phone) {
  if (!self.crossOriginIsolated) throw new Error('This page can\u2019t share memory between cores.');
  const module = await WebAssembly.compile(await (await open(core.cache, core.code[FUSED ? 1 : 0])).arrayBuffer());
  const cores = navigator.hardwareConcurrency || 4;
  return openVocoder({
    module, plan: map, weights: (b) => fill(b, core.cache, core.pieces, (n) => postMessage({ type: 'part', n })),
    // On a phone, one core is left for the page. On a computer, about half are left for everything else.
    threads: phone ? Math.min(6, Math.max(1, cores - 1)) : Math.min(8, Math.max(2, Math.floor(cores / 2) + 1)),
    limits: phone ? [8192, 6144, 4096] : [16384],
    spawn: (message) => new Promise((ok, no) => {
      const w = new Worker(new URL('./lib/core-helper.js', import.meta.url));
      w.onmessage = ok; w.onerror = (e) => no(new Error(e.message || 'A voice helper could not start.')); w.postMessage(message);
    }),
  });
}

function trim(a) {
  const level = 0.006, pad = Math.round(RATE * 0.035);
  let s = 0, e = a.length - 1;
  while (s < e && Math.abs(a[s]) < level) s++;
  while (e > s && Math.abs(a[e]) < level) e--;
  return a.subarray(Math.max(0, s - pad), Math.min(a.length, e + pad));
}

// Resampling lifts or lowers pitch. The line was generated slower or faster by the
// same amount first, so its length comes out right.
function shape(input, pitch, gain) {
  const n = Math.max(1, Math.floor(input.length / pitch));
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = i * pitch, j = Math.floor(x), f = x - j;
    const p0 = input[j - 1] ?? 0, p1 = input[j] ?? 0, p2 = input[j + 1] ?? 0, p3 = input[j + 2] ?? 0;
    const v = p1 + 0.5 * f * (p2 - p0 + f * (2 * p0 - 5 * p1 + 4 * p2 - p3 + f * (3 * (p1 - p2) + p3 - p0)));
    const g = v * gain;
    out[i] = Math.abs(g) <= 0.8 ? g : Math.sign(g) * (0.8 + 0.19 * Math.tanh((Math.abs(g) - 0.8) / 0.19));
  }
  const fade = Math.min(120, n >> 1);
  for (let i = 0; i < fade; i++) { out[i] *= i / fade; out[n - 1 - i] *= i / fade; }
  return out;
}

// 64 kbps at 24 kHz, which lib/reel.js relies on to join clips.
function encode(pcm) {
  const ints = Int16Array.from(pcm, (v) => Math.min(1, Math.max(-1, v)) * 32767), mp3 = new Mp3Encoder(1, RATE, 64), out = [];
  for (let i = 0; i < ints.length; i += 1152) out.push(mp3.encodeBuffer(ints.subarray(i, i + 1152)));
  out.push(mp3.flush());
  const clip = new Uint8Array(out.reduce((a, b) => a + b.length, 0));
  let p = 0;
  for (const b of out) { clip.set(b, p); p += b.length; }
  return clip;
}

function make({ job, plan, wave, heap, t0 }) {
  const sound = wave ?? vocoder.run(plan.tone, plan.hum, plan.who);
  const clip = encode(shape(trim(sound), job.pitch || 1, job.gain ?? 1)), now = Date.now();
  // The time a line really took: lines overlap, so it counts from when the one before it was done.
  if (job.id >= 0) page.postMessage({ type: 'audio', id: job.id, epoch: job.epoch, clip, ms: now - Math.max(t0, last), heap: heap + memories.reduce((a, m) => a + m.buffer.byteLength, 0) }, [clip.buffer]);
  last = now;
}

onmessage = async ({ data }) => {
  if (data.type === 'open') {
    page = data.port;
    limitMemory(null);
    if (data.core) try { vocoder = await openCore(data.core, data.phone); } catch (e) { memories.length = 0; console.warn('Lantern\u2019s voice core is off:', e); }
    postMessage({ type: 'open', core: !!vocoder });
    return;
  }
  let error;
  try { make(data); } catch (e) {
    error = String(e?.message || e);
    if (data.job.id >= 0) page.postMessage({ type: 'line-error', id: data.job.id, epoch: data.job.epoch, message: error });
  }
  postMessage({ type: 'done', error });
};
