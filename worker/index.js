// Strangr — Cloudflare Workers sürümü
// Statik dosyalar (public/) Workers Assets ile, sohbet ve puanlar tek bir Durable Object ile çalışır.
import { DurableObject } from 'cloudflare:workers';

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (request.headers.get('Upgrade') !== 'websocket') return new Response('Expected WebSocket', { status: 426 });
      // Ülke ve IP sadece bellekte kullanılır (bayrak + aynı ağdan puan kasmayı önleme), hiçbir yere yazılmaz.
      // URL yerine başlıkla aktarılır ki hiçbir log'a düşmesin.
      const headers = new Headers(request.headers);
      headers.set('X-Strangr-CC', request.cf?.country || '');
      headers.set('X-Strangr-IP', request.headers.get('CF-Connecting-IP') || '');
      const stub = env.LOBBY.get(env.LOBBY.idFromName('global'));
      return stub.fetch(new Request(url.origin + '/ws', { headers }));
    }
    return env.ASSETS.fetch(request);
  },
};

const URL_RE = /\b((https?:\/\/|www\.)\S+|\S+\.(com|net|org|io|xyz|gg|me|app|dev|ru|tk|link|click)(\/\S*)?)\b/gi;
const MAX_MSG_LEN = 500;

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function randomId() {
  return [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export class Lobby extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS points (k TEXT PRIMARY KEY, v INTEGER NOT NULL)');
    this.cfg = {
      chatPoints: Number(env.CHAT_POINTS) || 5,
      bonusPoints: Number(env.BONUS_POINTS) || 20,
      bonusSeconds: Number(env.BONUS_SECONDS) || 180,
      blockSameIp: String(env.BLOCK_SAME_IP ?? 'true') === 'true',
    };
    this.users = new Set();
    this.queue = [];
    this.onlineTimer = null;
  }

  getPoints(key) {
    const row = this.sql.exec('SELECT v FROM points WHERE k = ?', key).toArray()[0];
    return row ? row.v : 0;
  }
  addPoints(user, delta, reason) {
    this.sql.exec('INSERT INTO points (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = v + excluded.v', user.key, delta);
    this.send(user, { t: 'points', total: this.getPoints(user.key), delta, reason });
  }

  send(user, obj) {
    try { user.ws.send(JSON.stringify(obj)); } catch { /* bağlantı kapanmış */ }
  }

  async fetch(request) {
    const [client, server] = Object.values(new WebSocketPair());
    server.accept();
    const user = {
      ws: server, ip: request.headers.get('X-Strangr-IP') || '', country: request.headers.get('X-Strangr-CC') || null,
      clientId: null, key: null, pair: null, lastPartner: null, rate: [],
    };
    if (user.country === 'XX' || user.country === 'T1') user.country = null; // bilinmiyor / Tor

    server.addEventListener('message', (e) => this.onMessage(user, e.data).catch(() => {}));
    const close = () => this.onClose(user);
    server.addEventListener('close', close);
    server.addEventListener('error', close);
    return new Response(null, { status: 101, webSocket: client });
  }

  async onMessage(user, raw) {
    let m; try { m = JSON.parse(raw); } catch { return; }

    if (m.t === 'hello') {
      if (user.clientId) return;
      user.clientId = typeof m.id === 'string' && /^[a-f0-9]{32}$/.test(m.id) ? m.id : randomId();
      user.key = await sha256(user.clientId);
      this.users.add(user);
      this.startOnlineTimer();
      const c = this.cfg;
      this.send(user, { t: 'welcome', id: user.clientId, points: this.getPoints(user.key), country: user.country,
        online: this.users.size, chatPoints: c.chatPoints, bonusPoints: c.bonusPoints, bonusSeconds: c.bonusSeconds });
      return;
    }
    if (!user.key) return;

    if (m.t === 'find') return this.enqueue(user);

    if (m.t === 'skip') {
      this.queue = this.queue.filter((u) => u !== user);
      this.endPair(user, 'skip');
      if (m.next) this.enqueue(user);
      return;
    }

    if (m.t === 'typing') { const p = this.partnerOf(user); if (p) this.send(p, { t: 'typing' }); return; }

    if (m.t === 'msg') {
      const p = this.partnerOf(user);
      if (!p || typeof m.text !== 'string') return;
      const now = Date.now();
      user.rate = user.rate.filter((t) => now - t < 3000);
      if (user.rate.length >= 8) return this.send(user, { t: 'error', text: 'Too fast — slow down a bit.' });
      user.rate.push(now);
      const text = m.text.trim().slice(0, MAX_MSG_LEN).replace(URL_RE, '[link removed]');
      if (!text) return;
      this.send(p, { t: 'msg', text });
      const pair = user.pair;
      pair.msgs.set(user, pair.msgs.get(user) + 1);
      // +5: iki taraf da en az bir mesaj yazınca
      if (!pair.chatAwarded && pair.msgs.get(pair.a) > 0 && pair.msgs.get(pair.b) > 0) {
        pair.chatAwarded = true;
        this.addPoints(pair.a, this.cfg.chatPoints, 'chat');
        this.addPoints(pair.b, this.cfg.chatPoints, 'chat');
      }
    }
  }

  onClose(user) {
    this.queue = this.queue.filter((u) => u !== user);
    this.endPair(user, 'disconnect');
    this.users.delete(user);
    if (this.users.size === 0 && this.onlineTimer) { clearInterval(this.onlineTimer); this.onlineTimer = null; }
  }

  startOnlineTimer() {
    if (this.onlineTimer) return;
    this.onlineTimer = setInterval(() => {
      for (const u of this.users) this.send(u, { t: 'online', n: this.users.size });
    }, 5000);
  }

  canPair(a, b) {
    if (a === b || a.clientId === b.clientId) return false;
    if (this.cfg.blockSameIp && a.ip && a.ip === b.ip) return false;
    if (a.lastPartner === b.clientId && b.lastPartner === a.clientId && this.queue.length > 2) return false;
    return true;
  }

  enqueue(user) {
    if (user.pair || this.queue.includes(user)) return;
    const partner = this.queue.find((u) => this.canPair(u, user));
    if (partner) {
      this.queue = this.queue.filter((u) => u !== partner);
      this.startPair(partner, user);
    } else {
      this.queue.push(user);
      this.send(user, { t: 'searching' });
    }
  }

  startPair(a, b) {
    const c = this.cfg;
    const pair = { a, b, msgs: new Map([[a, 0], [b, 0]]), chatAwarded: false };
    a.pair = pair; b.pair = pair;
    a.lastPartner = b.clientId; b.lastPartner = a.clientId;
    const info = { bonusSeconds: c.bonusSeconds, chatPoints: c.chatPoints, bonusPoints: c.bonusPoints };
    this.send(a, { t: 'matched', country: b.country, ...info });
    this.send(b, { t: 'matched', country: a.country, ...info });
    pair.bonusTimer = setTimeout(() => {
      if (a.pair !== pair || b.pair !== pair) return;
      if (!pair.chatAwarded) { this.send(a, { t: 'bonus_missed' }); this.send(b, { t: 'bonus_missed' }); return; }
      this.addPoints(a, c.bonusPoints, 'bonus');
      this.addPoints(b, c.bonusPoints, 'bonus');
    }, c.bonusSeconds * 1000);
  }

  endPair(user, reason) {
    const pair = user.pair;
    if (!pair) return;
    clearTimeout(pair.bonusTimer);
    const other = pair.a === user ? pair.b : pair.a;
    pair.a.pair = null; pair.b.pair = null;
    this.send(other, { t: 'partner_left', reason });
  }

  partnerOf(user) {
    return user.pair ? (user.pair.a === user ? user.pair.b : user.pair.a) : null;
  }
}
