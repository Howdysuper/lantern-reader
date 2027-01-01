// Everything the app needs to work without internet, and the download for it.
export const isPhone = /iPhone|iPad|Android/i.test(navigator.userAgent) || (/Mac/.test(navigator.platform) && navigator.maxTouchPoints > 1);

const MODEL = 'https://huggingface.co/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/';
const here = (p) => new URL('../vendor/' + p, import.meta.url).href;
// Lantern's own core, for the second stage of the model. New versions need new names, because these files are kept.
const CORE = { cache: 'lantern-engine-1', code: [here('voice-core-1.wasm'), here('voice-core-1-fma.wasm')], pieces: [[here('voice-1a.bin'), 19698688], [here('voice-1b.bin'), 19697040]] };
const both = { cache: 'transformers-cache', vocab: MODEL + 'tokenizer.json', core: CORE };
export const SMALL = { ...both, device: 'wasm', pieces: [[MODEL + 'onnx/model_quantized.onnx', 92361116]] };
const LARGE = { ...both, device: 'webgpu', pieces: [[MODEL + 'onnx/model.onnx', 325532232]] };

let chosen;
/** Which build of the voice model suits this device. */
export function studioPlan() {
  // Safari closes the page when a phone loads the large model, so phones get the small one.
  return chosen ??= (async () => {
    if (isPhone) return SMALL;
    const gpu = await navigator.gpu?.requestAdapter().catch(() => null);
    return gpu ? LARGE : SMALL;
  })();
}

async function files() {
  const { pieces, device, vocab } = await studioPlan(), size = (f) => ({ 'ort-1.31.1.mjs': 53684, 'ort-1.31.1-wasm.mjs': 24738, 'ort-1.31.1.wasm': 14848852, 'ort-1.22.0.mjs': 357582, 'ort-1.22.0-gpu.mjs': 44677, 'ort-1.22.0-gpu.wasm': 21872216 })[f];
  return [
    ['lantern-engine-1', here('kokoro.web.js'), 2135146],
    ...(device === 'wasm' ? ['ort-1.31.1.mjs', 'ort-1.31.1-wasm.mjs', 'ort-1.31.1.wasm'] : ['ort-1.22.0.mjs', 'ort-1.22.0-gpu.mjs', 'ort-1.22.0-gpu.wasm']).map((f) => ['lantern-engine-1', here(f), size(f)]),
    ...CORE.code.map((url) => ['lantern-engine-1', url, 31904]),
    ...CORE.pieces.map(([url, n]) => ['lantern-engine-1', url, n, true]),
    ['transformers-cache', vocab, 3497],
    ...pieces.map(([url, n]) => ['transformers-cache', url, n, true]),
    ...['af_heart', 'af_bella', 'af_nicole', 'am_michael', 'am_fenrir', 'bf_emma'].map((v) => ['lantern-voices', `${MODEL}voices/${v}.bin`, 522240, true]),
  ];
}
/** Deletes engine files that an older version of the app used. */
export async function dropOldFiles() {
  const cache = await caches.open('lantern-engine-1'), keep = new Set((await files()).map((f) => f[1]));
  for (const r of await cache.keys()) if (!keep.has(r.url)) await cache.delete(r);
}

/** Lists what still has to be downloaded. */
export async function missingFiles() {
  if (!('caches' in window)) return null;
  const out = [];
  for (const f of await files()) if (!(await (await caches.open(f[0])).match(f[1]))) out.push(f);
  return out;
}

export async function downloadAll(onprogress) {
  const todo = await missingFiles();
  const total = todo.reduce((a, f) => a + f[2], 0);
  let done = 0;
  for (const [cacheName, url, size, exact] of todo) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`The download failed (${res.status}).`);
    const from = res.body.getReader();
    let got = 0;
    // Saved as it arrives, so a phone never holds the whole file in memory.
    const body = new ReadableStream({
      async pull(c) {
        const { done: end, value } = await from.read();
        if (!end) { got += value.length; onprogress(Math.min(1, (done + got) / total)); c.enqueue(value); return; }
        if (exact && got !== size) c.error(new Error('The download was cut short.')); else c.close();
      },
      cancel: (why) => from.cancel(why),
    });
    const headers = { 'Content-Type': res.headers.get('Content-Type') || 'application/octet-stream', 'Cross-Origin-Resource-Policy': 'cross-origin', 'Cross-Origin-Embedder-Policy': 'require-corp' };
    if (exact) headers['Content-Length'] = String(size);
    await (await caches.open(cacheName)).put(url, new Response(body, { headers }));
    done += size;
  }
  const left = await missingFiles();
  if (left.length) throw new Error('This device didn’t keep the download. It may be low on storage.');
}
