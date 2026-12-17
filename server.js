// Online Pong server: serves the page and runs the game over WebSockets.
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.normalize(path.join(PUBLIC, urlPath));
  if (!filePath.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- Game constants (logical field units) ----------
const W = 800, H = 500;
const PADDLE_W = 12, PADDLE_H = 90, PADDLE_INSET = 20, PADDLE_SPEED = 900;
const BALL_R = 8, BALL_START = 380, BALL_MAX = 900, BALL_GROWTH = 1.05;
const WIN_SCORE = 7;
const TICK = 1 / 60;

const rooms = new Map();   // code -> room
let waiting = null;        // room waiting for a quick-match opponent

function makeCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do { code = Array.from({ length: 4 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''); }
  while (rooms.has(code));
  return code;
}

function send(ws, msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

function newRoom(isQuick) {
  const room = {
    code: makeCode(),
    quick: isQuick,
    players: [null, null],
    target: [H / 2, H / 2],
    paddle: [H / 2, H / 2],
    score: [0, 0],
    ball: { x: W / 2, y: H / 2, vx: 0, vy: 0 },
    status: 'waiting',   // waiting | count | play | over
    countdown: 0,
    winner: -1,
    rematch: [false, false],
  };
  rooms.set(room.code, room);
  return room;
}

function resetBall(room, dir) {
  room.ball.x = W / 2;
  room.ball.y = H / 2;
  room.ball.vx = 0;
  room.ball.vy = 0;
  room.serveDir = dir;
  room.status = 'count';
  room.countdown = 1.5;
}

function launchBall(room) {
  const angle = (Math.random() * 0.8 - 0.4);
  room.ball.vx = Math.cos(angle) * BALL_START * room.serveDir;
  room.ball.vy = Math.sin(angle) * BALL_START;
  room.status = 'play';
}

function startMatch(room) {
  room.score = [0, 0];
  room.paddle = [H / 2, H / 2];
  room.target = [H / 2, H / 2];
  room.winner = -1;
  room.rematch = [false, false];
  resetBall(room, Math.random() < 0.5 ? 1 : -1);
  room.players.forEach((p, i) => send(p, { t: 'start', side: i }));
}

function step(room) {
  // Move paddles toward their targets (speed-limited so it's fair)
  for (let i = 0; i < 2; i++) {
    const half = PADDLE_H / 2;
    const target = Math.max(half, Math.min(H - half, room.target[i]));
    const diff = target - room.paddle[i];
    const maxMove = PADDLE_SPEED * TICK;
    room.paddle[i] += Math.max(-maxMove, Math.min(maxMove, diff));
  }

  if (room.status === 'count') {
    room.countdown -= TICK;
    if (room.countdown <= 0) launchBall(room);
    return;
  }
  if (room.status !== 'play') return;

  const b = room.ball;
  b.x += b.vx * TICK;
  b.y += b.vy * TICK;

  // Walls
  if (b.y - BALL_R < 0) { b.y = BALL_R; b.vy = Math.abs(b.vy); }
  if (b.y + BALL_R > H) { b.y = H - BALL_R; b.vy = -Math.abs(b.vy); }

  // Paddles
  const leftFace = PADDLE_INSET + PADDLE_W;
  const rightFace = W - PADDLE_INSET - PADDLE_W;
  const speed = Math.min(BALL_MAX, Math.hypot(b.vx, b.vy) * BALL_GROWTH);

  if (b.vx < 0 && b.x - BALL_R <= leftFace && b.x + BALL_R >= PADDLE_INSET) {
    if (Math.abs(b.y - room.paddle[0]) <= PADDLE_H / 2 + BALL_R) {
      const off = (b.y - room.paddle[0]) / (PADDLE_H / 2);   // -1..1
      const ang = off * (Math.PI / 3);
      b.vx = Math.cos(ang) * speed;
      b.vy = Math.sin(ang) * speed;
      b.x = leftFace + BALL_R;
    }
  } else if (b.vx > 0 && b.x + BALL_R >= rightFace && b.x - BALL_R <= W - PADDLE_INSET) {
    if (Math.abs(b.y - room.paddle[1]) <= PADDLE_H / 2 + BALL_R) {
      const off = (b.y - room.paddle[1]) / (PADDLE_H / 2);
      const ang = off * (Math.PI / 3);
      b.vx = -Math.cos(ang) * speed;
      b.vy = Math.sin(ang) * speed;
      b.x = rightFace - BALL_R;
    }
  }

  // Scoring
  let scorer = -1;
  if (b.x < -BALL_R) scorer = 1;
  else if (b.x > W + BALL_R) scorer = 0;
  if (scorer >= 0) {
    room.score[scorer]++;
    if (room.score[scorer] >= WIN_SCORE) {
      room.status = 'over';
      room.winner = scorer;
      b.vx = b.vy = 0;
    } else {
      resetBall(room, scorer === 0 ? -1 : 1); // serve toward whoever just scored
    }
  }
}

function broadcast(room) {
  const msg = JSON.stringify({
    t: 's',
    b: [Math.round(room.ball.x * 10) / 10, Math.round(room.ball.y * 10) / 10],
    p: [Math.round(room.paddle[0] * 10) / 10, Math.round(room.paddle[1] * 10) / 10],
    sc: room.score,
    st: room.status,
    cd: Math.ceil(Math.max(0, room.countdown)),
    w: room.winner,
  });
  room.players.forEach((p) => { if (p && p.readyState === 1) p.send(msg); });
}

setInterval(() => {
  for (const room of rooms.values()) {
    if (room.players[0] && room.players[1]) {
      step(room);
      broadcast(room);
    }
  }
}, 1000 / 60);

function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  const idx = room.players.indexOf(ws);
  if (idx >= 0) room.players[idx] = null;
  if (waiting === room) waiting = null;
  const other = room.players.find(Boolean);
  if (other) {
    send(other, { t: 'left' });
    other.room = null;
  }
  rooms.delete(room.code);
}

function joinRoom(ws, room) {
  const slot = room.players[0] ? 1 : 0;
  room.players[slot] = ws;
  ws.room = room;
  ws.side = slot;
  if (room.players[0] && room.players[1]) {
    if (waiting === room) waiting = null;
    startMatch(room);
  } else {
    send(ws, { t: 'wait', code: room.code, quick: room.quick });
  }
}

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.t === 'move') {
      if (ws.room && typeof msg.y === 'number' && isFinite(msg.y)) ws.room.target[ws.side] = msg.y;
      return;
    }

    if (msg.t === 'quick') {
      leaveRoom(ws);
      if (waiting && waiting.players[0] && waiting.players[0].readyState === 1) {
        joinRoom(ws, waiting);
      } else {
        waiting = newRoom(true);
        joinRoom(ws, waiting);
      }
    } else if (msg.t === 'create') {
      leaveRoom(ws);
      joinRoom(ws, newRoom(false));
    } else if (msg.t === 'join') {
      leaveRoom(ws);
      const code = String(msg.code || '').toUpperCase().trim();
      const room = rooms.get(code);
      if (!room || room.players[0] && room.players[1] || room.quick) {
        send(ws, { t: 'error', msg: 'Room not found or already full.' });
      } else {
        joinRoom(ws, room);
      }
    } else if (msg.t === 'rematch') {
      const room = ws.room;
      if (room && room.status === 'over' && room.players[0] && room.players[1]) {
        room.rematch[ws.side] = true;
        if (room.rematch[0] && room.rematch[1]) startMatch(room);
        else send(room.players[1 - ws.side], { t: 'rematch_asked' });
      }
    } else if (msg.t === 'leave') {
      leaveRoom(ws);
    }
  });

  ws.on('close', () => leaveRoom(ws));
});

// Keep connections alive through Render's proxy and drop dead ones
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => console.log(`Pong server listening on ${PORT}`));
