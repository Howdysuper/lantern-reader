// Tests for joined audio, the account server and sync packing. Run: node --test test/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { join, seconds, silence } from '../lib/reel.js';
import { packClips, unpackClips } from '../lib/sync.js';
import { Mp3Encoder } from '../vendor/lamejs.js';

test('joined clips keep exact times', () => {
  const pcm = Int16Array.from({ length: 24000 }, (_, i) => 5000 * Math.sin(i / 9)), e = new Mp3Encoder(1, 24000, 64), out = [];
  for (let i = 0; i < pcm.length; i += 1152) out.push(...e.encodeBuffer(pcm.subarray(i, i + 1152)));
  const clip = Uint8Array.from([...out, ...e.flush()]);
  const { parts, marks, end } = join([{ n: 1, i: 0, clip, pause: 0.48 }, { n: 1, i: 1, clip, pause: 0.24 }], 0.12);
  assert.equal(seconds(parts.reduce((a, p) => a + p.length, 0)).toFixed(3), end.toFixed(3));
  assert.equal(marks[0].from.toFixed(3), '0.120');
  assert.equal((marks[1].from - marks[0].to).toFixed(3), '0.480');
  const all = Buffer.concat(parts);
  for (let i = 0; i < all.length; i += 192) assert.equal(all.readUInt16BE(i) & 0xffe0, 0xffe0, 'every frame starts on time');
  assert.equal(silence(0).length, 0);
});

const { onRequest } = await import(new URL('../functions/api/' + encodeURIComponent('[[path]].js'), import.meta.url));

/** The real server code on a real SQLite database, standing in for Cloudflare's. */
function server() {
  const sql = new DatabaseSync(':memory:');
  sql.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const stmt = (q, v = []) => {
    const named = /\?\d/.test(q);
    const run = () => (named ? sql.prepare(q).all(Object.fromEntries(v.map((x, i) => ['?' + (i + 1), x]))) : sql.prepare(q).all(...v));
    return { bind: (...x) => stmt(q, x), all: async () => ({ results: run() }), first: async () => run()[0] ?? null, run: async () => { run(); }, now: () => ({ results: run() }) };
  };
  const files = new Map();
  const env = {
    DB: { prepare: (q) => stmt(q), batch: async (list) => { sql.exec('BEGIN'); try { const r = list.map((s) => s.now()); sql.exec('COMMIT'); return r; } catch (e) { sql.exec('ROLLBACK'); throw e; } } },
    FILES: { put: async (k, v) => { files.set(k, v); }, get: async (k) => files.get(k) ?? null, delete: async (k) => { files.delete(k); } },
  };
  const device = () => {
    let cookie = '';
    return async (method, path, body, origin = 'https://x.test') => {
      const headers = new Headers({ Cookie: cookie, 'Content-Length': String(body?.length ?? 0) });
      if (method !== 'GET') headers.set('Origin', origin);
      const res = await onRequest({ request: { method, url: 'https://x.test/api/' + path, headers, text: async () => String(body ?? ''), arrayBuffer: async () => new Uint8Array(body).buffer }, env });
      const set = res.headers.get('Set-Cookie');
      if (set) cookie = set.split(';')[0];
      const text = await res.text();
      let data = text;
      try { data = JSON.parse(text); } catch { /* a file */ }
      return { status: res.status, data: data && typeof data === 'object' ? data : text };
    };
  };
  return { device, files, sql };
}

const J = JSON.stringify, at = (id, base) => `item/${encodeURIComponent(id)}` + (base === undefined ? '' : `?base=${base}`);
const ONE = 'a'.repeat(64), TWO = 'b'.repeat(64), W = 'w'.repeat(60);
const BOOK = 'book-1234567890', AUDIO = `aud:${BOOK}:3:${'0'.repeat(16)}`;
const join2 = (name, auth) => J({ name, auth, wrapped: W });

test('accounts: sign up, sign in, wrong passwords, lockout and the limit on accounts', async () => {
  const { device, sql } = server(), a = device(), b = device();
  assert.equal((await a('GET', 'changes?since=0')).status, 401);
  assert.equal((await a('POST', 'signup', join2('reader', ONE), 'https://evil.test')).status, 403, 'other sites can’t use it');
  assert.equal((await a('POST', 'signup', join2('no spaces', ONE))).status, 400);
  assert.equal((await a('POST', 'signup', join2('reader', ONE))).status, 201);
  assert.equal((await b('POST', 'signup', join2('reader', TWO))).status, 409);
  assert.ok(!J(sql.prepare('SELECT * FROM users').all()).includes(ONE), 'the sign-in key is not stored');
  assert.equal((await b('POST', 'login', J({ name: 'reader', auth: TWO }))).status, 403);
  assert.equal((await b('GET', 'changes?since=0')).status, 401);
  assert.deepEqual((await b('POST', 'login', J({ name: 'reader', auth: ONE }))).data, { name: 'reader', wrapped: W });
  assert.equal((await b('GET', 'changes?since=0')).status, 200);
  for (let i = 0; i < 8; i++) await b('POST', 'login', J({ name: 'reader', auth: TWO }));
  assert.equal((await b('POST', 'login', J({ name: 'reader', auth: ONE }))).status, 429, 'guessing is stopped');
  for (let i = 0; i < 4; i++) assert.equal((await device()('POST', 'signup', join2('more' + i, ONE))).status, 201);
  assert.equal((await device()('POST', 'signup', join2('sixth', ONE))).status, 403);
});

test('sync: conflicts, privacy and deleting', async () => {
  const { device, files } = server(), a = device(), b = device(), other = device();
  await a('POST', 'signup', join2('reader', ONE));
  await b('POST', 'login', J({ name: 'reader', auth: ONE }));
  await other('POST', 'signup', join2('someone', TWO));

  assert.equal((await a('PUT', at('set', 0), 'AAAA')).data.rev, 1);
  assert.equal((await b('PUT', at('set', 0), 'BBBB')).status, 409, 'an older copy can’t overwrite a newer one');
  assert.deepEqual((await b('GET', 'changes?since=0')).data.items.map((i) => ({ ...i })), [{ id: 'set', rev: 1, gone: 0, body: 'AAAA' }]);
  assert.equal((await b('PUT', at('set', 1), 'BBBB')).data.rev, 2);
  assert.equal((await a('GET', at('set'))).data, 'BBBB');
  assert.equal((await a('PUT', at('set', 2), '<script>')).status, 400);
  assert.equal((await a('PUT', at('nonsense', 0), 'AAAA')).status, 400);

  assert.equal((await a('PUT', at('book:' + BOOK, 0), 'CCCC')).data.rev, 3);
  assert.equal((await a('PUT', at(AUDIO, 0), [1, 2, 3])).status, 200);
  assert.deepEqual((await b('GET', 'audio?book=' + BOOK)).data.ids, [AUDIO]);
  assert.ok(!(await b('GET', 'changes?since=0')).data.items.some((i) => i.id.startsWith('aud')), 'audio is listed separately');
  assert.equal((await other('GET', at('set'))).status, 404, 'accounts can’t see each other');
  assert.deepEqual((await other('GET', 'changes?since=0')).data.items, []);
  assert.deepEqual((await other('GET', 'audio?book=' + BOOK)).data.ids, []);

  assert.equal(files.size, 1);
  assert.equal((await a('DELETE', at('book:' + BOOK))).status, 200);
  assert.equal(files.size, 0, 'a book’s audio goes with it');
  const [gone] = (await b('GET', 'changes?since=4')).data.items;
  assert.equal(gone.id, 'book:' + BOOK); assert.equal(gone.gone, 1);
  assert.equal((await b('PUT', at('pos:' + BOOK, 0), 'AAAA')).status, 410, 'a deleted book can’t come back by accident');

  assert.equal((await a('POST', 'password', J({ auth: ONE, next: TWO, wrapped: W }))).status, 200);
  assert.equal((await b('GET', 'changes?since=0')).status, 401, 'other devices are signed out');
  assert.equal((await a('GET', 'changes?since=0')).status, 200);
  assert.equal((await a('POST', 'delete', J({ auth: ONE }))).status, 403);
  assert.equal((await a('POST', 'delete', J({ auth: TWO }))).status, 200);
  assert.equal((await a('GET', 'changes?since=0')).status, 401);
  assert.equal((await other('GET', 'changes?since=0')).status, 200);
});

test('chapter audio packs up and unpacks the same', () => {
  const clips = [Uint8Array.from([1, 2, 3]), Uint8Array.from([4])];
  assert.deepEqual(unpackClips(packClips(['one “line”', 'two'], clips)), [['one “line”', clips[0]], ['two', clips[1]]]);
});
