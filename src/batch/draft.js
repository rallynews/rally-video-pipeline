const axios = require('axios');
const { PutObjectCommand } = require('@aws-sdk/client-s3');
const catalogue = require('../reels/r2-catalogue');

// A slot's script draft: everything the models decided, before anything is
// voiced or cut, in the shape Studio's script editor edits and the produce run
// builds from. It goes to Studio (not into this repo); the editor changes it
// there and confirms it, and the produce run fetches the confirmed copy back.

function publicUrl(key) {
  const base = (process.env.R2_VIDEO_PUBLIC_URL || process.env.R2_PUBLIC_URL || '').replace(/\/+$/, '');
  return base ? `${base}/${key}` : null;
}

// Stage the article's cover photo in the videos bucket, so Studio can show it
// and the produce run uses the exact same image later — the article page
// itself may change between script and production.
async function stageCover(coverUri, prefix) {
  const match = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(coverUri || ''));
  if (!match || match[1].includes('svg')) return null;

  const ext = match[1].includes('png') ? 'png' : match[1].includes('webp') ? 'webp' : 'jpg';
  const key = `${prefix}/cover.${ext}`;
  await catalogue.getClient().send(new PutObjectCommand({
    Bucket: catalogue.VIDEO_BUCKET(),
    Key: key,
    Body: Buffer.from(match[2], 'base64'),
    ContentType: match[1],
    CacheControl: 'public, max-age=86400',
  }));
  return publicUrl(key);
}

// Assemble the draft Studio stores for one slot.
function buildDraft({ story, raw, pillar, sources, verification, captions, reelPlan, coverUrl }) {
  // The image picker's whole catalogue: one entry per FILE the reel could cut
  // to — keyworded stills and the generic pool alike — each with the object key
  // the builder will honour and a thumbnail to show it by. Entries with no
  // public URL are dropped, since the picker must never offer an image it can't
  // display. Everything that can reach the reel is in here; nothing else can.
  // The article photo leads the list, so it can be reused on any later shot.
  const library = (reelPlan.library || [])
    .map(entry => ({ ...entry, url: publicUrl(entry.key) }))
    .filter(entry => entry.url);
  const cover = catalogue.coverEntry(coverUrl);
  if (cover) library.unshift(cover);

  return {
    version: 2,
    createdAt: new Date().toISOString(),
    story: {
      headline: story.headline,
      summary: story.summary,
      publisher: story.publisher,
      url: story.url,
    },
    researchBrief: String(raw.researchBrief || '').trim(),
    sources,
    verification,
    pillar,
    // The fact-checked story outline the script was written from. Not edited
    // in Studio, but the reel builder reads the photo credit and keywords off it.
    raw,
    cover: coverUrl ? { url: coverUrl } : null,
    // Copy-paste captions; editable in Studio. The link is the first comment.
    captions: {
      facebook: captions.facebook,
      instagram: captions.instagram,
      // Tracked links (src/tracking.js): Facebook's first comment, Instagram's
      // link in bio. `link` is the Facebook one, kept for older readers.
      link: (captions.links && captions.links.facebook) || captions.link,
      links: captions.links || null,
    },
    reel: {
      script: reelPlan.script,
      hook: reelPlan.hook || '',
      noMusic: false,
      mood: reelPlan.mood,
      wordCount: reelPlan.wordCount,
      lines: reelPlan.lines.map(l => ({ text: l.text })),
      shots: reelPlan.shots.map((s, i) => {
        // The first shot is always replaced by the article photo at build
        // time; the draft shows that honestly — and still carries the library
        // image underneath, which is what opens the reel if the article's
        // photo turns out to be unusable. Both are shown in Studio, so there
        // is no image in the finished reel the editor didn't see.
        const cover = i === 0 && Boolean(coverUrl);
        return {
          ...s,
          cover,
          thumb: cover ? coverUrl : publicUrl(s.key),
          fallbackThumb: cover ? publicUrl(s.key) : null,
        };
      }),
      stockedKeywords: reelPlan.stockedKeywords,
      library,
    },
  };
}

// ── Roundup reels ─────────────────────────────────────────────────────────
// Rally's own links page, which lists feed.rss: a roundup's Instagram link in
// bio, since every one of its stories goes into the feed.
const LINKS_PAGE = 'https://rally.news/links/';

// The captions for a roundup, from a template — every word in them is a
// fact-checked headline or lead, or fixed text. Facebook's first comment
// carries every story's tracked link, numbered to match the video.
function roundupCaptions(entries, outro, links) {
  const count = entries.length;
  const opener = `${count} good news stories your feed didn't show you today 🌍`;
  const title = e => String((e.slideCopy && e.slideCopy.headline) || e.story.headline || '').trim();
  const lead = e => {
    const t = String((e.raw && e.raw.captionLead) || '').trim().replace(/^["'“”]+|["'“”]+$/g, '');
    return t.length > 240 ? `${t.slice(0, 237).trim()}…` : t;
  };
  const tags = ['#goodnews', '#positivenews'];
  for (const e of entries) {
    for (const t of String((e.captions && e.captions.hashtags) || '').split(/\s+/)) {
      if (/^#\w+$/.test(t) && !tags.some(x => x.toLowerCase() === t.toLowerCase()) && tags.length < 8) tags.push(t);
    }
  }
  const hashtags = tags.join(' ');
  const question = String(outro || '').trim();

  const instagram = [
    opener,
    entries.map((e, i) => `${i + 1}. ${title(e)}`).join('\n'),
    question ? `💬 ${question}` : '',
    `🔗 All ${count} stories — link in bio`,
    hashtags,
  ].filter(Boolean).join('\n\n');

  const facebook = [
    opener,
    ...entries.map((e, i) => [`${i + 1}. ${title(e)}`, lead(e)].filter(Boolean).join('\n')),
    question ? `💬 ${question}` : '',
    `🔗 All ${count} stories in the first comment`,
    hashtags,
  ].filter(Boolean).join('\n\n');

  const comment = [`Read all ${count} stories:`, ...links.map((l, i) => `${i + 1}. ${l.facebook}`)].join('\n');

  return {
    facebook,
    instagram,
    comment,
    link: links[0] ? links[0].facebook : '',
    links: { facebook: links[0] ? links[0].facebook : '', instagram: LINKS_PAGE },
  };
}

// A roundup's draft: one reel telling every story in the editor's order. Each
// story keeps its own fact-check, sources and staged photo; the reel's lines
// say which story they belong to; and the first shot of each story is pinned
// to that story's photo, with a library image under it as its stand-in.
//
// `entries`: [{ story, slideCopy, raw, captions, pillar, sources,
//               verification, coverUrl }] in order. `links`: each story's
// tracked links (src/tracking.js captionLinks with its story number).
function buildRoundupDraft({ entries, reelPlan, links }) {
  const library = (reelPlan.library || [])
    .map(entry => ({ ...entry, url: publicUrl(entry.key) }))
    .filter(entry => entry.url);
  const covers = entries.map((e, i) => catalogue.coverEntry(e.coverUrl, {
    key: catalogue.roundupCoverKey(i + 1),
    label: `Story ${i + 1} photo`,
  }));
  library.unshift(...covers.filter(Boolean));

  const lines = reelPlan.lines.map(l => (l.story ? { text: l.text, part: 'story', story: l.story } : { text: l.text, part: l.part }));
  const firstLine = new Map();
  lines.forEach((l, i) => { if (l.story && !firstLine.has(l.story)) firstLine.set(l.story, i); });

  const pinned = new Set();
  const shots = reelPlan.shots.map(s => {
    const n = lines[s.line] && lines[s.line].story;
    const cover = n && covers[n - 1] && firstLine.get(n) === s.line && !pinned.has(n);
    if (!cover) return { ...s, cover: false, thumb: publicUrl(s.key), fallbackThumb: null };
    pinned.add(n);
    return {
      ...s,
      cover: true,
      coverKey: covers[n - 1].key,
      thumb: covers[n - 1].url,
      fallbackThumb: publicUrl(s.key),
    };
  });

  const outro = (lines.find(l => l.part === 'outro') || {}).text || '';
  const first = entries[0].story;

  return {
    version: 2,
    kind: 'roundup',
    createdAt: new Date().toISOString(),
    story: {
      headline: reelPlan.hook,
      summary: entries.map(e => e.story.headline).join(' · '),
      publisher: 'Rally News',
      url: first.url,
    },
    stories: entries.map((e, i) => ({
      n: i + 1,
      article_id: e.story.article_id || null,
      headline: e.story.headline,
      summary: e.story.summary,
      publisher: e.story.publisher,
      url: e.story.url,
      thumbnail: e.story.thumbnail || null,
      pillar: e.pillar,
      // The credit shown over the story's photo: the outlet that published it.
      credit: (e.slideCopy && e.slideCopy.source) || '',
      cover: e.coverUrl ? { url: e.coverUrl } : null,
      researchBrief: String((e.raw && e.raw.researchBrief) || '').trim(),
      sources: e.sources || [],
      verification: e.verification,
    })),
    cover: null,
    captions: roundupCaptions(entries, outro, links),
    reel: {
      script: reelPlan.script,
      hook: reelPlan.hook || '',
      noMusic: false,
      mood: reelPlan.mood,
      wordCount: reelPlan.wordCount,
      lines,
      shots,
      stockedKeywords: reelPlan.stockedKeywords,
      library,
    },
  };
}

// Fetch the staged cover back as a data URI for the reel, or null.
async function fetchCover(draft) {
  const url = draft.cover && draft.cover.url;
  if (!url) return null;
  try {
    const res = await axios.get(url, { responseType: 'arraybuffer', timeout: 20000 });
    const type = (res.headers['content-type'] || 'image/jpeg').split(';')[0];
    return `data:${type};base64,${Buffer.from(res.data).toString('base64')}`;
  } catch (e) {
    console.warn(`  [draft] staged cover fetch failed (${e.message})`);
    return null;
  }
}

module.exports = { stageCover, buildDraft, buildRoundupDraft, roundupCaptions, fetchCover, publicUrl, LINKS_PAGE };
