/* Automatic wall / window / door detection.
   Segmentation: DeepLab v3 (MobileNetV2) trained on ADE20K, run with TensorFlow.js.
   Geometry: per-column ceiling/floor lines → room corners → one quad per wall,
   real size from the room height and the wall quad's perspective (Zhang & He rectangle aspect). */
(function () {
  const WALL = 1, CEIL = 6;
  const FLOOR = new Set([4, 29]);            // floor, rug
  const OPEN = new Set([9, 15, 64, 3]);      // windowpane, door, blind, sky
  let model = null, loading = null;

  const script = src => new Promise((ok, no) => { const e = document.createElement('script'); e.src = src; e.onload = ok; e.onerror = no; document.head.appendChild(e); });
  let backend = '';
  async function pickBackend() {
    // WebGPU is usually 2-3x faster on recent phones; fall back to WebGL
    if (navigator.gpu) {
      try { await script('tf-backend-webgpu.min.js'); if (await tf.setBackend('webgpu')) { await tf.ready(); backend = 'webgpu'; return; } } catch (e) { }
    }
    try { if (await tf.setBackend('webgl')) { await tf.ready(); backend = 'webgl'; } } catch (e) { }
    if (!backend) { await tf.setBackend('cpu'); backend = 'cpu'; }
  }
  async function warm(size) {
    const c = document.createElement('canvas'); c.width = size; c.height = Math.round(size * .75);
    const t = tf.tidy(() => tf.squeeze(model.execute(tf.cast(tf.expandDims(tf.browser.fromPixels(c)), 'int32'))));
    await t.data(); t.dispose();
  }
  function load(onProgress) {
    if (model) return Promise.resolve(model);
    if (!loading) loading = (async () => {
      tf.env().set('WEBGL_USE_SHAPES_UNIFORMS', true);
      await pickBackend();
      const m = await tf.loadGraphModel('model/model.json', { onProgress: p => onProgress && onProgress(p * .9) });
      model = m;
      // first run compiles the GPU programs – do it now, not on the first camera frame
      try { await warm(193); }
      catch (e) { if (backend === 'webgpu') { await tf.setBackend('webgl'); backend = 'webgl'; await warm(193); } else throw e; }
      onProgress && onProgress(1);
      return m;
    })();
    loading.catch(() => { loading = null; });
    return loading;
  }

  async function segment(src, maxSide) {
    const t = tf.tidy(() => {
      let im = tf.browser.fromPixels(src);
      const [h, w] = im.shape, r = maxSide / Math.max(w, h);
      im = tf.image.resizeBilinear(im, [Math.max(8, Math.round(h * r)), Math.max(8, Math.round(w * r))]);
      return tf.squeeze(model.execute(tf.cast(tf.expandDims(im), 'int32')));
    });
    const [h, w] = t.shape, d = await t.data(); t.dispose();
    return { w, h, d };
  }

  /* ---------- math helpers ---------- */
  function solve(A, b) { const n = b.length; for (let i = 0; i < n; i++) { let m = i; for (let r = i + 1; r < n; r++) if (Math.abs(A[r][i]) > Math.abs(A[m][i])) m = r;[A[i], A[m]] = [A[m], A[i]];[b[i], b[m]] = [b[m], b[i]]; if (Math.abs(A[i][i]) < 1e-12) return null; for (let r = i + 1; r < n; r++) { const f = A[r][i] / A[i][i]; for (let c = i; c < n; c++) A[r][c] -= f * A[i][c]; b[r] -= f * b[i]; } } const x = Array(n).fill(0); for (let i = n - 1; i >= 0; i--) { let s = b[i]; for (let c = i + 1; c < n; c++) s -= A[i][c] * x[c]; x[i] = s / A[i][i]; } return x; }
  function homog(src, dst) { const A = [], b = []; for (let i = 0; i < 4; i++) { const [x, y] = src[i], [u, v] = dst[i]; A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u); A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v); } return solve(A, b); }
  const mapP = (h, [x, y]) => { const w = h[6] * x + h[7] * y + 1; return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w]; };
  const areaOf = p => { let a = 0; for (let i = 0; i < p.length; i++) { const q = p[(i + 1) % p.length]; a += p[i][0] * q[1] - q[0] * p[i][1]; } return Math.abs(a) / 2; };

  // width/height of the real rectangle seen as quad q = [TL,TR,BR,BL]
  function aspect(q, f, cx, cy) {
    const m = p => [p[0] - cx, p[1] - cy, 1];
    const m1 = m(q[0]), m2 = m(q[1]), m3 = m(q[3]), m4 = m(q[2]);
    const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
    const dt = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
    const k2 = dt(cr(m1, m4), m3) / dt(cr(m2, m4), m3), k3 = dt(cr(m1, m4), m2) / dt(cr(m3, m4), m2);
    const n2 = m2.map((v, i) => k2 * v - m1[i]), n3 = m3.map((v, i) => k3 * v - m1[i]);
    const nn = n => (n[0] * n[0] + n[1] * n[1]) / (f * f) + n[2] * n[2];
    const r = Math.sqrt(nn(n2) / nn(n3));
    return isFinite(r) ? Math.min(Math.max(r, 0.05), 20) : 1;
  }

  /* real sizes of one wall quad (+ its openings) in metres.
     img = {w,h} of the coordinate space the quads are in, hfov in degrees along the long side */
  function metrics(wall, img, heightM, hfov) {
    const f = (Math.max(img.w, img.h) / 2) / Math.tan(hfov * Math.PI / 360);
    const r = aspect(wall.quad, f, img.w / 2, img.h / 2);
    const hM = heightM, wM = r * hM;
    const H = homog(wall.quad, [[0, 0], [wM, 0], [wM, hM], [0, hM]]);
    const ops = wall.openings.map(o => H ? areaOf(o.quad.map(p => mapP(H, p))) : 0);
    const gross = wM * hM, hole = ops.reduce((a, b) => a + b, 0);
    return { wM, hM, gross, ops, hole, net: Math.max(0, gross - hole) };
  }

  /* ---------- segmentation → walls ---------- */
  function median(a) { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; }
  function fitLine(pts, side) {          // side: 'top' or 'bottom'
    let keep = pts, a = 0, b = 0;
    for (let it = 0; it < 7 && keep.length >= 3; it++) {
      let sx = 0, sy = 0, sxx = 0, sxy = 0; const n = keep.length;
      for (const [x, y] of keep) { sx += x; sy += y; sxx += x * x; sxy += x * y; }
      const den = n * sxx - sx * sx; a = den ? (n * sxy - sx * sy) / den : 0; b = (sy - a * sx) / n;
      const res = pts.map(([x, y]) => y - (a * x + b));
      const tol = Math.max(1.5, 1.5 * median(res.map(Math.abs)));
      // furniture pushes the floor line down (bigger y): keep the upper envelope
      keep = pts.filter((p, i) => side === 'bottom' ? res[i] <= tol : Math.abs(res[i]) <= 2 * tol);
    }
    if (keep.length < 3 && pts.length) { b = median(pts.map(p => p[1])); a = 0; }
    return x => a * x + b;
  }
  function dp(pts, eps) {               // Douglas–Peucker, returns indices
    const keep = new Set([0, pts.length - 1]);
    (function rec(i, j) {
      const [x1, y1] = pts[i], [x2, y2] = pts[j]; let md = 0, mi = -1;
      const L = Math.hypot(x2 - x1, y2 - y1) || 1;
      for (let k = i + 1; k < j; k++) { const d = Math.abs((y2 - y1) * pts[k][0] - (x2 - x1) * pts[k][1] + x2 * y1 - y2 * x1) / L; if (d > md) { md = d; mi = k; } }
      if (md > eps) { keep.add(mi); rec(i, mi); rec(mi, j); }
    })(0, pts.length - 1);
    return [...keep].sort((a, b) => a - b);
  }

  function analyze(seg) {
    const { w, h, d } = seg, at = (x, y) => d[y * w + x];
    const top = new Float32Array(w), bot = new Float32Array(w), valid = new Uint8Array(w);
    const topC = new Uint8Array(w), botC = new Uint8Array(w);
    for (let x = 0; x < w; x++) {
      let t = -1; for (let y = 0; y < h * 0.7; y++) if (at(x, y) === CEIL) t = y;
      top[x] = t < 0 ? 0 : t + 1; topC[x] = t < 0;
      let b = -1; for (let y = h - 1; y >= h * 0.3; y--) if (FLOOR.has(at(x, y))) b = y;
      bot[x] = b < 0 ? h - 1 : b; botC[x] = b < 0;
      let wc = 0, oc = 0; for (let y = top[x] | 0; y < bot[x]; y++) { const l = at(x, y); if (l === WALL) wc++; else if (OPEN.has(l)) oc++; }
      const band = bot[x] - top[x];
      valid[x] = band > 0.12 * h && (wc + oc) > 0.25 * band && wc > 0.05 * band;
    }
    const xs = []; for (let x = 0; x < w; x++) if (valid[x]) xs.push(x);
    if (xs.length < w * 0.1) return { walls: [], w, h, note: 'לא זוהה קיר בתמונה' };
    const x0 = xs[0], x1 = xs[xs.length - 1];
    const topClipped = xs.filter(x => topC[x]).length > xs.length * 0.5;
    const botClipped = xs.filter(x => botC[x]).length > xs.length * 0.5;

    // smoothed profile used to find the room corners
    const prof = topClipped ? bot : top, clip = topClipped ? botC : topC;
    const pts = []; for (let i = 0; i < xs.length; i++) { const x = xs[i]; if (clip[x]) continue; const win = []; for (let k = -3; k <= 3; k++) { const xx = xs[i + k]; if (xx !== undefined && !clip[xx]) win.push(prof[xx]); } pts.push([x, median(win)]); }
    let cuts = [x0, x1];
    if (pts.length > 4) {
      const idx = dp(pts, Math.max(3, 0.03 * h)); cuts = idx.map(i => pts[i][0]); cuts[0] = x0; cuts[cuts.length - 1] = x1;
      // drop corners that would make a wall narrower than 8% of the frame
      for (let i = 1; i < cuts.length - 1;) { if (cuts[i] - cuts[i - 1] < 0.08 * w || cuts[i + 1] - cuts[i] < 0.08 * w) cuts.splice(i, 1); else i++; }
    }

    const walls = [];
    for (let i = 0; i < cuts.length - 1; i++) {
      const a = cuts[i], b = cuts[i + 1], tp = [], bp = [];
      for (let x = a; x <= b; x++) { if (!valid[x]) continue; if (!topC[x]) tp.push([x, top[x]]); if (!botC[x]) bp.push([x, bot[x]]); }
      const T = tp.length > 3 ? fitLine(tp, 'top') : () => 0;
      const B = bp.length > 3 ? fitLine(bp, 'bottom') : () => h - 1;
      walls.push({ quad: [[a, T(a)], [b, T(b)], [b, B(b)], [a, B(a)]], openings: [], clipTop: tp.length <= 3, clipBot: bp.length <= 3 });
    }

    // openings: connected components of window / door / blind / sky
    const seen = new Uint8Array(w * h), minPx = w * h * 0.002;
    for (let s = 0; s < w * h; s++) {
      if (seen[s] || !OPEN.has(d[s])) continue;
      const st = [s]; seen[s] = 1; let n = 0, sx = 0, sy = 0, a1 = 1e9, a2 = -1e9, a3 = -1e9, a4 = 1e9, P = [null, null, null, null];
      while (st.length) {
        const p = st.pop(), x = p % w, y = (p / w) | 0; n++; sx += x; sy += y;
        if (x + y < a1) { a1 = x + y; P[0] = [x, y]; } if (x - y > a2) { a2 = x - y; P[1] = [x + 1, y]; }
        if (x + y > a3) { a3 = x + y; P[2] = [x + 1, y + 1]; } if (x - y < a4) { a4 = x - y; P[3] = [x, y + 1]; }
        for (const q of [p - 1, p + 1, p - w, p + w]) { if (q < 0 || q >= w * h || seen[q]) continue; if ((q % w) - x > 1 || x - (q % w) > 1) continue; if (OPEN.has(d[q])) { seen[q] = 1; st.push(q); } }
      }
      if (n < minPx) continue;
      const cx = sx / n, cy = sy / n, wl = walls.find(W => cx >= W.quad[0][0] && cx <= W.quad[1][0]);
      if (!wl) continue;
      const tY = wl.quad[0][1] + (wl.quad[1][1] - wl.quad[0][1]) * (cx - wl.quad[0][0]) / ((wl.quad[1][0] - wl.quad[0][0]) || 1);
      const bY = wl.quad[3][1] + (wl.quad[2][1] - wl.quad[3][1]) * (cx - wl.quad[3][0]) / ((wl.quad[2][0] - wl.quad[3][0]) || 1);
      if (cy < tY || cy > bY) continue;
      // clamp to the wall band
      const q = P.map(([x, y]) => [Math.min(Math.max(x, wl.quad[0][0]), wl.quad[1][0]), Math.min(Math.max(y, tY - 2), bY + 2)]);
      wl.openings.push({ quad: q, kind: d[Math.round(cy) * w + Math.round(cx)] === 15 ? 'door' : 'window' });
    }
    return { walls, w, h, topClipped, botClipped };
  }

  // colour overlay of the classes that matter
  function maskImage(seg) {
    const { w, h, d } = seg, im = new ImageData(w, h);
    for (let i = 0; i < w * h; i++) {
      const l = d[i]; let c = null;
      if (l === WALL) c = [31, 138, 138, 110]; else if (OPEN.has(l)) c = [215, 38, 61, 140];
      else if (l === CEIL) c = [242, 183, 5, 70]; else if (FLOOR.has(l)) c = [90, 90, 90, 60];
      if (c) im.data.set(c, i * 4);
    }
    return im;
  }

  window.Auto = { load, segment, analyze, metrics, maskImage, ready: () => !!model, backend: () => backend };
})();
