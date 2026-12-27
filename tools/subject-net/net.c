// The little engine that runs the subject finder (js/subject.js): U²-Net-p as laid out by convert.py. One source for the
// browser (WebAssembly SIMD, build.sh) and for checking natively against the reference (check.py).
// Pictures are stored in blocks of 4 channels (block, row, column, 4 channels), the way the vector unit likes them.
#include <stdint.h>
#ifdef __wasm__
#define EXPORT(n) __attribute__((export_name(#n)))
extern unsigned char __heap_base;
static uint32_t top = 0;
static void *grab(uint32_t n) {   // memory only ever grows; the page throws the whole engine away afterwards
  if (!top) top = (uint32_t)&__heap_base;
  uint32_t p = (top + 63) & ~63u, end = p + n; if (end < p) return 0;
  uint32_t have = __builtin_wasm_memory_size(0) << 16;
  if (end > have && __builtin_wasm_memory_grow(0, (end - have + 65535) >> 16) == (__SIZE_TYPE__)-1) return 0;
  top = end; return (void *)p;
}
static float exp1(float x) {   // e^x, good to 1e-6 relative: enough for the last step
  if (x > 40) x = 40; if (x < -40) x = -40; float n = __builtin_floorf(x * 1.44269504f + 0.5f), r = x - n * 0.693147181f, p = 1;
  for (int i = 8; i; i--) p = 1 + p * r / i; union { int32_t i; float f; } u = { ((int32_t)n + 127) << 23 }; return p * u.f;
}
#else
#define EXPORT(n)
#include <stdlib.h>
#include <math.h>
static void *grab(uint32_t n) { return aligned_alloc(64, (n + 63) & ~63u); }
static float exp1(float x) { return expf(x); }
#endif
typedef float v4 __attribute__((vector_size(16)));
#define S(x) ((v4){ (x), (x), (x), (x) })
static inline v4 max4(v4 a, v4 b) { return (v4)(((int32_t __attribute__((vector_size(16))))a & (a > b)) | ((int32_t __attribute__((vector_size(16))))b & ~(a > b))); }

enum { CONV, POOL, UP, CAT, ADD, SIG };
typedef struct { int32_t kind, out, a, b, cin, cout, k, d; } Op;
#define MAXT 400
static const Op *ops; static int nOps, nT;
static v4 *wt[MAXT], *bias[MAXT];            // per op: weights as [out block][in block][tap][4 in channels] → 4 out channels
static int H[MAXT], W[MAXT], C[MAXT], last[MAXT]; static v4 *T[MAXT]; static uint32_t off[MAXT];
static v4 *arena = 0; static uint32_t arenaN = 0;
static float *in = 0; static int inN = 0;

static float half(uint32_t h) {   // half precision → float
  const uint32_t s = (h & 0x8000) << 16, m = h & 0x7fff; union { uint32_t i; float f; } u;
  if (m < 0x400) { u.f = m * 5.9604645e-8f; u.i |= s; return u.f; }
  u.i = s | ((m << 13) + 0x38000000); return u.f;
}
EXPORT(space) void *space(uint32_t n) { return grab(n); }
// the model file, already in memory. Returns the number of steps, or −1.
EXPORT(load) int load(const uint8_t *f) {
  if (f[0] != 'S' || f[1] != 'P' || f[2] != 'N' || f[3] != '1') return -1;
  nOps = ((const int32_t *)f)[1]; nT = ((const int32_t *)f)[2]; ops = (const Op *)(f + 12);
  if (nT > MAXT || nOps > MAXT) return -1;
  const uint8_t *p = f + 12 + 32 * nOps;
  for (int o = 0; o < nOps; o++) {
    const Op *q = ops + o; if (q->kind != CONV) continue;
    const int kk = q->k * q->k, ob = (q->cout + 3) / 4, ib = (q->cin + 3) / 4;
    const float *b = (const float *)p; const uint16_t *w = (const uint16_t *)(b + q->cout);
    wt[o] = grab(ob * ib * kk * 4 * 16); bias[o] = grab(ob * 16); if (!wt[o] || !bias[o]) return -1;
    float *d = (float *)wt[o], *e = (float *)bias[o];
    for (int B = 0; B < ob; B++) for (int l = 0; l < 4; l++) e[4 * B + l] = 4 * B + l < q->cout ? b[4 * B + l] : 0;
    for (int B = 0; B < ob; B++) for (int I = 0; I < ib; I++) for (int t = 0; t < kk; t++) for (int j = 0; j < 4; j++) for (int l = 0; l < 4; l++) {
      const int co = 4 * B + l, ci = 4 * I + j;
      *d++ = co < q->cout && ci < q->cin ? half(w[(co * q->cin + ci) * kk + t]) : 0;
    }
    p = (const uint8_t *)w + ((2 * q->cout * q->cin * kk + 3) & ~3);
  }
  return nOps;
}
static uint32_t need(int t) { return (uint32_t)((C[t] + 3) / 4) * H[t] * W[t]; }   // in v4
// Where each step's result lives: a slot is reused as soon as nothing needs what's in it any more.
static int plan(int w, int h) {
  int live[MAXT], n = 0; uint32_t peak = 0;
  for (int t = 0; t < nT; t++) last[t] = -1;
  for (int o = 0; o < nOps; o++) { last[ops[o].a] = o; if (ops[o].b >= 0) last[ops[o].b] = o; }
  last[ops[nOps - 1].out] = nOps; W[0] = w; H[0] = h; C[0] = 3;
  for (int o = -1; o < nOps; o++) {
    int t = 0;
    if (o >= 0) {
      const Op *q = ops + o; t = q->out; C[t] = q->cout; W[t] = W[q->a]; H[t] = H[q->a];
      if (q->kind == POOL) { W[t] = (W[t] + 1) / 2; H[t] = (H[t] + 1) / 2; }
      if (q->kind == UP) { W[t] = W[q->b]; H[t] = H[q->b]; }
    }
    uint32_t at = 0, sz = need(t); int moved = 1;   // first gap that fits (live is kept sorted by place)
    (void)moved; int k = 0;
    for (; k < n; k++) { if (off[live[k]] >= at + sz) break; const uint32_t e = off[live[k]] + need(live[k]); if (e > at) at = e; }
    for (int j = n; j > k; j--) live[j] = live[j - 1];
    live[k] = t; n++; off[t] = at; if (at + sz > peak) peak = at + sz;
    int m = 0; for (int j = 0; j < n; j++) if (last[live[j]] > o) live[m++] = live[j]; n = m;
  }
  if (peak > arenaN) { arena = grab(peak * 16); if (!arena) return 0; arenaN = peak; }
  for (int t = 0; t < nT; t++) T[t] = arena + off[t];
  return 1;
}
// one output block, P pixels side by side at (x, y), over the taps that fall inside the picture
#define KERNEL(P) { \
  v4 acc[P]; for (int p = 0; p < P; p++) acc[p] = bs; \
  const v4 *w = wB; \
  for (int I = 0; I < ib; I++, w += 4 * kk) { \
    const v4 *src = s + (uint32_t)I * plane; \
    for (int u = 0; u < nt; u++) { \
      const float *r = (const float *)(src + tapO[u]); const v4 *q = w + 4 * tapI[u]; \
      const v4 w0 = q[0], w1 = q[1], w2 = q[2], w3 = q[3]; \
      for (int p = 0; p < P; p++) acc[p] += S(r[4 * p]) * w0 + S(r[4 * p + 1]) * w1 + S(r[4 * p + 2]) * w2 + S(r[4 * p + 3]) * w3; \
    } } \
  for (int p = 0; p < P; p++) o[p] = relu ? max4(acc[p], S(0.f)) : acc[p]; }
static void conv(int id) {
  const Op *Q = ops + id; const v4 *in4 = T[Q->a]; v4 *out = T[Q->out];
  const int w = W[Q->a], h = H[Q->a], k = Q->k, kk = k * k, d = Q->d & 255, relu = Q->d >> 8, r = k / 2, ib = (Q->cin + 3) / 4, ob = (Q->cout + 3) / 4;
  const uint32_t plane = (uint32_t)w * h;
  for (int B = 0; B < ob; B++) {
    const v4 bs = bias[id][B], *wB = wt[id] + (uint32_t)B * ib * kk * 4;
    for (int y = 0; y < h; y++) {
      v4 *o0 = out + B * plane + (uint32_t)y * w;
      for (int x = 0; x < w;) {
        const int right = w - r * d, P = x < r * d || x + 4 > right ? 1 : x + 8 > right ? 4 : 8; int nt = 0; int32_t tapO[9]; int tapI[9];
        for (int j = -r, t = 0; j <= r; j++) for (int i = -r; i <= r; i++, t++) {
          const int yy = y + j * d, xx = x + i * d; if (yy < 0 || yy >= h || xx < 0 || xx >= w) continue;
          tapO[nt] = i * d + j * d * w; tapI[nt++] = t;
        }
        const v4 *s = in4 + (uint32_t)y * w + x; v4 *o = o0 + x;
        if (P == 8) for (; x + 8 <= right; x += 8, s += 8, o += 8) KERNEL(8)
        else if (P == 4) { KERNEL(4) x += 4; } else { KERNEL(1) x++; }
      }
    }
  }
}
EXPORT(input) float *input(int w, int h) { if (w * h > inN) { in = grab(w * h * 12); if (!in) return 0; inN = w * h; } return plan(w, h) ? in : 0; }   // r, g, b per pixel, already normalised
EXPORT(run) float *run(void) {
  const int w0 = W[0], h0 = H[0];
  for (int i = 0; i < w0 * h0; i++) T[0][i] = (v4){ in[3 * i], in[3 * i + 1], in[3 * i + 2], 0 };
  for (int id = 0; id < nOps; id++) {
    const Op *q = ops + id; const v4 *a = T[q->a]; v4 *o = T[q->out];
    const int w = W[q->out], h = H[q->out], iw = W[q->a], ih = H[q->a], nb = (q->cout + 3) / 4;
    if (q->kind == CONV) conv(id);
    else if (q->kind == POOL) {
      for (int B = 0; B < nb; B++) for (int y = 0; y < h; y++) {
        const v4 *r0 = a + (uint32_t)B * iw * ih + 2 * y * iw, *r1 = 2 * y + 1 < ih ? r0 + iw : r0;
        for (int x = 0; x < w; x++) { const int x1 = 2 * x + 1 < iw ? 2 * x + 1 : 2 * x; *o++ = max4(max4(r0[2 * x], r0[x1]), max4(r1[2 * x], r1[x1])); }
      }
    } else if (q->kind == UP) {
      const float sx = (float)iw / w, sy = (float)ih / h;
      for (int B = 0; B < nb; B++) for (int y = 0; y < h; y++) {
        float fy = (y + 0.5f) * sy - 0.5f; if (fy < 0) fy = 0; int y0 = (int)fy; if (y0 > ih - 1) y0 = ih - 1; const int y1 = y0 + 1 < ih ? y0 + 1 : y0; const v4 v = S(fy - y0);
        const v4 *r0 = a + (uint32_t)(B * ih + y0) * iw, *r1 = a + (uint32_t)(B * ih + y1) * iw;
        for (int x = 0; x < w; x++) {
          float fx = (x + 0.5f) * sx - 0.5f; if (fx < 0) fx = 0; int x0 = (int)fx; if (x0 > iw - 1) x0 = iw - 1; const int x1 = x0 + 1 < iw ? x0 + 1 : x0; const v4 u = S(fx - x0);
          const v4 t = r0[x0] + u * (r0[x1] - r0[x0]), b = r1[x0] + u * (r1[x1] - r1[x0]); *o++ = t + v * (b - t);
        }
      }
    } else if (q->kind == CAT) {
      const v4 *b = T[q->b]; const uint32_t n = (uint32_t)w * h;
      if (q->cin % 4 == 0) { const uint32_t na = n * (q->cin / 4), nn = n * nb; for (uint32_t i = 0; i < na; i++) o[i] = a[i]; for (uint32_t i = na; i < nn; i++) o[i] = b[i - na]; }
      else for (int c = 0; c < 4 * nb; c++) {   // odd channel counts: only the six one-channel maps at the very end
        const int fa = c < q->cin, cb = c - q->cin; const float *s = (const float *)(fa ? a + n * (c / 4) : b + n * (cb / 4)) + (fa ? c : cb) % 4; float *t = (float *)(o + n * (c / 4)) + c % 4;
        for (uint32_t i = 0; i < n; i++) t[4 * i] = c < q->cout ? s[4 * i] : 0;
      }
    } else if (q->kind == ADD) { const v4 *b = T[q->b]; const uint32_t n = need(q->out); for (uint32_t i = 0; i < n; i++) o[i] = a[i] + b[i]; }
    else for (int i = 0; i < w * h; i++) ((float *)o)[4 * i] = 1 / (1 + exp1(-((const float *)a)[4 * i]));
  }
  float *o = (float *)T[ops[nOps - 1].out]; for (int i = 0; i < w0 * h0; i++) in[i] = o[4 * i];   // handed back where the picture came in
  return in;
}
EXPORT(memory_mb) int memory_mb(void) { return arenaN >> 16; }
