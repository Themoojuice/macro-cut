"""Synthetic macro focus sweep for the stack score: a hairy 'spider' (depth 0.15 at the eyes → 0.85 at the back of the
abdomen) on a leaf tilted in depth (0.3 → 1.1), over a far, smooth background; the camera leans in so the focus plane
moves through the scene. Variants change one thing at a time, so each score measure can be checked on its own.
usage: make_stack.py out.mp4 [variant] — variants: good, shallow, shaky, moving, bright, noisy
Writes out.mp4 (1280×720, 60 fps, 1.6 s, H.264 BT.709) and out.json (centre frame to stack, sweep facts)."""
import sys, json, math, subprocess, numpy as np, cv2
out = sys.argv[1]; var = sys.argv[2] if len(sys.argv) > 2 else 'good'
W, H, FPS, N = 1280, 720, 60, 96
rng = np.random.default_rng(7)
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)

def srgb(l): l = np.clip(l, 0, 1); return np.where(l <= 0.0031308, 12.92 * l, 1.055 * l ** (1 / 2.4) - 0.055)
# colour (linear) and depth maps, all-sharp
col = np.zeros((H, W, 3), np.float32); dep = np.full((H, W), 3.0, np.float32)
bgn = cv2.GaussianBlur(rng.random((H, W)).astype(np.float32), (0, 0), 30); bgn = (bgn - bgn.mean()) / bgn.std()
col[:] = np.array((0.10, 0.16, 0.06), np.float32) * (1 + 0.3 * bgn[..., None])
# leaf: veined texture, depth tilts left→right
leaf = ((xx - 640) / 600) ** 2 + ((yy - 520) / 210) ** 2 < 1
vein = (np.abs(np.sin((xx * 0.8 + yy * 0.3) / 9)) ** 8).astype(np.float32)
lt = cv2.GaussianBlur(rng.random((H, W)).astype(np.float32), (0, 0), 1.2); lt = (lt - lt.mean()) / lt.std()
col = np.where(leaf[..., None], np.array((0.16, 0.34, 0.07), np.float32) * (1 + 0.18 * lt[..., None] + 0.35 * vein[..., None]), col)
dep = np.where(leaf, 0.3 + 0.8 * (xx / W), dep)
# spider: abdomen (back, far) + cephalothorax (front, near) with fine hairs; eyes; legs
hair = np.zeros((H, W), np.float32)
for _ in range(2600):
    x, y = rng.uniform(420, 860), rng.uniform(300, 520); a = rng.uniform(0, math.pi); L = rng.uniform(4, 14)
    cv2.line(hair, (int(x), int(y)), (int(x + L * math.cos(a)), int(y + L * math.sin(a))), 1.0, 1, cv2.LINE_AA)
abd = ((xx - 760) / 120) ** 2 + ((yy - 420) / 85) ** 2 < 1
ceph = ((xx - 560) / 105) ** 2 + ((yy - 410) / 80) ** 2 < 1
legs = np.zeros((H, W), np.float32)
leg_lines = []
for k, (x0, y0, a) in enumerate([(520, 360, -2.4), (560, 350, -2.0), (600, 350, -1.2), (630, 360, -0.8), (520, 460, 2.4), (560, 470, 2.0), (600, 470, 1.2), (630, 460, 0.8)]):
    x1, y1 = x0 + 150 * math.cos(a), y0 + 150 * math.sin(a); leg_lines.append((x0, y0, a))
    cv2.line(legs, (x0, y0), (int(x1), int(y1)), 1.0, 9, cv2.LINE_AA)
body = abd | ceph
bcol = np.array((0.05, 0.035, 0.03), np.float32)
col = np.where(legs[..., None] > 0.5, bcol * 1.4, col); dep = np.where(legs > 0.5, 0.25 + 0.3 * np.abs(xx - 580) / 160, dep)
spider_col = np.where(abd[..., None], np.array((0.55, 0.18, 0.04), np.float32), bcol)   # orange abdomen, dark front
spider_col = spider_col * (1 - 0.7 * hair[..., None]) + np.array((0.8, 0.75, 0.65), np.float32) * 0.7 * hair[..., None]
col = np.where(body[..., None], spider_col, col)
dep = np.where(body, 0.15 + 0.7 * np.clip((xx - 455) / 425, 0, 1), dep)
for ex, ey in [(470, 395), (470, 428), (500, 380), (500, 442)]:
    e = np.hypot(xx - ex, yy - ey) < (9 if ex == 470 else 6)
    col = np.where(e[..., None], np.array((0.01, 0.01, 0.012), np.float32), col); dep = np.where(e, 0.12, dep)
    hl = np.hypot(xx - ex + 3, yy - ey + 3) < 2.2
    col = np.where(hl[..., None], np.array((0.9, 0.9, 0.9), np.float32), col)

# the sweep: focus plane position (depth units) over time; blur σ in px = K · |depth − focus|
K = 16.0
t = np.arange(N) / FPS; tc = t[N // 2]
if var == 'shallow': focus = 0.45 + 0.08 * np.sin(2 * math.pi * 0.6 * (t - tc))   # hardly moves: only a slice gets sharp
else: focus = 0.5 + 0.9 * (t - tc) / 0.3 * 0.5                                    # leans through 0.05 → 0.95 in ±0.3 s
jit = {'shaky': 7.0}.get(var, 0.6)                                                   # hand shake (px RMS per frame)
sx = np.cumsum(rng.normal(0, jit, N)) * 0.35 + rng.normal(0, jit, N); sy = np.cumsum(rng.normal(0, jit, N)) * 0.35 + rng.normal(0, jit, N)
sx -= sx[N // 2]; sy -= sy[N // 2]
gain = 2.6 if var == 'bright' else 1.0
noise = 0.03 if var == 'noisy' else 0.006

layers = np.linspace(0.0, 1.2, 19)
def gblur(x, s):   # wide blurs at quarter size (same result to the eye, ~10× quicker)
    if s < 4: return cv2.GaussianBlur(x, (0, 0), s)
    f = 4 if s >= 8 else 2
    sm = cv2.resize(x, (W // f, H // f), interpolation=cv2.INTER_AREA)
    return cv2.resize(cv2.GaussianBlur(sm, (0, 0), s / f), (W, H), interpolation=cv2.INTER_LINEAR)
def render(k):
    f = focus[k]
    c, d = col, dep
    if var == 'moving':   # front legs wave a lot while the frames are taken
        lg = np.zeros((H, W), np.float32)
        for j, (x0, y0, a) in enumerate(leg_lines[:4]):
            a2 = a + 0.6 * math.sin(2 * math.pi * 2.5 * t[k] + j)
            cv2.line(lg, (x0, y0), (int(x0 + 150 * math.cos(a2)), int(y0 + 150 * math.sin(a2))), 1.0, 9, cv2.LINE_AA)
        old = legs > 0.5
        c = np.where((old & ~body)[..., None], col * 0 + np.array((0.16, 0.34, 0.07), np.float32), col)
        c = np.where((lg > 0.5)[..., None], bcol * 1.4, c); d = np.where(lg > 0.5, 0.3, np.where(old & ~body, 0.6, dep))
    acc = np.zeros((H, W, 3), np.float32); wsum = np.zeros((H, W), np.float32)
    # far background: one blur
    q = (d >= 2).astype(np.float32)
    bs = max(K * abs(3 - f) * 0.35, 0.5)
    acc += gblur(c * q[..., None], bs); wsum += gblur(q, bs)
    for li in range(len(layers) - 1):
        q = ((d >= layers[li]) & (d < layers[li + 1])).astype(np.float32)
        if not q.any(): continue
        s = max(K * abs((layers[li] + layers[li + 1]) / 2 - f), 0.35)
        bq = gblur(q, s); bc = gblur(c * q[..., None], s)
        acc = acc * (1 - bq[..., None]) + bc; wsum = wsum * (1 - bq) + bq   # near layers drawn over far ones
    img = acc / np.maximum(wsum, 1e-4)[..., None]
    A = np.float32([[1, 0, sx[k]], [0, 1, sy[k]]])
    img = cv2.warpAffine(img, A, (W, H), flags=cv2.INTER_CUBIC, borderMode=cv2.BORDER_REFLECT)
    img = img * gain + rng.normal(0, noise, img.shape).astype(np.float32)
    return (srgb(img) * 255 + 0.5).clip(0, 255).astype(np.uint8)

p = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', str(FPS), '-i', '-',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '12', '-pix_fmt', 'yuv420p',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', out], stdin=subprocess.PIPE)
for k in range(N): p.stdin.write(render(k).tobytes())
p.stdin.close(); p.wait()
json.dump({'variant': var, 'centre': N // 2, 'fps': FPS, 'focus': [float(x) for x in focus]}, open(out.replace('.mp4', '.json'), 'w'))
print('ok', out, var)
