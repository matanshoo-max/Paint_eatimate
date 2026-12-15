import * as THREE from './three.module.min.js';

const $ = s => document.querySelector(s);
const App = window.App;
const f2 = n => (Math.round(n * 100) / 100).toLocaleString('he-IL');

const ov = $('#arOverlay'), hud = $('#arHud'), live = $('#arLive'), labels = $('#arLabels');
const btnAdd = $('#arAdd'), btnClose = $('#arCloseRoom'), btnUndo = $('#arUndo'), btnSave = $('#arSave'), btnExit = $('#arExit');

let renderer, scene, camera, session, refSpace, hitSrc;
let phase = 'corners';        // corners → height → openings
let corners = [], floorY = null, height = 0, openings = [], pending = null;
let aim = null;               // {type:'floor'|'wall', p:Vector3, wall, s, y}
const grp = new THREE.Group();
let reticle, aimLine, wallsGrp;

async function supported() {
  try { return !!(navigator.xr && await navigator.xr.isSessionSupported('immersive-ar')); } catch (e) { return false; }
}

function initScene() {
  renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(devicePixelRatio);
  renderer.setSize(innerWidth, innerHeight);
  renderer.xr.enabled = true;
  renderer.domElement.style.display = 'none';
  document.body.appendChild(renderer.domElement);
  scene = new THREE.Scene();
  camera = new THREE.PerspectiveCamera(70, innerWidth / innerHeight, 0.01, 50);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
  reticle = new THREE.Mesh(new THREE.RingGeometry(0.06, 0.08, 40), new THREE.MeshBasicMaterial({ color: 0xf2b705, side: THREE.DoubleSide, depthTest: false }));
  reticle.add(new THREE.Mesh(new THREE.CircleGeometry(0.012, 16), new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: false })));
  reticle.visible = false; reticle.renderOrder = 10;
  aimLine = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(), new THREE.Vector3()]), new THREE.LineDashedMaterial({ color: 0xf2b705, dashSize: 0.05, gapSize: 0.03, depthTest: false }));
  aimLine.visible = false;
  wallsGrp = new THREE.Group();
  scene.add(reticle, aimLine, grp, wallsGrp);
}

/* ---------- geometry ---------- */
function rayFrom(pose) {
  const t = pose.transform, o = new THREE.Vector3(t.position.x, t.position.y, t.position.z);
  const q = new THREE.Quaternion(t.orientation.x, t.orientation.y, t.orientation.z, t.orientation.w);
  return { o, d: new THREE.Vector3(0, 0, -1).applyQuaternion(q).normalize() };
}
function hitFloor({ o, d }) {
  if (Math.abs(d.y) < 1e-4) return null;
  const t = (floorY - o.y) / d.y;
  return t > 0 && t < 15 ? o.clone().addScaledVector(d, t) : null;
}
function walls() {
  const n = corners.length, out = [];
  for (let i = 0; i < n; i++) {
    const A = corners[i], B = corners[(i + 1) % n];
    const u = new THREE.Vector3(B.x - A.x, 0, B.z - A.z), L = u.length(); u.divideScalar(L);
    out.push({ i, A, B, L, u, nrm: new THREE.Vector3(-u.z, 0, u.x) });
  }
  return out;
}
function hitWalls({ o, d }) {
  let best = null;
  for (const w of walls()) {
    const den = d.dot(w.nrm); if (Math.abs(den) < 1e-4) continue;
    const t = w.A.clone().sub(o).dot(w.nrm) / den; if (t <= 0) continue;
    const p = o.clone().addScaledVector(d, t), s = p.clone().sub(w.A).dot(w.u), y = p.y - floorY;
    const maxY = height ? height + 0.05 : 5;
    if (s < -0.05 || s > w.L + 0.05 || y < -0.05 || y > maxY) continue;
    if (!best || t < best.t) best = { t, p, wall: w.i, s: Math.min(Math.max(s, 0), w.L), y: Math.min(Math.max(y, 0), maxY), w };
  }
  return best;
}
const polyArea = () => { let a = 0; for (let i = 0; i < corners.length; i++) { const p = corners[i], q = corners[(i + 1) % corners.length]; a += p.x * q.z - q.x * p.z; } return Math.abs(a) / 2; };
const wallPoint = (w, s, y) => w.A.clone().addScaledVector(w.u, s).setY(floorY + y);

/* ---------- drawing ---------- */
const mat = c => new THREE.MeshBasicMaterial({ color: c, transparent: true, opacity: .9, depthTest: false });
function rebuild() {
  grp.clear(); wallsGrp.clear();
  const pts = corners.map(c => c.clone().setY(floorY ?? c.y));
  pts.forEach(p => { const m = new THREE.Mesh(new THREE.SphereGeometry(0.025, 16, 12), mat(0x1f8a8a)); m.position.copy(p); m.renderOrder = 5; grp.add(m); });
  if (pts.length > 1) {
    const ln = phase === 'corners' ? pts : [...pts, pts[0]];
    grp.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(ln), new THREE.LineBasicMaterial({ color: 0x1f8a8a, depthTest: false })));
  }
  if (phase !== 'corners' && height) {
    for (const w of walls()) {
      const g = new THREE.PlaneGeometry(w.L, height);
      const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ color: 0x1f8a8a, transparent: true, opacity: .18, side: THREE.DoubleSide, depthWrite: false }));
      m.position.copy(w.A.clone().addScaledVector(w.u, w.L / 2).setY(floorY + height / 2));
      m.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), w.nrm);
      wallsGrp.add(m);
      const top = [w.A.clone().setY(floorY + height), w.B.clone().setY(floorY + height)];
      wallsGrp.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(top), new THREE.LineBasicMaterial({ color: 0x1f8a8a })));
    }
    const W = walls();
    for (const op of openings) {
      const w = W[op.wall], q = [[op.s0, op.y0], [op.s1, op.y0], [op.s1, op.y1], [op.s0, op.y1], [op.s0, op.y0]].map(([s, y]) => wallPoint(w, s, y).addScaledVector(w.nrm, 0.005));
      wallsGrp.add(new THREE.Line(new THREE.BufferGeometry().setFromPoints(q), new THREE.LineBasicMaterial({ color: 0xd7263d, depthTest: false })));
    }
  }
}

/* ---------- labels projected to screen ---------- */
function setLabels(list) {
  const xc = renderer.xr.getCamera(), c = xc.cameras && xc.cameras[0] || xc;
  let html = '';
  for (const [p, t, cls] of list) {
    const v = p.clone().project(c);
    if (v.z > 1 || Math.abs(v.x) > 1.2 || Math.abs(v.y) > 1.2) continue;
    html += `<span class="${cls || ''}" style="left:${(v.x + 1) / 2 * 100}%;top:${(1 - v.y) / 2 * 100}%">${t}</span>`;
  }
  labels.innerHTML = html;
}

/* ---------- state text ---------- */
function totals() {
  const W = walls(); let gross = 0, holes = 0;
  W.forEach(w => gross += w.L * height);
  openings.forEach(o => holes += Math.abs(o.s1 - o.s0) * Math.abs(o.y1 - o.y0));
  return { gross, holes, net: Math.max(0, gross - holes), ceil: polyArea(), per: W.map(w => w.L * height - openings.filter(o => o.wall === w.i).reduce((a, o) => a + Math.abs(o.s1 - o.s0) * Math.abs(o.y1 - o.y0), 0)) };
}
function ui() {
  const msg = {
    corners: floorY === null ? 'כוונו לרצפה והזיזו את הטלפון לאט עד שמופיעה טבעת צהובה. אז כוונו לפינה הראשונה של החדר (בבסיס הקיר) ולחצו +'
      : `פינה ${corners.length + 1}: כוונו לפינה הבאה בבסיס הקיר ולחצו +. ${corners.length >= 3 ? 'בסיום לחצו „סגור חדר”.' : ''}`,
    height: 'כוונו לקו שבין הקיר לתקרה ולחצו + כדי לקבוע גובה',
    openings: pending ? 'עכשיו כוונו לפינה הנגדית של הפתח ולחצו +' : 'לקיזוז חלון/דלת: כוונו לפינה אחת שלו ולחצו +, ואז לפינה הנגדית. סיימתם? „שמור חדר”'
  }[phase];
  hud.textContent = msg;
  btnClose.hidden = !(phase === 'corners' && corners.length >= 3);
  btnSave.hidden = phase !== 'openings';
  btnUndo.disabled = !corners.length;
  if (phase === 'openings') { const t = totals(); live.innerHTML = `קירות נטו <b>${f2(t.net)} מ״ר</b> · תקרה <b>${f2(t.ceil)} מ״ר</b> · גובה ${f2(height)} מ׳`; }
}

/* ---------- actions ---------- */
function add() {
  if (!aim) { App.toast('לא נמצאה נקודה – כוונו שוב'); return; }
  if (phase === 'corners') {
    if (floorY === null) floorY = aim.p.y;
    if (corners.length >= 3 && aim.p.distanceTo(corners[0]) < 0.25) return closeRoom();
    corners.push(aim.p.clone().setY(floorY));
  } else if (phase === 'height') {
    if (aim.type !== 'wall' || aim.y < 1.5) { App.toast('כוונו לראש הקיר'); return; }
    height = aim.y; phase = 'openings';
  } else if (phase === 'openings') {
    if (aim.type !== 'wall') return;
    if (!pending || pending.wall !== aim.wall) pending = { wall: aim.wall, s: aim.s, y: aim.y };
    else {
      const o = { wall: pending.wall, s0: Math.min(pending.s, aim.s), s1: Math.max(pending.s, aim.s), y0: Math.min(pending.y, aim.y), y1: Math.max(pending.y, aim.y) };
      if ((o.s1 - o.s0) * (o.y1 - o.y0) > 0.05) openings.push(o);
      pending = null;
    }
  }
  navigator.vibrate && navigator.vibrate(30);
  rebuild(); ui();
}
function closeRoom() { if (corners.length < 3) return; phase = 'height'; rebuild(); ui(); }
function undo() {
  if (phase === 'openings') { if (pending) pending = null; else if (openings.length) openings.pop(); else { phase = 'height'; height = 0; } }
  else if (phase === 'height') phase = 'corners';
  else { corners.pop(); if (!corners.length) floorY = null; }
  rebuild(); ui();
}
function saveRoom() {
  const t = totals(), name = $('#arRoomName').value.trim() || 'חדר ' + (App.S.rooms.length + 1);
  const W = walls();
  const surfaces = W.map((w, i) => ({ id: App.uid(), type: 'wall', name: `קיר ${i + 1} (${f2(w.L)} מ׳)`, area: Math.round(t.per[i] * 10) / 10, method: 'ar' }));
  if ($('#arCeil').checked) surfaces.push({ id: App.uid(), type: 'ceiling', name: 'תקרה', area: Math.round(t.ceil * 10) / 10, method: 'ar' });
  App.S.rooms.push({ id: App.uid(), name, surfaces, height: Math.round(height * 100) / 100 });
  App.save(); App.refresh();
  App.toast(`${name} נשמר: ${f2(t.net)} מ״ר קירות`);
  reset(); $('#arRoomName').value = '';
  ui();
}
function reset() { phase = 'corners'; corners = []; floorY = null; height = 0; openings = []; pending = null; rebuild(); }

/* ---------- frame loop ---------- */
function loop(time, frame) {
  if (!frame) return;
  const pose = frame.getViewerPose(refSpace);
  if (!pose) return;
  const ray = rayFrom(pose);
  aim = null;
  if (phase === 'corners') {
    if (floorY === null) {
      const r = frame.getHitTestResults(hitSrc);
      if (r.length) { const p = r[0].getPose(refSpace).transform.position; aim = { type: 'floor', p: new THREE.Vector3(p.x, p.y, p.z) }; }
    } else {
      const p = hitFloor(ray); if (p) aim = { type: 'floor', p };
    }
  } else {
    const h = hitWalls(ray); if (h) aim = { type: 'wall', p: wallPoint(h.w, h.s, h.y), wall: h.wall, s: h.s, y: h.y, w: h.w };
  }
  reticle.visible = !!aim;
  if (aim) {
    reticle.position.copy(aim.p);
    if (aim.type === 'floor') reticle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), new THREE.Vector3(0, 1, 0));
    else reticle.quaternion.setFromUnitVectors(new THREE.Vector3(0, 0, 1), aim.w.nrm);
  }
  // live guide line + live reading
  const L = [];
  let liveTxt = '';
  aimLine.visible = false;
  if (aim && phase === 'corners' && corners.length) {
    const last = corners[corners.length - 1];
    aimLine.geometry.setFromPoints([last, aim.p]); aimLine.computeLineDistances(); aimLine.visible = true;
    const d = last.distanceTo(aim.p);
    liveTxt = `<b>${f2(d)} מ׳</b> מהפינה הקודמת`;
    L.push([last.clone().lerp(aim.p, .5), f2(d) + ' מ׳', 'live']);
    if (corners.length >= 3 && aim.p.distanceTo(corners[0]) < 0.25) liveTxt += ' · לחצו + לסגירת החדר';
  }
  if (aim && phase === 'height') {
    const base = aim.p.clone().setY(floorY);
    aimLine.geometry.setFromPoints([base, aim.p]); aimLine.computeLineDistances(); aimLine.visible = true;
    liveTxt = `גובה <b>${f2(aim.y)} מ׳</b>`;
    L.push([base.clone().lerp(aim.p, .5), f2(aim.y) + ' מ׳', 'live']);
  }
  if (aim && phase === 'openings' && pending && pending.wall === aim.wall) {
    const w = walls()[aim.wall], a = wallPoint(w, pending.s, pending.y);
    aimLine.geometry.setFromPoints([a, wallPoint(w, aim.s, pending.y), aim.p, wallPoint(w, pending.s, aim.y), a]); aimLine.computeLineDistances(); aimLine.visible = true;
    liveTxt = `פתח <b>${f2(Math.abs(aim.s - pending.s))} × ${f2(Math.abs(aim.y - pending.y))} מ׳</b>`;
  }
  if (liveTxt) live.innerHTML = liveTxt; else if (phase !== 'openings') live.innerHTML = corners.length ? '' : '';
  // segment labels
  const n = corners.length, closed = phase !== 'corners';
  for (let i = 0; i < (closed ? n : n - 1); i++) { const a = corners[i], b = corners[(i + 1) % n]; L.push([a.clone().lerp(b, .5).setY(floorY + (height ? height / 2 : 0)), f2(a.distanceTo(b)) + ' מ׳']); }
  if (phase === 'openings') { const t = totals(), W = walls(); W.forEach((w, i) => L.push([w.A.clone().addScaledVector(w.u, w.L / 2).setY(floorY + height * .8), `${f2(t.per[i])} מ״ר`, 'area'])); }
  renderer.render(scene, camera);
  setLabels(L);
}

/* ---------- session ---------- */
async function start() {
  if (!renderer) initScene();
  try {
    session = await navigator.xr.requestSession('immersive-ar', { requiredFeatures: ['hit-test', 'local'], optionalFeatures: ['dom-overlay'], domOverlay: { root: ov } });
  } catch (e) { App.toast('לא ניתן להפעיל AR: ' + e.message); return; }
  ov.hidden = false;
  renderer.xr.setReferenceSpaceType('local');
  await renderer.xr.setSession(session);
  refSpace = renderer.xr.getReferenceSpace();
  hitSrc = await session.requestHitTestSource({ space: await session.requestReferenceSpace('viewer') });
  session.addEventListener('select', add);
  session.addEventListener('end', () => { renderer.setAnimationLoop(null); ov.hidden = true; session = null; hitSrc = null; labels.innerHTML = ''; });
  reset(); ui();
  renderer.setAnimationLoop(loop);
}

ov.addEventListener('beforexrselect', e => { if (e.target.closest('button,input,label')) e.preventDefault(); });
btnAdd.onclick = add; btnClose.onclick = closeRoom; btnUndo.onclick = undo; btnSave.onclick = saveRoom; btnExit.onclick = () => session && session.end();

(async () => {
  const ok = await supported();
  $('#arStart').disabled = !ok;
  $('#arSupport').hidden = ok;
  $('#arStart').onclick = start;
})();

// exposed for tests
window.__ar = { corners: () => corners, totals, walls, hitWalls, setState(c, fy, h) { corners = c.map(p => new THREE.Vector3(...p)); floorY = fy; height = h; phase = 'openings'; }, THREE };
