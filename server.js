const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const Game = require('./public/game.js');

const PORT = process.env.PORT || 3000;
const PUBLIC = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const LOCAL_STORE_FILE = path.join(DATA_DIR, 'store.json');

const GH_TOKEN = process.env.GITHUB_TOKEN || '';
const GH_REPO = process.env.GITHUB_REPO || ''; // e.g. "beans92522/Proxy-test"
const GH_BRANCH = process.env.GITHUB_BRANCH || 'main';
const GH_PATH = 'data/store.json';

// ---------- In-Memory Static File Cache ----------
const CACHE = new Map();
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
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

// ---------- Persistent Store (GitHub + Local Fallback) ----------
// store = { leaderboard: { [tag]: wins }, players: { [pid]: { coins: number, shrinkCharges: number } } }
let store = {
  leaderboard: {},
  players: {},
};
let ghFileSha = null;
let storeDirty = false;
let isSyncing = false;

function normalizeStore(raw) {
  const out = { leaderboard: {}, players: {} };
  if (raw && typeof raw === 'object') {
    if (raw.leaderboard && typeof raw.leaderboard === 'object') {
      for (const [k, v] of Object.entries(raw.leaderboard)) {
        const tag = String(k).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
        if (tag.length === 5 && typeof v === 'number' && Number.isFinite(v) && v > 0) {
          out.leaderboard[tag] = Math.floor(v);
        }
      }
    }
    if (raw.players && typeof raw.players === 'object') {
      let count = 0;
      for (const [pid, pdata] of Object.entries(raw.players)) {
        if (count++ >= 500) break;
        const cleanId = String(pid).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
        if (!cleanId || !pdata || typeof pdata !== 'object') continue;
        out.players[cleanId] = {
          coins: Math.max(0, Math.min(999999, Math.floor(Number(pdata.coins) || 0))),
          shrinkCharges: Math.max(0, Math.min(999, Math.floor(Number(pdata.shrinkCharges) || 0))),
        };
      }
    }
  }
  return out;
}

function writeLocalStore() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(LOCAL_STORE_FILE, JSON.stringify(store));
  } catch (_) {}
}

async function loadRemoteStore() {
  try {
    if (fs.existsSync(LOCAL_STORE_FILE)) {
      store = normalizeStore(JSON.parse(fs.readFileSync(LOCAL_STORE_FILE, 'utf8')));
    }
  } catch (_) {}

  if (!GH_TOKEN || !GH_REPO || typeof fetch !== 'function') return;

  try {
    const url = `https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}?ref=${encodeURIComponent(GH_BRANCH)}`;
    const res = await fetch(url, {
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'User-Agent': 'pong-render-app',
      },
    });
    if (res.ok) {
      const json = await res.json();
      ghFileSha = json.sha || null;
      if (json.content) {
        const decoded = Buffer.from(json.content, 'base64').toString('utf8');
        store = normalizeStore(JSON.parse(decoded));
        writeLocalStore();
      }
    }
  } catch (err) {
    console.warn('GitHub store load skipped:', err.message);
  }
}

async function flushStoreToGitHub() {
  if (!storeDirty || isSyncing) return;
  writeLocalStore();

  if (!GH_TOKEN || !GH_REPO || typeof fetch !== 'function') {
    storeDirty = false;
    return;
  }

  isSyncing = true;
  storeDirty = false;
  try {
    const contentB64 = Buffer.from(JSON.stringify(store, null, 2)).toString('base64');
    const url = `https://api.github.com/repos/${GH_REPO}/contents/${GH_PATH}`;

    // Fetch latest sha if missing so updates don't 409 conflict
    if (!ghFileSha) {
      const getRes = await fetch(`${url}?ref=${encodeURIComponent(GH_BRANCH)}`, {
        headers: {
          Authorization: `Bearer ${GH_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'pong-render-app',
        },
      });
      if (getRes.ok) {
        const gJson = await getRes.json();
        ghFileSha = gJson.sha || null;
      }
    }

    const body = {
      message: 'Update pong leaderboard & player store',
      content: contentB64,
      branch: GH_BRANCH,
    };
    if (ghFileSha) body.sha = ghFileSha;

    const putRes = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${GH_TOKEN}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json',
        'User-Agent': 'pong-render-app',
      },
      body: JSON.stringify(body),
    });

    if (putRes.ok) {
      const pJson = await putRes.json();
      if (pJson.content && pJson.content.sha) ghFileSha = pJson.content.sha;
    } else if (putRes.status === 409) {
      ghFileSha = null;
      storeDirty = true;
    }
  } catch (err) {
    console.warn('GitHub store sync failed, will retry:', err.message);
    storeDirty = true;
  } finally {
    isSyncing = false;
  }
}

// Flush changes every 5 seconds when dirty
setInterval(flushStoreToGitHub, 5000);

function getPlayer(rawId) {
  const pid = String(rawId || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40);
  if (!pid) return null;
  if (!store.players[pid]) {
    store.players[pid] = { coins: 0, shrinkCharges: 0 };
    storeDirty = true;
  }
  return store.players[pid];
}

function getTopLeaderboard() {
  return Object.entries(store.leaderboard)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, wins]) => ({ name, wins }));
}

function recordWin(rawName) {
  const name = String(rawName || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 5);
  if (name.length !== 5) return null;
  store.leaderboard[name] = (store.leaderboard[name] || 0) + 1;

  // Cap stored leaderboard tags to top 100
  const entries = Object.entries(store.leaderboard);
  if (entries.length > 100) {
    entries.sort((a, b) => b[1] - a[1]);
    store.leaderboard = Object.fromEntries(entries.slice(0, 100));
  }
  storeDirty = true;
  return getTopLeaderboard();
}

// ---------- HTTP Helper ----------
function readJsonBody(req, maxBytes, cb) {
  let body = '';
  let aborted = false;
  req.on('data', (chunk) => {
    if (aborted) return;
    body += chunk;
    if (body.length > maxBytes) {
      aborted = true;
      req.destroy();
    }
  });
  req.on('end', () => {
    if (aborted) return;
    try {
      cb(null, JSON.parse(body || '{}'));
    } catch (e) {
      cb(e);
    }
  });
}

const server = http.createServer((req, res) => {
  const urlPath = req.url.split('?')[0];

  if (urlPath === '/api/leaderboard' && req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(getTopLeaderboard()));
  }

  if (urlPath === '/api/win' && req.method === 'POST') {
    return readJsonBody(req, 256, (err, data) => {
      if (err) { res.writeHead(400); return res.end(); }
      const top = recordWin(data.name);
      if (!top) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Name must be 5 letters/numbers' }));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(top));
    });
  }

  if (urlPath === '/api/player' && req.method === 'GET') {
    const params = new URL(req.url, 'http://localhost').searchParams;
    const p = getPlayer(params.get('id'));
    if (!p) { res.writeHead(400); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify(p));
  }

  if (urlPath === '/api/match-reward' && req.method === 'POST') {
    return readJsonBody(req, 512, (err, data) => {
      if (err) { res.writeHead(400); return res.end(); }
      const p = getPlayer(data.playerId);
      if (!p) { res.writeHead(400); return res.end(); }
      const delta = data.won ? 10 : 5;
      p.coins = Math.min(999999, p.coins + delta);
      storeDirty = true;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ coins: p.coins, shrinkCharges: p.shrinkCharges, earned: delta }));
    });
  }

  if (urlPath === '/api/shop/buy-shrink' && req.method === 'POST') {
    return readJsonBody(req, 512, (err, data) => {
      if (err) { res.writeHead(400); return res.end(); }
      const p = getPlayer(data.playerId);
      if (!p) { res.writeHead(400); return res.end(); }
      if (p.coins < 10) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'Not enough blue coins (need 10)' }));
      }
      p.coins -= 10;
      p.shrinkCharges = Math.min(999, p.shrinkCharges + 1);
      storeDirty = true;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ coins: p.coins, shrinkCharges: p.shrinkCharges }));
    });
  }

  if (urlPath === '/api/use-shrink' && req.method === 'POST') {
    return readJsonBody(req, 512, (err, data) => {
      if (err) { res.writeHead(400); return res.end(); }
      const p = getPlayer(data.playerId);
      if (!p) { res.writeHead(400); return res.end(); }
      if (p.shrinkCharges <= 0) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'No shrink power-ups in inventory' }));
      }
      p.shrinkCharges -= 1;
      storeDirty = true;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ coins: p.coins, shrinkCharges: p.shrinkCharges }));
    });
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

setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 25000);

loadRemoteStore().finally(() => {
  server.listen(PORT, () => console.log(`Pong server listening on ${PORT}`));
});
