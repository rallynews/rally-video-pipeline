#!/usr/bin/env node
// Checks "My video" (src/reels/own-video.js): the editor's own video, voiced
// as an own recording is and shown in a corner. No credentials needed.
//
//   npm run own-video-check                          # the offline checks below
//   npm run own-video-check -- --render --portrait <photo.jpg>
//       …and build a reel (cut-out, bottom right) and a Joyscroll Game (circle,
//       bottom left) from a synthetic camera clip: the photo, gently moving,
//       stamped with its own clock, and espeak-ng reading the script. Needs
//       espeak-ng, and for the cut-out MediaPipe (installed on first use) and
//       libEGL (apt-get install libegl1 libgles2). Writes own-video-check-*.mp4
//       and a few frames (*.png) to --out <dir> (default: here).
//
//   (f) the picture follows the voice: each line plays the footage it was
//       said in, a pause plays what followed it (slowed at most 2.5×), the
//       lead-in what came before, and the whole is exactly as long as asked
//   (g) the layout: corners, styles, unknown options fall back to defaults
//   (h) rendered: a reel and a game with the editor in the corner, voiced by
//       the video's own sound, still 1080×1920; the game with no narration
//       typed (what was said becomes it) and a take too long for 30 seconds
//       (the game played twice)
//   (i) a narration too long for 30 seconds: a longer video, the game slowed
//       or played again, never past a minute

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const { execFileSync } = require('child_process');

process.env.R2_VIDEO_PUBLIC_URL = process.env.R2_VIDEO_PUBLIC_URL || 'https://videos.example';

const args = process.argv.slice(2);
const render = args.includes('--render');
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : process.cwd();
const portrait = args.includes('--portrait') ? args[args.indexOf('--portrait') + 1] : null;

const ov = require('../src/reels/own-video');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.log(`  ✗ ${name}\n      ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e.message}`); }
}

const near = (a, b, eps = 0.002) => Math.abs(a - b) <= eps;

async function main() {
  console.log('My video');

  // ── (f) which footage plays when ──
  // Two lines; line 0 said in two pieces (a hesitation cut out), line 1 after
  // a 0.15s pause in the recording but given 0.5s in the reel.
  const pieces = [
    [{ from: 1.2, to: 2.4 }, { from: 3.4, to: 4.0 }],
    [{ from: 4.15, to: 5.5 }],
  ];
  const durations = [1.8, 1.35];
  const segments = [
    { type: 'silence', duration: 0.3 },
    { type: 'voice', index: 0 },
    { type: 'silence', duration: 0.5 },
    { type: 'voice', index: 1 },
    { type: 'silence', duration: 0.6 },
  ];
  const total = 0.3 + 1.8 + 0.5 + 1.35 + 0.6 + 1.0;   // padded a second past the voice
  const plan = ov.pipPlan(segments, durations, pieces, 7.0, total);

  await check('(f) the lead-in plays what came just before the first word', () => {
    assert.deepStrictEqual(plan[0], { from: 0.9, to: 1.2, dur: 0.3 });
  });
  await check('(f) a line plays its own pieces, in proportion to its clip', () => {
    assert.ok(near(plan[1].from, 1.2) && near(plan[1].to, 2.4) && near(plan[1].dur, 1.2), JSON.stringify(plan[1]));
    assert.ok(near(plan[2].from, 3.4) && near(plan[2].to, 4.0) && near(plan[2].dur, 0.6), JSON.stringify(plan[2]));
  });
  await check('(f) a pause plays what followed the line, never the next line', () => {
    // Only 0.15s of real pause before line 1: that is all it may use.
    assert.deepStrictEqual(plan[3], { from: 4.0, to: 4.15, dur: 0.5 });
    assert.ok(near(plan[4].from, 4.15) && near(plan[4].to, 5.5));
  });
  await check('(f) the end runs on past the last word, and the total is exact', () => {
    const sum = plan.reduce((n, p) => n + p.dur, 0);
    assert.ok(near(sum, total, 0.005), `${sum} vs ${total}`);
    const tail = plan.slice(-2);
    assert.ok(near(tail[0].from, 5.5) && near(tail[1].from, tail[0].to), JSON.stringify(tail));
  });
  await check('(f) once the footage runs out, the picture stops rather than freezing', () => {
    // A game plays on for ten seconds after the last word: the face-cam goes
    // a moment after it, not ten seconds of a held frame later.
    const game = ov.pipPlan(segments, durations, pieces, 5.8, 15);
    const voiceEnd = 0.3 + 1.8 + 0.5 + 1.35;
    const live = ov.liveUntil(game);
    assert.ok(live > voiceEnd && live < voiceEnd + 1.2, `${live} vs voice end ${voiceEnd}`);
    assert.ok(near(ov.liveUntil(plan), total, 0.01), String(ov.liveUntil(plan)));
  });
  await check('(f) footage never runs past the end of the recording', () => {
    const short = ov.pipPlan(segments, durations, pieces, 5.6, total);
    assert.ok(short.every(p => p.to <= 5.6 && p.from <= p.to), JSON.stringify(short));
  });

  // ── (g) layout ──
  await check('(g) corners and styles, and defaults for anything unknown', () => {
    assert.deepStrictEqual(ov.pipOptions({}), { corner: 'bottom-right', style: 'cutout' });
    assert.deepStrictEqual(ov.pipOptions({ corner: 'top', style: 'square' }), { corner: 'bottom-right', style: 'cutout' });
    const right = ov.pipBox({ corner: 'bottom-right' });
    const left = ov.pipBox({ corner: 'bottom-left' });
    assert.strictEqual(right.y + right.h, 1920);              // a cut-out stands on the bottom edge
    assert.ok(left.x < 100 && right.x + right.w > 1000);
    const circle = ov.pipBox({ style: 'circle' });
    assert.strictEqual(circle.w, circle.h);
    // Both clear of the captions, which are lifted to 720px from the bottom.
    assert.ok(right.y >= 1920 - 720 && circle.y >= 1920 - 720, `${right.y} ${circle.y}`);
  });
  await check('(g) on a game, the face-cam stays below the captions', () => {
    const { GAME_PIP } = require('../src/joyscroll');
    for (const style of ov.STYLES) {
      const box = ov.pipBox({ style }, GAME_PIP);
      assert.ok(box.y > 1400, `${style}: ${box.y}`);        // captions end about y = 1390
    }
  });

  // ── (i) long narrations ──
  const gamePlan = require('../src/joyscroll/plan');
  const joyword = { type: 'joyword', word: 'grace', definition: 'x' };
  await check('(i) up to 30 seconds nothing changes', () => {
    const s = gamePlan.buildScript(joyword, { voiceSeconds: 20 });
    assert.strictEqual(s.mode, 'fit');
    assert.ok(s.total <= 30 && !s.loop);
  });
  await check('(i) a little over: the game slows down to fill a longer video', () => {
    const s = gamePlan.buildScript(joyword, { voiceSeconds: 32 });
    assert.strictEqual(s.mode, 'slow');
    assert.ok(near(s.total, 0.5 + 32 + 0.6, 0.01), String(s.total));
    assert.ok(s.pace > 1 && s.pace <= 2, String(s.pace));
  });
  await check('(i) far over: played again rather than dragging', () => {
    const s = gamePlan.buildScript(joyword, { voiceSeconds: 45 });
    assert.strictEqual(s.mode, 'loop');
    assert.strictEqual(s.loop.plays, 2);
    assert.ok(near(s.loop.cycle * 2, s.endAt, 0.01));
    const cues = gamePlan.sfxCues(s);
    const keys = cues.filter(c => c.sfx === 'key');
    assert.ok(keys.some(c => c.t > s.loop.cycle), 'the second play has its sounds');
    assert.strictEqual(cues.filter(c => c.t > s.endAt).length, 1, 'one pop for the end card');
  });
  await check('(i) "play it again" chosen: played again even when slowing would do', () => {
    assert.strictEqual(gamePlan.buildScript(joyword, { voiceSeconds: 32 }).mode, 'slow');
    const s = gamePlan.buildScript(joyword, { voiceSeconds: 32, overflow: 'loop' });
    assert.strictEqual(s.mode, 'loop');
    assert.ok(s.pace >= 0.75, String(s.pace));
  });
  await check('(i) over a minute is refused, with the reason', () => {
    assert.throws(() => gamePlan.buildScript(joyword, { voiceSeconds: 62 }), /too long even for a 60-second video/);
  });

  if (render) await renderBoth();

  console.log(failures ? `\n${failures} check(s) failed` : '\nall own-video checks passed');
  process.exit(failures ? 1 : 0);
}

// ── (h) a reel and a game from a synthetic camera clip ──────────────────────

// espeak-ng reading `said` ([text, gap-after]) as one take, with word times
// spread by length (a stand-in for Whisper).
async function synthTake(tmp, said, name) {
  const ff = require('../src/reels/ffmpeg');
  const parts = [];
  const words = [];
  let t = 0;
  for (const [i, [text, gap]] of said.entries()) {
    const wav = path.join(tmp, `${name}-said-${i}.wav`);
    execFileSync('espeak-ng', ['-v', 'en-us', '-s', '160', '-w', wav, text]);
    const d = await ff.ffprobeDuration(wav);
    const ws = text.split(/\s+/);
    const len = ws.reduce((a, w) => a + w.length + 2, 0);
    let c = t + 0.05;
    for (const w of ws) {
      const wd = (d - 0.1) * (w.length + 2) / len;
      words.push({ w: ` ${w}`, s: Number(c.toFixed(3)), e: Number((c + wd * 0.9).toFixed(3)) });
      c += wd;
    }
    parts.push(wav);
    const sil = path.join(tmp, `${name}-gap-${i}.wav`);
    await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `anoisesrc=color=pink:amplitude=0.002:r=22050:d=${gap}`, '-ac', '1', sil]);
    parts.push(sil);
    t += d + gap;
  }
  const list = path.join(tmp, `${name}-list.txt`);
  fs.writeFileSync(list, parts.map(p => `file '${p}'`).join('\n'));
  const wav = path.join(tmp, `${name}-take.wav`);
  await ff.ffmpeg(['-y', '-f', 'concat', '-safe', '0', '-i', list, '-ar', '48000', wav]);

  // The "camera": the photo, slowly swaying, with its own clock stamped on it,
  // filmed landscape at 25 fps and saved as a browser would (WebM), so the
  // normalising (crop, rotate, frame rate) is exercised too.
  const video = path.join(tmp, `${name}.webm`);
  await ff.ffmpeg(['-y', '-loop', '1', '-framerate', '25', '-i', portrait, '-i', wav,
    '-filter_complex',
    `[0:v]scale=1280:-2,crop=1280:720:0:(ih-720)*0.3,` +
    `crop=1180:664:50+50*sin(t*1.3):28+28*cos(t*0.9),scale=1280:720,` +
    `drawtext=fontfile=/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf:text='%{pts\\:flt}':` +
    `x=(w-tw)/2:y=h*0.66:fontsize=64:fontcolor=white:box=1:boxcolor=black@0.6[v]`,
    '-map', '[v]', '-map', '1:a', '-t', String(t),
    '-c:v', 'libvpx', '-b:v', '2M', '-deadline', 'realtime', '-cpu-used', '8', '-c:a', 'libopus', video], { timeout: 600000 });
  return { video, words, seconds: t };
}

function stubLibrary() {
  const ff = require('../src/reels/ffmpeg');
  const catalogue = require('../src/reels/r2-catalogue');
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
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=262:duration=30', '-af', 'volume=0.3', dest]);
    } else {
      const c = colours[[...key].reduce((a, ch) => a + ch.charCodeAt(0), 0) % colours.length];
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=${c}:s=1080x1350`, '-frames:v', '1', dest]);
    }
    return dest;
  };
  for (const k of ['OPENROUTER_API_KEY', 'AZURE_SPEECH_KEY', 'ELEVENLABS_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  return LIB;
}

function frames(file, times, name) {
  for (const t of times) {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-ss', String(t), '-i', file,
      '-frames:v', '1', '-vf', 'scale=540:960', path.join(outDir, `${name}-${t}s.png`)]);
  }
}

function dims(file) {
  return execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height',
    '-of', 'csv=p=0', file]).toString().trim();
}

async function renderBoth() {
  if (!portrait || !fs.existsSync(portrait)) throw new Error('--render needs --portrait <a photo of a person>');
  try { execFileSync('espeak-ng', ['--version'], { stdio: 'ignore' }); }
  catch { throw new Error('--render needs espeak-ng (apt-get install espeak-ng)'); }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'own-video-check-'));
  const LIB = stubLibrary();

  // A reel: cut-out, bottom right.
  const LINES = [
    { text: 'A town in Ohio just planted six thousand trees in one weekend.' },
    { text: 'Volunteers came with shovels and snacks.' },
    { text: 'The local school turned it into a science lesson.' },
    { text: 'Would you join them?' },
  ];
  const reelTake = await synthTake(tmp, [
    ['Okay, here we go.', 1.0],
    [LINES[0].text, 0.6], ['Volunteers came with', 1.5], ['shovels and snacks.', 0.5],
    [LINES[2].text, 0.7], [LINES[3].text, 0.8],
  ], 'reel');
  console.log(`  test video: ${reelTake.seconds.toFixed(1)}s`);
  const keys = LIB.images.map(i => i.key);
  const approved = {
    hook: 'Six Thousand Trees', mood: 'hopeful', lines: LINES,
    shots: LINES.flatMap((_, i) => [0, 1].map(k => ({
      line: i, key: keys[(i * 2 + k) % keys.length], keywords: [], motion: k ? 'pan-left' : 'push-in', transition: k ? 'cut' : 'dissolve',
    }))),
  };
  const reels = require('../src/reels');
  let started = Date.now();
  const reel = await reels.generateReel(
    { headline: 'Ohio planted trees', url: 'https://example.com' }, { source: 'Example' }, {}, null, approved,
    { recording: {
      file: reelTake.video, kind: 'video', pauses: 'tighten', pip: { corner: 'bottom-right', style: 'cutout' },
      transcriber: async () => ({ words: reelTake.words, model: 'offline' }),
    } }
  );
  const reelOut = path.join(outDir, 'own-video-check-reel.mp4');
  fs.writeFileSync(reelOut, reel.buffer);
  console.log(`  built ${reelOut} — ${reel.duration.toFixed(1)}s in ${Math.round((Date.now() - started) / 1000)}s`);
  frames(reelOut, [0.2, 2, 5, reel.duration - 1], 'own-video-check-reel');

  await check('(h) reel: voiced by the video, the editor cut out in the corner', () => {
    assert.strictEqual(reel.voice, 'Your own video');
    assert.ok(reel.recording && reel.recording.matchRate > 0.8, JSON.stringify(reel.recording));
    assert.deepStrictEqual(reel.recording.video, { style: 'cutout', corner: 'bottom-right' });
    assert.strictEqual(dims(reelOut), '1080,1920');
  });

  // A game: circle, bottom left, nothing typed, and a take too long for
  // 30 seconds with "play the game again" chosen.
  const { buildGameVideo } = require('../src/joyscroll');
  const said = [
    ['Think you can find today’s happy word?', 0.6], ['Um, we got so close.', 0.5],
    ['Five letters, six tries, and every guess got warmer.', 0.5],
    ['The first one was anger, which felt about right for a Monday.', 0.6],
    ['Then heart, then scarf, then a whole lot of staring at the screen.', 0.6],
    ['By the last guess we had four letters exactly where they belong.', 0.5],
    ['One letter. That is all that stood between us and a perfect morning.', 0.6],
    ['So now it is your turn. Can you do better than we did?', 0.5],
    ['Play free on Joyscroll, and tell us how many tries it took you.', 0.4],
  ];
  const gameTake = await synthTake(tmp, said, 'game');
  started = Date.now();
  const game = await buildGameVideo({
    kind: 'game', title: 'Joyword', narration: '', overflow: 'loop',
    game: { type: 'joyword', word: 'grace', definition: 'Simple elegance, or kindness freely given' },
  }, { recording: {
    file: gameTake.video, kind: 'video', pauses: 'tighten', pip: { corner: 'bottom-left', style: 'circle' },
    transcriber: async () => ({ words: gameTake.words, model: 'offline' }),
  } });
  const gameOut = path.join(outDir, 'own-video-check-game.mp4');
  fs.writeFileSync(gameOut, game.buffer);
  console.log(`  built ${gameOut} — ${game.duration.toFixed(1)}s in ${Math.round((Date.now() - started) / 1000)}s`);
  frames(gameOut, [2, 6, 17, 22, game.duration - 1], 'own-video-check-game');

  await check('(h) game: voiced by the video, the face-cam in a circle', () => {
    assert.strictEqual(game.voice, 'Your own video');
    assert.deepStrictEqual(game.recording.video, { style: 'circle', corner: 'bottom-left' });
    assert.strictEqual(dims(gameOut), '1080,1920');
  });
  await check('(h) game: nothing typed, so what was said is the narration (no "um")', () => {
    assert.ok(/^Think you can find today’s happy word\? We got so close\./.test(game.recording.narration), game.recording.narration);
    assert.ok(game.recording.matchRate > 0.95, String(game.recording.matchRate));
  });
  await check('(h) game: too long for 30 seconds, so a longer video with the game played twice', () => {
    assert.deepStrictEqual(game.length, { mode: 'loop', plays: 2 });
    assert.ok(game.duration > 30.5 && game.duration <= 60.2, String(game.duration));
  });
  fs.rmSync(tmp, { recursive: true, force: true });
}

main().catch(e => { console.error(e); process.exit(1); });
