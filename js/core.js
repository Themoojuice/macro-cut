// MacroCut stabilisation core — pure maths, no DOM. Runs in the browser and in Node (tests).
//
// Coordinate conventions
//  - Analysis frames are grayscale Float32 (0..255), display-oriented, w×h pixels, row 0 = top.
//  - "Normalised" coords: origin at frame centre, units of frame HEIGHT, y down.
//      x_n = (x - w/2) / h,  y_n = (y - h/2) / h   → x ∈ [-A/2, A/2], y ∈ [-1/2, 1/2], A = w/h
//  - A similarity transform is [a, b, tx, ty]:  p' = [[a,-b],[b,a]]·p + t
//  - C_k ("camera") maps frame-k normalised coords → world (frame 0) normalised coords.

// ───────────────────────── similarity algebra ─────────────────────────
export const IDENT = Object.freeze([1, 0, 0, 0]);

export function compose(m1, m2) { // m1 ∘ m2
  const [a1, b1, x1, y1] = m1, [a2, b2, x2, y2] = m2;
  return [a1 * a2 - b1 * b2, a1 * b2 + b1 * a2, a1 * x2 - b1 * y2 + x1, b1 * x2 + a1 * y2 + y1];
}
export function invert(m) {
  const [a, b, x, y] = m, d = a * a + b * b;
  const ia = a / d, ib = -b / d;
  return [ia, ib, -(ia * x - ib * y), -(ib * x + ia * y)];
}
export function apply(m, x, y) { return [m[0] * x - m[1] * y + m[2], m[1] * x + m[0] * y + m[3]]; }
export function toParams(m) { return { th: Math.atan2(m[1], m[0]), ls: Math.log(Math.hypot(m[0], m[1])), x: m[2], y: m[3] }; }
export function fromParams(th, ls, x, y) { const s = Math.exp(ls); return [s * Math.cos(th), s * Math.sin(th), x, y]; }

// pixel-space similarity → normalised-space similarity (same frame size w×h on both sides)
export function pixToNorm(m, w, h) {
  const [a, b, tx, ty] = m, cx = w / 2, cy = h / 2;
  return [a, b, (a * cx - b * cy + tx - cx) / h, (b * cx + a * cy + ty - cy) / h];
}

// ───────────────────────── image pyramid ─────────────────────────
export function buildPyramid(gray, w, h, levels) {
  const pyr = [{ d: gray, w, h }];
  for (let l = 1; l < levels; l++) {
    const p = pyr[l - 1], nw = p.w >> 1, nh = p.h >> 1;
    if (nw < 16 || nh < 16) break;
    const tmp = new Float32Array(nw * p.h), out = new Float32Array(nw * nh), s = p.d, W = p.w, H = p.h;
    // separable [1 3 3 1]/8 with 2× decimation
    for (let y = 0; y < H; y++) {
      const r = y * W;
      for (let x = 0; x < nw; x++) {
        const sx = 2 * x, x0 = sx > 0 ? sx - 1 : 0, x3 = sx + 2 < W ? sx + 2 : W - 1, x2 = sx + 1 < W ? sx + 1 : W - 1;
        tmp[y * nw + x] = (s[r + x0] + 3 * s[r + sx] + 3 * s[r + x2] + s[r + x3]) * 0.125;
      }
    }
    for (let y = 0; y < nh; y++) {
      const sy = 2 * y, y0 = sy > 0 ? sy - 1 : 0, y2 = sy + 1 < H ? sy + 1 : H - 1, y3 = sy + 2 < H ? sy + 2 : H - 1;
      for (let x = 0; x < nw; x++) {
        out[y * nw + x] = (tmp[y0 * nw + x] + 3 * tmp[sy * nw + x] + 3 * tmp[y2 * nw + x] + tmp[y3 * nw + x]) * 0.125;
      }
    }
    pyr.push({ d: out, w: nw, h: nh });
  }
  return pyr;
}

function bilin(d, w, h, x, y) {
  if (x < 0) x = 0; else if (x > w - 1.001) x = w - 1.001;
  if (y < 0) y = 0; else if (y > h - 1.001) y = h - 1.001;
  const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i = y0 * w + x0;
  const a = d[i], b = d[i + 1], c = d[i + w], e = d[i + w + 1];
  return a + fx * (b - a) + fy * (c - a) + fx * fy * (a - b - c + e);
}

// ───────────────────────── features (Shi–Tomasi, grid-spread) ─────────────────────────
// Expected min-eigenvalue score of pure sensor noise (5×5 window), from a robust noise estimate.
function noiseFloor(img, w, h) {
  // median |Laplacian| in quarter-units for precision, via histogram
  const med = histPercentile(add => {
    for (let y = 2; y < h - 2; y += 3) for (let x = 2; x < w - 2; x += 3) {
      const i = y * w + x;
      add(4 * Math.abs(4 * img[i] - img[i - 1] - img[i + 1] - img[i - w] - img[i + w]));
    }
  }, 0.5) / 4;
  const sigma = 1.4826 * med / Math.sqrt(20);                    // Laplacian of white noise has σ·√20
  return Math.max(12, 25 * 0.5 * sigma * sigma * 3);               // ~3× the noise-only score
}
// mask(x, y) → boolean (optional). Returns Float32Array [x0,y0,x1,y1,…] in level-0 pixels.
export function detectFeatures(img, w, h, maxN = 160, mask = null, margin = 12, rect = null) {
  const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    gx[i] = (img[i + 1] - img[i - 1]) * 0.5;
    gy[i] = (img[i + w] - img[i - w]) * 0.5;
  }
  // 5×5 box sums of structure tensor (separable)
  const R = 2, xx = new Float32Array(w * h), yy = new Float32Array(w * h), xy = new Float32Array(w * h);
  const txx = new Float32Array(w * h), tyy = new Float32Array(w * h), txy = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let sxx = 0, syy = 0, sxy = 0; const r = y * w;
    for (let x = 0; x < w; x++) {
      const i = r + x; sxx += gx[i] * gx[i]; syy += gy[i] * gy[i]; sxy += gx[i] * gy[i];
      if (x > 2 * R) { const j = i - 2 * R - 1; sxx -= gx[j] * gx[j]; syy -= gy[j] * gy[j]; sxy -= gx[j] * gy[j]; }
      if (x >= R) { const o = i - R; txx[o] = sxx; tyy[o] = syy; txy[o] = sxy; }
    }
  }
  for (let x = 0; x < w; x++) {
    let sxx = 0, syy = 0, sxy = 0;
    for (let y = 0; y < h; y++) {
      const i = y * w + x; sxx += txx[i]; syy += tyy[i]; sxy += txy[i];
      if (y > 2 * R) { const j = i - (2 * R + 1) * w; sxx -= txx[j]; syy -= tyy[j]; sxy -= txy[j]; }
      if (y >= R) { const o = i - R * w; xx[o] = sxx; yy[o] = syy; xy[o] = sxy; }
    }
  }
  const R0 = rect || { x0: 0, y0: 0, x1: w, y1: h }, RW = R0.x1 - R0.x0, RH = R0.y1 - R0.y0;
  const cellsX = rect ? 12 : 16, cellsY = rect ? Math.max(6, Math.round(12 * RH / RW)) : Math.max(6, Math.round(16 * h / w));
  const best = [];
  let maxScore = 0;
  for (let cy = 0; cy < cellsY; cy++) for (let cx = 0; cx < cellsX; cx++) {
    const x0 = Math.max(margin, Math.floor(R0.x0 + cx * RW / cellsX)), x1 = Math.min(w - margin, Math.floor(R0.x0 + (cx + 1) * RW / cellsX));
    const y0 = Math.max(margin, Math.floor(R0.y0 + cy * RH / cellsY)), y1 = Math.min(h - margin, Math.floor(R0.y0 + (cy + 1) * RH / cellsY));
    // two best (spaced) per cell
    let s1 = 0, i1 = -1, s2 = 0, i2 = -1;
    for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
      if (mask && !mask(x, y)) continue;
      const i = y * w + x, a = xx[i], c = yy[i], b = xy[i];
      const hm = (a - c) * 0.5, s = (a + c) * 0.5 - Math.sqrt(hm * hm + b * b);
      if (s > s1) { s2 = s1; i2 = i1; s1 = s; i1 = i; }
      else if (s > s2) { s2 = s; i2 = i; }
    }
    if (i1 >= 0) { best.push([s1, i1]); if (s1 > maxScore) maxScore = s1; }
    if (i2 >= 0) {
      const dx = (i2 % w) - (i1 % w), dy = ((i2 / w) | 0) - ((i1 / w) | 0);
      if (dx * dx + dy * dy > (rect ? 9 : 36)) best.push([s2, i2]);
    }
  }
  // Robust threshold: relative to the typical cell, not the single strongest point
  // (a specular catch-light in a spider's eye would otherwise wipe out all substrate texture).
  const med = best.map(b => b[0]).sort((a, b) => a - b)[best.length >> 1] || 0;
  // Absolute floor tied to sensor noise, so low-contrast (HDR, smooth bokeh) footage still gets points.
  const floor = Math.max(noiseFloor(img, w, h), 0.1 * med, 0.002 * maxScore);
  const sel = best.filter(b => b[0] > floor).sort((a, b) => b[0] - a[0]).slice(0, maxN);
  const out = new Float32Array(sel.length * 2);
  sel.forEach(([, i], k) => { out[2 * k] = i % w; out[2 * k + 1] = (i / w) | 0; });
  return out;
}

// ───────────────────────── keyframe templates for inverse-compositional LK ─────────────────────────
export function makeTemplates(pyr, feats, half) {
  const n = feats.length / 2, L = pyr.length, ws = 2 * half + 1, np = ws * ws, ps = ws + 2;
  const lv = [];
  // The template and its gradients come from one (ws+2)² patch of bilinear samples around the feature (x ± 1 is the
  // neighbouring sample: feature coordinates plus small integers are exact in floating point, so this is the same
  // arithmetic as sampling each tap separately). Clamp/floor/fraction are worked out once per column and row.
  const cx = new Int32Array(ps), cf = new Float64Array(ps), ry = new Int32Array(ps), rf = new Float64Array(ps), S = new Float64Array(ps * ps);
  for (let l = 0; l < L; l++) {
    const { d, w, h } = pyr[l], sc = 1 / (1 << l);
    const T = new Float32Array(n * np), GX = new Float32Array(n * np), GY = new Float32Array(n * np);
    const Hinv = new Float32Array(n * 3), mg = new Float32Array(n * 2), ok = new Uint8Array(n);
    for (let f = 0; f < n; f++) {
      const px = feats[2 * f] * sc, py = feats[2 * f + 1] * sc, base = f * np;
      for (let u = -half - 1, j = 0; u <= half + 1; u++, j++) bilinAxis(px + u, w, cx, cf, j);
      for (let v = -half - 1, j = 0; v <= half + 1; v++, j++) bilinAxis(py + v, h, ry, rf, j);
      for (let v = 0, q = 0; v < ps; v++) { const y0 = ry[v], fy = rf[v]; for (let u = 0; u < ps; u++, q++) S[q] = bilinAt(d, w, cx[u], cf[u], y0, fy); }
      let sgx = 0, sgy = 0, k = 0;
      for (let v = 1; v <= ws; v++) for (let u = 1; u <= ws; u++, k++) {
        const q = v * ps + u;
        T[base + k] = S[q];
        const gxv = (S[q + 1] - S[q - 1]) * 0.5, gyv = (S[q + ps] - S[q - ps]) * 0.5;
        GX[base + k] = gxv; GY[base + k] = gyv; sgx += gxv; sgy += gyv;
      }
      const mx = sgx / np, my = sgy / np;
      let a = 0, b = 0, c = 0;
      for (k = 0; k < np; k++) {
        const ax = GX[base + k] - mx, ay = GY[base + k] - my;
        a += ax * ax; b += ax * ay; c += ay * ay;
      }
      const det = a * c - b * b;
      if (det > 1e-3 * (a + c) * (a + c) && a + c > 1) {
        Hinv[3 * f] = c / det; Hinv[3 * f + 1] = -b / det; Hinv[3 * f + 2] = a / det; ok[f] = 1;
      }
      mg[2 * f] = mx; mg[2 * f + 1] = my;
    }
    lv.push({ T, GX, GY, Hinv, mg, ok });
  }
  return { lv, half, np, n };
}

// bilin() split by axis: the clamped integer cell and fraction of one coordinate (identical arithmetic).
function bilinAxis(x, n, cell, frac, j) {
  if (x < 0) x = 0; else if (x > n - 1.001) x = n - 1.001;
  const x0 = x | 0; cell[j] = x0; frac[j] = x - x0;
}
function bilinAt(d, w, x0, fx, y0, fy) {
  const i = y0 * w + x0, a = d[i], b = d[i + 1], c = d[i + w], e = d[i + w + 1];
  return a + fx * (b - a) + fy * (c - a) + fx * fy * (a - b - c + e);
}

// Track keyframe features into current pyramid. guess: Float32Array of predicted level-0 positions.
export function trackLK(tpl, feats, cur, guess, maxErr = 14) {
  const { lv, half, np, n } = tpl, L = Math.min(lv.length, cur.length), ws = 2 * half + 1;
  const out = new Float32Array(n * 2), status = new Uint8Array(n);
  const cx = new Int32Array(ws), cf = new Float64Array(ws), ry = new Int32Array(ws), rf = new Float64Array(ws), buf = new Float64Array(np);
  const gxm = new Float64Array(np), gym = new Float64Array(np);
  // window taps at (ox + u, oy + v): bilinear cells/fractions per column and row, then the taps themselves
  const prep = (ox, oy, w, h) => {
    for (let u = -half, j = 0; u <= half; u++, j++) bilinAxis(ox + u, w, cx, cf, j);
    for (let v = -half, j = 0; v <= half; v++, j++) bilinAxis(oy + v, h, ry, rf, j);
  };
  for (let f = 0; f < n; f++) {
    let dx = (guess[2 * f] - feats[2 * f]) / (1 << (L - 1));
    let dy = (guess[2 * f + 1] - feats[2 * f + 1]) / (1 << (L - 1));
    let good = true;
    for (let l = L - 1; l >= 0; l--) {
      const T = lv[l];
      if (!T.ok[f]) { if (l === 0) good = false; if (l > 0) { dx *= 2; dy *= 2; } continue; }
      const { d, w, h } = cur[l], sc = 1 / (1 << l);
      const px = feats[2 * f] * sc, py = feats[2 * f + 1] * sc, base = f * np;
      const h0 = T.Hinv[3 * f], h1 = T.Hinv[3 * f + 1], h2 = T.Hinv[3 * f + 2], mx = T.mg[2 * f], my = T.mg[2 * f + 1];
      const TT = T.T, GX = T.GX, GY = T.GY;
      for (let k = 0; k < np; k++) { gxm[k] = GX[base + k] - mx; gym[k] = GY[base + k] - my; }
      const iters = l === L - 1 ? 10 : 7;
      for (let it = 0; it < iters; it++) {
        let bx = 0, by = 0, k = 0;
        prep(px + dx, py + dy, w, h);
        for (let v = 0; v < ws; v++) {
          const r = ry[v] * w, fy = rf[v];
          for (let u = 0; u < ws; u++, k++) {
            const fx = cf[u], i = r + cx[u], a = d[i], b = d[i + 1], c = d[i + w], e4 = d[i + w + 1];
            const e = (a + fx * (b - a) + fy * (c - a) + fx * fy * (a - b - c + e4)) - TT[base + k];
            bx += gxm[k] * e; by += gym[k] * e;
          }
        }
        // brightness-offset invariant (zero-mean) update
        const ddx = h0 * bx + h1 * by, ddy = h1 * bx + h2 * by;
        dx -= ddx; dy -= ddy;
        if (ddx * ddx + ddy * ddy < 1e-4) break;
      }
      if (l > 0) { dx *= 2; dy *= 2; }
      else {
        // residual after convergence (offset-compensated)
        let s = 0, sa = 0, k = 0;
        prep(px + dx, py + dy, w, h);
        for (let v = 0; v < ws; v++) for (let u = 0; u < ws; u++, k++) {
          const e = bilinAt(d, w, cx[u], cf[u], ry[v], rf[v]) - TT[base + k]; buf[k] = e; s += e;
        }
        const m = s / np;
        for (k = 0; k < np; k++) sa += Math.abs(buf[k] - m);
        // contrast-relative: fine hair texture resamples with large absolute residuals but is still well tracked
        let tm = 0, tv = 0;
        for (k = 0; k < np; k++) tm += TT[base + k];
        tm /= np;
        for (k = 0; k < np; k++) tv += Math.abs(TT[base + k] - tm);
        if (sa / np > Math.max(maxErr, 0.5 * tv / np)) good = false;
        const nx = feats[2 * f] + dx, ny = feats[2 * f + 1] + dy;
        if (!(nx > 1 && ny > 1 && nx < w - 2 && ny < h - 2)) good = false;
      }
    }
    out[2 * f] = feats[2 * f] + dx; out[2 * f + 1] = feats[2 * f + 1] + dy;
    status[f] = good && Number.isFinite(dx) && Number.isFinite(dy) ? 1 : 0;
  }
  return { pts: out, status };
}

// ───────────────────────── robust similarity fit ─────────────────────────
function lsqSimilarity(S, D, idx) {
  let msx = 0, msy = 0, mdx = 0, mdy = 0; const n = idx.length;
  for (const i of idx) { msx += S[2 * i]; msy += S[2 * i + 1]; mdx += D[2 * i]; mdy += D[2 * i + 1]; }
  msx /= n; msy /= n; mdx /= n; mdy /= n;
  let num1 = 0, num2 = 0, den = 0;
  for (const i of idx) {
    const sx = S[2 * i] - msx, sy = S[2 * i + 1] - msy, dx = D[2 * i] - mdx, dy = D[2 * i + 1] - mdy;
    num1 += sx * dx + sy * dy; num2 += sx * dy - sy * dx; den += sx * sx + sy * sy;
  }
  if (den < 1e-9) return null;
  const a = num1 / den, b = num2 / den;
  return [a, b, mdx - (a * msx - b * msy), mdy - (b * msx + a * msy)];
}

function countInliers(M, S, D, idx, thr2, out) {
  let c = 0; out.length = 0;
  for (const i of idx) {
    const x = M[0] * S[2 * i] - M[1] * S[2 * i + 1] + M[2] - D[2 * i];
    const y = M[1] * S[2 * i] + M[0] * S[2 * i + 1] + M[3] - D[2 * i + 1];
    if (x * x + y * y < thr2) { c++; out.push(i); }
  }
  return c;
}

export function ransacSimilarity(S, D, idx, thr = 1.2, iters = 160, seed = 1, prior = null) {
  if (idx.length < 4) return null;
  let s = seed >>> 0 || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
  const thr2 = thr * thr, tmp = [];
  let best = null, bestC = 0, bestIn = [];
  for (let it = 0; it < iters; it++) {
    const i = idx[(rnd() * idx.length) | 0], j = idx[(rnd() * idx.length) | 0];
    if (i === j) continue;
    const ux = S[2 * j] - S[2 * i], uy = S[2 * j + 1] - S[2 * i + 1];
    const vx = D[2 * j] - D[2 * i], vy = D[2 * j + 1] - D[2 * i + 1];
    const den = ux * ux + uy * uy; if (den < 25) continue;
    const a = (vx * ux + vy * uy) / den, b = (vy * ux - vx * uy) / den;
    const sc = Math.hypot(a, b); if (sc < 0.7 || sc > 1.4) continue;
    const M = [a, b, D[2 * i] - (a * S[2 * i] - b * S[2 * i + 1]), D[2 * i + 1] - (b * S[2 * i] + a * S[2 * i + 1])];
    const c = countInliers(M, S, D, idx, thr2, tmp);
    if (c > bestC) { bestC = c; best = M; bestIn = tmp.slice(); }
  }
  // Temporal stickiness: when two motion layers compete (spider vs leaf), keep following the one the
  // prediction points at unless the other clearly dominates. Flipping layers frame-to-frame is jitter.
  if (prior) {
    const pin = []; countInliers(prior, S, D, idx, (thr * 2.5) ** 2, pin);
    if (pin.length >= 6 && pin.length >= 0.6 * bestC) {
      const Mp = lsqSimilarity(S, D, pin);
      if (Mp) { const t = []; const c = countInliers(Mp, S, D, idx, thr2, t); if (c >= 4) { best = Mp; bestIn = t; bestC = c; } }
    }
  }
  if (!best || bestC < 4) return null;
  let M = best, inl = bestIn;
  for (let r = 0; r < 3; r++) {
    const M2 = lsqSimilarity(S, D, inl); if (!M2) break;
    const t = [];
    const c = countInliers(M2, S, D, idx, thr2, t);
    if (c < 4) break;
    M = M2; inl = t;
  }
  // inlier RMS
  let e = 0;
  for (const i of inl) {
    const x = M[0] * S[2 * i] - M[1] * S[2 * i + 1] + M[2] - D[2 * i];
    const y = M[1] * S[2 * i] + M[0] * S[2 * i + 1] + M[3] - D[2 * i + 1];
    e += x * x + y * y;
  }
  return { M, inliers: inl.length, rms: Math.sqrt(e / inl.length), inlierIdx: inl };
}

// ───────────────────────── sharpness metric ─────────────────────────
// High-percentile |Laplacian| (focus measure). Histogram percentile: O(n), no sorting.
const _hist = new Uint32Array(1024);
function histPercentile(fill, q) {
  _hist.fill(0); let n = 0;
  fill(v => { _hist[v > 1023 ? 1023 : v | 0]++; n++; });
  const target = q * n; let c = 0;
  for (let i = 0; i < 1024; i++) { c += _hist[i]; if (c >= target) return i; }
  return 1023;
}
export function frameSharpness(g, w, h) {
  // Laplacian on a 2×2-binned grid: real detail survives, per-pixel sensor noise averages out.
  const W2 = w >> 1, H2 = h >> 1;
  const b = (x, y) => { const i = 2 * y * w + 2 * x; return (g[i] + g[i + 1] + g[i + w] + g[i + w + 1]) * 0.25; };
  return histPercentile(add => {
    for (let y = 2; y < H2 - 2; y += 2) for (let x = 2 + (y & 2); x < W2 - 2; x += 2) {
      add(4 * Math.abs(4 * b(x, y) - b(x - 1, y) - b(x + 1, y) - b(x, y - 1) - b(x, y + 1)));
    }
  }, 0.97) / 4;
}

// ───────────────────────── frame-to-world tracker ─────────────────────────
// Tracks every frame against a keyframe (drift-free while the keyframe stays valid),
// falls back to frame-to-frame, re-keys when the view has changed too much.
export class MotionTracker {
  constructor(w, h, opts = {}) {
    this.w = w; this.h = h;
    this.levels = opts.levels || 4;
    this.half = opts.half || 7;
    this.maxFeatures = opts.maxFeatures || 180;
    this.roi = opts.roi || null; // {x, y, r} in world-normalised coords
    this.kf = null; this.prev = null; this.frame = 0; this.seed = 7;
  }

  _mask(C) {
    if (!this.roi) return null;
    const inv = invert(C), [cx, cy] = apply(inv, this.roi.x, this.roi.y);
    const r = this.roi.r / Math.hypot(C[0], C[1]) * this.h;
    const px = cx * this.h + this.w / 2, py = cy * this.h + this.h / 2, r2 = r * r;
    const fn = (x, y) => (x - px) * (x - px) + (y - py) * (y - py) < r2;
    fn.rect = { x0: Math.max(0, px - r), y0: Math.max(0, py - r), x1: Math.min(this.w, px + r), y1: Math.min(this.h, py + r) };
    return fn;
  }

  _makeKey(pyr, C) {
    const m = this._mask(C);
    const feats = detectFeatures(pyr[0].d, this.w, this.h, this.maxFeatures, m, 12, m ? m.rect : null);
    const tpl = makeTemplates(pyr, feats, this.half);
    return { pyr, C, feats, tpl, n0: 0, Q: IDENT.slice(), sharp: frameSharpness(pyr[1].d, pyr[1].w, pyr[1].h) };
  }

  _estimate(key, pyr, guessM) {
    const n = key.feats.length / 2;
    if (n < 6) return null;
    const guess = new Float32Array(n * 2);
    for (let i = 0; i < n; i++) {
      const [x, y] = apply(guessM, key.feats[2 * i], key.feats[2 * i + 1]);
      guess[2 * i] = x; guess[2 * i + 1] = y;
    }
    const { pts, status } = trackLK(key.tpl, key.feats, pyr, guess);
    const idx = []; for (let i = 0; i < n; i++) if (status[i]) idx.push(i);
    const fit = ransacSimilarity(key.feats, pts, idx, 1.2, 160, this.seed++, guessM);
    if (!fit) return null;
    fit.tracked = idx.length;
    // Rotation/scale are only trustworthy if the inliers are spread out. A tight cluster (e.g. only the
    // spider has texture) pins translation but not rotation/scale: keep those from the prediction instead.
    let mx = 0, my = 0;
    for (const i of fit.inlierIdx) { mx += key.feats[2 * i]; my += key.feats[2 * i + 1]; }
    mx /= fit.inliers; my /= fit.inliers;
    let sp = 0;
    for (const i of fit.inlierIdx) sp += (key.feats[2 * i] - mx) ** 2 + (key.feats[2 * i + 1] - my) ** 2;
    sp = Math.sqrt(sp / fit.inliers);
    fit.spread = sp / this.h;
    if (fit.spread < 0.14) {
      const a = guessM[0], b = guessM[1];
      let tx = 0, ty = 0;
      for (const i of fit.inlierIdx) {
        tx += pts[2 * i] - (a * key.feats[2 * i] - b * key.feats[2 * i + 1]);
        ty += pts[2 * i + 1] - (b * key.feats[2 * i] + a * key.feats[2 * i + 1]);
      }
      fit.M = [a, b, tx / fit.inliers, ty / fit.inliers];
      fit.transOnly = true;
    }
    return fit;
  }

  // Wide translation search at the coarsest pyramid level (used only to re-acquire after a failure).
  _globalGuess(key, pyr, guessM) {
    const L = Math.min(key.pyr.length, pyr.length) - 1, sc = 1 << L;
    const A = key.pyr[L], B = pyr[L], R = 14;
    const pts = [];
    for (let y = 4; y < A.h - 4; y += 2) for (let x = 4; x < A.w - 4; x += 2) {
      const [qx, qy] = apply(guessM, x * sc, y * sc);
      pts.push(x, y, qx / sc, qy / sc);
    }
    let best = Infinity, bx = 0, by = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      let sad = 0, n = 0, sd = 0;
      for (let i = 0; i < pts.length; i += 4) {
        const qx = pts[i + 2] + dx, qy = pts[i + 3] + dy;
        if (qx < 0 || qy < 0 || qx > B.w - 1.001 || qy > B.h - 1.001) continue;
        const d = bilin(B.d, B.w, B.h, qx, qy) - A.d[pts[i + 1] * A.w + pts[i]];
        sd += d; sad += Math.abs(d); n++;
      }
      if (n < pts.length / 16) continue;
      const score = (sad - Math.abs(sd)) / n; // brightness-offset tolerant
      if (score < best) { best = score; bx = dx; by = dy; }
    }
    return [guessM[0], guessM[1], guessM[2] + bx * sc, guessM[3] + by * sc];
  }

  // gray: Float32Array w*h. Returns { C, ok, inliers, rekey }
  push(gray) {
    const pyr = buildPyramid(gray, this.w, this.h, this.levels);
    this.frame++;
    if (!this.kf) {
      this.kf = this._makeKey(pyr, IDENT.slice());
      this.kf.n0 = this.kf.feats.length / 2;
      this.prev = { pyr, C: IDENT.slice(), ok: true };
      this.fails = 0;
      return { C: IDENT.slice(), ok: true, inliers: this.kf.n0, rekey: true };
    }
    const kf = this.kf;
    let C = null, ok = false, inliers = 0, Q = null;
    const minIn = Math.max(8, Math.round(0.2 * kf.n0));
    const good = f => f && f.inliers >= minIn;
    // constant-velocity prediction (handles deliberate follow-pans)
    let pred = kf.Q;
    if (kf.Qp) pred = [kf.Q[0], kf.Q[1], 2 * kf.Q[2] - kf.Qp[2], 2 * kf.Q[3] - kf.Qp[3]];
    let fit = this._estimate(kf, pyr, pred);
    if (!good(fit) && kf.Qp) fit = this._estimate(kf, pyr, kf.Q) || fit;
    if (!good(fit) && kf.n0 >= 12) fit = this._estimate(kf, pyr, this._globalGuess(kf, pyr, kf.Q)) || fit;
    if (good(fit)) {
      Q = fit.M; inliers = fit.inliers; ok = true;
      C = compose(kf.C, invert(pixToNorm(Q, this.w, this.h)));
    } else {
      // Frame-to-frame fallback. If the previous frame was itself lost its camera is a placeholder,
      // but relative motion is still right and the gap gets re-interpolated afterwards.
      const pk = this._makeKey(this.prev.pyr, this.prev.C);
      const vel = this.prev.vel || IDENT;
      let f2 = this._estimate(pk, pyr, vel);
      if (!(f2 && f2.inliers >= 8) && pk.feats.length >= 24) f2 = this._estimate(pk, pyr, this._globalGuess(pk, pyr, vel)) || f2;
      if (f2 && f2.inliers >= Math.max(8, 0.2 * pk.feats.length / 2)) {
        C = compose(this.prev.C, invert(pixToNorm(f2.M, this.w, this.h)));
        ok = this.prev.ok; inliers = f2.inliers; this._f2 = f2.M;
        if (!ok) { this.relock = true; }
      }
    }
    // Physically implausible single-frame rotation/zoom jumps are tracking errors, not camera motion.
    if (C && this.prev.ok) {
      const d = toParams(compose(invert(this.prev.C), C));
      if (Math.abs(d.th) > 0.04 || Math.abs(d.ls) > 0.03) { C = null; Q = null; ok = false; }
    }
    let rekey = false;
    const f2ok = !Q && C !== null;   // recovered via frame-to-frame
    if (ok || f2ok) {
      if (ok) this.fails = 0;
      if (Q) {
        const p = toParams(Q);
        rekey = inliers < 0.6 * kf.n0 || Math.abs(p.th) > 0.06 || Math.abs(p.ls) > 0.05;
        kf.Qp = kf.Q; kf.Q = Q;
      } else rekey = true;
      if (!ok) this.fails++;
    } else {
      // Lost (blur, occlusion). Keep the last good keyframe so we can re-acquire against it;
      // only give up on it if it was poor or we've been lost for a while.
      this.fails++;
      C = this.prev.C.slice();
      if (kf.n0 < 12 || this.fails > 20) rekey = true;
    }
    if (rekey) {
      const cand = this._makeKey(pyr, C); cand.n0 = cand.feats.length / 2;
      // Never swap a good anchor for a blurrier/emptier frame: during focus loss we keep the
      // last sharp anchor and re-acquire against it when focus returns.
      const kfBad = kf.n0 < 12;
      const candOk = cand.n0 >= Math.max(12, 0.3 * kf.n0) && cand.sharp >= 0.65 * kf.sharp;
      if ((kfBad && cand.n0 > kf.n0) || candOk || (f2ok && cand.n0 >= 12) || (this.fails > 20 && cand.n0 >= 12)) this.kf = cand;
      else rekey = false;
    }
    // per-frame velocity in pixel space (for predicting the next frame-to-frame step)
    let vel = IDENT;
    if (C && this.prev.C) { const d = compose(invert(C), this.prev.C); vel = [1, 0, d[2] * this.h, d[3] * this.h]; }
    this.prev = { pyr, C, ok, vel };
    return { C, ok, inliers, rekey };
  }
}

// ───────────────────────── gap filling ─────────────────────────
// Replace camera estimates on failed frames by interpolating (in θ, log-scale, x, y) between good neighbours.
export function fillGaps(C, ok, times) {
  const N = C.length, out = C.map(m => m.slice());
  let i = 0;
  while (i < N) {
    if (ok[i]) { i++; continue; }
    let j = i; while (j < N && !ok[j]) j++;
    const L = i - 1, R = j < N ? j : -1;
    for (let k = i; k < j; k++) {
      if (L < 0 && R < 0) break;
      if (L < 0) { out[k] = C[R].slice(); continue; }
      if (R < 0) { out[k] = C[L].slice(); continue; }
      const u = (times[k] - times[L]) / Math.max(1e-9, times[R] - times[L]);
      const a = toParams(C[L]), b = toParams(C[R]);
      let dth = b.th - a.th; while (dth > Math.PI) dth -= 2 * Math.PI; while (dth < -Math.PI) dth += 2 * Math.PI;
      out[k] = fromParams(a.th + u * dth, a.ls + u * (b.ls - a.ls), a.x + u * (b.x - a.x), a.y + u * (b.y - a.y));
    }
    i = j;
  }
  return out;
}

// ───────────────────────── path smoothing + auto crop ─────────────────────────
function unwrap(arr) {
  for (let i = 1; i < arr.length; i++) {
    let d = arr[i] - arr[i - 1];
    while (d > Math.PI) { arr[i] -= 2 * Math.PI; d -= 2 * Math.PI; }
    while (d < -Math.PI) { arr[i] += 2 * Math.PI; d += 2 * Math.PI; }
  }
  return arr;
}

function medianStep(times) {
  const d = []; for (let i = 1; i < times.length; i++) d.push(times[i] - times[i - 1]);
  d.sort((a, b) => a - b); return d.length ? Math.max(1e-4, d[d.length >> 1]) : 1 / 30;
}

// O(N) Gaussian approximation: three box passes (σ in frames), optional mask weights on the first pass.
export function boxSmooth3(vals, sigma, mask) {
  const n = vals.length;
  const r = Math.max(0, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2));
  if (!r || n < 2) return Float64Array.from(vals);
  const pv = new Float64Array(n + 1), pw = new Float64Array(n + 1);
  let cur = Float64Array.from(vals);
  for (let pass = 0; pass < 3; pass++) {
    for (let i = 0; i < n; i++) {
      const w = pass === 0 && mask ? (mask[i] ? 1 : 0) : 1;
      pv[i + 1] = pv[i] + cur[i] * w; pw[i + 1] = pw[i] + w;
    }
    const out = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const a = Math.max(0, i - r), b = Math.min(n, i + r + 1), ws = pw[b] - pw[a];
      out[i] = ws > 0 ? (pv[b] - pv[a]) / ws : cur[i];
    }
    cur = out;
  }
  return cur;
}

// Smooth a per-frame requirement (a level, a pull) without ever going below it: spread each value over the
// smoothing kernel's full reach first, then smooth. Result ≥ input everywhere and changes gradually.
export function easeUp(req, sigma) {
  const n = req.length, r = Math.max(0, Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2)), win = 3 * r;
  if (!r) return Float64Array.from(req);
  const dil = new Float64Array(n);
  for (let i = 0; i < n; i++) { let m = 0; for (let k = Math.max(0, i - win); k <= Math.min(n - 1, i + win); k++) m = Math.max(m, req[k]); dil[i] = m; }
  return boxSmooth3(dil, sigma, null);
}

function gaussSmooth(vals, times, sigma, mask) {
  const n = vals.length, out = new Float64Array(n);
  if (sigma <= 0) { out.set(vals); return out; }
  let lo = 0;
  for (let i = 0; i < n; i++) {
    const t = times[i];
    while (times[lo] < t - 3 * sigma) lo++;
    let s = 0, ws = 0;
    for (let j = lo; j < n && times[j] <= t + 3 * sigma; j++) {
      if (mask && !mask[j]) continue;
      const d = times[j] - t, w = Math.exp(-d * d / (2 * sigma * sigma));
      s += w * vals[j]; ws += w;
    }
    out[i] = ws > 0 ? s / ws : vals[i];
  }
  return out;
}

// Given W (output-norm-independent warp, display-norm → source-norm) and framing,
// return the minimum total zoom Z such that the output rectangle stays inside the source.
// framing: { A (source aspect), Ao (output aspect), base, rot (rad), panX, panY }
export function needZoom(W, fr) {
  const [s0x, s0y] = apply(W, fr.panX, fr.panY);
  const hx = fr.A / 2, hy = 0.5;
  if (Math.abs(s0x) >= hx || Math.abs(s0y) >= hy) return Infinity;
  const c = Math.cos(fr.rot), s = Math.sin(fr.rot);
  let umax = Infinity;
  for (const [ox, oy] of [[-fr.Ao / 2, -0.5], [fr.Ao / 2, -0.5], [fr.Ao / 2, 0.5], [-fr.Ao / 2, 0.5]]) {
    const rx = fr.base * (c * ox - s * oy), ry = fr.base * (s * ox + c * oy);
    const vx = W[0] * rx - W[1] * ry, vy = W[1] * rx + W[0] * ry;
    if (vx > 1e-12) umax = Math.min(umax, (hx - s0x) / vx); else if (vx < -1e-12) umax = Math.min(umax, (hx + s0x) / -vx);
    if (vy > 1e-12) umax = Math.min(umax, (hy - s0y) / vy); else if (vy < -1e-12) umax = Math.min(umax, (hy + s0y) / -vy);
  }
  return 1 / umax;
}

// Output height in source-height units at zoom 1. quarter = extra 90° turns applied by the user.
export function framingBase(A, Ao, quarter = 0) {
  const odd = (quarter & 1) === 1, Aq = odd ? 1 / A : A, Hq = odd ? A : 1;
  return Hq * Math.min(1, Aq / Ao);
}

/**
 * opts: {
 *   C: Array<[a,b,tx,ty]> | null, times: Float64Array (s), kept: Uint8Array|null,
 *   mode: 'smooth'|'lock', sigma (s), rotation: bool, zoom: bool, strength (0..1),
 *   A, Ao, rot (rad), zoomUser (>=1), panX, panY, maxCrop (fraction, e.g. 0.2)
 * }
 * returns { M: Float64Array(N*4) output-norm → source-display-norm similarity per frame,
 *           Z, cropPct (what steadying itself zooms in by: not your own Zoom or tilt), limitedFrames }
 */
export function computeStabilisation(o) {
  const N = o.times.length;
  const q = o.quarter || 0;
  const fr = { A: o.A, Ao: o.Ao, base: framingBase(o.A, o.Ao, q), rot: (o.rot || 0) + q * Math.PI / 2, panX: o.panX || 0, panY: o.panY || 0 };
  const M = new Float64Array(N * 4);
  const zFrame = needZoom(IDENT, fr);
  const zFloor = Math.max(o.zoomUser || 1, zFrame);
  // o.free (black background): the picture may move past the clip's edges (they're filled black), so no zoom-in;
  // instead each frame's view may wander at most o.drift (0.3) of the picture from where it was filmed.
  const free = !!o.free, drift = o.drift || 0.3;
  const p0 = apply(IDENT, fr.panX, fr.panY);
  const need = W => {
    if (!free) return needZoom(W, fr);
    const s = apply(W, fr.panX, fr.panY);
    return Math.abs(s[0] - p0[0]) <= drift * fr.A && Math.abs(s[1] - p0[1]) <= drift ? zFloor : Infinity;
  };
  const W = new Array(N);
  const haveStab = !!(o.C && o.C.length === N);
  let Z = zFloor, adjusted = 0, touching = 0, paths = null;
  if (haveStab) {
    const C = o.C;
    const P = [unwrap(Float64Array.from(C, m => Math.atan2(m[1], m[0]))),
      Float64Array.from(C, m => Math.log(Math.hypot(m[0], m[1]))),
      Float64Array.from(C, m => m[2]), Float64Array.from(C, m => m[3])];
    const mask = o.kept && o.kept.some(v => v) ? o.kept : null;
    const dt = medianStep(o.times);
    const lock = o.mode === 'lock';
    const st = o.strength == null ? 1 : o.strength;
    const active = [o.rotation !== false, o.zoom !== false, true, true];
    // Ladder of smoothing strengths, strongest first. Where the crop budget can't cover the strongest,
    // we fall back to weaker low-pass for those moments only: slow drift is followed, jitter still removed.
    const sig = Math.max(0.05, o.sigma || 0.8);
    const ladder = lock ? [Infinity, 4, 2, 1, 0.5, 0.25, 0.12, 0.06] : [];
    if (!lock) { for (let x = sig; x > 0.05; x *= 0.6) ladder.push(x); ladder.push(0.04); }
    const mkPath = (sg) => P.map((arr, c) => {
      if (!active[c]) return Float64Array.from(arr);
      let sm;
      if (sg === Infinity) { let t = 0, n = 0; for (let i = 0; i < N; i++) if (!mask || mask[i]) { t += arr[i]; n++; } sm = new Float64Array(N).fill(t / Math.max(1, n)); }
      else sm = boxSmooth3(arr, sg / dt, mask);
      return Float64Array.from(arr, (v, i) => v + st * (sm[i] - v));
    });
    const L = [mkPath(ladder[0])];
    const warp = (i, Sx) => compose(invert(C[i]), fromParams(Sx[0][i], Sx[1][i], Sx[2][i], Sx[3][i]));
    const zMax = free ? zFloor : zFloor * (1 + Math.max(0, o.maxCrop ?? 0.2));
    let needMax = 0;
    for (let i = 0; i < N; i++) if (!o.kept || o.kept[i]) needMax = Math.max(needMax, need(warp(i, L[0])));
    Z = Math.min(Math.max(needMax, zFloor), zMax);
    let S = L[0].map(a => Float64Array.from(a));
    if (needMax > Z * 1.0001) {
      // feasible level per frame (0 = strongest smoothing)
      const nL = ladder.length, feas = new Float64Array(N);
      for (let j = 1; j < nL; j++) L.push(mkPath(ladder[j]));
      for (let i = 0; i < N; i++) {
        let j = 0;
        while (j < nL - 1 && need(warp(i, L[j])) > Z) j++;
        feas[i] = (o.kept && !o.kept[i]) ? 0 : j;
      }
      // spread + ease the level changes in time so the switch itself is invisible.
      // The spread covers the whole smoothing kernel, so the eased level never dips below what a frame needs
      // (a dip forced a one-frame jump back up: a visible shudder on very shaky clips).
      const lvS = easeUp(feas, 0.2 / dt);
      for (let i = 0; i < N; i++) {
        const lv = Math.min(nL - 1, Math.max(lvS[i], feas[i]));
        const j0 = Math.floor(lv), j1 = Math.min(nL - 1, j0 + 1), u = lv - j0;
        for (let c = 0; c < 4; c++) S[c][i] = L[j0][c][i] + u * (L[j1][c][i] - L[j0][c][i]);
        if (lv > 1e-3) adjusted++;
      }
      // last resort: frames that still don't fit (even light smoothing) get pulled toward the raw camera.
      // Work out how far each frame must be pulled, then ease the pull in time like the levels above, so
      // neighbouring frames move together instead of each snapping by a different amount.
      const S0 = S.map(a => Float64Array.from(a)), pull = new Float64Array(N);
      const pulled = (i, m) => { for (let c = 0; c < 4; c++) S[c][i] = S0[c][i] + m * (P[c][i] - S0[c][i]); };
      for (let i = 0; i < N; i++) {
        if ((o.kept && !o.kept[i]) || need(warp(i, S0)) <= Z * 1.0001) continue;
        let lo = 0, hi = 1;   // lo = too little pull, hi = enough
        for (let it = 0; it < 16; it++) { const m = (lo + hi) / 2; pulled(i, m); if (need(warp(i, S)) <= Z) hi = m; else lo = m; }
        pull[i] = hi; pulled(i, 0); touching++;
      }
      if (touching) {
        const pS = easeUp(pull, 0.15 / dt);
        for (let i = 0; i < N; i++) pulled(i, Math.min(1, Math.max(pS[i], pull[i])));
      }
    }
    for (let i = 0; i < N; i++) W[i] = warp(i, S);
    paths = { rx: P[2], ry: P[3], sx: S[2], sy: S[3], rth: P[0], sth: S[0] };
  }
  const c = Math.cos(fr.rot), s = Math.sin(fr.rot), k = fr.base / Z;
  const F = [k * c, k * s, fr.panX, fr.panY];
  for (let i = 0; i < N; i++) {
    const m = compose(haveStab ? W[i] : IDENT, F);
    M[4 * i] = m[0]; M[4 * i + 1] = m[1]; M[4 * i + 2] = m[2]; M[4 * i + 3] = m[3];
  }
  return { M, Z, zFloor, cropPct: (1 - zFloor / Z) * 100, limitedFrames: adjusted, touchingFrames: touching, paths };
}

// Clamp a pan so that the un-stabilised view fits at zoom z.
// Black background: a "camera" per frame that follows the glowing subject's centre (cx, cy: height units, centred;
// NaN where nothing glowed, filled from the nearest measured frames), for computeStabilisation with o.free.
export function glowCameras(cx, cy) {
  const N = cx.length, X = Float64Array.from(cx), Y = Float64Array.from(cy), ok = [];
  for (let i = 0; i < N; i++) if (X[i] === X[i] && Y[i] === Y[i]) ok.push(i);
  if (!ok.length) return null;
  for (let i = 0, j = 0; i < N; i++) {
    if (X[i] === X[i] && Y[i] === Y[i]) continue;
    while (j + 1 < ok.length && ok[j + 1] < i) j++;
    const a = ok[j], b = ok[Math.min(ok.length - 1, j + 1)];
    const u = b > a && i > a ? Math.min(1, (i - a) / (b - a)) : 0;   // before the first / after the last: hold
    X[i] = X[a] + u * (X[b] - X[a]); Y[i] = Y[a] + u * (Y[b] - Y[a]);
  }
  return Array.from({ length: N }, (_, i) => [1, 0, -X[i], -Y[i]]);
}

export function clampPan(A, Ao, quarter, rot, z, panX, panY) {
  const base = framingBase(A, Ao, quarter);
  const fr = { A, Ao, base, rot: rot + quarter * Math.PI / 2, panX, panY };
  if (needZoom(IDENT, fr) <= z) return [panX, panY];
  let lo = 0, hi = 1;
  for (let i = 0; i < 20; i++) {
    const m = (lo + hi) / 2; fr.panX = panX * m; fr.panY = panY * m;
    if (needZoom(IDENT, fr) <= z) lo = m; else hi = m;
  }
  return [panX * lo, panY * lo];
}

// nearest frame index for time t (times sorted ascending)
export function frameAt(times, t) {
  let lo = 0, hi = times.length - 1;
  if (hi < 0) return 0;
  while (lo < hi) { const m = (lo + hi) >> 1; if (times[m] < t) lo = m + 1; else hi = m; }
  if (lo > 0 && Math.abs(times[lo - 1] - t) <= Math.abs(times[lo] - t)) return lo - 1;
  return lo;
}

// ───────────────────────── auto-trim suggestions ─────────────────────────
// Keep the stretches that are in focus and not mid-sweep. Returns [{start, end}] (seconds).
export function suggestCuts(times, sharp, ok, C, o = {}) {
  const N = times.length; if (N < 3) return [{ start: 0, end: times[N - 1] || 0 }];
  const dt = medianStep(times);
  const sorted = Array.from(sharp).sort((a, b) => a - b), ref = sorted[Math.floor(0.85 * (N - 1))] || 1;
  const blurFrac = o.blur ?? 0.4, minKeep = o.minKeep ?? 1.2, maxGap = o.maxGap ?? 0.6;
  const speed = new Float64Array(N);
  for (let k = 1; k < N; k++) speed[k] = Math.hypot(C[k][2] - C[k - 1][2], C[k][3] - C[k - 1][3]) / Math.max(1e-3, times[k] - times[k - 1]);
  speed[0] = speed[1];
  // a "sweep" is camera motion well above this clip's normal handheld following (frame-heights per second)
  const medSpeed = Array.from(speed).sort((a, b) => a - b)[N >> 1];
  const sweep = o.sweep ?? Math.max(1.2, 3 * medSpeed);
  const spS = boxSmooth3(speed, 0.15 / dt, null);
  const bad = new Float64Array(N);
  for (let k = 0; k < N; k++) bad[k] = (!ok[k] || sharp[k] < blurFrac * ref || spS[k] > sweep) ? 1 : 0;
  const badS = boxSmooth3(bad, 0.2 / dt, null);
  let segs = [];
  for (let k = 0; k < N;) {
    if (badS[k] >= 0.5) { k++; continue; }
    let j = k; while (j < N && badS[j] < 0.5) j++;
    segs.push({ start: times[k], end: j < N ? times[j] : times[N - 1] + dt });
    k = j;
  }
  // merge tiny gaps, drop tiny keeps
  const merged = [];
  for (const s of segs) {
    const last = merged[merged.length - 1];
    if (last && s.start - last.end < maxGap) last.end = s.end; else merged.push({ ...s });
  }
  segs = merged.filter(s => s.end - s.start >= minKeep);
  return segs.length ? segs : [{ start: times[0], end: times[N - 1] + dt }];
}

// ───────────────────────── best bits ─────────────────────────
// Per analysis frame (RGBA rows from FS_ANALYSIS: red = luma, green = brightest channel; row 0 = top, display-oriented):
// [share of the lit picture that's blown out, share of the top / bottom / left / right edge the lit picture touches].
// On a black background "lit" is the subject, so the edge shares say whether the frame cuts it off.
export const FRAMING_N = 5;
export function frameFraming(rgba, w, h, lit = 45) {
  let n = 0, hot = 0;
  for (let i = 0, end = w * h * 4; i < end; i += 4) if (rgba[i] > lit) { n++; if (rgba[i + 1] >= 250) hot++; }
  const on = (x, y) => rgba[4 * (y * w + x)] > lit;
  let t = 0, b = 0, l = 0, r = 0;
  for (let x = 0; x < w; x++) { if (on(x, 0) || on(x, 1)) t++; if (on(x, h - 1) || on(x, h - 2)) b++; }
  for (let y = 0; y < h; y++) { if (on(0, y) || on(1, y)) l++; if (on(w - 1, y) || on(w - 2, y)) r++; }
  return [n > 0.002 * w * h ? hot / n : 0, t / w, b / w, l / h, r / h];
}

// Best bits: the moments worth keeping, as parts in clip order, for a short cut joined with dissolves.
// A frame is good when it is sharp for this clip (o.sharp × its 85th-percentile sharpness), tracked, not in a fast
// sweep, not blown out and (o.dark: black background) not cut off by the frame. Runs of good frames carry on through
// short soft spells (a subject swinging through focus), take a little padding into the soft dips either side (the
// dissolves blend there), and the best runs are kept, in clip order, until o.target seconds of the clip (0: all).
// Returns { segments, hold (time of the frame to hold at the end), stats }.
export function bestBits(times, a, o = {}) {
  const N = times.length;
  if (N < 3) return { segments: [{ start: 0, end: times[N - 1] || 0 }], hold: null, stats: null };
  const dt = medianStep(times);
  const thr = o.sharp ?? 0.7, minShot = o.minShot ?? 0.6, bridge = Math.round((o.bridge ?? 0.4) / dt);
  const pad = Math.round((o.pad ?? 0.12) / dt), hotMax = o.hot ?? 0.12, edgeMax = o.edge ?? 0.1;
  const { sharp, ok, C } = a, frm = a.frm && a.frm.length === N * FRAMING_N ? a.frm : null;
  const okS = []; for (let k = 0; k < N; k++) if (ok[k]) okS.push(sharp[k]);
  okS.sort((x, y) => x - y);
  let top = 0; for (let k = 0; k < N; k++) if (sharp[k] > top) top = sharp[k];
  const ref = okS[Math.floor(0.85 * (okS.length - 1))] || top || 1;
  // sharpness for this clip, median of three (one odd frame neither makes nor breaks a moment)
  const s = Float64Array.from(sharp, v => v / ref), sm = new Float64Array(N);
  for (let k = 0; k < N; k++) {
    const x = s[Math.max(0, k - 1)], y = s[k], z = s[Math.min(N - 1, k + 1)];
    sm[k] = Math.max(Math.min(x, y), Math.min(Math.max(x, y), z));
  }
  // fast sweeps, as in suggestCuts
  const speed = new Float64Array(N);
  for (let k = 1; k < N; k++) speed[k] = Math.hypot(C[k][2] - C[k - 1][2], C[k][3] - C[k - 1][3]) / Math.max(1e-3, times[k] - times[k - 1]);
  speed[0] = speed[1];
  const medSpeed = Array.from(speed).sort((x, y) => x - y)[N >> 1];
  const spS = boxSmooth3(speed, 0.15 / dt, null), sweep = o.sweep ?? Math.max(1.2, 3 * medSpeed);
  // why each frame is out (for the summary): 1 lost track, 2 sweep, 3 blown out, 4 cut off, 5 soft; 0 good
  const why = new Uint8Array(N);
  for (let k = 0; k < N; k++) {
    const e = frm ? Math.max(frm[5 * k + 1], frm[5 * k + 2], frm[5 * k + 3], frm[5 * k + 4]) : 0;
    why[k] = !ok[k] ? 1 : spS[k] > sweep ? 2 : frm && frm[5 * k] > hotMax ? 3 : o.dark && e > edgeMax ? 4 : sm[k] < thr ? 5 : 0;
  }
  // runs: good frames, carried across soft gaps up to `bridge` frames long (any other kind of bad frame ends a run)
  let runs = [];
  for (let k = 0; k < N;) {
    if (why[k]) { k++; continue; }
    let last = k, j = k + 1;
    while (j < N) {
      if (!why[j]) { last = j; j++; continue; }
      let g = j; while (g < N && why[g] === 5 && g - j < bridge) g++;
      if (g < N && !why[g] && g - j <= bridge) { j = g; continue; }
      break;
    }
    runs.push({ a: k, b: last }); k = last + 1;
  }
  // padding into the soft dips either side, never into a neighbour or a frame that's out for another reason
  for (let r = 0; r < runs.length; r++) {
    const R = runs[r], lo = r ? runs[r - 1].b + 1 : 0, hi = r < runs.length - 1 ? runs[r + 1].a - 1 : N - 1;
    let a0 = R.a; while (a0 > lo && R.a - a0 < pad && why[a0 - 1] === 5) a0--;
    let b0 = R.b; while (b0 < hi && b0 - R.b < pad && why[b0 + 1] === 5) b0++;
    R.pa = a0; R.pb = b0;
  }
  const len = R => times[R.pb] - times[R.pa] + dt;
  runs = runs.filter(R => len(R) >= minShot);
  for (const R of runs) {
    let t = 0, g = 0; for (let k = R.a; k <= R.b; k++) { t += Math.min(sm[k], 1.5); if (!why[k]) g++; }
    R.q = (t / (R.b - R.a + 1)) * (g / (R.b - R.a + 1));
  }
  // keep the best until the target is reached; a long run is cut down to its best stretch when only part is needed
  let keep = runs;
  if (o.target > 0 && runs.reduce((x, R) => x + len(R), 0) > o.target + 0.5) {
    keep = []; let total = 0;
    for (const R of [...runs].sort((x, y) => y.q - x.q)) {
      const rest = o.target - total; if (rest < minShot * 0.75) break;
      if (len(R) > rest + 0.5) {
        const n = Math.max(Math.round(Math.max(rest, 1.5 * minShot) / dt), 2);
        if (R.pb - R.pa + 1 > n) {
          let best = -1, at = R.pa, acc = 0;
          for (let k = R.pa; k <= R.pb; k++) {
            acc += why[k] ? 0 : Math.min(sm[k], 1.5); if (k - n >= R.pa) acc -= why[k - n] ? 0 : Math.min(sm[k - n], 1.5);
            if (k - R.pa + 1 >= n && acc > best) { best = acc; at = k - n + 1; }
          }
          keep.push({ ...R, a: at, b: at + n - 1, pa: at, pb: at + n - 1 }); total += n * dt; continue;
        }
      }
      keep.push(R); total += len(R);
    }
    keep.sort((x, y) => x.a - y.a);
  }
  if (!keep.length) return { segments: [], hold: null, stats: stats() };
  // end on a sharp frame (the one held at the end): the last part stops at the sharpest of its last good frames
  const L = keep[keep.length - 1];
  let h = L.b; for (let k = L.b; k >= Math.max(L.a, L.b - Math.round(0.4 / dt)); k--) if (!why[k] && sm[k] > sm[h] + 0.02) h = k;
  L.pb = h;
  const segments = keep.map(R => ({ start: times[R.pa], end: R.pb < N - 1 ? times[R.pb + 1] : times[R.pb] + dt }));
  return { segments, hold: times[h], stats: stats() };
  function stats() {
    const c = [0, 0, 0, 0, 0, 0]; for (let k = 0; k < N; k++) c[why[k]]++;
    return { good: c[0] / N, lost: c[1] / N, sweep: c[2] / N, blown: c[3] / N, cutOff: c[4] / N, soft: c[5] / N, runs: runs.length };
  }
}

// ───────────────────────── per-part settings ─────────────────────────
// Segments may carry their own `look` and `speed`; everything else uses the whole-clip values.
// ── every frame once ──
// A slowed part whose real frames per second (speed × the clip's frame rate) land on a standard frame rate plays at
// that rate with each real frame shown once: no made-up in-between frames, none repeated.
export const CONFORM_RATES = [24, 25, 30, 48, 50, 60];
export function conformRate(speed, fps, tol = 0.003) {
  if (!(speed > 0) || !(fps > 0)) return null;
  for (const r of CONFORM_RATES) if (Math.abs(speed * fps / r - 1) < tol) return r;
  return null;
}
// Export parts (after withFreezes) → the same, with slowed parts that match outFps marked conform and their speed set
// so they last exactly (frames ÷ outFps): their frames' own timing (30.003 fps on a phone, a little jitter) is ignored.
export function conformSegments(segments, base, times, outFps, tol = 0.003) {
  return segments.map(sg => {
    const sp = sg.speed != null ? sg.speed : base;
    if (sg.freeze || !(sp < 0.999)) return sg;
    let first = frameAt(times, sg.start); if (times[first] < sg.start - 1e-4 && first < times.length - 1) first++;
    let last = frameAt(times, sg.end); if (times[last] > sg.end + 1e-4 && last > 0) last--;
    if (times[last] >= sg.end - 1e-4 && last > first) last--;   // [start, end): the frame at the end isn't this part's
    const count = last - first + 1;
    if (count < 2) return sg;
    const rate = (count - 1) / Math.max(1e-6, times[last] - times[first]);
    if (Math.abs(sp * rate / outFps - 1) >= tol) return sg;
    return { ...sg, speed: (sg.end - sg.start) * outFps / count, conform: true };
  });
}

export function segmentAt(segments, t) {
  // half-open [start, end): a playhead sitting exactly on a split belongs to the part that starts there
  for (let k = 0; k < segments.length; k++) {
    const sg = segments[k], last = k === segments.length - 1 || Math.abs(segments[k + 1].start - sg.end) > 1e-3;
    if (t >= sg.start - 1e-4 && (t < sg.end - 1e-4 || (last && t <= sg.end + 1e-4))) return k;
  }
  return -1;
}
// ───────────────────────── freeze frames ─────────────────────────
// A freeze holds one frame for `secs` extra seconds. Freezes are kept apart from the parts ({ t: a frame's time, secs })
// and only become a "held" part here, for the export and for working out lengths: the frozen frame's own slot of the
// clip ([t, next frame)), played at the speed that makes it last its usual time plus secs. So the frame is on screen
// for its normal moment and then the freeze (as the preview shows it), the next part starts exactly on the next frame,
// and every length sum just works. The sound there is silent like any part not at normal speed. Freezes outside the
// kept parts (trimmed away) are left out. times: the clip's frame times; base: the whole-clip speed.
export function withFreezes(segments, freezes, times, base = 1) {
  if (!freezes || !freezes.length) return segments.slice();
  const fz = freezes.filter(f => f && f.secs > 0).slice().sort((a, b) => a.t - b.t), out = [];
  const slot = t => {
    if (!times || times.length < 2) return 1 / 30;
    const k = frameAt(times, t);
    return k + 1 < times.length ? times[k + 1] - times[k] : times[k] - times[k - 1];
  };
  for (const sg of segments) {
    let cur = { ...sg };
    for (const f of fz) {
      if (!(f.t >= cur.start - 1e-4 && f.t < cur.end - 1e-4)) continue;   // the same test as the app's activeFreezes
      const a = Math.max(cur.start, f.t), b = Math.min(a + slot(f.t), cur.end);
      if (b - a < 1e-6) continue;
      if (a - cur.start > 1e-6) out.push({ ...cur, end: a });
      const sp = cur.speed != null ? cur.speed : base;
      const held = { start: a, end: b, speed: (b - a) / ((b - a) / sp + f.secs), freeze: f.secs };
      if (cur.look) held.look = cur.look;
      out.push(held);
      cur = { ...cur, start: b };
    }
    if (cur.end - cur.start > 1e-6) out.push(cur);
  }
  return out;
}
// ───────────────────────── slow-motion replays ─────────────────────────
// A replay ({ t: the moment's frame time, before: seconds, speed, deep }) shows a moment again in slow motion after it
// has gone by at the clip's own speed: a beat to take in what happened, then from `before` seconds ahead of it to a
// little after, then the clip carries on where it left off. deep: slows to a third of `speed` right around the moment
// itself (a jump is over in one or two frames, so an even ¼× still loses it). Like freezes, replays are kept apart from
// the parts and only become parts here, marked replay: 1, 2, … (js/engine.js draws those as a pass of their own and
// dissolves into and out of them). Silent there. Replays of moments that are cut away do nothing.
export const REPLAY = { beat: 0.85, hold: 0.3, after: 0.22, ramp: 0.07, ease: 0.1, easeOut: 0.06, deep: 3 };   // seconds of the clip (beat and hold: of the video)
// How fast a replay plays at clip time t
export function replaySpeedAt(r, t) {
  if (r.deep === false) return r.speed;
  const d = Math.min(1, Math.max(0, (Math.abs(t - r.t) - REPLAY.ramp) / (t < r.t ? REPLAY.ease : REPLAY.easeOut))), s = d * d * (3 - 2 * d);
  return r.speed * (1 / REPLAY.deep + (1 - 1 / REPLAY.deep) * s);
}
// Where each replay comes in and what it shows. segments: after withFreezes. Returns, in order, { r, start, end (what it
// shows), at (it comes in when the clip gets here), i (after this part, or inside it), hold (seconds to hold the last
// frame first, when the parts end before the beat is up), next (where the clip carries on; null: that was the end) }.
export function placeReplays(segments, replays, times, base = 1) {
  const out = [], S = segments, N = times ? times.length : 0;
  if (N < 3) return out;
  const speedOf = s => (s.speed != null ? s.speed : base), joined = (a, b) => Math.abs(b.start - a.end) < 1e-3;
  for (const r of (replays || []).slice().sort((a, b) => a.t - b.t)) {
    const i0 = S.findIndex(s => r.t >= s.start - 1e-4 && r.t < s.end - 1e-4);
    if (i0 < 0) continue;
    // only what's kept, without a cut in between
    let a = i0; while (a > 0 && joined(S[a - 1], S[a])) a--;
    let b = i0; while (b < S.length - 1 && joined(S[b], S[b + 1])) b++;
    const k = frameAt(times, r.t), start = Math.max(S[a].start, times[frameAt(times, r.t - r.before)]);
    let end = Math.min(S[b].end, times[Math.min(N - 1, frameAt(times, r.t + REPLAY.after))]);
    if (end <= times[k]) end = S[b].end;
    // the beat, in seconds of video: freezes count, slowed parts take less of the clip
    let i = i0, pos = r.t, left = REPLAY.beat, at = null;
    for (;; i++) {
      const s = S[i], rest = (s.end - pos) / speedOf(s);
      if (rest >= left) {
        const q = s.freeze ? s.end : times[frameAt(times, pos + left * speedOf(s))];
        at = q <= Math.max(pos, s.start) + 1e-4 || s.end - q < 0.1 * speedOf(s) ? s.end : q; left = 0; break;
      }
      left -= rest;
      if (i === b) { at = s.end; break; }
      pos = S[i + 1].start;
    }
    const s = S[i], more = at < s.end - 1e-4 ? at : i < S.length - 1 ? S[i + 1].start : null;
    out.push({ r, start, end, at, i, hold: left > 0 && !(s.freeze >= REPLAY.hold) ? Math.max(left, REPLAY.hold) : 0, next: more });
  }
  return out;
}
// Parts (after withFreezes) → the same with every replay put in as parts of its own
export function withReplays(segments, replays, times, base = 1) {
  const P = placeReplays(segments, replays, times, base);
  if (!P.length) return segments;
  const out = [], N = times.length;
  segments.forEach((sg, i) => {
    let cur = { ...sg };
    const here = P.filter(p => p.i === i).sort((a, b) => a.at - b.at || a.r.t - b.r.t);
    here.forEach((p, n) => {
      if (cur && p.at >= cur.end - 1e-4) {
        const sp = cur.speed != null ? cur.speed : base;
        let k = frameAt(times, cur.end); while (k > 0 && times[k] >= cur.end - 1e-4) k--;   // the last frame shown
        const a = Math.max(cur.start, times[k]);
        if (p.hold && !cur.freeze && cur.end - a > 1e-6) {
          if (a - cur.start > 1e-6) out.push({ ...cur, end: a });
          out.push({ ...cur, start: a, speed: (cur.end - a) / ((cur.end - a) / sp + p.hold), freeze: p.hold, wait: true });
        } else out.push(cur);
        cur = null;
      } else if (cur && p.at > cur.start + 1e-4) { out.push({ ...cur, end: p.at }); cur = { ...cur, start: p.at }; }
      out.push(...replayParts(p, times, N, P.indexOf(p) + 1));
    });
    if (cur) out.push(cur);
  });
  return out;
}
// Replays (and the held frame before one) that last a whole number of the video's frames, so the clip's own frames after
// one fall on the video's frames exactly as they would have without it: none doubled, none dropped.
export function fitReplays(segments, base, fps) {
  const len = s => (s.end - s.start) / (s.speed != null ? s.speed : base), out = segments.map(s => ({ ...s }));
  for (let i = 0; i < out.length;) {
    const s = out[i];
    if (s.wait) {   // its own moment (at the part's speed), then the wait
      const own = len(s) - s.freeze; s.freeze = Math.max(1, Math.round(s.freeze * fps)) / fps; s.speed = (s.end - s.start) / (own + s.freeze);
    }
    if (!s.replay) { i++; continue; }
    let j = i, all = 0, free = 0;
    for (; j < out.length && out[j].replay === s.replay; j++) { const L = len(out[j]); all += L; if (!out[j].conform) free += L; }
    const by = Math.max(1, Math.round(all * fps)) / fps - all;
    if (free > 0) for (let k = i; k < j; k++) if (!out[k].conform) out[k].speed *= free / (free + by);
    i = j;
  }
  return out;
}
// One replay as parts: even slow motion, then one part a frame while its speed changes around the moment
function replayParts(p, times, N, id) {
  const { r, start, end } = p, at = k => (k < N ? times[k] : Infinity), out = [];
  const add = (a, b, speed) => { if (b - a > 1e-6) out.push({ start: a, end: b, speed, replay: id }); };
  if (r.deep === false) { add(start, end, r.speed); return out; }
  let k = frameAt(times, Math.max(start, r.t - REPLAY.ramp - REPLAY.ease)); if (at(k) < start) k++;
  add(start, Math.min(end, at(k)), r.speed);
  let t = Math.max(start, at(k));
  for (; t < Math.min(end, r.t + REPLAY.ramp + REPLAY.easeOut) - 1e-6; k++) { const b = Math.min(end, at(k + 1)); add(t, b, replaySpeedAt(r, (t + b) / 2)); t = b; }
  add(t, end, r.speed);
  return out;
}
// Joins between parts that are cuts (the next part starts somewhere else in the clip): where soft joins dissolve.
export function joinCount(segments, times) {
  const dt = times && times.length > 1 ? (times[times.length - 1] - times[0]) / (times.length - 1) : 1 / 30;
  let n = 0; for (let i = 1; i < segments.length; i++) if (segments[i].start - segments[i - 1].end >= 1.5 * dt) n++;
  return n;
}
// Output length of a list of parts (whole-clip speed `base` where a part has none), freezes and replays included.
export function outDuration(segments, base, freezes, times, replays = null) {
  return withReplays(withFreezes(segments, freezes, times, base), replays, times, base).reduce((s, x) => s + (x.end - x.start) / (x.speed != null ? x.speed : base), 0);
}
export function speedAt(segments, base, t) {
  const k = segmentAt(segments, t);
  return k >= 0 && segments[k].speed != null ? segments[k].speed : base;
}
function lerpLook(a, b, u) {
  if (a === b || u <= 0) return a; if (u >= 1) return b;
  const o = {};
  for (const key in a) o[key] = typeof a[key] === 'number' && typeof b[key] === 'number' ? a[key] + u * (b[key] - a[key]) : a[key];
  return o;
}
// Look at time t. Where two parts join without a cut (a split point), blend over `blend` seconds.
export function lookAt(segments, base, t, blend = 0.25) {
  const k = segmentAt(segments, t);
  if (k < 0) return base;
  const L = s => s.look || base, seg = segments[k], h = blend / 2;
  const next = segments[k + 1], prev = segments[k - 1];
  if (next && Math.abs(next.start - seg.end) < 1e-3 && t > seg.end - h) return lerpLook(L(seg), L(next), (t - (seg.end - h)) / blend);
  if (prev && Math.abs(seg.start - prev.end) < 1e-3 && t < seg.start + h) return lerpLook(L(prev), L(seg), 0.5 + (t - seg.start) / blend);
  return L(seg);
}

// ───────────────────────── dense motion (for in-between frames) ─────────────────────────
// Motion of every part of the picture from frame A to frame B, on a grid.
// Pyramidal Lucas–Kanade at grid points in both directions; vectors that don't agree both ways
// (occlusions, flat bokeh, legs crossing) are rejected and filled in from reliable neighbours.
// Returns { gw, gh, fx, fy, valid } in pixels at the given image size; grid cell (gx, gy) is centred at
// continuous position ((gx + 0.5) * w / gw, (gy + 0.5) * h / gh).
export function denseFlow(grayA, grayB, w, h, opts = {}) {
  const step = opts.step || 16, half = opts.half || 5, levels = opts.levels || 4;
  const pyrA = opts.pyrA || buildPyramid(grayA, w, h, levels), pyrB = opts.pyrB || buildPyramid(grayB, w, h, levels);
  const gw = Math.max(2, Math.round(w / step)), gh = Math.max(2, Math.round(h / step)), n = gw * gh;
  const pts = new Float32Array(n * 2);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const k = gy * gw + gx; pts[2 * k] = (gx + 0.5) * w / gw - 0.5; pts[2 * k + 1] = (gy + 0.5) * h / gh - 0.5;
  }
  // global (camera) motion as the starting guess, from a coarse-level shift search
  const g0 = opts.guess || [0, 0];
  const guess = new Float32Array(n * 2);
  for (let k = 0; k < n; k++) { guess[2 * k] = pts[2 * k] + g0[0]; guess[2 * k + 1] = pts[2 * k + 1] + g0[1]; }
  const fwd = trackLK(makeTemplates(pyrA, pts, half), pts, pyrB, guess, 1e9);
  const gb = new Float32Array(n * 2);
  for (let k = 0; k < n; k++) { gb[2 * k] = pts[2 * k] - g0[0]; gb[2 * k + 1] = pts[2 * k + 1] - g0[1]; }
  const bwd = trackLK(makeTemplates(pyrB, pts, half), pts, pyrA, gb, 1e9);
  const fx = new Float32Array(n), fy = new Float32Array(n), bx = new Float32Array(n), by = new Float32Array(n), valid = new Uint8Array(n);
  for (let k = 0; k < n; k++) {
    fx[k] = fwd.pts[2 * k] - pts[2 * k]; fy[k] = fwd.pts[2 * k + 1] - pts[2 * k + 1];
    bx[k] = bwd.pts[2 * k] - pts[2 * k]; by[k] = bwd.pts[2 * k + 1] - pts[2 * k + 1];
  }
  const sampleB = (x, y, arr) => {   // bilinear sample of a grid field at pixel-index position
    const u = Math.min(gw - 1.001, Math.max(0, (x + 0.5) * gw / w - 0.5)), v = Math.min(gh - 1.001, Math.max(0, (y + 0.5) * gh / h - 0.5));
    const x0 = u | 0, y0 = v | 0, ax = u - x0, ay = v - y0, i = y0 * gw + x0;
    return arr[i] * (1 - ax) * (1 - ay) + arr[i + 1] * ax * (1 - ay) + arr[i + gw] * (1 - ax) * ay + arr[i + gw + 1] * ax * ay;
  };
  const tol = opts.tol || 1.0;
  // consistency: following a vector forward then the other field back should return to the start
  const check = (ux, uy, vx, vy, okA, okB, valid) => {
    for (let k = 0; k < n; k++) {
      if (!okA[k] || !okB[k]) continue;
      const x = pts[2 * k] + ux[k], y = pts[2 * k + 1] + uy[k];
      if (x < 0 || y < 0 || x > w - 1 || y > h - 1) continue;
      const ex = ux[k] + sampleB(x, y, vx), ey = uy[k] + sampleB(x, y, vy);
      if (ex * ex + ey * ey < tol * tol) valid[k] = 1;
    }
  };
  const vb = new Uint8Array(n);
  check(fx, fy, bx, by, fwd.status, bwd.status, valid);
  check(bx, by, fx, fy, bwd.status, fwd.status, vb);
  const F = fillField(fx, fy, valid, gw, gh, g0), B = fillField(bx, by, vb, gw, gh, [-g0[0], -g0[1]]);
  return { gw, gh, fx: F.fx, fy: F.fy, bx: B.fx, by: B.fy, valid, validFrac: F.frac, w, h };
}

// Fill unreliable vectors from reliable neighbours (start at the median = camera motion, then diffuse), then 3×3 median.
function fillField(fxIn, fyIn, valid, gw, gh, g0) {
  const n = gw * gh, fx = Float32Array.from(fxIn), fy = Float32Array.from(fyIn);
  const vals = [], vy = [];
  for (let k = 0; k < n; k++) if (valid[k]) { vals.push(fx[k]); vy.push(fy[k]); }
  const med = a => { if (!a.length) return 0; const s = a.slice().sort((p, q) => p - q); return s[s.length >> 1]; };
  const mx = vals.length ? med(vals) : g0[0], my = vals.length ? med(vy) : g0[1];
  for (let k = 0; k < n; k++) if (!valid[k]) { fx[k] = mx; fy[k] = my; }
  for (let it = 0; it < 60; it++) {
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      const k = gy * gw + gx; if (valid[k]) continue;
      let sx = 0, sy = 0, c = 0;
      if (gx > 0) { sx += fx[k - 1]; sy += fy[k - 1]; c++; } if (gx < gw - 1) { sx += fx[k + 1]; sy += fy[k + 1]; c++; }
      if (gy > 0) { sx += fx[k - gw]; sy += fy[k - gw]; c++; } if (gy < gh - 1) { sx += fx[k + gw]; sy += fy[k + gw]; c++; }
      fx[k] = sx / c; fy[k] = sy / c;
    }
  }
  const mf = (src) => {
    const out = new Float32Array(n), b = new Array(9);
    for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
      let c = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const x = Math.min(gw - 1, Math.max(0, gx + dx)), y = Math.min(gh - 1, Math.max(0, gy + dy)); b[c++] = src[y * gw + x];
      }
      b.sort((p, q) => p - q); out[gy * gw + gx] = b[4];
    }
    return out;
  };
  return { fx: mf(fx), fy: mf(fy), frac: vals.length / n };
}

// Bilinear sample of a motion grid at pixel-index position (x, y) of a w×h image.
export function sampleField(F, fx, fy, x, y) {
  const { gw, gh, w, h } = F;
  const u = Math.min(gw - 1.001, Math.max(0, (x + 0.5) * gw / w - 0.5)), v = Math.min(gh - 1.001, Math.max(0, (y + 0.5) * gh / h - 0.5));
  const x0 = u | 0, y0 = v | 0, ax = u - x0, ay = v - y0, i = y0 * gw + x0;
  return [
    fx[i] * (1 - ax) * (1 - ay) + fx[i + 1] * ax * (1 - ay) + fx[i + gw] * (1 - ax) * ay + fx[i + gw + 1] * ax * ay,
    fy[i] * (1 - ax) * (1 - ay) + fy[i + 1] * ax * (1 - ay) + fy[i + gw] * (1 - ax) * ay + fy[i + gw + 1] * ax * ay,
  ];
}
// Motion A→C from A→B then B→C:  F(p) = F1(p) + F2(p + F1(p)). Fields as {gw,gh,w,h,x,y}.
export function chainField(F1, F2) {
  const { gw, gh, w, h } = F1, n = gw * gh, x = new Float32Array(n), y = new Float32Array(n);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    const k = gy * gw + gx, px = (gx + 0.5) * w / gw - 0.5, py = (gy + 0.5) * h / gh - 0.5;
    const [ux, uy] = [F1.x[k], F1.y[k]], [vx, vy] = sampleField(F2, F2.x, F2.y, px + ux, py + uy);
    x[k] = ux + vx; y[k] = uy + vy;
  }
  return { gw, gh, w, h, x, y };
}

// Coarse whole-frame shift between two frames (for a good starting guess when the camera jolts).
export function globalShift(pyrA, pyrB, radius = 12) {
  const L = Math.min(pyrA.length, pyrB.length) - 1, A = pyrA[L], B = pyrB[L], sc = 1 << L;
  let best = Infinity, bx = 0, by = 0;
  for (let dy = -radius; dy <= radius; dy++) for (let dx = -radius; dx <= radius; dx++) {
    let sad = 0, sd = 0, c = 0;
    for (let y = 2; y < A.h - 2; y += 2) {
      const qy = y + dy; if (qy < 0 || qy >= B.h) continue;
      for (let x = 2; x < A.w - 2; x += 2) {
        const qx = x + dx; if (qx < 0 || qx >= B.w) continue;
        const d = B.d[qy * B.w + qx] - A.d[y * A.w + x]; sad += Math.abs(d); sd += d; c++;
      }
    }
    if (c < 20) continue;
    const s = (sad - Math.abs(sd)) / c;
    if (s < best) { best = s; bx = dx; by = dy; }
  }
  return [bx * sc, by * sc];
}

// Grain level of a full-resolution RGBA image patch (0..1 units of mean-RGB), from the median absolute
// Laplacian (robust: texture and edges are the minority in out-of-focus-heavy macro frames).
export function grainSigma(rgba, w, h) {
  const L = new Float32Array(w * h);
  for (let i = 0, j = 0; j < L.length; i += 4, j++) L[j] = (rgba[i] + rgba[i + 1] + rgba[i + 2]) / 765;
  const v = [];
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; v.push(Math.abs(4 * L[i] - L[i - 1] - L[i + 1] - L[i - w] - L[i + w]));
  }
  v.sort((a, b) => a - b);
  return 1.4826 * v[v.length >> 1] / Math.sqrt(20);
}
