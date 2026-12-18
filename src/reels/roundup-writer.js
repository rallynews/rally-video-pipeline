const { chatCompletion, parseJSON } = require('../openrouter');
const { normalizeLines } = require('./script-writer');

// The roundup reel's script: "Here are six good news stories your feed didn't
// show you today", then two or three lines per story, then a closing question.
//
// Every story has already been researched and fact-checked on its own (the
// same outline a single reel is written from), and the writer may only use
// what those outlines say. Lines come back tagged with the part they belong
// to — the intro, story n, or the outro — because the edit hangs off that:
// each story opens on its own article photo, under its own 1/N counter.

const MIN_STORIES = 3;
const MAX_STORIES = 7;

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];

// Facebook only posts a 9:16 video as a Reel up to 90 seconds. The words are
// shared out so the whole reel — intro, stories, closing line, the pauses
// between lines and the Follow Us card — lands at about 80 seconds.
const STORY_WORD_BUDGET = 150;

function wordsFor(count) {
  return Math.max(20, Math.min(40, Math.floor(STORY_WORD_BUDGET / count)));
}

function words(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function clean(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

// The on-screen opening title. Not spoken.
function roundupHook(count) {
  return `${count} Good News Stories Today`;
}

// The line the opening is a variation on, for the prompt and as a fallback.
function introTemplate(count) {
  return `Here are ${NUMBER_WORDS[count] || count} good news stories your social media feed definitely didn't show you today.`;
}

const OUTRO_FALLBACK = 'Which one made your day? Tell us in the comments.';

// A story's fact-checked outline, as the writer reads it.
function outlineOf(entry, n) {
  const c = entry.slideCopy || {};
  return [
    `STORY ${n} — "${entry.story.headline}" (${entry.story.publisher || 'unknown publisher'})`,
    `Headline: ${c.headline || ''}`,
    `The challenge: ${c.challenge || ''}`,
    `The solution: ${c.solution || ''}`,
    `The result: ${c.resultHeading || ''} — ${c.resultLine || ''}`,
    `Why it matters: ${(entry.raw && entry.raw.whyMatters) || c.whyMatters || ''}`,
  ].join('\n');
}

// What a story says when the model skipped it: its own fact-checked headline
// and result, which are safe because they are the outline itself.
function fallbackStoryLines(entry) {
  const c = entry.slideCopy || {};
  const parts = [c.headline, c.resultLine || c.resultHeading].map(clean).filter(Boolean);
  if (!parts.length) parts.push(clean(entry.story.headline));
  return parts.map(text => ({ text: /[.!?]$/.test(text) ? text : `${text}.` }));
}

// Put the model's answer into lines tagged with their part, repairing what it
// got wrong rather than failing the whole reel over one missing story.
function assembleLines(parsed, entries) {
  const count = entries.length;
  const lines = [];

  let intro = clean(parsed && parsed.intro);
  // The intro is one breath under the title card: one line, never split.
  if (!intro || words(intro) > 22) intro = introTemplate(count);
  lines.push({ text: intro, part: 'intro' });

  const byNumber = new Map();
  for (const s of Array.isArray(parsed && parsed.stories) ? parsed.stories : []) {
    const n = Number(s && s.n);
    if (Number.isInteger(n) && n >= 1 && n <= count && !byNumber.has(n)) byNumber.set(n, s);
  }

  entries.forEach((entry, i) => {
    const n = i + 1;
    const given = byNumber.get(n);
    let storyLines = given ? normalizeLines(given.lines, given.script) : [];
    if (!storyLines.length) {
      console.warn(`  [roundup] the script left out story ${n} — using its fact-checked headline and result`);
      storyLines = fallbackStoryLines(entry);
    }
    for (const l of storyLines) lines.push({ text: l.text, part: 'story', story: n });
  });

  let outro = clean(parsed && parsed.outro);
  if (!outro || words(outro) > 18) outro = OUTRO_FALLBACK;
  lines.push({ text: outro, part: 'outro' });

  return lines;
}

// `entries`: [{ story, slideCopy, raw }] in the order the editor chose.
async function writeRoundupScript(entries) {
  const count = entries.length;
  if (count < MIN_STORIES || count > MAX_STORIES) {
    throw new Error(`A roundup needs ${MIN_STORIES}–${MAX_STORIES} stories, not ${count}`);
  }
  const each = wordsFor(count);
  const spoken = NUMBER_WORDS[count] || String(count);

  let parsed = {};
  try {
    const content = await chatCompletion({
      max_tokens: 2400,
      messages: [
        {
          role: 'system',
          content: `You write the spoken script for a Rally News roundup reel: ${spoken} good news stories in one vertical video (Instagram Reels / TikTok / YouTube Shorts).

You get ${spoken} story outlines that have ALREADY been researched and fact-checked. You re-tell each one in a few spoken lines.

HARD RULES:
- Use ONLY the facts in each story's outline. Do not add a single new name, number, date or claim, and never move a fact from one story to another.
- Keep the stories in the order given.

THE INTRO — one spoken line, at most 20 words:
- A fresh variation on: "${introTemplate(count)}"
- It must say "${spoken}" (as a word) and keep the idea that these are good news stories the viewer's feed didn't show them today. Reword it a little every time — don't copy the example exactly.

EACH STORY — 2 or 3 lines, about ${each} words in total for the story (never more than ${each + 4}):
- The first line says what happened, straight away: no "Story one", "Number two", "First up" or "Next" — a counter on screen already shows the number.
- Then the result or why it matters. Concrete and warm.

THE OUTRO — one short spoken line, at most 14 words: a question that invites comments, e.g. which story made their day.

VOICE — read by a young woman, casually, to camera:
- Chill, colloquial, friendly. Contractions everywhere. Short sentences. Everyday words.
- No "OMG", no "you guys", no hashtags, no emoji, no "link in bio". Never say "Rally News".
- Write it to be SPOKEN: no brackets or stage directions, and numbers as words where a word reads better ("twelve thousand", not "12,000").

LINES:
Each line is ONE natural spoken sentence or clause, said in one breath, roughly 6–14 words. Each is also shown on screen as a caption while it is spoken, so no line may lean on the one before it to make sense.

Return VALID JSON only, no markdown:
{"intro": "spoken intro line", "stories": [{"n": 1, "lines": ["spoken line", "spoken line"]}], "outro": "closing question", "mood": "one word for the music mood: uplifting, hopeful, warm, gentle, triumphant, curious, or calm"}`,
        },
        {
          role: 'user',
          content: `${entries.map((e, i) => outlineOf(e, i + 1)).join('\n\n')}

Write the intro, ${spoken} stories of about ${each} words each, and the outro, and return the JSON described above.`,
        },
      ],
    });
    parsed = parseJSON(content);
  } catch (err) {
    // A missing script is recoverable: every story still has its fact-checked
    // headline and result, and the intro and outro have safe defaults.
    console.warn(`  [roundup] script call failed (${err.message}) — building it from the outlines`);
  }

  const lines = assembleLines(parsed, entries);
  const script = lines.map(l => l.text).join(' ');
  return {
    script,
    hook: roundupHook(count),
    lines,
    mood: String((parsed && parsed.mood) || 'uplifting').toLowerCase().replace(/[^a-z]/g, '') || 'uplifting',
    wordCount: words(script),
  };
}

module.exports = {
  writeRoundupScript,
  assembleLines,
  roundupHook,
  introTemplate,
  wordsFor,
  MIN_STORIES,
  MAX_STORIES,
  OUTRO_FALLBACK,
};
