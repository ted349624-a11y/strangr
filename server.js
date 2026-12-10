// Strangr — anonim yabancıyla metin sohbeti + puan sistemi
// Çalıştır: npm install && npm start   →  http://localhost:3000

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

let geoip = null;
try { geoip = require('geoip-lite'); } catch { /* opsiyonel */ }

// ---- Ayarlar (ortam değişkeniyle değiştirilebilir) ----
const PORT = Number(process.env.PORT) || 3000;
const CHAT_POINTS = Number(process.env.CHAT_POINTS) || 5;       // her sohbet için
const BONUS_POINTS = Number(process.env.BONUS_POINTS) || 20;    // süre bonusu
const BONUS_SECONDS = Number(process.env.BONUS_SECONDS) || 180; // bonus için gereken süre (sn)
const BLOCK_SAME_IP = (process.env.BLOCK_SAME_IP || 'true') === 'true'; // aynı IP'yi eşleştirme (puan kasmayı önler)
const MAX_MSG_LEN = 500;
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'points.json');

// ---- Puan deposu (basit JSON dosyası) ----
let points = {};
try { points = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); } catch { points = {}; }
let saveTimer = null;
function savePoints() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    fs.writeFile(DATA_FILE + '.tmp', JSON.stringify(points), (err) => {
      if (!err) fs.rename(DATA_FILE + '.tmp', DATA_FILE, () => {});
    });
  }, 1000);
}
const keyOf = (clientId) => crypto.createHash('sha256').update(clientId).digest('hex');

function addPoints(user, delta, reason) {
  const k = keyOf(user.clientId);
  points[k] = (points[k] || 0) + delta;
  savePoints();
  send(user, { t: 'points', total: points[k], delta, reason });
}

// ---- Ülke tespiti ----
function getIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  let ip = (fwd ? fwd.split(',')[0] : req.socket.remoteAddress || '').trim();
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}
function getCountry(req, ip) {
  // Cloudflare / Vercel arkasındaysa hazır başlık gelir
  const h = req.headers['cf-ipcountry'] || req.headers['x-vercel-ip-country'];
  if (h && /^[A-Z]{2}$/i.test(h) && h.toUpperCase() !== 'XX') return h.toUpperCase();
  if (geoip) {
    const g = geoip.lookup(ip);
    if (g && g.country) return g.country;
  }
  return null; // bilinmiyor
}

// ---- HTTP (statik dosya) ----
const PUBLIC = path.join(__dirname, 'public');
const TYPES = { '.html': 'text/html; charset=utf-8', '.svg': 'image/svg+xml', '.js': 'text/javascript', '.css': 'text/css' };
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  const file = path.join(PUBLIC, url === '/' ? 'index.html' : path.normalize(url).replace(/^(\.\.[/\\])+/, ''));
  if (!file.startsWith(PUBLIC)) { res.writeHead(403); return res.end(); }
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---- WebSocket: eşleştirme ve sohbet ----
const wss = new WebSocketServer({ server, maxPayload: 4096 });
const users = new Set();
let queue = [];

function send(user, obj) {
  if (user.ws.readyState === 1) user.ws.send(JSON.stringify(obj));
}

function canPair(a, b) {
  if (a === b) return false;
  if (a.clientId === b.clientId) return false;          // aynı kişi iki sekmede
  if (BLOCK_SAME_IP && a.ip === b.ip) return false;     // aynı ağdan puan kasma
  if (a.lastPartner === b.clientId && b.lastPartner === a.clientId && queue.length > 2) return false; // az önce konuştukları kişiyle tekrar eşleşmesin
  return true;
}

function enqueue(user) {
  if (user.pair || queue.includes(user)) return;
  const partner = queue.find((u) => canPair(u, user));
  if (partner) {
    queue = queue.filter((u) => u !== partner);
    startPair(partner, user);
  } else {
    queue.push(user);
    send(user, { t: 'searching' });
  }
}

function startPair(a, b) {
  const pair = { a, b, start: Date.now(), msgs: new Map([[a, 0], [b, 0]]), chatAwarded: false, bonusAwarded: false };
  a.pair = pair; b.pair = pair;
  a.lastPartner = b.clientId; b.lastPartner = a.clientId;
  send(a, { t: 'matched', country: b.country, bonusSeconds: BONUS_SECONDS, chatPoints: CHAT_POINTS, bonusPoints: BONUS_POINTS });
  send(b, { t: 'matched', country: a.country, bonusSeconds: BONUS_SECONDS, chatPoints: CHAT_POINTS, bonusPoints: BONUS_POINTS });
  pair.bonusTimer = setTimeout(() => {
    if (a.pair !== pair || b.pair !== pair) return;
    if (!pair.chatAwarded) { // kimse yazmadıysa bonus yok
      send(a, { t: 'bonus_missed' }); send(b, { t: 'bonus_missed' });
      return;
    }
    pair.bonusAwarded = true;
    addPoints(a, BONUS_POINTS, 'bonus');
    addPoints(b, BONUS_POINTS, 'bonus');
  }, BONUS_SECONDS * 1000);
}

function endPair(user, reason) {
  const pair = user.pair;
  if (!pair) return;
  clearTimeout(pair.bonusTimer);
  const other = pair.a === user ? pair.b : pair.a;
  pair.a.pair = null; pair.b.pair = null;
  send(other, { t: 'partner_left', reason });
}

const partnerOf = (user) => (user.pair ? (user.pair.a === user ? user.pair.b : user.pair.a) : null);
const URL_RE = /\b((https?:\/\/|www\.)\S+|\S+\.(com|net|org|io|xyz|gg|me|app|dev|ru|tk|link|click)(\/\S*)?)\b/gi;

wss.on('connection', (ws, req) => {
  const ip = getIp(req);
  const user = { ws, ip, country: getCountry(req, ip), clientId: null, pair: null, lastPartner: null, rate: [] };

  ws.on('message', (raw) => {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'hello') {
      if (user.clientId) return;
      user.clientId = typeof m.id === 'string' && /^[a-f0-9]{32}$/.test(m.id) ? m.id : crypto.randomBytes(16).toString('hex');
      users.add(user);
      send(user, { t: 'welcome', id: user.clientId, points: points[keyOf(user.clientId)] || 0, country: user.country, online: users.size,
        chatPoints: CHAT_POINTS, bonusPoints: BONUS_POINTS, bonusSeconds: BONUS_SECONDS });
      return;
    }
    if (!user.clientId) return;

    if (m.t === 'find') return enqueue(user);

    if (m.t === 'skip') {
      queue = queue.filter((u) => u !== user);
      endPair(user, 'skip');
      if (m.next) enqueue(user);
      return;
    }

    if (m.t === 'typing') { const p = partnerOf(user); if (p) send(p, { t: 'typing' }); return; }

    if (m.t === 'msg') {
      const p = partnerOf(user);
      if (!p || typeof m.text !== 'string') return;
      const now = Date.now();
      user.rate = user.rate.filter((t) => now - t < 3000);
      if (user.rate.length >= 8) return send(user, { t: 'error', text: 'Too fast — slow down a bit.' });
      user.rate.push(now);
      const text = m.text.trim().slice(0, MAX_MSG_LEN).replace(URL_RE, '[link removed]');
      if (!text) return;
      send(p, { t: 'msg', text });
      const pair = user.pair;
      pair.msgs.set(user, pair.msgs.get(user) + 1);
      // +5: iki taraf da en az bir mesaj yazınca (boş skip'lerle puan kasılmasın)
      if (!pair.chatAwarded && pair.msgs.get(pair.a) > 0 && pair.msgs.get(pair.b) > 0) {
        pair.chatAwarded = true;
        addPoints(pair.a, CHAT_POINTS, 'chat');
        addPoints(pair.b, CHAT_POINTS, 'chat');
      }
    }
  });

  ws.on('close', () => {
    queue = queue.filter((u) => u !== user);
    endPair(user, 'disconnect');
    users.delete(user);
  });
});

setInterval(() => {
  for (const u of users) send(u, { t: 'online', n: users.size });
}, 5000);

server.listen(PORT, () => {
  console.log(`Strangr running on http://localhost:${PORT}`);
  console.log(`+${CHAT_POINTS}/chat, +${BONUS_POINTS} after ${BONUS_SECONDS}s, geoip: ${geoip ? 'on' : 'off'}, block same IP: ${BLOCK_SAME_IP}`);
});
