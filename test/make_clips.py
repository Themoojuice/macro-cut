"""Four short handheld-looking clips for test/batch.py. usage: make_clips.py outdir [secs]
Named like the phone names them. 1 and 2: shake; 3: shake, exposure stepped down 1.2 stops halfway; 4: shake, underexposed."""
import sys, os, subprocess, numpy as np, cv2
out = sys.argv[1]; S = float(sys.argv[2]) if len(sys.argv) > 2 else 2.5; os.makedirs(out, exist_ok=True)
W, H = 1280, 720
for k, name in enumerate(['20261220_101010', '20261221_111111', '20261223_180302', '20261223_190000']):
    rng = np.random.default_rng(k); im = np.zeros((H + 120, W + 120, 3), np.float32)
    for s, a in ((2, .10), (6, .16), (30, .28)):
        n = cv2.GaussianBlur(rng.normal(0, 1, im.shape).astype(np.float32), (0, 0), s); im += a * n / n.std()
    im = np.clip(.42 + .45 * im + np.array([-.08, .04, .02], np.float32), .03, .9)
    p = np.cumsum(rng.normal(0, 2.2, (int(S * 30), 2)), 0); p -= cv2.GaussianBlur(p, (1, 31), 9); p = np.clip(p, -50, 50)
    e = subprocess.Popen(['ffmpeg', '-v', 'error', '-y', '-f', 'rawvideo', '-pix_fmt', 'bgr24', '-s', f'{W}x{H}', '-r', '30', '-i', '-', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '18', '-g', '15', '-pix_fmt', 'yuv420p',
        '-vf', 'scale=out_color_matrix=bt709:out_range=tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-movflags', '+faststart', f'{out}/{name}.mp4'], stdin=subprocess.PIPE)
    for i, (x, y) in enumerate(p):
        f = cv2.warpAffine(im, np.float32([[1, 0, -60 + x], [0, 1, -60 + y]]), (W, H), flags=cv2.INTER_LINEAR)
        g = 2 ** -1.2 if k == 2 and i > len(p) // 2 else 2 ** -1.6 if k == 3 else 1
        e.stdin.write((np.clip((f ** 2.2 * g) ** (1 / 2.2), 0, 1) * 255).astype(np.uint8).tobytes())
    e.stdin.close(); e.wait()
open(f'{out}/20261222_120000.mp4', 'wb').write(b'not a video' * 400)
