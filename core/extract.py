# Takes the weights of the sound stage out of the full Kokoro model, at 16 bits, laid out the way core.c reads them.
# Writes vendor/voice-1a.bin, vendor/voice-1b.bin and lib/voice-map.js.   python extract.py model.onnx   (needs onnx)
import onnx, numpy as np, json, sys
from onnx import numpy_helper as nh, helper, TensorProto as T
m = onnx.load(sys.argv[1]); g = m.graph
init = {i.name: nh.to_array(i) for i in g.initializer}
for n in g.node:
    if n.op_type == 'Constant': init[n.output[0]] = nh.to_array(n.attribute[0].t)
G = '/decoder/decoder/generator'
node = {n.name: n for n in g.node}

NR = 8
parts, table = [], {}
def put(name, a, half=True):
    a = np.ascontiguousarray(a, dtype=np.float32)
    raw = (a.astype(np.float16) if half else a).tobytes(); at = sum(len(p) for p in parts)
    table[name] = [at, a.size, 16 if half else 32]; parts.append(raw + b'\0' * (-len(raw) % 16))
def panels(w):                                  # [out, in] -> [panel][in][8]
    o, i = w.shape; p = -(-o // NR); q = np.zeros((p * NR, i), np.float32); q[:o] = w
    return q.reshape(p, NR, i).transpose(0, 2, 1)
def weight(n): return init[node[f'{G}/{n}'].input[1]]
def bias(n): return init[node[f'{G}/{n}'].input[2]]
blocks = {**{f'resblocks.{i}': f'r{i}' for i in range(6)}, 'noise_res.0': 'n0', 'noise_res.1': 'n1'}
info = {}
for b, short in blocks.items():
    for j in range(3):
        for s in (1, 2):
            c = f'{b}/convs{s}.{j}/Conv'; w = weight(c)               # [out, in, taps]
            d = next(a.ints[0] for a in node[f'{G}/{c}'].attribute if a.name == 'dilations'); info[f'{short}.{s}{j}'] = [w.shape[0], w.shape[2], d]
            put(f'{short}.{s}{j}.w', np.stack([panels(w[:, :, k]) for k in range(w.shape[2])])); put(f'{short}.{s}{j}.b', bias(c), False)
            f = f'{b}/adain{s}.{j}/fc/Gemm'; put(f'{short}.{s}{j}.f', weight(f)); put(f'{short}.{s}{j}.g', bias(f), False)
            put(f'{short}.{s}{j}.a', init[f'decoder.decoder.generator.{b}.alpha{s}.{j}'], False)
for i, (stride, pad) in enumerate([(10, 5), (6, 3)]):                 # upsampling: one matrix for each output phase, over 2 input rows
    w = weight(f'ups.{i}/ConvTranspose')                              # [in, out, taps]
    put(f'u{i}.w', np.stack([panels(np.concatenate([w[:, :, q + stride], w[:, :, q]]).T) for q in range(stride)])); put(f'u{i}.b', bias(f'ups.{i}/ConvTranspose'), False)
for i in range(2):
    w = weight(f'noise_convs.{i}/Conv'); put(f'h{i}.w', panels(w.transpose(0, 2, 1).reshape(w.shape[0], -1))); put(f'h{i}.b', bias(f'noise_convs.{i}/Conv'), False)
w = weight('conv_post/Conv'); put('p.w', panels(w.transpose(0, 2, 1).reshape(22, -1))); b = np.zeros(24, np.float32); b[:22] = bias('conv_post/Conv'); put('p.b', b, False)
put('basis', init['decoder.decoder.generator.stft.istft.stft.inverse_basis'], False); put('window', init['decoder.decoder.generator.stft.istft.stft.window_sum'], False)
raw = b''.join(parts); half = -(-len(raw) // 2048) * 1024          # two files, because the web host takes 25 MB at most
open('../vendor/voice-1a.bin', 'wb').write(raw[:half]); open('../vendor/voice-1b.bin', 'wb').write(raw[half:])
text = json.dumps({'size': len(raw), 'table': table, 'blocks': info}, separators=(',', ':')).replace('],"', '],\n"')
open('../lib/voice-map.js', 'w', newline='\n').write('// Where each part of the network sits in vendor/voice-1a.bin and voice-1b.bin: [first byte, how many numbers, bits each].\n// Made by core/extract.py.\nexport default ' + text + ';\n')
print('%.1f MB' % (len(raw) / 1e6))
