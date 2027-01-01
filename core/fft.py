# Writes fft.h: straight-line real Fourier transforms of one fixed size, with the parts that aren't needed left out.
import math, sys
N = int(sys.argv[1]) if len(sys.argv) > 1 else 32
class Graph:
    def __init__(s): s.nodes, s.memo = [], {}
    def mk(s, *k):
        if k not in s.memo: s.memo[k] = len(s.nodes); s.nodes.append(k)
        return s.memo[k]
    def const0(s): return s.mk('0')
    def inp(s, i): return s.mk('in', i)
    def neg(s, a):
        k = s.nodes[a]
        if k[0] == '0': return a
        if k[0] == 'neg': return k[1]
        if k[0] == 'sub': return s.sub(k[2], k[1])
        if k[0] == 'mul': return s.mk('mul', -k[1], k[2]) if ('mul', -k[1], k[2]) in s.memo else s.mk('neg', a)
        return s.mk('neg', a)
    def add(s, a, b):
        A, B = s.nodes[a], s.nodes[b]
        if A[0] == '0': return b
        if B[0] == '0': return a
        if B[0] == 'neg': return s.sub(a, B[1])
        if A[0] == 'neg': return s.sub(b, A[1])
        return s.mk('add', *sorted((a, b)))
    def sub(s, a, b):
        A, B = s.nodes[a], s.nodes[b]
        if B[0] == '0': return a
        if A[0] == '0': return s.neg(b)
        if a == b: return s.const0()
        if B[0] == 'neg': return s.add(a, B[1])
        if A[0] == 'neg': return s.neg(s.add(A[1], b))
        return s.mk('sub', a, b)
    def mul(s, c, a):
        if abs(c) < 1e-14: return s.const0()
        if abs(c - 1) < 1e-14: return a
        if abs(c + 1) < 1e-14: return s.neg(a)
        k = s.nodes[a]
        if k[0] == '0': return a
        if k[0] == 'neg': return s.mul(-c, k[1])
        if k[0] == 'mul': return s.mul(c * k[1], k[2])
        c = round(c, 15)
        if c < 0: return s.neg(s.mk('mul', -c, a))
        return s.mk('mul', c, a)
def cmul(g, x, c, d): return g.sub(g.mul(c, x[0]), g.mul(d, x[1])), g.add(g.mul(c, x[1]), g.mul(d, x[0]))
def rot(g, x, k, n):                              # x * exp(-2 pi i k / n), sharing the multiply when both parts match
    a = -2 * math.pi * k / n; c, d = math.cos(a), math.sin(a)
    if abs(abs(c) - abs(d)) < 1e-12:
        h = abs(c); p, m = g.add(*x), g.sub(x[0], x[1])            # (c + id)(x + iy), |c| = |d|
        re = m if c * d > 0 else p; im = p if c * d > 0 else g.sub(x[1], x[0])
        return g.mul(math.copysign(h, c), re), g.mul(math.copysign(h, c), im)
    return cmul(g, x, c, d)
def rfft(g, x):                                   # real in, bins 0 .. n/2 out
    n = len(x); z = g.const0()
    if n == 1: return [(x[0], z)]
    if n == 2: return [(g.add(x[0], x[1]), z), (g.sub(x[0], x[1]), z)]
    e, o = rfft(g, x[0::2]), rfft(g, x[1::2]); h = n // 2; out = [None] * (h + 1)
    for k in range(h // 2 + 1):
        t = rot(g, o[k], k, n)
        out[k] = g.add(e[k][0], t[0]), g.add(e[k][1], t[1])
        out[h - k] = g.sub(e[k][0], t[0]), g.sub(t[1], e[k][1])
    return out
def irfft(g, X):                                  # bins 0 .. n/2 in, n * the signal out
    h = len(X) - 1; n = 2 * h
    if n == 2: return [g.add(X[0][0], X[1][0]), g.sub(X[0][0], X[1][0])]
    E, O = [], []
    for k in range(h // 2 + 1):
        a, b = X[k], X[h - k]
        E.append((g.add(a[0], b[0]), g.sub(a[1], b[1])))
        O.append(rot(g, (g.sub(a[0], b[0]), g.add(a[1], b[1])), -k, n))
    e, o = irfft(g, E), irfft(g, O); out = [None] * n
    out[0::2], out[1::2] = e, o
    return out
def emit(g, outs, load, store, name, args):
    need, stack = set(), [o for o, _ in outs]
    while stack:
        i = stack.pop()
        if i in need: continue
        need.add(i); k = g.nodes[i]
        if k[0] in ('add', 'sub'): stack += k[1:]
        if k[0] in ('neg',): stack.append(k[1])
        if k[0] == 'mul': stack.append(k[2])
    body, done, count = [], set(), {'add': 0, 'mul': 0}
    def go(i):
        if i in done: return
        k = g.nodes[i]; done.add(i)
        if k[0] in ('add', 'sub'):
            go(k[1]); go(k[2]); count['add'] += 1; body.append(f'v t{i}=wasm_f32x4_{k[0]}(t{k[1]},t{k[2]});')
        elif k[0] == 'neg': go(k[1]); body.append(f'v t{i}=wasm_f32x4_neg(t{k[1]});')
        elif k[0] == 'mul': go(k[2]); count['mul'] += 1; body.append(f'v t{i}=wasm_f32x4_mul(t{k[2]},wasm_f32x4_const_splat({k[1]!r}f));')
        elif k[0] == 'in': body.append(f'v t{i}={load(k[1])};')
        else: body.append(f'v t{i}=wasm_f32x4_const_splat(0.f);')
    for o, p in outs: go(o); body.append(store(p, f't{o}'))
    print(f'// {name}: {count["add"]} additions, {count["mul"]} multiplications', file=sys.stderr)
    return f'static inline __attribute__((always_inline)) void {name}({args}){{' + '\n'.join(body) + '}\n'
H = N // 2
# parts of a spectrum: 0 is bin 0, 1 is bin N/2, then the real and imaginary part of each other bin
part = lambda k, im: (0 if k == 0 else 1) if k in (0, H) else 2 * k + im
out = [f'#define FFT_N {N}\n']
g = Graph(); X = rfft(g, [g.inp(i) for i in range(N)])
out.append(emit(g, [(X[k][im], part(k, im)) for k in range(H + 1) for im in ((0,) if k in (0, H) else (0, 1))], lambda i: f'wasm_v128_load(in+{i}*s)', lambda p, t: f'wasm_v128_store(out+{p}*os,{t});', 'fft', 'const f32*in,long s,f32*out,long os'))
for K in (3, 7, 11):
    g = Graph(); X = rfft(g, [g.inp(i) if i < K else g.const0() for i in range(N)]); outs = []
    out.append(emit(g, [(X[k][im], part(k, im)) for k in range(H + 1) for im in ((0,) if k in (0, H) else (0, 1))], lambda i: f'in[{i}]', lambda p, t: f'out[{p}]={t};', f'taps{K}', 'const v*in,v*out'))
    g = Graph(); z = g.const0(); Y = [(g.inp(part(k, 0)), z if k in (0, H) else g.inp(part(k, 1))) for k in range(H + 1)]; y = irfft(g, Y)
    out.append(emit(g, [(y[j], j) for j in range(N - K + 1)], lambda i: f'wasm_v128_load(in+{i}*s)', lambda p, t: f'wasm_v128_store(out+{p}*os,{t});', f'ifft{K}', 'const f32*in,long s,f32*out,long os'))
open('fft.h', 'w').write('\n'.join(out))
