// Keeps books, place, settings and prepared audio the same on every device that is
// signed in to the same account. Signed out, nothing here contacts the server.
//
// Everything is encrypted before it leaves the device, with a key the server never gets.
// Each item is stored under an id:
//   set              voice and reading settings
//   book:<id>        a book's title
//   blk:<id>:<k>     50 of its chapters
//   pos:<id>         the place in it
//   aud:<id>:<n>:<x> the audio of chapter n, where x stands for its voice and text
import * as store from './store.js';

const enc = new TextEncoder(), dec = new TextDecoder();
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
export const digest = async (text) => hex(await crypto.subtle.digest('SHA-256', enc.encode(text)));
function to64(bytes) { let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return btoa(s); }
const from64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

/** Turns a name and password into the key that signs in and the key that unlocks the data. */
async function derive(name, password) {
  const base = await crypto.subtle.importKey('raw', enc.encode(password.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  const salt = await crypto.subtle.digest('SHA-256', enc.encode('lantern-reader|' + name));
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 600000 }, base, 512);
  return { auth: hex(bits.slice(0, 32)), lock: await crypto.subtle.importKey('raw', bits.slice(32), 'AES-GCM', false, ['encrypt', 'decrypt']) };
}
/** Encrypts bytes. The label is checked when they are opened, so items can't be swapped around. */
async function seal(key, bytes, label) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const body = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(label) }, key, bytes));
  const out = new Uint8Array(12 + body.length); out.set(iv); out.set(body, 12);
  return out;
}
const unseal = async (key, bytes, label) => new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(0, 12), additionalData: enc.encode(label) }, key, bytes.subarray(12)));
const sealJson = async (key, value, label) => to64(await seal(key, await pipe(enc.encode(JSON.stringify(value)), new CompressionStream('gzip')), label));
const openJson = async (key, text, label) => JSON.parse(dec.decode(await pipe(await unseal(key, from64(text), label), new DecompressionStream('gzip'))));
const dataKey = (raw) => crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);

class ApiError extends Error { constructor(status, message) { super(message); this.status = status; } }
async function api(method, path, body) {
  let res;
  // A request that hangs would hold up everything after it.
  try { res = await fetch('/api/' + path, { method, body, credentials: 'same-origin', signal: AbortSignal.timeout(90000) }); } catch { throw new ApiError(0, 'You’re offline.'); }
  if (!res.ok) throw new ApiError(res.status, (await res.json().catch(() => ({}))).error || 'The server didn’t answer. Try again soon.');
  return res;
}
const send = async (path, data) => (await api('POST', path, JSON.stringify(data))).json();
const item = (id) => 'item/' + encodeURIComponent(id);

/** Joins a chapter's clips into one file, with their names at the front. */
export function packClips(keys, clips) {
  const head = enc.encode(JSON.stringify(keys.map((k, i) => [k, clips[i].length])));
  const out = new Uint8Array(4 + head.length + clips.reduce((a, c) => a + c.length, 0));
  new DataView(out.buffer).setUint32(0, head.length); out.set(head, 4);
  let p = 4 + head.length;
  for (const c of clips) { out.set(c, p); p += c.length; }
  return out;
}
export function unpackClips(bytes) {
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  let p = 4 + n;
  return JSON.parse(dec.decode(bytes.subarray(4, p))).map(([k, size]) => { const c = bytes.slice(p, p + size); p += size; return [k, c]; });
}

/**
 * The host is the app. It provides:
 *   books()                 the books on this device
 *   settings() / useSettings(value)
 *   place(id) / usePlace(id, value)
 *   booksArrived(map)       books that changed elsewhere, as id -> { title, print }, or null if only chapters did
 *   bookGone(id)            another device deleted a book
 *   audioWanted()           chapters from the listener's place on: { n, sig, keys, done, want }
 *   getClips(keys) / addClips(pairs, n)
 *   audioSettled()          nothing more is on its way
 */
export class Account extends EventTarget {
  me = null;                                  // { name, key, since, audio, at }
  busy = null; again = false; timer = 0; problem = '';
  coming = new Set();                         // clips being downloaded, so nobody makes them again
  constructor(host) { super(); this.host = host; }
  get on() { return !!this.me; }
  changed() { this.dispatchEvent(new Event('change')); }
  save() { return store.putSync('me', this.me); }

  async open() {
    this.me = (await store.getSync('me')) ?? null;
    this.changed();
    if (this.me) this.now();
  }
  async signUp(name, password) {
    const { auth, lock } = await derive(name, password), raw = crypto.getRandomValues(new Uint8Array(32));
    await send('signup', { name, auth, wrapped: to64(await seal(lock, raw, 'data key')) });
    await this.begin(name, await dataKey(raw));
  }
  async signIn(name, password) {
    const { auth, lock } = await derive(name, password), got = await send('login', { name, auth });
    await this.begin(got.name, await dataKey(await unseal(lock, from64(got.wrapped), 'data key')));
  }
  async begin(name, key) {
    await store.clearSync();
    this.me = { name, key, since: 0, audio: true, at: 0 };
    await this.save();
    // Everything already on this device is new to the account.
    await store.putSync('set', { rev: 0, dirty: true });
    for (const b of this.host.books()) await this.markBook(b.id);
    this.problem = '';
    this.changed();
    this.now();
  }
  async forget() { clearTimeout(this.timer); this.timer = 0; this.me = null; await store.clearSync(); this.changed(); }
  async signOut() { await this.busy?.catch(() => {}); await send('logout', {}).catch(() => {}); await this.forget(); }
  /** The data key can't be read back out of storage, so it is fetched again to lock it with the new password. */
  async changePassword(old, next) {
    const name = this.me.name, a = await derive(name, old), b = await derive(name, next);
    const got = await send('login', { name, auth: a.auth }), raw = await unseal(a.lock, from64(got.wrapped), 'data key');
    await send('password', { auth: a.auth, next: b.auth, wrapped: to64(await seal(b.lock, raw, 'data key')) });
  }
  async deleteAccount(password) { await send('delete', { auth: (await derive(this.me.name, password)).auth }); await this.forget(); }

  // ---- noticing changes ----
  async mark(id) {
    if (!this.me) return;
    const s = (await store.getSync(id)) ?? { rev: 0 };
    await store.putSync(id, { ...s, dirty: true, n: (s.n ?? 0) + 1 });
  }
  async markBook(id) {
    if (!this.me) return;
    for (const k of await store.blockIds(id)) await this.mark(`blk:${id}:${k}`);
    await this.mark('book:' + id); await this.mark('pos:' + id);
  }
  async unmark(id) { for (const k of (await store.allSync()).keys()) if (k.split(':')[1] === id) await store.deleteSync(k); }
  async removeBook(id) {
    if (!this.me) return;
    await this.unmark(id);
    await store.putSync('book:' + id, { rev: 0, remove: true });
    this.soon(500);
  }

  /** Syncs after a short wait, so a run of changes goes up together. */
  soon(ms = 3000) {
    const due = Date.now() + ms;
    if (!this.me || (this.timer && this.due <= due)) return;
    clearTimeout(this.timer); this.due = due;
    this.timer = setTimeout(() => { this.timer = 0; this.now(); }, ms);
  }
  now() {
    if (!this.me || !navigator.onLine) return Promise.resolve();
    if (this.busy) { this.again = true; return this.busy; }
    this.busy = this.run().finally(() => { this.busy = null; this.changed(); if (this.again) { this.again = false; this.soon(1000); } });
    this.changed();
    return this.busy;
  }
  async run() {
    try {
      await this.pull();
      await this.push();
      this.me.at = Date.now(); this.problem = '';
      await this.save(); this.changed();
      if (this.me.audio) await this.audio();
    } catch (e) {
      if (!this.me) return;                                                    // signed out meanwhile
      if (e.status === 401) { const { name } = this.me; await this.forget(); this.problem = `You were signed out of ${name}. Sign in again to keep syncing.`; }
      else if (e.status !== 0) this.problem = e.message;
    }
  }

  async pull() {
    const books = new Map();
    for (let more = true; more;) {
      const got = await (await api('GET', 'changes?since=' + this.me.since)).json();
      more = got.more;
      // Chapters first, so a book's title is only shown once its text is here.
      for (const it of got.items.sort((a, b) => a.id.startsWith('book:') - b.id.startsWith('book:'))) {
        const [kind, id, k] = it.id.split(':'), mine = await store.getSync(it.id);
        if (mine?.rev === it.rev || mine?.remove) continue;                    // sent from here
        if (it.gone) { await this.gone(id); books.delete(id); continue; }
        let value;
        try { value = await openJson(this.me.key, it.body ?? await (await api('GET', item(it.id))).text(), it.id); } catch (e) { if (e.status === 404) continue; throw e; }
        let keep = false;                                                      // whether this device's version should replace it
        if (kind === 'set') { const ours = this.host.settings(); keep = !!mine?.dirty && ours.t > value.t; if (!keep) this.host.useSettings(value); }
        if (kind === 'pos') { const ours = this.host.place(id); keep = !!ours && (ours.t ?? 0) > value.t; if (!keep) this.host.usePlace(id, value); }
        if (kind === 'book') { const ours = this.host.books().find((b) => b.id === id); keep = !!mine?.dirty && (ours?.named ?? 0) > (value.t ?? 0); books.set(id, keep ? null : value); }
        if (kind === 'blk') {
          keep = !!mine?.dirty;
          const ours = keep ? (await store.getBlock(id, Number(k))) ?? [] : [], have = new Set(ours.map((c) => c.n));
          await store.putBlock(id, Number(k), [...value.filter((c) => !have.has(c.n)), ...ours]);
          if (!books.has(id)) books.set(id, null);
        }
        await store.putSync(it.id, { rev: it.rev, dirty: keep });
      }
      if (got.items.length) { this.me.since = Math.max(...got.items.map((i) => i.rev)); await this.save(); }
    }
    if (books.size) await this.host.booksArrived(books);
  }
  async gone(id) { await this.unmark(id); await this.host.bookGone(id); }

  async value(kind, id, k) {
    if (kind === 'set') return this.host.settings();
    if (kind === 'pos') return this.host.place(id);
    if (kind === 'blk') return store.getBlock(id, Number(k));
    const b = this.host.books().find((x) => x.id === id);
    return b && { title: b.title, t: b.named ?? 0, print: await fingerprint(b) };
  }
  async push() {
    const last = (id) => (id.startsWith('book:') ? 1 : 0);                     // titles go up after their chapters
    const todo = [...await store.allSync()].filter(([, s]) => s.dirty || s.remove).sort((a, b) => last(a[0]) - last(b[0]));
    for (const [id, s] of todo) {
      if (s.remove) { await api('DELETE', item(id)); await store.deleteSync(id); continue; }
      const value = await this.value(...id.split(':'));
      if (value) {
        try {
          const { rev } = await (await api('PUT', `${item(id)}?base=${s.rev}`, await sealJson(this.me.key, value, id))).json();
          const now = await store.getSync(id);
          if (now) await store.putSync(id, { ...now, rev, dirty: now.n !== s.n });   // it may have changed again meanwhile
          continue;
        } catch (e) {
          if (e.status === 409) { this.again = true; this.me.since = Math.min(this.me.since, s.rev); continue; }   // read theirs, then try again
          if (e.status !== 410) throw e;
        }
      }
      await store.deleteSync(id);
    }
  }

  /** Shares the audio of the next few chapters, so one device can make it for the others. */
  async audio() {
    const { book, list } = await this.host.audioWanted();
    if (!book || !(await store.getSync('book:' + book))?.rev) return;
    const name = (c) => `aud:${book}:${c.n}:${c.sig}`;
    const there = new Set((await (await api('GET', 'audio?book=' + book)).json()).ids), wanted = new Set(list.map(name));
    const get = list.filter((c) => c.want && !c.done && there.has(name(c)));
    this.coming = new Set(get.flatMap((c) => c.keys));
    try {
      for (const c of get) {
        const id = name(c), res = await api('GET', item(id)).catch((e) => { if (e.status === 404) return null; throw e; });
        if (res) await this.host.addClips(unpackClips(await unseal(this.me.key, new Uint8Array(await res.arrayBuffer()), id)), c.n);
        for (const k of c.keys) this.coming.delete(k);
      }
    } finally { this.coming.clear(); this.host.audioSettled(); }
    for (const c of list) {
      const id = name(c);
      if (!there.has(id) && c.done) {
        const clips = await this.host.getClips(c.keys);
        if (clips.length !== c.keys.length) continue;
        const body = await seal(this.me.key, packClips(c.keys, clips), id);
        if (body.length > 23e6) continue;
        await api('PUT', item(id) + '?base=0', body).catch((e) => { if (e.status !== 409 && e.status !== 507) throw e; });
      }
    }
    // Chapters already heard, or made with other settings, are only taking up space.
    const first = list[0]?.n ?? 0, last = list.at(-1)?.n ?? 0;
    for (const id of there) { const n = Number(id.split(':')[2]); if (n < first - 1 || (n <= last && n >= first && !wanted.has(id) && list.find((c) => c.n === n)?.done)) await api('DELETE', item(id)); }
  }
}

/** The same book added separately on two devices has the same fingerprint. */
export async function fingerprint(b) {
  const at = async (c) => (c ? (await store.getChapter(b.id, c.n))?.paras.join('\n') ?? '' : '');
  return digest(JSON.stringify([b.index.length, await at(b.index[0]), await at(b.index.at(-1))]));
}
