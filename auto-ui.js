/* UI for automatic detection: live camera with overlay → capture → editable result → save */
(function () {
  const $ = s => document.querySelector(s);
  const App = window.App, Auto = window.Auto;
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const f1 = n => (Math.round(n * 10) / 10).toLocaleString('he-IL');
  const f2 = n => (Math.round(n * 100) / 100).toLocaleString('he-IL');

  const vid = $('#aVid'), ov = $('#aOv'), octx = ov.getContext('2d'), cv = $('#acv'), ctx = cv.getContext('2d');
  let stream = null, running = false, img = null, maskCv = null;
  let liveSize = 193, avgMs = 0;      // live detection resolution adapts to the phone's speed
  let walls = [], inc = [];        // walls in image coordinates, include flags
  let drag = null;

  const H = () => Math.max(1.5, +$('#aH').value || 2.6), FOV = () => Math.min(100, Math.max(40, +$('#aFov').value || 66));

  function rooms() {
    const v = $('#aRoom').value;
    $('#aRoom').innerHTML = App.S.rooms.map(r => `<option value="${r.id}">${esc(r.name)}</option>`).join('') + '<option value="__new">+ חדר חדש</option>';
    if (v && [...$('#aRoom').options].some(o => o.value === v)) $('#aRoom').value = v;
  }

  async function ensureModel() {
    if (Auto.ready()) return true;
    const el = $('#aLoad');
    try {
      await Auto.load(p => { el.textContent = `טוען מודל זיהוי… ${Math.round(p * 100)}%`; });
      el.textContent = '';
      return true;
    } catch (e) { el.textContent = 'טעינת המודל נכשלה – בדקו חיבור לאינטרנט'; return false; }
  }

  /* ---------- live ---------- */
  async function startCam() {
    $('#aLoad').textContent = 'מפעיל מצלמה…';
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
    } catch (e) { $('#aLoad').textContent = 'אין גישה למצלמה – אשרו הרשאה בדפדפן (האתר חייב להיות https)'; return; }
    vid.srcObject = stream; await vid.play().catch(() => { });
    $('#aDrop').hidden = true; cv.hidden = true; $('#aTools').hidden = true; $('#aLive').hidden = false;
    $('#aHud').textContent = 'מכין את מודל הזיהוי (רק בפעם הראשונה)…';
    if (!await ensureModel()) { $('#aHud').textContent = 'טעינת המודל נכשלה'; return; }
    running = true; loop();
  }
  function stopCam() {
    running = false;
    if (stream) { stream.getTracks().forEach(t => t.stop()); stream = null; }
    $('#aLive').hidden = true;
    if (!img) $('#aDrop').hidden = false;
  }
  async function loop() {
    if (!running) return;
    if (vid.videoWidth) {
      const t0 = performance.now();
      const seg = await Auto.segment(vid, liveSize);
      if (!running) return;
      const ms = performance.now() - t0; avgMs = avgMs ? avgMs * .7 + ms * .3 : ms;
      if (avgMs > 450 && liveSize > 129) { liveSize -= 32; avgMs = 0; }
      else if (avgMs < 120 && liveSize < 257) { liveSize += 32; avgMs = 0; }
      const a = Auto.analyze(seg);
      ov.width = seg.w; ov.height = seg.h;
      octx.putImageData(Auto.maskImage(seg), 0, 0);
      octx.lineWidth = 2; let net = 0, ops = 0;
      a.walls.forEach(W => {
        poly(octx, W.quad, '#5ee6e6'); W.openings.forEach(o => poly(octx, o.quad, '#ff4d5e'));
        const m = Auto.metrics(W, seg, H(), FOV()); net += m.net; ops += W.openings.length;
      });
      const clip = a.topClipped ? ' · הרימו את הטלפון – לא רואים תקרה' : a.botClipped ? ' · הנמיכו – לא רואים רצפה' : '';
      $('#aHud').textContent = (a.walls.length ? `${a.walls.length} קירות · ${ops} פתחים · כ-${f1(net)} מ״ר נטו${clip}` : (a.note || 'מחפש קירות…'));
      $('#aSpeed').textContent = `${(1000 / Math.max(ms, 1)).toFixed(1)} זיהויים לשנייה · ${Auto.backend()}`;
    }
    requestAnimationFrame(loop);
  }
  function poly(c, q, color) { c.strokeStyle = color; c.beginPath(); q.forEach((p, i) => c[i ? 'lineTo' : 'moveTo'](p[0], p[1])); c.closePath(); c.stroke(); }

  /* ---------- capture & analyse ---------- */
  async function analyseImage(src, w, h) {
    const k = Math.min(1, 1600 / Math.max(w, h));
    img = document.createElement('canvas'); img.width = Math.round(w * k); img.height = Math.round(h * k);
    img.getContext('2d').drawImage(src, 0, 0, img.width, img.height);
    cv.width = img.width; cv.height = img.height;
    $('#aDrop').hidden = true; $('#aLive').hidden = true; cv.hidden = false; $('#aTools').hidden = false;
    ctx.drawImage(img, 0, 0); label(ctx, 'מנתח…', cv.width / 2, cv.height / 2, '#12343b', 2);
    if (!await ensureModel()) return;
    const seg = await Auto.segment(img, 513), a = Auto.analyze(seg), s = img.width / seg.w;
    maskCv = document.createElement('canvas'); maskCv.width = seg.w; maskCv.height = seg.h; maskCv.getContext('2d').putImageData(Auto.maskImage(seg), 0, 0);
    walls = a.walls.map(W => ({ quad: W.quad.map(p => [p[0] * s, p[1] * s]), openings: W.openings.map(o => ({ quad: o.quad.map(p => [p[0] * s, p[1] * s]), kind: o.kind })) }));
    inc = walls.map(() => true);
    if (!walls.length) App.toast(a.note || 'לא זוהו קירות – נסו זווית רחבה יותר');
    else if (a.topClipped || a.botClipped) App.toast('התקרה או הרצפה לא בתמונה – הגובה עלול לצאת לא נכון');
    render();
  }

  /* ---------- result drawing ---------- */
  function label(c, t, x, y, bg, u) {
    c.font = `700 ${14 * u}px Heebo,sans-serif`; const w = c.measureText(t).width + 12 * u, h = 22 * u;
    c.fillStyle = bg; c.fillRect(x - w / 2, y - h / 2, w, h); c.fillStyle = bg === '#f2b705' ? '#1a1400' : '#fff';
    c.textAlign = 'center'; c.textBaseline = 'middle'; c.fillText(t, x, y);
  }
  const center = q => [q.reduce((a, p) => a + p[0], 0) / q.length, q.reduce((a, p) => a + p[1], 0) / q.length];
  function results() { return walls.map(W => Auto.metrics(W, { w: img.width, h: img.height }, H(), FOV())); }

  function render() {
    if (!img) return;
    const u = cv.width / (cv.getBoundingClientRect().width || cv.width);
    ctx.drawImage(img, 0, 0);
    if ($('#aMask').checked && maskCv) { ctx.globalAlpha = .8; ctx.drawImage(maskCv, 0, 0, cv.width, cv.height); ctx.globalAlpha = 1; }
    const R = results();
    walls.forEach((W, i) => {
      ctx.lineWidth = 3 * u; ctx.setLineDash(inc[i] ? [] : [8 * u, 6 * u]);
      poly(ctx, W.quad, inc[i] ? '#5ee6e6' : '#999'); ctx.setLineDash([]);
      W.openings.forEach((o, j) => { ctx.fillStyle = 'rgba(215,38,61,.35)'; ctx.beginPath(); o.quad.forEach((p, k) => ctx[k ? 'lineTo' : 'moveTo'](...p)); ctx.closePath(); ctx.fill(); poly(ctx, o.quad, '#ff4d5e'); const c = center(o.quad); label(ctx, f2(R[i].ops[j]) + ' מ״ר', c[0], c[1], '#d7263d', u); });
      [...W.quad, ...W.openings.flatMap(o => o.quad)].forEach(p => { ctx.beginPath(); ctx.arc(p[0], p[1], 7 * u, 0, 7); ctx.fillStyle = '#fff'; ctx.fill(); ctx.lineWidth = 2 * u; ctx.strokeStyle = '#12343b'; ctx.stroke(); });
      const c = center(W.quad);
      label(ctx, `קיר ${i + 1}: ${f1(R[i].net)} מ״ר`, c[0], c[1] - 14 * u, inc[i] ? '#f2b705' : '#666', u);
      const tm = [(W.quad[0][0] + W.quad[1][0]) / 2, (W.quad[0][1] + W.quad[1][1]) / 2];
      label(ctx, f2(R[i].wM) + ' מ׳', tm[0], tm[1] + 16 * u, '#12343b', u);
    });
    list(R);
  }

  function list(R) {
    const tot = R.reduce((a, m, i) => a + (inc[i] ? m.net : 0), 0), ops = walls.reduce((a, W, i) => a + (inc[i] ? W.openings.length : 0), 0);
    $('#aRes').hidden = !walls.length; $('#aNet').textContent = f1(tot) + ' מ״ר';
    $('#aDet').textContent = `${inc.filter(Boolean).length} קירות · ${ops} פתחים קוזזו · גובה ${f2(H())} מ׳`;
    $('#aList').innerHTML = walls.map((W, i) => `<li>
      <input type="checkbox" data-i="${i}" ${inc[i] ? 'checked' : ''} aria-label="לכלול קיר ${i + 1}" style="width:22px;min-height:22px">
      <span class="n">קיר ${i + 1} · ${f2(R[i].wM)}×${f2(R[i].hM)} מ׳${W.openings.length ? ` · ${W.openings.map((o, j) => `<button class="tag" data-del="${i}:${j}" style="min-height:28px;padding:2px 8px;border:0;cursor:pointer">${o.kind === 'door' ? 'דלת' : 'חלון'} ${f2(R[i].ops[j])} ✕</button>`).join(' ')}` : ''}</span>
      <span class="a">${f1(R[i].net)} מ״ר</span>
      <button class="ghost" data-add="${i}" style="min-height:36px;padding:4px 10px">+ פתח</button></li>`).join('');
    $('#aSave').disabled = !walls.length || !inc.some(Boolean);
    $('#aSave').textContent = `שמור ${inc.filter(Boolean).length} קירות לחדר`;
  }

  $('#aList').addEventListener('change', e => { const i = e.target.dataset.i; if (i !== undefined) { inc[i] = e.target.checked; render(); } });
  $('#aList').addEventListener('click', e => {
    const d = e.target.closest('[data-del]'), a = e.target.closest('[data-add]');
    if (d) { const [i, j] = d.dataset.del.split(':').map(Number); walls[i].openings.splice(j, 1); render(); }
    if (a) { // drop a default opening in the middle of the wall for the user to drag
      const W = walls[+a.dataset.add], q = W.quad, lerp = (p, r, t) => [p[0] + (r[0] - p[0]) * t, p[1] + (r[1] - p[1]) * t];
      const at = (s, t) => lerp(lerp(q[0], q[1], s), lerp(q[3], q[2], s), t);
      W.openings.push({ quad: [at(.35, .3), at(.65, .3), at(.65, .7), at(.35, .7)], kind: 'window' }); render();
      App.toast('גררו את פינות הפתח למקום');
    }
  });

  /* ---------- dragging vertices ---------- */
  const toImg = e => { const r = cv.getBoundingClientRect(); return [(e.clientX - r.left) * cv.width / r.width, (e.clientY - r.top) * cv.height / r.height]; };
  cv.addEventListener('pointerdown', e => {
    if (!img) return;
    const p = toImg(e), r = cv.getBoundingClientRect(), tol = 32 * cv.width / r.width;
    let best = null, bd = tol;
    const all = walls.flatMap(W => [...W.quad, ...W.openings.flatMap(o => o.quad)]);
    all.forEach(v => { const d = Math.hypot(v[0] - p[0], v[1] - p[1]); if (d < bd) { bd = d; best = v; } });
    if (!best) return;
    // corners shared by neighbouring walls move together
    drag = all.filter(v => Math.hypot(v[0] - best[0], v[1] - best[1]) < 1.5);
    drag.off = [best[0] - p[0], best[1] - p[1]];
    cv.setPointerCapture(e.pointerId); e.preventDefault();
  });
  cv.addEventListener('pointermove', e => { if (!drag) return; const p = toImg(e); drag.forEach(v => { v[0] = p[0] + drag.off[0]; v[1] = p[1] + drag.off[1]; }); render(); });
  const end = () => { drag = null; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  new ResizeObserver(render).observe(cv);

  /* ---------- save ---------- */
  $('#aSave').onclick = () => {
    let rid = $('#aRoom').value;
    if (rid === '__new') { const r = { id: App.uid(), name: 'חדר ' + (App.S.rooms.length + 1), surfaces: [] }; App.S.rooms.push(r); rid = r.id; }
    const room = App.S.rooms.find(r => r.id === rid); if (!room) return;
    const R = results(); let n = 0, tot = 0;
    walls.forEach((W, i) => {
      if (!inc[i]) return; n++; tot += R[i].net;
      room.surfaces.push({ id: App.uid(), type: 'wall', name: `קיר ${room.surfaces.length + 1} (${f2(R[i].wM)} מ׳)`, area: Math.round(R[i].net * 10) / 10, method: 'auto' });
    });
    App.save(); App.refresh(); rooms(); $('#aRoom').value = rid;
    App.toast(`נשמרו ${n} קירות, ${f1(tot)} מ״ר ב${room.name}`);
    inc = inc.map(() => false); render();
  };

  $('#aCam').onclick = startCam; $('#aAgain').onclick = startCam; $('#aStop').onclick = stopCam;
  $('#aSnap').onclick = () => { if (!vid.videoWidth) return; const w = vid.videoWidth, h = vid.videoHeight, c = document.createElement('canvas'); c.width = w; c.height = h; c.getContext('2d').drawImage(vid, 0, 0); stopCam(); analyseImage(c, w, h); };
  $('#aFile').onchange = e => { const f = e.target.files[0]; if (!f) return; const u = URL.createObjectURL(f), im = new Image(); im.onload = () => { analyseImage(im, im.naturalWidth, im.naturalHeight); URL.revokeObjectURL(u); }; im.src = u; e.target.value = ''; };
  $('#aMask').onchange = render; $('#aH').oninput = render; $('#aFov').oninput = render;

  window.AutoUI = { onTab(t) { if (t === 'auto') rooms(); else stopCam(); } };
  rooms();
  // start downloading the model in the background so it is ready when the camera opens
  setTimeout(() => ensureModel(), 300);
})();
