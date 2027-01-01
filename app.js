import { SleepTimer } from './lib/sleep-timer.js';
import { plan } from './lib/perform.js';
import { readFile, splitChapters, gaps, chapterLabel, buildEpub } from './lib/files.js';
import { dropped, entry, isBook, isChapter, openZips, readFolder, vague } from './lib/folder.js';
import * as store from './lib/store.js';
import { VERSION } from './version.js';
import { dropOldFiles, missingFiles, downloadAll } from './lib/offline.js';
import { BrowserEngine, StudioEngine, STUDIO, browserVoices, isPhone } from './lib/voices.js';
import { Reel, mp3, silence } from './lib/reel.js';
import { Account, digest, fingerprint } from './lib/sync.js';
import { clipKey } from './lib/voices.js';

const $ = (id) => document.getElementById(id);
const apple = isPhone && !/Android/i.test(navigator.userAgent);
const root = document.documentElement;
const el = (tag, props = {}, ...kids) => { const n = Object.assign(document.createElement(tag), props); n.append(...kids); return n; };

// ---- settings ----
const prefs = Object.assign({
  mode: 'perform', strength: 1, pace: 1, size: 19, rate: 1, names: '', voice: '', voice2: '', book: '',
  theme: matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
}, JSON.parse(localStorage.getItem('lantern') || '{}'));
// The settings that follow you between devices. Theme, text size and built-in voices belong to one device.
const shared = () => { const { mode, strength, pace, rate, names, voice, voice2, t = 0 } = prefs, own = voice.startsWith('studio:'); return { mode, strength, pace, rate, names, voice: own ? voice : '', voice2: own ? voice2 : '', t }; };
const sameSettings = () => JSON.stringify({ ...shared(), t: 0 });
let settled = sameSettings();
function savePrefs() {
  if (sameSettings() !== settled) { settled = sameSettings(); prefs.t = Date.now(); account.mark('set'); account.soon(); }
  localStorage.setItem('lantern', JSON.stringify(prefs));
}
const nameList = () => prefs.names.split('\n').map((l) => l.split('=').map((s) => s.trim())).filter((p) => p[0] && p[1]);

let toastTimer;
function toast(msg) { $('toast').textContent = msg; $('toast').hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => { $('toast').hidden = true; }, 7000); }
const status = (msg) => { $('status').textContent = msg; };

// ---- state ----
let preparing = false;
let books = [], book = null, chapter = null, lines = [], at = 0, playing = false, run = 0;
let voices = [];
const browser = new BrowserEngine(), studio = new StudioEngine();
const pack = { ready: false, busy: false };        // the offline download
let netDown = false, studioDown = false;
const known = (id) => voices.find((v) => 'browser:' + v.voiceURI === id);
/** The voice to use right now. Falls back when the chosen one can't work, such as Google without internet. */
function narrator() {
  if (covering) return 'studio:af_heart';
  const local = voices.find((v) => v.localService);
  const backup = local ? 'browser:' + local.voiceURI : prefs.voice;
  if (prefs.voice.startsWith('studio:')) return studioDown ? backup : prefs.voice;
  const v = known(prefs.voice);
  if (v && (v.localService || (navigator.onLine && !netDown))) return prefs.voice;
  return pack.ready && !studioDown ? 'studio:af_heart' : backup;
}
const isStudio = (v = narrator()) => v.startsWith('studio:');
const voiceName = (id = narrator()) => STUDIO.find(([s]) => 'studio:' + s === id)?.[1] ?? known(id)?.name ?? 'another voice';
/** Called when a voice fails. Returns true if a different voice can carry on. */
function switchVoice() {
  const was = narrator();
  if (isStudio(was)) studioDown = true; else if (!known(was)?.localService) netDown = true; else return false;
  if (narrator() === was) return false;
  toast(isStudio(was) ? `${voiceName(was)} couldn’t run here${studio.error ? ` (${studio.error.message})` : ''}. ${voiceName()} is reading for now.` : `${voiceName(was)} needs internet. ${voiceName()} is reading for now.`);
  return true;
}
const voiceFor = (line, now = narrator()) => {
  const chosen = now === prefs.voice;
  const second = chosen ? prefs.voice2 : isStudio(now) ? 'studio:af_bella' : '';
  const id = line.kind === 'dialogue' && second ? second : now;
  return isStudio(id) ? id.slice(7) : voices.find((v) => v.voiceURI === id.slice(8)) ?? null;
};
const planFor = (c) => plan(c.paras, { expressive: prefs.mode === 'perform', strength: prefs.strength, pace: prefs.pace, names: nameList(), heading: chapterLabel(c).replace(':', '.') + '.' });

// ---- library ----
const order = () => book.index.map((c) => c.n);
function neighbour(step, from = chapter?.n) { const o = order(), i = o.indexOf(from); return i < 0 ? undefined : o[i + step]; }

async function addChapters(target, list) {
  await store.putChapters(target.id, list);
  const map = new Map(target.index.map((c) => [c.n, c]));
  for (const c of list) map.set(c.n, { n: c.n, title: c.title });
  target.index = [...map.values()].sort((a, b) => a.n - b.n);
  await store.saveBook(target);
  if (!target.sample) for (const k of new Set(list.map((c) => store.blockOf(c.n)))) await account.mark(`blk:${target.id}:${k}`);
  if (!target.sample) { await account.mark('book:' + target.id); account.soon(); }
}
const newBook = (title) => { const b = { id: crypto.randomUUID(), title, index: [], pos: { n: 0, line: 0 } }; books.push(b); return b; };

let importing = false;
/** Adds books. Entries are { path, read() }. Several files, or a folder, make one book with a chapter for each file. */
async function importFiles(entries) {
  if (!entries.length || importing) return;
  importing = true; importNote('Opening files');
  let target = null, added = 0;
  const notes = [];
  const save = async (got) => {
    if (!got.chapters.length) throw new Error('No text was found in it.');
    importNote(`Saving ${got.chapters.length.toLocaleString()} ${got.chapters.length === 1 ? 'chapter' : 'chapters'}`);
    target = newBook(got.title);
    await addChapters(target, got.chapters);
    added += got.chapters.length;
  };
  try {
    const all = await openZips(entries), alone = all.length === 1 && !all[0].path.includes('/');
    const name = (e) => e.path.split('/').at(-1);
    for (const e of alone ? all : all.filter(isBook)) {
      try { await save(await readFile(name(e), await e.read(), 1, (p) => importNote(`Opening the book, ${Math.round(p * 100)}%`))); } catch (x) { notes.push(`${name(e)}: ${x.message}`); }
    }
    if (!alone && (all.some(isChapter) || !added)) {
      const got = await readFolder(all, (i, n) => importNote(`Reading file ${i.toLocaleString()} of ${n.toLocaleString()}`));
      await save(got); notes.push(...got.notes);
    }
  } catch (x) { notes.push(x.message); }
  importing = false; importNote('');
  if (target) await openBook(target);
  toast([added ? `Added ${added.toLocaleString()} ${added === 1 ? 'chapter' : 'chapters'}.` : '', ...notes].filter(Boolean).join(' '));
  if (target && vague(target.title)) rename('What is this book called?');
}
function importNote(text) { status(text); $('importnote').textContent = text; $('add').disabled = $('addfolder').disabled = !!text; }

/** Asks for a new name for the open book. */
function rename(title = 'Rename book') {
  if (!book) return;
  $('nametitle').textContent = title; $('bookname').value = book.title; $('namebox').returnValue = '';
  $('namebox').showModal(); $('bookname').select();
}
$('namebox').onclose = async () => {
  const name = $('bookname').value.replace(/\s+/g, ' ').trim();
  if ($('namebox').returnValue !== 'ok' || !name || name === book.title) return;
  book.title = name; book.named = Date.now();
  listBooks(); showTitle(); lockScreen();
  await store.saveBook(book);
  if (!book.sample) { await account.mark('book:' + book.id); account.soon(500); }
};
$('rename').onclick = () => rename();

const listBooks = () => $('book').replaceChildren(...books.map((x) => el('option', { value: x.id, textContent: x.title, selected: x === book })));
const placeOf = (id) => JSON.parse(localStorage.getItem('lantern-place:' + id) || 'null');
async function openBook(b) {
  stop(); forgetPlans();
  book = b; prefs.book = b?.id || ''; savePrefs();
  listBooks();
  $('book').disabled = $('rename').disabled = $('export').disabled = $('remove').disabled = !b;
  renderList();
  if (!b?.index.length) {
    chapter = null; lines = [];
    $('text').replaceChildren(el('div', { className: 'empty' }, el('h1', { textContent: 'Add a book to start listening' }), el('p', { textContent: 'Add an EPUB, TXT, HTML, MD or DOCX file, or a whole folder with a file for each chapter. Chapters are found and numbered for you.' })));
    return;
  }
  const place = placeOf(b.id) ?? b.pos;
  if (order().includes(place.n)) await openChapter(place.n, place.line);
  else await openChapter(order()[0]);
  if (stopAfter !== null) setStop();
}

function renderList() {
  const idx = book?.index ?? [];
  $('chapters').replaceChildren(...idx.map((c) => { const t = el('button', { textContent: chapterLabel(c), title: chapterLabel(c) }); t.dataset.n = c.n; return t; }));
  if (chapter) $('chapters').querySelector(`[data-n="${chapter.n}"]`)?.setAttribute('aria-current', 'true');
  const g = gaps(idx.map((c) => c.n));
  $('gaps').hidden = !g.length;
  if (g.length) $('gaps').textContent = `Missing chapters: ${g.slice(0, 4).map(([a, b]) => (a === b ? a : `${a} to ${b}`)).join(', ')}${g.length > 4 ? `, and ${g.length - 4} more places` : ''}`;
}

async function openChapter(n, line = 0) {
  const c = await store.getChapter(book.id, n);
  if (!c) { toast(`Chapter ${n} is not in this book.`); return false; }
  chapter = c;
  replan(line);
  $('chapters').querySelector('[aria-current]')?.removeAttribute('aria-current');
  const b = $('chapters').querySelector(`[data-n="${n}"]`);
  b?.setAttribute('aria-current', 'true'); b?.scrollIntoView({ block: 'nearest' });
  showTitle(); lockScreen();
  account.soon(1500); feed();                    // look for this chapter's audio, and get the next ones ready
  return true;
}
function showTitle() { document.title = chapter ? `${chapterLabel(chapter)} | ${book.title}` : 'Lantern Reader'; }

const SHOWN = new Set(['shouts', 'exclaims', 'shocked', 'asks', 'whispers', 'trails', 'low', 'amused', 'weary', 'thinks', 'notice']);
function replan(line = at) {
  lines = planFor(chapter);
  const box = $('text');
  box.className = prefs.mode === 'perform' && prefs.strength > 0 ? '' : 'plain';
  const span = (l, i, text) => { const s = el('span', { textContent: text }); s.dataset.i = i; return s; };
  const byPara = new Map();
  lines.forEach((l, i) => { if (!byPara.has(l.p)) byPara.set(l.p, []); byPara.get(l.p).push([l, i]); });
  const h = el('h1', {}, span(lines[0], 0, chapterLabel(chapter)));
  const paras = chapter.paras.map((p, k) => {
    const own = byPara.get(k);
    if (!own) return el('p', { className: 'scene', textContent: p });
    const node = el('p', { className: own[0][0].kind === 'notice' ? 'notice' : '' });
    const cues = [...new Set(own.map(([l]) => l.cue).filter((c) => SHOWN.has(c)))];
    if (cues.length) { const c = el('span', { className: 'cue', textContent: cues.slice(0, 2).join(', ') }); c.setAttribute('aria-hidden', 'true'); node.append(c); }
    let pos = 0;
    for (const [l, i] of own) { node.append(p.slice(pos, l.start), span(l, i, l.text)); pos = l.end; }
    node.append(p.slice(pos));
    return node;
  });
  box.replaceChildren(h, ...paras);
  at = Math.min(Math.max(line, 0), lines.length - 1);
  if (!at) $('page').scrollTop = 0;
  mark();
}

function mark() {
  $('text').querySelector('.on')?.classList.remove('on');
  $('text').querySelector('.lit')?.classList.remove('lit');
  CSS.highlights?.delete('word');
  const s = $('text').querySelector(`[data-i="${at}"]`);
  if (!s) return;
  s.classList.add('on'); s.parentElement.classList.add('lit');
  const page = $('page').getBoundingClientRect(), r = s.getBoundingClientRect();
  if (r.top < page.top + 60 || r.bottom > page.bottom - page.height * 0.3) s.scrollIntoView({ block: 'center' });
}
function markWord(f) {
  const node = $('text').querySelector('.on')?.firstChild;
  if (!node || !CSS.highlights) return;
  const t = node.data, i = Math.min(t.length - 1, Math.max(0, Math.round(f * t.length)));
  let a = i, b = i;
  while (a > 0 && !/\s/.test(t[a - 1])) a--;
  while (b < t.length && !/\s/.test(t[b])) b++;
  const r = new Range(); r.setStart(node, a); r.setEnd(node, b);
  CSS.highlights.set('word', new Highlight(r));
}

// ---- playing ----
// The studio voices play through one audio element, see lib/reel.js. The browser's own
// voices speak one line at a time, and phones stop those when the screen locks.
if (navigator.audioSession) navigator.audioSession.type = 'playback';   // iPhone: play even when the ring switch is on silent
let cursor = null;                                // the next line to load into the player
let stalls = 0, parked = 0, advancing = false, feeding = false, ready = 0;
const AHEAD = 5, BEHIND = 5, SHARED = 25;         // chapters kept ready, kept after listening, and shared with other devices
const plans = new Map(), names = new Map();       // chapter number -> its lines, and the names of its clips
function forgetPlans() { plans.clear(); names.clear(); }
/** The clips a chapter needs in the chosen voice. */
async function clipsOf(n) {
  const set = await planned(n);
  if (!names.has(n) && set.length) {
    const keys = [...new Set(set.map((l) => clipKey(l, voiceFor(l, prefs.voice))))];
    names.set(n, { keys, sig: (await digest(keys.join('\n'))).slice(0, 16) });
    if (names.size > 60) names.delete(names.keys().next().value);
  }
  return names.get(n);
}
async function planned(n) {
  if (n === chapter?.n) return lines;
  if (!plans.has(n)) {
    const c = await store.getChapter(book.id, n);
    plans.set(n, c ? planFor(c) : []);
    if (plans.size > 40) plans.delete(plans.keys().next().value);
  }
  return plans.get(n);
}
async function lineAfter(n, i) {
  if (i + 1 < (await planned(n)).length) return { n, i: i + 1 };
  const next = neighbour(1, n);
  return next === undefined ? null : { n: next, i: 0 };
}

const reel = new Reel({
  line: follow,
  word: (f) => { if (!document.hidden && following === null) markWord(f); },
  done: finished,
  pulse() {
    if (parked && Date.now() - parked > 10 * 60000) { parked = 0; reel.clear(); keepAwake(); }
    if (!playing) return;
    if (timer.check()) return;
    const m = reel.current;
    if (m && m.n === chapter.n && m.i === lines.length - 1 && reel.audio.currentTime >= m.to && stopsHere()) return;
    if (reel.kind === 'hold' && isStudio()) advance();
  },
  cut() { if (playing) { run++; browser.stop(); setPlaying(false); } },
  back() { if (!playing) play(); },
  playing: lockScreen,                            // iOS forgets buttons that were set before sound began
});
setInterval(() => { if (playing && !document.hidden && reel.kind === 'read') reel.tick(); }, 90);

/** Joins every line that is ready from here on into one file, and plays it. */
async function advance() {
  if (advancing || !playing || !isStudio() || !cursor || timer.check()) return;
  advancing = true;
  const me = run, lead = reel.left, items = [];
  try {
    feed();
    let sec = 0, last = false;
    for (let p = cursor; ; ) {
      const l = (await planned(p.n))[p.i], voice = voiceFor(l), len = studio.length(l, voice);
      if (!len || sec > 2400) break;              // 40 minutes at a time
      items.push({ ...p, l, voice, pause: l.pause / 1000 });
      sec += len + l.pause / 1000;
      p = await lineAfter(p.n, p.i);
      if (!p) { last = true; break; }
    }
    if (me !== run) return;
    // A cushion first, so a slow device waits once and not between every line. It grows if that wasn't enough.
    const need = cushion();
    if (!items.length || (sec < need && !last)) {
      if (reel.kind === 'read') stalls++;
      status(!studio.device ? 'Loading the voice' : sec ? `Making the audio, ${Math.min(99, Math.round((100 * sec) / need))}%` : 'Making the audio');
      reel.hold();
      return;
    }
    const clips = await studio.clips(items.map((x) => [x.l, x.voice]));
    if (me !== run) return;
    if (clips.length && !timer.check()) reel.read(items.slice(0, clips.length).map((x, k) => ({ n: x.n, i: x.i, pause: x.pause, clip: clips[k] })), lead);
  } finally { advancing = false; }
}

/** Seconds of audio to have before starting. A device that makes audio slower than it plays needs more of it. */
function cushion() {
  const pace = studio.speed / prefs.rate;         // seconds of audio made in each second of listening
  if (!studio.speed) return isPhone ? 15 : 6;
  if (pace > 1.3) return 5 * 2 ** Math.min(stalls, 3);
  const left = lines.slice(at).reduce((t, l) => t + (studio.length(l, voiceFor(l)) ? 0 : l.say.length / 15), 0);
  return Math.min(120, Math.max(15, left * (1 - pace)) * 2 ** Math.min(stalls, 2));
}

// ---- stopping by itself ----
let stopAfter = null;
const timer = new SleepTimer(() => {
  stop();
  status('Stopped by your timer');
  $('sleepnote').textContent = 'Time’s up. Press Play for another ' + minutesText(timer.duration) + '.';
});
function minutesText(ms) {
  const n = Math.ceil(ms / 60000);
  return n + (n === 1 ? ' minute' : ' minutes');
}
function showStop() {
  const end = timer.deadline;
  $('sleepnote').textContent = end ? 'Stops at ' + new Date(end).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' }) + '.'
    : timer.duration ? (timer.remaining === timer.duration ? 'Stops after ' + minutesText(timer.duration) + ' of playback.' : 'Paused. ' + minutesText(timer.remaining) + ' left.')
    : stopAfter !== null ? 'Stops when chapter ' + stopAfter + ' ends.' : '';
}
/** Reads the control: "c3" is after 3 chapters, "m15" is after 15 minutes. A letter alone uses the number typed beside it. */
function setStop(v = $('sleep').value) {
  $('sleep').value = v;
  const kind = v[0], own = v.length === 1;
  $('sleepbox').hidden = !own;
  if (own) { $('sleepunit').textContent = kind === 'c' ? 'Chapters' : 'Minutes'; $('sleepn').value = prefs['stop' + kind] ?? (kind === 'c' ? 3 : 45); }
  const n = own ? Number($('sleepn').value) : Number(v.slice(1)), i = chapter ? order().indexOf(chapter.n) : -1;
  timer.set(kind === 'm' ? n : 0, playing);
  stopAfter = kind === 'c' && i >= 0 ? order()[Math.min(i + n, order().length) - 1] : null;
  showStop();
}
/** Stops at the end of a chapter, if the listener asked for that. The next chapter is opened, ready for later. */
function stopsHere() {
  if (stopAfter === null || order().indexOf(chapter.n) < order().indexOf(stopAfter)) return false;
  const n = neighbour(1), was = chapter.n;
  setStop(''); stop();
  if (n !== undefined) openChapter(n).then(() => { savePlace(); tidy(); status(`Stopped after chapter ${was}`); });
  return true;
}

/** The player moved to a new line. */
let following = null;
async function follow(m) {
  if (following !== null) return;                 // a chapter is still opening, and it will catch up
  const me = run;
  if (m.n !== chapter.n && stopsHere()) return;
  while (m && m.n !== chapter.n) {
    following = m.n;
    await openChapter(m.n, m.i).finally(() => { following = null; });
    if (me !== run) return;
    tidy();
    m = reel.current;
  }
  if (!m) return;
  at = m.i; mark(); savePlace(); feed(); showPlace(); clock();
}
/** Frees space once a chapter has been heard: the audio from 5 chapters back and earlier. */
async function tidy() {
  const heard = order().indexOf(chapter.n) - 1, old = new Set(order().slice(0, Math.max(0, heard - BEHIND + 1)));
  if (old.size && await studio.dropThrough(book.id, old)) showAudioSize();
}
/** The last line in the file has been read. */
async function finished() {
  if (!playing) return;
  const me = run, m = reel.marks.at(-1);
  cursor = await lineAfter(m.n, m.i);
  if (me !== run) return;
  if (cursor?.n !== m.n && stopsHere()) return;
  if (!cursor) { stop(); status('End of the book'); return; }
  advance();
}

const canCover = () => isPhone && pack.ready && !studioDown;
let covering = false;                             // Heart is standing in for a voice the locked phone would stop
let made = 0;                                     // the first chapter that still needed audio last time
let woken = false;                                // whether the listener has pressed play since opening the app
/**
 * Whether to get chapters ready while nothing is playing. A computer that is signed in does this
 * by itself, so it can make the audio for a phone. A phone waits until it has been used.
 */
const idle = () => isStudio() && !studioDown && (pack.ready || !!studio.device) && (woken || (!isPhone && account.on)) && !(isPhone && document.hidden);
/** Keeps this chapter and the next 5 ready. */
async function feed() {
  const own = isStudio(), now = own ? narrator() : canCover() ? 'studio:af_heart' : '';
  if (!now || feeding || !chapter || !(playing || idle())) return;
  feeding = true;
  const me = run, b = book, o = order(), end = o[o.indexOf(chapter.n) + AHEAD + 1], most = own ? Infinity : 40;   // seconds
  let ahead = 0, solid = true, waiting = 0, gap = 0;
  try {
    for (let p = { n: chapter.n, i: at }; p && p.n !== end && ahead < most && waiting < 6; p = await lineAfter(p.n, p.i)) {
      const l = (await planned(p.n))[p.i], voice = voiceFor(l, now), len = studio.length(l, voice), place = [b.id, p.n];
      if (me !== run || b !== book) return;
      if (len) { studio.tag(clipKey(l, voice), place); ahead += len + l.pause / 1000; if (solid) ready = ahead; continue; }
      if (solid) { ready = ahead; gap = p.n; }
      solid = false;
      if (account.coming.has(clipKey(l, voice))) continue;                      // another device made it, and it is downloading
      waiting++;
      studio.make(l, voice, place).catch(() => {});
    }
    if (own && gap !== made) { made = gap; account.soon(3000); }                // another chapter is complete, so share it
  } finally { feeding = false; }
}
studio.addEventListener('made', () => { feed(); if (playing && isStudio()) { if (reel.kind === 'hold') advance(); else showPlace(); } });
studio.addEventListener('broken', () => {
  if (!playing || !isStudio()) return;
  if (!document.hidden && switchVoice()) { play(); return; }
  stop(); toast('The studio voice stopped working. Choose a browser voice in Voice settings.');
});
function showPlace() {
  const min = Math.floor(ready / prefs.rate / 60);
  status(`Line ${at + 1} of ${lines.length}` + (isStudio() && min ? `, ${min} min ready` : ''));
  if (isStudio() && studio.speed && studio.speed < 0.9 && min < 1 && !hinted) { hinted = true; toast(`${voiceName()} is made slower than it plays on this device. For no gaps, prepare chapters ahead in Voice settings.`); }
}
let hinted = false;

let awake = null;
/** Keeps a phone working: the screen on when that is needed, or silence playing so it can lock. */
async function keepAwake() {
  if (!isPhone) return;
  const working = preparing || pack.busy;
  if (!playing && !parked) { if (working) reel.hold(); else if (reel.kind === 'hold') reel.clear(); }
  if (!navigator.wakeLock) return;
  const busy = working || (playing && !isStudio() && !canCover());
  if (busy && !awake && !document.hidden) {
    awake = await navigator.wakeLock.request('screen').catch(() => null);
    awake?.addEventListener('release', () => { awake = null; });
  }
  if (!busy && awake) awake.release().catch(() => {});
}
function setPlaying(on) {
  if (on !== playing && timer.duration) {
    if (on) timer.resume(); else timer.pause();
    showStop();
  }
  playing = on; if (on) woken = true; document.body.classList.toggle('playing', on);
  if (on) parked = 0;
  $('play').setAttribute('aria-label', on ? 'Pause' : 'Play');
  keepAwake(); lockScreen();
}
/** Stops and forgets what was loaded. */
function stop() { run++; browser.stop(); reel.clear(); setPlaying(false); status(''); }
function pause() {
  if (!playing) return;
  run++; browser.stop();
  if (isPhone && document.hidden && isStudio()) { parked = Date.now(); reel.park(); } else reel.pause();
  setPlaying(false); showPlace(); account.soon(500);
}
// Saved the instant it changes, so closing the tab never loses your place.
function savePlace() {
  if (!book || !chapter) return;
  book.pos = { n: chapter.n, line: at, t: Date.now() };
  localStorage.setItem('lantern-place:' + book.id, JSON.stringify(book.pos));
  if (!book.sample) { account.mark('pos:' + book.id); account.soon(30000); }
}

/** Call from a tap. The player starts at once, because a phone only allows sound that begins with a tap. */
async function play() {
  if (!chapter) { toast('Add a book first.'); return; }
  if (timer.check()) return;  // never restart an expired session during a voice change
  const me = ++run, now = reel.current;
  browser.stop();
  if (isStudio() && now && now.n === chapter.n && now.i === at && !reel.over) { reel.resume(); setPlaying(true); feed(); showPlace(); return; }
  reel.hold();
  setPlaying(true);
  await voicesReady;
  if (me !== run) return;
  mark();
  if (isStudio()) { cursor = { n: chapter.n, i: at }; stalls = 0; advance(); return; }
  readAloud(me);
}
/** Reads with one of the browser's own voices. */
async function readAloud(me) {
  let failures = 0;
  while (me === run && !timer.check()) {
    if (isStudio()) { play(); return; }           // the voice was switched
    const line = lines[at];
    mark(); savePlace(); showPlace(); feed();
    const result = await browser.say(line, { voice: voiceFor(line), rate: prefs.rate, onword: (f) => me === run && markWord(f) });
    if (me !== run || result === 'stopped') return;
    failures = result === 'failed' ? failures + 1 : 0;
    if (failures && document.hidden && isPhone) { stop(); toast('Your phone stops built-in voices when it locks. Heart and Bella keep reading. You can pick them in Voice settings.'); return; }
    // A voice with no internet won't recover on the next line.
    if (failures && (failures >= 2 || !known(narrator())?.localService) && !document.hidden && switchVoice()) { failures = 0; continue; }
    if (failures >= 2) { stop(); toast('This voice isn’t answering. Google voices need internet. Try another voice in Voice settings.'); return; }
    if (at < lines.length - 1) { at++; continue; }
    if (stopsHere()) return;
    const n = neighbour(1);
    if (n === undefined) { stop(); status('End of the book'); return; }
    if (!(await openChapter(n)) || me !== run) return;
    tidy();
  }
}
const toggle = () => (playing ? pause() : play());
function seek(i) {
  i = Math.min(Math.max(i, 0), lines.length - 1);
  const loaded = isStudio() && reel.jump(chapter.n, i), far = Math.abs(i - at) > 14;
  at = i; mark(); savePlace();
  if (loaded) { feed(); showPlace(); clock(); return; }
  if (isStudio() && far) studio.flush();
  reel.drop();
  if (playing) play(); else stop();
}
async function turn(n) {
  if (n === undefined) return;
  studio.flush();
  if (playing) { run++; browser.stop(); reel.hold(); } else stop();
  if (await openChapter(n)) { savePlace(); if (stopAfter !== null) setStop(); if (playing) play(); }     // chapters are counted from the one you open
}
/** Applies a changed setting from the current line. */
function retune() { preparing = false; studio.flush(); forgetPlans(); savePrefs(); if (chapter) replan(); reel.drop(); if (playing) play(); else stop(); }

// ---- the lock screen, headphones and media keys ----
const media = navigator.mediaSession;
const lineTime = (l) => (studio.length(l, voiceFor(l)) || l.say.length / 15) + l.pause / 1000;
/** Shows how far through the chapter this is. */
function clock() {
  if (!media?.setPositionState || !lines.length) return;
  let position = 0, duration = 0;
  lines.forEach((l, i) => { const t = lineTime(l); if (i < at) position += t; duration += t; });
  try { media.setPositionState({ duration, position, playbackRate: playing ? prefs.rate : 0.0001 }); } catch { /* not supported */ }
}
function lockScreen() {
  if (!media) return;
  media.playbackState = playing ? 'playing' : 'paused';
  const title = playing || !preparing ? (chapter ? chapterLabel(chapter) : 'Lantern Reader') : 'Making audio';
  media.metadata = new MediaMetadata({ title: parked ? `Paused: ${title}` : title, artist: book?.title ?? '', album: 'Lantern Reader', artwork: [{ src: 'icons/book-512.png', sizes: '512x512', type: 'image/png' }] });
  const actions = {
    play: () => play(),
    // While parked the phone thinks it is still playing, so its button sends pause again.
    pause: () => (parked ? play() : pause()),
    previoustrack: () => turn(neighbour(-1)), nexttrack: () => turn(neighbour(1)),
    // An iPhone shows chapter buttons only if these two are empty.
    seekbackward: apple ? null : () => seek(at - 1), seekforward: apple ? null : () => seek(at + 1),
    seekto: ({ seekTime }) => { let i = 0; for (let t = lineTime(lines[0]); t <= seekTime && i < lines.length - 1; t += lineTime(lines[i])) i++; seek(i); },
  };
  for (const [k, f] of Object.entries(actions)) try { media.setActionHandler(k, f); } catch { /* not supported */ }
  clock();
}

// ---- voices ----
async function fillVoices() {
  voices = await browserVoices();
  const options = () => [
    el('optgroup', { label: 'Studio voices, work offline' }, ...STUDIO.map(([id, n, d]) => el('option', { value: 'studio:' + id, textContent: `${n}, ${d}` }))),
    el('optgroup', { label: 'Built-in voices' }, ...voices.map((v) => el('option', { value: 'browser:' + v.voiceURI, textContent: v.localService ? v.name : `${v.name} (needs internet)` }))),
  ];
  $('voice').replaceChildren(...options());
  const listed = (v) => [...$('voice').options].some((o) => o.value === v);
  if (!prefs.voice) { prefs.voice = voices[0] ? 'browser:' + voices[0].voiceURI : 'studio:af_heart'; settled = sameSettings(); }   // a default isn't a choice, so it doesn't sync
  $('voice').value = listed(prefs.voice) ? prefs.voice : narrator();
  const kind = isStudio(prefs.voice) ? 0 : 1;
  $('voice2').replaceChildren(el('option', { value: '', textContent: 'Same as narrator' }), ...options()[kind].children);
  if (prefs.voice2 && isStudio(prefs.voice2) !== isStudio(prefs.voice)) prefs.voice2 = '';
  $('voice2').value = listed(prefs.voice2) ? prefs.voice2 : '';
  $('studio').hidden = !isStudio(prefs.voice);
  const google = voices.some((v) => /Google US English/.test(v.name));
  $('voicenote').textContent = isStudio(prefs.voice) ? '' : google ? '' : isPhone ? `Phones stop this voice when the screen locks. ${pack.ready ? 'Heart will take over until you unlock it.' : 'Heart and Bella keep reading.'}` : 'Open this page in Google Chrome to get the Google US English voice.';
}

studio.addEventListener('progress', ({ detail: d }) => { const p = Math.round((100 * d.loaded) / d.total); status(p < 100 ? `Loading the studio voice, ${p}%` : ''); });

/** Makes the audio for this chapter and the ones after it. With keep, returns this chapter's audio. */
let target = 0;                                  // how many chapters are being prepared
async function prepare(count = 1, keep = false) {
  const b = book, parts = [], from = order().indexOf(chapter.n), todo = order().slice(from, from + count);
  preparing = true; target = count; account.soon(0); keepAwake(); lockScreen(); $('prepare').textContent = 'Stop preparing'; $('bar').hidden = false;
  const long = (set) => set.reduce((t, l) => t + l.say.length / 15, 0);
  const make = async (l, n) => {
    const k = clipKey(l, voiceFor(l));
    while (preparing && account.coming.has(k) && !studio.sizes.has(k)) await new Promise((r) => setTimeout(r, 400));   // another device made it
    for (let tries = 0; ; tries++) {
      try { return await studio.make(l, voiceFor(l), [b.id, n]); } catch (e) { if (e.message !== 'cancelled' || !preparing || tries > 4) throw e; }   // skipping around drops waiting work, so ask again
    }
  };
  try {
    $('studionote').textContent = 'Loading the voice';
    for (const [k, n] of todo.entries()) {
      const set = n === chapter.n && book === b ? lines : planFor(await store.getChapter(b.id, n));
      for (let i = 0; i < set.length; i++) {
        $('bar').value = (k + i / set.length) / todo.length;
        if (set[i + 1] && !account.coming.has(clipKey(set[i + 1], voiceFor(set[i + 1])))) studio.make(set[i + 1], voiceFor(set[i + 1]), [b.id, n]).catch(() => {});
        await make(set[i], n);
        if (!preparing || book !== b) { $('studionote').textContent = ''; return null; }
        if (studio.loose.size > 200) throw new Error('this device is out of storage space.');
        const s = studio.speed, left = s && (long(set.slice(i + 1)) + long(set) * (todo.length - k - 1)) / s / 60;
        $('studionote').textContent = `Making chapter ${n}, line ${i + 1} of ${set.length}. ` + (todo.length > 1 ? `${k} of ${todo.length} chapters ready. ` : '')
          + (s ? `About ${left < 1 ? 'a minute' : left < 90 ? Math.ceil(left) + ' min' : (left / 60).toFixed(left < 600 ? 1 : 0) + ' hours'} left, at ${s.toFixed(1)}× speed.` : '') + (isPhone ? ' You can lock your phone.' : '');
      }
      if (keep) { const clips = await studio.clips(set.map((l) => [l, voiceFor(l)])); clips.forEach((c, i) => parts.push(c, silence(set[i].pause / 1000))); }
      account.soon();
    }
    $('studionote').textContent = todo.length > 1 ? `Chapters ${todo[0]} to ${todo.at(-1)} are ready and won’t need to load.` : `Chapter ${todo[0]} is ready and won’t need to load.`;
    return parts;
  } catch (e) {
    $('studionote').textContent = e.message === 'cancelled' ? '' : `The audio couldn’t be made: ${e.message}`;
    return null;
  } finally { preparing = false; target = 0; keepAwake(); lockScreen(); $('prepare').textContent = 'Prepare'; $('bar').hidden = true; showAudioSize(); }
}
function download(blob, name) { const a = el('a', { href: URL.createObjectURL(blob), download: name.replace(/[\\/:*?"<>|]/g, '') }); a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000); }

// ---- controls ----
$('play').onclick = toggle;
$('prev').onclick = () => seek(at - 1);
$('next').onclick = () => seek(at + 1);
$('prevc').onclick = () => turn(neighbour(-1));
$('nextc').onclick = () => turn(neighbour(1));
$('text').onclick = (e) => { const s = e.target.closest('[data-i]'); if (s && !String(getSelection())) { seek(Number(s.dataset.i)); if (!playing) play(); } };
$('chapters').onclick = (e) => { const b = e.target.closest('[data-n]'); if (b) { turn(Number(b.dataset.n)); menu(false); } };
$('jump').onsubmit = (e) => {
  e.preventDefault();
  const n = Number($('jumpn').value);
  if (!book || !n) return;
  if (order().includes(n)) { turn(n); menu(false); } else toast(`Chapter ${n} is not in this book.`);
};
$('book').onchange = (e) => openBook(books.find((b) => b.id === e.target.value));
$('add').onclick = () => $('file').click();
$('addfolder').onclick = () => $('folder').click();
$('addfolder').hidden = !('webkitdirectory' in HTMLInputElement.prototype);
for (const id of ['file', 'folder']) $(id).onchange = async (e) => { const list = [...e.target.files].map(entry); await importFiles(list); e.target.value = ''; };
$('export').onclick = async () => { status('Making the EPUB'); download(await buildEpub(book.title, await store.allChapters(book.id)), book.title + '.epub'); status(''); };
$('remove').onclick = async () => {
  if (!confirm(`Delete “${book.title}” from ${account.on && !book.sample ? 'all your devices' : 'this device'}?`)) return;
  if (!book.sample) await account.removeBook(book.id);
  await dropBook(book);
};
async function dropBook(b) {
  books = books.filter((x) => x !== b);
  if (b === book) await openBook(books[0] ?? null); else listBooks();
  localStorage.removeItem('lantern-place:' + b.id); await store.deleteBook(b.id);
}
function openPaste(text = '') { $('pastetext').value = text; $('pasten').value = book?.index.length ? book.index.at(-1).n + 1 : 1; $('pastebox').returnValue = ''; $('pastebox').showModal(); }
$('paste').onclick = () => openPaste();
$('pastebox').onclose = async () => {
  if ($('pastebox').returnValue !== 'ok') return;
  const list = splitChapters($('pastetext').value, Number($('pasten').value) || 1);
  if (!list.length) { toast('There was no text to add.'); return; }
  const target = book ?? newBook('Pasted chapters');
  await addChapters(target, list);
  if (target !== book) await openBook(target); else renderList();
  await turn(list[0].n);
  toast(`Added ${list.length === 1 ? chapterLabel(list[0]) : list.length + ' chapters'}.`);
};
addEventListener('paste', (e) => {
  if (e.target.closest?.('input, textarea, dialog')) return;
  const t = e.clipboardData.getData('text/plain'); if (t.trim()) { e.preventDefault(); openPaste(t); }
});
addEventListener('dragover', (e) => { e.preventDefault(); document.body.classList.add('drop'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) document.body.classList.remove('drop'); });
addEventListener('drop', (e) => { e.preventDefault(); document.body.classList.remove('drop'); dropped(e.dataTransfer).then(importFiles); });
addEventListener('keydown', (e) => {
  if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest('input, select, textarea, dialog')) return;
  if (e.key === ' ' && !e.target.closest('button')) { e.preventDefault(); toggle(); }
  if (e.key === 'ArrowLeft') seek(at - 1);
  if (e.key === 'ArrowRight') seek(at + 1);
  if (e.key === 'Escape') { panel(false); menu(false); }
});
addEventListener('pagehide', () => { window.speechSynthesis?.cancel(); localStorage.removeItem('lantern-loading'); });

function menu(on) { document.body.classList.toggle('menu-open', on); $('menu').setAttribute('aria-expanded', on); }
function panel(on) { $('settings').hidden = !on; if (on) showAudioSize(); $('tune').setAttribute('aria-expanded', on); }
$('menu').onclick = (e) => { e.stopPropagation(); menu(!document.body.classList.contains('menu-open')); };
$('page').addEventListener('click', () => menu(false));
$('tune').onclick = () => panel($('settings').hidden);
$('closeset').onclick = () => { panel(false); $('tune').focus(); };
function theme() { root.dataset.theme = prefs.theme; document.querySelector('meta[name=theme-color]').content = prefs.theme === 'dark' ? '#131a1c' : '#eef1ec'; $('theme').textContent = prefs.theme === 'dark' ? 'Light' : 'Dark'; }
$('theme').onclick = () => { prefs.theme = prefs.theme === 'dark' ? 'light' : 'dark'; theme(); savePrefs(); };

function outputs() {
  $('strengthout').textContent = prefs.strength === 0 ? 'Off' : `${Math.round(prefs.strength * 100)}%`;
  $('paceout').textContent = `${Math.round(prefs.pace * 100)}%`;
  $('sizeout').textContent = `${prefs.size}px`;
  root.style.setProperty('--size', prefs.size + 'px');
}
for (const id of ['strength', 'pace', 'size']) {
  $(id).oninput = () => { prefs[id] = Number($(id).value); outputs(); savePrefs(); };
  if (id !== 'size') $(id).onchange = retune;
}
$('names').onchange = () => { prefs.names = $('names').value; retune(); };
$('rate').append(...[0.7, 0.8, 0.9, 1, 1.1, 1.2, 1.3, 1.5, 1.75, 2].map((r) => el('option', { value: r, textContent: r + '×' })));
$('rate').onchange = () => { prefs.rate = Number($('rate').value); savePrefs(); reel.setRate(prefs.rate); clock(); if (playing && !isStudio()) play(); };
/** Sets every control to match the settings. */
function showPrefs() {
  for (const id of ['strength', 'pace', 'size', 'names', 'rate']) $(id).value = prefs[id];
  for (const m of document.querySelectorAll('[name=mode]')) m.checked = m.value === prefs.mode;
  reel.setRate(prefs.rate); outputs();
}
for (const m of document.querySelectorAll('[name=mode]')) { m.onchange = () => { prefs.mode = m.value; retune(); }; }
$('voice').onchange = async () => { studioDown = netDown = false; prefs.picked = true; prefs.voice = $('voice').value; await fillVoices(); retune(); };
$('voice2').onchange = () => { prefs.picked2 = true; prefs.voice2 = $('voice2').value; retune(); };
$('sleep').onchange = () => {
  setStop();
  prefs.customMinutes = $('sleep').value === 'm';
  savePrefs();
  if (!$('sleepbox').hidden) $('sleepn').select();
};
function editStop(commit) {
  const v = $('sleep').value, box = $('sleepn');
  if (v !== 'm' && v !== 'c') return;
  if (!box.value || !box.validity.valid) {
    if (!commit) return; // allow an empty field between keystrokes
    box.value = Math.min(9999, Math.max(1, Math.round(Number(box.value)) || 1));
  }
  const n = Number(box.value);
  if (n === (prefs['stop' + v] ?? (v === 'm' ? 45 : 3))) return; // blur must not restart it
  prefs['stop' + v] = n;
  savePrefs();
  setStop();
}
$('sleepn').oninput = () => editStop(false);
$('sleepn').onchange = () => editStop(true);
$('sleepn').onblur = () => editStop(true);
$('prepare').onclick = () => { if (preparing) { preparing = false; studio.flush(); } else if (chapter) prepare(Number($('ahead').value)); };
$('savewav').onclick = async () => { if (!chapter || preparing) return; const c = chapter, parts = await prepare(1, true); if (parts) download(mp3(parts), `${book.title} - ${chapterLabel(c)}.mp3`); };

// ---- account ----
const account = new Account({
  books: () => books.filter((b) => !b.sample),
  settings: shared,
  useSettings(v) {
    const { voice, voice2, ...rest } = v;
    Object.assign(prefs, rest);
    // A built-in voice picked on this device stays.
    if (voice && (isStudio(prefs.voice) || !prefs.picked)) { prefs.voice = voice; prefs.voice2 = voice2; prefs.picked2 = true; }
    const before = settled; settled = sameSettings();
    localStorage.setItem('lantern', JSON.stringify(prefs));
    showPrefs();
    if (before !== settled) fillVoices().then(retune);
  },
  place: placeOf,
  usePlace(id, p) {
    if (book?.id === id && playing) return;       // the place being read right now is newer
    localStorage.setItem('lantern-place:' + id, JSON.stringify(p));
    if (book?.id !== id || !chapter || (chapter.n === p.n && at === p.line) || !order().includes(p.n)) return;
    reel.drop(); openChapter(p.n, p.line).then(() => toast('Moved to where you stopped on your other device.'));
  },
  async booksArrived(changed) {
    for (const [id, about] of changed) {
      let b = books.find((x) => x.id === id), twin;
      if (!b && !about) continue;                 // its title is still on the way
      if (!b) {
        for (const x of books) if (!x.sample && !(await store.getSync('book:' + x.id))?.rev && await fingerprint(x) === about.print) twin = x;
        b = { id, index: [], pos: { n: 0, line: 0 } }; books.push(b);
      }
      if (about) { b.title = about.title; b.named = about.t; }
      b.index = (await store.allChapters(id)).map(({ n, title }) => ({ n, title }));
      await store.saveBook(b);
      if (twin) {                                 // the same book was added on both devices, so keep one
        const p = placeOf(twin.id);
        if (p?.t > (placeOf(id)?.t ?? 0)) { localStorage.setItem('lantern-place:' + id, JSON.stringify(p)); await account.mark('pos:' + id); }
        await account.unmark(twin.id);
        if (book === twin) await openBook(b);
        await dropBook(twin);
      }
      if (book === b) { forgetPlans(); renderList(); showTitle(); }
    }
    listBooks();
    const latest = books.filter((b) => !b.sample).sort((a, b) => (placeOf(b.id)?.t ?? 0) - (placeOf(a.id)?.t ?? 0))[0];
    if (latest && !playing && (!book || book.sample)) await openBook(latest);
  },
  async bookGone(id) {
    const b = books.find((x) => x.id === id);
    if (b) { await dropBook(b); toast(`“${b.title}” was deleted on another device.`); }
  },
  async audioWanted() {
    if (!book || book.sample || !chapter || !isStudio(prefs.voice)) return { book: null, list: [] };
    const b = book, from = order().indexOf(chapter.n), list = [];
    for (const [k, n] of order().slice(from, from + SHARED).entries()) {
      const c = await clipsOf(n);
      if (book !== b || !c) break;
      list.push({ n, ...c, done: c.keys.every((x) => studio.sizes.has(x)), want: k <= AHEAD || k < target });
    }
    return { book: b.id, list };
  },
  getClips: (keys) => studio.read(keys),
  addClips: (pairs, n) => studio.add(pairs, [book.id, n]),
  audioSettled: () => { feed(); },
});
function ago(t) { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : new Date(t).toLocaleDateString(); }
function showAccount() {
  const { me } = account;
  $('accountopen').textContent = me ? 'Account' : 'Sign in to sync';
  const state = !me ? account.problem : !navigator.onLine ? 'Offline. Changes will sync later.' : account.busy ? 'Syncing' : account.problem || (me.at ? `Synced ${ago(me.at)}` : '');
  $('accountnote').textContent = me ? `${me.name}. ${state}` : state;
  $('mename').textContent = me?.name ?? ''; $('mestate').textContent = state;
  if (me) $('syncaudio').checked = me.audio; else if ($('mebox').open) $('mebox').close();
}
account.addEventListener('change', showAccount);
setInterval(showAccount, 30000); addEventListener('offline', showAccount);

let signing = 'in';                               // or 'up' for a new account, 'change' for a new password
function signMode(m) {
  signing = m;
  $('signtitle').textContent = { in: 'Sign in', up: 'Create an account', change: 'Change password' }[m];
  $('signgo').textContent = { in: 'Sign in', up: 'Create account', change: 'Change password' }[m];
  $('signswitch').textContent = m === 'in' ? 'Create an account' : 'I have an account';
  $('signswitch').hidden = m === 'change'; $('signnewbox').hidden = m !== 'change'; $('signnew').required = m === 'change';
  $('signnamebox').hidden = m === 'change'; $('signname').required = m !== 'change';
  $('signpassbox').firstChild.textContent = m === 'change' ? 'Current password' : 'Password';
  $('signpass').autocomplete = m === 'up' ? 'new-password' : 'current-password'; $('signpass').minLength = m === 'up' ? 8 : 0;
  $('signnote').textContent = m === 'in' ? 'Your books, place, voice settings and prepared audio will match on every device you sign in to.' : 'Nobody can reset a forgotten password, because only you can unlock your data. Your books would still be on your devices.';
  $('signerror').textContent = '';
}
function openSign(m) { $('signform').reset(); signMode(m); $('signbox').showModal(); }
$('accountopen').onclick = () => { showAccount(); if (account.on) $('mebox').showModal(); else openSign('in'); };
$('signswitch').onclick = () => signMode(signing === 'in' ? 'up' : 'in');
$('signcancel').onclick = () => $('signbox').close();
$('signform').onsubmit = async (e) => {
  e.preventDefault();
  const go = $('signgo'), name = $('signname').value.trim().toLowerCase(), pass = $('signpass').value, label = go.textContent;
  go.disabled = true; go.textContent = 'One moment'; $('signerror').textContent = '';
  try {
    if (signing === 'change') { await account.changePassword(pass, $('signnew').value); toast('Password changed. Your other devices need to sign in again.'); }
    else if (signing === 'up') { await account.signUp(name, pass); toast('Account created. Sign in with it on your other devices.'); }
    else { await account.signIn(name, pass); toast('Signed in. Your books are syncing.'); }
    $('signbox').close(); $('signform').reset();
  } catch (x) { $('signerror').textContent = x.message; }
  go.disabled = false; go.textContent = label;
};
$('syncnow').onclick = () => account.now();
$('syncaudio').onchange = async () => { account.me.audio = $('syncaudio').checked; await account.save(); account.now(); };
$('changepass').onclick = () => { $('mebox').close(); openSign('change'); };
$('signout').onclick = async () => { $('mebox').close(); await account.signOut(); toast('Signed out. Your books stay on this device.'); };
$('deleteme').onclick = async () => {
  const pass = prompt('This deletes your account and everything synced to it. Books on your devices stay. Type your password to delete it.');
  if (!pass) return;
  try { await account.deleteAccount(pass); $('mebox').close(); toast('Your account was deleted.'); } catch (x) { toast(x.message); }
};

// ---- install and updates ----
const installed = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
let offer = null, updates = null;
$('version').textContent = VERSION;
$('install').hidden = installed || !apple;
if (isPhone) $('file').removeAttribute('accept');     // iPhones grey out files they don't recognise
addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); offer = e; $('install').hidden = false; });
addEventListener('appinstalled', () => { offer = null; $('install').hidden = true; toast('Lantern Reader is installed.'); });
$('install').onclick = async () => { if (!offer) { $('installbox').showModal(); return; } const o = offer; offer = null; await o.prompt(); if ((await o.userChoice).outcome === 'accepted') $('install').hidden = true; };

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  const sw = navigator.serviceWorker;
  let requested = false, checking = false;
  const watched = new WeakSet();
  function report(message, ready = false) {
    $('checkresult').hidden = false;
    $('checknote').textContent = message;
    $('applyupdate').hidden = !ready;
    const checkBox = $('check').getBoundingClientRect();
    if (!$('settings').hidden && (checking || (checkBox.top >= 0 && checkBox.bottom <= innerHeight))) {
      $('checkresult').scrollIntoView({ block: 'nearest' });
    }
  }
  function ready() {
    $('update').hidden = false;
    report('Update ready. Your books and place will be kept.', true);
  }
  function watch(worker) {
    if (!worker || watched.has(worker)) return;
    watched.add(worker);
    const progress = () => {
      if (worker.state === 'installed' && sw.controller) ready();
      else if (worker.state === 'redundant' && !updates.waiting && !updates.installing && !requested && sw.controller) {
        report('The update couldn’t finish downloading. Check again when you’re online.');
      }
    };
    worker.addEventListener('statechange', progress);
    progress();
  }
  sw.addEventListener('controllerchange', () => {
    if (requested) { requested = false; location.reload(); }
  });
  sw.addEventListener('message', ({ data }) => {
    if (data === 'close-other-readers') {
      requested = false;
      report('Close other Lantern Reader windows before updating.', true);
      toast('Close other Lantern Reader windows before updating.');
    }
  });
  sw.register('sw.js', { updateViaCache: 'none' }).then((r) => {
    updates = r; $('check').hidden = false;
    r.addEventListener('updatefound', () => watch(r.installing));
    watch(r.installing);
    if (r.waiting) ready();
  }).catch(() => { report('Update checks are unavailable. Reopen the reader when online.'); });
  $('updatenow').onclick = () => {
    if (!updates?.waiting || requested) return;
    requested = true;
    updates.waiting.postMessage('apply-release');
  };
  $('applyupdate').onclick = () => $('updatenow').click();
  $('check').onclick = async () => {
    if (checking || requested || !updates) return;
    checking = true;
    try {
      if (updates.waiting) { ready(); return; }
      report('Checking for updates…');
      if (!updates.installing) await updates.update();
      if (updates.waiting) ready();
      else if (updates.installing) {
        report('Downloading the update. You can keep listening.');
        watch(updates.installing);
      } else report('You have the latest version.');
    } catch {
      if (updates.waiting) ready();
      else report('Couldn’t check for updates. Check your connection and try again.');
    } finally { checking = false; }
  };
}
addEventListener('pageshow', () => timer.check());
document.addEventListener('visibilitychange', () => {
  timer.check();
  keepAwake();
  if (document.hidden) {
    if (playing && !isStudio() && canCover()) { covering = true; play(); }        // the phone is about to stop this voice
    account.now();
    return;
  }
  if (covering) { covering = false; if (playing) { reel.drop(); play(); } else reel.clear(); }
  else if (reel.current) { mark(); }
  updates?.update().catch(() => {});
  account.now();
});

// ---- offline ----
const mb = (bytes) => `${Math.max(1, Math.round(bytes / 1e6)).toLocaleString()} MB`;
async function checkPack() {
  const left = await missingFiles().catch(() => null);
  pack.ready = !!left && !left.length;
  const some = left?.reduce((a, f) => a + f[2], 0);
  if (some && some < 80e6 && navigator.onLine && !pack.busy && !pack.tried) { pack.tried = true; getPack(true); }     // an update brought a new engine, and the voices are already here
  const size = left ? mb(left.reduce((a, f) => a + f[2], 0)) : '';
  for (const n of document.querySelectorAll('.packsize')) n.textContent = size ? `About ${size}, once.` : '';
  $('getpack').hidden = !left || pack.ready || pack.busy;
  $('getpack').textContent = `Download for offline, ${size}`;
  if (!pack.busy) $('packnote').textContent = pack.ready ? 'Ready to use without internet.' : left ? 'Heart and Bella need this download. After it, everything works without internet' + (isPhone ? ', and your book keeps reading when the phone is locked.' : '.') : 'This browser can’t save the app for offline use.';
  $('getoffline').hidden = pack.ready || pack.busy || !left || !installed || !!sessionStorage.getItem('lantern-later');
}
/** Downloads what is missing. With quiet, an update only replaces the engine, and no settings change. */
async function getPack(quiet = false) {
  if (pack.busy) return;
  pack.busy = true; keepAwake(); $('getpack').hidden = $('getoffline').hidden = true; $('packbar').hidden = false;
  let problem = '';
  try {
    await downloadAll((p) => {
      const text = `${quiet ? 'Updating the voice engine' : 'Downloading Heart and Bella'}, ${Math.floor(p * 100)}%`;
      $('packbar').value = p; $('packnote').textContent = text + '. Keep the app open.'; if (!playing) status(text);
    });
    if (!quiet && !isStudio(prefs.voice)) { prefs.voice = 'studio:af_heart'; prefs.voice2 = ''; prefs.picked2 = false; }
    // Bella speaks the dialogue unless another choice was made.
    if (prefs.voice === 'studio:af_heart' && !prefs.voice2 && !prefs.picked2) prefs.voice2 = 'studio:af_bella';
    studioDown = netDown = false;
  } catch (e) { problem = navigator.onLine ? e.message.replace(/[.\s]*$/, '.') : 'You went offline.'; }
  pack.busy = false; keepAwake(); $('packbar').hidden = true; status('');
  await checkPack();
  if (problem && quiet) return;
  if (problem) { $('packnote').textContent = `${problem} Press download to carry on from where it stopped.`; toast(`The download stopped. ${problem}`); return; }
  dropOldFiles().catch(() => {});
  if (quiet) { feed(); return; }
  await fillVoices(); retune();
  toast('Heart and Bella are ready. The whole app now works without internet.');
}
$('getpack').onclick = $('offlinenow').onclick = () => getPack();
$('offlinelater').onclick = () => { sessionStorage.setItem('lantern-later', '1'); $('getoffline').hidden = true; };
addEventListener('online', () => { netDown = false; account.now(); });
function showAudioSize() { const n = studio.bytes; $('clearaudio').hidden = !n; $('clearaudio').textContent = `Delete saved audio, ${mb(n)}`; }
$('clearaudio').onclick = async () => { stop(); studio.forget(); await store.clearAudio(); showAudioSize(); };
store.setAudioLimit(isPhone ? 1.5e9 : 3e9);

// ---- start ----
theme(); showPrefs();
if (prefs.customMinutes) setStop('m');
status('Opening your library');
if (localStorage.getItem('lantern-loading')) {
  localStorage.removeItem('lantern-loading'); studioDown = true;
  toast('Your phone closed the app while it was loading the voice. A built-in voice will read for now. Pick Heart again in Voice settings to retry.');
}
const voicesReady = Promise.all([fillVoices(), checkPack(), studio.open().catch(() => {})]);                 // slow on a busy computer, so the book is shown first
if ('speechSynthesis' in window) speechSynthesis.onvoiceschanged = fillVoices;
books = await store.listBooks();
for (const b of books) if (b.title === 'Sample: The Night Lift') b.sample = true;         // the sample stays out of sync
if (!books.length && !localStorage.getItem('lantern-seen')) {
  localStorage.setItem('lantern-seen', '1');
  const { chapters } = await readFile('sample.txt', await (await fetch('sample.txt')).arrayBuffer());
  await addChapters(Object.assign(newBook('Sample: The Night Lift'), { sample: true }), chapters);
}
navigator.storage?.persist?.();
await openBook(books.find((b) => b.id === prefs.book) ?? books[0] ?? null);
root.dataset.ready = '1';
account.open().catch(() => {});
setInterval(() => { if (!document.hidden || !isPhone) account.now(); }, 60000);     // a computer keeps up in the background, to make audio for the phone
// Desktop: "Open with Lantern Reader" on a book file.
window.launchQueue?.setConsumer(async (p) => { if (p.files?.length) importFiles((await Promise.all(p.files.map((f) => f.getFile()))).map(entry)); });

