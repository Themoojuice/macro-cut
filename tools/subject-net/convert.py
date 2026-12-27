"""U²-Net-p (small salient-object network, Apache-2.0, github.com/xuebinqin/U-2-Net) → the compact file js/subject.js reads.
usage: convert.py u2netp.onnx out.bin        (the .onnx: rembg's v0.0.0 release)
File: 'SPN1', op count, tensor count; per op 8 int32 (kind, out, in a, in b / like, channels in, channels out, kernel, dilation |
relu << 8); then per convolution, in order: biases
(float32), weights (float16; 8 bits wreck this network: a few channels run 50 times hotter than the rest). Padded to 4 bytes."""
import sys, struct, numpy as np, onnx
from onnx import numpy_helper as nh
g = onnx.load(sys.argv[1]).graph
W = {i.name: nh.to_array(i) for i in g.initializer}
CONV, POOL, UP, CAT, ADD, SIG = range(6)
prod = {o: n for n in g.node for o in n.output}
users = {}
for n in g.node:
    for i in n.input: users.setdefault(i, []).append(n)
attr = lambda n: {a.name: (list(a.ints) or a.i) for a in n.attribute}
want = g.output[0].name
# what a Resize copies its size from: follow the size back through Concat/Slice/Cast/... to the tensors whose Shape it takes
def like(name, src):
    seen, st = set(), [name]
    found = []
    while st:
        x = st.pop()
        if x in seen or x not in prod: continue
        seen.add(x); n = prod[x]
        if n.op_type == 'Shape': found.append(n.input[0])
        else: st += list(n.input)
    found = [f for f in found if f != src]
    return found[0]
need, order = set(), []
def visit(name):
    sys.setrecursionlimit(9999)
    if name in need or name in W or name not in prod: return
    need.add(name); n = prod[name]
    ins = list(n.input)
    if n.op_type == 'Resize': ins = [n.input[0], like(n.input[3], n.input[0])]
    if n.op_type == 'Conv': ins = [n.input[0]]
    for i in ins: visit(i)
    order.append(n)
visit(want)
ids, ch, ops, blob, macs = {g.input[0].name: 0}, {0: 3}, [], b'', []
new = lambda name: ids.setdefault(name, max(ids.values()) + 1)
skip = {}
for n in order:
    r = lambda x: ids[skip.get(x, x)]
    if n.op_type == 'Conv':
        w, b = W[n.input[1]], W[n.input[2]]; a = attr(n); d = a['dilations'][0]; k = w.shape[2]
        out = n.output[0]; relu = 0
        u = users.get(out, [])
        if len(u) == 1 and u[0].op_type == 'Relu': relu = 1
        o = new(out); ch[o] = w.shape[0]
        ops.append((CONV, o, r(n.input[0]), -1, w.shape[1], w.shape[0], k, d | relu << 8))
        raw = w.astype('<f2').tobytes(); blob += b.astype('<f4').tobytes() + raw + b'\0' * (-len(raw) % 4)
    elif n.op_type == 'Relu': skip[n.output[0]] = skip.get(n.input[0], n.input[0])
    elif n.op_type == 'MaxPool': o = new(n.output[0]); i = r(n.input[0]); ch[o] = ch[i]; ops.append((POOL, o, i, -1, ch[i], ch[i], 2, 0))
    elif n.op_type == 'Resize': i = r(n.input[0]); l = r(like(n.input[3], n.input[0])); o = new(n.output[0]); ch[o] = ch[i]; ops.append((UP, o, i, l, ch[i], ch[i], 0, 0))
    elif n.op_type == 'Concat':
        cur = r(n.input[0])
        for j, x in enumerate(n.input[1:]):
            b = r(x); o = new(n.output[0] if j == len(n.input) - 2 else f'{n.output[0]}#{j}'); ch[o] = ch[cur] + ch[b]; ops.append((CAT, o, cur, b, ch[cur], ch[o], 0, 0)); cur = o
    elif n.op_type == 'Add': a, b = r(n.input[0]), r(n.input[1]); o = new(n.output[0]); ch[o] = ch[a]; ops.append((ADD, o, a, b, ch[a], ch[a], 0, 0))
    elif n.op_type == 'Sigmoid': i = r(n.input[0]); o = new(n.output[0]); ch[o] = 1; ops.append((SIG, o, i, -1, 1, 1, 0, 0))
    else: raise SystemExit('unknown op ' + n.op_type)
with open(sys.argv[2], 'wb') as f:
    f.write(b'SPN1' + struct.pack('<2i', len(ops), max(ids.values()) + 1))
    for o in ops: f.write(struct.pack('<8i', *o))
    f.write(blob)
print(len(ops), 'ops', max(ids.values()) + 1, 'tensors', len(blob), 'bytes of weights')
