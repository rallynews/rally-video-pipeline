const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const { execFile, spawn } = require('child_process');
const { promisify } = require('util');

const { ffmpeg, ffprobeDuration, FFMPEG } = require('./ffmpeg');

const run = promisify(execFile);

// Phase 4 — the editor's own video, as a picture-in-picture in a corner.
//
// The video is voiced exactly as an own recording is (own-voice.js: its sound
// is transcribed, matched to the script and cut into line clips). The picture
// follows the same cuts: every stretch of the reel's audio timeline is given
// the stretch of camera footage it came from, so the editor's lips move with
// their words however the pauses were tightened. Then either
//   · "cutout": the editor lifted off their background (Google's MediaPipe
//     selfie segmenter, on the CPU, about a second per second of video), or
//   · "circle": the footage in a round frame (no segmentation, so it is also
//     the fallback when nobody is found in the frame)
// is laid over the reel in a bottom corner, with the captions lifted clear.

const CAM_W = 480;
const CAM_H = 640;           // the camera, cropped to 3:4 portrait
const FPS = 30;
const MAX_STRETCH = 2.5;     // a pause is filled by slowing its footage at most this much…
const MIN_SOURCE = 0.04;     // …and a shorter one holds its frame instead

const SEG_PACKAGE = 'mediapipe==1.5.0';
const SEG_MODEL_URL = 'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite';
const SEG_MODEL_SHA256 = '191ac9529ae506ee0beefa6b2c945a172dab9d07d1e802a290a4e4038226658b';
const SEG_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'seg', 'matte.py');
const MIN_COVERAGE = 0.03;   // a mask this empty means nobody was found → circle

// Where the picture-in-picture goes on a 1080×1920 reel. A cut-out stands on
// the bottom edge like a presenter; a circle floats above Instagram's own
// caption area.
const LAYOUT = {
  W: 1080,
  H: 1920,
  cutout: { w: 450, h: 600, margin: 24, bottom: 0 },
  circle: { size: 380, margin: 48, bottom: 300 },
};

const CORNERS = ['bottom-right', 'bottom-left'];
const STYLES = ['cutout', 'circle'];

function pipOptions(raw = {}) {
  return {
    corner: CORNERS.includes(raw.corner) ? raw.corner : 'bottom-right',
    style: STYLES.includes(raw.style) ? raw.style : 'cutout',
  };
}

// The rectangle the picture-in-picture takes on a W×H frame.
function pipBox(options, frame = LAYOUT) {
  const o = pipOptions(options);
  const left = o.corner === 'bottom-left';
  if (o.style === 'circle') {
    const c = frame.circle || LAYOUT.circle;
    const s = c.size;
    return { x: left ? c.margin : frame.W - s - c.margin, y: frame.H - s - c.bottom, w: s, h: s };
  }
  const c = frame.cutout || LAYOUT.cutout;
  return { x: left ? c.margin : frame.W - c.w - c.margin, y: frame.H - c.h - c.bottom, w: c.w, h: c.h };
}

// ── the camera ──────────────────────────────────────────────────────────────

async function hasVideo(file) {
  const { stdout } = await run(process.env.FFPROBE_PATH || 'ffprobe', [
    '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_type',
    '-of', 'csv=p=0', file,
  ], { timeout: 60000 });
  return /video/.test(String(stdout));
}

// The upload as one steady 30 fps, 480×640 portrait clip with its sound, both
// starting at zero — so a time in the sound is the same time in the picture.
// (Phone and browser recordings come in every rotation, size and frame rate.)
// The crop keeps the middle, a little high, where a face usually is.
async function normalizeCamera(workDir, source) {
  if (!(await hasVideo(source))) throw new Error('Your video has no picture — upload it again, or use it as a voice recording');
  const out = path.join(workDir, 'camera.mkv');
  await ffmpeg(['-y', '-fflags', '+genpts', '-i', source,
    '-map', '0:v:0', '-map', '0:a:0?',
    '-vf', `scale=${CAM_W}:${CAM_H}:force_original_aspect_ratio=increase,` +
           `crop=${CAM_W}:${CAM_H}:(iw-${CAM_W})/2:(ih-${CAM_H})*0.35,fps=${FPS},setsar=1,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16',
    '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2',
    '-avoid_negative_ts', 'make_zero', out], { timeout: 900000 });
  return { path: out, duration: await ffprobeDuration(out) };
}

// ── which footage plays when ────────────────────────────────────────────────

// The reel's audio timeline (`segments`: lead-in silence, line 0, its pause,
// line 1 …) turned into stretches of camera footage, each { from, to, dur }:
// play the source from `from` to `to` over `dur` seconds. A line plays its own
// pieces; a pause plays what followed the line in the recording (the editor
// finishing the thought, a breath), slowed a little if the recording's own
// pause was shorter; the lead-in plays what came just before the first word.
// The total is padded to `total` with what came after the last word.
function pipPlan(segments, durations, pieces, recordingLength, total) {
  const parts = [];
  const add = (from, to, dur) => {
    if (!(dur > 0.001)) return;
    from = Math.max(0, Math.min(from, recordingLength));
    to = Math.max(from, Math.min(to, recordingLength));
    parts.push({ from: +from.toFixed(3), to: +to.toFixed(3), dur: +dur.toFixed(3) });
  };
  const lineStart = i => pieces[i][0].from;
  const lineEnd = i => pieces[i][pieces[i].length - 1].to;
  let lastVoice = -1;
  let t = 0;

  segments.forEach((seg, k) => {
    const dur = seg.type === 'voice' ? durations[seg.index] : seg.duration;
    if (!(dur > 0)) return;
    if (seg.type === 'voice') {
      const own = pieces[seg.index];
      const length = own.reduce((n, p) => n + (p.to - p.from), 0);
      // The pieces, in proportion, so the picture lands exactly on the clip's
      // measured length.
      own.forEach(p => add(p.from, p.to, dur * (p.to - p.from) / (length || 1)));
      lastVoice = seg.index;
    } else if (lastVoice < 0) {
      const first = segments.slice(k).find(s => s.type === 'voice');
      const at = first ? lineStart(first.index) : 0;
      add(Math.max(0, at - dur), at, dur);
    } else {
      const next = segments.slice(k).find(s => s.type === 'voice');
      const from = lineEnd(lastVoice);
      const until = next ? Math.max(from, lineStart(next.index)) : recordingLength;
      add(from, Math.min(from + dur, until), dur);
    }
    t += dur;
  });

  if (total > t + 0.001) {
    const prev = parts[parts.length - 1];
    const after = prev ? prev.to : 0;
    add(after, after + (total - t), total - t);
  }
  return parts;
}

// How long the plan has live footage for: past this it would only hold a
// frozen frame (a game plays on well after the editor stops talking), so the
// picture-in-picture fades out there instead.
function liveUntil(parts) {
  let t = 0;
  let live = 0;
  for (const p of parts) {
    const src = p.to - p.from;
    if (src >= MIN_SOURCE) live = t + Math.min(p.dur, src * MAX_STRETCH);
    t += p.dur;
  }
  return live;
}

// The plan as one clip. Each stretch is cut by frame number on the output
// timeline, so rounding never drifts the picture away from the sound.
async function buildPipTrack(workDir, camera, parts) {
  const out = path.join(workDir, 'pip.mp4');
  const chains = [];
  let at = 0;
  parts.forEach((p, k) => {
    const startFrame = Math.round(at * FPS);
    at += p.dur;
    const frames = Math.max(1, Math.round(at * FPS) - startFrame);
    let src = p.to - p.from;
    let to = p.to;
    if (src > p.dur) { to = p.from + p.dur; src = p.dur; }
    const short = src < MIN_SOURCE;
    if (short) to = p.from + MIN_SOURCE;
    const slow = short ? 1 : Math.min(MAX_STRETCH, Math.max(1, p.dur / src));
    chains.push(
      `[v${k}]trim=start=${p.from.toFixed(3)}:end=${to.toFixed(3)},setpts=(PTS-STARTPTS)*${slow.toFixed(4)},` +
      `fps=${FPS},tpad=stop_mode=clone:stop_duration=${(p.dur + 1).toFixed(2)},` +
      `trim=end_frame=${frames},setpts=PTS-STARTPTS[s${k}]`
    );
  });
  const split = `[0:v]split=${parts.length}${parts.map((_, k) => `[v${k}]`).join('')}`;
  const join = `${parts.map((_, k) => `[s${k}]`).join('')}concat=n=${parts.length}:v=1:a=0[out]`;
  const graph = path.join(workDir, 'pip-graph.txt');
  fs.writeFileSync(graph, [split, ...chains, join].join(';\n'));
  await ffmpeg(['-y', '-i', camera, '-filter_complex_script', graph, '-map', '[out]',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-r', String(FPS), out],
  { timeout: 900000 });
  return out;
}

// ── the cut-out ─────────────────────────────────────────────────────────────

function segHome() {
  return process.env.REELS_SEG_HOME || path.join(os.homedir(), '.cache', 'rally-seg');
}

function download(url, dest, redirects = 3) {
  return new Promise((resolve, reject) => {
    https.get(url, res => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects > 0) {
        res.resume();
        resolve(download(new URL(res.headers.location, url).toString(), dest, redirects - 1));
        return;
      }
      if (res.statusCode !== 200) { res.resume(); reject(new Error(`HTTP ${res.statusCode} for ${url}`)); return; }
      const file = fs.createWriteStream(dest);
      res.pipe(file);
      file.on('finish', () => file.close(resolve));
      file.on('error', reject);
    }).on('error', reject);
  });
}

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

// MediaPipe in its own virtualenv and the selfie model (pinned by checksum),
// fetched on first use. The runner also needs libEGL (apt: libegl1 libgles2).
async function ensureSeg() {
  const home = segHome();
  const venv = path.join(home, 'venv');
  const py = path.join(venv, 'bin', 'python');
  const model = path.join(home, 'selfie_segmenter.tflite');
  fs.mkdirSync(home, { recursive: true });
  if (!fs.existsSync(model) || sha256(model) !== SEG_MODEL_SHA256) {
    console.log('  [video] fetching the cut-out model...');
    const tmp = `${model}.part`;
    await download(SEG_MODEL_URL, tmp);
    if (sha256(tmp) !== SEG_MODEL_SHA256) {
      fs.rmSync(tmp, { force: true });
      throw new Error('The cut-out model download did not match its checksum');
    }
    fs.renameSync(tmp, model);
  }
  try {
    await run(py, ['-c', 'import mediapipe'], { timeout: 120000 });
    return { py, model };
  } catch { /* not there yet */ }
  console.log('  [video] installing the cut-out (MediaPipe)...');
  await run('python3', ['-m', 'venv', venv], { timeout: 120000 });
  await run(path.join(venv, 'bin', 'pip'), ['install', '--quiet', '--disable-pip-version-check', SEG_PACKAGE], {
    timeout: 900000, maxBuffer: 16 * 1024 * 1024,
  });
  return { py, model };
}

// One mask per frame of the PiP track: ffmpeg decodes → matte.py → ffmpeg
// stores (lossless), all through pipes. Resolves { mask, coverage } where
// coverage is how much of the frame was the editor, on average.
async function matte(workDir, pipPath, seg) {
  const mask = path.join(workDir, 'mask.mkv');
  const dec = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-nostdin', '-i', pipPath,
    '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { stdio: ['ignore', 'pipe', 'pipe'] });
  const py = spawn(seg.py, [SEG_SCRIPT, seg.model, String(CAM_W), String(CAM_H), String(FPS)],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, GLOG_minloglevel: '2', TF_CPP_MIN_LOG_LEVEL: '2' } });
  const enc = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y',
    '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', `${CAM_W}x${CAM_H}`, '-r', String(FPS), '-i', '-',
    '-c:v', 'ffv1', mask], { stdio: ['pipe', 'ignore', 'pipe'] });

  let sum = 0;
  let count = 0;
  py.stdout.on('data', chunk => {
    // A cheap coverage estimate: every 97th byte.
    for (let i = 0; i < chunk.length; i += 97) { sum += chunk[i]; count++; }
  });
  dec.stdout.pipe(py.stdin);
  py.stdout.pipe(enc.stdin);
  py.stdin.on('error', () => {});
  enc.stdin.on('error', () => {});

  const logs = { dec: '', py: '', enc: '' };
  dec.stderr.on('data', d => { logs.dec += d; });
  py.stderr.on('data', d => { logs.py += d; });
  enc.stderr.on('data', d => { logs.enc += d; });
  const done = (p, name) => new Promise((resolve, reject) => {
    p.on('error', reject);
    p.on('close', code => (code === 0 ? resolve()
      : reject(new Error(`${name} failed: ${String(logs[name]).split('\n').slice(-8).join('\n')}`))));
  });
  await Promise.all([done(dec, 'dec'), done(py, 'py'), done(enc, 'enc')]);
  const line = String(logs.py).split('\n').find(l => /^matted/.test(l));
  if (line) console.log(`  [video] ${line.trim()}`);
  return { mask, coverage: count ? sum / count / 255 : 0 };
}

// ── onto the reel ───────────────────────────────────────────────────────────

// Lays the PiP track over `videoPath` from 0 to `until` seconds, with a short
// fade in and out. `mask` (cut-out style) is null for the circle.
async function overlayPip(workDir, videoPath, pipPath, mask, options, until, frame = LAYOUT) {
  const o = pipOptions(options);
  const box = pipBox(o, frame);
  const out = path.join(workDir, 'with-pip.mp4');
  const fadeOut = Math.max(0.3, until - 0.35).toFixed(3);
  let pip;
  const args = ['-y', '-i', videoPath, '-i', pipPath];
  if (o.style === 'cutout' && mask) {
    args.push('-i', mask);
    // A softened edge, so hair and shoulders don't look cut with scissors.
    pip = `[2:v]format=gray,gblur=sigma=1.6[m];[1:v]format=rgba[c];[c][m]alphamerge,` +
          `scale=${box.w}:${box.h}:flags=lanczos`;
  } else {
    // The middle square of the 3:4 frame in a round frame with a cream ring.
    const s = box.w;
    const r = s / 2;
    pip = `[1:v]crop=${CAM_W}:${CAM_W}:0:${Math.round((CAM_H - CAM_W) * 0.35)},scale=${s}:${s}:flags=lanczos,format=rgba,` +
          `geq=r='if(gt(hypot(X-${r},Y-${r}),${r - 7}),247,r(X,Y))':` +
          `g='if(gt(hypot(X-${r},Y-${r}),${r - 7}),244,g(X,Y))':` +
          `b='if(gt(hypot(X-${r},Y-${r}),${r - 7}),238,b(X,Y))':` +
          `a='255*clip(${r}-hypot(X-${r},Y-${r}),0,1)'`;
  }
  const graph = `${pip},fade=t=in:st=0.15:d=0.35:alpha=1,fade=t=out:st=${fadeOut}:d=0.3:alpha=1[p];` +
    `[0:v][p]overlay=${box.x}:${box.y}:format=auto:eof_action=pass:enable='lte(t,${until.toFixed(3)})'[v]`;
  args.push('-filter_complex', graph, '-map', '[v]', '-an',
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-r', String(FPS), out);
  await ffmpeg(args, { timeout: 900000 });
  return out;
}

// The whole step for a built picture: `camera` (from normalizeCamera), the
// voice `pieces` (own-voice.js), the audio `segments` with clip `durations`,
// and how long the picture shows (`until`). Returns the new video path and
// the style actually used.
async function addPictureInPicture(workDir, videoPath, camera, voice, segments, durations, until, options, frame) {
  const o = pipOptions(options);
  const parts = pipPlan(segments, durations, voice.pieces, camera.duration, until);
  until = Math.min(until, Math.max(1, liveUntil(parts)));
  console.log(`  [video] your video: ${parts.length} cuts following your voice, ${until.toFixed(1)}s, ${o.style} ${o.corner}`);
  const pip = await buildPipTrack(workDir, camera.path, parts);
  let mask = null;
  let style = o.style;
  if (style === 'cutout') {
    try {
      const seg = await (options && options.segmenter ? options.segmenter() : ensureSeg());
      const m = await matte(workDir, pip, seg);
      if (m.coverage < MIN_COVERAGE) {
        console.warn(`  [video] nobody found in the frame (${(m.coverage * 100).toFixed(1)}%) — using the circle instead`);
        style = 'circle';
      } else {
        mask = m.mask;
      }
    } catch (e) {
      console.warn(`  [video] cut-out failed (${e.message.split('\n')[0]}) — using the circle instead`);
      style = 'circle';
    }
  }
  const out = await overlayPip(workDir, videoPath, pip, mask, { ...o, style }, until, frame);
  return { path: out, style, corner: o.corner };
}

module.exports = {
  normalizeCamera,
  pipPlan,
  liveUntil,
  buildPipTrack,
  ensureSeg,
  matte,
  overlayPip,
  addPictureInPicture,
  pipOptions,
  pipBox,
  hasVideo,
  LAYOUT,
  CORNERS,
  STYLES,
};
