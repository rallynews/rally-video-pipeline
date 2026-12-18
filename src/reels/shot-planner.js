const path = require('path');

const { chatCompletion, parseJSON } = require('../openrouter');
const { pickImage, pickRequested, hasKey, labelOf, tokenize, COVER_KEY, isCoverKey } = require('./r2-catalogue');
const { bankPrompt, filterToBank } = require('./keywords');

// Step 2 of the reel flow. Mistral reads the script back and decides where the
// picture cuts — every second or two — then names the keywords for the image
// each cut lands on. Only keywords that exist in the R2 library are offered, so
// every shot resolves to a real file.
//
// The plan is expressed per line (a line = one voiced sentence), because line
// timings are the only timings we will actually know. How long each shot is on
// screen falls out of the recorded voice in the timeline builder.

const MOTIONS = ['push-in', 'pull-out', 'pan-left', 'pan-right', 'pan-up', 'pan-down'];
const TRANSITIONS = ['cut', 'whip-left', 'whip-right', 'dissolve', 'flash', 'zoom-punch'];

const SHOT_BOUNDS = { min: 15, max: 25 };

function clampMotion(value, i) {
  const v = String(value || '').toLowerCase().trim();
  if (MOTIONS.includes(v)) return v;
  // Alternate push/pull so a fallback plan still breathes.
  return MOTIONS[i % MOTIONS.length];
}

function clampTransition(value, i) {
  const v = String(value || '').toLowerCase().trim();
  if (TRANSITIONS.includes(v)) return v;
  return i % 4 === 0 ? 'whip-left' : 'cut';
}

// Force the plan into the 15–25 shot window the brief asks for, weighting each
// line by how much of the script it carries so long lines get the extra cuts.
function rebalanceShotCounts(counts, lines, bounds = SHOT_BOUNDS) {
  const weights = lines.map(l => Math.max(1, l.text.split(/\s+/).length));
  let total = counts.reduce((a, b) => a + b, 0);

  const order = weights
    .map((w, i) => ({ i, w }))
    .sort((a, b) => b.w - a.w)
    .map(x => x.i);

  let guard = 0;
  while (total < bounds.min && guard++ < 200) {
    for (const i of order) {
      if (total >= bounds.min) break;
      if (counts[i] < 3) { counts[i]++; total++; }
    }
    if (order.every(i => counts[i] >= 3)) break;
  }

  guard = 0;
  const reverse = [...order].reverse();
  while (total > bounds.max && guard++ < 200) {
    for (const i of reverse) {
      if (total <= bounds.max) break;
      if (counts[i] > 1) { counts[i]--; total--; }
    }
    if (reverse.every(i => counts[i] <= 1)) break;
  }

  return counts;
}

// Turn the model's per-line plan into a flat, validated shot list with a real
// R2 object key on every shot.
function resolveShots(plan, lines, catalogue, storyKeywords, bounds = SHOT_BOUNDS) {
  const byLine = new Map();
  for (const entry of Array.isArray(plan) ? plan : []) {
    const idx = Number(entry && entry.index);
    if (Number.isInteger(idx) && idx >= 0 && idx < lines.length) {
      byLine.set(idx, Array.isArray(entry.shots) ? entry.shots : []);
    }
  }

  const counts = lines.map((_, i) => {
    const raw = (byLine.get(i) || []).length;
    return Math.min(3, Math.max(1, raw || 2));
  });
  rebalanceShotCounts(counts, lines, bounds);

  const used = new Set();
  let previous = null;
  const shots = [];

  for (let i = 0; i < lines.length; i++) {
    const planned = byLine.get(i) || [];
    for (let s = 0; s < counts[i]; s++) {
      const spec = planned[s] || planned[planned.length - 1] || {};
      // Anything off the bank is dropped here rather than at match time, so a
      // shot always carries keywords the library could actually answer. With
      // nothing left, fall back to the story's own keywords.
      const asked = filterToBank(spec.keywords);
      const keywords = asked.length ? asked : storyKeywords;

      const key = pickImage(catalogue, keywords, used, previous);
      if (!key) throw new Error('R2 image library is empty — nothing to cut to');
      used.add(key);
      previous = key;

      shots.push({
        line: i,
        key,
        keywords,
        motion: clampMotion(spec.motion, shots.length),
        // The very first shot has nothing to transition from.
        transition: shots.length === 0 ? 'cut' : clampTransition(spec.transition, shots.length),
      });
    }
  }

  return shots;
}

// `options.bounds` overrides the shot count window (a roundup reel runs about
// three times as long, so it needs about three times the cuts).
async function planShots(story, slideCopy, script, lines, catalogue, storyKeywords, options = {}) {
  const bounds = options.bounds || SHOT_BOUNDS;
  // Words the library can answer today. Keywords with no image behind them are
  // still legal — they fall through to the generic pool — but the planner is
  // pointed at the stocked ones first so most cuts land on a real subject.
  const stocked = [...catalogue.stocked].sort();

  let plan = [];
  try {
    const content = await chatCompletion({
      max_tokens: 1800,
      messages: [
        {
          role: 'system',
          content: `You are the editor cutting a 9:16 short-form video for Rally News. You are given a spoken script already broken into numbered lines, and the keyword library of b-roll stills available to you.

Your job: decide where the picture CUTS, and what it cuts TO.

PACING — this is the whole point:
- The picture changes every 1–2 seconds. It should never sit still on one image for long.
- Each line of script is roughly 2–4 seconds of speech. Give a short line 1 shot, a normal line 2 shots, a long or high-energy line 3 shots.
- Aim for ${bounds.min}–${bounds.max} shots across the whole video.

KEYWORDS — the only thing that picks the image:
- For each shot give 1–3 keywords describing what should be on screen at that exact moment.
- You MUST choose from the keyword bank below. Any word outside it is discarded and the shot falls back to a generic filler image, so an off-bank word is a wasted shot.

KEYWORD BANK:
${bankPrompt()}

- These bank keywords have a photo in the library RIGHT NOW — prefer them wherever they fit: ${stocked.length ? stocked.join(', ') : '(library is empty)'}
- There is exactly ONE photo behind each keyword. Asking for the same keyword twice does NOT get you that photo twice — the second shot is quietly substituted with something else. So use each keyword AT MOST ONCE in the whole video, and reach for a different one every shot.
- Match the picture to what is being SAID at that moment, not to the story in general. If the line is about a river, ask for river. If the line names a result, ask for something that reads as success or scale.
- When a line has no obvious subject, cut to a keyword from the "Light & texture" or "People & emotion" groups rather than reusing an earlier one.

MOTION — every shot moves, never a still frame. One of: ${MOTIONS.join(', ')}.
- push-in / pull-out for emotional or reflective lines.
- pan-left / pan-right for momentum and lists.
- pan-up for scale and reveals, pan-down for grounding.
- Vary it. Do not use push-in on every shot.

TRANSITION — how the picture gets to this shot. One of: ${TRANSITIONS.join(', ')}.
- cut: the default, use it for most shots.
- whip-left / whip-right: fast, energetic — use on a beat change or when the story turns.
- dissolve: soft, use for reflective or emotional moments.
- flash: a bright hit — use sparingly, at most once, on the biggest result.
- zoom-punch: use at most once, on the hook or the payoff.
- The majority of transitions must be plain cuts. At most 6 non-cut transitions in the whole video.

Return VALID JSON only, no markdown, one entry per script line:
{"lines":[{"index":0,"shots":[{"keywords":["kw","kw"],"motion":"push-in","transition":"cut"}]}]}`,
        },
        {
          role: 'user',
          content: `Story: "${story.headline}" (${slideCopy.pillar})

Full script:
${script}

Numbered lines to cut against:
${lines.map((l, i) => `${i}. ${l.text}${l.caption ? `   [on-screen: ${l.caption}]` : ''}`).join('\n')}

Plan the cuts and return the JSON described above.`,
        },
      ],
    });

    const parsed = parseJSON(content);
    plan = parsed.lines || parsed.shots || [];
  } catch (err) {
    // A missing plan is recoverable — resolveShots falls back to two
    // story-keyword shots per line, which still cuts on the beat.
    console.warn(`  [reel] shot planning call failed (${err.message}) — using default pacing.`);
  }

  const shots = resolveShots(plan, lines, catalogue, storyKeywords, bounds);
  console.log(`  [reel] planned ${shots.length} shots across ${lines.length} lines`);
  return shots;
}

// Build a reviewed draft's shot list against today's library.
//
// Every shot in the draft was shown to the editor as a thumbnail of a specific
// file, and the picker writes that file's object key back onto the shot. So the
// key IS the decision — approved as-is or edited, it is honoured verbatim here:
// no de-duplication, no "already spent" substitution, no re-roll. Two shots may
// carry the same photo if that is what was approved. What the editor saw is
// what gets built.
//
// The keyword ladder only comes back out when a reviewed key can no longer be
// resolved — an image renamed or deleted between the morning draft and the
// approval — or for drafts written before the picker recorded keys at all.
// Shots whose line no longer exists (the editor blanked the line) are dropped,
// and any surviving line left with no shots gets one so the timeline never has
// a hole.
// `options.covers`: the article-photo keys usable in this build (a single
// reel's, or each roundup story's whose photo could be fetched). A shot the
// editor put one of them on keeps it, and a roundup shot pinned to its story's
// photo (`cover` with a `coverKey`) opens on that photo. An unusable photo
// falls back to the shot's library image, or to keywords, like any image that
// has left the library. `options.cover: true` is the single reel's shorthand.
function resolveDraftShots(draftShots, lineCount, catalogue, storyKeywords, options = {}) {
  const covers = new Set(options.covers || []);
  if (options.cover) covers.add(COVER_KEY);
  const used = new Set();
  let previous = null;
  const shots = [];

  for (const spec of Array.isArray(draftShots) ? draftShots : []) {
    if (!spec || typeof spec !== 'object') continue;
    const line = Number(spec.line);
    if (!Number.isInteger(line) || line < 0 || line >= lineCount) continue;

    const chosen = String(spec.key || '');
    const asked = filterToBank(spec.keywords);

    // An article photo: a roundup story's opening shot, or one reused by the
    // editor. It isn't a library file, may repeat, and spends no keyword, so
    // it skips the label check and the `used` set.
    const photo = spec.cover && spec.coverKey && covers.has(spec.coverKey) ? spec.coverKey
      : isCoverKey(chosen) && covers.has(chosen) ? chosen : null;
    if (photo) {
      previous = photo;
      shots.push({
        line,
        key: photo,
        keywords: asked.length ? asked : storyKeywords,
        motion: clampMotion(spec.motion, shots.length),
        transition: shots.length === 0 ? 'cut' : clampTransition(spec.transition, shots.length),
      });
      continue;
    }

    // `image` is the label of the file the editor was looking at. The review
    // app keeps it in step with `key`, so when the two disagree the file was
    // chosen by the OLD app — which wrote the pick into the label and left the
    // key on the draft's original image. The label is the later decision, so
    // the keywords behind it win and the stale key is ignored.
    const label = labelOf(chosen);
    const relabelled = Boolean(spec.image && label && String(spec.image) !== label);

    let key = !relabelled && hasKey(catalogue, chosen) ? chosen : null;
    if (isCoverKey(chosen)) {
      console.warn('  [reel] the article photo is unusable — that shot falls back to library footage');
    }
    let keywords = asked;

    if (!key) {
      if (chosen && !relabelled) {
        console.warn(
          `  [reel] ${chosen} is no longer in the library — falling back to ` +
          `keywords (${asked.join(', ') || 'story'}) for that shot`
        );
      }
      keywords = asked.length ? asked : storyKeywords;
      key = pickRequested(catalogue, keywords, used, previous);
    }
    if (!key) throw new Error('R2 image library is empty — nothing to cut to');

    used.add(key);
    previous = key;

    shots.push({
      line,
      key,
      keywords: keywords.length ? keywords : filterToBank(tokenize(path.basename(key))),
      motion: clampMotion(spec.motion, shots.length),
      transition: shots.length === 0 ? 'cut' : clampTransition(spec.transition, shots.length),
    });
  }

  // A kept line with no shots would be a hole in the picture. Every drafted
  // line is given shots and the editor can't delete them, so this is a guard
  // against a malformed file rather than a path a reviewer can reach — which
  // is why it's allowed to reach for an image the editor never saw.
  for (let i = 0; i < lineCount; i++) {
    if (shots.some(s => s.line === i)) continue;
    const key = pickImage(catalogue, storyKeywords, used, previous);
    if (!key) throw new Error('R2 image library is empty — nothing to cut to');
    used.add(key);
    shots.push({ line: i, key, keywords: storyKeywords, motion: clampMotion(null, i), transition: 'cut' });
  }

  shots.sort((a, b) => a.line - b.line);
  return shots;
}

module.exports = { planShots, resolveShots, resolveDraftShots, MOTIONS, TRANSITIONS, SHOT_BOUNDS };
