#!/usr/bin/env node
// Checks the Good News Roundup reel — one video telling 3–7 stories — with no
// credentials:
//
//   npm run roundup-check                  # the offline checks below
//   npm run roundup-check -- --render      # …and build a real six-story MP4,
//                                          # with tones for the voice, coloured
//                                          # stills for the library and photos
//   npm run roundup-check -- --render --out <dir>
//
//   (a) the script keeps every story, in order, and repairs what a model gets
//       wrong (a skipped story, a rambling intro) from the fact-checked outline
//   (b) the draft pins each story's photo to its first shot, offers every
//       photo in the picker, and keeps which line belongs to which story
//   (c) the builder opens each story on its photo — or library footage when a
//       photo is unusable — and keeps the story spans after a blanked line
//   (d) the captions list every story, and the first comment every link
//   (e) rendered: 1080×1920, under Facebook's 90-second Reel limit

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

process.env.R2_VIDEO_PUBLIC_URL = process.env.R2_VIDEO_PUBLIC_URL || 'https://videos.example';

const args = process.argv.slice(2);
const render = args.includes('--render');
const outDir = args.includes('--out') ? args[args.indexOf('--out') + 1] : process.cwd();

if (render) {
  // Tones as long as an unhurried read of each line, in place of the voice.
  // Set before src/reels loads, since it takes these functions at load time.
  const ff = require('../src/reels/ffmpeg');
  const voice = require('../src/reels/voice');
  voice.isConfigured = () => true;
  voice.narrateLines = async ls => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'roundup-voice-'));
    const clips = [];
    for (const [i, l] of ls.entries()) {
      const secs = Math.max(0.8, l.text.split(/\s+/).length / 2.6);
      const f = path.join(dir, `voice-${i}.mp3`);
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `sine=frequency=${220 + 20 * (i % 12)}:duration=${secs}`, '-af', 'volume=0.4', f]);
      clips.push(fs.readFileSync(f));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    return { provider: 'offline', label: 'offline tone', ext: 'mp3', clips };
  };
}

const writer = require('../src/reels/roundup-writer');
const catalogue = require('../src/reels/r2-catalogue');
const { resolveDraftShots } = require('../src/reels/shot-planner');
const { buildRoundupDraft, roundupCaptions, LINKS_PAGE } = require('../src/batch/draft');
const { captionLinks } = require('../src/tracking');

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log(`  ✓ ${name}`); }
  catch (e) { failures++; console.log(`  ✗ ${name}\n      ${e.stack ? e.stack.split('\n').slice(0, 3).join('\n      ') : e.message}`); }
}

// Six stories as the pipeline has them after research and fact-check.
const TOPICS = [
  ['Wolves return to the Alps after a century', 'Wolves Are Back in the Alps', 'Rewilding groups counted forty packs this spring.', '#Rewilding'],
  ['Town turns parking lots into community gardens', 'Parking Lots Became Gardens', 'Three hundred families now grow their own vegetables.', '#CommunityGarden'],
  ['Solar becomes the cheapest power in forty countries', 'Solar Just Got Cheapest', 'Bills fell for millions of households.', '#CleanEnergy'],
  ['Grandmother earns her degree at ninety-two', 'A Degree at Ninety-Two', 'She graduated alongside her granddaughter.', '#NeverTooLate'],
  ['Coral reef recovers faster than expected', 'The Reef Is Healing', 'Coral cover doubled in five years.', '#OceanConservation'],
  ['Volunteers plant a million trees along a river', 'A Million Trees Planted', 'The river banks are holding again.', '#TreePlanting'],
];

function entryFor([headline, coverHeadline, resultLine, tag], i) {
  return {
    story: {
      article_id: 100 + i, headline, summary: `${headline}.`, publisher: `Outlet ${i + 1}`,
      url: `https://rally.news/?article=${encodeURIComponent(headline.replace(/ /g, '+'))}&id=${100 + i}`,
      thumbnail: null,
    },
    slideCopy: {
      headline: coverHeadline, challenge: 'It had looked hopeless.', solution: 'People stepped in.',
      resultHeading: coverHeadline, resultLine, whyMatters: 'It shows change is possible.', source: `Outlet ${i + 1}`,
    },
    raw: { captionLead: `${resultLine} A small story with a big lesson.`, whyMatters: 'It shows change is possible.' },
    captions: { hashtags: `#goodnews #positivenews ${tag}` },
    pillar: 'Climate & Environment',
    sources: [`https://source${i + 1}.example/story`],
    verification: { ran: true, report: [{ field: 'headline', verdict: 'confirmed' }] },
    coverUrl: `https://videos.example/drafts/batch-9/item-3/story-${i + 1}/cover.jpg`,
  };
}
const ENTRIES = TOPICS.map(entryFor);

// What a model might send back: story 4 left out, a rambling intro.
const MODEL_ANSWER = {
  intro: 'Okay so here are six honestly lovely good news stories that your social media feed absolutely definitely did not show you at all today, promise.',
  stories: [1, 2, 3, 5, 6].map(n => ({
    n,
    lines: [
      `${ENTRIES[n - 1].slideCopy.headline} — and it's even better than it sounds.`,
      `${ENTRIES[n - 1].slideCopy.resultLine} That's a real turnaround.`,
      'Honestly, that is exactly the kind of news we need right now.',
    ],
  })),
  outro: 'Which one made your day? Tell us below.',
  mood: 'Hopeful!',
};

// A small library: stills with keywords, plus a generic pool.
const LIB = {
  images: ['forest', 'river', 'wolf', 'garden', 'solar', 'reef', 'hands', 'city', 'sunrise', 'mountain', 'smile', 'children']
    .map(k => ({ key: `images/${k}.jpg`, keywords: [k] })),
  generic: ['generic/light-01.jpg', 'generic/light-02.jpg', 'generic/light-03.jpg'],
  tracks: ['audio/bed.mp3'],
  outros: [],
  stocked: new Set(['forest', 'river', 'wolf', 'garden', 'solar', 'reef', 'hands', 'city', 'sunrise', 'mountain', 'smile', 'children']),
  prefixes: { image: 'images/', generic: 'generic/', audio: 'audio/', outro: 'outro/' },
};

// A plan as planRoundup would return it: two shots a line, from the library.
function planFor(lines) {
  const keys = [...LIB.images.map(i => i.key), ...LIB.generic];
  const shots = [];
  lines.forEach((_, i) => {
    for (let k = 0; k < 2; k++) {
      const key = keys[(i * 2 + k) % keys.length];
      shots.push({ line: i, key, keywords: [catalogue.labelOf(key)], image: catalogue.labelOf(key), motion: k ? 'pan-left' : 'push-in', transition: k ? 'cut' : 'dissolve' });
    }
  });
  return {
    script: lines.map(l => l.text).join(' '), hook: writer.roundupHook(ENTRIES.length),
    mood: 'hopeful', wordCount: 0, lines, shots,
    stockedKeywords: [...LIB.stocked].sort(), library: catalogue.libraryEntries(LIB),
  };
}

(async () => {
  console.log('\nroundup-check\n');

  const lines = writer.assembleLines(MODEL_ANSWER, ENTRIES);

  await check('(a) every story is in the script, in order, with intro and outro', () => {
    assert.strictEqual(lines[0].part, 'intro');
    assert.strictEqual(lines[lines.length - 1].part, 'outro');
    const order = [...new Set(lines.filter(l => l.story).map(l => l.story))];
    assert.deepStrictEqual(order, [1, 2, 3, 4, 5, 6]);
  });

  await check('(a) a skipped story is told from its own fact-checked outline', () => {
    const four = lines.filter(l => l.story === 4).map(l => l.text);
    assert.deepStrictEqual(four, ['A Degree at Ninety-Two.', 'She graduated alongside her granddaughter.']);
  });

  await check('(a) a rambling intro falls back to the line, naming the count', () => {
    assert.strictEqual(lines[0].text, "Here are six good news stories your social media feed definitely didn't show you today.");
    assert.strictEqual(writer.roundupHook(6), '6 Good News Stories Today');
  });

  await check('(a) word budget shrinks as stories are added, never below 20', () => {
    assert.deepStrictEqual([3, 4, 5, 6, 7].map(writer.wordsFor), [40, 37, 30, 25, 21]);
  });

  const reelPlan = planFor(lines);
  const links = ENTRIES.map((e, i) => captionLinks(e.story.url, 9, 3, i + 1));
  const draft = buildRoundupDraft({ entries: ENTRIES, reelPlan, links });

  await check('(b) each story\'s first shot is pinned to its own photo, with a library stand-in', () => {
    for (let n = 1; n <= 6; n++) {
      const first = draft.reel.lines.findIndex(l => l.story === n);
      const pinned = draft.reel.shots.filter(s => s.cover);
      const mine = pinned.filter(s => s.coverKey === catalogue.roundupCoverKey(n));
      assert.strictEqual(mine.length, 1, `story ${n} has ${mine.length} pinned shots`);
      assert.strictEqual(mine[0].line, first);
      assert.strictEqual(mine[0].thumb, ENTRIES[n - 1].coverUrl);
      assert.ok(catalogue.hasKey(LIB, mine[0].key), 'the stand-in is a library file');
      assert.ok(mine[0].fallbackThumb.startsWith('https://videos.example/'));
    }
    assert.strictEqual(draft.reel.shots.filter(s => s.cover).length, 6);
  });

  await check('(b) every story photo leads the picker, labelled by story', () => {
    const covers = draft.reel.library.slice(0, 6);
    assert.deepStrictEqual(covers.map(e => e.key), [1, 2, 3, 4, 5, 6].map(catalogue.roundupCoverKey));
    assert.deepStrictEqual(covers.map(e => e.label), [1, 2, 3, 4, 5, 6].map(n => `Story ${n} photo`));
    assert.ok(covers.every(e => e.pool === 'cover'));
  });

  await check('(b) the draft keeps the stories, their checks and the parts of every line', () => {
    assert.strictEqual(draft.kind, 'roundup');
    assert.strictEqual(draft.story.headline, '6 Good News Stories Today');
    assert.deepStrictEqual(draft.stories.map(s => s.n), [1, 2, 3, 4, 5, 6]);
    assert.ok(draft.stories.every(s => s.verification && s.verification.ran && s.credit));
    assert.ok(draft.reel.lines.every(l => l.part === 'story' ? l.story >= 1 : ['intro', 'outro'].includes(l.part)));
  });

  await check('(c) shots open each story on its photo; an unusable photo falls back to its stand-in', () => {
    const usable = [1, 2, 3, 5, 6].map(catalogue.roundupCoverKey);   // story 4's photo failed
    const shots = resolveDraftShots(draft.reel.shots, draft.reel.lines.length, LIB, ['forest'], { covers: usable });
    for (let n = 1; n <= 6; n++) {
      const first = draft.reel.lines.findIndex(l => l.story === n);
      const opening = shots.find(s => s.line === first);
      if (n === 4) {
        const standIn = draft.reel.shots.find(s => s.coverKey === catalogue.roundupCoverKey(4)).key;
        assert.strictEqual(opening.key, standIn, 'story 4 opens on its stand-in');
      } else {
        assert.strictEqual(opening.key, catalogue.roundupCoverKey(n));
      }
    }
  });

  await check('(c) story spans survive a blanked line', () => {
    const { storySpans } = require('../src/reels');
    const kept = draft.reel.lines.filter((_, i) => i !== 1);   // story 1's first line blanked
    const spans = storySpans(kept);
    assert.deepStrictEqual(spans.map(s => s.n), [1, 2, 3, 4, 5, 6]);
    assert.strictEqual(spans[0].first, 1);
    assert.ok(spans.every((s, i) => i === 0 || s.first === spans[i - 1].last + 1));
  });

  await check('(d) captions list every story; the first comment has every tracked link', () => {
    const caps = draft.captions;
    for (const [i, e] of ENTRIES.entries()) {
      assert.ok(caps.instagram.includes(`${i + 1}. ${e.slideCopy.headline}`), `Instagram lacks story ${i + 1}`);
      assert.ok(caps.facebook.includes(`${i + 1}. ${e.slideCopy.headline}`), `Facebook lacks story ${i + 1}`);
      assert.ok(caps.comment.includes(`${i + 1}. ${links[i].facebook}`), `the comment lacks story ${i + 1}`);
    }
    assert.ok(links[2].facebook.endsWith('utm_content=b9-v3-s3'));
    assert.strictEqual(caps.links.instagram, LINKS_PAGE);
    assert.ok(caps.instagram.length <= 2200, `Instagram caption is ${caps.instagram.length} characters`);
    assert.ok(/#Rewilding/.test(caps.instagram) && caps.instagram.split('#').length - 1 <= 8);
    assert.ok(caps.instagram.includes('💬 Which one made your day? Tell us below.'));
  });

  await check('(d) seven long stories still fit Instagram\'s caption limit', () => {
    const seven = [...ENTRIES, entryFor(TOPICS[0], 6)].map(e => ({ ...e, slideCopy: { ...e.slideCopy, headline: 'x'.repeat(120) } }));
    const caps = roundupCaptions(seven, 'Which one made your day?', seven.map((e, i) => captionLinks(e.story.url, 9, 3, i + 1)));
    assert.ok(caps.instagram.length <= 2200 && caps.facebook.length <= 5000 && caps.comment.length <= 3000);
  });

  if (render) await renderOne(draft);

  if (failures) { console.error(`\n✗ ${failures} roundup check(s) failed.\n`); process.exit(1); }
  console.log('\nall roundup checks passed\n');
})().catch(e => { console.error(e); process.exit(1); });

// ── (e) a real render, offline ─────────────────────────────────────────────
async function renderOne(draft) {
  const ff = require('../src/reels/ffmpeg');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'roundup-check-'));
  const colours = ['0x5A775E', '0x7AAB7F', '0x3E6B8A', '0xB4471A', '0x8A6D3E', '0x6B3E8A', '0x2F4F4F', '0x9C6644'];

  process.env.R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID || 'offline';
  process.env.R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID || 'offline';
  catalogue.loadCatalogue = async () => LIB;
  catalogue.downloadObject = async (key, dest) => {
    if (key.endsWith('.mp3')) {
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', 'sine=frequency=262:duration=20', '-f', 'lavfi', '-i', 'sine=frequency=330:duration=20',
        '-filter_complex', 'amix=inputs=2,volume=0.3', dest]);
    } else {
      const c = colours[[...key].reduce((a, ch) => a + ch.charCodeAt(0), 0) % colours.length];
      await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=${c}:s=1080x1350`, '-f', 'lavfi', '-i', 'color=c=white@0.0:s=1080x1350',
        '-filter_complex', '[0][1]overlay,drawbox=x=0:y=0:w=1080:h=1350:color=white@0.25:t=24', '-frames:v', '1', dest]);
    }
    return dest;
  };

  // Each story's photo: a bright distinct frame, so it can be told apart.
  const covers = {};
  for (let n = 1; n <= draft.stories.length; n++) {
    const f = path.join(tmp, `cover-${n}.jpg`);
    await ff.ffmpeg(['-y', '-f', 'lavfi', '-i', `color=c=0xF2C14E:s=1200x900`, '-vf', `drawbox=x=${n * 120}:y=200:w=160:h=500:color=0x1F3A2B:t=fill`, '-frames:v', '1', f]);
    covers[catalogue.roundupCoverKey(n)] = `data:image/jpeg;base64,${fs.readFileSync(f).toString('base64')}`;
  }

  const reels = require('../src/reels');
  const started = Date.now();
  const reel = await reels.generateReel(draft.story, {}, null, null, draft.reel, {
    roundup: { covers, stories: draft.stories.map(s => ({ n: s.n, coverKey: catalogue.roundupCoverKey(s.n), credit: s.credit })) },
  });
  const out = path.join(outDir, 'roundup-check.mp4');
  fs.writeFileSync(out, reel.buffer);
  console.log(`  built ${out} — ${reel.duration.toFixed(1)}s in ${Math.round((Date.now() - started) / 1000)}s`);

  await check('(e) 1080×1920 and under the 90-second Reel limit', async () => {
    const { execFileSync } = require('child_process');
    const dims = execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0', out]).toString().trim();
    assert.strictEqual(dims, '1080,1920');
    assert.ok(reel.duration < 90, `${reel.duration.toFixed(1)}s`);
  });
  await check('(e) every story opens on its own photo', () => {
    for (let n = 1; n <= draft.stories.length; n++) {
      assert.ok(reel.shots.some(s => s.key === `article photo (story ${n})`), `story ${n}'s photo never plays`);
    }
  });
  fs.rmSync(tmp, { recursive: true, force: true });
}
