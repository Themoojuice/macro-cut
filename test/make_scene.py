"""Synthetic macro scene with a grey card, filmed 'with the wrong white balance' (a known cast), as an H.264 clip.
usage: make_scene.py out.mp4 cast.json  (the cast is the INVERSE of the matrix given, i.e. what the fix must undo)"""
import sys, json, numpy as np, cv2, subprocess
out, castf = sys.argv[1], sys.argv[2]
M = np.array(json.load(open(castf)), np.float64).reshape(3, 3); Minv = np.linalg.inv(M)
W, H, N = 1280, 720, 60
rng = np.random.default_rng(1)
def lin(c): c = np.asarray(c, np.float64); return np.where(c <= 0.04045, c / 12.92, ((c + 0.055) / 1.055) ** 2.4)
def srgb(l): l = np.clip(l, 0, 1); return np.where(l <= 0.0031308, 12.92 * l, 1.055 * l ** (1 / 2.4) - 0.055)
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
# blurry green leafy background with a lighter bokeh blob
bg = np.zeros((H, W, 3), np.float32); bg[:] = (0.18, 0.36, 0.12)
noise = cv2.GaussianBlur(rng.random((H, W)).astype(np.float32), (0, 0), 25); noise = (noise - noise.mean()) / noise.std()
bg *= (1 + 0.25 * noise[..., None])
for cx, cy, r, col in [(1100, 120, 90, (0.55, 0.6, 0.35)), (180, 600, 120, (0.12, 0.25, 0.08))]:
    m = np.clip(1 - np.hypot(xx - cx, yy - cy) / r, 0, 1) ** 0.5; bg = bg * (1 - m[..., None]) + np.array(col, np.float32) * m[..., None]
img = bg
# a sharp textured leaf in the middle
leaf = ((xx - 640) / 520) ** 2 + ((yy - 470) / 150) ** 2 < 1
tex = cv2.GaussianBlur(rng.random((H, W)).astype(np.float32), (0, 0), 1.5); tex = (tex - tex.mean()) / tex.std()
leafcol = np.array((0.22, 0.45, 0.1), np.float32) * (1 + 0.12 * tex[..., None])
img = np.where(leaf[..., None], leafcol, img)
# the "spider": dark body, orange-red patch, blue iridescent bands, white tufts
body = ((xx - 640) / 150) ** 2 + ((yy - 380) / 95) ** 2 < 1
img = np.where(body[..., None], np.array((0.06, 0.05, 0.045), np.float32) * (1 + 0.3 * tex[..., None]), img)
patch = ((xx - 600) / 70) ** 2 + ((yy - 370) / 40) ** 2 < 1
img = np.where(patch[..., None], np.array((0.75, 0.22, 0.05), np.float32), img)
for k in range(3):
    band = (np.abs(yy - (345 + 25 * k)) < 5) & (((xx - 710) / 60) ** 2 + ((yy - 370) / 45) ** 2 < 1)
    img = np.where(band[..., None], np.array((0.1, 0.35, 0.8), np.float32), img)
for ex in (560, 600):   # eyes: near-black discs (for Blacks)
    eye = np.hypot(xx - ex, yy - 420) < 14
    img = np.where(eye[..., None], np.array((0.006, 0.006, 0.007), np.float32), img)
tuft = ((xx - 500) / 20) ** 2 + ((yy - 330) / 12) ** 2 < 1
img = np.where(tuft[..., None], np.array((0.85, 0.85, 0.85), np.float32), img)
# grey card (18% grey) and white card on the left
img[80:200, 60:200] = (0.18, 0.18, 0.18); img[80:200, 220:300] = (0.8, 0.8, 0.8)
# the cast: what the camera recorded = Minv · true colour (linear light, sRGB primaries)
cast = np.einsum('ij,hwj->hwi', Minv, img.astype(np.float64))
p = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-s', f'{W}x{H}', '-r', '30', '-i', '-',
    '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv', out], stdin=subprocess.PIPE)
for i in range(N):
    dx, dy = 3 * np.sin(i / 7), 2 * np.cos(i / 5)
    A = np.float32([[1, 0, dx], [0, 1, dy]])
    f = cv2.warpAffine(srgb(cast).astype(np.float32), A, (W, H), borderMode=cv2.BORDER_REFLECT)
    p.stdin.write((np.clip(f, 0, 1) * 255 + 0.5).astype(np.uint8).tobytes())
p.stdin.close(); p.wait()
print('ok', out, 'grey card filmed as', srgb(Minv @ np.array([0.18] * 3)) * 255)
