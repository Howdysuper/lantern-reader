// The account server. It runs on Cloudflare Pages next to the app.
// D1 (env.DB) holds accounts and small items. KV (env.FILES) holds audio.
//
// It never sees a password or a book. Each device turns the password into two keys.
// One proves who you are and comes here. The other unlocks your data and never leaves.
const MAX_USERS = 5, MAX_BYTES = 200e6, MAX_INLINE = 1.8e6, MAX_FILE = 24e6;
const TRIES = 8, WINDOW = 15 * 60000, MONTH = 30 * 86400000, YEAR = 400 * 86400;

const reply = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers } });
class Stop extends Error { constructor(status, message) { super(message); this.status = status; } }
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const random = (n = 32) => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async (s) => hex(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)));
const same = (a, b) => { let d = a.length ^ b.length; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i % b.length); return d === 0; };
const cookie = (value, age = YEAR) => ({ 'Set-Cookie': `__Host-lantern=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${age}` });
const NAME = /^[a-z0-9][a-z0-9._-]{2,29}$/, KEY = /^[0-9a-f]{64}$/, WRAPPED = /^[A-Za-z0-9+/=]{40,200}$/;
const ID = /^(set|(book|pos):[\w-]{8,40}|blk:[\w-]{8,40}:\d{1,6}|aud:[\w-]{8,40}:\d{1,7}:[0-9a-f]{16})$/;

async function body(req) {
  const text = await req.text();
  if (text.length > 4000) throw new Stop(413, 'Too large.');
  try { return JSON.parse(text); } catch { throw new Stop(400, 'Bad request.'); }
}
/** Slows down password guessing. */
async function limit(db, who, most) {
  const now = Date.now(), t = await db.prepare('SELECT n, until FROM tries WHERE who = ?').bind(who).first();
  if (t && t.until > now && t.n >= most) throw new Stop(429, 'Too many tries. Wait 15 minutes, then try again.');
  const fresh = !t || t.until <= now;
  await db.prepare('INSERT INTO tries (who, n, until) VALUES (?1, 1, ?2) ON CONFLICT (who) DO UPDATE SET n = ?3, until = ?4')
    .bind(who, now + WINDOW, fresh ? 1 : t.n + 1, fresh ? now + WINDOW : t.until).run();
}
const forgive = (db, who) => db.prepare('DELETE FROM tries WHERE who = ? OR until < ?').bind(who, Date.now()).run();

async function session(db, user) {
  const token = random();
  await db.prepare('INSERT INTO sessions (token, user, made) VALUES (?, ?, ?)').bind(await sha(token), user, Date.now()).run();
  return cookie(token);
}
async function check(db, user, auth) {
  if (!KEY.test(auth ?? '')) throw new Stop(400, 'Bad request.');
  await limit(db, 'id:' + user.id, TRIES);
  if (!same(await sha(user.salt + auth), user.hash)) throw new Stop(403, 'That password isn’t right.');
  await forgive(db, 'id:' + user.id);
}
async function dropFiles(env, rows) { for (const r of rows) if (r.file) await env.FILES.delete(r.file); }

const open = {
  async 'POST signup'({ req, db, ip }) {
    const { name, auth, wrapped } = await body(req);
    if (!NAME.test(name ?? '')) throw new Stop(400, 'Use 3 to 30 letters, numbers, dots or dashes for the name.');
    if (!KEY.test(auth ?? '') || !WRAPPED.test(wrapped ?? '')) throw new Stop(400, 'Bad request.');
    await limit(db, 'new:' + ip, 10);
    if (await db.prepare('SELECT 1 FROM users WHERE name = ?').bind(name).first()) throw new Stop(409, 'That name is taken.');
    const salt = random(16);
    const made = await db.prepare('INSERT INTO users (name, salt, hash, wrapped, made) SELECT ?1, ?2, ?3, ?4, ?5 WHERE (SELECT COUNT(*) FROM users) < ?6 RETURNING id')
      .bind(name, salt, await sha(salt + auth), wrapped, Date.now(), MAX_USERS).first();
    if (!made) throw new Stop(403, 'This app isn’t taking new accounts.');
    return reply({ name }, 201, await session(db, made.id));
  },
  async 'POST login'({ req, db, ip }) {
    const { name, auth } = await body(req);
    await limit(db, 'ip:' + ip, TRIES * 3);
    const user = await db.prepare('SELECT * FROM users WHERE name = ?').bind(String(name ?? '')).first();
    if (!user) throw new Stop(403, 'That name or password isn’t right.');
    await check(db, user, auth).catch((e) => { throw e.status === 403 ? new Stop(403, 'That name or password isn’t right.') : e; });
    return reply({ name: user.name, wrapped: user.wrapped }, 200, await session(db, user.id));
  },
};

const signedIn = {
  async 'POST logout'({ db, token }) { await db.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run(); return reply({}, 200, cookie('', 0)); },
  /** Changing the password signs every other device out. */
  async 'POST password'({ req, db, user }) {
    const { auth, next, wrapped } = await body(req);
    await check(db, user, auth);
    if (!KEY.test(next ?? '') || !WRAPPED.test(wrapped ?? '')) throw new Stop(400, 'Bad request.');
    const salt = random(16);
    await db.batch([
      db.prepare('UPDATE users SET salt = ?, hash = ?, wrapped = ? WHERE id = ?').bind(salt, await sha(salt + next), wrapped, user.id),
      db.prepare('DELETE FROM sessions WHERE user = ?').bind(user.id),
    ]);
    return reply({}, 200, await session(db, user.id));
  },
  async 'POST delete'({ req, db, env, user }) {
    await check(db, user, (await body(req)).auth);
    await dropFiles(env, (await db.prepare('SELECT file FROM items WHERE user = ? AND file IS NOT NULL').bind(user.id).all()).results);
    await db.batch([
      db.prepare('DELETE FROM items WHERE user = ?').bind(user.id),
      db.prepare('DELETE FROM sessions WHERE user = ?').bind(user.id),
      db.prepare('DELETE FROM users WHERE id = ?').bind(user.id),
    ]);
    return reply({}, 200, cookie('', 0));
  },
  /** Everything that changed after a point. Small items come with it. Audio is listed separately. */
  async 'GET changes'({ url, db, user }) {
    const { results } = await db.prepare("SELECT id, rev, gone, CASE WHEN size < 20000 THEN body END AS body FROM items WHERE user = ? AND rev > ? AND id NOT LIKE 'aud:%' ORDER BY rev LIMIT 200")
      .bind(user.id, Number(url.searchParams.get('since')) || 0).all();
    return reply({ items: results, more: results.length === 200 });
  },
  async 'GET audio'({ url, db, user }) {
    const book = url.searchParams.get('book') ?? '';
    if (!/^[\w-]{8,40}$/.test(book)) throw new Stop(400, 'Bad request.');
    const { results } = await db.prepare('SELECT id FROM items WHERE user = ? AND id >= ? AND id < ?').bind(user.id, `aud:${book}:`, `aud:${book};`).all();
    return reply({ ids: results.map((r) => r.id) });
  },
};

/** One item: read, save or delete. */
async function item({ req, db, env, user, id, url }) {
  if (!ID.test(id)) throw new Stop(400, 'Bad request.');
  const audio = id.startsWith('aud:');
  const find = () => db.prepare('SELECT rev, size, gone, body, file FROM items WHERE user = ? AND id = ?').bind(user.id, id).first();

  if (req.method === 'GET') {
    const it = await find();
    if (!it || it.gone) throw new Stop(404, 'Not found.');
    const data = it.file ? await env.FILES.get(it.file, 'stream') : it.body;
    if (data === null) throw new Stop(404, 'Not ready yet.');            // KV can take a minute to show a new file
    return new Response(data, { headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' } });
  }

  if (req.method === 'DELETE') {
    if (audio) {
      const it = await find();
      if (it) await dropFiles(env, [it]);
      await db.prepare('DELETE FROM items WHERE user = ? AND id = ?').bind(user.id, id).run();
      return reply({});
    }
    if (!id.startsWith('book:')) throw new Stop(400, 'Bad request.');
    const book = id.slice(5);
    await dropFiles(env, (await db.prepare("SELECT file FROM items WHERE user = ? AND id LIKE 'aud:' || ? || ':%'").bind(user.id, book).all()).results);
    // The book leaves a marker behind, so other devices know to remove it.
    await db.batch([
      db.prepare("DELETE FROM items WHERE user = ?1 AND (id = 'pos:' || ?2 OR id LIKE 'blk:' || ?2 || ':%' OR id LIKE 'aud:' || ?2 || ':%')").bind(user.id, book),
      db.prepare('UPDATE users SET rev = rev + 1 WHERE id = ?').bind(user.id),
      db.prepare('INSERT INTO items (user, id, rev, size, gone) VALUES (?1, ?2, (SELECT rev FROM users WHERE id = ?1), 0, 1) ON CONFLICT (user, id) DO UPDATE SET rev = excluded.rev, size = 0, gone = 1, body = NULL, file = NULL').bind(user.id, id),
    ]);
    return reply({});
  }

  if (req.method !== 'PUT') throw new Stop(405, 'Bad request.');
  const base = Number(url.searchParams.get('base')) || 0, old = await find();
  if ((old?.rev ?? 0) !== base) throw new Stop(409, 'Changed on another device.');
  const book = /^(?:pos|blk|aud):([^:]+)/.exec(id)?.[1];
  if (book && await db.prepare('SELECT 1 FROM items WHERE user = ? AND id = ? AND gone = 1').bind(user.id, 'book:' + book).first()) throw new Stop(410, 'That book was deleted.');
  const length = Number(req.headers.get('Content-Length'));
  if (!(length > 0) || length > (audio ? MAX_FILE : MAX_INLINE)) throw new Stop(413, 'Too large.');
  const used = (await db.prepare('SELECT COALESCE(SUM(size), 0) AS n FROM items WHERE user = ?').bind(user.id).first()).n;
  if (used - (old?.size ?? 0) + length > MAX_BYTES) throw new Stop(507, 'Your account is full.');

  let text = null, file = null, size;
  if (audio) {
    const data = await req.arrayBuffer();
    size = data.byteLength; file = `${user.id}/${random(16)}`;
    if (size > MAX_FILE) throw new Stop(413, 'Too large.');
    await env.FILES.put(file, data);
  } else {
    text = await req.text(); size = text.length;
    if (size > MAX_INLINE || !/^[A-Za-z0-9+/=]+$/.test(text)) throw new Stop(400, 'Bad request.');
  }
  const out = await db.batch([
    db.prepare('UPDATE users SET rev = rev + 1 WHERE id = ?').bind(user.id),
    db.prepare(`INSERT INTO items (user, id, rev, size, body, file) VALUES (?1, ?2, (SELECT rev FROM users WHERE id = ?1), ?3, ?4, ?5)
      ON CONFLICT (user, id) DO UPDATE SET rev = excluded.rev, size = excluded.size, gone = 0, body = excluded.body, file = excluded.file WHERE items.rev = ?6 RETURNING rev`).bind(user.id, id, size, text, file, base),
  ]);
  const saved = out[1].results?.[0];
  if (!saved) { if (file) await env.FILES.delete(file); throw new Stop(409, 'Changed on another device.'); }
  if (old?.file) await env.FILES.delete(old.file);
  return reply({ rev: saved.rev });
}

export async function onRequest({ request: req, env }) {
  try {
    const url = new URL(req.url), path = decodeURIComponent(url.pathname.slice('/api/'.length)), db = env.DB;
    if (!db) throw new Stop(503, 'Accounts aren’t set up here.');
    // Only this app's own pages can change anything.
    if (req.method !== 'GET' && req.headers.get('Origin') !== url.origin) throw new Stop(403, 'Bad request.');
    const c = { req, env, db, url, ip: await sha('lantern' + (req.headers.get('CF-Connecting-IP') ?? '')) };
    const go = open[`${req.method} ${path}`];
    if (go) return await go(c);

    const raw = /(?:^|;\s*)__Host-lantern=([0-9a-f]{64})/.exec(req.headers.get('Cookie') ?? '')?.[1];
    c.token = raw && await sha(raw);
    c.user = c.token && await db.prepare('SELECT u.*, s.made AS since FROM sessions s JOIN users u ON u.id = s.user WHERE s.token = ?').bind(c.token).first();
    if (!c.user) throw new Stop(401, 'Sign in again.');
    const act = path.startsWith('item/') ? item : signedIn[`${req.method} ${path}`];
    if (!act) throw new Stop(404, 'Not found.');
    const res = await act({ ...c, id: path.slice(5) });
    // Browsers keep a sign-in for 400 days at most, so it is renewed while it is being used.
    if (Date.now() - c.user.since > MONTH && !res.headers.has('Set-Cookie')) {
      await db.prepare('UPDATE sessions SET made = ? WHERE token = ?').bind(Date.now(), c.token).run();
      res.headers.append('Set-Cookie', cookie(raw)['Set-Cookie']);
    }
    return res;
  } catch (e) {
    if (e instanceof Stop) return reply({ error: e.message }, e.status);
    console.error(e?.stack ?? e);
    return reply({ error: 'The server had a problem. Try again soon.' }, 500);
  }
}
