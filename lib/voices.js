// Two kinds of voice. The browser's own speak a line directly. The studio voices make
// audio clips, which lib/reel.js plays.
import { audioSizes, deleteAudio, getClips, putAudio, tagAudio } from './store.js';
import { seconds, silence } from './reel.js';
import { isPhone, SMALL, studioPlan } from './offline.js';
export { isPhone };

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export const STUDIO = [
  ['af_heart', 'Heart', 'warm American woman'], ['af_bella', 'Bella', 'lively American woman'],
  ['af_nicole', 'Nicole', 'soft American woman'], ['am_michael', 'Michael', 'American man'],
  ['am_fenrir', 'Fenrir', 'deeper American man'], ['bf_emma', 'Emma', 'British woman'],
];

export async function browserVoices() {
  if (!('speechSynthesis' in window)) return [];
  let v = speechSynthesis.getVoices();
  for (let i = 0; i < 20 && !v.length; i++) { await wait(100); v = speechSynthesis.getVoices(); }
  // iPhones and Macs list joke voices next to the real ones, so those go last.
  const joke = /^(Albert|Bad News|Bahh|Bells|Boing|Bubbles|Cellos|Eddy|Flo|Fred|Good News|Grandma|Grandpa|Jester|Junior|Kathy|Organ|Ralph|Reed|Rocko|Sandy|Shelley|Superstar|Trinoids|Whisper|Wobble|Zarvox)\b/;
  const rank = (n) => joke.test(n) ? 20 : /Google US English/.test(n) ? 0 : /Zoe/.test(n) ? 1 : /Premium/.test(n) ? 2 : /Natural/.test(n) ? 3 : /Enhanced/.test(n) ? 4 : /Google/.test(n) ? 5 : /Samantha|Ava/.test(n) ? 6 : 9;
  return v.filter((x) => /^en\b/i.test(x.lang)).sort((a, b) => rank(a.name) - rank(b.name) || a.name.localeCompare(b.name));
}

// Spelling out a number can make a short printed line too long for one
// utterance. Keep the original line index and combine the audio, not the text.
export function speechParts(text) {
  const out = [];
  while (text.length > 180) {
    const head = text.slice(0, 180);
    let end = Math.max(head.lastIndexOf(', '), head.lastIndexOf('. '), head.lastIndexOf('; ')) + 1;
    if (end < 80) end = text.lastIndexOf(' ', 180);
    if (end < 1) end = 180;
    out.push(text.slice(0, end));
    text = text.slice(end).trimStart();
  }
  out.push(text);
  return out;
}

/** Uses voices the browser already has, such as Google US English. */
export class BrowserEngine {
  epoch = 0;
  lag = 0;                                   // average delay before this voice starts talking
  stop() { this.epoch++; window.speechSynthesis?.cancel(); this.finish?.('stopped'); }

  async say(line, { voice, rate, onword }) {
    const epoch = this.epoch;
    if (line.say.length > 180) {
      const parts = speechParts(line.say);
      let offset = 0;
      for (const [i, say] of parts.entries()) {
        const from = line.say.indexOf(say, offset);
        const result = await this.say({ ...line, say, pause: i === parts.length - 1 ? line.pause : 0 }, {
          voice, rate, onword: f => onword?.((from + f * say.length) / line.say.length),
        });
        if (epoch !== this.epoch) return 'stopped';
        if (result !== 'done') return result;
        offset = from + say.length;
      }
      return 'done';
    }
    for (let attempt = 0; attempt < 3; attempt++) {
      const result = await this.once(line, voice, rate, onword);
      if (epoch !== this.epoch || result === 'stopped') return 'stopped';
      if (result === 'done') { await wait(Math.max(0, line.pause / rate - this.lag)); return epoch === this.epoch ? 'done' : 'stopped'; }
      if (result === 'network') return 'failed';
      speechSynthesis.cancel();              // the voice stalled, so clear it and say the line again
      await wait(150);
    }
    return 'failed';
  }

  once(line, voice, rate, onword) {
    return new Promise((resolve) => {
      const u = this.current = new SpeechSynthesisUtterance(line.say);   // kept, or Chrome can lose the end event
      if (voice) { u.voice = voice; u.lang = voice.lang; }
      u.rate = clamp(line.rate * rate, 0.5, 2);                          // Google voices fail above 2
      u.pitch = clamp(1 + (line.pitch - 1) * 2.4, 0.5, 1.7);
      u.volume = clamp(0.82 * line.gain, 0.1, 1);
      const asked = performance.now();
      let started = 0, timer;
      const finish = this.finish = (r) => { clearTimeout(timer); u.onend = u.onerror = u.onstart = u.onboundary = null; this.finish = null; resolve(r); };
      const expected = (line.say.length / 12 / u.rate) * 1000;
      // Some browsers report a line as finished without saying it.
      const ended = () => finish(started && performance.now() - started > expected * 0.15 ? 'done' : 'stalled');
      timer = setTimeout(() => finish('stalled'), 10000);
      u.onstart = () => {
        started = performance.now();
        this.lag = this.lag ? this.lag * 0.7 + (started - asked) * 0.3 : started - asked;
        clearTimeout(timer);
        timer = setTimeout(() => finish(started ? 'done' : 'stalled'), expected * 2.5 + 4000);
      };
      u.onboundary = (e) => { if (e.name !== 'sentence') onword?.(e.charIndex / line.say.length); };
      u.onend = ended;
      u.onerror = (e) => finish(/interrupted|canceled/.test(e.error) ? 'stopped' : e.error === 'network' ? 'network' : 'stalled');
      speechSynthesis.speak(u);
    });
  }
}

/** Names a clip by everything that changes how it sounds. Speed isn't here, because the player handles it. */
export const clipKey = (l, voice) => ['4', voice, l.rate.toFixed(3), l.pitch.toFixed(3), l.gain.toFixed(3), l.energy.toFixed(2), l.say].join('|');

/** Runs the Kokoro voice model on this device and keeps the clips it makes. */
export class StudioEngine extends EventTarget {
  epoch = 1; nextId = 0;
  jobs = new Map(); making = new Map();
  sizes = new Map();                         // every clip on this device, and its size
  loose = new Map();                         // clips not saved to storage, or not yet
  tags = new Map();                          // clip -> [book, chapter], the last chapter that needs it
  retag = new Map();
  made = 0; spent = 0;                       // seconds of audio made, seconds it took
  falls = 0;                                 // times the engine had to be restarted in a row
  simple = false;                            // leaves out Lantern's own core, after it has failed
  quiet = 0;                                 // seconds since the engine was last heard from

  constructor() {
    super();
    // Counted in ticks and not by the clock, because a sleeping phone stops both the engine and this.
    setInterval(() => {
      if (!this.jobs.size && !this.giveUp) { this.quiet = 0; return; }
      if ((this.quiet += 5) < (this.giveUp ? 120 : this.patience)) return;
      const why = new Error('The voice engine stopped answering.');
      if (this.giveUp) { this.quiet = 0; this.giveUp(why); } else this.restart(why);
    }, 5000);
  }
  /** How long one line can take before something must be wrong. The longest line is about 15 seconds of audio. */
  get patience() { return this.speed ? Math.min(300, Math.max(45, 60 / this.speed)) : 240; }

  async open() { for (const [k, size, b, n] of await audioSizes()) { this.sizes.set(k, size); if (b) this.tags.set(k, [b, n]); } }
  get speed() { return this.spent > 1 ? this.made / this.spent : null; }
  get bytes() { let n = 0; for (const s of this.sizes.values()) n += s; return n; }
  emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

  load(voice) {
    return this.ready ??= (async () => {
      const first = await studioPlan(), small = first.device === 'wasm';
      // Left behind only if the phone closes the app while loading, so the next start can recover.
      if (isPhone) localStorage.setItem('lantern-loading', '1');
      // The quickest way first, then ways that ask less of the device.
      const ways = [[first, false], [first, true], ...small ? [] : [[SMALL, false], [SMALL, true]]].filter(([, simple]) => simple || !this.simple);
      let problem;
      for (const [plan, simple] of ways) try { await this.start(plan, voice, simple); this.simple = simple; problem = null; break; } catch (e) { problem ??= e; }
      if (problem) throw problem;
      this.error = null; this.quiet = 0;
    })().catch((e) => { this.ready = null; this.error = e; this.emit('broken'); throw e; })
      .finally(() => localStorage.removeItem('lantern-loading'));
  }
  /** `simple` leaves out Lantern's own core. */
  async start(plan, voice, simple) {
    this.worker?.terminate(); this.quiet = 0;
    const w = this.worker = new Worker(new URL('../tts-worker.js', import.meta.url), { type: 'module' });
    await new Promise((ok, no) => {
      this.giveUp = no;
      w.onerror = (e) => no(new Error(e.message || 'The voice engine could not start.'));
      // Clips come through a channel of their own, straight from the worker that finishes them.
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = w.onmessage = ({ data }) => {
        if (w !== this.worker) return;
        this.quiet = 0;
        if (data.type === 'progress') this.emit('progress', data);
        else if (data.type === 'ready') { this.device = plan.device; this.core = data.core; w.onerror = (e) => { if (w === this.worker) this.restart(new Error(e.message || 'The voice engine stopped.')); }; this.emit('progress', { loaded: 1, total: 1 }); ok(); }
        else if (data.type === 'load-error') no(new Error(data.message));
        else this.receive(data);
      };
      w.postMessage({ type: 'load', plan, voice, phone: isPhone, simple, port: port2 }, [port2]);
    }).finally(() => { this.giveUp = null; });
  }
  /** Starts the engine again. Lines it was working on are asked for again by order(). */
  restart(why) {
    this.falls++; this.quiet = 0; this.error = why;
    this.simple ||= this.falls > 1;
    this.worker?.terminate(); this.worker = null; this.ready = null; this.device = null;
    const lost = [...this.jobs.values()], over = this.falls >= 3;
    this.jobs.clear();
    for (const j of lost) j.no(over ? why : new Error('again'));
    if (over) { this.falls = 0; this.emit('broken'); }
  }
  receive(d) {
    this.quiet = 0;
    const job = this.jobs.get(d.id);
    if (!job) return;
    this.jobs.delete(d.id);
    if (d.type === 'line-error') { job.no(new Error(d.message)); return; }
    this.heap = d.heap; this.falls = 0; this.made += seconds(d.clip.length); this.spent += d.ms / 1000;
    job.ok(d.clip);
  }
  /** Saves a clip. It can be played at once, even if storage is full. */
  async keep(k, clip) {
    this.loose.set(k, clip); this.sizes.set(k, clip.length); this.emit('made');
    try { for (const gone of await putAudio([[k, clip, ...this.tags.get(k) ?? []]])) this.sizes.delete(gone); this.loose.delete(k); } catch { /* stays in memory */ }
  }
  /** Notes which chapter of which book needs a clip, so it can be deleted after that chapter. */
  tag(k, [b, n]) {
    const t = this.tags.get(k);
    if (t && t[0] === b && t[1] >= n) return;
    this.tags.set(k, [b, n]);
    if (!this.sizes.has(k)) return;                                              // it is saved with the clip
    if (!this.retag.size) setTimeout(() => { const rows = [...this.retag.values()]; this.retag.clear(); tagAudio(rows).catch(() => {}); }, 4000);
    this.retag.set(k, [k, b, n]);
  }
  /** Deletes the clips that only these chapters of a book need. Returns how many there were. */
  async dropThrough(b, chapters) {
    const gone = [];
    for (const [k, [book, n]] of this.tags) if (book === b && chapters.has(n)) gone.push(k);
    for (const k of gone) { this.tags.delete(k); this.retag.delete(k); this.sizes.delete(k); this.loose.delete(k); }
    if (gone.length) await deleteAudio(gone).catch(() => {});
    return gone.length;
  }

  /** How long a line's clip is in seconds, or 0 if it hasn't been made. */
  length(line, voice) { return seconds(this.sizes.get(clipKey(line, voice)) ?? 0); }
  /** Makes the clip for a line, unless it exists or is already being made. The place is [book, chapter]. */
  make(line, voice, place) {
    const k = clipKey(line, voice);
    this.tag(k, place);
    if (this.sizes.has(k)) return Promise.resolve();
    if (!this.making.has(k)) this.making.set(k, this.order(k, line, voice).finally(() => this.making.delete(k)));
    return this.making.get(k);
  }
  async order(k, line, voice) {
    const epoch = this.epoch;
    for (let bad = 0; ;) {
      await this.load(voice);
      if (epoch !== this.epoch) throw new Error('cancelled');
      try {
        const clips = [];
        for (const text of speechParts(line.say)) {
          const part = await new Promise((ok, no) => {
            const id = this.nextId++;
            this.jobs.set(id, { ok, no });
            this.worker.postMessage({ type: 'speak', job: { id, epoch, text, voice, speed: line.rate, pitch: line.pitch, gain: line.gain, energy: line.energy } });
          });
          if (epoch !== this.epoch) throw new Error('cancelled');
          clips.push(part);
        }
        if (clips.length === 1) this.keep(k, clips[0]);
        else {
          const joined = new Uint8Array(clips.reduce((bytes, part) => bytes + part.length, 0));
          let at = 0;
          for (const part of clips) { joined.set(part, at); at += part.length; }
          this.keep(k, joined);
        }
        return;
      } catch (e) {
        if (e.message === 'again') continue;                                 // the engine was restarted
        if (e.message === 'cancelled' || !this.ready) throw e;
        bad++;
        if (bad === 1) continue;
        if (bad === 2) { this.simple = true; const over = this.falls >= 2; this.restart(e); if (over) throw e; continue; }
        const gap = silence(0.4);                                            // one bad line shouldn't stop a book
        this.loose.set(k, gap); this.sizes.set(k, gap.length); this.emit('made');
        return;
      }
    }
  }
  /** Saves clips that another device made. */
  async add(pairs, place) {
    for (const [k, c] of pairs) { this.tag(k, place); this.loose.set(k, c); this.sizes.set(k, c.length); }
    this.emit('made');
    try { for (const gone of await putAudio(pairs.map(([k, c]) => [k, c, ...this.tags.get(k)]))) this.sizes.delete(gone); for (const [k] of pairs) this.loose.delete(k); } catch { /* stay in memory */ }
  }
  /** Reads the clips for [line, voice] pairs. */
  clips(pairs) { return this.read(pairs.map(([l, v]) => clipKey(l, v))); }
  /** Reads clips by name. Stops at the first one that has gone missing. */
  async read(keys) {
    const out = [];
    const held = new Map(keys.map((k) => [k, this.loose.get(k)]));           // taken now, because saving one removes it
    const saved = await getClips(keys.filter((k) => !held.get(k)));
    for (const k of keys) { const c = held.get(k) ?? saved.get(k); if (!c) { this.sizes.delete(k); break; } out.push(c); }
    return out;
  }
  /** Drops work that is waiting, so a skip or a voice change takes effect at once. */
  flush() {
    this.worker?.postMessage({ type: 'cancel', epoch: this.epoch });
    this.epoch++;
    for (const [id, j] of this.jobs) { this.jobs.delete(id); j.no(new Error('cancelled')); }
  }
  forget() { for (const m of [this.sizes, this.loose, this.tags, this.retag]) m.clear(); }
}
