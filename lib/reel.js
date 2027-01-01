// Plays Heart and Bella through one <audio> element that never stops on its own.
//
// An iPhone freezes a web app soon after the screen locks, unless an <audio> element
// is playing. Then iOS keeps the app running, and lets it keep working. Web Audio and
// the built-in voices don't count. A file that plays to its end also closes the phone's
// audio session, and a locked phone won't open it again. So the lines are joined into
// one long file with silence after it, and the same element plays silence whenever the
// next line isn't ready.

// Every clip is MP3 at 64 kbps, 24 kHz, mono. That makes each frame 192 bytes and 24 ms,
// so files can be joined end to end and the time of every line is known exactly.
const FRAME = 192, STEP = 0.024;
const quiet = new Uint8Array(FRAME);
quiet.set([0xff, 0xf3, 0x84, 0xc4]);                // a frame header with nothing after it
export const seconds = (bytes) => (bytes / FRAME) * STEP;
const gaps = new Map();
export function silence(sec) {
  const n = Math.max(0, Math.round(sec / STEP));
  if (!gaps.has(n)) { const b = new Uint8Array(n * FRAME); for (let i = 0; i < n; i++) b.set(quiet, i * FRAME); gaps.set(n, b); }
  return gaps.get(n);
}
export const mp3 = (parts) => new Blob(parts, { type: 'audio/mpeg' });

const TAIL = 30;                                    // seconds of silence after the last line

/** Joins clips into one file, and works out when each line starts and stops. */
export function join(items, lead = 0) {
  const parts = [silence(lead)];
  let t = seconds(parts[0].length);
  const marks = items.map(({ n, i, clip, pause }) => {
    const gap = silence(pause), from = t, to = from + seconds(clip.length);
    parts.push(clip, gap); t = to + seconds(gap.length);
    return { n, i, from, to };
  });
  return { parts, marks, end: t };
}

export class Reel {
  audio = new Audio();
  kind = '';                                        // what is loaded: '', 'hold' (silence) or 'read' (lines)
  wants = false;                                    // whether the element should be playing
  marks = []; k = -1; end = 0; rate = 1; seen = 0; over = false;
  spot = null;                                      // where the listener paused, while silence plays

  /** on: line(mark), word(fraction), done(), pulse(), cut(), back(), playing() */
  constructor(on) {
    this.on = on;
    const a = this.audio;
    a.loop = true; a.preload = 'auto';
    a.ontimeupdate = () => this.tick();
    // Something else stopped it: a phone call, or headphones were unplugged.
    a.onpause = () => { if (a.paused && this.wants) { this.wants = false; on.cut(); } };
    a.onplay = () => { if (!this.wants) { this.wants = true; on.back(); } };
    a.onplaying = () => on.playing();
  }
  get current() { return this.kind === 'read' ? this.marks[this.k] : undefined; }

  load(blob, kind) {
    const a = this.audio, old = this.url;
    this.kind = kind; this.spot = null; this.seen = 0; this.k = -1; this.over = false;
    a.pause();                                      // pausing is safe, only reaching the end is not
    a.src = this.url = URL.createObjectURL(blob);
    a.defaultPlaybackRate = a.playbackRate = kind === 'read' ? this.rate : 1;
    this.start();
    if (old) URL.revokeObjectURL(old);
  }
  start() {
    this.wants = true;
    this.audio.play().catch((e) => { if (e.name === 'NotAllowedError' && this.wants) { this.wants = false; this.on.cut(); } });
  }
  /** Plays silence, which keeps the app alive while there is nothing to read yet. */
  hold() { if (this.kind !== 'hold' || this.audio.paused) { this.marks = []; this.load(this.still ??= mp3([silence(TAIL)]), 'hold'); } }
  read(items, lead) {
    const { parts, marks, end } = join(items, lead);
    this.marks = marks; this.end = end;
    this.load(mp3([...parts, silence(TAIL)]), 'read');
  }
  /** Silence still owed from the pause after the last line. */
  get left() { return this.kind === 'read' ? Math.max(0, this.end - this.audio.currentTime - 0.08) : 0; }

  tick() {
    const a = this.audio, t = a.currentTime;
    this.on.pulse();
    if (this.kind !== 'read') return;
    if (this.spot !== null) { if (t < this.end || t > this.end + TAIL - 8) a.currentTime = this.end + 1; return; }
    if (t >= this.marks.at(-1).to || t < this.seen - 1) {       // the second case is the file starting again
      if (!this.over) { this.over = true; this.on.done(); }
      return;
    }
    this.seen = t;
    let k = this.marks.length - 1;
    while (k > 0 && this.marks[k].from > t) k--;
    if (k !== this.k) { this.k = k; this.on.line(this.marks[k]); }
    const m = this.marks[k];
    if (t >= m.from && t <= m.to) this.on.word((t - m.from) / (m.to - m.from));
  }
  /** Moves to a line that is already in the file. */
  jump(n, i) {
    const k = this.kind === 'read' ? this.marks.findIndex((m) => m.n === n && m.i === i) : -1;
    if (k < 0) return false;
    this.k = k; this.over = false; this.seen = this.marks[k].from;
    if (this.spot !== null) this.spot = this.seen; else this.audio.currentTime = this.seen;
    return true;
  }
  setRate(r) { this.rate = r; if (this.kind === 'read') this.audio.defaultPlaybackRate = this.audio.playbackRate = r; }
  pause() { this.wants = false; this.audio.pause(); }
  /** A pause on a locked phone. iOS drops an app about 10 seconds after a real one, so this plays silence. */
  park() { if (this.kind === 'read') { this.spot = this.audio.currentTime; this.audio.currentTime = this.end + 1; } }
  resume() {
    if (this.spot !== null) { this.audio.currentTime = this.seen = this.spot; this.spot = null; }
    this.start();
  }
  /** Forgets the lines without stopping the element. */
  drop() { this.kind = ''; this.marks = []; this.k = -1; this.spot = null; }
  clear() { this.drop(); this.pause(); }
}
