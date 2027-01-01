// Run with: node --test test/run.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { plan, sayable, splitSentences } from '../lib/perform.js';
import { openZips, readFolder, vague } from '../lib/folder.js';
import { readFile, splitChapters, headingOf, gaps, buildEpub, zip, htmlToText } from '../lib/files.js';

const cues = (p, o) => plan([p], o).map((l) => l.cue);
const enc = (s) => new TextEncoder().encode(s).buffer;

test('exclamations, shouts, questions and whispers get different deliveries', () => {
  assert.deepEqual(cues('“Woah!”'), ['exclaims']);
  assert.deepEqual(cues('“Get down!” he shouted.'), ['shouts', 'narrate']);
  assert.deepEqual(cues('“Stay close,” she whispered.'), ['whispers', 'narrate']);
  assert.deepEqual(cues('“Where is it?”'), ['asks']);
  assert.deepEqual(cues('“You did WHAT?!”'), ['shocked']);
  assert.deepEqual(cues('“I thought…”'), ['trails']);
  assert.deepEqual(cues('“RUN AWAY!”'), ['shouts']);
  assert.deepEqual(cues('[The door has been unlocked.]'), ['notice']);
  assert.deepEqual(cues('He leaned in and whispered, “Not yet.”').at(-1), 'whispers');
});

test('a tag only colours the quote it belongs to', () => {
  assert.deepEqual(cues('“Go!” he yelled. She looked up. “Why?”'), ['shouts', 'narrate', 'asks']);
});

test('exclaimed lines are higher, faster and louder; plain mode is flat', () => {
  const [a] = plan(['“Woah!”']);
  assert.ok(a.pitch > 1.05 && a.rate > 1 && a.gain > 1.1 && a.energy > 0.5);
  for (const l of plan(['“Woah!” he shouted. “Why?” she whispered.'], { expressive: false })) {
    assert.deepEqual([l.pitch, l.rate, l.gain, l.energy], [1, 1, 1, 0]);
  }
});

test('notices are announced once for each run', () => {
  const says = (...p) => plan(p).map((l) => l.say);
  assert.deepEqual(says('[The door has been unlocked.]'), ['Notice. The door has been unlocked.']);
  assert.deepEqual(says('[You gained a level.]', '[Strength has risen by 2.]', 'He smiled.', '[A new quest is here.]'),
    ['Notice. You gained a level.', 'Strength has risen by 2.', 'He smiled.', 'Notice. A new quest is here.']);
  assert.deepEqual(plan(['[Old Lamp]', 'Grade: Rare', 'Weight: 3', 'It was heavy.']).map((l) => l.kind), ['notice', 'notice', 'notice', 'narration']);
  assert.deepEqual(plan(['[Quest: The Lift', 'Reach the top floor.', 'Reward: none]', 'He read it.']).map((l) => l.kind), ['notice', 'notice', 'notice', 'narration']);
  assert.deepEqual(plan(['The bell rang. [The night lift has arrived.] Mara looked up.']).map((l) => l.kind), ['narration', 'notice', 'narration']);
  assert.deepEqual(says('[Notice: the lift is closed.]'), ['Notice: the lift is closed.']);
  // The name of a thing isn't a message.
  assert.deepEqual(plan(['He picked up the [Old Lamp] and left.', '[Mara] waved at [Tobin].']).map((l) => l.kind), ['narration', 'narration']);
});

test('short sentences are read together, long ones are not', () => {
  assert.equal(plan(['It was cold. He waited. Nobody came.']).length, 1);
  const p = 'It was cold. ' + 'He waited by the gate for an hour, and then for another, while the lamps went out along the street. '.repeat(3).trim();
  const l = plan([p]);
  assert.ok(l.length === 3 && l.every((x) => x.text.length <= 180));
  for (const x of l) assert.equal(p.slice(x.start, x.end), x.text);
});

test('line offsets point at the original text', () => {
  const p = 'Mr. Hale stopped. “Wait... what is that?” he asked, turning. It was 3.5 metres tall!';
  for (const l of plan([p])) assert.equal(p.slice(l.start, l.end), l.text);
  assert.equal(plan([p])[0].text, 'Mr. Hale stopped.');
  const q = 'Ann ran. [The gate has been closed.] She stopped, and looked back. “No.”';
  for (const l of plan([q])) assert.equal(q.slice(l.start, l.end), l.text);
});

test('no words are lost and no line is over the cut-off limit', () => {
  const p = ('The rain kept on, and the river, which nobody had measured in years, came up over the lower step ' .repeat(6)).trim() + '.';
  const parts = splitSentences(p);
  assert.ok(parts.every((x) => x.text.length <= 180));
  assert.equal(parts.map((x) => x.text).join(' ').replace(/\s+/g, ' '), p);
});

test('text is cleaned for speech', () => {
  assert.equal(sayable('“Nooooooo!!!”'), 'Nooo!');
  assert.equal(sayable('STOP RIGHT THERE!'), 'Stop right there!');
  assert.equal(sayable('Ilsabet waved.', [['Ilsabet', 'Ilza bet']]), 'Ilza bet waved.');
});

test('headings', () => {
  assert.deepEqual(headingOf('Chapter 1614'), { n: 1614, title: '' });
  assert.deepEqual(headingOf('Chapter 12: The Lift'), { n: 12, title: 'The Lift' });
  assert.deepEqual(headingOf('My Book - Chapter 7 - Rain'), { n: 7, title: 'Rain' });
  assert.equal(headingOf('Chapter 3 was the hardest one to write.'), null);
  assert.equal(headingOf('He reached 12 metres.'), null);
});

test('repeated headings become one chapter and gaps are found', () => {
  const c = splitChapters('Chapter 1\nChapter 1: Start\nHello there.\nChapter 2\nMore.\nChapter 5\nEnd.');
  assert.deepEqual(c.map((q) => [q.n, q.title]), [[1, 'Start'], [2, ''], [5, '']]);
  assert.deepEqual(gaps(c.map((q) => q.n)), [[3, 4]]);
});

test('a 2,059 chapter text file loads in order with nothing missing', async () => {
  const body = 'A line of filler for the size test, long enough to matter.\n'.repeat(120);
  const text = Array.from({ length: 2059 }, (_, i) => `Chapter ${i + 1}\n${body}`).join('\n');
  const t = performance.now();
  const { chapters } = await readFile('big.txt', enc(text));
  assert.equal(chapters.length, 2059);
  assert.ok(chapters.every((c, i) => c.n === i + 1 && c.paras.length === 120));
  assert.deepEqual(gaps(chapters.map((c) => c.n)), []);
  console.log(`   ${(text.length / 1e6).toFixed(1)} MB read in ${Math.round(performance.now() - t)} ms`);
});

test('EPUB written here opens again unchanged', async () => {
  const src = [{ n: 1, title: 'A & B', paras: ['“Hi,” she said.', 'x < y'] }, { n: 2, title: '', paras: ['Second.'] }];
  const blob = await buildEpub('My <Book>', src);
  const back = await readFile('b.epub', await blob.arrayBuffer());
  assert.equal(back.title, 'My <Book>');
  assert.deepEqual(back.chapters, src);
});

test('locked ebooks are refused with a clear reason', async () => {
  const blob = await zip([['META-INF/encryption.xml', '<encryption><enc:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></encryption>']]);
  await assert.rejects(readFile('x.epub', await blob.arrayBuffer()), /locked by the store/);
});

test('html is stripped safely', () => {
  assert.equal(htmlToText('<p>One&nbsp;&amp; two</p><script>bad()</script><p>Three<br>four</p>'), 'One & two\nThree\nfour');
});

// Builds an EPUB the way other tools do, so the reader isn't only tested on its own files.
const foreign = (docs, ncx) => zip([
  ['mimetype', 'application/epub+zip', true],
  ['META-INF/container.xml', '<container><rootfiles><rootfile full-path="OEBPS/content.opf"/></rootfiles></container>'],
  ['OEBPS/content.opf', `<package><metadata><dc:title>Filler</dc:title></metadata><manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>${docs.map((_, i) => `<item id="d${i}" href="Text/d%20${i}.xhtml" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine toc="ncx">${docs.map((_, i) => `<itemref idref="d${i}"/>`).join('')}</spine></package>`],
  ['OEBPS/toc.ncx', `<ncx><navMap>${ncx.map((t, i) => `<navPoint><navLabel><text>${t}</text></navLabel><content src="Text/d%20${i}.xhtml"/></navPoint>`).join('')}</navMap></ncx>`],
  ...docs.map((d, i) => [`OEBPS/Text/d ${i}.xhtml`, `<html><head><title>x</title></head><body>${d}</body></html>`]),
]).then((b) => b.arrayBuffer());
const filler = '<p>A line of filler, long enough to count as a real chapter.</p>'.repeat(6);

test('EPUB chapters numbered only on the contents page are found', async () => {
  const { chapters } = await readFile('a.epub', await foreign([filler, filler], ['Chapter 41: Rain', 'Chapter 42']));
  assert.deepEqual(chapters.map((c) => [c.n, c.title, c.paras.length]), [[41, 'Rain', 6], [42, '', 6]]);
});

test('EPUB headings like "1614. The Gate" keep their numbers, and extra pages are skipped', async () => {
  const { chapters } = await readFile('a.epub', await foreign([`<h1>About</h1>${filler}`, `<h1>1614. The Gate</h1>${filler}`, `<h1>1615 The Wall</h1>${filler}`], []));
  assert.deepEqual(chapters.map((c) => [c.n, c.title]), [[1614, 'The Gate'], [1615, 'The Wall']]);
});

test('a 2,059 chapter EPUB opens in order and reports progress', async () => {
  const body = '<p>A line of filler for the size test, long enough to matter.</p>'.repeat(120);
  const file = await foreign(Array.from({ length: 2059 }, (_, i) => `<h2>Chapter ${i + 1}</h2>${body}`), []);
  const seen = [], t = performance.now();
  const { chapters } = await readFile('big.epub', file, 1, (p) => seen.push(p));
  assert.equal(chapters.length, 2059);
  assert.ok(chapters.every((c, i) => c.n === i + 1 && c.paras.length === 120));
  assert.ok(seen.length > 50 && seen.every((p) => p < 1));
  console.log(`   2,059 chapter EPUB opened in ${Math.round(performance.now() - t)} ms`);
});

// ---- folders ----
const file = (path, text) => ({ path, read: async () => enc(text) });
const para = (i) => `This is the text of part ${i}. ` + 'It goes on for a while so that it counts as a chapter. '.repeat(4);

test('a folder of 2,059 numbered folders, each with one file called index, becomes 2,059 chapters', async () => {
  const list = Array.from({ length: 2059 }, (_, i) => file(`2/${i + 1}/index`, `${para(i + 1)}\nSecond line ${i + 1}.\nNext chapter`)).sort(() => 0.5 - Math.random());
  const { title, chapters, notes } = await readFolder(list);
  assert.equal(chapters.length, 2059);
  assert.ok(chapters.every((c, i) => c.n === i + 1 && c.paras.length === 2 && c.paras[1] === `Second line ${i + 1}.`), 'in order, with the repeated link left out');
  assert.deepEqual([title, notes, vague(title)], ['2', [], true]);
});

test('a second folder beside it is added after, and copies are skipped', async () => {
  const list = Array.from({ length: 30 }, (_, i) => file(`book/2/${i + 1}/index.html`, `<h1>x</h1><p>${para(i + 1)}</p>`));
  const more = await readFolder([...list, file('book/3/1/index.html', '<p>Something else entirely.</p>')]);
  assert.deepEqual([more.chapters.length, more.chapters.at(-1).n, more.chapters.at(-1).paras[0], more.title, vague(more.title)], [31, 31, 'Something else entirely.', 'book', true]);
  assert.match(more.notes[0], /1 file had no clear chapter number/);
  const twice = await readFolder([...list, file('book/3/1/index.html', `<h1>x</h1><p>${para(1)}</p>`)]);
  assert.equal(twice.chapters.length, 30); assert.match(twice.notes[0], /1 file was a copy/);
});

test('headings win over file names, and file names win over headings that repeat', async () => {
  const a = await readFolder([file('Lamp/a.txt', `My Book\nChapter 12: Rain\nChapter 12\n${para(1)}\nChapter 13: Snow`), file('Lamp/b.txt', `Chapter 13: Snow\n${para(2)}`)]);
  assert.deepEqual(a.chapters.map((c) => [c.n, c.title, c.paras.length]), [[12, 'Rain', 1], [13, 'Snow', 1]]);
  const b = await readFolder(['001 The Gate.md', '002 The Wall.md', '010 The Lift.md'].map((n, i) => file('Lamp/' + n, `Chapter 5\n${para(i)}`)));
  assert.deepEqual(b.chapters.map((c) => [c.n, c.title]), [[1, 'The Gate'], [2, 'The Wall'], [10, 'The Lift']]);
});

test('volumes that restart at 1 are put in order, and other files are ignored', async () => {
  const list = [];
  for (const v of [2, 1, 10]) for (let c = 1; c <= 12; c++) list.push(file(`Saga/vol ${v}/ch ${c}.txt`, para(v * 100 + c)));
  list.push(file('Saga/cover.jpg', 'x'), file('Saga/.DS_Store', 'x'), file('__MACOSX/Saga/._1.txt', 'x'), file('Saga/vol 1/empty.txt', ' '));
  const { chapters, notes } = await readFolder(list);
  assert.equal(chapters.length, 36);
  assert.deepEqual([0, 12, 24].map((i) => chapters[i].paras[0].match(/part (\d+)/)[1]), ['101', '201', '1001']);
  assert.match(notes.join(), /1 file had no text: empty.txt/);
});

test('a file holding several full chapters is split, and a zip counts as a folder', async () => {
  const many = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `Chapter ${a + i}: T${a + i}\n${(para(a + i) + '\n').repeat(4)}`).join('\n');
  const z = await zip([['Tale/1-3.txt', many(1, 3)], ['Tale/4-6.txt', many(4, 6)], ['__MACOSX/Tale/._1-3.txt', 'x']]);
  const { chapters, title } = await readFolder(await openZips([{ path: 'Tale.zip', read: () => z.arrayBuffer() }]));
  assert.deepEqual(chapters.map((c) => [c.n, c.title]), [1, 2, 3, 4, 5, 6].map((n) => [n, 'T' + n]));
  assert.equal(title, 'Tale');
});

import { SleepTimer } from '../lib/sleep-timer.js';
function countdown(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const timer = new SleepTimer(() => { timer.stops++; timer.pause(); });
  timer.stops = 0;
  return timer;
}
test('minutes count playback, not pauses; voice handoff keeps the deadline', (t) => {
  const timer = countdown(t), clock = t.mock.timers;
  timer.set(10, false); clock.tick(700000);
  timer.resume(); clock.tick(240000); timer.pause(); clock.tick(1800000);
  timer.resume(); clock.tick(359999); timer.resume();
  assert.equal(timer.stops, 0);
  clock.tick(1);
  assert.equal(timer.stops, 1);
  assert.equal(timer.deadline, 0);
  assert.equal(timer.remaining, 600000);
  timer.resume(); clock.tick(600000);
  assert.equal(timer.stops, 2);
});
test('minutes: catch up after suspension before another audio event', (t) => {
  const timer = countdown(t);
  timer.set(1, true); t.mock.timers.setTime(61000);
  assert.equal(timer.check(), true);
  assert.equal(timer.check(), false);
  t.mock.timers.tick(1);
  assert.equal(timer.stops, 1);
});
test('minutes: typing replaces the alarm and Never cancels it', (t) => {
  const timer = countdown(t);
  timer.set(1, true); timer.set(12, true); t.mock.timers.tick(60000);
  assert.equal(timer.stops, 0);
  timer.set(0, true); timer.resume(); t.mock.timers.tick(720000);
  assert.equal(timer.stops, 0);
});

import { speechParts, BrowserEngine, StudioEngine, clipKey } from '../lib/voices.js';

test('spoken quantities keep exact place values with or without commas', () => {
  const words = 'thirty-three billion, three hundred thirty million';
  assert.equal(sayable('33330000000'), words);
  assert.equal(sayable('33,330,000,000'), words);
  assert.equal(sayable('3333333333'), 'three billion, three hundred thirty-three million, three hundred thirty-three thousand, three hundred thirty-three');
  assert.equal(sayable('1000000000000000001'), 'one quintillion, one');
  assert.equal(sayable('1000010000005'), 'one trillion, ten million, five');
  assert.equal(sayable('19,040,016'), 'nineteen million, forty thousand, sixteen');
  assert.equal(sayable('1,000 and 8000'), 'one thousand and eight thousand');
  assert.equal(sayable('1,000,000.05%'), 'one million point zero five percent');
  assert.equal(sayable('$32,000.50'), 'thirty-two thousand dollars and fifty cents');
  assert.equal(sayable('-2,000,000,000'), 'minus two billion');
  assert.equal(sayable('+4000 XP'), 'plus four thousand XP');
  assert.equal(sayable('HP: 100000/200000'), 'HP: one hundred thousand out of two hundred thousand');
});

test('numbers change the audio key, not printed text or notices', () => {
  const para = '[Damage: 33330000000]';
  for (const expressive of [true, false]) {
    const [line] = plan([para], { expressive });
    assert.equal(line.text, para);
    assert.equal(para.slice(line.start, line.end), para);
    assert.equal(line.say, 'Notice. Damage: thirty-three billion, three hundred thirty million');
    assert.notEqual(clipKey(line,'af_heart'), clipKey({...line, say:'Notice. Damage: 33330000000'},'af_heart'));
  }
  const original = 'A12345678, 00123456, 10000th, 12/31/2026, 2026-12-31, 555-123-4567, 9:30, 3.1415926, v1.23456.78, in 2026.';
  assert.equal(sayable(original), original);
  assert.equal(sayable('https://example.com/1234567'), 'https://example.com/1234567');
  assert.equal(sayable('1234567', [['1234567','my code']]), 'my code');
});

test('both voices read every part of an expanded line and store a single studio clip', async () => {
  const text = 'You gained 3333333333 coins, then 3333333333 more. The end.';
  const lines = plan([text]);
  assert.equal(lines.length, 1);
  const [line] = lines, parts = speechParts(line.say);
  assert.equal(line.text, text);
  assert.ok(parts.length > 1 && parts.every(p => p.length <= 180));
  assert.equal(parts.join(' '), line.say);
  const browser = new BrowserEngine(), heard = [];
  browser.once = async l => { heard.push(l.say); return 'done'; };
  assert.equal(await browser.say({...line,pause:0},{rate:1}), 'done');
  assert.deepEqual(heard, parts);
  const studio = Object.create(StudioEngine.prototype), jobs = [], saved = [];
  Object.assign(studio,{epoch:0,jobs:new Map(),nextId:1,load:async()=>{},made:0,spent:0});
  studio.keep = (key, clip) => saved.push([key, ...clip]);
  studio.worker = { postMessage({job}) {
    jobs.push(job.text);
    studio.receive({id:job.id, ms:1, clip:Uint8Array.of(jobs.length)});
  }};
  await studio.order('combined',line,'af_heart');
  assert.deepEqual(jobs,parts);
  assert.deepEqual(saved,[['combined',...parts.map((_,i)=>i+1)]]);
});
