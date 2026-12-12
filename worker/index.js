// Claudes — Cloudflare Workers sürümü
//
// Mimari:
//   /ws          → Lobby (tek Durable Object): sadece eşleştirme, online sayısı ve puan veritabanı.
//   /room/:id    → Room (her sohbete ayrı Durable Object): mesajlar, "yazıyor", +5 / +20 puan.
// Böylece yük binlerce odaya dağılır; odalar boşta beklerken uyur (hibernation).
//
// Gizlilik: kalıcı olarak saklananlar (Lobby'nin SQLite'ında, anonim kimliğin SHA-256 özeti ile):
//   puanlar, X kullanıcı adı, görev durumu, Solana cüzdan adresi, erken üye numarası.
// Mesajlar hiçbir yere yazılmaz. IP ve ülke sadece bellekte tutulur. Cüzdan adresi hiçbir yerde herkese gösterilmez.
import { DurableObject } from 'cloudflare:workers';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Liderlik tablosu: ilk 25 (sadece X kullanıcı adı ve puan). 30 sn önbellekli.
    if (url.pathname === '/api/leaderboard') {
      const cache = caches.default;
      const key = new Request(url.origin + '/api/leaderboard');
      let res = await cache.match(key);
      if (res) return res;
      const rows = await env.LOBBY.get(env.LOBBY.idFromName('global')).leaderboard();
      res = new Response(JSON.stringify({ rows, at: Date.now() }), {
        headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' },
      });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    }

    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      const ip = request.headers.get('CF-Connecting-IP') || '';
      // Bot koruması: Turnstile kontrolünü geçmeyen lobiye giremez (odalara da lobiden bilet almadan girilemez).
      // TURNSTILE_SECRET tanımlı değilse kontrol atlanır (site kilitlenmesin diye).
      if (env.TURNSTILE_SECRET) {
        const ok = await verifyTurnstile(url.searchParams.get('t') || '', ip, env.TURNSTILE_SECRET);
        if (!ok) return new Response('Verification failed', { status: 403 });
      }
      // IP ve ülke URL yerine başlıkla aktarılır ki hiçbir log'a düşmesin.
      const headers = new Headers(request.headers);
      headers.set('X-Claudes-CC', request.cf?.country || '');
      headers.set('X-Claudes-IP', ip);
      const lobby = env.LOBBY.get(env.LOBBY.idFromName('global'));
      return lobby.fetch(new Request(url.origin + '/ws', { headers }));
    }

    const m = url.pathname.match(/^\/room\/([a-f0-9]{64})$/);
    if (m) {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      let id;
      try { id = env.ROOM.idFromString(m[1]); } catch { return new Response('Bad room', { status: 400 }); }
      return env.ROOM.get(id).fetch(request);
    }

    return env.ASSETS.fetch(request);
  },
};

// ---------- yardımcılar ----------
const URL_RE = /\b((https?:\/\/|www\.)\S+|\S+\.(com|net|org|io|xyz|gg|me|app|dev|ru|tk|link|click)(\/\S*)?)\b/gi;
const MAX_MSG_LEN = 500;
const JOIN_TIMEOUT_MS = 20000; // eşleşen kişi bu sürede odaya bağlanmazsa sohbet iptal

// ---------- erişim görevleri (X) ----------
// Siteye girmek için: X kullanıcı adı → beğen → RT → yorum → Solana cüzdanı. Her görev 25 puan.
// X'in ücretsiz API'si beğeni/RT/yorumu doğrulamaya izin vermediği için güven sistemi + en az 4 sn bekleme kullanılır.
// Bit değerleri sabit (veritabanında saklanıyor, değiştirme); sıra TASKS dizisinden gelir.
const TASK_BITS = { like: 1, rt: 2, reply: 4, follow: 8 };
const TASKS = ['follow', 'like', 'rt', 'reply'];   // kullanıcının yaptığı sıra
const ALL_TASKS = TASKS.reduce((a, t) => a | TASK_BITS[t], 0);
const TASK_POINTS = 25;
const MIN_TASK_MS = 4000;                       // görevi X'te açtıktan sonra "yaptım" demek için en az bu kadar geçmeli
const X_USER_RE = /^[A-Za-z0-9_]{1,15}$/;
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
// Solana adresi: base58, çözülünce tam 32 bayt
function isSolanaAddress(s) {
  if (typeof s !== 'string' || s.length < 32 || s.length > 44) return false;
  const bytes = [];
  for (const c of s) {
    let carry = B58.indexOf(c);
    if (carry < 0) return false;
    for (let j = 0; j < bytes.length; j++) { carry += bytes[j] * 58; bytes[j] = carry & 255; carry >>= 8; }
    while (carry) { bytes.push(carry & 255); carry >>= 8; }
  }
  let lead = 0;
  for (const c of s) { if (c === '1') lead++; else break; }
  return lead + bytes.length === 32;
}
const maskWallet = (w) => (w ? w.slice(0, 4) + '…' + w.slice(-4) : null);

// ---------- profil: rol, etiketler, pitch kartı ----------
// Profil sadece kullanıcının tarayıcısında saklanır; sunucu yalnızca eşleşme/sohbet süresince bellekte tutar.
const ROLES = ['build', 'join', 'curious'];
const TAGS = ['frontend', 'backend', 'mobile', 'design', 'ai-agents', 'marketing', 'crypto', 'games', 'data', 'writing', 'no-code', 'business'];
// Pitch kartında sadece bu sitelere link verilebilir (sohbette link yasak, spam/dolandırıcılık için)
const LINK_HOSTS = ['github.com', 'gitlab.com', 'claude.ai', 'x.com', 'twitter.com', 'linkedin.com', 'youtube.com', 'youtu.be',
  'producthunt.com', 'huggingface.co', 'itch.io', 'vercel.app', 'pages.dev', 'workers.dev', 'netlify.app', 'github.io', 'replit.app'];
const GOOD_MATCH = 3;      // bu puan ve üstü hemen eşleşir (ör. proje sahibi ↔ katılmak isteyen)
const WAIT_MS = 6000;      // daha iyi eşleşme beklenecek en uzun süre; sonra kim varsa onunla

function cleanText(v, max) {
  return typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '';
}
function cleanLink(v) {
  try {
    const u = new URL(String(v || '').trim());
    if (u.protocol !== 'https:') return '';
    const h = u.hostname.toLowerCase();
    if (!LINK_HOSTS.some((d) => h === d || h.endsWith('.' + d))) return '';
    u.username = ''; u.password = '';
    return u.href.length <= 200 ? u.href : '';
  } catch { return ''; }
}
function cleanProfile(p) {
  p = p && typeof p === 'object' ? p : {};
  const role = ROLES.includes(p.role) ? p.role : 'curious';
  const tags = [...new Set(Array.isArray(p.tags) ? p.tags : [])].filter((t) => TAGS.includes(t)).slice(0, 3);
  let pitch = null;
  if (role === 'build' && p.pitch && typeof p.pitch === 'object') {
    const name = cleanText(p.pitch.name, 40).replace(URL_RE, '').trim();
    if (name) pitch = { name, one: cleanText(p.pitch.one, 140).replace(URL_RE, '[link removed]'), link: cleanLink(p.pitch.link) };
  }
  return { role, tags, pitch };
}
// Eşleşme puanı: proje sahibi ↔ katılmak isteyen en üstte, ortak etiketler artı puan.
function matchScore(a, b) {
  const pa = a.profile || { role: 'curious', tags: [] }, pb = b.profile || { role: 'curious', tags: [] };
  const overlap = pa.tags.filter((t) => pb.tags.includes(t)).length;
  const roles = [pa.role, pb.role].sort().join('+');
  const base = { 'build+join': 3, 'build+build': 1, 'build+curious': 1, 'curious+join': 1, 'curious+curious': 1, 'join+join': 0 }[roles] ?? 0;
  return base + overlap * (roles === 'build+join' ? 2 : 1);
}
const publicProfile = (u) => (u.profile ? { role: u.profile.role, tags: u.profile.tags, pitch: u.profile.pitch } : null);

function config(env) {
  return {
    chatPoints: Number(env.CHAT_POINTS) || 5,
    bonusPoints: Number(env.BONUS_POINTS) || 20,
    bonusSeconds: Number(env.BONUS_SECONDS) || 180,
    blockSameIp: String(env.BLOCK_SAME_IP ?? 'true') === 'true',
  };
}
function hex(bytes) { return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join(''); }
function randomId() { return hex(crypto.getRandomValues(new Uint8Array(16))); }
async function sha256(text) {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}
function send(ws, obj) { try { ws.send(JSON.stringify(obj)); } catch { /* bağlantı kapanmış */ } }

// Turnstile jetonunu Cloudflare'e doğrulatır. Jeton tek kullanımlık ve 5 dakika geçerli.
async function verifyTurnstile(token, ip, secret) {
  if (!token || token.length > 2048) return false;
  const body = new FormData();
  body.append('secret', secret);
  body.append('response', token);
  if (ip) body.append('remoteip', ip);
  try {
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const data = await res.json();
    return data.success === true;
  } catch {
    return false;
  }
}

// =====================================================================
// Lobby: eşleştirme + puan veritabanı
// =====================================================================
export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS points (k TEXT PRIMARY KEY, v INTEGER NOT NULL)');
    this.sql.exec(`CREATE TABLE IF NOT EXISTS members (
      k TEXT PRIMARY KEY, x TEXT NOT NULL, xl TEXT NOT NULL UNIQUE, tasks INTEGER NOT NULL DEFAULT 0,
      wallet TEXT UNIQUE, num INTEGER UNIQUE, created INTEGER, joined INTEGER)`);
    // Görevin X'te açıldığı an. Bağlantıya değil kullanıcıya bağlı: telefonda X uygulamasına geçince
    // bağlantı kopsa da kaybolmaz. Görevler bitince silinir.
    this.sql.exec('CREATE TABLE IF NOT EXISTS task_opened (k TEXT NOT NULL, task TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (k, task))');
    this.cfg = config(env);
    this.xHandle = env.X_HANDLE || 'claudesdev';
    this.minTaskMs = Number(env.MIN_TASK_MS) >= 0 && env.MIN_TASK_MS !== undefined && env.MIN_TASK_MS !== '' ? Number(env.MIN_TASK_MS) : MIN_TASK_MS;
    this.xPostId = /^[0-9]{5,25}$/.test(env.X_POST_ID || '') ? env.X_POST_ID : '';
    this.users = new Set();
    this.queue = [];
    this.onlineTimer = null;
    this.matchTimer = null;
  }

  // ---- puanlar (odalar RPC ile çağırır) ----
  getPoints(key) {
    const row = this.sql.exec('SELECT v FROM points WHERE k = ?', key).toArray()[0];
    return row ? row.v : 0;
  }
  async addPoints(key, delta) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key) || !Number.isInteger(delta) || delta <= 0 || delta > 1000) return null;
    this.sql.exec('INSERT INTO points (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v', key, delta);
    return this.getPoints(key);
  }

  // ---- üyelik (erişim görevleri) ----
  member(key) {
    return this.sql.exec('SELECT x, tasks, wallet, num, joined FROM members WHERE k = ?', key).toArray()[0] || null;
  }
  isMember(key) { const m = this.member(key); return !!(m && m.wallet); }
  memberState(key) {
    const m = this.member(key);
    if (!m) return null;
    return { x: m.x, tasks: TASKS.filter((t) => m.tasks & TASK_BITS[t]), wallet: maskWallet(m.wallet), num: m.num, joined: m.joined, done: !!m.wallet };
  }
  rank(key) {
    const me = this.sql.exec('SELECT p.v AS v, m.num AS num FROM members m JOIN points p ON p.k = m.k WHERE m.k = ? AND m.wallet IS NOT NULL', key).toArray()[0];
    if (!me) return null;
    const row = this.sql.exec(`SELECT COUNT(*) AS c FROM members m JOIN points p ON p.k = m.k
      WHERE m.wallet IS NOT NULL AND (p.v > ? OR (p.v = ? AND m.num < ?))`, me.v, me.v, me.num).toArray()[0];
    return row.c + 1;
  }
  async leaderboard() {
    return this.sql.exec(`SELECT m.x AS x, p.v AS points, m.num AS num FROM members m JOIN points p ON p.k = m.k
      WHERE m.wallet IS NOT NULL ORDER BY p.v DESC, m.num ASC LIMIT 25`).toArray();
  }
  sendOb(user) { send(user.ws, { t: 'ob', member: this.memberState(user.key), rank: this.rank(user.key) }); }
  obErr(user, field, text) { send(user.ws, { t: 'ob_err', field, text }); }

  obUser(user, raw) {
    const x = String(raw || '').trim().replace(/^@/, '');
    if (!X_USER_RE.test(x)) return this.obErr(user, 'x', 'Enter a valid X username (letters, numbers and _ only, up to 15).');
    const m = this.member(user.key);
    if (m && m.wallet) return this.sendOb(user); // tamamlandıktan sonra değiştirilemez
    const taken = this.sql.exec('SELECT k FROM members WHERE xl = ? AND k <> ?', x.toLowerCase(), user.key).toArray()[0];
    if (taken) return this.obErr(user, 'x', 'That X username is already registered.');
    this.sql.exec(`INSERT INTO members (k, x, xl, tasks, created) VALUES (?, ?, ?, 0, ?)
      ON CONFLICT(k) DO UPDATE SET x = excluded.x, xl = excluded.xl`, user.key, x, x.toLowerCase(), Date.now());
    this.sendOb(user);
  }

  obClaim(user, task) {
    const i = TASKS.indexOf(task);
    const m = this.member(user.key);
    if (i < 0 || !m) return;
    const bit = TASK_BITS[task];
    if (m.tasks & bit) return this.sendOb(user);
    // Sırayla: bu görevden önceki görevler bitmiş olmalı (siteye girmiş üyeler bonus görevi sırasız yapabilir)
    if (!m.wallet && !TASKS.slice(0, i).every((t) => m.tasks & TASK_BITS[t])) return this.obErr(user, task, 'Finish the previous task first.');
    const opened = this.sql.exec('SELECT ts FROM task_opened WHERE k = ? AND task = ?', user.key, task).toArray()[0]?.ts;
    if (!opened || Date.now() - opened < this.minTaskMs) return this.obErr(user, task, opened ? 'Almost there. Tap again in a few seconds.' : 'Tap the X button first, then come back and tap this again.');
    this.sql.exec('UPDATE members SET tasks = tasks | ? WHERE k = ?', bit, user.key);
    this.sql.exec('DELETE FROM task_opened WHERE k = ? AND task = ?', user.key, task);
    this.sql.exec('INSERT INTO points (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v', user.key, TASK_POINTS);
    send(user.ws, { t: 'points', total: this.getPoints(user.key), delta: TASK_POINTS, reason: 'task' });
    this.sendOb(user);
  }

  obWallet(user, raw) {
    const w = String(raw || '').trim();
    const m = this.member(user.key);
    if (!m) return;
    if (m.wallet) return this.sendOb(user);
    if ((m.tasks & ALL_TASKS) !== ALL_TASKS) return this.obErr(user, 'wallet', 'Finish the X tasks first.');
    if (!isSolanaAddress(w)) return this.obErr(user, 'wallet', "That doesn't look like a Solana wallet address.");
    if (this.sql.exec('SELECT 1 FROM members WHERE wallet = ?', w).toArray().length) return this.obErr(user, 'wallet', 'That wallet is already registered.');
    const num = this.sql.exec('SELECT COALESCE(MAX(num), 0) + 1 AS n FROM members').toArray()[0].n;
    this.sql.exec('UPDATE members SET wallet = ?, num = ?, joined = ? WHERE k = ?', w, num, Date.now(), user.key);
    this.sql.exec('DELETE FROM task_opened WHERE k = ?', user.key);
    this.sendOb(user);
  }

  // ---- bağlantılar ----
  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    let country = request.headers.get('X-Claudes-CC') || null;
    if (country === 'XX' || country === 'T1') country = null; // bilinmiyor / Tor
    const user = { ws: server, ip: request.headers.get('X-Claudes-IP') || '', country, clientId: null, key: null, lastPartner: null, matching: false };

    // Hata sessizce yutulmasın: kullanıcıya haber ver (ayrıntı loglanmaz, loglar kapalı)
    server.addEventListener('message', (e) => this.onMessage(user, e.data).catch(() => send(server, { t: 'error', text: 'Something went wrong. Please try again.' })));
    const close = () => this.onClose(user);
    server.addEventListener('close', close);
    server.addEventListener('error', close);
    return new Response(null, { status: 101, webSocket: client });
  }

  async onMessage(user, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    if (m.t === 'ping') return send(user.ws, { t: 'pong' }); // bağlantı canlı mı kontrolü

    if (m.t === 'hello') {
      if (user.clientId) return;
      user.clientId = typeof m.id === 'string' && /^[a-f0-9]{32}$/.test(m.id) ? m.id : randomId();
      user.key = await sha256(user.clientId);
      this.users.add(user);
      this.startOnlineTimer();
      const c = this.cfg;
      send(user.ws, { t: 'welcome', id: user.clientId, points: this.getPoints(user.key), country: user.country,
        online: this.users.size, chatPoints: c.chatPoints, bonusPoints: c.bonusPoints, bonusSeconds: c.bonusSeconds,
        member: this.memberState(user.key), rank: this.rank(user.key),
        x: { handle: this.xHandle, postId: this.xPostId, taskPoints: TASK_POINTS, minTaskMs: this.minTaskMs } });
      return;
    }
    if (!user.key) return;

    // erişim görevleri
    if (m.t === 'ob_user') return this.obUser(user, m.x);
    if (m.t === 'ob_open') {
      // ilk açılış zamanı korunur (tekrar açmak süreyi sıfırlamaz)
      if (TASKS.includes(m.task)) this.sql.exec('INSERT OR IGNORE INTO task_opened (k, task, ts) VALUES (?, ?, ?)', user.key, m.task, Date.now());
      return;
    }
    if (m.t === 'ob_claim') return this.obClaim(user, m.task);
    if (m.t === 'ob_wallet') return this.obWallet(user, m.wallet);
    if (m.t === 'rank') return send(user.ws, { t: 'rank', rank: this.rank(user.key) });

    if (m.t === 'find') { if (!this.isMember(user.key)) return send(user.ws, { t: 'gate' }); return this.find(user, m.profile); }
    if (m.t === 'cancel') { this.queue = this.queue.filter((u) => u !== user); return; }
  }

  onClose(user) {
    this.queue = this.queue.filter((u) => u !== user);
    this.users.delete(user);
    if (this.users.size === 0 && this.onlineTimer) { clearInterval(this.onlineTimer); this.onlineTimer = null; }
  }

  startOnlineTimer() {
    if (this.onlineTimer) return;
    this.onlineTimer = setInterval(() => {
      const n = this.users.size;
      for (const u of this.users) send(u.ws, { t: 'online', n });
    }, 5000);
  }

  canPair(a, b) {
    if (a === b || a.clientId === b.clientId) return false;            // aynı kişi iki sekmede
    if (this.cfg.blockSameIp && a.ip && a.ip === b.ip) return false;    // aynı ağdan puan kasma
    if (a.lastPartner === b.clientId && b.lastPartner === a.clientId && this.queue.length > 2) return false;
    return true;
  }

  // ---- eşleştirme ----
  // Kuyruğa girince en uygun kişi aranır. Çok iyi bir eşleşme (GOOD_MATCH) varsa hemen eşleşir;
  // yoksa WAIT_MS kadar daha iyisi beklenir, sonra kim varsa onunla eşleşir. Kimse sonsuza kadar beklemez.
  find(user, profile) {
    if (user.matching || this.queue.includes(user)) return;
    user.profile = cleanProfile(profile);
    user.queuedAt = Date.now();
    this.queue.push(user);
    send(user.ws, { t: 'searching' });
    this.tryMatch(user);
    this.ensureMatchTimer();
  }

  tryMatch(user) {
    if (!this.queue.includes(user)) return;
    let best = null, bestScore = -1;
    for (const u of this.queue) {
      if (u === user || !this.canPair(u, user)) continue;
      const sc = matchScore(u, user);
      if (sc > bestScore) { bestScore = sc; best = u; }
    }
    if (!best) return;
    const now = Date.now();
    if (bestScore >= GOOD_MATCH || now - user.queuedAt >= WAIT_MS || now - best.queuedAt >= WAIT_MS) {
      this.startMatch(best, user);
    }
  }

  ensureMatchTimer() {
    if (this.matchTimer) return;
    this.matchTimer = setInterval(() => {
      if (this.queue.length < 2) { clearInterval(this.matchTimer); this.matchTimer = null; return; }
      for (const u of [...this.queue]) this.tryMatch(u); // en uzun bekleyen önce
    }, 1000);
  }

  async startMatch(a, b) {
    // Önce kuyruktan çıkar (await sırasında başka biri kapmasın)
    this.queue = this.queue.filter((u) => u !== a && u !== b);
    a.matching = b.matching = true;
    a.lastPartner = b.clientId; b.lastPartner = a.clientId;

    const roomId = this.env.ROOM.newUniqueId();
    const ticketA = randomId(), ticketB = randomId();
    try {
      await this.env.ROOM.get(roomId).init({
        users: {
          [ticketA]: { side: 'a', key: a.key },
          [ticketB]: { side: 'b', key: b.key },
        },
      });
    } catch {
      a.matching = b.matching = false;
      for (const u of [a, b]) if (this.users.has(u)) { u.queuedAt = Date.now(); this.queue.push(u); send(u.ws, { t: 'searching' }); }
      this.ensureMatchTimer();
      return;
    }
    a.matching = b.matching = false;
    const room = roomId.toString();
    send(a.ws, { t: 'matched', room, ticket: ticketA, country: b.country, partner: publicProfile(b) });
    send(b.ws, { t: 'matched', room, ticket: ticketB, country: a.country, partner: publicProfile(a) });
  }
}

// =====================================================================
// Room: tek bir sohbet (iki kişi). WebSocket Hibernation ile boşta uyur.
// Durum ctx.storage'da, kişi bilgisi WebSocket eklerinde (attachment) tutulur.
// Sohbet bitince odanın tüm verisi silinir.
// =====================================================================
export class Room extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.cfg = config(env);
    this.rate = new Map(); // bellekte hız sınırı (uyuyunca sıfırlanır, sorun değil)
  }

  lobby() { return this.env.LOBBY.get(this.env.LOBBY.idFromName('global')); }

  async init(data) {
    await this.ctx.storage.put('s', { users: data.users, phase: 'waiting', msgs: { a: 0, b: 0 }, chatAwarded: false, bonusDone: false });
    await this.ctx.storage.setAlarm(Date.now() + JOIN_TIMEOUT_MS);
    return true;
  }

  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  joined() {
    return this.ctx.getWebSockets().filter((ws) => ws.deserializeAttachment()?.side);
  }
  other(ws) {
    const me = ws.deserializeAttachment()?.side;
    return this.joined().find((w) => w !== ws && w.deserializeAttachment().side !== me);
  }

  async webSocketMessage(ws, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const s = await this.ctx.storage.get('s');
    if (!s) { send(ws, { t: 'partner_left', reason: 'ended' }); try { ws.close(1000, 'ended'); } catch {} return; }
    const me = ws.deserializeAttachment();

    if (m.t === 'join') {
      if (me?.side) return;
      const u = typeof m.ticket === 'string' ? s.users[m.ticket] : null;
      if (!u || this.joined().some((w) => w.deserializeAttachment().side === u.side)) {
        send(ws, { t: 'partner_left', reason: 'ended' }); try { ws.close(1008, 'bad ticket'); } catch {}
        return;
      }
      ws.serializeAttachment({ side: u.side, key: u.key });
      if (this.joined().length === 2 && s.phase === 'waiting') {
        s.phase = 'live';
        await this.ctx.storage.put('s', s);
        await this.ctx.storage.setAlarm(Date.now() + this.cfg.bonusSeconds * 1000);
        for (const w of this.joined()) send(w, { t: 'ready', bonusSeconds: this.cfg.bonusSeconds, bonusPoints: this.cfg.bonusPoints });
      }
      return;
    }
    if (!me?.side || s.phase !== 'live') return;

    if (m.t === 'typing') { const o = this.other(ws); if (o) send(o, { t: 'typing' }); return; }

    if (m.t === 'leave') return this.end(ws, 'skip');

    // İletişim takası: iki taraf da "Connect" derse iletişim bilgileri karşılıklı gösterilir.
    // Bilgi sadece bu bağlantının ekinde (bellekte) durur; sohbet bitince silinir.
    if (m.t === 'connect') {
      const contact = cleanText(m.contact, 80);
      if (!contact || me.contact) return;
      ws.serializeAttachment({ ...me, contact });
      const o = this.other(ws);
      if (!o) return;
      const theirs = o.deserializeAttachment().contact;
      if (theirs) { send(ws, { t: 'connected', contact: theirs }); send(o, { t: 'connected', contact }); }
      else send(o, { t: 'connect_req' });
      return;
    }

    if (m.t === 'msg') {
      if (typeof m.text !== 'string') return;
      const now = Date.now();
      const r = (this.rate.get(ws) || []).filter((t) => now - t < 3000);
      if (r.length >= 8) return send(ws, { t: 'error', text: 'Too fast — slow down a bit.' });
      r.push(now); this.rate.set(ws, r);
      const text = m.text.trim().slice(0, MAX_MSG_LEN).replace(URL_RE, '[link removed]');
      if (!text) return;
      const o = this.other(ws);
      if (o) send(o, { t: 'msg', text });

      // Sayaç sadece ilk mesajlara kadar güncellenir; sonrasında depolamaya yazmaya gerek yok.
      if (!s.chatAwarded) {
        s.msgs[me.side]++;
        const award = s.msgs.a > 0 && s.msgs.b > 0;
        if (award) s.chatAwarded = true;
        await this.ctx.storage.put('s', s);
        // +5: iki taraf da en az bir mesaj yazınca (boş skip'lerle puan kasılmasın)
        if (award) await this.award(this.cfg.chatPoints, 'chat');
      }
    }
  }

  async award(delta, reason) {
    const lobby = this.lobby();
    for (const w of this.joined()) {
      const { key } = w.deserializeAttachment();
      try {
        const total = await lobby.addPoints(key, delta);
        if (total !== null) send(w, { t: 'points', total, delta, reason });
      } catch { /* puan yazılamadı; sohbet devam eder */ }
    }
  }

  async alarm() {
    const s = await this.ctx.storage.get('s');
    if (!s) return;
    if (s.phase === 'waiting') {
      // karşı taraf hiç bağlanmadı
      for (const w of this.ctx.getWebSockets()) { send(w, { t: 'partner_left', reason: 'disconnect' }); try { w.close(1000, 'timeout'); } catch {} }
      await this.ctx.storage.deleteAll();
      return;
    }
    if (s.phase === 'live' && !s.bonusDone) {
      if (this.joined().length < 2) return;
      if (!s.chatAwarded) { for (const w of this.joined()) send(w, { t: 'bonus_missed' }); return; }
      s.bonusDone = true;
      await this.ctx.storage.put('s', s);
      await this.award(this.cfg.bonusPoints, 'bonus');
    }
  }

  async end(ws, reason) {
    const o = this.other(ws);
    if (o) { send(o, { t: 'partner_left', reason }); try { o.close(1000, 'ended'); } catch {} }
    try { ws.close(1000, 'left'); } catch {}
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll(); // sohbet bitti: odada hiçbir veri kalmaz
  }

  async webSocketClose(ws) {
    const s = await this.ctx.storage.get('s');
    if (s && ws.deserializeAttachment()?.side) await this.end(ws, 'disconnect');
    else { try { ws.close(1000); } catch {} }
  }
  async webSocketError(ws) { await this.webSocketClose(ws); }
}
