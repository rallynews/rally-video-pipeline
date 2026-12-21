const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');

const { ffmpeg, ffprobeDuration } = require('./ffmpeg');

const run = promisify(execFile);

// "My recording": the editor's own voice reading the confirmed script, in
// place of the AI voice.
//
//   1. the recording is cleaned up (rumble cut, light denoise) and resampled
//   2. faster-whisper finds when every word starts and ends, with the script
//      as its prompt so names lean towards how they were written
//   3. the words are lined up against the script, so each script line knows
//      exactly where it sits in the recording — ad-libs, skipped words and all
//   4. each line is cut out of the recording as its own clip, and from there
//      the reel is built exactly as it is from the AI voice's clips: every
//      shot is timed to the measured clip, so every cut lands on what was said
//
// Captions show what was actually said: a word that matches the script keeps
// the script's spelling, a word that was added comes from the transcript, and
// a script word that was skipped is left out. "Um"s stay in the audio but not
// the captions.
//
// Pauses: "tighten" (the default) gives the gaps between lines the same
// natural beat the AI voice gets, and shortens any long hesitation inside a
// line; "keep" leaves the recording's own pacing. Either way every line is a
// list of `pieces` — ranges of the source recording — so the editor's video
// (phase 4) can be cut at exactly the same points and never drift.

const STT_PACKAGE = 'faster-whisper==1.2.1';
const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'stt', 'transcribe.py');

// Fewer script words than this found in the recording means it isn't a
// reading of this script at all (the wrong file, or a different take).
const MIN_MATCH = 0.5;

// Pauses, in seconds.
const HEAD_PAD = 0.16;          // kept before a line's first word (Whisper starts words late)
const TAIL_PAD = 0.22;          // kept after its last (Whisper ends words early)
const LONG_PAUSE = 0.7;         // a gap inside a line longer than this is a hesitation…
const PAUSE_KEPT = 0.42;        // …and "tighten" shortens it to this
const KEEP_GAP_MIN = 0.12;      // "keep": the shortest and longest gap between lines
const KEEP_GAP_MAX = 1.6;

const FILLERS = new Set(['um', 'umm', 'uh', 'uhh', 'erm', 'er', 'ah', 'hmm', 'mm']);

const NUMBER_WORDS = {
  zero: '0', one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7',
  eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', thirteen: '13',
  fourteen: '14', fifteen: '15', sixteen: '16', seventeen: '17', eighteen: '18',
  nineteen: '19', twenty: '20', thirty: '30', forty: '40', fifty: '50', sixty: '60',
  seventy: '70', eighty: '80', ninety: '90', hundred: '100', first: '1st', second: '2nd',
  third: '3rd',
};

// The form two words are compared in: lower case, letters and digits only,
// small numbers as digits ("six" and "6" are the same word).
function norm(word) {
  const w = String(word || '').toLowerCase().replace(/[’']/g, '').replace(/[^a-z0-9]/g, '');
  return NUMBER_WORDS[w] || w;
}

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length];
}

// The same word, allowing for how a name or a long word might be heard.
function sameWord(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (a.length < 4 || b.length < 4) return false;
  return 1 - editDistance(a, b) / Math.max(a.length, b.length) >= 0.75;
}

// Line the transcript's words up against the script's, in order (a
// Levenshtein alignment over words). A substitution costs more than a gap
// (3 against 2), so an ad-lib is read as added words rather than shifting the
// real matches onto the wrong script words. Returns one op per step:
//   { op: 'match'|'sub', s, t }  script word s was said as transcript word t
//   { op: 'del', s }             script word s wasn't said
//   { op: 'ins', t }             transcript word t isn't in the script
function alignWords(script, heard) {
  const n = script.length;
  const m = heard.length;
  const cost = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  const GAP = 2;
  const SUB = 3;
  for (let i = 0; i <= n; i++) cost[i][0] = i * GAP;
  for (let j = 0; j <= m; j++) cost[0][j] = j * GAP;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const same = sameWord(script[i - 1], heard[j - 1]);
      cost[i][j] = Math.min(
        cost[i - 1][j - 1] + (same ? 0 : SUB),
        cost[i - 1][j] + GAP,
        cost[i][j - 1] + GAP
      );
    }
  }
  const ops = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const same = sameWord(script[i - 1], heard[j - 1]);
      if (cost[i][j] === cost[i - 1][j - 1] + (same ? 0 : SUB)) {
        ops.push({ op: same ? 'match' : 'sub', s: i - 1, t: j - 1 });
        i--; j--;
        continue;
      }
    }
    if (i > 0 && cost[i][j] === cost[i - 1][j] + GAP) { ops.push({ op: 'del', s: i - 1 }); i--; continue; }
    ops.push({ op: 'ins', t: j - 1 });
    j--;
  }
  return ops.reverse();
}

function tidyCaption(words) {
  return words.join(' ')
    .replace(/\s+([,.;:!?…])/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

// Where every script line sits in the recording.
//
// `lines` are the confirmed script's lines ({ text }), `words` the
// transcript's ({ w, s, e }). Returns
//   { lines: [{ index, start, end, words: [t…], caption, said }], dropped: [index…],
//     matchRate, matched, total }
// A line none of whose words were found is listed in `dropped`. Talk before
// the first script word or after the last (a count-in, "okay, that's it") is
// left out of every line.
function alignRecording(lines, words) {
  const scriptTokens = [];
  lines.forEach((l, li) => {
    for (const raw of String(l.text || '').split(/\s+/).filter(Boolean)) {
      const n = norm(raw);
      if (n) scriptTokens.push({ raw, n, line: li });
    }
  });
  const heard = (words || [])
    .map(w => ({ raw: String(w.w || '').trim(), n: norm(w.w), s: Number(w.s), e: Number(w.e) }))
    .filter(w => w.n && Number.isFinite(w.s) && Number.isFinite(w.e));

  const ops = alignWords(scriptTokens.map(t => t.n), heard.map(t => t.n));
  const matched = ops.filter(o => o.op === 'match').length;
  const total = scriptTokens.length;

  // Every transcript word belongs to the line of the script word it was said
  // as; an added word joins the line before it.
  const lineOf = new Array(heard.length).fill(-1);
  let firstPaired = -1;
  let lastPaired = -1;
  for (const o of ops) {
    if (o.op === 'match' || o.op === 'sub') {
      lineOf[o.t] = scriptTokens[o.s].line;
      if (o.op === 'match') {
        if (firstPaired === -1) firstPaired = o.t;
        lastPaired = o.t;
      }
    }
  }
  let current = -1;
  for (let t = 0; t < heard.length; t++) {
    if (t < firstPaired || t > lastPaired) { lineOf[t] = -1; continue; }
    if (lineOf[t] === -1) lineOf[t] = current;
    else current = lineOf[t];
  }

  // Captions, line by line, from the alignment.
  const caption = lines.map(() => []);
  for (const o of ops) {
    if (o.op === 'del') continue;
    const li = lineOf[o.t];
    if (li < 0) continue;
    if (o.op === 'match') {
      // The script's spelling, with whatever punctuation the script gave it.
      caption[li].push(scriptTokens[o.s].raw);
    } else if (!FILLERS.has(heard[o.t].n)) {
      caption[li].push(heard[o.t].raw);
    }
  }

  const out = [];
  const dropped = [];
  lines.forEach((l, li) => {
    const ts = [];
    for (let t = 0; t < heard.length; t++) if (lineOf[t] === li) ts.push(t);
    const matchedHere = ops.some(o => o.op === 'match' && scriptTokens[o.s].line === li);
    if (!ts.length || !matchedHere) { dropped.push(li); return; }
    let text = tidyCaption(caption[li]);
    // Keep the script's closing punctuation if the last word said wasn't the
    // script's last word (the timeline reads the pause after a line from it).
    const end = String(l.text || '').trim().slice(-1);
    if (/[.!?]/.test(end) && !/[.!?…]$/.test(text)) text = text.replace(/[,;:]$/, '') + end;
    const first = ts[0];
    const last = ts[ts.length - 1];
    out.push({
      index: li,
      start: heard[first].s,
      end: heard[last].e,
      // The nearest words either side, whether or not they made it into a
      // line — a count-in or a sign-off must not be clipped into this one.
      before: first > 0 ? heard[first - 1].e : 0,
      after: last < heard.length - 1 ? heard[last + 1].s : null,
      words: ts.map(t => ({ s: heard[t].s, e: heard[t].e })),
      caption: text,
      said: ts.map(t => heard[t].raw).join(' '),
    });
  });

  return { lines: out, dropped, matched, total, matchRate: total ? matched / total : 0 };
}

// The ranges of the source recording each line plays, padded a touch past its
// first and last word but never into a neighbour, with long hesitations inside
// a line cut down when `tighten` is on.
function linePieces(aligned, tighten, recordingLength) {
  return aligned.map(l => {
    const prevEnd = Number.isFinite(l.before) ? l.before : 0;
    const nextStart = Number.isFinite(l.after) && l.after !== null ? l.after : recordingLength;
    const from = Math.max(prevEnd + 0.02, l.start - HEAD_PAD, 0);
    const to = Math.min(nextStart - 0.02, l.end + TAIL_PAD, recordingLength);
    const pieces = [];
    let cursor = from;
    if (tighten) {
      for (let w = 1; w < l.words.length; w++) {
        const gapStart = l.words[w - 1].e;
        const gapEnd = l.words[w].s;
        if (gapEnd - gapStart > LONG_PAUSE) {
          const half = PAUSE_KEPT / 2;
          pieces.push({ from: cursor, to: gapStart + half });
          cursor = gapEnd - half;
        }
      }
    }
    pieces.push({ from: cursor, to: Math.max(cursor + 0.05, to) });
    return pieces.map(p => ({ from: Number(p.from.toFixed(3)), to: Number(p.to.toFixed(3)) }));
  });
}

// "keep": the gap after each line is the recording's own (within reason).
function keptGaps(aligned) {
  return aligned.map((l, k) => {
    if (k === aligned.length - 1) return null;
    const gap = aligned[k + 1].start - l.end;
    return Math.min(KEEP_GAP_MAX, Math.max(KEEP_GAP_MIN, gap - HEAD_PAD - TAIL_PAD));
  });
}

// ── speech to text ──────────────────────────────────────────────────────────

function sttHome() {
  return process.env.REELS_STT_HOME || path.join(os.homedir(), '.cache', 'rally-stt');
}

// faster-whisper, in its own virtualenv, installed on first use (about half
// a minute on a GitHub runner; the model itself downloads on first transcribe).
async function ensureStt() {
  const venv = path.join(sttHome(), 'venv');
  const py = path.join(venv, 'bin', 'python');
  try {
    await run(py, ['-c', 'import faster_whisper'], { timeout: 60000 });
    return py;
  } catch { /* not there yet */ }
  console.log('  [voice] installing speech-to-text (faster-whisper)...');
  fs.mkdirSync(sttHome(), { recursive: true });
  await run('python3', ['-m', 'venv', venv], { timeout: 120000 });
  await run(path.join(venv, 'bin', 'pip'), ['install', '--quiet', '--disable-pip-version-check', STT_PACKAGE], {
    timeout: 600000, maxBuffer: 16 * 1024 * 1024,
  });
  return py;
}

async function transcribe(wav16, scriptText, workDir) {
  const py = await ensureStt();
  const promptFile = path.join(workDir, 'stt-prompt.txt');
  const outFile = path.join(workDir, 'stt.json');
  fs.writeFileSync(promptFile, scriptText);
  const { stdout } = await run(py, [SCRIPT, wav16, outFile, promptFile], {
    timeout: 900000, maxBuffer: 16 * 1024 * 1024,
  });
  if (stdout.trim()) console.log(`  [voice] ${stdout.trim()}`);
  return JSON.parse(fs.readFileSync(outFile, 'utf8'));
}

// ── the recording, cut into line clips ──────────────────────────────────────

// Voice repair for a phone or laptop take, with ffmpeg's own filters (free,
// and fast enough to be unnoticeable):
//   rumble cut → adaptive denoise (it learns the fan/room hiss as it goes) →
//   less "boxy" low-mid → presence and air back (what makes a cheap mic
//   sound muffled is the 3–8 kHz it loses) → levelled to a steady loudness →
//   gentle compression, so quiet words carry. The mix brings it to the reel's
//   voice loudness afterwards, as it does the AI voice.
const REPAIR = [
  'highpass=f=80',
  'afftdn=nr=14:nf=-42:tn=1',
  'equalizer=f=220:t=q:w=1.1:g=-4',
  'equalizer=f=3200:t=q:w=0.9:g=6',
  'treble=g=4:f=7000',
  'loudnorm=I=-19:TP=-2:LRA=8',
  'acompressor=threshold=-24dB:ratio=2.5:attack=6:release=120:makeup=2',
].join(',');
// Only the rumble cut and a light denoise — the editor turned repair off.
const LIGHT = 'highpass=f=80,afftdn=nf=-30';

// The recording as the reel will play it (48 kHz stereo, repaired unless
// `repair` is false), and as Whisper wants it (the untouched take, which it
// reads best).
async function prepareRecording(workDir, source, repair = true) {
  const clean = path.join(workDir, 'recording.wav');
  const mono16 = path.join(workDir, 'recording-16k.wav');
  await ffmpeg(['-y', '-i', source, '-vn', '-af', repair ? REPAIR : LIGHT,
    '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', clean]);
  await ffmpeg(['-y', '-i', source, '-vn', '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', mono16]);
  const duration = await ffprobeDuration(clean);
  if (!(duration > 1)) throw new Error('Your recording is empty or could not be read — upload it again');
  return { clean, mono16, duration };
}

async function cutClips(workDir, clean, pieces) {
  const files = [];
  const durations = [];
  for (let i = 0; i < pieces.length; i++) {
    const parts = pieces[i];
    const out = path.join(workDir, `voice-${i}.wav`);
    // Each piece faded in and out over 12 ms, so no cut clicks.
    const chains = parts.map((p, k) => {
      const d = Math.max(0.03, p.to - p.from);
      const f = Math.min(0.012, d / 4).toFixed(3);
      return `[0:a]atrim=${p.from}:${p.to},asetpts=N/SR/TB,` +
        `afade=t=in:d=${f},afade=t=out:st=${(d - Number(f)).toFixed(3)}:d=${f}[p${k}]`;
    });
    const join = parts.length > 1
      ? `${parts.map((_, k) => `[p${k}]`).join('')}concat=n=${parts.length}:v=0:a=1[out]`
      : null;
    await ffmpeg(['-y', '-i', clean, '-filter_complex',
      join ? `${chains.join(';')};${join}` : chains[0].replace('[p0]', '[out]'),
      '-map', '[out]', '-ar', '48000', '-ac', '2', '-c:a', 'pcm_s16le', out]);
    files.push(out);
    durations.push(await ffprobeDuration(out));
  }
  return { files, durations };
}

// What was said, as text, for a take with no script to follow (a game video
// with no narration typed): the transcript's words, fillers dropped. Returns
// { text, stt } — `stt` can be handed back to voiceFromRecording as its
// transcriber, so the take is transcribed only once.
async function heardText(workDir, source, transcriber) {
  const rec = await prepareRecording(workDir, source, false);
  console.log(`  [voice] your recording: ${rec.duration.toFixed(1)}s, no script — writing down what you said...`);
  const stt = await (transcriber || transcribe)(rec.mono16, '', workDir);
  const words = (Array.isArray(stt && stt.words) ? stt.words : [])
    .map(w => String(w.w || '').trim())
    .filter(w => w && !FILLERS.has(norm(w)));
  // A sentence that opened with a dropped "um" still opens with a capital.
  const text = tidyCaption(words).replace(/(^|[.!?…]["'”’)]*\s+)([a-z])/g, (m, before, c) => before + c.toUpperCase());
  return { text, stt };
}

// The whole step: recording file + the confirmed lines → which lines survive,
// their captions, their clips and durations, and (for "keep") their gaps.
//
// `options.transcriber(wav16, scriptText, workDir)` stands in for Whisper in
// tests. Throws, with a message for the editor, when the recording doesn't
// follow the script.
async function voiceFromRecording(workDir, source, lines, options = {}) {
  const tighten = options.pauses !== 'keep';
  const rec = await prepareRecording(workDir, source, options.repair !== false);
  console.log(`  [voice] your recording: ${rec.duration.toFixed(1)}s — finding every word...`);
  const scriptText = lines.map(l => l.text).join(' ');
  const stt = await (options.transcriber || transcribe)(rec.mono16, scriptText, workDir);
  const words = Array.isArray(stt && stt.words) ? stt.words : [];
  if (!words.length) throw new Error('No speech was found in your recording — check it plays, then upload it again');

  const al = alignRecording(lines, words);
  console.log(
    `  [voice] ${al.matched} of ${al.total} script words found (${Math.round(al.matchRate * 100)}%), ` +
    `${al.lines.length} of ${lines.length} lines` +
    (al.dropped.length ? ` — not found: line ${al.dropped.map(i => i + 1).join(', ')}` : '')
  );
  if (al.matchRate < MIN_MATCH || !al.lines.length) {
    throw new Error(
      `Your recording doesn't follow this script — only ${Math.round(al.matchRate * 100)}% of its words were found. ` +
      'Check it is the right file, or switch this video back to the AI voice.'
    );
  }

  const pieces = linePieces(al.lines, tighten, rec.duration);
  const { files, durations } = await cutClips(workDir, rec.clean, pieces);
  const spoken = durations.reduce((a, b) => a + b, 0);
  console.log(`  [voice] ${spoken.toFixed(1)}s of your voice in ${files.length} lines ` +
    `(pauses: ${tighten ? 'tightened' : 'kept'}; voice ${options.repair !== false ? 'repaired' : 'as recorded'})`);

  return {
    kept: al.lines.map(l => l.index),
    dropped: al.dropped,
    captions: al.lines.map(l => l.caption),
    pieces,
    files,
    durations,
    gaps: tighten ? null : keptGaps(al.lines),
    matchRate: al.matchRate,
    model: (stt && stt.model) || '',
    duration: rec.duration,
  };
}

module.exports = {
  voiceFromRecording,
  heardText,
  alignRecording,
  alignWords,
  linePieces,
  keptGaps,
  norm,
  sameWord,
  ensureStt,
  transcribe,
  MIN_MATCH,
  REPAIR,
  prepareRecording,
};
