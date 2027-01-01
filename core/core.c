// The fast part of Lantern Reader's voice engine: the network that turns Kokoro's plan for a
// line into sound. It does the same arithmetic as the original in full precision, arranged so
// that it needs about a quarter of the multiplications, and shares the work between cores.
//
// Most of the work is 48 convolutions. Sliding a filter over a signal is the same as multiplying
// their spectra, so each one is done on short overlapping blocks (overlap-save, FFT_N points).
//
// Feature maps are stored as rows in time, with one column for each channel.
// Built with build.mjs. lib/vocoder.js sets up the memory and calls these in order.
#include <wasm_simd128.h>
typedef float f32; typedef unsigned short u16; typedef int i32; typedef unsigned long long u64; typedef v128_t v;
#include "fft.h"
#define NR 8                                    // columns done at once in a matrix product
#define MATS (3*(FFT_N/2-1)+2)                  // real matrices in a filter's spectrum
#define EXPORT(n) __attribute__((export_name(#n)))
#define INLINE static inline __attribute__((always_inline))
#define ADD wasm_f32x4_add
#define SUB wasm_f32x4_sub
#define MUL wasm_f32x4_mul
// a + b * c. Newer browsers can do it in one step.
#ifdef __wasm_relaxed_simd__
#define MADD(a, b, c) wasm_f32x4_relaxed_madd(b, c, a)
#else
#define MADD(a, b, c) ADD(a, MUL(b, c))
#endif
#define SPLAT wasm_f32x4_splat
#define LOAD wasm_v128_load
#define STORE wasm_v128_store

// ---- sharing work between cores ----
// A ticket holds the job's number, how many pieces it has, and the next piece to take. Everyone
// takes pieces until they run out, so fast cores do more, and a core that wakes late delays nobody.
typedef struct { i32 op; i32 a[15]; f32 f[4]; i32 done; } Job;
static Job jobs[64];
static u64 ticket;
static i32 bell, sleepers;
static char *scratch; static i32 scratch_size;
static void piece(const Job *j, i32 t, char *tmp);

static void take(i32 who) {
  for (;;) {
    u64 k = __atomic_fetch_add(&ticket, 1, __ATOMIC_SEQ_CST);
    i32 i = k & 0xfffff, n = (k >> 20) & 0xfffff;
    if (i >= n) return;
    Job *j = &jobs[(k >> 40) & 63];
    piece(j, i, scratch + (long)who * scratch_size);
    if (__atomic_add_fetch(&j->done, 1, __ATOMIC_SEQ_CST) == n) __builtin_wasm_memory_atomic_notify(&j->done, 1);
  }
}
static i32 turn;
static Job *next_job(void) { return &jobs[(turn + 1) & 63]; }
static void start(i32 pieces) {
  Job *j = next_job(); turn++;
  __atomic_store_n(&j->done, 0, __ATOMIC_SEQ_CST);
  // taking a piece past the end is harmless, but the count must not run into the next field
  __atomic_store_n(&ticket, ((u64)(turn & 0xffffff) << 40) | ((u64)pieces << 20), __ATOMIC_SEQ_CST);
  if (pieces > 1) { __atomic_add_fetch(&bell, 1, __ATOMIC_SEQ_CST); if (__atomic_load_n(&sleepers, __ATOMIC_SEQ_CST)) __builtin_wasm_memory_atomic_notify(&bell, 64); }
  take(0);
  for (i32 d, spin = 0, late = 0; (d = __atomic_load_n(&j->done, __ATOMIC_SEQ_CST)) != pieces;)
    if (++spin > 200 && __builtin_wasm_memory_atomic_wait32(&j->done, d, 2000000) == 2 && ++late > 5000) __builtin_trap();   // a helper has died
}
EXPORT(helper) void helper(i32 who) {
  i32 heard = 0;
  for (;;) {
    i32 b;
    for (i32 spin = 0; (b = __atomic_load_n(&bell, __ATOMIC_SEQ_CST)) == heard;) if (++spin > 3000) {
      __atomic_add_fetch(&sleepers, 1, __ATOMIC_SEQ_CST);
      __builtin_wasm_memory_atomic_wait32(&bell, heard, -1);
      __atomic_sub_fetch(&sleepers, 1, __ATOMIC_SEQ_CST);
    }
    heard = b; take(who);
  }
}
EXPORT(setup) void setup(char *s, i32 size) { scratch = s; scratch_size = size; }

// ---- small pieces ----
INLINE long lmin(long a, long b) { return a < b ? a : b; }
INLINE long lmax(long a, long b) { return a > b ? a : b; }
INLINE void clear(f32 *p, long n) { for (long i = 0; i < n; i += 4) STORE(p + i, wasm_f32x4_const_splat(0.f)); }
/** Half precision numbers to full precision. */
INLINE v widen(const u16 *p) {
  v h = wasm_u32x4_load16x4(p), sign = wasm_i32x4_shl(wasm_v128_and(h, wasm_i32x4_const_splat(0x8000)), 16);
  v mag = wasm_i32x4_shl(wasm_v128_and(h, wasm_i32x4_const_splat(0x7fff)), 13);
  return wasm_v128_or(MUL(mag, wasm_f32x4_const_splat(0x1p112f)), sign);
}
/** sin(pi r) squared, for any r. Accurate to about 1 part in 10 million. */
INLINE v sin2pi(v r) {
  r = SUB(r, wasm_f32x4_nearest(r));
  v s = MUL(r, r), p = wasm_f32x4_const_splat(-0.0073704309457144f);
  p = ADD(MUL(p, s), wasm_f32x4_const_splat(0.0821458866111282f));
  p = ADD(MUL(p, s), wasm_f32x4_const_splat(-0.5992645293207921f));
  p = ADD(MUL(p, s), wasm_f32x4_const_splat(2.5501640398773455f));
  p = ADD(MUL(p, s), wasm_f32x4_const_splat(-5.1677127800499703f));
  p = ADD(MUL(p, s), wasm_f32x4_const_splat(3.1415926535897932f));
  p = MUL(p, r);
  return MUL(p, p);
}

/** out = a * b, where b is stored in panels of NR columns. Rows of a are lda apart. */
static void product(const f32 *a, long lda, long rows, long in, const f32 *b, long cols, f32 *out, long ldo) {
  for (long c = 0; c < cols; c += NR, b += in * NR) {
    long i = 0;
    for (; i + 4 <= rows; i += 4) {
      const f32 *p0 = a + i * lda, *p1 = p0 + lda, *p2 = p1 + lda, *p3 = p2 + lda, *q = b;
      v z = wasm_f32x4_const_splat(0.f), a0 = z, a1 = z, b0 = z, b1 = z, c0 = z, c1 = z, d0 = z, d1 = z;
      for (long k = 0; k < in; k++, q += NR) {
        v x = LOAD(q), y = LOAD(q + 4), w;
        w = wasm_v128_load32_splat(p0 + k); a0 = MADD(a0, w, x); a1 = MADD(a1, w, y);
        w = wasm_v128_load32_splat(p1 + k); b0 = MADD(b0, w, x); b1 = MADD(b1, w, y);
        w = wasm_v128_load32_splat(p2 + k); c0 = MADD(c0, w, x); c1 = MADD(c1, w, y);
        w = wasm_v128_load32_splat(p3 + k); d0 = MADD(d0, w, x); d1 = MADD(d1, w, y);
      }
      f32 *o = out + i * ldo + c;
      STORE(o, a0); STORE(o + 4, a1); o += ldo; STORE(o, b0); STORE(o + 4, b1); o += ldo;
      STORE(o, c0); STORE(o + 4, c1); o += ldo; STORE(o, d0); STORE(o + 4, d1);
    }
    for (; i < rows; i++) {
      const f32 *p = a + i * lda, *q = b;
      v a0 = wasm_f32x4_const_splat(0.f), a1 = a0;
      for (long k = 0; k < in; k++, q += NR) { v w = wasm_v128_load32_splat(p + k); a0 = MADD(a0, w, LOAD(q)); a1 = MADD(a1, w, LOAD(q + 4)); }
      STORE(out + i * ldo + c, a0); STORE(out + i * ldo + c + 4, a1);
    }
  }
}

/** Adds up a run of rows for the normalisation: their mean, and how far they stray from it. */
static void measure(const f32 *x, long rows, long C, f32 *mean, f32 *spread) {
  clear(mean, C); clear(spread, C);
  if (rows <= 0) return;
  for (long t = 0; t < rows; t++) for (long c = 0; c < C; c += 4) STORE(mean + c, ADD(LOAD(mean + c), LOAD(x + t * C + c)));
  v n = SPLAT(1.f / rows);
  for (long c = 0; c < C; c += 4) STORE(mean + c, MUL(LOAD(mean + c), n));
  for (long t = 0; t < rows; t++) for (long c = 0; c < C; c += 4) { v d = SUB(LOAD(x + t * C + c), LOAD(mean + c)); STORE(spread + c, ADD(LOAD(spread + c), MUL(d, d))); }
}

// ---- the filter's spectrum ----
// The spectrum matrices sit a little apart from each other, so they don't compete for the same cache lines.
INLINE long mat_step(long C) { return C * C + 80; }
EXPORT(spectrum_size) i32 spectrum_size(i32 C) { return MATS * mat_step(C) * 4; }
static void filter_piece(const Job *j, i32 t) {
  const u16 *w = (const u16 *)j->a[0]; f32 *out = (f32 *)j->a[1]; const long C = j->a[2], K = j->a[3], CC = C * C, step = mat_step(C), from = (long)t * 2048;
  const v scale = wasm_f32x4_const_splat(1.f / FFT_N);
  for (long e = from; e < lmin(from + 2048, CC); e += 4) {
    v in[11], s[FFT_N];
    for (long k = 0; k < K; k++) in[k] = MUL(widen(w + k * CC + e), scale);
    if (K == 3) taps3(in, s); else if (K == 7) taps7(in, s); else taps11(in, s);
    STORE(out + e, s[0]); STORE(out + step + e, s[1]);
    // The network slides its filters without flipping them, which is the conjugate here. The third
    // matrix lets a complex product be done with three real ones.
    for (long b = 1; b < FFT_N / 2; b++) { f32 *o = out + (3 * b - 1) * step + e; v r = s[2 * b], i = wasm_f32x4_neg(s[2 * b + 1]); STORE(o, r); STORE(o + step, i); STORE(o + 2 * step, ADD(r, i)); }
  }
}

// ---- one convolution, with what comes before it ----
// y (or y +=) = filter(snake(normalised x)) + bias
static void conv_piece(const Job *j, i32 t, char *tmp) {
  const f32 *x = (const f32 *)j->a[0]; f32 *y = (f32 *)j->a[1]; const f32 *w = (const f32 *)j->a[2], *shape = (const f32 *)j->a[3], *bias = (const f32 *)j->a[4]; f32 *stats = (f32 *)j->a[5];
  const long T = j->a[6], C = j->a[7], K = j->a[8], d = j->a[9], Q = j->a[10], accumulate = j->a[11];
  const f32 *mul = shape, *add = shape + C, *freq = shape + 2 * C, *inv = shape + 3 * C;
  const long L = FFT_N - K + 1, pad = d * (K - 1) / 2, first = (long)t * Q * L * d, M = Q * d, rows = Q * L * d, S = C + 16;
  const long part = M * C + 48;
  f32 *in = (f32 *)tmp, *X = in + (rows + (K - 1) * d) * S, *Y = X + FFT_N * part, *P = Y + FFT_N * part, *out = P + 4 * M * C;

  // The rows this piece needs, normalised and through the activation: x + sin(a x)^2 / a. Past the ends is silence.
  for (long r = 0; r < rows + (K - 1) * d; r++) {
    long at = first - pad + r; f32 *o = in + r * S;
    if (at < 0 || at >= T) { clear(o, C); continue; }
    const f32 *i = x + at * C;
    for (long c = 0; c < C; c += 4) { v u = ADD(MUL(LOAD(i + c), LOAD(mul + c)), LOAD(add + c)); STORE(o + c, ADD(u, MUL(sin2pi(MUL(u, LOAD(freq + c))), LOAD(inv + c)))); }
  }
  for (long q = 0; q < Q; q++) for (long r = 0; r < d; r++) {
    const f32 *i = in + (q * L * d + r) * S; f32 *o = X + (q * d + r) * C;
    for (long c = 0; c < C; c += 4) fft(i + c, S * d, o + c, part);
  }
  const long step = mat_step(C);
  product(X, C, M, C, w, C, Y, C);
  product(X + part, C, M, C, w + step, C, Y + part, C);
  for (long b = 1; b < FFT_N / 2; b++) {
    const f32 *re = X + 2 * b * part, *im = re + part, *f = w + (3 * b - 1) * step; f32 *yr = Y + 2 * b * part, *yi = yr + part, *sum = P, *A = P + M * C, *B = A + M * C, *D = B + M * C;
    for (long e = 0; e < M * C; e += 4) STORE(sum + e, ADD(LOAD(re + e), LOAD(im + e)));
    product(re, C, M, C, f, C, A, C); product(im, C, M, C, f + step, C, B, C); product(sum, C, M, C, f + 2 * step, C, D, C);
    for (long e = 0; e < M * C; e += 4) { v a = LOAD(A + e), i = LOAD(B + e); STORE(yr + e, SUB(a, i)); STORE(yi + e, SUB(SUB(LOAD(D + e), a), i)); }
  }
  for (long q = 0; q < Q; q++) for (long r = 0; r < d; r++) {
    const f32 *i = Y + (q * d + r) * C; f32 *o = out + (q * L * d + r) * S;
    if (K == 3) for (long c = 0; c < C; c += 4) ifft3(i + c, part, o + c, S * d);
    else if (K == 7) for (long c = 0; c < C; c += 4) ifft7(i + c, part, o + c, S * d);
    else for (long c = 0; c < C; c += 4) ifft11(i + c, part, o + c, S * d);
  }
  const long n = lmin(rows, T - first);
  for (long r = 0; r < n; r++) {
    const f32 *i = out + r * S; f32 *o = y + (first + r) * C;
    if (accumulate) for (long c = 0; c < C; c += 4) STORE(o + c, ADD(LOAD(o + c), ADD(LOAD(i + c), LOAD(bias + c))));
    else for (long c = 0; c < C; c += 4) STORE(o + c, ADD(LOAD(i + c), LOAD(bias + c)));
  }
  measure(y + first * C, n, C, stats + 2 * t * C, stats + (2 * t + 1) * C);
}

// ---- the rest ----
/** Rows of a times a matrix, for the few filters that move in steps. */
static void product_piece(const Job *j, i32 t) {
  const f32 *a = (const f32 *)j->a[0], *b = (const f32 *)j->a[1], *bias = (const f32 *)j->a[2]; f32 *out = (f32 *)j->a[3];
  const long lda = j->a[4], in = j->a[5], cols = j->a[6], ldo = j->a[7], rows = j->a[8], from = (long)t * 32, n = lmin(32, rows - from);
  product(a + from * lda, lda, n, in, b, cols, out + from * ldo, ldo);
  for (long r = 0; r < n; r++) { f32 *o = out + (from + r) * ldo; for (long c = 0; c < cols; c += 4) STORE(o + c, ADD(LOAD(o + c), LOAD(bias + c))); }
}
static void widen_piece(const Job *j, i32 t) {
  const u16 *a = (const u16 *)j->a[0]; f32 *o = (f32 *)j->a[1]; const long n = j->a[2], from = (long)t * 16384;
  for (long i = from; i < lmin(from + 16384, n); i += 4) STORE(o + i, widen(a + i));
}
/** out = leaky((a + b) * scale), where b can be left out. */
static void blend_piece(const Job *j, i32 t) {
  const f32 *a = (const f32 *)j->a[0], *b = (const f32 *)j->a[1]; f32 *o = (f32 *)j->a[2]; const long n = j->a[3], from = (long)t * 16384;
  const v scale = SPLAT(j->f[0]), slope = SPLAT(j->f[1]), z = wasm_f32x4_const_splat(0.f);
  for (long i = from; i < lmin(from + 16384, n); i += 4) {
    v x = LOAD(a + i); if (b) x = ADD(x, LOAD(b + i));
    x = MUL(x, scale); STORE(o + i, wasm_v128_bitselect(MUL(x, slope), x, wasm_f32x4_lt(x, z)));
  }
}
static void measure_piece(const Job *j, i32 t) {
  const long T = j->a[1], C = j->a[2], from = (long)t * j->a[4]; f32 *s = (f32 *)j->a[3];
  measure((const f32 *)j->a[0] + from * C, lmin(j->a[4], T - from), C, s + 2 * t * C, s + (2 * t + 1) * C);
}

// ---- the voice's hum, as pitches ----
// Every 5 samples, the sizes and angles of 11 pitches in the surrounding 20 samples. The angle of
// a silent pitch is decided by rounding, and the network can hear it, so this does the same steps in
// the same order as ONNX Runtime (a chirp-z transform), four frames at a time. The results are the same bits.
#define PN 64
typedef struct { f32 turn[2 * PN], chirp_fft[2 * PN], chirp[40], window[20]; } Tables;
INLINE long rev(long n, long bits) { long r = 0; for (long i = 0; i < bits; i++) r = r << 1 | ((n >> i) & 1); return r; }
INLINE void turn_by(v re, v im, f32 c, f32 s, v *x, v *y) { v C = SPLAT(c), S = SPLAT(s); *x = SUB(MUL(C, re), MUL(S, im)); *y = ADD(MUL(C, im), MUL(S, re)); }
static void pitches(const v *in, v *y, const f32 *turn) {
  for (long i = 0; i < PN; i++) { long r = rev(i, 6); y[2 * i] = in[2 * r]; y[2 * i + 1] = in[2 * r + 1]; }
  for (long i = 2, bits = 1; i <= PN; i <<= 1, bits++) for (long k = 0; k < i / 2; k++) {
    const f32 *a = turn + 2 * rev(k, bits), *b = turn + 2 * rev(i / 2 + k, bits);
    for (long n = 0; n < PN; n += i) {
      v *e = y + 2 * (k + n), *o = e + i, ar, ai, br, bi;
      turn_by(o[0], o[1], a[0], a[1], &ar, &ai); turn_by(o[0], o[1], b[0], b[1], &br, &bi);
      o[0] = ADD(e[0], br); o[1] = ADD(e[1], bi); e[0] = ADD(e[0], ar); e[1] = ADD(e[1], ai);
    }
  }
}
INLINE v arctan(v x) {
  const v one = wasm_f32x4_const_splat(1.f); v a = wasm_f32x4_abs(x), big = wasm_f32x4_gt(a, one), t = wasm_v128_bitselect(wasm_f32x4_div(one, a), a, big), s = MUL(t, t), u = wasm_f32x4_const_splat(0.00282363896258175373f);
  u = ADD(MUL(u, s), wasm_f32x4_const_splat(-0.0159569028764963150f)); u = ADD(MUL(u, s), wasm_f32x4_const_splat(0.0425049886107444763f)); u = ADD(MUL(u, s), wasm_f32x4_const_splat(-0.0748900920152664184f));
  u = ADD(MUL(u, s), wasm_f32x4_const_splat(0.106347933411598206f)); u = ADD(MUL(u, s), wasm_f32x4_const_splat(-0.142027363181114197f)); u = ADD(MUL(u, s), wasm_f32x4_const_splat(0.199926957488059998f)); u = ADD(MUL(u, s), wasm_f32x4_const_splat(-0.333331018686294556f));
  t = ADD(t, MUL(MUL(t, s), u)); t = wasm_v128_bitselect(SUB(wasm_f32x4_const_splat(1.57079632679489662f), t), t, big);
  return wasm_v128_or(t, wasm_v128_and(x, wasm_i32x4_const_splat((i32)0x80000000)));
}
#define HUM 64                                  // frames in one piece
static void hum_piece(const Job *j, i32 t) {
  const f32 *s = (const f32 *)j->a[0]; const Tables *w = (const Tables *)j->a[1]; const long H = j->a[3], from = (long)t * HUM; f32 *out = (f32 *)j->a[2];
  const v pi = wasm_f32x4_const_splat(3.14159265358979324f), zero = wasm_f32x4_const_splat(0.f);
  for (long g = from; g < lmin(from + HUM, H); g += 4) {
    v a[2 * PN], b[2 * PN]; const f32 *f[4]; for (long i = 0; i < 4; i++) f[i] = s + 5 * lmin(g + i, H - 1);
    for (long n = 0; n < 20; n++) { v x = MUL(wasm_f32x4_make(f[0][n], f[1][n], f[2][n], f[3][n]), SPLAT(w->window[n])); a[2 * n] = MUL(x, SPLAT(w->chirp[2 * n])); a[2 * n + 1] = MUL(x, SPLAT(w->chirp[2 * n + 1])); }
    for (long n = 40; n < 2 * PN; n++) a[n] = zero;
    pitches(a, b, w->turn);
    for (long n = 0; n < PN; n++) turn_by(b[2 * n], b[2 * n + 1], w->chirp_fft[2 * n], w->chirp_fft[2 * n + 1], &a[2 * n], &a[2 * n + 1]);
    pitches(a, b, w->turn);
    for (long k = 0; k < 11; k++) {
      const v scale = wasm_f32x4_const_splat(1.f / PN); long q = 2 * ((PN - k) % PN); v re, im; turn_by(MUL(b[q], scale), MUL(b[q + 1], scale), w->chirp[2 * k], w->chirp[2 * k + 1], &re, &im);
      f32 size[4], angle[4]; v p = arctan(wasm_f32x4_div(im, re)), other = wasm_v128_bitselect(ADD(p, pi), SUB(p, pi), wasm_f32x4_gt(im, zero));
      STORE(size, wasm_f32x4_sqrt(ADD(MUL(re, re), MUL(im, im)))); STORE(angle, wasm_v128_bitselect(other, p, wasm_f32x4_lt(re, zero)));
      for (long i = 0; i < lmin(4, H - g); i++) { out[(g + i) * 22 + k] = size[i]; out[(g + i) * 22 + 11 + k] = angle[i]; }
    }
  }
}

// ---- pitches back to a wave ----
/** sin(pi r) */
INLINE v sinpi(v r) {
  v k = wasm_f32x4_nearest(r), s, p, q; r = SUB(r, k); s = MUL(r, r);
  p = wasm_f32x4_const_splat(-0.0073704309457144f); p = ADD(MUL(p, s), wasm_f32x4_const_splat(0.0821458866111282f)); p = ADD(MUL(p, s), wasm_f32x4_const_splat(-0.5992645293207921f));
  p = ADD(MUL(p, s), wasm_f32x4_const_splat(2.5501640398773455f)); p = ADD(MUL(p, s), wasm_f32x4_const_splat(-5.1677127800499703f)); p = ADD(MUL(p, s), wasm_f32x4_const_splat(3.1415926535897932f));
  q = wasm_i32x4_shl(wasm_i32x4_trunc_sat_f32x4(k), 31); return wasm_v128_xor(MUL(p, r), q);
}
INLINE v expo(v x) {
  x = wasm_f32x4_pmin(wasm_f32x4_pmax(x, wasm_f32x4_const_splat(-87.f)), wasm_f32x4_const_splat(87.f));
  v n = wasm_f32x4_nearest(MUL(x, wasm_f32x4_const_splat(1.44269504088896341f))), r = ADD(SUB(x, MUL(n, wasm_f32x4_const_splat(0.693359375f))), MUL(n, wasm_f32x4_const_splat(2.12194440e-4f))), p = wasm_f32x4_const_splat(1.9875691500e-4f);
  p = ADD(MUL(p, r), wasm_f32x4_const_splat(1.3981999507e-3f)); p = ADD(MUL(p, r), wasm_f32x4_const_splat(8.3334519073e-3f)); p = ADD(MUL(p, r), wasm_f32x4_const_splat(4.1665795894e-2f)); p = ADD(MUL(p, r), wasm_f32x4_const_splat(1.6666665459e-1f)); p = ADD(MUL(p, r), wasm_f32x4_const_splat(5.0000001201e-1f));
  p = ADD(ADD(MUL(MUL(p, r), r), r), wasm_f32x4_const_splat(1.f));
  return MUL(p, wasm_i32x4_shl(wasm_i32x4_add(wasm_i32x4_trunc_sat_f32x4(n), wasm_i32x4_const_splat(127)), 23));
}
/** Each row holds 11 loudnesses and 11 phases, and becomes the 20 samples they add up to. */
static void wave_piece(const Job *j, i32 t) {
  const f32 *p = (const f32 *)j->a[0], *basis = (const f32 *)j->a[1]; f32 *out = (f32 *)j->a[2]; const long T = j->a[3], from = (long)t * HUM, n = lmin(HUM, T - from);
  const v over = wasm_f32x4_const_splat(0.318309886183790672f), half = wasm_f32x4_const_splat(0.5f); f32 row[HUM * 24];
  for (long r = 0; r < n; r++) {
    f32 *o = row + r * 24; const f32 *i = p + (from + r) * 24;
    for (long k = 8; k >= 0; k -= 4) {
      v size = expo(LOAD(i + k)), a = MUL(sinpi(MUL(LOAD(i + 11 + k), over)), over), x = MUL(size, sinpi(ADD(a, half))), y = MUL(size, sinpi(a));
      f32 X[4], Y[4]; STORE(X, x); STORE(Y, y); for (long e = 0; e < 4 && k + e < 11; e++) { o[k + e] = X[e]; o[11 + k + e] = Y[e]; }
    }
  }
  product(row, 24, n, 22, basis, 24, out + from * 24, 24);
}
static void piece(const Job *j, i32 t, char *tmp) {
  switch (j->op) {
    case 0: conv_piece(j, t, tmp); break;
    case 1: filter_piece(j, t); break;
    case 2: product_piece(j, t); break;
    case 3: widen_piece(j, t); break;
    case 4: blend_piece(j, t); break;
    case 5: measure_piece(j, t); break;
    case 6: hum_piece(j, t); break;
    case 7: wave_piece(j, t); break;
  }
}

// ---- called from vocoder.js ----
#define SET(...) do { i32 q[] = { __VA_ARGS__ }; for (i32 i = 0; i < (i32)(sizeof q / 4); i++) j->a[i] = q[i]; } while (0)
/** Rows of output in one piece of a convolution. */
EXPORT(rows_each) i32 rows_each(i32 K, i32 d, i32 Q) { return Q * (FFT_N - K + 1) * d; }
EXPORT(scratch_need) i32 scratch_need(i32 C, i32 K, i32 d, i32 Q) {
  i32 M = Q * d, rows = rows_each(K, d, Q), io = rows + FFT_N * d;
  return ((io + rows + FFT_N * d) * (C + 16) + 2 * FFT_N * (M * C + 48) + 4 * M * C + 256) * 4;
}
EXPORT(filter) void filter(i32 w, i32 out, i32 C, i32 K) { Job *j = next_job(); j->op = 1; SET(w, out, C, K); start((C * C + 2047) / 2048); }
EXPORT(conv) void conv(i32 x, i32 y, i32 w, i32 shape, i32 bias, i32 stats, i32 T, i32 C, i32 K, i32 d, i32 Q, i32 accumulate) {
  Job *j = next_job(); j->op = 0; SET(x, y, w, shape, bias, stats, T, C, K, d, Q, accumulate);
  i32 rows = rows_each(K, d, Q); start((T + rows - 1) / rows);
}
EXPORT(matmul) void matmul(i32 a, i32 b, i32 bias, i32 out, i32 lda, i32 in, i32 cols, i32 ldo, i32 rows) { Job *j = next_job(); j->op = 2; SET(a, b, bias, out, lda, in, cols, ldo, rows); start((rows + 31) / 32); }
EXPORT(to_full) void to_full(i32 a, i32 out, i32 n) { Job *j = next_job(); j->op = 3; SET(a, out, n); start((n + 16383) / 16384); }
EXPORT(blend) void blend(i32 a, i32 b, i32 out, i32 n, f32 scale, f32 slope) { Job *j = next_job(); j->op = 4; SET(a, b, out, n); j->f[0] = scale; j->f[1] = slope; start((n + 16383) / 16384); }
EXPORT(hum) void hum(i32 s, i32 tables, i32 out, i32 frames) { Job *j = next_job(); j->op = 6; SET(s, tables, out, frames); start((frames + HUM - 1) / HUM); }
EXPORT(wave) void wave(i32 p, i32 basis, i32 out, i32 T) { Job *j = next_job(); j->op = 7; SET(p, basis, out, T); start((T + HUM - 1) / HUM); }
EXPORT(stats) void stats(i32 x, i32 T, i32 C, i32 out, i32 rows) { Job *j = next_job(); j->op = 5; SET(x, T, C, out, rows); start((T + rows - 1) / rows); }
