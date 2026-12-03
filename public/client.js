'use strict';

const cv = document.getElementById('game');
const ctx = cv.getContext('2d');
const $meta = document.getElementById('meta');
const $scores = document.getElementById('scores');
const $banner = document.getElementById('banner');
const $name = document.getElementById('name');
const $mute = document.getElementById('mute');

const MARGIN = 60;       // px kept free around the field for the name labels
const KEY_SPEED = 900;   // paddle speed with the keyboard, world units / second
const MORPH_MS = 550;

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* private mode */ } },
};

let W = 0, H = 0;
let ws = null, connected = false;
let myId = null, room = '';
let arena = null;          // { verts, sides, ballR, padT, spectators }
let players = [];
let myIdx = -1, mySide = null;
let myP = 0, sentP = null;
let state = null, stateAt = 0;
let view = { cos: 1, sin: 0, scale: 1, ox: 0, oy: 0 };
let morphFrom = null, morphStart = 0;
const flashes = new Map(); // side index -> time of the last goal there
let padScale = [];         // per player: displayed paddle length factor (eased)
const trails = [];
const keys = new Set();

// ------------------------------------------------------------- network ----

function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const roomName = decodeURIComponent(location.pathname.replace(/^\/+|\/+$/g, ''));
  const qs = new URLSearchParams({ room: roomName, name: store.get('xpong-name') || '' });
  ws = new WebSocket(`${proto}//${location.host}/ws?${qs}`);
  ws.onopen = () => { connected = true; sentP = null; };
  ws.onclose = () => {
    connected = false; arena = null; state = null; players = [];
    updateHud();
    setTimeout(connect, 1000);
  };
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.t === 's') {
      state = m; stateAt = performance.now();
      for (const [type, side] of m.e) onEvent(type, side);
    } else if (m.t === 'welcome') {
      myId = m.id; room = m.room;
    } else if (m.t === 'players') {
      players = m.players; updateHud();
    } else if (m.t === 'arena') {
      onArena(m);
    }
  };
}

function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function onArena(m) {
  // Remember the old outline (in screen space) so the field can morph into its new shape.
  morphFrom = arena ? arena.verts.map(([x, y]) => toScreen(x, y)) : null;
  morphStart = performance.now();
  const wasPlaying = myIdx >= 0;
  arena = m;
  players = m.players;
  myIdx = players.findIndex((p) => p.id === myId);
  mySide = arena.sides.find((s) => s.owner === myIdx && myIdx >= 0) || null;
  if (!wasPlaying) myP = 0;
  sentP = null;
  state = null;
  trails.length = 0;
  padScale = [];
  flashes.clear();
  computeView();
  updateHud();
}

function onEvent(type, side) {
  if (type === 'goal') { flashes.set(side, performance.now()); beep(110, 0.35); }
  else if (type === 'pick') { beep(780, 0.08); setTimeout(() => beep(1040, 0.12), 80); }
  else if (type === 'hit') beep(520, 0.06);
  else beep(260, 0.04);
}

// ----------------------------------------------------------------- hud ----

function updateHud() {
  if (!connected || !arena) {
    $meta.textContent = 'connecting…';
    $scores.replaceChildren();
    $banner.textContent = '';
    return;
  }
  const n = players.length;
  $meta.textContent = `room "${room}" · ${n} player${n === 1 ? '' : 's'}` +
    (arena.spectators ? ` · ${arena.spectators} waiting` : '');

  const rows = [...players].sort((a, b) => b.score - a.score).map((p) => {
    const li = document.createElement('li');
    if (p.id === myId) li.className = 'me';
    const dot = document.createElement('i');
    dot.style.background = p.color;
    const name = document.createElement('span');
    name.textContent = p.name;
    const score = document.createElement('b');
    score.textContent = p.score;
    li.append(dot, name, score);
    return li;
  });
  $scores.replaceChildren(...rows);

  const me = players[myIdx];
  if (me && document.activeElement !== $name) $name.value = me.name;

  if (myIdx < 0) $banner.textContent = 'Game is full — you are spectating and will join as soon as a slot frees up.';
  else if (n === 1) $banner.textContent = `Practice mode. Invite others with this link: ${location.href}`;
  else $banner.textContent = '';
}

$name.addEventListener('change', () => {
  const v = $name.value.trim();
  if (!v) return;
  store.set('xpong-name', v);
  send({ t: 'name', v });
  $name.blur();
});
$name.addEventListener('keydown', (e) => { if (e.key === 'Enter') $name.blur(); });

// --------------------------------------------------------------- sound ----

let audio = null;
let muted = store.get('xpong-muted') === '1';
$mute.textContent = muted ? '🔇' : '🔊';
$mute.addEventListener('click', () => {
  muted = !muted;
  store.set('xpong-muted', muted ? '1' : '0');
  $mute.textContent = muted ? '🔇' : '🔊';
});

function unlockAudio() {
  if (!audio) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (AC) audio = new AC();
  }
  if (audio && audio.state === 'suspended') audio.resume();
}

function beep(freq, dur) {
  if (muted || !audio || audio.state !== 'running') return;
  const osc = audio.createOscillator();
  const gain = audio.createGain();
  osc.type = 'square';
  osc.frequency.value = freq;
  gain.gain.setValueAtTime(0.05, audio.currentTime);
  gain.gain.exponentialRampToValueAtTime(0.001, audio.currentTime + dur);
  osc.connect(gain).connect(audio.destination);
  osc.start();
  osc.stop(audio.currentTime + dur);
}

// ---------------------------------------------------------------- view ----

function resize() {
  const dpr = window.devicePixelRatio || 1;
  W = window.innerWidth; H = window.innerHeight;
  cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  morphFrom = null;
  computeView();
}

/** Rotate the field so my own side is at the bottom (or on the left in classic 2-player pong). */
function computeView() {
  if (!arena) return;
  let rot = 0;
  const classic = arena.verts.length === 4 && players.length <= 2;
  const ref = mySide || (classic ? null : arena.sides[0]);
  if (ref) rot = (classic ? Math.PI : Math.PI / 2) - Math.atan2(ref.my, ref.mx);
  const cos = Math.cos(rot), sin = Math.sin(rot);

  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  for (const [x, y] of arena.verts) {
    const xr = x * cos - y * sin, yr = x * sin + y * cos;
    x0 = Math.min(x0, xr); x1 = Math.max(x1, xr);
    y0 = Math.min(y0, yr); y1 = Math.max(y1, yr);
  }
  const scale = Math.max(0.05, Math.min((W - 2 * MARGIN) / (x1 - x0), (H - 2 * MARGIN) / (y1 - y0)));
  view = { cos, sin, scale, ox: W / 2 - ((x0 + x1) / 2) * scale, oy: H / 2 - ((y0 + y1) / 2) * scale };
}

function toScreen(x, y) {
  return [
    view.ox + (x * view.cos - y * view.sin) * view.scale,
    view.oy + (x * view.sin + y * view.cos) * view.scale,
  ];
}

function toWorld(sx, sy) {
  const xr = (sx - view.ox) / view.scale, yr = (sy - view.oy) / view.scale;
  return [xr * view.cos + yr * view.sin, -xr * view.sin + yr * view.cos];
}

/** Direction vector world -> screen (rotation only). */
function rotDir(x, y) {
  return [x * view.cos - y * view.sin, x * view.sin + y * view.cos];
}

/** Paddle length and travel on a side for a length factor (the "grow" power-up). */
function padOf(s, scale) {
  const len = Math.min(s.padLen * scale, s.len * 0.7);
  return { len, travel: (s.len - len) / 2 };
}

function fx(owner) {
  return (state && state.f && state.f[owner]) || [0, 0];
}

function myTravel() {
  return padOf(mySide, fx(myIdx)[0] > 0 ? arena.grow : 1).travel;
}

// --------------------------------------------------------------- input ----

const KEYMAP = {
  ArrowLeft: 'l', a: 'l', A: 'l', ArrowRight: 'r', d: 'r', D: 'r',
  ArrowUp: 'u', w: 'u', W: 'u', ArrowDown: 'd', s: 'd', S: 'd',
};

window.addEventListener('keydown', (e) => {
  unlockAudio();
  if (e.target === $name) return;
  const k = KEYMAP[e.key];
  if (k) { keys.add(k); e.preventDefault(); }
});
window.addEventListener('keyup', (e) => { const k = KEYMAP[e.key]; if (k) keys.delete(k); });
window.addEventListener('blur', () => keys.clear());

function pointer(e) {
  if (!mySide) return;
  const [wx, wy] = toWorld(e.clientX, e.clientY);
  const along = (wx - mySide.mx) * mySide.tx + (wy - mySide.my) * mySide.ty;
  myP = clamp(along / myTravel(), -1, 1);
}
cv.addEventListener('pointermove', pointer);
cv.addEventListener('pointerdown', (e) => { unlockAudio(); pointer(e); });

function applyKeys(dt) {
  if (!mySide || keys.size === 0) return;
  const kx = (keys.has('r') ? 1 : 0) - (keys.has('l') ? 1 : 0);
  const ky = (keys.has('d') ? 1 : 0) - (keys.has('u') ? 1 : 0);
  // Move in whichever direction along my side best matches the pressed keys on screen.
  const [tx, ty] = rotDir(mySide.tx, mySide.ty);
  const dot = kx * tx + ky * ty;
  if (Math.abs(dot) < 0.3) return;
  myP = clamp(myP + Math.sign(dot) * KEY_SPEED * dt / myTravel(), -1, 1);
}

// -------------------------------------------------------------- render ----

/** Distance from (cx, cy) to the polygon outline along the given angle. */
function radial(poly, cx, cy, ang) {
  const dx = Math.cos(ang), dy = Math.sin(ang);
  let best = Infinity;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const den = dx * ey - dy * ex;
    if (Math.abs(den) < 1e-9) continue;
    const ax = a[0] - cx, ay = a[1] - cy;
    const t = (ax * ey - ay * ex) / den;
    const u = (ax * dy - ay * dx) / den;
    if (t > 0 && u >= -1e-6 && u <= 1 + 1e-6) best = Math.min(best, t);
  }
  return best === Infinity ? 0 : best;
}

function drawMorph(to, e) {
  const cx = W / 2, cy = H / 2, N = 180;
  ctx.beginPath();
  for (let i = 0; i < N; i++) {
    const ang = (i / N) * Math.PI * 2;
    const r = radial(morphFrom, cx, cy, ang) * (1 - e) + radial(to, cx, cy, ang) * e;
    const x = cx + Math.cos(ang) * r, y = cy + Math.sin(ang) * r;
    if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
  }
  ctx.closePath();
  ctx.fillStyle = '#10131d';
  ctx.fill();
  ctx.strokeStyle = `rgba(160, 170, 200, ${1 - e})`;
  ctx.lineWidth = 2;
  ctx.stroke();
}

const PICK_COLORS = ['#e8ecff', '#80ed99', '#ff9e00']; // split, big paddle, wall

function drawPickup([x, y, type, ttl], now, alpha) {
  const [sx, sy] = toScreen(x, y);
  const r = Math.max(8, arena.pickR * view.scale);
  const color = PICK_COLORS[type];
  ctx.globalAlpha = alpha * (ttl < 3 && Math.floor(now / 150) % 2 ? 0.35 : 1);
  ctx.beginPath();
  ctx.arc(sx, sy, r * (1 + 0.06 * Math.sin(now / 200)), 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(11, 13, 20, .85)';
  ctx.fill();
  ctx.lineWidth = 2; ctx.strokeStyle = color;
  ctx.shadowColor = color; ctx.shadowBlur = 12;
  ctx.stroke();
  ctx.shadowBlur = 0;
  ctx.fillStyle = color;
  if (type === 0) {        // split: three balls
    for (let i = 0; i < 3; i++) {
      const a = -Math.PI / 2 + (i * Math.PI * 2) / 3;
      ctx.beginPath();
      ctx.arc(sx + Math.cos(a) * r * 0.42, sy + Math.sin(a) * r * 0.42, r * 0.2, 0, Math.PI * 2);
      ctx.fill();
    }
  } else if (type === 1) { // big paddle: a long bar with arrow heads
    ctx.fillRect(sx - r * 0.5, sy - r * 0.1, r, r * 0.2);
    for (const d of [-1, 1]) {
      ctx.beginPath();
      ctx.moveTo(sx + d * r * 0.78, sy);
      ctx.lineTo(sx + d * r * 0.42, sy - r * 0.3);
      ctx.lineTo(sx + d * r * 0.42, sy + r * 0.3);
      ctx.fill();
    }
  } else {                 // wall: bricks
    const w = r * 0.5, h = r * 0.26, g = r * 0.07;
    ctx.fillRect(sx - w - g / 2, sy - h - g / 2, w, h);
    ctx.fillRect(sx + g / 2, sy - h - g / 2, w, h);
    ctx.fillRect(sx - w / 2, sy + g / 2, w, h);
    ctx.fillRect(sx - w - g / 2, sy + g / 2, w / 2 - g, h);
    ctx.fillRect(sx + w / 2 + g, sy + g / 2, w / 2 - g, h);
  }
  ctx.globalAlpha = alpha;
}

function draw(now) {
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#0b0d14';
  ctx.fillRect(0, 0, W, H);
  if (!arena) return;

  const pts = arena.verts.map(([x, y]) => toScreen(x, y));
  let alpha = 1;
  if (morphFrom) {
    const t = clamp((now - morphStart) / MORPH_MS, 0, 1);
    const e = t * t * (3 - 2 * t);
    if (t >= 1) morphFrom = null;
    else { drawMorph(pts, e); alpha = e * e; }
  }
  ctx.globalAlpha = alpha;

  if (!morphFrom) {
    ctx.beginPath();
    pts.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
    ctx.closePath();
    ctx.fillStyle = '#10131d';
    ctx.fill();
  }

  ctx.lineCap = 'round';
  arena.sides.forEach((s, i) => {
    const a = pts[i], b = pts[(i + 1) % pts.length];
    const pl = s.owner >= 0 ? players[s.owner] : null;
    const mine = s === mySide;

    // side line: dim player colour = that player's goal, grey = solid wall
    ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
    ctx.lineWidth = pl ? 2 : 4;
    ctx.strokeStyle = pl ? pl.color : '#59617c';
    ctx.globalAlpha = alpha * (pl ? (mine ? 0.6 : 0.3) : 1);
    ctx.stroke();

    const flash = flashes.get(i);
    if (flash !== undefined) {
      const f = 1 - (now - flash) / 450;
      if (f <= 0) flashes.delete(i);
      else {
        ctx.globalAlpha = alpha * f;
        ctx.lineWidth = 10; ctx.strokeStyle = '#ffffff';
        ctx.stroke();
      }
    }
    ctx.globalAlpha = alpha;
    if (!pl) return;

    // temporary wall power-up: the whole side is solid, blinking shortly before it runs out
    const [growLeft, wallLeft] = fx(s.owner);
    if (wallLeft > 0 && (wallLeft > 2 || Math.floor(now / 120) % 2)) {
      ctx.lineWidth = 5; ctx.strokeStyle = pl.color;
      ctx.shadowColor = pl.color; ctx.shadowBlur = 12;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }

    // paddle
    const target = growLeft > 0 ? arena.grow : 1;
    const cur = padScale[s.owner] === undefined ? target : padScale[s.owner];
    const scale = padScale[s.owner] = cur + (target - cur) * 0.2;
    const pad = padOf(s, scale);
    const p = mine ? myP : (state && state.p[s.owner] !== undefined ? state.p[s.owner] : 0);
    const half = Math.max(0, pad.len / 2 - arena.padT / 2);
    const cx = s.mx + s.tx * p * pad.travel + s.nx * arena.padT / 2;
    const cy = s.my + s.ty * p * pad.travel + s.ny * arena.padT / 2;
    const p0 = toScreen(cx - s.tx * half, cy - s.ty * half);
    const p1 = toScreen(cx + s.tx * half, cy + s.ty * half);
    ctx.beginPath(); ctx.moveTo(p0[0], p0[1]); ctx.lineTo(p1[0], p1[1]);
    ctx.lineWidth = Math.max(3, arena.padT * view.scale);
    ctx.strokeStyle = pl.color;
    ctx.shadowColor = pl.color; ctx.shadowBlur = mine ? 18 : 8;
    ctx.stroke();
    ctx.shadowBlur = 0;

    // label, written along the outside of the side and kept upright
    const [mx, my] = toScreen(s.mx, s.my);
    const [nx, ny] = rotDir(s.nx, s.ny);
    const [tx, ty] = rotDir(s.tx, s.ty);
    let ang = Math.atan2(ty, tx);
    if (ang > Math.PI / 2 + 1e-6) ang -= Math.PI;
    else if (ang < -Math.PI / 2 - 1e-6) ang += Math.PI;
    ctx.save();
    ctx.translate(mx - nx * 24, my - ny * 24);
    ctx.rotate(ang);
    ctx.font = `${mine ? '700' : '500'} 14px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillStyle = pl.color;
    ctx.fillText(`${mine ? '▸ ' : ''}${pl.name} · ${pl.score}${mine ? ' ◂' : ''}`, 0, 0);
    ctx.restore();
  });

  if (state && state.k) for (const k of state.k) drawPickup(k, now, alpha);

  // balls (extrapolated a little between server updates)
  if (state) {
    const lead = Math.min((now - stateAt) / 1000, 0.05);
    const r = Math.max(3, arena.ballR * view.scale);
    state.b.forEach(([x, y, vx, vy, waiting], i) => {
      const trail = trails[i] || (trails[i] = []);
      const [sx, sy] = toScreen(x + vx * lead, y + vy * lead);
      if (waiting) {
        trail.length = 0;
        ctx.beginPath();
        ctx.arc(sx, sy, r * (1.6 + 0.5 * Math.sin(now / 120)), 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(255,255,255,.5)'; ctx.lineWidth = 2;
        ctx.stroke();
        return;
      }
      const tip = trail[trail.length - 1];
      if (tip && Math.hypot(sx - tip[0], sy - tip[1]) > 90) trail.length = 0; // ball list changed
      trail.push([sx, sy]);
      if (trail.length > 10) trail.shift();
      trail.forEach(([px, py], k) => {
        ctx.globalAlpha = alpha * 0.25 * (k / trail.length);
        ctx.beginPath(); ctx.arc(px, py, r * (0.4 + 0.6 * k / trail.length), 0, Math.PI * 2);
        ctx.fillStyle = '#fff'; ctx.fill();
      });
      ctx.globalAlpha = alpha;
      ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI * 2);
      ctx.fillStyle = '#fff'; ctx.shadowColor = '#fff'; ctx.shadowBlur = 14;
      ctx.fill();
      ctx.shadowBlur = 0;
    });
  }
  ctx.globalAlpha = 1;
}

// ---------------------------------------------------------------- loop ----

let lastFrame = performance.now();
function frame(now) {
  const dt = Math.min((now - lastFrame) / 1000, 0.05);
  lastFrame = now;
  applyKeys(dt);
  if (mySide && myP !== sentP) { send({ t: 'p', v: myP }); sentP = myP; }
  draw(now);
  requestAnimationFrame(frame);
}

window.addEventListener('resize', resize);
resize();
connect();
requestAnimationFrame(frame);
