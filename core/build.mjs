// Builds the voice core: vendor/voice-core-<n>.wasm, and a second copy for browsers that have fused
// multiply-add. Needs Python with zig (pip install ziglang).   node core/build.mjs [path to python]
// Browsers keep these files, so raise the number here and in lib/offline.js after a change.
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const VERSION = 1, python = process.argv[2] || 'python', cwd = fileURLToPath(new URL('.', import.meta.url));
execFileSync(python, ['fft.py', '32'], { cwd, stdio: 'inherit' });          // writes fft.h
for (const [name, extra] of [['', ''], ['-fma', '+relaxed_simd']]) {
  const out = `../vendor/voice-core-${VERSION}${name}.wasm`;
  execFileSync(python, ['-m', 'ziglang', 'cc', '-target', 'wasm32-freestanding', '-mcpu=generic+simd128+atomics+bulk_memory+mutable_globals+sign_ext+nontrapping_fptoint' + extra,
    '-O3', '-ffp-contract=off', '-Wall', '-Wno-unused-function', '-nostdlib', '-o', out, 'core.c', '-Wl,--no-entry', '-Wl,--import-memory', '-Wl,--shared-memory', '-Wl,--max-memory=4294901760',
    '-Wl,--export=__stack_pointer', '-Wl,--export=__heap_base', '-Wl,-s', '-Wl,-z,stack-size=65536'], { cwd, stdio: 'inherit' });
  console.log(out, statSync(new URL(out, import.meta.url)).size);
}
