// The words sent to the AI, and the JSON shape it must answer with.
//
// The rules are written once (RULES) and reused for every kind of recording and for long recordings read in
// parts, so a meeting and a sermon are held to the same standard: the transcript is never rewritten, quotes are
// copied, and every claim points at the paragraphs it came from.
import { formatClock, formatDate } from '../core/util.js';

const RULES = `You turn the transcript of a spoken recording into structured notes. The transcript is the record. You organise it; you never rewrite it.

How the transcript is written
Each paragraph is one line: [P0042 | 10:31 AM] text. When speakers are known the line also names one: [P0042 | 10:31 AM | Speaker 2] text. The id (P0042) is how you point at a paragraph. The text came from speech recognition, so expect misheard words and missing punctuation. Read through them to the meaning, and leave them exactly as they are inside quotes.

Rules
1. Use only what is said in the transcript. Do not add facts, names, dates or Bible passages that are not spoken in it. When something is unclear, leave it out.
2. Every key point, decision, action item and main point carries para_ids: the ids of the one to three paragraphs it is based on. Use only ids that appear in the transcript you were given.
3. A quote is copied, never written. It is one unbroken run of words taken character for character from a single paragraph, given with that paragraph's id. Do not fix grammar or spelling, do not join words from two paragraphs, do not shorten with an ellipsis, and do not wrap it in quotation marks.
4. Outside quotes, use your own plain words. Describe what was said without praising or judging it, and do not present your wording as the speaker's.
5. topics divide the whole transcript into consecutive sections. The first topic starts at the first paragraph, every topic starts at the paragraph right after the previous topic ends, and the last topic ends at the last paragraph. Start a new topic where the subject really changes, which in normal speech is every few minutes, not every paragraph.
6. A topic title is short and specific, three to eight words, in sentence case (capitalise only the first word and proper names). It names the subject, such as "Moving budget into paid media", not the activity, such as "Discussion" or "Introduction".
7. decisions are only things that were actually agreed or decided in the recording. action_items are only things a person actually committed to do, or was clearly asked to do. owner is the name as spoken, or "" when nobody is named. due is the deadline as spoken ("Friday", "next week"), or "". When there are none, return an empty list. Never invent one to fill the section.
8. Answer with one JSON object and nothing else: no code fence, no words before or after.`;

const SHAPE = `The JSON object has exactly these keys:
{
  "title": string,
  "summary": string,
  "topics": [{ "title": string, "start_para": "P0001", "end_para": "P0004" }],
  "key_points": [{ "text": string, "para_ids": ["P0002"] }],
  "decisions": [{ "text": string, "para_ids": ["P0003"] }],
  "action_items": [{ "task": string, "owner": string, "due": string, "para_ids": ["P0003"] }],
  "sermon": null, or for a sermon {
    "scripture_refs": [{ "ref": "Hebrews 6:19", "para_id": "P0001" }],
    "main_points": [{ "text": string, "para_ids": ["P0002"] }],
    "quotes": [{ "para_id": "P0003", "text": string }]
  }
}

A tiny example. Transcript:
[P0001 | 9:00 AM] Thanks for coming. First the budget. We agreed to move ten thousand dollars into paid media.
[P0002 | 9:01 AM] Sarah will update the forecast by Friday.
Answer:
{"title":"Budget check-in","summary":"A short check-in about the budget. The group agreed to move ten thousand dollars into paid media, and Sarah will update the forecast.","topics":[{"title":"Budget moved into paid media","start_para":"P0001","end_para":"P0002"}],"key_points":[{"text":"Ten thousand dollars moves into paid media.","para_ids":["P0001"]}],"decisions":[{"text":"Move ten thousand dollars into paid media.","para_ids":["P0001"]}],"action_items":[{"task":"Update the forecast","owner":"Sarah","due":"Friday","para_ids":["P0002"]}],"sermon":null}`;

const KIND = {
  meeting: `This recording is a meeting.
- title: the meeting's name if someone says it, otherwise a short plain description of what it was about.
- summary: two to four sentences on why the meeting happened and what came out of it.
- key_points: the main things said, in the order they came up, at most ten.
- decisions and action_items: follow rule 7 closely. These are what people will act on, so miss none and invent none.
- sermon: null.`,
  sermon: `This recording is a sermon or a talk given at church.
- Recordings are often made from the congregation, so the transcript can carry remarks from people sitting
nearby: comments to a neighbour, a child being hushed, someone reading a notice. These are not part of the
sermon. Leave them out of every field. Words spoken into the building's sound system, such as a reader, a
song leader or someone making an announcement from the front, are part of the service and may be used.
- title: the sermon's title if the speaker states it ("today's message is called ..."), in the speaker's words. Otherwise a short descriptive title.
- summary: three to five sentences on the central message and how the speaker develops it.
- key_points: the takeaways someone who missed the service would most need, at most ten.
- decisions: normally an empty list. action_items: only a specific thing the speaker asks people to do by a given time, or a practical announcement someone must act on. General encouragement is not an action item.
- sermon.scripture_refs: every Bible passage the speaker names or reads, each with the paragraph where it is named, in the order spoken. Write each as "Book chapter:verse": "Hebrews 6:19", "John 3:16-18", "1 Corinthians 13:4", or "Psalm 23" when no verse is given. Turn spoken forms ("Hebrews chapter six verse nineteen") into that form. List only passages the speaker actually names; do not identify a passage from its wording alone.
- sermon.main_points: the preacher's own main points, in the order preached. Where the speaker announces them ("my first point is ..."), stay close to the speaker's wording.
- sermon.quotes: up to eight memorable lines, such as the one the speaker tells people to write down. Copy each exactly, as rule 3 says.`,
  other: `This recording is a general voice recording (a talk, an interview, a voice memo or similar).
- title: a short plain description of what it is about.
- summary: two to four sentences on what was said.
- key_points: the main things said, in order, at most ten.
- decisions and action_items: follow rule 7. Often both are empty.
- sermon: null.`,
};

const PART_NOTE = (part, total, prevTitle) => `This transcript is part ${part} of ${total} of one long recording, read in parts.
- Work only with the paragraphs in this part. topics must cover this part from its first paragraph to its last.
- title and summary describe this part only. Keep the summary to two or three sentences.
- List every decision, action item and, for a sermon, every scripture reference and main point that appears in this part. They will be combined with the other parts afterwards.${prevTitle ? `
- The part before this one ended with the topic "${prevTitle}". If this part opens on the same subject, give its first topic exactly that title.` : ''}`;

const REDUCE = `You are combining notes that were made from the consecutive parts of one long recording. You are given the notes of each part as JSON, in order. You do not have the transcript, so work only from these notes.

Rules
1. Use only what is in the part notes. Do not add anything new.
2. Keep para_ids. When you keep an item, keep its para_ids unchanged. When you merge two items that say the same thing, give the merged item the para_ids of both.
3. title: one title for the whole recording. summary: four to six sentences covering the whole recording from start to finish, in plain neutral words.
4. key_points: the most important points of the whole recording, in order, at most fifteen.
5. decisions and action_items: keep every real one, merge duplicates, drop none. Keep owner and due as given.
6. For a sermon: sermon.main_points are the preacher's main points in order, merged where parts repeat the same point. sermon.quotes: choose up to ten of the strongest quotes from the parts and copy each para_id and text exactly as given, character for character.
7. Return "topics": [] and, for a sermon, "scripture_refs": []. Those two lists are already complete and are added for you.
8. Answer with one JSON object and nothing else: no code fence, no words before or after.`;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** "[P0042 | 10:31 AM] text", or with a speaker "[P0042 | 10:31 AM | Speaker 2] text". */
export function formatParagraph(p) {
  const speaker = p.speaker ? ` | ${clean(p.speaker)}` : '';
  return `[${p.id} | ${formatClock(p.startWall)}${speaker}] ${clean(p.text)}`;
}

export function systemPrompt(kind) {
  return `${RULES}\n\n${KIND[kind] || KIND.other}\n\n${SHAPE}`;
}

/**
 * The user message for one request. part = { index, total, prevTitle } when the recording is read in parts.
 * The transcript goes first and the request last: models follow an instruction best when it comes after a long text.
 */
export function userPrompt({ rec, kind, paragraphs, part = null }) {
  const first = paragraphs[0], last = paragraphs[paragraphs.length - 1];
  const head = [
    `Recording title given by the person who recorded it: ${clean(rec?.title) || '(none)'}`,
    `Type: ${kind}`,
    `Date: ${formatDate(first.startWall)}`,
    `This transcript runs from ${first.id} to ${last.id}.`,
  ];
  const lines = paragraphs.map(formatParagraph).join('\n');
  const partNote = part ? `\n\n${PART_NOTE(part.index, part.total, clean(part.prevTitle).slice(0, 140))}` : '';
  return `${head.join('\n')}\n\n<transcript>\n${lines}\n</transcript>${partNote}\n\nWrite the notes for this transcript as the JSON object described. Topics must run from ${first.id} to ${last.id} with no gaps.`;
}

export function reduceSystemPrompt(kind) {
  return `${REDUCE}\n\n${SHAPE.split('\n\nA tiny example.')[0]}\n\nThis recording is ${kind === 'sermon' ? 'a sermon, so "sermon" is an object' : `a ${kind === 'meeting' ? 'meeting' : 'general recording'}, so "sermon" is null`}.`;
}

/** blocks: [{ paragraphs, notes }] in order. Sends only what the combining step needs. */
export function reduceUserPrompt({ rec, kind, blocks }) {
  const parts = blocks.map((b, i) => {
    const first = b.paragraphs[0], last = b.paragraphs[b.paragraphs.length - 1];
    const n = b.notes;
    return {
      part: i + 1,
      time: `${formatClock(first.startWall)} to ${formatClock(last.endWall)}`,
      paragraphs: `${first.id} to ${last.id}`,
      title: n.title,
      summary: n.summary,
      topics: n.topics.map((t) => t.title),
      key_points: n.key_points,
      decisions: n.decisions,
      action_items: n.action_items,
      ...(kind === 'sermon' && n.sermon ? { sermon: { main_points: n.sermon.main_points, quotes: n.sermon.quotes } } : {}),
    };
  });
  return `Recording title given by the person who recorded it: ${clean(rec?.title) || '(none)'}\nType: ${kind}\nParts: ${parts.length}\n\n<part_notes>\n${JSON.stringify(parts)}\n</part_notes>\n\nCombine these part notes into one set of notes for the whole recording, as the JSON object described.`;
}

/** Added to the request when the first answer could not be read, so the second try is not a blind repeat. */
export const RETRY_NOTE = '\n\nYour previous answer could not be read as JSON. Answer again with one complete JSON object only.';

// JSON Schema for services that can hold the answer to a schema (Claude). Every object lists all its keys as
// required and forbids extras, which is what the Claude API accepts.
const idList = { type: 'array', items: { type: 'string' } };
const point = {
  type: 'object', additionalProperties: false, required: ['text', 'para_ids'],
  properties: { text: { type: 'string' }, para_ids: idList },
};
export const NOTES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['title', 'summary', 'topics', 'key_points', 'decisions', 'action_items', 'sermon'],
  properties: {
    title: { type: 'string' },
    summary: { type: 'string' },
    topics: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['title', 'start_para', 'end_para'],
        properties: { title: { type: 'string' }, start_para: { type: 'string' }, end_para: { type: 'string' } },
      },
    },
    key_points: { type: 'array', items: point },
    decisions: { type: 'array', items: point },
    action_items: {
      type: 'array',
      items: {
        type: 'object', additionalProperties: false, required: ['task', 'owner', 'due', 'para_ids'],
        properties: { task: { type: 'string' }, owner: { type: 'string' }, due: { type: 'string' }, para_ids: idList },
      },
    },
    sermon: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object', additionalProperties: false, required: ['scripture_refs', 'main_points', 'quotes'],
          properties: {
            scripture_refs: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false, required: ['ref', 'para_id'],
                properties: { ref: { type: 'string' }, para_id: { type: 'string' } },
              },
            },
            main_points: { type: 'array', items: point },
            quotes: {
              type: 'array',
              items: {
                type: 'object', additionalProperties: false, required: ['para_id', 'text'],
                properties: { para_id: { type: 'string' }, text: { type: 'string' } },
              },
            },
          },
        },
      ],
    },
  },
};
