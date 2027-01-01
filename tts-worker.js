// Runs the Kokoro voice model off the main thread so the page never freezes.
//
// The model works in two stages. The first plans the line: its timing, pitch and tone. ONNX Runtime
// does that, on a computer's graphics chip ("webgpu") or on the processor ("wasm"). The second turns
// the plan into sound. It is most of the work, and Lantern's own core does it several times faster,
// in sound-worker.js. If the core can't run here, ONNX Runtime does both stages.
import { KokoroTTS } from './vendor/kokoro.web.js';
import { cutModel } from './lib/cut.js';
import { fill, limitMemory, memories, open, sum } from './lib/engine-files.js';

const here = (p) => new URL('./vendor/' + p, import.meta.url).href;

const VOICE_URL = (v) => `https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/voices/${v}.bin`;

let tts = null;
let direction = null;               // delivery settings for the line being generated
const voices = new Map();
const cancelled = new Set();
const queue = [];
let busy = false;

async function loadVoice(name) {
  if (voices.has(name)) return voices.get(name);
  let cache = null, res = null;
  try { cache = await caches.open('lantern-voices'); res = await cache.match(VOICE_URL(name)); } catch { /* private mode */ }
  if (!res) {
    res = await fetch(VOICE_URL(name));
    if (!res.ok) throw new Error(`Voice download failed (${res.status})`);
    if (cache) await cache.put(VOICE_URL(name), res.clone()).catch(() => {});
  }
  const data = new Float32Array(await res.arrayBuffer());
  voices.set(name, data);
  return data;
}

// A Kokoro voice is 510 rows of 256 numbers, one row per line length. The first
// 128 numbers are who is speaking. The last 128 are how they say it. Pushing only
// the second half changes the delivery and keeps the same person talking.
async function buildStyle(tokens, d) {
  const row = Math.min(Math.max(tokens - 2, 0), 509);
  const main = await loadVoice(d.voice);
  const style = main.slice(row * 256, row * 256 + 256);
  if (d.energy) {
    const lively = await loadVoice(d.lively || 'af_bella');
    const calm = await loadVoice(d.calm || 'af_nicole');
    const target = d.energy > 0 ? lively : calm;
    const amount = Math.abs(d.energy);
    // Bella is already the lively voice, so she moves further away from the calm one instead.
    const same = target === main, other = d.energy > 0 ? calm : lively;
    for (let i = 128; i < 256; i++) {
      const k = row * 256 + i;
      style[i] += same ? 0.35 * amount * (main[k] - other[k]) : amount * (target[k] - style[i]);
    }
  }
  return style;
}

async function generateFromIds(ids) {
  return tts.model(ids, await buildStyle(ids.length, direction), direction.speed);
}

const G = '/decoder/decoder', TONE = `${G}/decode.3/Div_4_output_0`, HUM = `${G}/generator/Squeeze_output_0`, WHO = '/decoder/Slice_output_0';
/** The worker that makes the sound. */
let sound = null;
function send(message, move = []) {
  return new Promise((ok, no) => {
    sound.onmessage = ({ data }) => { if (data.type === 'part') part(data.n); else if (data.error) no(new Error(data.error)); else ok(data); };
    sound.onerror = (e) => no(new Error(e.message || 'The sound worker stopped.'));
    sound.postMessage(message, move);
  });
}

const progress = { loaded: 0, total: 0 };
const part = (n) => { progress.loaded += n; postMessage({ type: 'progress', ...progress }); };

/** Opens the model. `simple` leaves out Lantern's core. */
async function openModel({ pieces, vocab, cache, core, device }, { phone, simple, port }) {
  progress.loaded = 0; progress.total = sum(pieces) + (simple ? 0 : sum(core.pieces));
  sound = new Worker(new URL('./sound-worker.js', import.meta.url), { type: 'module' });
  const split = (await send({ type: 'open', core: !simple && core, phone, port }, [port])).core;

  const gpu = device === 'webgpu', name = gpu ? 'ort-1.22.0' : 'ort-1.31.1';
  const ort = await import(`./vendor/${name}.mjs`);
  ort.env.wasm.wasmPaths = gpu ? { mjs: here(name + '-gpu.mjs'), wasm: here(name + '-gpu.wasm') } : { mjs: here(name + '-wasm.mjs'), wasm: here(name + '.wasm') };
  // More than 4 doesn't help it, and on a phone the rest are the slow cores.
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 4) : 1;
  let bytes = new Uint8Array(sum(pieces));
  await fill(bytes, cache, pieces, part);
  if (split) bytes = cutModel(bytes, [TONE, HUM, WHO]);
  // While it waits, it lets the core have the processor.
  const session = await ort.InferenceSession.create(bytes, { executionProviders: [device], graphOptimizationLevel: 'all', extra: { session: { intra_op: { allow_spinning: '0' } } } });
  bytes = null;
  const symbols = (await (await open(cache, vocab)).json()).model.vocab;

  const model = async (ids, style, speed) => {
    const out = await session.run({
      input_ids: new ort.Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]),
      style: new ort.Tensor('float32', style, [1, 256]), speed: new ort.Tensor('float32', Float32Array.of(speed), [1]),
    });
    return split ? { plan: { tone: out[TONE].data, hum: out[HUM].data, who: out[WHO].data } } : { wave: out.waveform.data };
  };
  model.core = split;
  return new KokoroTTS(model, (text) => ({ input_ids: [0, ...[...text].map((c) => symbols[c]).filter((i) => i !== undefined).slice(0, 510), 0] }));
}

let making = null;                    // the line that is being turned into sound
async function run(job) {
  const t0 = Date.now(), speed = Math.min(2, Math.max(0.5, (job.speed || 1) / (job.pitch || 1)));
  direction = { ...job, speed };
  const line = await tts.generate(job.text, { voice: job.voice, speed });
  await making;                      // one line ahead is enough
  if (cancelled.has(job.epoch)) return;
  making = send({ type: 'line', job, ...line, t0, heap: memories.reduce((a, m) => a + m.buffer.byteLength, 0) });
  if (job.id < 0) await making;      // the test line
  making = making.catch(() => {});   // the page has been told
}

async function pump() {
  if (busy || !tts) return;
  busy = true;
  while (queue.length) {
    const job = queue.shift();
    if (cancelled.has(job.epoch)) continue;
    try { await run(job); } catch (e) {
      postMessage({ type: 'line-error', id: job.id, epoch: job.epoch, message: String(e?.message || e) });
    }
    await new Promise((r) => setTimeout(r, 0));   // lets a cancel message in
  }
  busy = false;
}

onmessage = async ({ data }) => {
  if (data.type === 'load') {
    try {
      limitMemory(data.phone ? [16384, 12288, 8192] : null);
      tts = await openModel(data.plan, data);
      tts.generate_from_ids = generateFromIds;
      await loadVoice(data.voice || 'af_heart');
      await run({ id: -1, epoch: -1, text: 'Ready when you are.', voice: data.voice || 'af_heart', speed: 1 });
      postMessage({ type: 'ready', core: tts.model.core });
      pump();
    } catch (e) { tts = null; postMessage({ type: 'load-error', message: String(e?.message || e) }); }
  } else if (data.type === 'speak') { queue.push(data.job); pump(); }
  else if (data.type === 'cancel') { cancelled.add(data.epoch); }
};

