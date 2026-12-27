"""Our engine (net.c, built natively) against the reference (the ONNX file in onnxruntime), on pictures.
usage: check.py u2netp.onnx picture.jpg …      needs numpy, opencv-python-headless, onnx, onnxruntime, a C compiler"""
import ctypes, os, subprocess, sys, tempfile
import numpy as np, cv2, onnxruntime
here = os.path.dirname(os.path.abspath(__file__)); d = tempfile.mkdtemp()
subprocess.check_call([sys.executable, f'{here}/convert.py', sys.argv[1], f'{d}/net.bin'])
subprocess.check_call(['cc', '-O3', '-march=native', '-ffast-math', '-shared', '-fPIC', '-o', f'{d}/net.so', f'{here}/net.c', '-lm'])
L = ctypes.CDLL(f'{d}/net.so'); L.input.restype = L.run.restype = ctypes.POINTER(ctypes.c_float)
raw = open(f'{d}/net.bin', 'rb').read(); mem = ctypes.create_string_buffer(len(raw) + 64); at = (ctypes.addressof(mem) + 63) & ~63; ctypes.memmove(at, raw, len(raw))
if L.load(ctypes.c_void_p(at)) < 0: sys.exit('model file not understood')
ref = onnxruntime.InferenceSession(sys.argv[1], providers=['CPUExecutionProvider']); name = ref.get_inputs()[0].name
for f in sys.argv[2:]:   # (the ONNX file only takes 320 × 320)
    x = cv2.resize(cv2.cvtColor(cv2.imread(f), cv2.COLOR_BGR2RGB), (320, 320), interpolation=cv2.INTER_AREA).astype(np.float32)
    x = ((x / max(x.max(), 1e-6) - np.array([.485, .456, .406])) / np.array([.229, .224, .225])).astype(np.float32)
    np.ctypeslib.as_array(L.input(320, 320), (320 * 320 * 3,))[:] = x.ravel(); a = np.ctypeslib.as_array(L.run(), (320, 320)).copy()
    b = ref.run(None, {name: x.transpose(2, 0, 1)[None]})[0][0, 0]; print(f'{os.path.basename(f)}: largest difference {np.abs(a - b).max():.4f}, average {np.abs(a - b).mean():.5f}')
