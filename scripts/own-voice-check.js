#!/usr/bin/env node
// Checks "My own script" and "My recording" (src/reels/own-script.js and
// own-voice.js) with no credentials:
//
//   npm run own-voice-check                       # the offline checks below
//   npm run own-voice-check -- --render           # …and build a real reel from a
//                                                 # synthetic recording (espeak-ng)
//   npm run own-voice-check -- --render --whisper # …transcribed by faster-whisper
//                                                 # itself (installs it, and needs
//                                                 # huggingface.co for the model)
//   … --out <dir>                                 # where the MP4 is written
//
//   (a) a recording is lined up with its script: ad-libs, skipped words, a
//       skipped line, a count-in and a sign-off, "um"s, "6,000" for "six thousand"
//   (b) a recording of something else is refused, with a reason
//   (c) "tighten" shortens a long hesitation inside a line; "keep" keeps the
//       recording's own gaps between lines
//   (d) an own script splits into lines as typed; a roundup's into its parts
//   (e) rendered: the reel runs on the recording, a skipped line goes with its
//       shots, and the captions are what was said

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

process.env.R2_VIDEO_PUBLIC_URL = process.env.R2_VIDEO_PUBLIC_URL || 'https://videos.example';

const args = process.argv.slice(2);
const render = args.includes('--render');
const whisper = args.includes('--whisper');
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : process.cwd();

const ov = require('../src/reels/own-voice');
const { splitOwnScript } = require('../src/reels/own-script');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.log(`  ✗ ${name}\n      ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e.message}`); }
}

const LINES = [
  { text: 'A town in Ohio just planted six thousand trees in one weekend.' },
  { text: 'Volunteers from Rallyburg came with shovels and snacks.' },
  { text: 'The local school turned it into a science lesson.' },
  { text: 'Kids measured every sapling and named the oldest oak.' },
  { text: 'Now the river runs clean again!' },
  { text: 'Would you join them?' },
];

// A transcript as Whisper returns it, built from (text, gap-after) pieces.
function transcript(pieces) {
  let t = 0.4;
  const words = [];
  for (const [text, gap] of pieces) {
    for (const w of text.split(/\s+/).filter(Boolean)) {
      const d = 0.18 + w.length * 0.035;
      words.push({ w: ` ${w}`, s: Number(t.toFixed(3)), e: Number((t + d).toFixed(3)) });
      t += d + 0.06;
    }
    t += gap;
  }
  return { words, end: t };
}

async function main() {
  console.log('Own script and own recording');

  // ── (a) lining a recording up with its script ──
  const take = transcript([
    ['Okay, here we go.', 1.4],                                    // count-in
    ['A town in Ohio just planted 6,000 trees in one weekend.', 0.5],
    ['Volunteers from Ralleyburg came with, um,', 1.3],            // a hesitation
    ['shovels and snacks.', 0.6],
    ['The local school turned it into a really fun science lesson.', 0.7], // an ad-lib
    // line 4 ("Kids measured…") skipped altogether
    ['Now the river runs clean.', 0.5],                            // "again" skipped
    ['Would you join them?', 0.8],
    ['Okay, that is it.', 0],                                      // sign-off
  ]);
  const al = ov.alignRecording(LINES, take.words);

  await check('(a) every line said is found, the skipped one is reported', () => {
    assert.deepStrictEqual(al.lines.map(l => l.index), [0, 1, 2, 4, 5]);
    assert.deepStrictEqual(al.dropped, [3]);
  });
  await check('(a) the count-in and the sign-off belong to no line', () => {
    assert.ok(al.lines[0].start > 1.5, `line 1 starts at ${al.lines[0].start}`);
    assert.ok(!/okay/i.test(al.lines[0].said), al.lines[0].said);
    assert.ok(!/that is it/i.test(al.lines[al.lines.length - 1].said), al.lines[al.lines.length - 1].said);
  });
  await check('(a) captions: the script\'s spelling, the ad-lib kept, "um" and skipped words gone', () => {
    const cap = al.lines.map(l => l.caption);
    assert.strictEqual(cap[1], 'Volunteers from Rallyburg came with shovels and snacks.');
    assert.strictEqual(cap[2], 'The local school turned it into a really fun science lesson.');
    assert.strictEqual(cap[3], 'Now the river runs clean!');
    assert.ok(/6,000 trees/.test(cap[0]), cap[0]);
  });
  await check('(a) most of the script is matched', () => assert.ok(al.matchRate > 0.7, al.matchRate));

  // ── (b) the wrong recording ──
  await check('(b) a recording of something else is refused', async () => {
    const other = transcript([['Welcome back to the channel, today we are reviewing a brand new phone and its camera.', 0]]);
    const wrong = ov.alignRecording(LINES, other.words);
    assert.ok(wrong.matchRate < ov.MIN_MATCH, wrong.matchRate);
  });

  // ── (c) pauses ──
  await check('(c) "tighten" cuts the hesitation inside a line down', () => {
    const tight = ov.linePieces(al.lines, true, take.end);
    const loose = ov.linePieces(al.lines, false, take.end);
    assert.strictEqual(tight[1].length, 2, 'line 2 should be two pieces');
    assert.strictEqual(loose[1].length, 1);
    const len = ps => ps.reduce((a, p) => a + p.to - p.from, 0);
    assert.ok(len(loose[1]) - len(tight[1]) > 0.7, `${len(loose[1])} vs ${len(tight[1])}`);
    // No piece reaches into another line.
    tight.forEach((ps, k) => { if (k) assert.ok(ps[0].from >= tight[k - 1][tight[k - 1].length - 1].to - 1e-6); });
  });
  await check('(c) "keep" keeps the recording\'s gaps between lines', () => {
    const gaps = ov.keptGaps(al.lines);
    assert.strictEqual(gaps[gaps.length - 1], null);
    assert.ok(gaps[2] > 0.3 && gaps[2] <= 1.6, String(gaps[2]));
  });

  // ── (d) own script ──
  await check('(d) a reel script: a line per sentence, a run-on split at a comma', () => {
    const lines = splitOwnScript('A town planted six thousand trees. Volunteers came from three counties, bringing shovels, snacks, and a lot of enthusiasm, and the local school even turned it into a science lesson for every kid in town!\nWould you join them?');
    assert.strictEqual(lines.length, 4);
    assert.strictEqual(lines[3].text, 'Would you join them?');
  });
  await check('(d) a roundup script: intro, each story, closing question', () => {
    const lines = splitOwnScript('Three good stories.\n\nOhio planted trees. Lots.\n\nA dog came home.\n\nKids built a library.\n\nWhich one?', { kind: 'roundup', storyCount: 3 });
    assert.deepStrictEqual(lines.map(l => l.part), ['intro', 'story', 'story', 'story', 'story', 'outro']);
    assert.deepStrictEqual(lines.filter(l => l.story).map(l => l.story), [1, 1, 2, 3]);
    assert.throws(() => splitOwnScript('Here are three stories.\n\nOne story about trees.\n\nWhich one made your day?', { kind: 'roundup', storyCount: 3 }), /needs 5 parts/);
  });

  if (render) await renderOne();

  console.log(failures ? `\n${failures} check(s) failed` : '\nAll own-voice checks passed.');
  process.exitCode = failures ? 1 : 0;
}

// ── (e) a real reel from a synthetic recording ──────────────────────────────
async function renderOne() {
  const ff = require('../src/reels/ffmpeg');
  const catalogue = require('../src/reels/r2-catalogue');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'own-voice-check-'));

  // The "editor": espeak-ng reading the script, with a count-in, a long
  // hesitation, an ad-lib, and line 4 skipped.
  try { execFileSync('espeak-ng', ['--version'], { stdio: 'ignore' }); }
  catch { throw new Error('--render needs espeak-ng (apt-get install espeak-ng) to make the test recording'); }
  const said = [
    ['Okay, here we go.', 1.2, null],
    ['A town in Ohio just planted six thousand trees in one weekend.', 0.6, 0],
    ['Volunteers from Rallyburg came with', 1.6, 1],
    ['shovels and snacks.', 0.7, 1],
    ['The local school turned it into a really fun science lesson.', 0.8, 2],
    ['Now the river runs clean again!', 0.6, 4],
    ['Would you join them?', 0.9, 5],
    ['Okay, that is it.', 0.3, null],
  ];
  const parts = [];
  const words = [];
  let t = 0;
  for (const [i, [text, gap]] of said.entries()) {
    const wav = path.join(tmp, `said-${i}.wav`);
    execFileSync('espeak-ng', ['-v', 'en-us', '-s', '165', '-w', wav, text]);
    const d = await ff.ffprobeDuration(wav);
    // Word timings spread over the clip by length: a stand-in for Whisper.
    const ws = text.split(/\s+/);
    const total = ws.reduce((a, w) => a + w.length + 2, 0);
    let c = t + 0.05;
    for (const w of ws) {
      const wd = (d - 0.1) * (w.length + 2) / total;
      words.push({ w: ` ${w}`, s: Number(c.toFixed(3)), e: Number((c + wd * 0.9).toFixed(3)) });
      c += wd;
    }
    parts.push(wav);
    const sil = path.join(tmp, `gap-${i}.wav`);
    await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.002:r=22050:d=${gap}`, '-ac', '1', sil]);
    parts.push(sil);
    t += d + gap;
  }
  const list = path.join(tmp, 'list.txt');
  fs.writeFileSync(list, parts.map(p => `file '${p}'`).join('\n'));
  const recording = path.join(tmp, 'my-take.m4a');
  await ff.ffmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-ar', '44100', '-c:a', 'aac', '-b:a', '128k', recording]);
  console.log(`  test recording: ${t.toFixed(1)}s`);

  // The library: coloured stills; music: a soft chord.
  const LIB = {
    images: ['forest', 'river', 'hands', 'children', 'sunrise', 'city'].map(k => ({ key: `images/${k}.jpg`, keywords: [k] })),
    generic: ['generic/light-01.jpg'],
    tracks: ['audio/bed.mp3'],
    outros: [],
    stocked: new Set(['forest', 'river', 'hands', 'children', 'sunrise', 'city']),
    prefixes: { image: 'images/', generic: 'generic/', audio: 'audio/', outro: 'outro/' },
  };
  const colours = ['0x5A775E', '0x7AAB7F', '0x3E6B8A', '0xB4471A', '0x8A6D3E', '0x6B3E8A'];
  process.env.R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || 'offline';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || 'offline';
  catalogue.loadCatalogue = async () => LIB;
  catalogue.downloadObject = async (key, dest) => {
    if (key.endsWith('.mp3')) {
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=262:duration=20', '-af', 'volume=0.3', dest]);
    } else {
      const c = colours[[...key].reduce((a, ch) => a + ch.charCodeAt(0), 0) % colours.length];
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=${c}:s=1080x1350`, '-frames:v', '1', dest]);
    }
    return dest;
  };

  const keys = LIB.images.map(i => i.key);
  const approved = {
    hook: 'Six Thousand Trees',
    mood: 'hopeful',
    lines: LINES,
    shots: LINES.flatMap((_, i) => [0, 1].map(k => ({
      line: i, key: keys[(i * 2 + k) % keys.length], keywords: [], motion: k ? 'pan-left' : 'push-in', transition: k ? 'cut' : 'dissolve',
    }))),
  };

  const reels = require('../src/reels');
  // Every voice provider unset: the recording must need none of them.
  for (const k of ['OPENROUTER_API_KEY', 'AZURE_SPEECH_KEY', 'ELEVENLABS_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  const started = Date.now();
  const reel = await reels.generateReel(
    { headline: 'Ohio planted trees', url: 'https://example.com' }, { source: 'Example' }, {}, null, approved,
    { recording: { file: recording, pauses: 'tighten', transcriber: whisper ? undefined : async () => ({ words, model: 'offline' }) } }
  );
  const out = path.join(outDir, 'own-voice-check.mp4');
  fs.writeFileSync(out, reel.buffer);
  console.log(`  built ${out} — ${reel.duration.toFixed(1)}s in ${Math.round((Date.now() - started) / 1000)}s${whisper ? ' (faster-whisper)' : ''}`);

  await check('(e) voiced by the recording, no text-to-speech needed', () => {
    assert.strictEqual(reel.voice, 'Your own recording');
    assert.ok(reel.recording && reel.recording.matchRate > 0.7, JSON.stringify(reel.recording));
  });
  await check('(e) the skipped line went, with its shots', () => {
    assert.deepStrictEqual(reel.recording.dropped, [3]);
    assert.strictEqual(reel.lines.length, 5);
    assert.ok(!reel.shots.some(s => s.key === keys[(3 * 2) % keys.length] && s.key === keys[(3 * 2 + 1) % keys.length]));
  });
  await check('(e) the captions are what was said', () => {
    assert.ok(reel.captions.some(c => /really fun science lesson/.test(c)), reel.captions.join(' | '));
    assert.ok(!reel.captions.some(c => /okay/i.test(c)), reel.captions.join(' | '));
  });
  await check('(e) 1080×1920, and the long hesitation tightened', () => {
    const dims = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out]).toString().trim();
    assert.strictEqual(dims, '1080,1920');
    // Recording minus the count-in, sign-off, skipped line and most of the hesitation, plus the end card.
    assert.ok(reel.duration < t + 4, `${reel.duration} vs recording ${t}`);
  });
  fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch(e => { console.error(e); process.exitCode = 1; });
