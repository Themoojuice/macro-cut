"""Fake someone riding the exposure while filming, on top of a real clip.
usage: make_ride.py in.mp4 start secs out.mp4 truth.json [height]     also writes out_steady.mp4: the same frames, same noise, exposure left alone
Per channel: undo a highlight shoulder, change the light by -1.9…+1.6 stops over the clip, put the shoulder back, clip,
add noise, encode. (The shoulder's shape is deliberately not one js/expo.js assumes.)"""
import sys, json, subprocess, numpy as np, cv2
src, t0, secs, out, tj = sys.argv[1:6]; H = int(sys.argv[6]) if len(sys.argv) > 6 else 720; W = round(H * 16 / 9 / 2) * 2
dec = subprocess.Popen(['ffmpeg', '-v', 'error', '-ss', t0, '-t', secs, '-i', src, '-vf', f'scale={W}:{H}', '-r', '30', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-'], stdout=subprocess.PIPE)
enc = [subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{W}x{H}', '-r', '30', '-i', '-', '-c:v', 'libx264', '-g', '30', '-crf', '19', '-preset', 'veryfast', '-vf', 'scale=out_color_matrix=bt709:out_range=tv',
        '-pix_fmt', 'yuv420p', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', f], stdin=subprocess.PIPE) for f in (out, out.replace('.mp4', '_steady.mp4'))]
S = float(secs); keys = [(0, 0), (.13, 0), (.2, 1.6), (.3, 1.6), (.38, -1.9), (.5, -1.9), (.56, 1.1), (.66, 1.1), (.76, -1.2), (.86, -1.2), (.93, .2), (1, .2)]
ride = lambda t: float(np.interp(t / S, [k[0] for k in keys], [k[1] for k in keys]))
c = np.arange(256) / 255.; lin = np.where(c <= .04045, c / 12.92, ((c + .055) / 1.055) ** 2.4); x = -np.log(1 - .965 * lin) / 1.5
def tone(e): y = np.clip((1 - np.exp(-1.5 * x * 2 ** e)) / .965, 0, 1); return (np.where(y <= .0031308, 12.92 * y, 1.055 * y ** (1 / 2.4) - .055) * 255).astype(np.float32)
rng = np.random.default_rng(3); n = 1.2 * rng.normal(0, 1, (H, W, 1)).astype(np.float32); truth = []
while True:
    b = dec.stdout.read(W * H * 3)
    if len(b) < W * H * 3: break
    f = np.frombuffer(b, np.uint8).reshape(H, W, 3); e = ride(len(truth) / 30.); truth.append(e); nz = np.roll(n, (int(rng.integers(H)), int(rng.integers(W))), (0, 1))
    for p, s in zip(enc, (e, 0.)): p.stdin.write(np.clip(cv2.LUT(f, tone(s)) + nz + .5, 0, 255).astype(np.uint8).tobytes())
for p in enc: p.stdin.close(); p.wait()
json.dump(truth, open(tj, 'w')); print(out, len(truth), 'frames')
