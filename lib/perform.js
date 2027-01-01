// Decides how each line should be spoken. Reads punctuation, quotes and the words
// around a quote ("he whispered") the way a person reading aloud would.

const SHOUT = /\b(shout|yell|scream|roar|bellow|shriek|holler|thunder|howl|cried out|cry out|cries out|call(?:ed|s)? out|exclaim|barked|barks)\w*/i;
const SOFT = /\b(whisper|murmur|mumbl|breathed|under (?:his|her|their|my) breath|quietly|softly|hushed)\w*/i;
const GRAVE = /\b(growl|snarl|hiss|mutter|coldly|grimly|darkly|warned|threaten)\w*/i;
const BRIGHT = /\b(laugh|chuckl|giggl|grinn|cheer|beam|teas|joked)\w*/i;
const WEARY = /\b(sigh|sobb|wept|groan|wearily|sadly|tiredly)\w*/i;

// energy: how lively the studio voice is, -1 to 1. The rest multiply the normal voice.
export const CUES = {
  narrate: { energy: 0,    rate: 1,    pitch: 1,    gain: 1 },
  title:   { energy: 0.1,  rate: 0.94, pitch: 0.99, gain: 1.03 },
  speaks:  { energy: 0.2,  rate: 1.01, pitch: 1.02, gain: 1.02 },
  shouts:  { energy: 0.9,  rate: 1.07, pitch: 1.12, gain: 1.26 },
  exclaims:{ energy: 0.65, rate: 1.05, pitch: 1.08, gain: 1.14 },
  shocked: { energy: 0.75, rate: 1.07, pitch: 1.11, gain: 1.14 },
  asks:    { energy: 0.35, rate: 1,    pitch: 1.05, gain: 1.03 },
  whispers:{ energy: -0.6, rate: 0.91, pitch: 0.97, gain: 0.72 },
  trails:  { energy: -0.25,rate: 0.87, pitch: 0.97, gain: 0.92 },
  low:     { energy: 0.1,  rate: 0.94, pitch: 0.92, gain: 1 },
  amused:  { energy: 0.5,  rate: 1.03, pitch: 1.06, gain: 1.05 },
  weary:   { energy: -0.35,rate: 0.89, pitch: 0.96, gain: 0.9 },
  thinks:  { energy: -0.15,rate: 0.97, pitch: 0.98, gain: 0.93 },
  notice:  { energy: 0,    rate: 0.97, pitch: 0.95, gain: 1 },
  beat:    { energy: 0,    rate: 0.92, pitch: 0.98, gain: 1 },
};

const ABBR = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|St|Jr|Sr|Prof|Gen|Capt|Lt|Sgt|vs|etc|No|Vol)\.$/;
const LIMIT = 180;                       // Google voices cut off long lines, so keep them short

export function splitSentences(text, offset = 0) {
  const out = [];
  let start = 0;
  const re = /[.!?…]+["”'’)\]]*(?=\s|$)/g;
  for (let m; (m = re.exec(text));) {
    const end = m.index + m[0].length;
    if (m[0] === '.' && ABBR.test(text.slice(start, end))) continue;
    // "Wait... what?" keeps going when the next word is lowercase
    if (/^(?:\.{2,}|…+)$/.test(m[0]) && /^\s+[a-z]/.test(text.slice(end))) continue;
    out.push([start, end]);
    start = end;
  }
  if (start < text.length) out.push([start, text.length]);
  const pieces = [];
  for (let [a, b] of out) {
    while (b - a > LIMIT) {
      const chunk = text.slice(a, a + LIMIT);
      let cut = Math.max(chunk.lastIndexOf(', '), chunk.lastIndexOf('; '), chunk.lastIndexOf(': '), chunk.lastIndexOf('— '));
      if (cut < 50) cut = chunk.lastIndexOf(' ');
      if (cut < 1) cut = LIMIT - 1;
      pieces.push([a, a + cut + 1, true]);
      a += cut + 1;
    }
    pieces.push([a, b, false]);
  }
  return pieces.map(([a, b, soft]) => {
    while (a < b && /\s/.test(text[a])) a++;
    while (b > a && /\s/.test(text[b - 1])) b--;
    return { start: a + offset, end: b + offset, text: text.slice(a, b), soft };
  }).filter((s) => s.text);
}

// Game and system messages come in brackets: [You have gained a level.]
const OPEN = /^\s*[\[【<]/, SHUT = /[\]】>]\s*$/;
const STAT = /^[\p{L}\d][^.!?“”"]{0,40}:\s*\S.{0,80}$/u;            // "Strength: 12", under a message
/** Whether a paragraph is nothing but bracketed text. */
function bracketed(p) {
  for (let q = p, before = ''; ; before = q) { q = q.replace(/[\[【<][^\[\]【】<>]*[\]】>]/g, ''); if (q === before) return !/[\p{L}\p{N}]/u.test(q); }
}
/** Which paragraphs are messages. One message can cover several paragraphs. */
function findNotices(paras) {
  const out = new Set();
  paras.forEach((p, i) => {
    if (out.has(i) || !OPEN.test(p)) return;
    if (bracketed(p)) out.add(i);
    else if (!/[\]】>]/.test(p)) {                                      // it ends further down
      const end = paras.slice(i + 1, i + 25).findIndex((q) => /[\]】>\[【<]/.test(q));
      if (end < 0 || OPEN.test(paras[i + 1 + end]) || !SHUT.test(paras[i + 1 + end])) return;
      for (let k = i; k <= i + 1 + end; k++) out.add(k);
    } else return;
    for (let k = Math.max(...out) + 1; k < paras.length && STAT.test(paras[k]); k++) out.add(k);
  });
  return out;
}
/** A message in the middle of a paragraph. A short name in brackets, such as [Iron Sword], isn't one. */
function splitNotices(span, p) {
  if (span.kind !== 'narration') return [span];
  const out = [];
  let from = span.start;
  for (const m of p.slice(span.start, span.end).matchAll(/[\[【]([^\[\]【】]{12,})[\]】]/g)) {
    if (!/[.!?…]\s*$/.test(m[1])) continue;
    const a = span.start + m.index;
    out.push({ ...span, start: from, end: a }, { kind: 'notice', start: a, end: from = a + m[0].length });
  }
  out.push({ ...span, start: from });
  return out.filter((s) => /[\p{L}\p{N}]/u.test(p.slice(s.start, s.end)));
}

function splitQuotes(p) {
  const spans = [];
  let from = 0, open = false;
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (!open && (c === '“' || c === '"')) {
      if (i > from) spans.push({ kind: 'narration', start: from, end: i });
      from = i; open = true;
    } else if (open && (c === '”' || c === '"')) {
      spans.push({ kind: 'dialogue', start: from, end: i + 1 });
      from = i + 1; open = false;
    }
  }
  if (from < p.length) spans.push({ kind: open ? 'dialogue' : 'narration', start: from, end: p.length });
  return spans.filter((s) => p.slice(s.start, s.end).trim()).flatMap((s) => splitNotices(s, p));
}

const isCaps = (t) => {
  const words = t.match(/[A-Za-z]{2,}/g) || [];
  return words.some((w) => w.length > 3) && words.every((w) => w === w.toUpperCase());
};

function cueFor(text, kind, around) {
  const tail = text.replace(/["”'’)\]\s]+$/, '');
  const shock = /[!?]*(?:\?!|!\?)[!?]*$/.test(tail);
  const bang = /!+$/.test(tail);
  const ask = /\?+$/.test(tail);
  const dots = /(?:\.{2,}|…)$/.test(tail);
  if (kind === 'notice') return 'notice';
  if (kind === 'dialogue') {
    if (SOFT.test(around)) return 'whispers';
    if (SHOUT.test(around) || isCaps(tail) || /!{2,}$/.test(tail)) return 'shouts';
  }
  if (shock) return 'shocked';
  if (bang) return isCaps(tail) ? 'shouts' : 'exclaims';
  if (dots) return 'trails';
  if (kind === 'dialogue') {
    if (WEARY.test(around)) return 'weary';
    if (GRAVE.test(around)) return 'low';
    if (BRIGHT.test(around)) return 'amused';
  }
  if (ask) return 'asks';
  return { dialogue: 'speaks', thought: 'thinks' }[kind] || 'narrate';
}

// Say quantities in groups of three. Never convert the whole string to a JS
// number: doing so would round large balances and game stats.
const SMALL_NUMBERS = 'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(' ');
const TENS = 'zero ten twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const SCALES = ['', 'thousand', 'million', 'billion', 'trillion', 'quadrillion', 'quintillion', 'sextillion', 'septillion', 'octillion', 'nonillion', 'decillion'];
function groupWords(n) {
  if (n < 20) return SMALL_NUMBERS[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? '-' + SMALL_NUMBERS[n % 10] : '');
  return SMALL_NUMBERS[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + groupWords(n % 100) : '');
}
function wholeWords(digits) {
  const parts = [];
  for (let i = digits.length, scale = 0; i > 0; i -= 3, scale++) {
    const n = Number(digits.slice(Math.max(0, i - 3), i));
    if (n) parts.unshift(groupWords(n) + (scale ? ' ' + SCALES[scale] : ''));
  }
  return parts.join(', ');
}
function speakQuantities(text) {
  if (!/\d{4}|\d,\d{3}/.test(text)) return text;
  // Both sides must be large so that dates and small fractions stay intact.
  text = text.replace(/(?<![\p{L}\p{N}./-])(\d[\d,]*)\s*\/\s*(\d[\d,]*\d)(?![\p{L}\p{N}/-])/gu, (pair, a, b) =>
    a.replaceAll(',', '').length >= 4 && b.replaceAll(',', '').length >= 4 ? a + ' out of ' + b : pair);
  return text.replace(/(?:https?:\/\/|www\.)\S+|[+−-]?\$?\d+(?:,\d+)*(?:\.\d+)?%?/gu, (raw, at) => {
    const m = /^([+−-]?)(\$?)([1-9]\d{3,}|[1-9]\d{0,2}(?:,\d{3})+)(?:\.(\d+))?(%?)$/.exec(raw);
    if (!m) return raw; // leave short numbers, leading zeroes and malformed groups alone
    const [, sign, dollar, integer, fraction, percent] = m;
    const digits = integer.replaceAll(',', ''), left = text.slice(0, at), right = text.slice(at + raw.length);
    // Don't pronounce parts of identifiers, telephone numbers, dates or versions as amounts.
    if (digits.length > SCALES.length * 3 || /[\p{L}\p{N}_]$|\d[.:/−-]$/u.test(left) || /^[\p{L}\p{N}_]|^[.:/−-]\d/u.test(right)) return raw;
    if (/^\d{4}$/.test(integer) && /\b(?:in|since|during|year|january|february|march|april|may|june|july|august|september|october|november|december)\s+$/i.test(left) && /^(?:1[5-9]|20)\d{2}$/.test(integer) && !fraction && !dollar && !percent) return raw;
    let spoken = (sign === '+' ? 'plus ' : sign ? 'minus ' : '') + wholeWords(digits);
    if (dollar && (!fraction || fraction.length <= 2)) {
      const cents = Number((fraction || '').padEnd(2, '0'));
      return spoken + ' dollars' + (cents ? ' and ' + groupWords(cents) + (cents === 1 ? ' cent' : ' cents') : '');
    }
    if (fraction) spoken += ' point ' + [...fraction].map(d => SMALL_NUMBERS[Number(d)]).join(' ');
    return spoken + (dollar ? ' dollars' : percent ? ' percent' : '');
  });
}

// What the voice is given. The page keeps showing the original text.
export function sayable(text, names = []) {
  let t = text.replace(/[*_~]+/g, '').replace(/[“”"【】\[\]<>]/g, '')
    .replace(/…+/g, '...').replace(/\.{4,}/g, '...')
    .replace(/\s*[—–]\s*/g, ', ').replace(/([!?])\1+/g, '$1')
    .replace(/([A-Za-z])\1{3,}/g, '$1$1$1');
  t = isCaps(t) ? t.toLowerCase().replace(/(^|[.!?]\s+)([a-z])/g, (m, a, b) => a + b.toUpperCase())
    : t.replace(/\b[A-Z]{5,}\b/g, (w) => w[0] + w.slice(1).toLowerCase());
  for (const [from, to] of names) {
    if (!from) continue;
    t = t.replace(new RegExp(`(?<![\\p{L}\\p{N}])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'giu'), () => to);
  }
  return speakQuantities(t).replace(/\s+/g, ' ').replace(/^[,\s]+/, '').trim();
}

const SCENE = /^[\s*#=~_\-–—·•.◇◆※]{1,}$/;

/**
 * @param {string[]} paragraphs
 * @param {{expressive?:boolean, strength?:number, pace?:number, names?:[string,string][], heading?:string}} o
 */
export function plan(paragraphs, o = {}) {
  const expressive = o.expressive !== false;
  const s = expressive ? (o.strength ?? 1) : 0;
  const pace = o.pace ?? 1;
  const lines = [];
  const push = (p, piece, kind, cue, pause) => {
    const say = sayable(piece.text, o.names);
    if (!/[\p{L}\p{N}]/u.test(say)) return;
    lines.push({ p, start: piece.start, end: piece.end, text: piece.text, say, kind, cue, pause });
  };
  if (o.heading) push(-1, { start: 0, end: o.heading.length, text: o.heading }, 'title', 'title', 750);

  const notices = findNotices(paragraphs);
  let told = false;                                                    // "Notice" is said once for a run of messages
  paragraphs.forEach((para, p) => {
    if (SCENE.test(para)) { if (lines.length) lines.at(-1).pause = 1200; return; }
    const trimmed = para.trim();
    let spans;
    if (notices.has(p)) spans = [{ kind: 'notice', start: 0, end: para.length }];
    else if (/^['‘].*['’]$/s.test(trimmed)) spans = [{ kind: 'thought', start: 0, end: para.length }];
    else spans = splitQuotes(para);
    const first = lines.length;

    spans.forEach((span, k) => {
      let around = '';
      if (span.kind === 'dialogue') {
        // the words right after a quote describe it best, then the words right before
        const next = spans[k + 1], prev = spans[k - 1];
        const after = next?.kind === 'narration' ? para.slice(next.start, next.end).split(/[.!?]/)[0].slice(0, 90) : '';
        const before = prev?.kind === 'narration' ? para.slice(prev.start, prev.end) : '';
        around = after.trim() ? after : /[,:]\s*$/.test(before) ? before.slice(-90) : '';
      }
      const pieces = [];
      for (const piece of splitSentences(para.slice(span.start, span.end), span.start)) {
        const cue = cueFor(piece.text, span.kind, around), before = pieces.at(-1);
        // Short sentences are read together. They sound more natural that way, and take less time to make.
        if (before && before.cue === cue && !before.soft && /narrate|speaks|notice/.test(cue) && piece.end - before.start <= LIMIT && Math.min(before.text.length, piece.text.length) < 60) {
          Object.assign(before, { end: piece.end, soft: piece.soft, text: para.slice(before.start, piece.end) });
        } else pieces.push({ ...piece, cue });
      }
      pieces.forEach((piece, n) => {
        const last = n === pieces.length - 1, { cue } = piece;
        let pause = piece.soft ? 60 : last && k < spans.length - 1 ? 150 : 270;
        if (cue === 'trails') pause += 260;
        const had = lines.length;
        push(p, piece, span.kind, cue, pause);
        if (lines.length === had) return;
        if (span.kind !== 'notice') told = false;
        else if (!told) { told = true; const l = lines.at(-1); if (!/^(?:system\s+)?(?:notice|notification|alert|warning)\b/i.test(l.say)) l.say = 'Notice. ' + l.say; }
      });
    });

    if (lines.length === first) return;
    const only = lines.length - first === 1 ? lines[first] : null;
    if (only && only.cue === 'narrate' && only.say.split(' ').length <= 6) only.cue = 'beat';
    lines.at(-1).pause = Math.max(lines.at(-1).pause, only?.cue === 'beat' ? 760 : 520);
    lines[first].opens = true;
    if (!only) lines.at(-1).closes = true;
  });

  for (const l of lines) {
    const c = CUES[l.cue];
    const amount = l.kind === 'narration' && /shouts|exclaims|shocked/.test(l.cue) ? s * 0.6 : s;
    // People start a paragraph a little higher and settle lower by the end.
    const drift = l.opens && !l.closes ? 0.012 : l.closes ? -0.012 : 0;
    l.energy = Math.max(-1, Math.min(1, c.energy * amount)) || 0;
    l.rate = 1 + (c.rate - 1) * amount;
    l.pitch = 1 + (c.pitch - 1) * amount + drift * Math.min(1, s);
    l.gain = 1 + (c.gain - 1) * amount;
    l.pause = Math.round((expressive ? l.pause : l.kind === 'title' ? 600 : 260) * pace);
  }
  return lines;
}
