import { DurableObject } from 'cloudflare:workers';

// Görev sırası. Kullanıcı adı ilk adım, sonra X görevleri.
const TASKS = ['follow', 'notify', 'like', 'rt', 'reply'];
const KEY_RE = /^[0-9a-f]{32}$/;
const X_RE = /^[A-Za-z0-9_]{1,15}$/;

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });

export default {
  async fetch(request, env) {
    // Yönlendirme modu: herkesi forma gönder (veritabanına hiç dokunmaz)
    if (/^https:\/\//.test(env.REDIRECT_URL || '')) {
      return new Response(null, { status: 302, headers: { location: env.REDIRECT_URL, 'cache-control': 'no-store' } });
    }
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    const stub = env.CARDS.get(env.CARDS.idFromName('main'));
    try {
      if (url.pathname === '/api/state' && request.method === 'GET') {
        return json(await stub.state(url.searchParams.get('k') || ''));
      }
      if (request.method !== 'POST') return json({ error: 'Not found' }, 404);
      const body = await request.json().catch(() => ({}));
      const ip = request.headers.get('cf-connecting-ip') || '';

      if (url.pathname === '/api/start') {
        if (!(await verifyTurnstile(env, body.token, ip))) {
          return json({ error: 'Verification failed. Please try again.', code: 'turnstile' }, 400);
        }
        return reply(await stub.start(body.k, body.x, ip));
      }
      if (url.pathname === '/api/open') return reply(await stub.open(body.k, body.task));
      if (url.pathname === '/api/claim') return reply(await stub.claim(body.k, body.task));
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      const detail = String((e && (e.message || e)) || 'unknown').slice(0, 200);
      if (/Exceeded allowed|free tier/i.test(detail)) {
        return json({ error: 'We\u2019re getting a lot of visitors right now. Please try again in a little while.', detail }, 503);
      }
      return json({ error: 'Something went wrong. Please try again.', detail }, 500);
    }
  },
};

// DO kullanıcıya gösterilecek hataları { error } olarak döndürür
const reply = (r) => json(r, r && r.error ? 400 : 200);

async function verifyTurnstile(env, token, ip) {
  if (!env.TURNSTILE_SECRET) return true; // yerel geliştirme
  if (!token || typeof token !== 'string') return false;
  try {
    const body = new FormData();
    body.append('secret', env.TURNSTILE_SECRET);
    body.append('response', token);
    if (ip) body.append('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
    const data = await res.json();
    return data.success === true;
  } catch {
    return false;
  }
}

function userError(message) {
  const e = new Error(message);
  e.userMessage = message;
  return e;
}

// Kullanıcı hatalarını RPC'de kaybolmasın diye değer olarak döndür
function safe(fn) {
  try { return fn(); } catch (e) { if (e && e.userMessage) return { error: e.userMessage }; throw e; }
}

// =====================================================================
// Cards: üyeler, görevler ve kart numaraları (tek global veritabanı)
// =====================================================================
export class Cards extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.minTaskMs = Number.isFinite(Number(env.MIN_TASK_MS)) ? Number(env.MIN_TASK_MS) : 4000;
    this.cfg = {
      handle: X_RE.test(env.X_HANDLE || '') ? env.X_HANDLE : 'claudesdev',
      postId: /^[0-9]{5,25}$/.test(env.X_POST_ID || '') ? env.X_POST_ID : '',
      minTaskMs: this.minTaskMs,
      tasks: TASKS,
    };
    this.recent = new Map(); // ip -> [zaman damgaları], sadece bellekte
    this.opened = new Map(); // "k:task" -> görevin açıldığı an, sadece bellekte (veritabanına yazmamak için)
    this.cnt = null;         // alınan kart sayısı, bellekte tutulur
    this.sql.exec(`CREATE TABLE IF NOT EXISTS members (
      k TEXT PRIMARY KEY, x TEXT NOT NULL, xl TEXT NOT NULL UNIQUE, tasks TEXT NOT NULL DEFAULT '',
      num INTEGER UNIQUE, created INTEGER NOT NULL, joined INTEGER)`);
    this.sql.exec('DROP TABLE IF EXISTS opened');
  }

  // Numaralar 1'den sırayla verildiği için kart sayısı = en büyük numara.
  // MAX(num) index'ten tek satır okur; sonuç bellekte tutulur.
  count() {
    if (this.cnt === null) this.cnt = this.sql.exec('SELECT COALESCE(MAX(num), 0) AS n FROM members').one().n;
    return this.cnt;
  }

  row(k) {
    return this.sql.exec('SELECT * FROM members WHERE k = ?', k).toArray()[0] || null;
  }

  view(r) {
    if (!r) return null;
    const tasks = r.tasks ? r.tasks.split(',') : [];
    return { x: r.x, tasks, num: r.num ?? null, joined: r.joined ?? null };
  }

  state(k) {
    const me = KEY_RE.test(k) ? this.view(this.row(k)) : null;
    return { cfg: this.cfg, me, count: this.count() };
  }

  limit(ip) {
    if (!ip) return;
    const now = Date.now();
    const list = (this.recent.get(ip) || []).filter((t) => now - t < 10 * 60 * 1000);
    if (list.length >= 8) throw userError('Too many attempts. Please wait a few minutes.');
    list.push(now);
    this.recent.set(ip, list);
    if (this.recent.size > 5000) this.recent.clear();
  }

  start(k, x, ip) { return safe(() => this._start(k, x, ip)); }

  _start(k, x, ip) {
    if (!KEY_RE.test(k || '')) throw userError('Please refresh the page and try again.');
    x = String(x || '').trim().replace(/^@/, '').replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').split(/[/?#]/)[0];
    if (!X_RE.test(x)) throw userError('Enter a valid X username (letters, numbers, _ , max 15).');
    const xl = x.toLowerCase();
    const mine = this.row(k);
    if (mine && mine.num != null) return this.state(k); // kart alındıysa kullanıcı adı değişmez
    const taken = this.sql.exec('SELECT k FROM members WHERE xl = ?', xl).toArray()[0];
    if (taken && taken.k !== k) throw userError('This X username is already used for a card.');
    this.limit(ip);
    if (mine) this.sql.exec('UPDATE members SET x = ?, xl = ? WHERE k = ?', x, xl, k);
    else this.sql.exec('INSERT INTO members (k, x, xl, created) VALUES (?, ?, ?, ?)', k, x, xl, Date.now());
    return this.state(k);
  }

  open(k, task) {
    if (!KEY_RE.test(k || '') || !TASKS.includes(task)) return { ok: false };
    const key = k + ':' + task;
    if (!this.opened.has(key)) this.opened.set(key, Date.now());
    if (this.opened.size > 50000) this.opened.clear();
    return { ok: true };
  }

  claim(k, task) { return safe(() => this._claim(k, task)); }

  _claim(k, task) {
    if (!KEY_RE.test(k || '')) throw userError('Please refresh the page and try again.');
    const r = this.row(k);
    if (!r) throw userError('Start with your X username first.');
    if (!TASKS.includes(task)) throw userError('Unknown task.');
    const done = r.tasks ? r.tasks.split(',') : [];
    if (!done.includes(task)) {
      const next = TASKS.find((t) => !done.includes(t));
      if (task !== next) throw userError('Please complete the tasks in order.');
      const ts = this.opened.get(k + ':' + task);
      if (!ts) throw userError('Open the task on X first.');
      if (Date.now() - ts < this.minTaskMs) throw userError('Finish the task on X, then tap Done.');
      done.push(task);
      this.sql.exec('UPDATE members SET tasks = ? WHERE k = ?', done.join(','), k);
      this.opened.delete(k + ':' + task);
    }
    if (TASKS.every((t) => done.includes(t)) && r.num == null) {
      const n = this.sql.exec('SELECT COALESCE(MAX(num), 0) + 1 AS n FROM members').one().n;
      this.sql.exec('UPDATE members SET num = ?, joined = ? WHERE k = ?', n, Date.now(), k);
      this.cnt = n;
    }
    return this.state(k);
  }
}

// Eski sitenin sınıfları: verileri silinmesin diye boş olarak duruyorlar.
export class Lobby extends DurableObject {}
export class Room extends DurableObject {}
