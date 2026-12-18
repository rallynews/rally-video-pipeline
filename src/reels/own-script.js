const { chatCompletion, parseJSON } = require('../openrouter');

// "My own script": the editor types the words, in place of the AI's. Their
// text is split into lines exactly as typed — never reworded — and the shots
// are planned for it like any other script. It still goes past the research:
// any claim the research doesn't back up is FLAGGED for the editor to look
// at, never changed.
//
// A single reel's text: one spoken line per sentence. Line breaks are kept as
// line ends too, so a line can be shaped by hand.
//
// A roundup's text: blank-line-separated parts, in this order —
//   the intro, then one part per story (in the video's order), then the
//   closing question. So a six-story roundup is eight parts.

const MAX_CHARS = 6000;
const LONG_LINE = 26;     // words; a longer sentence is split at a comma or dash

function words(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

function clean(text) {
  return String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\t ]+/g, ' ')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .trim()
    .slice(0, MAX_CHARS);
}

// A paragraph's sentences, each a spoken line. A sentence that runs on is
// broken at a comma, semicolon or dash near its middle, so no caption is a wall.
function sentencesOf(paragraph) {
  const out = [];
  for (const row of paragraph.split('\n').map(r => r.trim()).filter(Boolean)) {
    const parts = row.match(/[^.!?…]+(?:[.!?…]+["”’)]*|$)/g) || [row];
    for (let p of parts.map(x => x.trim()).filter(Boolean)) {
      while (words(p) > LONG_LINE) {
        const ws = p.split(/\s+/);
        let cut = -1;
        for (let d = 0; d < ws.length / 2 && cut < 0; d++) {
          for (const k of [Math.floor(ws.length / 2) + d, Math.floor(ws.length / 2) - d]) {
            if (k > 3 && k < ws.length - 3 && /[,;:—–-]$/.test(ws[k - 1])) { cut = k; break; }
          }
        }
        if (cut < 0) break;
        out.push(ws.slice(0, cut).join(' '));
        p = ws.slice(cut).join(' ');
      }
      out.push(p);
    }
  }
  return out;
}

function paragraphs(text) {
  return clean(text).split(/\n\s*\n+/).map(p => p.trim()).filter(Boolean);
}

// The editor's text as script lines. For a roundup, `storyCount` stories and
// every line tagged `part` (and `story`). Throws with a message for the editor.
function splitOwnScript(text, { kind = 'reel', storyCount = 0 } = {}) {
  const body = clean(text);
  if (words(body) < 5) throw new Error('Your script is empty — type at least a sentence.');

  if (kind !== 'roundup') {
    const lines = paragraphs(body).flatMap(sentencesOf).map(t => ({ text: t }));
    return lines;
  }

  const parts = paragraphs(body);
  const want = storyCount + 2;
  if (parts.length !== want) {
    throw new Error(
      `A ${storyCount}-story roundup script needs ${want} parts separated by blank lines — ` +
      `the intro, one per story, then the closing question — but yours has ${parts.length}.`
    );
  }
  const lines = [];
  parts.forEach((p, i) => {
    const part = i === 0 ? 'intro' : i === parts.length - 1 ? 'outro' : 'story';
    for (const t of sentencesOf(p)) {
      lines.push(part === 'story' ? { text: t, part, story: i } : { text: t, part });
    }
  });
  return lines;
}

// Flag (never fix) what in the editor's script the research doesn't support.
// `sources`: [{ label, brief }] — one per story. Returns
//   { ran, flags: [{ line, claim, note }] }  — `line` is 0-based.
async function checkOwnScript(lines, sources) {
  const briefs = sources
    .map((s, i) => `SOURCE ${i + 1} — ${s.label}\n${String(s.brief || '(no research notes)').slice(0, 6000)}`)
    .join('\n\n');
  try {
    const content = await chatCompletion({
      max_tokens: 1400,
      messages: [
        {
          role: 'system',
          content: `You check a script a human editor wrote for a short Rally News video against the research notes for the story (or stories) it tells.

List every factual claim in the script — a name, number, date, place, quote, or statement of what happened — that the research notes do NOT support, or that they contradict. Opinions, reactions, greetings, questions to the viewer and general framing ("good news", "your feed didn't show you this") are fine and must NOT be listed.

You do not rewrite anything. For each problem give the line number, the exact words, and one short sentence on what the notes say instead (or that they don't mention it).

Return VALID JSON only: {"flags": [{"line": 3, "claim": "exact words", "note": "short reason"}]} — an empty list when everything checks out.`,
        },
        {
          role: 'user',
          content: `RESEARCH NOTES\n\n${briefs}\n\nSCRIPT\n${lines.map((l, i) => `${i + 1}. ${l.text}`).join('\n')}`,
        },
      ],
    });
    const parsed = parseJSON(content);
    const flags = (Array.isArray(parsed.flags) ? parsed.flags : [])
      .map(f => ({
        line: Math.max(0, Math.min(lines.length - 1, Number(f.line) - 1 || 0)),
        claim: String(f.claim || '').trim().slice(0, 200),
        note: String(f.note || '').trim().slice(0, 300),
      }))
      .filter(f => f.claim || f.note)
      .slice(0, 20);
    return { ran: true, flags };
  } catch (err) {
    console.warn(`  [own script] the claim check failed (${err.message}) — sent without it`);
    return { ran: false, flags: [] };
  }
}

module.exports = { splitOwnScript, checkOwnScript, sentencesOf, MAX_CHARS };
