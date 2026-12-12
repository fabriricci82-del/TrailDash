/* TrailDash – app web offline per e-MTB */
'use strict';

// ---------- utilità ----------
const $ = (id) => document.getElementById(id);
const G = 9.80665;
const fmt = (n, d = 1) => (isFinite(n) ? n : 0).toLocaleString('it-IT', { minimumFractionDigits: d, maximumFractionDigits: d });
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rad = (d) => d * Math.PI / 180, deg = (r) => r * 180 / Math.PI;
function hav(a, b) {
  const R = 6371000, dLat = rad(b.lat - a.lat), dLon = rad(b.lon - a.lon);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(s));
}
function bearing(a, b) {
  const y = Math.sin(rad(b.lon - a.lon)) * Math.cos(rad(b.lat));
  const x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lon - a.lon));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}
const angDiff = (a, b) => ((b - a + 540) % 360) - 180;
function hms(sec, withSec) {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor(sec / 60) % 60, s = sec % 60;
  return withSec ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${h}:${String(m).padStart(2, '0')}`;
}
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } }
};
let toastT;
function toast(msg) { const t = $('toast'); t.textContent = msg; t.classList.add('show'); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('show'), 2600); }
const CARD = ['N', 'NE', 'E', 'SE', 'S', 'SO', 'O', 'NO'];
const cardinal = (h) => CARD[Math.round(h / 45) % 8];

// ---------- navigazione tra schede ----------
let currentTab = 'giro';
document.querySelectorAll('nav.bottom button').forEach((b) => b.addEventListener('click', () => {
  currentTab = b.dataset.tab;
  document.querySelectorAll('nav.bottom button').forEach((x) => x.classList.toggle('active', x === b));
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t.id === 'tab-' + currentTab));
  if (currentTab === 'percorso' && map) setTimeout(() => { map.invalidateSize(); fitRouteOnce(); }, 50);
  window.scrollTo(0, 0);
}));

// ---------- stato del giro ----------
const ride = store.get('td-ride', null) || newRide();
function newRide() { return { dist: 0, moving: 0, start: null, maxSpd: 0, gain: 0, points: [] }; }
let odo = store.get('td-odo', 0);
let recording = store.get('td-recording', false);
let last = null;          // ultima posizione valida
let lastFixT = 0, lastAcc = null, curSpeed = 0, altS = null, altRef = null, curAlt = null;
const altBuf = [];        // {d, alt} per la pendenza da GPS
let slope = 0, slopeFrom = 'GPS', gpsHeading = null;
let started = false;

function saveRide() { store.set('td-ride', ride); store.set('td-odo', odo); }
setInterval(saveRide, 15000);

// ---------- GPS ----------
function onPos(p) {
  const c = p.coords, now = p.timestamp || Date.now();
  lastAcc = c.accuracy; lastFixT = Date.now();
  const pt = { lat: c.latitude, lon: c.longitude };
  if (c.altitude != null) {
    curAlt = c.altitude;
    altS = altS == null ? c.altitude : altS + 0.25 * (c.altitude - altS);
    if (altRef == null) altRef = altS;
    if (altS - altRef > 4) { ride.gain += altS - altRef; altRef = altS; }
    else if (altRef - altS > 4) altRef = altS;
  }
  let spd = c.speed != null && c.speed >= 0 ? c.speed * 3.6 : null;
  if (last && c.accuracy <= 30) {
    const d = hav(last, pt), dt = (now - last.t) / 1000;
    if (spd == null && dt > 0) spd = d / dt * 3.6;
    if (dt > 0 && dt < 30 && (spd || 0) > 1.5 && d > Math.min(3, c.accuracy * 0.3)) {
      ride.dist += d; odo += d / 1000; ride.moving += dt;
      if (altS != null) { altBuf.push({ d: ride.dist, alt: altS }); while (altBuf.length > 2 && ride.dist - altBuf[0].d > 120) altBuf.shift(); }
      if (recording) ride.points.push({ lat: +pt.lat.toFixed(6), lon: +pt.lon.toFixed(6), ele: c.altitude != null ? +c.altitude.toFixed(1) : null, t: now });
      if (d > 2) gpsHeading = c.heading != null && !isNaN(c.heading) ? c.heading : bearing(last, pt);
      last = { ...pt, t: now };
    } else if (dt >= 30) last = { ...pt, t: now };
  } else if (c.accuracy <= 30) last = { ...pt, t: now };
  if (!ride.start) ride.start = now;
  curSpeed = spd != null && spd > 1.5 ? spd : 0;
  if (curSpeed > ride.maxSpd && curSpeed < 120 && c.accuracy <= 20) ride.maxSpd = curSpeed;
  // pendenza GPS
  if (altBuf.length > 2) {
    const a = altBuf[0], b = altBuf[altBuf.length - 1], dd = b.d - a.d;
    if (dd > 40) slope = (b.alt - a.alt) / dd * 100;
  }
  updateRoutePos(pt);
  pos = pt;
}
let pos = null;
function onPosErr(e) { $('gpsTxt').textContent = e.code === 1 ? 'GPS negato' : 'GPS assente'; $('gpsDot').className = 'dot warn'; }

// ---------- sensori di movimento ----------
const mot = { aig: null, lin: null, rot: null, hz: 0, n: 0, t0: performance.now() };
let grav = null;                         // gravità filtrata (m/s², assi del telefono)
let cal = store.get('td-cal', null);     // { U, L, F } assi bici
let gLat = 0, gLon = 0, gVer = 0, gTot = 0, gPeak = 0;
const gTrail = [];
let pitch = 0, roll = 0;
// vibrazioni
let lpMag = G, vibSq = 0, vibN = 0, vibZc = 0, vibPrev = 0, vibWinStart = performance.now();
const vibHist = store.get('td-vib', []).slice(-60);
let vibRms = 0, vibHz = 0;
// salti
let airStart = 0, jumps = 0, airMax = 0, landMax = 0, landWatch = 0;
const jstat = store.get('td-jumps', null); if (jstat) { jumps = jstat.jumps; airMax = jstat.airMax; landMax = jstat.landMax; gPeak = jstat.gPeak || 0; }

const v3 = {
  dot: (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2],
  sub: (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]],
  mul: (a, s) => [a[0] * s, a[1] * s, a[2] * s],
  len: (a) => Math.hypot(a[0], a[1], a[2]),
  norm: (a) => { const l = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / l, a[1] / l, a[2] / l]; },
  cross: (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
};
function axesFromGravity(g) {
  const U = v3.norm(g);
  let L = v3.norm(v3.sub([1, 0, 0], v3.mul(U, U[0])));
  let F = v3.norm(v3.cross(U, L));
  if (F[2] > 0) F = v3.mul(F, -1);          // in avanti ≈ verso il retro dello schermo
  return { U, L, F };
}
function calibrate() {
  if (!grav) { toast('Avvia i sensori prima di azzerare'); return; }
  cal = axesFromGravity(grav); store.set('td-cal', cal); toast('Azzerato: questa è la posizione "in piano"');
}

function onMotion(e) {
  const a = e.accelerationIncludingGravity; if (!a || a.x == null) return;
  const now = performance.now();
  mot.n++; if (now - mot.t0 > 1000) { mot.hz = mot.n * 1000 / (now - mot.t0); mot.n = 0; mot.t0 = now; }
  const aig = [a.x, a.y, a.z];
  grav = grav ? grav.map((v, i) => v + 0.08 * (aig[i] - v)) : aig.slice();
  const lin = e.acceleration && e.acceleration.x != null ? [e.acceleration.x, e.acceleration.y, e.acceleration.z] : v3.sub(aig, grav);
  mot.aig = aig; mot.lin = lin;
  if (e.rotationRate) mot.rot = e.rotationRate;
  const ax = cal || axesFromGravity(grav);
  if (!cal && mot.n === 5 && grav) { /* calibrazione automatica alla prima lettura */ cal = axesFromGravity(grav); }
  const k = 0.3;
  gLat += k * (v3.dot(lin, ax.L) / G - gLat);
  gLon += k * (v3.dot(lin, ax.F) / G - gLon);
  gVer += k * (v3.dot(lin, ax.U) / G - gVer);
  gTot = Math.hypot(gLat, gLon, gVer);
  if (gTot > gPeak) gPeak = gTot;
  // inclinazione dalla gravità
  const gu = v3.dot(grav, ax.U), gf = v3.dot(grav, ax.F), gl = v3.dot(grav, ax.L);
  pitch = -deg(Math.atan2(gf, gu));
  roll = deg(Math.atan2(gl, gu));
  // vibrazioni: modulo passa-alto
  const mag = v3.len(aig);
  lpMag += 0.05 * (mag - lpMag);
  const hp = mag - lpMag;
  vibSq += hp * hp; vibN++;
  if ((hp > 0) !== (vibPrev > 0)) vibZc++;
  vibPrev = hp;
  if (now - vibWinStart >= 1000) {
    const secs = (now - vibWinStart) / 1000;
    vibRms = Math.sqrt(vibSq / Math.max(1, vibN)) / G;
    vibHz = vibZc / 2 / secs;
    vibHist.push(+vibRms.toFixed(3)); while (vibHist.length > 60) vibHist.shift();
    vibSq = 0; vibN = 0; vibZc = 0; vibWinStart = now;
  }
  // salti: caduta libera e atterraggio
  const tg = mag / G;
  if (tg < 0.35) { if (!airStart) airStart = now; }
  else if (airStart) {
    const air = (now - airStart) / 1000;
    if (air > 0.15) { jumps++; airMax = Math.max(airMax, air); landWatch = now + 400; }
    airStart = 0;
  }
  if (landWatch && now < landWatch) landMax = Math.max(landMax, tg);
  else if (landWatch) { landWatch = 0; store.set('td-jumps', { jumps, airMax, landMax, gPeak }); }
}

// ---------- bussola ----------
let heading = null, headingSrc = '–';
function onOrient(e) {
  let h = null;
  if (e.webkitCompassHeading != null) { h = e.webkitCompassHeading; headingSrc = 'magnetometro'; }
  else if ((e.absolute || e.type === 'deviceorientationabsolute') && e.alpha != null) {
    h = (360 - e.alpha) % 360; headingSrc = 'magnetometro';
  }
  if (h == null) return;
  const so = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  h = (h + so + 360) % 360;
  heading = heading == null ? h : (heading + angDiff(heading, h) * 0.3 + 360) % 360;
  lastOrientT = Date.now();
}
let lastOrientT = 0;

// ---------- avvio ----------
let wakeLock = null, wantWake = store.get('td-wake', true);
async function setWake(on) {
  wantWake = on; store.set('td-wake', on);
  $('swWake').setAttribute('aria-pressed', String(on));
  try {
    if (on && 'wakeLock' in navigator && started) { wakeLock = await navigator.wakeLock.request('screen'); }
    else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch (e) { /* non supportato */ }
}
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && wantWake && started) setWake(true); });
$('swWake').addEventListener('click', () => setWake(!wantWake));
$('swWake').setAttribute('aria-pressed', String(wantWake));

let watchId = null;
async function start() {
  if (started) { stop(); return; }
  try {
    const req = [];
    if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') req.push(DeviceMotionEvent.requestPermission());
    if (typeof DeviceOrientationEvent !== 'undefined' && typeof DeviceOrientationEvent.requestPermission === 'function') req.push(DeviceOrientationEvent.requestPermission());
    const res = await Promise.all(req);
    if (res.some((r) => r !== 'granted')) toast('Sensori di movimento non autorizzati');
  } catch (e) { toast('Sensori di movimento non autorizzati'); }
  window.addEventListener('devicemotion', onMotion);
  if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient);
  else window.addEventListener('deviceorientation', onOrient);
  if ('geolocation' in navigator) watchId = navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  else toast('GPS non disponibile');
  started = true;
  $('btnStart').textContent = 'Stop'; $('btnStart').classList.add('on');
  $('gpsTxt').textContent = 'Cerco GPS…';
  if (wantWake) setWake(true);
}
function stop() {
  window.removeEventListener('devicemotion', onMotion);
  window.removeEventListener('deviceorientationabsolute', onOrient);
  window.removeEventListener('deviceorientation', onOrient);
  if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null; started = false; last = null; curSpeed = 0;
  if (wakeLock) { wakeLock.release().catch(() => {}); wakeLock = null; }
  $('btnStart').textContent = 'Avvia'; $('btnStart').classList.remove('on');
  $('gpsTxt').textContent = 'GPS spento'; $('gpsDot').className = 'dot';
  saveRide();
}
$('btnStart').addEventListener('click', start);
$('btnCal').addEventListener('click', calibrate);
$('btnGReset').addEventListener('click', () => { gPeak = 0; jumps = 0; airMax = 0; landMax = 0; vibHist.length = 0; store.set('td-jumps', null); store.set('td-vib', []); toast('Picchi azzerati'); });

// registrazione ed esportazione
function updRecBtn() { $('btnRec').textContent = recording ? 'Registrazione…' : 'Registra giro'; $('btnRec').classList.toggle('on', recording); }
$('btnRec').addEventListener('click', () => { recording = !recording; store.set('td-recording', recording); updRecBtn(); toast(recording ? 'Registrazione avviata' : 'Registrazione in pausa'); });
updRecBtn();
$('btnReset').addEventListener('click', () => {
  if (!confirmTwice('btnReset', 'Tocca di nuovo per azzerare')) return;
  Object.assign(ride, newRide()); altBuf.length = 0; altRef = altS; last = null; saveRide(); toast('Nuovo giro');
});
const confirmState = {};
function confirmTwice(id, msg) {
  const now = Date.now();
  if (confirmState[id] && now - confirmState[id] < 3000) { confirmState[id] = 0; return true; }
  confirmState[id] = now; toast(msg); return false;
}
$('btnExport').addEventListener('click', () => {
  if (!ride.points.length) { toast('Nessun punto registrato: tocca "Registra giro"'); return; }
  const esc = (s) => String(s).replace(/[<&]/g, (c) => (c === '<' ? '&lt;' : '&amp;'));
  const name = 'Giro ' + new Date(ride.points[0].t).toLocaleString('it-IT');
  let x = '<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="TrailDash" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>' + esc(name) + '</name><trkseg>\n';
  for (const p of ride.points) x += `<trkpt lat="${p.lat}" lon="${p.lon}">${p.ele != null ? `<ele>${p.ele}</ele>` : ''}<time>${new Date(p.t).toISOString()}</time></trkpt>\n`;
  x += '</trkseg></trk>\n</gpx>\n';
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([x], { type: 'application/gpx+xml' }));
  a.download = 'traildash-' + new Date(ride.points[0].t).toISOString().slice(0, 10) + '.gpx';
  document.body.appendChild(a); a.click(); a.remove();
});

// ---------- percorso GPX ----------
let route = store.get('td-route', null);   // {name, pts:[[lat,lon,ele]], d:[], asc:[], turns:[]}
let rIdx = 0, rOff = null, rDoneD = 0, turnWarned = {};

function parseGPX(text, fname) {
  const xml = new DOMParser().parseFromString(text, 'application/xml');
  if (xml.getElementsByTagName('parsererror').length) throw new Error('File GPX non valido');
  let nodes = [...xml.getElementsByTagName('trkpt')];
  if (!nodes.length) nodes = [...xml.getElementsByTagName('rtept')];
  if (!nodes.length) nodes = [...xml.getElementsByTagName('wpt')];
  if (nodes.length < 2) throw new Error('Nessuna traccia nel file');
  const raw = nodes.map((n) => {
    const e = n.getElementsByTagName('ele')[0];
    return [parseFloat(n.getAttribute('lat')), parseFloat(n.getAttribute('lon')), e ? parseFloat(e.textContent) : null];
  }).filter((p) => isFinite(p[0]) && isFinite(p[1]));
  // semplifica: un punto ogni ≥4 m
  const pts = [raw[0]];
  for (let i = 1; i < raw.length; i++) {
    const a = pts[pts.length - 1], b = raw[i];
    if (hav({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] }) >= 4 || i === raw.length - 1) pts.push([+b[0].toFixed(6), +b[1].toFixed(6), b[2] != null && isFinite(b[2]) ? +b[2].toFixed(1) : null]);
  }
  const nameEl = xml.getElementsByTagName('name')[0];
  return buildRoute(pts, (nameEl && nameEl.textContent.trim()) || fname.replace(/\.gpx$/i, ''));
}
function buildRoute(pts, name) {
  const d = [0];
  for (let i = 1; i < pts.length; i++) d.push(d[i - 1] + hav({ lat: pts[i - 1][0], lon: pts[i - 1][1] }, { lat: pts[i][0], lon: pts[i][1] }));
  // quota: riempi buchi e liscia
  let ele = pts.map((p) => p[2]);
  const hasEle = ele.some((v) => v != null);
  if (hasEle) {
    let lastV = ele.find((v) => v != null);
    ele = ele.map((v) => (v == null ? lastV : (lastV = v)));
    const sm = ele.map((_, i) => { let s = 0, n = 0; for (let j = Math.max(0, i - 3); j <= Math.min(ele.length - 1, i + 3); j++) { s += ele[j]; n++; } return s / n; });
    ele = sm;
  }
  const asc = [0];
  for (let i = 1; i < pts.length; i++) asc.push(asc[i - 1] + (hasEle ? Math.max(0, ele[i] - ele[i - 1]) : 0));
  // curve: direzione 25 m prima e dopo ogni punto
  const turns = [];
  const at = (dist) => { // punto interpolato alla distanza
    let i = 0, j = d.length - 1;
    while (j - i > 1) { const m = (i + j) >> 1; if (d[m] <= dist) i = m; else j = m; }
    const f = d[j] > d[i] ? (dist - d[i]) / (d[j] - d[i]) : 0;
    return { lat: pts[i][0] + (pts[j][0] - pts[i][0]) * f, lon: pts[i][1] + (pts[j][1] - pts[i][1]) * f };
  };
  const total = d[d.length - 1];
  let cand = [];
  for (let s = 25; s < total - 25; s += 10) {
    const p = at(s), b1 = bearing(at(s - 25), p), b2 = bearing(p, at(s + 25));
    const t = angDiff(b1, b2);
    if (Math.abs(t) >= 45) cand.push({ d: s, a: t });
    else if (cand.length) { const best = cand.reduce((x, y) => (Math.abs(y.a) > Math.abs(x.a) ? y : x)); turns.push(best); cand = []; }
  }
  if (cand.length) turns.push(cand.reduce((x, y) => (Math.abs(y.a) > Math.abs(x.a) ? y : x)));
  return { name, pts: pts.map((p, i) => [p[0], p[1], hasEle ? +ele[i].toFixed(1) : null]), d, asc, turns, hasEle };
}
$('gpxInput').addEventListener('change', async (ev) => {
  const f = ev.target.files[0]; if (!f) return;
  try {
    route = parseGPX(await f.text(), f.name);
    if (!store.set('td-route', route)) toast('Percorso caricato (troppo grande per salvarlo)');
    else toast('Percorso caricato: ' + fmt(route.d[route.d.length - 1] / 1000, 1) + ' km');
    rIdx = 0; turnWarned = {}; drawRoute(); fitted = false; fitRouteOnce(); estimateTiles();
  } catch (e) { toast(e.message || 'Errore nel file'); }
  ev.target.value = '';
});

function nearest(pt) {
  const P = route.pts; let best = Infinity, bi = rIdx, bf = 0;
  const scan = (from, to) => {
    for (let i = Math.max(0, from); i < Math.min(P.length - 1, to); i++) {
      // proiezione sul segmento (piano locale)
      const kx = Math.cos(rad(pt.lat)) * 111320, ky = 110540;
      const ax = (P[i][1] - pt.lon) * kx, ay = (P[i][0] - pt.lat) * ky;
      const bx = (P[i + 1][1] - pt.lon) * kx, by = (P[i + 1][0] - pt.lat) * ky;
      const dx = bx - ax, dy = by - ay, l2 = dx * dx + dy * dy;
      const f = l2 ? clamp(-(ax * dx + ay * dy) / l2, 0, 1) : 0;
      const dist = Math.hypot(ax + dx * f, ay + dy * f);
      if (dist < best) { best = dist; bi = i; bf = f; }
    }
  };
  scan(rIdx - 60, rIdx + 400);
  if (best > 60) scan(0, P.length);
  return { i: bi, f: bf, off: best };
}
function updateRoutePos(pt) {
  if (!route) return;
  const n = nearest(pt);
  rIdx = n.i; rOff = n.off;
  rDoneD = route.d[n.i] + (route.d[n.i + 1] - route.d[n.i]) * n.f;
  // pendenza dal profilo GPX se sei sul percorso
  if (route.hasEle && n.off < 40) {
    const P = route.pts; let j = n.i; while (j < P.length - 1 && route.d[j] - rDoneD < 40) j++;
    let k = n.i; while (k > 0 && rDoneD - route.d[k] < 20) k--;
    const dd = route.d[j] - route.d[k];
    if (dd > 20) { slope = (P[j][2] - P[k][2]) / dd * 100; slopeFrom = 'percorso GPX'; }
  } else slopeFrom = 'GPS';
  // avviso vibrazione prima della curva
  const nt = route.turns.find((t) => t.d > rDoneD);
  if (nt && navigator.vibrate) {
    const dist = nt.d - rDoneD;
    if (dist < 120 && !turnWarned[nt.d + 'a']) { turnWarned[nt.d + 'a'] = 1; navigator.vibrate(200); }
    if (dist < 30 && !turnWarned[nt.d + 'b']) { turnWarned[nt.d + 'b'] = 1; navigator.vibrate([150, 100, 150]); }
  }
  if (rOff > 50 && navigator.vibrate && !turnWarned['off' + Math.floor(Date.now() / 60000)]) { turnWarned['off' + Math.floor(Date.now() / 60000)] = 1; navigator.vibrate([400, 150, 400]); }
}

// ---------- mappa (Leaflet + tile salvate) ----------
const DEFAULT_TILES = 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png';
let tileUrl = store.get('td-tileurl', DEFAULT_TILES);
$('tileUrl').value = tileUrl;
const TILE_CACHE = 'td-tiles-v1';
const hasCaches = typeof caches !== 'undefined';
const tileFromTemplate = (z, x, y) => tileUrl.replace('{z}', z).replace('{x}', x).replace('{y}', y).replace('{s}', 'a');

const CachedLayer = L.TileLayer.extend({
  createTile(coords, done) {
    const img = document.createElement('img');
    img.alt = ''; img.setAttribute('role', 'presentation');
    const url = tileFromTemplate(coords.z, coords.x, coords.y);
    const net = () => { img.onload = () => done(null, img); img.onerror = () => { img.style.visibility = 'hidden'; done(null, img); }; img.crossOrigin = 'anonymous'; img.src = url; };
    if (!hasCaches) { net(); return img; }
    caches.open(TILE_CACHE).then((c) => c.match(url)).then((r) => {
      if (r) return r.blob().then((b) => { img.onload = () => { URL.revokeObjectURL(img.src); done(null, img); }; img.onerror = () => done(null, img); img.src = URL.createObjectURL(b); });
      net();
    }).catch(net);
    return img;
  }
});
let map = null, tileLayer, trackLine, doneLine, meMarker, startMk, endMk, follow = true, fitted = false;
function initMap() {
  map = L.map('map', { zoomControl: true, attributionControl: true, maxZoom: 17 }).setView([46.07, 11.12], 12);
  tileLayer = new CachedLayer(tileUrl, { maxZoom: 17, maxNativeZoom: 17, attribution: '© OpenStreetMap, SRTM · © OpenTopoMap (CC-BY-SA)' }).addTo(map);
  map.on('dragstart', () => { follow = false; $('btnFollow').classList.remove('on'); });
  $('btnFollow').classList.add('on');
  drawRoute();
}
function drawRoute() {
  if (!map) return;
  [trackLine, doneLine, startMk, endMk].forEach((l) => l && map.removeLayer(l));
  if (!route) { $('routeName').textContent = 'Nessun percorso'; $('routeInfo').textContent = 'Carica un file GPX'; return; }
  const ll = route.pts.map((p) => [p[0], p[1]]);
  trackLine = L.polyline(ll, { color: '#5A646D', weight: 6, opacity: 0.95 }).addTo(map);
  doneLine = L.polyline([], { color: '#C6F432', weight: 6 }).addTo(map);
  startMk = L.circleMarker(ll[0], { radius: 7, color: '#C6F432', weight: 3, fillColor: '#0E1113', fillOpacity: 1 }).addTo(map);
  endMk = L.circleMarker(ll[ll.length - 1], { radius: 8, color: '#FF9A4D', weight: 0, fillColor: '#FF9A4D', fillOpacity: 1 }).addTo(map);
  const tot = route.d[route.d.length - 1];
  $('routeName').textContent = route.name;
  $('routeInfo').textContent = fmt(tot / 1000, 1) + ' km' + (route.hasEle ? ' · +' + Math.round(route.asc[route.asc.length - 1]) + ' m' : ' · senza quote') + ' · ' + route.turns.length + ' svolte';
  drawProfile();
}
function fitRouteOnce() { if (map && route && trackLine && !fitted && currentTab === 'percorso') { map.fitBounds(trackLine.getBounds(), { padding: [20, 20] }); fitted = true; } }
$('btnFollow').addEventListener('click', () => { follow = !follow; $('btnFollow').classList.toggle('on', follow); if (follow && pos) map.setView([pos.lat, pos.lon], Math.max(map.getZoom(), 15)); });
$('tileUrl').addEventListener('change', () => {
  const v = $('tileUrl').value.trim() || DEFAULT_TILES;
  if (!/^https:\/\/.+\{z\}.+\{x\}.+\{y\}/.test(v)) { toast('Indirizzo non valido'); $('tileUrl').value = tileUrl; return; }
  tileUrl = v; store.set('td-tileurl', v); tileLayer.setUrl(v); estimateTiles();
});

// elenco tile lungo il percorso (corridoio di 300 m, zoom 11–16)
function tilesForRoute() {
  const set = new Set();
  const t = (lat, lon, z) => { const n = 2 ** z; return [Math.floor((lon + 180) / 360 * n), Math.floor((1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2 * n)]; };
  const P = route.pts; let lastD = -1e9;
  for (let i = 0; i < P.length; i++) {
    if (route.d[i] - lastD < 80 && i !== P.length - 1) continue; lastD = route.d[i];
    const lat = P[i][0], lon = P[i][1], dLat = 300 / 110540, dLon = 300 / (111320 * Math.cos(rad(lat)));
    for (let z = 11; z <= 16; z++) {
      const [x1, y1] = t(lat + dLat, lon - dLon, z), [x2, y2] = t(lat - dLat, lon + dLon, z);
      for (let x = x1; x <= x2; x++) for (let y = y1; y <= y2; y++) set.add(z + '/' + x + '/' + y);
    }
  }
  return [...set].map((s) => s.split('/').map(Number));
}
const MAX_TILES = 4000;
function estimateTiles() {
  if (!route) { $('tileInfo').textContent = 'Carica un percorso, poi scarica la mappa quando sei sul Wi-Fi.'; return; }
  const n = tilesForRoute().length;
  $('tileInfo').textContent = `Servono circa ${n} riquadri (~${Math.max(1, Math.round(n * 25 / 1024))} MB). Scaricali col Wi-Fi prima di partire.` + (n > MAX_TILES ? ` Troppi: verranno scaricati i primi ${MAX_TILES}.` : '');
}
let downloading = false;
$('btnTiles').addEventListener('click', async () => {
  if (!route) { toast('Carica prima un percorso GPX'); return; }
  if (!hasCaches) { toast('Questo browser non può salvare le mappe'); return; }
  if (downloading) { downloading = false; return; }
  if (!navigator.onLine) { toast('Serve la connessione per scaricare'); return; }
  try { if (navigator.storage && navigator.storage.persist) await navigator.storage.persist(); } catch (e) {}
  const list = tilesForRoute().slice(0, MAX_TILES);
  const cache = await caches.open(TILE_CACHE);
  downloading = true; $('btnTiles').textContent = 'Interrompi';
  let done = 0, fail = 0, idx = 0;
  const worker = async () => {
    while (downloading && idx < list.length) {
      const [z, x, y] = list[idx++]; const url = tileFromTemplate(z, x, y);
      try {
        if (!(await cache.match(url))) {
          let r = await fetch(url, { mode: 'cors' }).catch(() => null);
          if (!r || !r.ok) { fail++; } else await cache.put(url, r);
          await new Promise((res) => setTimeout(res, 60));
        }
      } catch (e) { fail++; }
      done++;
      $('tileBar').style.width = (done / list.length * 100).toFixed(1) + '%';
      if (done % 10 === 0) $('tileInfo').textContent = `Scaricati ${done} di ${list.length}…`;
    }
  };
  await Promise.all([worker(), worker(), worker()]);
  const stopped = !downloading; downloading = false; $('btnTiles').textContent = 'Scarica mappa';
  $('tileInfo').textContent = stopped ? `Interrotto: ${done} di ${list.length} riquadri salvati.` : `Mappa salvata: ${list.length - fail} riquadri disponibili offline` + (fail ? ` (${fail} non scaricati)` : '') + '.';
  if (tileLayer) tileLayer.redraw();
});
$('btnTilesDel').addEventListener('click', async () => {
  if (!confirmTwice('tilesDel', 'Tocca di nuovo per eliminare le mappe')) return;
  if (hasCaches) await caches.delete(TILE_CACHE);
  $('tileBar').style.width = '0'; toast('Mappe eliminate'); estimateTiles();
});

// ---------- disegno ----------
function profilePath(xs, ys, w, h, pad) {
  const minY = Math.min(...ys), maxY = Math.max(...ys), rng = Math.max(10, maxY - minY);
  const minX = xs[0], rX = Math.max(1, xs[xs.length - 1] - minX);
  return xs.map((x, i) => [((x - minX) / rX * w), h - pad - ((ys[i] - minY) / rng) * (h - pad * 2)]);
}
function drawProfile() {
  const svg = $('routeProfile');
  if (!route || !route.hasEle) { svg.innerHTML = '<text x="0" y="28" fill="#9AA4AD" font-size="12">Nessuna quota nel GPX</text>'; return; }
  const step = Math.max(1, Math.floor(route.pts.length / 200));
  const xs = [], ys = [];
  for (let i = 0; i < route.pts.length; i += step) { xs.push(route.d[i]); ys.push(route.pts[i][2]); }
  xs.push(route.d[route.d.length - 1]); ys.push(route.pts[route.pts.length - 1][2]);
  const p = profilePath(xs, ys, 328, 48, 3);
  const line = p.map((q) => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join(' ');
  svg.innerHTML = `<polygon points="0,48 ${line} 328,48" fill="#262C32"/><clipPath id="clipDone"><rect id="doneRect" x="0" y="0" width="0" height="48"/></clipPath><polygon points="0,48 ${line} 328,48" fill="#C6F432" fill-opacity="0.35" clip-path="url(#clipDone)"/><line id="profMk" x1="0" y1="0" x2="0" y2="48" stroke="#F2F4F5" stroke-width="2"/>`;
}
const TURN_SVG = {
  right: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M7 21V11a4 4 0 0 1 4-4h9"/><path d="M16 3l4 4-4 4"/></svg>',
  left: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M17 21V11a4 4 0 0 0-4-4H4"/><path d="M8 3L4 7l4 4"/></svg>',
  uright: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M6 21V9a5 5 0 0 1 10 0v7"/><path d="M12 13l4 4 4-4"/></svg>',
  uleft: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M18 21V9a5 5 0 0 0-10 0v7"/><path d="M4 13l4 4 4-4"/></svg>',
  straight: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M12 21V4"/><path d="M6 10l6-6 6 6"/></svg>',
  off: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5v.5"/></svg>',
  finish: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><path d="M5 21V4h12l-2 4 2 4H5"/></svg>'
};
let lastTurnKey = '';
function setTurn(key, dist, txt, off) {
  if (key !== lastTurnKey) { $('turnIco').innerHTML = TURN_SVG[key]; lastTurnKey = key; }
  $('turnIco').classList.toggle('off', !!off);
  $('turnDist').textContent = dist; $('turnTxt').textContent = txt;
}

const MODES = ['ECO', 'TOUR', 'ACTIVE', 'SPORT', 'POWER'];
$('modes').innerHTML = MODES.map((m) => `<div>${m}</div>`).join('');
let modeIdx = -1;
function suggestMode() {
  const s = slope;
  let i, why;
  if (s < -3) { i = 0; why = 'Discesa'; }
  else if (s < 2) { i = curSpeed > 22 ? 0 : 1; why = 'Pianura'; }
  else if (s < 5) { i = 1; why = 'Salita leggera'; }
  else if (s < 9) { i = 2; why = 'Salita'; }
  else if (s < 14) { i = 3; why = 'Salita sostenuta'; }
  else { i = 4; why = 'Muro'; }
  // isteresi: cambia solo se la differenza persiste
  if (i !== modeIdx) { if (!suggestMode.c || suggestMode.c.i !== i) suggestMode.c = { i, t: Date.now() }; else if (Date.now() - suggestMode.c.t > 3000 || modeIdx < 0) modeIdx = i; }
  return why;
}

let miniBuf = store.get('td-mini', []);
setInterval(() => { if (altS != null && started) { miniBuf.push(altS); if (miniBuf.length > 120) miniBuf.shift(); store.set('td-mini', miniBuf); } }, 5000);

function render() {
  const now = Date.now();
  // stato GPS
  if (started) {
    const age = (now - lastFixT) / 1000;
    if (!lastFixT) { $('gpsTxt').textContent = 'Cerco GPS…'; $('gpsDot').className = 'dot warn'; }
    else if (age > 10) { $('gpsTxt').textContent = 'GPS perso'; $('gpsDot').className = 'dot warn'; }
    else { $('gpsTxt').textContent = 'GPS ±' + Math.round(lastAcc) + ' m'; $('gpsDot').className = 'dot ' + (lastAcc <= 20 ? 'ok' : 'warn'); }
    if (age > 6) curSpeed = 0;
  }
  if (currentTab === 'giro') {
    $('spd').textContent = fmt(curSpeed, 1);
    $('avg').textContent = fmt(ride.moving > 0 ? ride.dist / ride.moving * 3.6 : 0, 1);
    $('max').textContent = fmt(ride.maxSpd, 1);
    $('moving').textContent = hms(ride.moving);
    $('dist').innerHTML = fmt(ride.dist / 1000, 2) + '<small> km</small>';
    $('time').textContent = ride.start ? hms((now - ride.start) / 1000) : '0:00';
    $('gain').innerHTML = '+' + Math.round(ride.gain) + '<small> m</small>';
    $('odo').textContent = fmt(odo, 0);
    $('slope').innerHTML = (slope > 0 ? '+' : '') + fmt(slope, 1) + '<small>%</small>';
    $('slopeSrc').innerHTML = 'Quota <b>' + (curAlt != null ? fmt(curAlt, 0) + ' m' : '–') + '</b> · pendenza da ' + slopeFrom;
    const why = suggestMode();
    $('assistWhy').textContent = started ? why : 'In attesa del GPS';
    [...$('modes').children].forEach((el, i) => el.classList.toggle('on', started && i === modeIdx));
    if (miniBuf.length > 2) {
      const xs = miniBuf.map((_, i) => i), p = profilePath(xs, miniBuf, 200, 56, 6);
      const line = p.map((q) => q[0].toFixed(1) + ',' + q[1].toFixed(1)).join(' ');
      const lp = p[p.length - 1];
      $('miniProfile').innerHTML = `<polygon points="0,56 ${line} 200,56" fill="#FF9A4D" fill-opacity="0.16"/><polyline points="${line}" fill="none" stroke="#FF9A4D" stroke-width="2.5" stroke-linejoin="round" vector-effect="non-scaling-stroke"/><circle cx="${lp[0]}" cy="${lp[1]}" r="4" fill="#F2F4F5"/>`;
    }
  }
  if (currentTab === 'bussola') {
    let h = heading, src = headingSrc;
    if ((h == null || now - lastOrientT > 3000) && gpsHeading != null && curSpeed > 4) { h = gpsHeading; src = 'direzione GPS'; }
    $('hdg').textContent = h != null ? Math.round(h) + '°' : '–°';
    $('hdgCard').textContent = h != null ? cardinal(h) : '–';
    $('rose').style.transform = h != null ? `rotate(${-h}deg)` : '';
    $('hdgSrc').textContent = 'Fonte: ' + (h != null ? src : 'nessuna, tocca Avvia') + (h != null && src === 'magnetometro' ? ' · tieni lontano da magneti e motore' : '');
    $('lat').textContent = pos ? pos.lat.toFixed(5) + '°' : '–';
    $('lon').textContent = pos ? pos.lon.toFixed(5) + '°' : '–';
    $('alt2').textContent = curAlt != null ? fmt(curAlt, 0) + ' m' : '–';
    $('pitch').textContent = (pitch > 0 ? '+' : '') + fmt(pitch, 1) + '°';
    $('pitchPct').textContent = (pitch > 0.5 ? 'Salita · ' : pitch < -0.5 ? 'Discesa · ' : 'Piano · ') + fmt(Math.tan(rad(pitch)) * 100, 1) + '%';
    $('bikePitch').style.transform = `rotate(${clamp(-pitch, -30, 30)}deg)`;
    $('roll').textContent = (roll > 0 ? '+' : roll < 0 ? '−' : '') + fmt(Math.abs(roll), 1) + '°';
    $('rollTxt').textContent = Math.abs(roll) < 1 ? 'In asse' : roll > 0 ? 'Piega a destra' : 'Piega a sinistra';
    $('rollNeedle').style.transform = `rotate(${clamp(roll, -60, 60)}deg)`;
  }
  if (currentTab === 'forzag') {
    const x = 100 + clamp(gLat, -1.5, 1.5) * 64, y = 100 - clamp(gLon, -1.5, 1.5) * 64;
    gTrail.push(x.toFixed(1) + ',' + y.toFixed(1)); while (gTrail.length > 25) gTrail.shift();
    $('gDot').setAttribute('cx', x); $('gDot').setAttribute('cy', y);
    $('gTrail').setAttribute('points', gTrail.join(' '));
    $('gTot').innerHTML = fmt(gTot, 2) + '<small> g</small>';
    $('gPeak').textContent = fmt(gPeak, 2) + ' g';
    $('gLat').textContent = fmt(gLat, 2); $('gLon').textContent = fmt(gLon, 2); $('gVer').textContent = fmt(gVer, 2);
    const idx = Math.min(10, vibRms * 10);
    $('vibRms').textContent = fmt(vibRms, 2) + ' g';
    $('vibHz').textContent = Math.round(vibHz) + ' Hz';
    $('vibIdx').textContent = fmt(idx, 1) + '/10';
    $('vibTxt').textContent = !started ? '—' : idx < 1.5 ? 'Fondo liscio' : idx < 3.5 ? 'Sterrato compatto' : idx < 6 ? 'Fondo mosso' : 'Fondo sconnesso';
    const bars = vibHist.slice(-60), mx = Math.max(0.5, ...bars);
    $('vibBars').innerHTML = bars.map((v) => `<div class="${v * 10 >= 6 ? 'hi' : ''}" style="height:${(v / mx * 100).toFixed(0)}%"></div>`).join('');
    $('jumps').textContent = jumps; $('air').textContent = fmt(airMax, 1) + ' s'; $('land').textContent = fmt(landMax, 2) + ' g';
  }
  if (currentTab === 'percorso' && route) {
    const tot = route.d[route.d.length - 1];
    if (pos && rOff != null) {
      if (doneLine) doneLine.setLatLngs(route.pts.slice(0, rIdx + 1).map((p) => [p[0], p[1]]).concat([[pos.lat, pos.lon]]));
      if (!meMarker) meMarker = L.circleMarker([pos.lat, pos.lon], { radius: 9, color: '#0E1113', weight: 3, fillColor: '#F2F4F5', fillOpacity: 1 }).addTo(map);
      else meMarker.setLatLng([pos.lat, pos.lon]);
      if (follow) map.panTo([pos.lat, pos.lon], { animate: false });
      const rem = tot - rDoneD;
      $('rDone').textContent = fmt(rDoneD / 1000, 1) + '/' + fmt(tot / 1000, 1) + ' km';
      $('rAsc').textContent = route.hasEle ? Math.round(route.asc[rIdx]) + '/' + Math.round(route.asc[route.asc.length - 1]) + ' m' : '–';
      const v = ride.moving > 60 ? ride.dist / ride.moving : 3.5;
      $('rEta').textContent = new Date(now + rem / v * 1000).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
      const fx = (rDoneD / tot * 328);
      const mk = $('profMk'), dr = $('doneRect'); if (mk) { mk.setAttribute('x1', fx); mk.setAttribute('x2', fx); } if (dr) dr.setAttribute('width', fx);
      if (rOff > 50) setTurn('off', Math.round(rOff) + ' m', 'Fuori percorso: torna sulla traccia', true);
      else if (rem < 30) setTurn('finish', 'Arrivo', 'Sei arrivato', false);
      else {
        const nt = route.turns.find((t) => t.d > rDoneD + 3);
        if (nt && nt.d - rDoneD < 1500) {
          const a = nt.a, abs = Math.abs(a), right = a > 0;
          const key = abs > 130 ? (right ? 'uright' : 'uleft') : (right ? 'right' : 'left');
          const txt = abs > 130 ? 'Tornante a ' + (right ? 'destra' : 'sinistra') : abs > 80 ? 'Svolta a ' + (right ? 'destra' : 'sinistra') : 'Tieni la ' + (right ? 'destra' : 'sinistra');
          setTurn(key, Math.round((nt.d - rDoneD) / 10) * 10 + ' m', txt, false);
        } else setTurn('straight', nt ? fmt((nt.d - rDoneD) / 1000, 1) + ' km' : fmt(rem / 1000, 1) + ' km', nt ? 'Prosegui sul percorso' : 'Prosegui fino all\'arrivo', false);
      }
    } else {
      $('rDone').textContent = '0/' + fmt(tot / 1000, 1) + ' km';
      $('rAsc').textContent = route.hasEle ? '0/' + Math.round(route.asc[route.asc.length - 1]) + ' m' : '–';
      setTurn('straight', '–', started ? 'In attesa della posizione GPS' : 'Tocca Avvia per iniziare la navigazione', false);
    }
  }
  if (currentTab === 'sensori') renderSensors();
}

function renderSensors() {
  const rows = [];
  const r = (tag, name, use, val, ok) => rows.push(`<div class="sensor"><div class="tag${ok ? '' : ' na'}">${tag}</div><div class="info"><div class="name">${name}</div><div class="muted">${use}</div></div><div class="v">${val}</div></div>`);
  r('GPS', 'GPS', 'Velocità, km, posizione', lastFixT ? `±${Math.round(lastAcc)} m\n${curAlt != null ? fmt(curAlt, 0) + ' m slm' : 'quota –'}` : (started ? 'in attesa' : 'spento'), !!lastFixT);
  const a = mot.aig;
  r('ACC', 'Accelerometro', 'Pendenza, forza G, salti', a ? `x ${fmt(a[0], 2)}  y ${fmt(a[1], 2)}\nz ${fmt(a[2], 2)} m/s²` : '–', !!a);
  const ro = mot.rot;
  r('GYR', 'Giroscopio', 'Rotazioni della bici', ro && ro.alpha != null ? `${fmt(Math.hypot(ro.alpha, ro.beta, ro.gamma), 1)} °/s` : '–', !!(ro && ro.alpha != null));
  r('MAG', 'Bussola', 'Direzione', heading != null ? Math.round(heading) + '° ' + cardinal(heading) : '–', heading != null);
  r('BAR', 'Barometro', 'Quota precisa', 'non leggibile\ndal browser', false);
  r('HZ', 'Frequenza sensori', 'Letture al secondo', mot.hz ? Math.round(mot.hz) + ' Hz' : '–', !!mot.hz);
  r('BAT', 'Batteria telefono', 'Autonomia del giro', battTxt, battOk);
  r('NET', 'Rete', 'Non serve durante il giro', navigator.onLine ? 'online' : 'offline', true);
  $('sensorList').innerHTML = rows.join('');
}
let battTxt = 'non disponibile', battOk = false;
if (navigator.getBattery) navigator.getBattery().then((b) => { const u = () => { battTxt = Math.round(b.level * 100) + ' %' + (b.charging ? '\nin carica' : ''); battOk = true; }; u(); b.addEventListener('levelchange', u); b.addEventListener('chargingchange', u); }).catch(() => {});

setInterval(() => { store.set('td-vib', vibHist); }, 10000);
window.addEventListener('pagehide', saveRide);

// ---------- avvio app ----------
try { initMap(); } catch (e) { console.error(e); }
estimateTiles();
setInterval(render, 250);
render();
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
