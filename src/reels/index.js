const fs = require('fs');
const os = require('os');
const path = require('path');

const { writeReelScript } = require('./script-writer');
const { writeRoundupScript } = require('./roundup-writer');
const { planShots, resolveDraftShots } = require('./shot-planner');
const { narrateLines, isConfigured: voiceConfigured, describeProvider } = require('./voice');
const { voiceFromRecording } = require('./own-voice');
const ownVideo = require('./own-video');
const { renderOverlays, renderFollowCard } = require('./caption-renderer');
const { buildTimeline } = require('./timeline');
const { filterToBank } = require('./keywords');
const catalogue = require('./r2-catalogue');
const ff = require('./ffmpeg');
const asm = require('./assembler');

// The reel: the same story the carousel tells, as a 9:16 MP4.
//
//   1. Mistral writes a 20–30s spoken script from the fact-checked carousel copy
//   2. Mistral plans the cuts and names the bank keywords each one lands on
//   3. a cheap European neural voice records it, line by line
//   4. a Creative Commons track is drawn at random from the R2 catalogue
//   5. ffmpeg cuts it together: motion, transitions, Lora captions, Follow Us
//
// The reel always OPENS on the article's own featured photo — the same image
// the carousel puts on its cover — credited to the outlet that published it.
// Everything after that comes from the R2 library.
//
// Assets are pulled fresh into a temp dir which is removed on the way out,
// whether or not the run succeeded.

// How long the "Photo: <outlet>" credit stays up over the opening shot.
const CREDIT_MIN = 2.4;

// The music bed under the editor's own recording: a little lower than under
// the AI voice (0.42), so a home mic still cuts through.
const OWN_VOICE_MUSIC = 0.32;

// A sentinel key for the article photo, which isn't a library object. It
// always opens the reel, and the editor can reuse it on any later shot.
const { COVER_KEY } = catalogue;

function storyKeywordsFor(story, slideCopy, stocked) {
  const words = catalogue.tokenize(
    `${story.headline} ${slideCopy.pillar} ${slideCopy.resultHeading}`
  );
  const hits = filterToBank(words).filter(w => stocked.has(w));
  if (hits.length) return hits.slice(0, 6);
  // Nothing in the story's own words is stocked — hand back whatever the
  // library does have so shots resolve to something rather than all-generic.
  return [...stocked].slice(0, 4);
}

// Decode the carousel's cover photo (a data: URI) to a file the encoder can read.
function writeCoverImage(workDir, coverUri, name = 'cover') {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(coverUri || ''));
  if (!match) return null;
  const ext = match[1].includes('png') ? '.png'
    : match[1].includes('webp') ? '.webp'
    : match[1].includes('svg') ? '.svg'
    : '.jpg';
  // ffmpeg won't decode SVG, and the SVG cover is only ever the brand fallback
  // card — not worth opening the reel on.
  if (ext === '.svg') return null;
  const file = path.join(workDir, `${name}${ext}`);
  fs.writeFileSync(file, Buffer.from(match[2], 'base64'));
  return file;
}

// Why a run can't happen, or null if it can. A reel read by the editor's own
// recording needs no text-to-speech.
function missingPrerequisite(options = {}) {
  if (!process.env.R2_ACCOUNT_ID || !process.env.R2_ACCESS_KEY_ID) {
    return 'R2 is not configured (R2_ACCOUNT_ID / R2_ACCESS_KEY_ID) — the reel pulls its footage and music from there';
  }
  if (!options.ownVoice && !voiceConfigured()) {
    return 'no text-to-speech provider configured (set OPENROUTER_API_KEY, AZURE_SPEECH_KEY, ELEVENLABS_API_KEY or OPENAI_API_KEY)';
  }
  return null;
}

function isConfigured() {
  return missingPrerequisite() === null;
}

// Plan today's reel without building it: the script, the cuts, and the images
// they resolve to right now. This is what goes into the morning review draft.
async function planReel(story, slideCopy, raw) {
  const blocked = missingPrerequisite();
  if (blocked) throw new Error(blocked);

  const lib = await catalogue.loadCatalogue();
  if (!lib.images.length && !lib.generic.length) {
    throw new Error(
      `no images under ${catalogue.IMAGE_PREFIX()} or ${catalogue.GENERIC_PREFIX()} ` +
      `in ${catalogue.VIDEO_BUCKET()} — upload b-roll before enabling reels`
    );
  }

  const { script, hook, lines, mood, wordCount } = await writeReelScript(story, slideCopy, raw);
  const storyKeywords = storyKeywordsFor(story, slideCopy, lib.stocked);
  const shots = await planShots(story, slideCopy, script, lines, lib, storyKeywords);

  // Every image the reel could cut to, so the review app can offer a picker of
  // real files instead of free text. Keyworded stills AND the generic pool:
  // both can end up on screen, so both have to be choosable, and a shot that
  // fell back to a generic still has to be nameable as the file it actually is.
  const library = catalogue.libraryEntries(lib);

  return {
    script,
    hook,
    mood,
    wordCount,
    lines,
    shots: shots.map(s => ({
      line: s.line, keywords: s.keywords, key: s.key,
      // The file the shot actually resolved to — what the picker shows —
      // as opposed to the keywords the planner ASKED for, which on a fallback
      // pick can name something else entirely.
      image: catalogue.labelOf(s.key),
      motion: s.motion, transition: s.transition,
    })),
    stockedKeywords: [...lib.stocked].sort(),
    library,
  };
}

// The shot budget for a roundup: it runs about three times as long as a
// single reel, at the same pace — roughly two cuts a line.
function roundupBounds(lineCount) {
  return { min: Math.max(15, Math.round(lineCount * 1.6)), max: Math.max(25, lineCount * 2 + 4) };
}

// Plan a roundup reel without building it. `entries` are the stories in the
// editor's order, each { story, slideCopy, raw } and already fact-checked.
// The intro line plays under the "N Good News Stories Today" title; each
// story's lines carry `story: n`, so the draft can pin its photo and counter.
async function planRoundup(entries) {
  const blocked = missingPrerequisite();
  if (blocked) throw new Error(blocked);

  const lib = await catalogue.loadCatalogue();
  if (!lib.images.length && !lib.generic.length) {
    throw new Error(
      `no images under ${catalogue.IMAGE_PREFIX()} or ${catalogue.GENERIC_PREFIX()} ` +
      `in ${catalogue.VIDEO_BUCKET()} — upload b-roll before enabling reels`
    );
  }

  const { script, hook, lines, mood, wordCount } = await writeRoundupScript(entries);
  const storyKeywords = [...new Set(
    entries.flatMap(e => storyKeywordsFor(e.story, e.slideCopy, lib.stocked))
  )].slice(0, 10);
  const shots = await planShots(
    { headline: hook }, { pillar: 'a roundup of good news stories' },
    script, lines, lib, storyKeywords, { bounds: roundupBounds(lines.length) }
  );

  return {
    script,
    hook,
    mood,
    wordCount,
    lines,
    shots: shots.map(s => ({
      line: s.line, keywords: s.keywords, key: s.key,
      image: catalogue.labelOf(s.key),
      motion: s.motion, transition: s.transition,
    })),
    stockedKeywords: [...lib.stocked].sort(),
    library: catalogue.libraryEntries(lib),
  };
}

// Plan the shots for a script the editor wrote themselves (own-script.js has
// already split it into lines). `subject` is { story, slideCopy } for a
// single reel, or { roundup: true, hook } for a roundup.
async function planOwnScript(lines, subject) {
  const blocked = missingPrerequisite({ ownVoice: true });
  if (blocked) throw new Error(blocked);
  const lib = await catalogue.loadCatalogue();
  if (!lib.images.length && !lib.generic.length) {
    throw new Error(`no images under ${catalogue.IMAGE_PREFIX()} or ${catalogue.GENERIC_PREFIX()} in ${catalogue.VIDEO_BUCKET()}`);
  }
  const script = lines.map(l => l.text).join(' ');
  // A script of the usual length gets the usual 15–25 cuts; a longer one
  // keeps the same pace, about two a line.
  const bounds = subject.roundup || lines.length > 9 ? roundupBounds(lines.length) : undefined;
  const story = subject.roundup ? { headline: subject.hook } : subject.story;
  const slideCopy = subject.roundup ? { pillar: 'a roundup of good news stories' } : subject.slideCopy;
  const storyKeywords = subject.roundup
    ? [...lib.stocked].slice(0, 10)
    : storyKeywordsFor(subject.story, subject.slideCopy, lib.stocked);
  const shots = await planShots(story, slideCopy, script, lines, lib, storyKeywords, bounds ? { bounds } : {});
  return {
    script,
    lines,
    wordCount: script.split(/\s+/).filter(Boolean).length,
    shots: shots.map(s => ({
      line: s.line, keywords: s.keywords, key: s.key,
      image: catalogue.labelOf(s.key),
      motion: s.motion, transition: s.transition,
    })),
    stockedKeywords: [...lib.stocked].sort(),
    library: catalogue.libraryEntries(lib),
  };
}

// Where each story sits in a roundup's lines: { n, first, last } for every
// story with at least one line left after blanked lines were dropped.
function storySpans(lines) {
  const spans = new Map();
  lines.forEach((l, i) => {
    const n = Number(l.story);
    if (!Number.isInteger(n) || n < 1) return;
    const span = spans.get(n) || { n, first: i, last: i };
    span.last = i;
    spans.set(n, span);
  });
  return [...spans.values()].sort((a, b) => a.n - b.n);
}

// `approved` (optional) is a reviewed draft: { lines, shots, mood } with the
// editor's changes. When present, the script/plan steps are skipped and the
// reel is built from exactly what was approved — keywords re-resolved against
// today's library, empty lines dropped along with their shots.
//
// `extra.roundup` makes it a roundup reel: { covers: { key: dataUri },
// stories: [{ n, coverKey, credit }] }. It is built only from an approved
// draft; each story opens on its own photo, credited, under an "n/N" counter.
//
// `extra.recording` voices it with the editor's own recording instead of the
// AI: { file, pauses: 'tighten'|'keep' } (own-voice.js). Also only from an
// approved draft. Lines the recording skipped are dropped with their shots,
// and the captions show what was actually said. With `kind: 'video'` the
// recording is a camera clip, also shown in a corner as the editor speaks:
// `pip: { corner, style }` (own-video.js).
async function generateReel(story, slideCopy, raw, coverUri, approved, extra = {}) {
  const roundup = extra.roundup || null;
  const recording = extra.recording && extra.recording.file ? extra.recording : null;
  const blocked = missingPrerequisite({ ownVoice: Boolean(recording) });
  if (blocked) throw new Error(blocked);
  if (!(await ff.isAvailable())) {
    throw new Error('ffmpeg/ffprobe not found on PATH — install ffmpeg to build reels');
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rally-reel-'));

  try {
    console.log(`  [reel] reading the ${catalogue.VIDEO_BUCKET()} catalogue...`);
    const lib = await catalogue.loadCatalogue();
    console.log(
      `  [reel] ${lib.images.length} keyworded images (${lib.stocked.size} keywords stocked) ` +
      `from ${lib.prefixes.image || '(bucket root)'}, ${lib.generic.length} generic, ` +
      `${lib.tracks.length} tracks, ${lib.outros.length} outro(s)`
    );
    if (!lib.images.length && !lib.generic.length) {
      throw new Error(
        `no images under ${lib.prefixes.image || '(bucket root)'} or ` +
        `${lib.prefixes.generic || '(bucket root)'} in ${catalogue.VIDEO_BUCKET()} — ` +
        `upload b-roll, or point R2_REELS_IMAGE_PREFIX at the folder it's in ` +
        `(npm run reel-assets shows what the bucket holds)`
      );
    }

    const storyKeywords = roundup
      ? [...lib.stocked].slice(0, 6)
      : storyKeywordsFor(story, slideCopy, lib.stocked);
    const fromApproved = Boolean(approved && Array.isArray(approved.lines));
    if (roundup && !fromApproved) throw new Error('A roundup reel is only built from its confirmed script');
    if (recording && !fromApproved) throw new Error('A reel with your own recording is only built from its confirmed script');
    let ownVoice = null;
    let camera = null;

    // Every usable article photo, by the key shots name it with.
    const coverFiles = new Map();
    const coverFile = roundup ? null : writeCoverImage(workDir, coverUri);
    if (coverFile) coverFiles.set(COVER_KEY, coverFile);
    if (roundup) {
      for (const [key, uri] of Object.entries(roundup.covers || {})) {
        if (!catalogue.isCoverKey(key)) continue;
        const file = writeCoverImage(workDir, uri, key.replace(/[^a-z0-9-]/gi, ''));
        if (file) coverFiles.set(key, file);
        else console.warn(`  [reel] ${key}: the story's photo is unusable — it opens on library footage instead`);
      }
    }
    let script, hook, lines, mood, wordCount, plannedShots;

    if (fromApproved) {
      // The editor's cut. Blanked lines are dropped and shot indexes remapped
      // so the remaining shots stay glued to the lines they were planned for.
      const keptIndex = new Map();
      lines = [];
      approved.lines.forEach((l, i) => {
        const text = String((l && l.text) || '').replace(/\s+/g, ' ').trim();
        if (!text) return;
        keptIndex.set(i, lines.length);
        lines.push(l.story ? { text, part: l.part, story: Number(l.story) } : l.part ? { text, part: l.part } : { text });
      });
      if (!lines.length) throw new Error('Approved reel has no script lines left');

      let remapped = (approved.shots || [])
        .filter(s => keptIndex.has(Number(s && s.line)))
        .map(s => ({ ...s, line: keptIndex.get(Number(s.line)) }));

      // The editor's own recording: each line where it was actually said, and
      // a line the recording skipped goes, as a blanked one does.
      if (recording) {
        // "My video": the camera clip, steadied, so its sound and picture
        // share one clock; the voice is taken from it as from a recording.
        if (recording.kind === 'video') camera = await ownVideo.normalizeCamera(workDir, recording.file);
        ownVoice = await voiceFromRecording(workDir, camera ? camera.path : recording.file, lines, {
          pauses: recording.pauses, repair: recording.repair, transcriber: recording.transcriber,
        });
        const again = new Map(ownVoice.kept.map((old, k) => [old, k]));
        // Reported as the draft's own line numbers, blanked lines counted.
        const original = new Map([...keptIndex].map(([orig, kept]) => [kept, orig]));
        ownVoice.dropped = ownVoice.dropped.map(k => original.get(k));
        lines = ownVoice.kept.map((old, k) => ({ ...lines[old], text: ownVoice.captions[k] || lines[old].text }));
        remapped = remapped
          .filter(s => again.has(s.line))
          .map(s => ({ ...s, line: again.get(s.line) }));
        if (!remapped.length) throw new Error('None of the shots survived matching your recording to the script');
      }

      script = lines.map(l => l.text).join(' ');
      hook = String(approved.hook || '').trim();
      mood = String(approved.mood || 'uplifting');
      wordCount = script.split(/\s+/).length;
      plannedShots = resolveDraftShots(
        remapped, lines.length, lib, storyKeywords, { covers: [...coverFiles.keys()] }
      );
      const reviewed = new Set(remapped.map(s => s.key).filter(Boolean));
      const verbatim = plannedShots.filter(s => reviewed.has(s.key)).length;
      console.log(
        `  [reel] building from the approved draft — ${lines.length} lines, ` +
        `${plannedShots.length} shots, ${verbatim} on the exact image approved in review`
      );
    } else {
      // 1 · script
      console.log('  [reel] writing the 20–30s script...');
      ({ script, hook, lines, mood, wordCount } = await writeReelScript(story, slideCopy, raw));
      console.log(`  [reel] ${wordCount} words across ${lines.length} lines (mood: ${mood})`);

      // 2 · cuts
      console.log('  [reel] planning the cuts...');
      plannedShots = await planShots(story, slideCopy, script, lines, lib, storyKeywords);
    }

    // The reel opens on the article's own photo, so the first shot is swapped
    // for it. Counts and pacing are untouched — only what shot 1 shows. (A
    // roundup's photos are pinned in its draft, one per story.)
    if (coverFile) {
      plannedShots[0] = {
        ...plannedShots[0],
        key: COVER_KEY,
        // A slow establishing push on the photo the story is actually about.
        motion: 'push-in',
        transition: 'cut',
      };
    } else if (coverUri) {
      console.warn('  [reel] article cover photo unusable — opening on library footage instead');
    }

    // 3 · voice — the AI's, line by line, or the editor's own, cut into lines
    let voice, voiceFiles, durations;
    if (ownVoice) {
      voice = { label: camera ? 'Your own video' : 'Your own recording' };
      ({ files: voiceFiles, durations } = ownVoice);
    } else {
      voice = await narrateLines(lines);
      ({ files: voiceFiles, durations } = await asm.normalizeVoiceClips(workDir, voice.clips, voice.ext));
    }
    const spoken = durations.reduce((a, b) => a + b, 0);
    console.log(`  [reel] narration recorded — ${spoken.toFixed(1)}s of speech`);

    // The edit, timed against the voice that will actually play. A reviewed cut
    // is never densified: splitting a long shot pulls a fresh image out of the
    // library, and the editor only ever approved the ones they were shown.
    const timeline = buildTimeline(
      lines, plannedShots, durations, lib, hook,
      { densify: !fromApproved, gaps: ownVoice ? ownVoice.gaps : null }
    );
    console.log(
      `  [reel] timeline: ${timeline.shots.length} shots over ` +
      `${timeline.videoDuration.toFixed(1)}s, ${timeline.captions.length} captions`
    );

    const narrationPath = await asm.buildNarration(workDir, timeline.segments, voiceFiles);

    // 4 · music
    // The editor can mute the bed for a story that plays better dry — a
    // sombre subject, or narration that a track fights rather than lifts.
    const muted = Boolean(approved && approved.noMusic);
    const track = muted ? null : catalogue.pickTrack(lib.tracks);
    let musicPath = null;
    if (muted) {
      console.log('  [reel] music muted in review — voice only');
    } else if (track) {
      musicPath = await catalogue.downloadObject(
        track, path.join(workDir, `music${path.extname(track) || '.mp3'}`)
      );
      console.log(`  [reel] music bed: ${track}`);
    } else {
      console.warn(
        `  [reel] no tracks under ${lib.prefixes.audio || '(bucket root)'} — reel will run voice-only`
      );
    }

    // 5 · pictures
    console.log('  [reel] downloading footage...');
    const imagePaths = new Map(coverFiles);
    for (const shot of timeline.shots) {
      if (imagePaths.has(shot.key)) continue;
      const dest = path.join(
        workDir, `img-${imagePaths.size}${path.extname(shot.key) || '.jpg'}`
      );
      imagePaths.set(shot.key, await catalogue.downloadObject(shot.key, dest));
    }

    // The photo credit belongs to the opening shot, but is held for a readable
    // minimum in case the first cut is a fast one.
    const photoCredit = coverFile ? slideCopy.source : '';

    // A roundup: each story's photo credited where it plays, and its counter
    // up from its first line to its last.
    const storyCredits = [];
    const storyCounters = [];
    if (roundup) {
      const spans = storySpans(lines);
      const total = roundup.stories ? roundup.stories.length : spans.length;
      for (const span of spans) {
        const meta = (roundup.stories || []).find(x => Number(x.n) === span.n) || {};
        const shot = timeline.shots.find(sh =>
          sh.key === meta.coverKey && sh.line >= span.first && sh.line <= span.last);
        if (shot && meta.credit) {
          const start = shot.start + 0.15;
          storyCredits.push({
            text: meta.credit, start,
            end: Math.min(timeline.videoDuration, start + Math.max(CREDIT_MIN, shot.duration)),
          });
        }
        storyCounters.push({
          text: `${span.n}/${total}`,
          start: Math.max(0, timeline.lineTimings[span.first].start - 0.1),
          end: Math.min(timeline.videoDuration, timeline.lineTimings[span.last].end + 0.2),
        });
      }
    }

    const pip = camera ? ownVideo.pipOptions(recording.pip) : null;
    const overlays = await renderOverlays(
      timeline.captions.map(c => ({ text: c.text, hook: c.hook })), photoCredit,
      { credits: storyCredits.map(c => c.text), counters: storyCounters.map(c => c.text), pip }
    );

    const timedLayers = timeline.captions.map((cap, i) => {
      const file = path.join(workDir, `caption-${i}.png`);
      fs.writeFileSync(file, overlays.captions[i]);
      return { file, start: cap.start, end: cap.end };
    });

    if (overlays.credit) {
      const file = path.join(workDir, 'credit.png');
      fs.writeFileSync(file, overlays.credit);
      // Stacked last so it sits above the captions if they ever overlap.
      timedLayers.push({
        file,
        start: 0.15,
        end: Math.min(timeline.videoDuration, Math.max(CREDIT_MIN, timeline.shots[0].duration)),
      });
    }

    [[storyCredits, overlays.credits, 'story-credit'], [storyCounters, overlays.counters, 'counter']]
      .forEach(([timed, images, name]) => timed.forEach((t, i) => {
        const file = path.join(workDir, `${name}-${i}.png`);
        fs.writeFileSync(file, images[i]);
        timedLayers.push({ file, start: t.start, end: t.end });
      }));

    const brandFile = path.join(workDir, 'brand.png');
    fs.writeFileSync(brandFile, overlays.brand);

    console.log(`  [reel] rendering ${timeline.shots.length} moving shots...`);
    const clipFiles = [];
    for (let i = 0; i < timeline.shots.length; i++) {
      const shot = timeline.shots[i];
      clipFiles.push(await asm.renderShotClip(workDir, shot, i, imagePaths.get(shot.key)));
    }

    console.log('  [reel] chaining transitions...');
    const montage = await asm.chainShots(workDir, clipFiles, timeline.shots);

    console.log('  [reel] burning in captions...');
    let main = await asm.overlayTimedLayers(
      workDir, montage, timedLayers, brandFile, timeline.videoDuration
    );

    // The editor's own video in its corner, until the Follow Us ending.
    let pipUsed = null;
    if (camera) {
      const added = await ownVideo.addPictureInPicture(
        workDir, main, camera, ownVoice, timeline.segments, durations, timeline.videoDuration, pip
      );
      main = added.path;
      pipUsed = { style: added.style, corner: added.corner };
    }

    // 6 · the Follow Us ending
    const outroKey = catalogue.pickOutro(lib.outros);
    let outroVideo = null;
    if (outroKey) {
      try {
        outroVideo = await catalogue.downloadObject(
          outroKey, path.join(workDir, `outro-src${path.extname(outroKey) || '.mp4'}`)
        );
      } catch (e) {
        console.warn(`  [reel] could not fetch ${outroKey} (${e.message}) — rendering a card instead`);
      }
    } else {
      console.warn(
        `  [reel] no MP4 under ${lib.prefixes.outro || '(bucket root)'} — rendering a Follow Us card instead`
      );
    }
    let outroStill = null;
    if (!outroVideo) {
      outroStill = path.join(workDir, 'outro-still.png');
      fs.writeFileSync(outroStill, await renderFollowCard());
    }
    const outro = await asm.prepareOutro(workDir, outroVideo, outroStill);
    const video = await asm.appendOutro(workDir, main, timeline.videoDuration, outro);

    // 7 · sound
    console.log('  [reel] mixing audio...');
    const audio = await asm.buildAudio(
      workDir, narrationPath, musicPath, video.duration, timeline.narrationDuration,
      ownVoice ? { underVoice: OWN_VOICE_MUSIC } : {}
    );

    const reelPath = await asm.mux(workDir, video.path, audio);
    const buffer = fs.readFileSync(reelPath);
    const duration = await ff.ffprobeDuration(reelPath);

    console.log(
      `  [reel] built ${(buffer.length / 1024 / 1024).toFixed(1)} MB, ${duration.toFixed(1)}s`
    );

    return {
      buffer,
      duration,
      script,
      hook,
      lines,
      mood,
      wordCount,
      shots: timeline.shots.map(s => ({
        key: s.key === COVER_KEY ? `article photo (${slideCopy.source || 'uncredited'})`
          : catalogue.isCoverKey(s.key) ? `article photo (${s.key.replace(/\D/g, '') ? `story ${s.key.replace(/\D/g, '')}` : 'story'})`
          : s.key,
        motion: s.motion,
        transition: s.transition,
        start: Number(s.start.toFixed(2)),
        duration: Number(s.duration.toFixed(2)),
      })),
      captions: timeline.captions.map(c => c.text),
      voice: voice.label,
      // What matching the recording to the script found, for Studio to show.
      recording: ownVoice ? {
        matchRate: Number(ownVoice.matchRate.toFixed(3)),
        dropped: ownVoice.dropped,
        pauses: ownVoice.gaps ? 'keep' : 'tighten',
        seconds: Number(ownVoice.duration.toFixed(1)),
        video: pipUsed,
      } : null,
      track,
      musicMuted: muted,
      outroSource: outroVideo ? outroKey : 'rendered fallback card',
    };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = { generateReel, planReel, planRoundup, planOwnScript, storySpans, roundupBounds, isConfigured, missingPrerequisite, describeProvider };
