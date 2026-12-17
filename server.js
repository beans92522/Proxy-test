const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Game = require('./public/game.js');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const LB_FILE = path.join(__dirname, 'leaderboard.json');

// ---------- In-Memory Static File Cache (saves disk I/O & RAM churn) ----------
const CACHE = new Map();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
};

function preload(relPath) {
  const full = path.join(PUBLIC, relPath);
  if (fs.existsSync(full)) {
    CACHE.set('/' + relPath, {
      data: fs.readFileSync(full),
      type: MIME[path.extname(relPath)] || 'application/octet-stream',
    });
  }
}
preload('index.html');
preload('game.js');

// ---------- Lightweight Leaderboard ----------
let leaderboard = new Map(); // 5-letter tag -> wins
try {
  if (fs.existsSync(LB_FILE)) {
    const raw = JSON.parse(fs.readFileSync(LB_FILE, 'utf8'));
    if (Array.isArray(raw)) {
      for (const [name, wins] of raw) leaderboard.set(name, wins);
    }
  }
} catch (_) {}

let lbDirty = false;
function getTopLeaderboard() {
  return Array.from(leaderboard.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, wins]) => ({ name, wins }));
}

function recordWin(rawName) {
  const name = String(rawName || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  if (name.length !== 5) return null;
  const current = leaderboard.get(name) || 0;
  leaderboard.set(name, current + 1);
  // Cap map size to 100 entries so memory never grows unbounded
  if (leaderboard.size > 100) {
    const sorted = Array.from(leaderboard.entries()).sort((a, b) => b[1] - a[1]).slice(0, 100);
    leaderboard = new Map(sorted);
  }
  lbDirty = true;
  return getTopLeaderboard();
}

// Flush leaderboard to disk every 30s if changed
setInterval(() => {
  if (!lbDirty) return;
  lbDirty = false;
  fs.writeFile(LB_FILE, JSON.stringify(Array.from(leaderboard.entries())), () => {});
}, 30000);

// ---------- HTTP Server ----------
const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];

  if (urlPath === '/api/leaderboard' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(getTopLeaderboard()));
  }

  if (urlPath === '/api/win' && req.method === 'POST') {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 256) req.destroy(); // guard against oversized payloads
    });
    req.on('end', () => {
      try {
        const { name } = JSON.parse(body);
        const top = recordWin(name);
        if (!top) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Name must be 5 letters/numbers' }));
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(top));
      } catch {
        res.writeHead(400);
        res.end();
      }
    });
    return;
  }

  const key = urlPath === '/' ? '/index.html' : urlPath;
  const cached = CACHE.get(key);
  if (cached) {
    res.writeHead(200, {
      'Content-Type': cached.type,
      'Cache-Control': key === '/index.html' ? 'no-cache' : 'public, max-age=3600',
    });
    return res.end(cached.data);
  }

  res.writeHead(404);
  res.end('Not found');
});

// ---------- Game Rooms & Binary Protocol ----------
// State packet (16 bytes):
// [0] type=1 (Uint8), [1] status (Uint8), [2] score0 (Uint8), [3] score1 (Uint8),
// [4] cd_or_winner (Int8), [5..7] pad,
// [8..9] bx*10 (Int16), [10..11] by*10 (Int16), [12..13] p0*10 (Int16), [14..15] p1*10 (Int16)
const stateBuf = Buffer.allocUnsafe(16);
stateBuf[0] = 1;

const rooms = new Map();
let waiting = null;
const CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ';

function makeCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < 4; i++) code += CHARS[(Math.random() * CHARS.length) | 0];
  } while (rooms.has(code));
  return code;
}

function sendJSON(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function newRoom(isQuick) {
  const room = {
    code: makeCode(),
    quick: isQuick,
    players: [null, null],
    g: Game.create(),
    rematch: [false, false],
  };
  rooms.set(room.code, room);
  return room;
}

function startMatch(room) {
  Game.start(room.g);
  room.rematch[0] = room.rematch[1] = false;
  sendJSON(room.players[0], { t: 'start', side: 0 });
  sendJSON(room.players[1], { t: 'start', side: 1 });
}

function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  ws.room = null;
  const idx = room.players.indexOf(ws);
  if (idx >= 0) room.players[idx] = null;
  if (waiting === room) waiting = null;
  const other = room.players[0] || room.players[1];
  if (other) {
    sendJSON(other, { t: 'left' });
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
    sendJSON(ws, { t: 'wait', code: room.code, quick: room.quick });
  }
}

// Single fixed 60Hz loop for all active rooms
setInterval(() => {
  if (rooms.size === 0) return;
  for (const room of rooms.values()) {
    const p0 = room.players[0], p1 = room.players[1];
    if (!p0 || !p1) continue;

    const g = room.g;
    Game.step(g);

    stateBuf[1] = g.status;
    stateBuf[2] = g.s[0];
    stateBuf[3] = g.s[1];
    stateBuf.writeInt8(g.status === Game.OVER ? g.winner : Math.ceil(Math.max(0, g.cd)), 4);
    stateBuf.writeInt16LE((g.bx * 10) | 0, 8);
    stateBuf.writeInt16LE((g.by * 10) | 0, 10);
    stateBuf.writeInt16LE((g.p[0] * 10) | 0, 12);
    stateBuf.writeInt16LE((g.p[1] * 10) | 0, 14);

    if (p0.readyState === 1) p0.send(stateBuf);
    if (p1.readyState === 1) p1.send(stateBuf);
  }
}, 1000 / 60);

const wss = new WebSocketServer({ server, maxPayload: 64, perMessageDeflate: false });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (raw, isBinary) => {
    // Fast binary paddle move: 3 bytes [type=2, y_lo, y_hi]
    if (isBinary) {
      if (raw.length === 3 && raw[0] === 2 && ws.room) {
        ws.room.g.t[ws.side] = raw.readUInt16LE(1) / 10;
      }
      return;
    }

    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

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
      if (!room || (room.players[0] && room.players[1]) || room.quick) {
        sendJSON(ws, { t: 'error', msg: 'Room not found or already full.' });
      } else {
        joinRoom(ws, room);
      }
    } else if (msg.t === 'rematch') {
      const room = ws.room;
      if (room && room.g.status === Game.OVER && room.players[0] && room.players[1]) {
        room.rematch[ws.side] = true;
        if (room.rematch[0] && room.rematch[1]) startMatch(room);
        else sendJSON(room.players[1 - ws.side], { t: 'rematch_asked' });
      }
    } else if (msg.t === 'leave') {
      leaveRoom(ws);
    }
  });

  ws.on('close', () => leaveRoom(ws));
});

// Keep connections alive on Render and clean up dead sockets
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

server.listen(PORT, () => console.log(`Pong server listening on ${PORT}`));
