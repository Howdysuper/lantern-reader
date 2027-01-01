// Checks the voice core against the full Kokoro model. Run with: node --test test/core.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { isMainThread, Worker, workerData } from 'node:worker_threads';
import { cutModel } from '../lib/cut.js';
import { openVocoder } from '../lib/vocoder.js';
import map from '../lib/voice-map.js';

if (!isMainThread) {
  const { module, memory, who, stack, port } = workerData, core = new WebAssembly.Instance(module, { env: { memory } }).exports;
  core.__stack_pointer.value = stack; port.postMessage('ready'); core.helper(who);
}

const file = (p) => readFile(new URL('../' + p, import.meta.url));
const full = (h) => (h >> 15 ? -1 : 1) * ((h >> 10) & 31 ? (1 + (h & 1023) / 1024) * 2 ** (((h >> 10) & 31) - 15) : (h & 1023) * 2 ** -24);

// core-line.bin is one short line: the plan, hum and style that go into the sound stage, and the sound the full model made of it.
for (const build of ['', '-fma']) for (const threads of [1, 4]) test(`the core${build} makes the same sound as the full model with ${threads} thread(s)`, { skip: !isMainThread }, async () => {
  const raw = new Uint8Array(await file('test/core-line.bin')).buffer, bin = Buffer.concat([await file('vendor/voice-1a.bin'), await file('vendor/voice-1b.bin')]), helpers = [];
  const x = Float32Array.from(new Uint16Array(raw, 0, 65536), full), hum = new Float32Array(raw, 131072, 38400), who = new Float32Array(raw, 284672, 128), want = Float32Array.from(new Uint16Array(raw, 285184, 38400), full);
  const core = await openVocoder({
    module: await WebAssembly.compile(await file(`vendor/voice-core-1${build}.wasm`)), plan: map, weights: async (b) => b.set(bin), threads, limits: [8192],
    spawn: (m) => new Promise((ok, no) => { const { port1, port2 } = new MessageChannel(), w = new Worker(new URL(import.meta.url), { workerData: { ...m, port: port2 }, transferList: [port2] }); helpers.push(w); port1.once('message', () => { port1.close(); ok(); }); w.once('error', no); }),
  });
  for (let round = 0; round < 2; round++) {
    const got = core.run(x, hum, who); let wrong = 0, all = 0;
    assert.equal(got.length, want.length);
    for (let i = 0; i < want.length; i++) { wrong += (got[i] - want[i]) ** 2; all += want[i] ** 2; }
    const db = 10 * Math.log10(wrong / all);
    assert.ok(db < -55, `the difference is ${db.toFixed(1)} dB`);        // silence to the ear. Most of it is the 16-bit numbers in the test file
  }
  for (const w of helpers) await w.terminate();
});

test('cutting a model keeps what leads to an output and drops the rest', { skip: !isMainThread }, () => {
  const field = (n, b) => [n << 3 | 2, ...b.length > 127 ? [b.length & 127 | 128, b.length >> 7] : [b.length], ...b], str = (n, s) => field(n, [...Buffer.from(s)]);
  const node = (takes, gives) => field(1, [...takes.flatMap((t) => str(1, t)), ...gives.flatMap((g) => str(2, g)), ...str(4, 'Op')]), number = (name) => field(5, [...str(8, name), ...field(9, Array(60).fill(7))]);
  const graph = [...node(['in', 'w1'], ['a']), ...node(['a', 'w2'], ['b']), ...node(['b', 'w3'], ['c']), ...str(2, 'g'), ...number('w1'), ...number('w2'), ...number('w3'), ...field(11, str(1, 'in')), ...field(12, str(1, 'c'))];
  const cut = Buffer.from(cutModel(Uint8Array.from([8, 8, ...field(7, graph), ...field(8, [16, 20])]), ['a'])).toString('latin1');
  for (const s of ['w1', 'in']) assert.ok(cut.includes(s), s);
  for (const s of ['w2', 'w3']) assert.ok(!cut.includes(s), s);
  assert.ok(cut.startsWith('\x08\x08\x3a') && cut.endsWith('\x42\x02\x10\x14'));
});
