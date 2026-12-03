'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const MAX_PLAYERS = 12;
const TICK = 1 / 60;
const BALL_R = 10;
const PAD_T = 10; // paddle thickness, measured inward from the side line
const MAX_BOUNCE_ANGLE = 0.9; // radians off the side normal at the paddle's edge
const PICK_R = 22;      // power-up radius
const PICK_TTL = 20;    // seconds an uncollected power-up stays on the field
const GROW = 1.6;       // paddle length factor while the "grow" power-up is active
const GROW_TIME = 12;
const WALL_TIME = 8;
const MAX_EXTRA_BALLS = 6;
const SPLIT = 0, BIG = 1, WALL = 2; // power-up types
const COLORS = [
  '#ff4d6d', '#4cc9f0', '#ffd60a', '#80ed99', '#c77dff', '#ff9e00',
  '#4895ef', '#f72585', '#2ec4b6', '#e9c46a', '#b5e48c', '#f4a261',
];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------------------------------------------------------- arena ----

/**
 * Build the playing field for n players.
 * n <= 2: classic rectangle, players on the left/right, walls top/bottom
 *         (with one player the right side is a wall too: practice mode).
 * n >= 3: regular n-gon, one side per player. The field grows with n.
 */
function buildArena(n) {
  let verts, owners, reach, inr;
  if (n <= 2) {
    const w = 450, h = 280;
    verts = [[-w, -h], [-w, h], [w, h], [w, -h]];
    owners = [0, -1, n === 2 ? 1 : -1, -1];
    reach = w; inr = h;
  } else {
    reach = inr = 200 + 45 * n; // apothem
    const R = reach / Math.cos(Math.PI / n);
    verts = Array.from({ length: n }, (_, i) => {
      const th = (2 * Math.PI * i) / n;
      return [R * Math.cos(th), R * Math.sin(th)];
    });
    owners = verts.map((_, i) => i);
  }

  const sides = verts.map((a, i) => {
    const b = verts[(i + 1) % verts.length];
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    const tx = dx / len, ty = dy / len;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    let nx = -ty, ny = tx; // inward normal (towards the origin)
    if (nx * mx + ny * my > 0) { nx = -nx; ny = -ny; }
    const padLen = clamp(len * 0.25, 100, 220);
    return { mx, my, tx, ty, nx, ny, len, padLen, travel: (len - padLen) / 2, owner: owners[i] };
  });

  // Bigger fields get faster balls, so the centre-to-side trip stays under a second.
  const speed0 = Math.max(300 + 0.4 * reach, reach / 0.85);
  const balls = n <= 2 ? 1 : Math.ceil(n / 2);
  return { verts, sides, inr, speed0, speedMax: speed0 * 1.7, balls };
}

/** Current paddle length and travel on a side (the "grow" power-up changes both). */
function padOf(s, pl) {
  const len = Math.min(s.padLen * (pl.grow > 0 ? GROW : 1), s.len * 0.7);
  return { len, travel: (s.len - len) / 2 };
}

// ----------------------------------------------------------------- room ----

let nextId = 1;
const rooms = new Map();

class Room {
  constructor(name) {
    this.name = name;
    this.clients = new Set();
    this.players = [];
    this.balls = [];
    this.pickups = [];
    this.spawnIn = 0;
    this.arena = null;
    this.events = [];
  }

  send(obj) {
    const msg = JSON.stringify(obj);
    for (const c of this.clients) if (c.ws.readyState === 1) c.ws.send(msg);
  }

  playerList() {
    return this.players.map((p) => ({ id: p.id, name: p.name, color: p.color, score: p.score }));
  }

  sendPlayers() {
    this.send({ t: 'players', players: this.playerList() });
  }

  arenaMsg() {
    return {
      t: 'arena',
      verts: this.arena.verts,
      sides: this.arena.sides,
      players: this.playerList(),
      ballR: BALL_R,
      padT: PAD_T,
      pickR: PICK_R,
      grow: GROW,
      spectators: this.clients.size - this.players.length,
    };
  }

  join(client) {
    this.clients.add(client);
    client.ws.send(JSON.stringify({ t: 'welcome', id: client.id, room: this.name }));
    if (this.players.length < MAX_PLAYERS) this.addPlayer(client);
    else this.send(this.arenaMsg()); // spectator: just show them the game
  }

  addPlayer(client) {
    const used = new Set(this.players.map((p) => p.color));
    client.color = COLORS.find((c) => !used.has(c)) || COLORS[0];
    client.playing = true;
    client.score = 0;
    client.p = 0;
    client.grow = 0;
    client.wall = 0;
    if (this.players.length === 1) this.players[0].score = 0; // leaving practice mode
    this.players.push(client);
    this.rebuild();
  }

  leave(client) {
    this.clients.delete(client);
    const i = this.players.indexOf(client);
    if (i < 0) return;
    this.players.splice(i, 1);
    const waiting = [...this.clients].find((c) => !c.playing);
    if (waiting) return this.addPlayer(waiting);
    if (this.players.length === 1) this.players[0].score = 0;
    this.rebuild();
  }

  /** Player count changed: reshape the field and restart the balls. */
  rebuild() {
    const n = this.players.length;
    this.pickups = [];
    if (n === 0) { this.arena = null; this.balls = []; return; }
    this.arena = buildArena(n);
    this.spawnIn = this.spawnDelay();
    this.balls = Array.from({ length: this.arena.balls }, (_, k) => this.resetBall({}, 1.2 + 0.4 * k));
    this.send(this.arenaMsg());
  }

  resetBall(ball, wait) {
    ball.x = 0; ball.y = 0; ball.vx = 0; ball.vy = 0;
    ball.speed = this.arena.speed0;
    ball.last = null;
    ball.wait = wait;
    return ball;
  }

  launch(ball) {
    const targets = this.arena.sides.filter((s) => s.owner >= 0);
    const s = targets[Math.floor(Math.random() * targets.length)];
    const k = (Math.random() - 0.5) * s.len * 0.5;
    const dx = s.mx + s.tx * k, dy = s.my + s.ty * k;
    const d = Math.hypot(dx, dy);
    ball.vx = (dx / d) * ball.speed;
    ball.vy = (dy / d) * ball.speed;
  }

  spawnDelay() {
    return Math.max(2.5, 8 - 0.5 * this.players.length) * (0.7 + 0.6 * Math.random());
  }

  stepPickups(dt) {
    for (const pl of this.players) {
      if (pl.grow > 0) pl.grow -= dt;
      if (pl.wall > 0) pl.wall -= dt;
    }
    for (const pk of this.pickups) pk.ttl -= dt;
    this.pickups = this.pickups.filter((pk) => pk.ttl > 0);

    this.spawnIn -= dt;
    if (this.spawnIn > 0) return;
    this.spawnIn = this.spawnDelay();
    if (this.pickups.length >= 1 + Math.floor(this.players.length / 3)) return;
    const ang = Math.random() * Math.PI * 2;
    const rad = this.arena.inr * (0.25 + 0.4 * Math.random()); // clear of the centre and the paddles
    const roll = Math.random();
    this.pickups.push({
      x: Math.cos(ang) * rad, y: Math.sin(ang) * rad,
      type: roll < 0.4 ? SPLIT : roll < 0.7 ? BIG : WALL,
      ttl: PICK_TTL,
    });
  }

  /** A ball touched a power-up: it goes to whoever hit that ball last. */
  collect(ball) {
    for (let k = this.pickups.length - 1; k >= 0; k--) {
      const pk = this.pickups[k];
      if (Math.hypot(ball.x - pk.x, ball.y - pk.y) > BALL_R + PICK_R) continue;
      const owner = this.players.includes(ball.last) ? ball.last : null;
      if (pk.type !== SPLIT && !owner) continue; // nobody to give it to yet
      this.pickups.splice(k, 1);
      this.events.push(['pick', pk.type]);
      if (pk.type === BIG) owner.grow = GROW_TIME;
      else if (pk.type === WALL) owner.wall = WALL_TIME;
      else {
        for (const a of [-0.5, 0.5]) {
          if (this.balls.length >= this.arena.balls + MAX_EXTRA_BALLS) break;
          const ca = Math.cos(a), sa = Math.sin(a);
          this.balls.push({
            x: ball.x, y: ball.y,
            vx: ball.vx * ca - ball.vy * sa, vy: ball.vx * sa + ball.vy * ca,
            speed: ball.speed, last: ball.last, wait: 0,
          });
        }
      }
    }
  }

  step(dt) {
    if (!this.arena) return;
    this.stepPickups(dt);
    const SUB = 3;
    for (const ball of [...this.balls]) {
      if (ball.wait > 0) {
        ball.wait -= dt;
        if (ball.wait <= 0) this.launch(ball);
        continue;
      }
      for (let i = 0; i < SUB && ball.wait <= 0; i++) {
        ball.x += ball.vx * dt / SUB;
        ball.y += ball.vy * dt / SUB;
        this.collide(ball);
        if (ball.wait <= 0) this.collect(ball);
      }
    }
  }

  collide(ball) {
    const sides = this.arena.sides;
    for (let i = 0; i < sides.length; i++) {
      const s = sides[i];
      const rx = ball.x - s.mx, ry = ball.y - s.my;
      const d = rx * s.nx + ry * s.ny; // distance from the side line, positive = inside
      const vn = ball.vx * s.nx + ball.vy * s.ny;

      if (s.owner < 0) { // wall
        if (d < BALL_R && vn < 0) {
          ball.vx -= 2 * vn * s.nx; ball.vy -= 2 * vn * s.ny;
          ball.x += (BALL_R - d) * s.nx; ball.y += (BALL_R - d) * s.ny;
          this.events.push(['wall', i]);
        }
        continue;
      }

      if (d < -BALL_R) return this.goal(ball, i);
      if (d >= BALL_R + PAD_T || vn >= 0) continue;

      const pl = this.players[s.owner];
      const pad = padOf(s, pl);
      const off = rx * s.tx + ry * s.ty - pl.p * pad.travel;
      if (Math.abs(off) > pad.len / 2 + BALL_R * 0.8) { // missed the paddle (so far)
        if (pl.wall > 0 && d < BALL_R) { // ...but the temporary wall saves it
          ball.vx -= 2 * vn * s.nx; ball.vy -= 2 * vn * s.ny;
          ball.x += (BALL_R - d) * s.nx; ball.y += (BALL_R - d) * s.ny;
          this.events.push(['wall', i]);
        }
        continue;
      }

      const a = clamp(off / (pad.len / 2), -1, 1) * MAX_BOUNCE_ANGLE;
      const ca = Math.cos(a), sa = Math.sin(a);
      ball.speed = Math.min(ball.speed * 1.05, this.arena.speedMax);
      ball.vx = (s.nx * ca + s.tx * sa) * ball.speed;
      ball.vy = (s.ny * ca + s.ty * sa) * ball.speed;
      const push = BALL_R + PAD_T - d;
      ball.x += push * s.nx; ball.y += push * s.ny;
      ball.last = pl;
      this.events.push(['hit', i]);
      if (this.players.length === 1) { pl.score++; this.sendPlayers(); } // practice: count the rally
    }
  }

  goal(ball, sideIdx) {
    const conceder = this.players[this.arena.sides[sideIdx].owner];
    const n = this.players.length;
    if (n === 1) conceder.score = 0;
    else if (n === 2) this.players.find((p) => p !== conceder).score++;
    else if (ball.last && ball.last !== conceder && this.players.includes(ball.last)) ball.last.score++;
    this.events.push(['goal', sideIdx]);
    this.resetBall(ball, 0.7);
    // Balls from a split are a bonus: they are not served again.
    if (this.balls.length > this.arena.balls) this.balls.splice(this.balls.indexOf(ball), 1);
    this.sendPlayers();
  }

  broadcastState() {
    if (!this.arena) return;
    this.send({
      t: 's',
      b: this.balls.map((b) => [r1(b.x), r1(b.y), r1(b.vx), r1(b.vy), b.wait > 0 ? 1 : 0]),
      p: this.players.map((p) => Math.round(p.p * 1000) / 1000),
      f: this.players.map((p) => [Math.max(0, r1(p.grow)), Math.max(0, r1(p.wall))]), // power-up seconds left
      k: this.pickups.map((k) => [r1(k.x), r1(k.y), k.type, r1(k.ttl)]),
      e: this.events,
    });
    this.events = [];
  }
}

// ----------------------------------------------------------------- http ----

const PUBLIC = path.join(__dirname, 'public');
const FILES = {
  '/client.js': ['client.js', 'text/javascript; charset=utf-8'],
};

const server = http.createServer((req, res) => {
  const { pathname } = new URL(req.url, 'http://localhost');
  // Every other path serves the game page; the path is the room name.
  const [file, type] = FILES[pathname] || ['index.html', 'text/html; charset=utf-8'];
  fs.readFile(path.join(PUBLIC, file), (err, data) => {
    if (err) { res.writeHead(500); return res.end('Server error'); }
    res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
    res.end(data);
  });
});

// ------------------------------------------------------------ websocket ----

const cleanName = (v) => String(v).replace(/[\u0000-\u001f]/g, '').trim().slice(0, 16);

const wss = new WebSocketServer({ server, maxPayload: 1024 });

wss.on('connection', (ws, req) => {
  const params = new URL(req.url, 'http://localhost').searchParams;
  const roomName = (params.get('room') || '').toLowerCase().replace(/[^a-z0-9_-]/g, '').slice(0, 32) || 'lobby';
  let room = rooms.get(roomName);
  if (!room) rooms.set(roomName, (room = new Room(roomName)));

  const id = nextId++;
  const client = { ws, id, name: cleanName(params.get('name') || '') || `Player ${id}`, color: '#fff', score: 0, p: 0, playing: false };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let m;
    try { m = JSON.parse(raw); } catch { return; }
    if (!m || typeof m !== 'object') return;
    if (m.t === 'p' && Number.isFinite(m.v)) {
      client.p = clamp(m.v, -1, 1);
    } else if (m.t === 'name' && typeof m.v === 'string') {
      const name = cleanName(m.v);
      if (name && name !== client.name) { client.name = name; room.sendPlayers(); }
    }
  });

  ws.on('close', () => {
    room.leave(client);
    if (room.clients.size === 0) rooms.delete(roomName);
  });
  ws.on('error', () => {});

  room.join(client);
});

// Drop connections that silently died (closed laptop, lost wifi, ...).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    ws.ping();
  }
}, 10000);

// ------------------------------------------------------------ game loop ----

let last = process.hrtime.bigint();
let acc = 0;
setInterval(() => {
  const now = process.hrtime.bigint();
  acc = Math.min(acc + Number(now - last) / 1e9, 0.1);
  last = now;
  let stepped = false;
  while (acc >= TICK) {
    for (const room of rooms.values()) room.step(TICK);
    acc -= TICK;
    stepped = true;
  }
  if (stepped) for (const room of rooms.values()) room.broadcastState();
}, 1000 / 60);

server.listen(PORT, () => {
  console.log(`xpong running:\n  http://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (ni.family === 'IPv4' && !ni.internal) console.log(`  http://${ni.address}:${PORT}`);
    }
  }
});
