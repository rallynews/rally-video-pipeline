#!/usr/bin/env node
// Rally Studio ▸ Promotion ▸ Carousel — the pipeline half.
//
// Studio dispatches .github/workflows/reel-batch.yml with a batch number, a
// mode, and (for a retry) one slot. The workflow runs this file in three
// places:
//
//   node batch.js job <script|produce> <batch> [item]
//       the slot ids Studio has waiting for this run → $GITHUB_OUTPUT items=[…]
//   node batch.js script <item>
//       story → research → copy → fact-check → captions → cover photo →
//       reel script + shot plan, posted to Studio as the slot's draft
//       (a Good News Roundup slot: every story researched and checked, then
//       one script telling them all; an editor's own script: no research, its
//       lines split as typed, the shots planned and its claims flagged)
//   node batch.js produce <item>
//       the confirmed draft → proofread (if edited) → voice (the AI's, or the
//       editor's own recording, lined up with the script), cut, music →
//       MP4 + poster to R2, posted to Studio as the finished video
//   node batch.js finish <script|produce> <batch> [itemsJson]
//       once the stage is done: the "ready" message to Slack and Telegram
//       with the batch's Studio link; for produce, the RSS feed too
//
// Every slot runs in its own job, in parallel. A slot that fails reports its
// error to Studio (which shows it with a Retry button) and never takes the
// others down with it.
//
// The planning and finishing steps use only Node built-ins, so those jobs
// skip `npm install`; the heavy modules are required inside the slot steps.

const fs = require('fs');
const studio = require('./src/studio');
const notify = require('./src/batch/notify');
const { captionLinks, reelContent } = require('./src/tracking');

function slugify(text) {
  return String(text || 'story')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'story';
}

function today() {
  return new Date().toISOString().slice(0, 10);
}

// The editor's own recording for this slot, written to a temp file, or null
// when the video uses the AI voice. Removed by the caller.
async function fetchRecording(id, work) {
  const rec = work.recording;
  if (!rec || !rec.use) return null;
  console.log(`\n🎙️  Fetching your ${rec.kind === 'video' ? 'video' : 'recording'} (${rec.name || rec.kind || 'audio'})...`);
  const bytes = await studio.recording(id);
  if (!bytes.length) throw new Error('Your recording came back empty from Studio — upload it again');
  const dir = fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'rally-rec-'));
  const file = require('path').join(dir, 'source');
  fs.writeFileSync(file, bytes);
  return {
    file, dir,
    pauses: rec.pauses === 'keep' ? 'keep' : 'tighten',
    repair: rec.repair !== false,
    // "My video": the same take, also shown in a corner (own-video.js).
    kind: rec.kind === 'video' ? 'video' : 'audio',
    pip: { corner: rec.corner, style: rec.style },
  };
}

function setOutput(name, value) {
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
  console.log(`${name}=${value}`);
}

// ── job: what this run should work on ──────────────────────────────────────
async function runJob(mode, batch, item) {
  const job = await studio.job(batch, mode, item);
  const ids = (job.items || []).map(Number).filter(Boolean);
  console.log(`📋 Batch ${batch}: ${ids.length} slot(s) waiting for ${mode}`);
  setOutput('items', JSON.stringify(ids));
}

// ── script: one slot, story to draft ───────────────────────────────────────
async function runScript(id) {
  const { generateCarouselCopy, buildFromRaw } = require('./src/story/copy-generator');
  const { verifyCarouselCopy } = require('./src/story/fact-checker');
  const { getCoverImage } = require('./src/story/cover-image');
  const reels = require('./src/reels');
  const { stageCover, buildDraft } = require('./src/batch/draft');

  const work = await studio.work(id, 'script');
  const story = work.story;
  if (work.own_script) return runOwnScript(id, work);
  if (story && story.kind === 'roundup') return runScriptRoundup(id, work);
  if (!story || !story.headline) throw new Error('Studio sent no story for this slot');
  console.log(`📰 Video ${work.slot} of batch ${work.batch_id}: "${story.headline}"`);

  if (!reels.isConfigured()) throw new Error(`The reel can't be planned — ${reels.missingPrerequisite()}`);

  console.log('\n✍️  Researching the story and writing its outline...');
  const round1 = await generateCarouselCopy(story);

  console.log('\n🔎 Fact-checking the outline...');
  const verified = await verifyCarouselCopy(story, round1.raw);
  if (verified.ran) {
    const corrected = verified.report.filter(r => r.verdict === 'corrected');
    console.log(`   Checked ${verified.report.length} field(s); ${corrected.length} rewritten.`);
  }
  const { pillar, slideCopy, captions } = buildFromRaw(verified.raw, story);
  captions.links = captionLinks(story.url, work.batch_id, work.slot);
  const verification = { ran: verified.ran, report: verified.report };

  console.log('\n🖼️  Fetching the article photo...');
  const coverUri = await getCoverImage(story);
  let coverUrl = null;
  try {
    coverUrl = await stageCover(coverUri, `drafts/batch-${work.batch_id}/item-${id}`);
  } catch (e) {
    console.warn(`   Cover staging failed (${e.message}) — the reel will open on library footage`);
  }

  console.log('\n🎬 Writing the reel script and planning the cuts...');
  const reelPlan = await reels.planReel(story, slideCopy, verified.raw);
  console.log(`   ${reelPlan.wordCount} words, ${reelPlan.lines.length} lines, ${reelPlan.shots.length} shots`);

  const draft = buildDraft({
    story, raw: verified.raw, pillar, sources: verified.sources || [], verification,
    captions, reelPlan, coverUrl,
  });
  await studio.scriptDone(id, draft);
  console.log('\n✅ Script sent to Studio.');
}

// ── script, roundup: every story researched and checked, then one script ───
// Each story goes through exactly what a single reel's story does (research,
// outline, fact-check, photo), two at a time, before one script tells them all.
async function runScriptRoundup(id, work) {
  const { generateCarouselCopy, buildFromRaw } = require('./src/story/copy-generator');
  const { verifyCarouselCopy } = require('./src/story/fact-checker');
  const { getCoverImage } = require('./src/story/cover-image');
  const reels = require('./src/reels');
  const { MIN_STORIES, MAX_STORIES } = require('./src/reels/roundup-writer');
  const { stageCover, buildRoundupDraft } = require('./src/batch/draft');

  const stories = Array.isArray(work.story.stories) ? work.story.stories : [];
  if (stories.length < MIN_STORIES || stories.length > MAX_STORIES || stories.some(s => !s || !s.headline)) {
    throw new Error(`Studio sent ${stories.length} stories — a roundup needs ${MIN_STORIES}–${MAX_STORIES}`);
  }
  console.log(`📰 Video ${work.slot} of batch ${work.batch_id}: a roundup of ${stories.length} stories`);
  if (!reels.isConfigured()) throw new Error(`The reel can't be planned — ${reels.missingPrerequisite()}`);

  async function prepare(story, n) {
    const tag = `[story ${n}/${stories.length}]`;
    console.log(`\n${tag} "${story.headline}" — researching and writing its outline...`);
    const round1 = await generateCarouselCopy(story);
    console.log(`${tag} fact-checking the outline...`);
    const verified = await verifyCarouselCopy(story, round1.raw);
    if (verified.ran) {
      const corrected = verified.report.filter(r => r.verdict === 'corrected');
      console.log(`${tag} checked ${verified.report.length} field(s); ${corrected.length} rewritten.`);
    }
    const { pillar, slideCopy, captions } = buildFromRaw(verified.raw, story);
    console.log(`${tag} fetching the article photo...`);
    let coverUrl = null;
    try {
      const coverUri = await getCoverImage(story);
      coverUrl = await stageCover(coverUri, `drafts/batch-${work.batch_id}/item-${id}/story-${n}`);
    } catch (e) {
      console.warn(`${tag} photo staging failed (${e.message}) — this story opens on library footage`);
    }
    return {
      story, slideCopy, raw: verified.raw, captions, pillar, coverUrl,
      sources: verified.sources || [],
      verification: { ran: verified.ran, report: verified.report },
    };
  }

  const entries = new Array(stories.length);
  let next = 0;
  async function worker() {
    while (next < stories.length) {
      const i = next++;
      entries[i] = await prepare(stories[i], i + 1);
    }
  }
  await Promise.all([worker(), worker()]);

  console.log('\n🎬 Writing the roundup script and planning the cuts...');
  const reelPlan = await reels.planRoundup(entries);
  console.log(`   ${reelPlan.wordCount} words, ${reelPlan.lines.length} lines, ${reelPlan.shots.length} shots`);

  const links = entries.map((e, i) => captionLinks(e.story.url, work.batch_id, work.slot, i + 1));
  const draft = buildRoundupDraft({ entries, reelPlan, links });
  await studio.scriptDone(id, draft);
  console.log('\n✅ Roundup script sent to Studio.');
}

// ── script, the editor's own: their words, the shots planned for them ──────
// No new research: the slot's existing draft already holds the fact-checked
// outline, sources, photo and captions. The editor's text is split into lines
// as typed, the cuts are planned for it, and anything in it the research
// doesn't back up is flagged — never changed.
async function runOwnScript(id, work) {
  const { buildFromRaw } = require('./src/story/copy-generator');
  const reels = require('./src/reels');
  const { splitOwnScript, checkOwnScript } = require('./src/reels/own-script');
  const { buildDraft, buildRoundupDraft } = require('./src/batch/draft');

  const old = work.draft;
  const text = String((work.own_script && work.own_script.text) || '');
  if (!old || !old.reel) throw new Error('This video has no script yet to replace — write it with the AI first');
  const roundup = old.kind === 'roundup';
  const stories = roundup && Array.isArray(old.stories) ? old.stories : [];
  console.log(`✍️  Video ${work.slot} of batch ${work.batch_id}: your own script` + (roundup ? ` (a roundup of ${stories.length})` : ''));

  const lines = splitOwnScript(text, { kind: roundup ? 'roundup' : 'reel', storyCount: stories.length });
  console.log(`   ${lines.length} lines`);

  console.log('\n🔎 Checking your script against the research...');
  const check = await checkOwnScript(lines, roundup
    ? stories.map(st => ({ label: st.headline, brief: [st.researchBrief, st.summary].filter(Boolean).join('\n') }))
    : [{ label: old.story.headline, brief: [old.researchBrief, old.story.summary].filter(Boolean).join('\n') }]);
  console.log(check.ran ? `   ${check.flags.length} claim(s) to look at` : '   (check skipped)');

  console.log('\n🎬 Planning the cuts for your script...');
  let draft;
  if (roundup) {
    const plan = await reels.planOwnScript(lines, { roundup: true, hook: old.reel.hook });
    const entries = stories.map(st => ({
      story: { headline: st.headline, summary: st.summary, publisher: st.publisher, url: st.url,
        thumbnail: st.thumbnail, article_id: st.article_id },
      pillar: st.pillar,
      slideCopy: { source: st.credit || '' },
      raw: { researchBrief: st.researchBrief || '' },
      sources: st.sources || [],
      verification: st.verification,
      coverUrl: st.cover && st.cover.url,
    }));
    draft = buildRoundupDraft({
      entries,
      reelPlan: { ...plan, hook: old.reel.hook, mood: old.reel.mood },
      links: stories.map(() => ({ facebook: '', instagram: '' })),
    });
    // The editor's captions and links stay as they were.
    draft.captions = old.captions;
  } else {
    const { slideCopy } = buildFromRaw(old.raw, old.story);
    const plan = await reels.planOwnScript(lines, { story: old.story, slideCopy });
    draft = buildDraft({
      story: old.story, raw: old.raw, pillar: old.pillar, sources: old.sources || [],
      verification: old.verification, captions: old.captions || {},
      reelPlan: { ...plan, hook: old.reel.hook, mood: old.reel.mood },
      coverUrl: old.cover && old.cover.url,
    });
    draft.captions = old.captions;
  }
  draft.reel.noMusic = Boolean(old.reel.noMusic);
  draft.ownScript = { text, flags: check.flags, checked: check.ran, at: new Date().toISOString() };
  console.log(`   ${draft.reel.lines.length} lines, ${draft.reel.shots.length} shots`);

  await studio.scriptDone(id, draft);
  console.log('\n✅ Your script, with its shots, sent to Studio.');
}

// ── produce: one slot, confirmed draft to MP4 ──────────────────────────────
async function runProduce(id) {
  const { buildFromRaw } = require('./src/story/copy-generator');
  const { getCoverImage } = require('./src/story/cover-image');
  const { proofread } = require('./src/batch/proofreader');
  const reels = require('./src/reels');
  const { fetchCover } = require('./src/batch/draft');
  const { uploadObject, posterFrame } = require('./src/batch/upload');

  const work = await studio.work(id, 'produce');
  const draft = work.draft;
  if (draft && draft.kind === 'game') return runProduceGame(id, work);
  if (draft && draft.kind === 'roundup') return runProduceRoundup(id, work);
  const story = work.story || (draft && draft.story);
  if (!draft || !draft.reel || !draft.raw) throw new Error('Studio sent no confirmed draft for this slot');
  console.log(`🎬 Video ${work.slot} of batch ${work.batch_id}: "${story.headline}"`);

  // Only when the editor typed into it — an untouched script was already
  // fact-checked, and has nothing new in it to have gone wrong.
  let proofreading = { ran: false, changes: [], rejected: [] };
  if (work.edited) {
    console.log('\n📝 Proofreading the edited script and captions (spelling and grammar only)...');
    proofreading = await proofread(draft);
  }

  const { slideCopy } = buildFromRaw(draft.raw, story);

  console.log('\n🖼️  Fetching the staged article photo...');
  let coverUri = await fetchCover(draft);
  if (!coverUri) {
    console.log('   No staged photo — fetching it from the article again...');
    coverUri = await getCoverImage(story);
  }

  const recording = await fetchRecording(id, work);
  let reel;
  try {
    reel = await reels.generateReel(story, slideCopy, draft.raw, coverUri, draft.reel, { recording });
  } finally {
    if (recording) fs.rmSync(recording.dir, { recursive: true, force: true });
  }

  const base = `reels/${today()}/${slugify(story.headline)}-b${work.batch_id}-${work.slot}`;
  const videoUrl = await uploadObject(reel.buffer, `${base}.mp4`, 'video/mp4');
  if (!videoUrl) throw new Error('The reel was built but R2_VIDEO_PUBLIC_URL / R2_PUBLIC_URL is not set, so it has no address');
  let posterUrl = null;
  try {
    const poster = await posterFrame(reel.buffer);
    if (poster) posterUrl = await uploadObject(poster, `${base}.jpg`, 'image/jpeg');
  } catch (e) {
    console.warn(`   Poster frame failed (${e.message}) — the video still plays`);
  }

  const captions = draft.captions || {};
  // Re-tagged here rather than trusted from the draft, so every finished
  // video carries this batch and slot whatever the draft was written with.
  const links = captionLinks(story.url, work.batch_id, work.slot);
  await studio.produceDone(id, {
    video_url: videoUrl,
    video_key: `${base}.mp4`,
    poster_url: posterUrl,
    duration_s: reel.duration,
    captions: { facebook: captions.facebook || '', instagram: captions.instagram || '', link: links.facebook, links },
    proofreading,
    voice: reel.voice,
    recording: reel.recording,
    track: reel.track || (reel.musicMuted ? 'no music' : ''),
  });
  console.log(`\n✅ ${videoUrl} sent to Studio.`);
}

// ── produce, roundup: the confirmed script to one MP4 of every story ───────
async function runProduceRoundup(id, work) {
  const { proofread } = require('./src/batch/proofreader');
  const reels = require('./src/reels');
  const { roundupCoverKey } = require('./src/reels/r2-catalogue');
  const { fetchCover, roundupCaptions } = require('./src/batch/draft');
  const { uploadObject, posterFrame } = require('./src/batch/upload');

  const draft = work.draft;
  const stories = Array.isArray(draft.stories) ? draft.stories : [];
  if (!draft.reel || !stories.length) throw new Error('Studio sent no confirmed roundup script for this slot');
  console.log(`🎬 Video ${work.slot} of batch ${work.batch_id}: a roundup of ${stories.length} stories`);

  let proofreading = { ran: false, changes: [], rejected: [] };
  if (work.edited) {
    console.log('\n📝 Proofreading the edited script and captions (spelling and grammar only)...');
    proofreading = await proofread(draft);
  }

  console.log('\n🖼️  Fetching the staged story photos...');
  const covers = {};
  for (const st of stories) {
    const uri = await fetchCover({ cover: st.cover });
    if (uri) covers[roundupCoverKey(st.n)] = uri;
    else console.warn(`   Story ${st.n}: no photo — it opens on library footage`);
  }

  const recording = await fetchRecording(id, work);
  let reel;
  try {
    reel = await reels.generateReel(draft.story, {}, null, null, draft.reel, {
      roundup: {
        covers,
        stories: stories.map(st => ({ n: st.n, coverKey: roundupCoverKey(st.n), credit: st.credit || '' })),
      },
      recording,
    });
  } finally {
    if (recording) fs.rmSync(recording.dir, { recursive: true, force: true });
  }

  const base = `reels/${today()}/roundup-${stories.length}-stories-b${work.batch_id}-${work.slot}`;
  const videoUrl = await uploadObject(reel.buffer, `${base}.mp4`, 'video/mp4');
  if (!videoUrl) throw new Error('The reel was built but R2_VIDEO_PUBLIC_URL / R2_PUBLIC_URL is not set, so it has no address');
  let posterUrl = null;
  try {
    const poster = await posterFrame(reel.buffer);
    if (poster) posterUrl = await uploadObject(poster, `${base}.jpg`, 'image/jpeg');
  } catch (e) {
    console.warn(`   Poster frame failed (${e.message}) — the video still plays`);
  }

  // The editor's captions, with the links re-tagged for this batch and slot.
  const captions = draft.captions || {};
  const links = stories.map(st => captionLinks(st.url, work.batch_id, work.slot, st.n));
  const tagged = roundupCaptions(
    stories.map(st => ({ story: { headline: st.headline } })),
    '', links
  );
  await studio.produceDone(id, {
    video_url: videoUrl,
    video_key: `${base}.mp4`,
    poster_url: posterUrl,
    duration_s: reel.duration,
    captions: {
      facebook: captions.facebook || '',
      instagram: captions.instagram || '',
      link: tagged.link,
      links: tagged.links,
      comment: tagged.comment,
    },
    proofreading,
    voice: reel.voice,
    recording: reel.recording,
    track: reel.track || (reel.musicMuted ? 'no music' : ''),
  });
  console.log(`\n✅ ${videoUrl} (${reel.duration.toFixed(1)}s) sent to Studio.`);
}

// ── produce, Joyscroll Game: the confirmed game and narration to MP4 ───────
async function runProduceGame(id, work) {
  const { buildGameVideo } = require('./src/joyscroll');
  const { uploadObject, posterFrame } = require('./src/batch/upload');
  const draft = work.draft;
  console.log(`🎮 Video ${work.slot} of batch ${work.batch_id}: ${draft.title} (${draft.narration ? 'narrated' : 'no narration'})`);

  const recording = await fetchRecording(id, work);
  let video;
  try {
    video = await buildGameVideo(draft, { recording });
  } finally {
    if (recording) fs.rmSync(recording.dir, { recursive: true, force: true });
  }
  const base = `reels/${today()}/joyscroll-${draft.game.type}-b${work.batch_id}-${work.slot}`;
  const videoUrl = await uploadObject(video.buffer, `${base}.mp4`, 'video/mp4');
  if (!videoUrl) throw new Error('The video was built but R2_VIDEO_PUBLIC_URL / R2_PUBLIC_URL is not set, so it has no address');
  let posterUrl = null;
  try {
    const poster = await posterFrame(video.buffer);
    if (poster) posterUrl = await uploadObject(poster, `${base}.jpg`, 'image/jpeg');
  } catch (e) {
    console.warn(`   Poster frame failed (${e.message}) — the video still plays`);
  }
  const caps = draft.captions || {};
  await studio.produceDone(id, {
    video_url: videoUrl,
    video_key: `${base}.mp4`,
    poster_url: posterUrl,
    duration_s: video.duration,
    // Studio wrote these links, already tagged for this video.
    captions: { facebook: caps.facebook || '', instagram: caps.instagram || '', link: caps.link || '', links: caps.links || null },
    proofreading: { ran: false, changes: [], rejected: [] },
    voice: video.voice,
    recording: video.recording,
    length: video.length,
    track: video.track || (video.musicMuted ? 'no music' : ''),
  });
  console.log(`\n✅ ${videoUrl} sent to Studio.`);
}

// ── finish: the stage's "ready" message, once ──────────────────────────────
async function runFinish(mode, batch, itemsJson) {
  let items = [];
  try { items = JSON.parse(itemsJson || '[]'); } catch { items = []; }
  const summary = await studio.finish(batch, mode, items);
  if (!summary.notify) {
    console.log(`ℹ️  No message to send (${summary.reason || 'nothing owed'}).`);
    return;
  }
  const msg = await notify.sendReady(summary);
  console.log(`📨 ${msg.title}\n   ${msg.url}`);

  if (mode === 'produce') {
    const { updateRSSFeed } = require('./src/rss-updater');
    for (const it of summary.items) {
      // Game videos aren't stories, so they stay off the link-in-bio feed.
      if (it.status !== 'ready' || it.game) continue;
      // A roundup puts every story on the links page, story 1 on top: the
      // feed is newest first, so they go in last to first.
      if (Array.isArray(it.stories) && it.stories.length) {
        for (const st of [...it.stories].reverse()) {
          if (!st || !st.url) continue;
          updateRSSFeed(
            { headline: st.headline, url: st.url, summary: st.summary || st.headline, thumbnail: st.thumbnail || null },
            { campaign: 'carousel', content: reelContent(batch, it.slot, st.n) }
          );
        }
        continue;
      }
      if (!it.url) continue;
      updateRSSFeed(
        { headline: it.headline, url: it.url, summary: it.summary || it.headline, thumbnail: it.thumbnail || null },
        { campaign: 'carousel', content: `b${batch}-v${it.slot}` }
      );
    }
  }
}

async function main() {
  const [cmd, a, b, c] = process.argv.slice(2);
  const mode = cmd === 'job' || cmd === 'finish' ? a : cmd;
  try {
    if (cmd === 'job') return await runJob(a, Number(b), c ? Number(c) : null);
    if (cmd === 'finish') return await runFinish(a, Number(b), c);
    if (cmd === 'script' || cmd === 'produce') {
      const id = Number(a);
      if (!id) throw new Error(`usage: node batch.js ${cmd} <item id>`);
      try {
        return await (cmd === 'script' ? runScript(id) : runProduce(id));
      } catch (err) {
        // Studio shows this on the slot, with a Retry button.
        console.error(`\n❌ ${cmd} failed for slot ${id}: ${err.message}`);
        try { await studio.failed(id, cmd, err.message); }
        catch (e) { console.error(`   …and Studio could not be told: ${e.message}`); await notify.sendAlert(`Slot ${id} (${cmd}): ${err.message}\nStudio unreachable: ${e.message}`); }
        process.exitCode = 1;
        return;
      }
    }
    throw new Error('usage: node batch.js job|script|produce|finish …');
  } catch (err) {
    console.error(`\n❌ batch.js ${cmd} (${mode || ''}) failed: ${err.message}`);
    await notify.sendAlert(`batch.js ${cmd} ${[a, b].filter(Boolean).join(' ')}: ${err.message}`);
    process.exitCode = 1;
  }
}

main();
