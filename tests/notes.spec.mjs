// Notes module checks. Run: node tests/notes.spec.mjs
// Every AI service is mocked with page.route: this machine has no keys and cannot reach the real hosts.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; a bare ESM import does not look there, require does.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const sermonText = readFileSync(join(here, 'fixtures', 'sermon.txt'), 'utf8').trim();
const meetingText = readFileSync(join(here, 'fixtures', 'meeting.txt'), 'utf8').trim();

let failed = 0;
function ok(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}`);
  else { failed++; console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); }
}
const j = (v) => JSON.stringify(v);

// ---------- fixtures ----------

const T0 = new Date(2027, 0, 3, 10, 30, 0).getTime();   // a Sunday, 10:30 in the morning, local time
const MIN = 60000;
function paragraphsFrom(text, timesMin) {
  return text.split('\n').map((line, i) => ({
    id: 'P' + String(i + 1).padStart(4, '0'),
    startWall: T0 + timesMin[i][0] * MIN,
    endWall: T0 + timesMin[i][1] * MIN,
    text: line.trim(),
    speaker: null,
  }));
}
// Sermon lines, as [start, end] minutes after 10:30:
//   P0001 10:30 to 10:33.5, P0002 10:34 to 10:39 (same section),
//   P0003 10:41 to 10:44 (two-minute pause, but eleven minutes into the section: the ten-minute rule starts a new one),
//   P0004 10:50 to 10:51 (six-minute gap: the long-gap rule starts a new one).
const sermonParas = paragraphsFrom(sermonText, [[0, 3.5], [4, 9], [11, 14], [20, 21]]);
const meetingParas = paragraphsFrom(meetingText, [[0, 1], [1, 2], [2, 3]]);

const sermonAnswer = {
  title: 'Anchored in Hope',
  summary: 'The speaker teaches that hope is confidence in the character of God, and that an anchor only holds when it is fixed to something that does not move.',
  topics: [
    { title: 'Hope as an anchor for the soul', start_para: 'P0001', end_para: 'P0001' },
    { title: 'Hope is confidence in God', start_para: 'P0002', end_para: 'P0002' },
    { title: 'An anchor needs something fixed', start_para: 'P0003', end_para: 'P0004' },
  ],
  key_points: [{ text: 'Hope is confidence in the character of God.', para_ids: ['P0002', 'P0099'] }],
  decisions: [],
  action_items: [],
  sermon: {
    scripture_refs: [
      { ref: 'Hebrews 6:19', para_id: 'P0001' },
      { ref: 'romans 15 : 13', para_id: 'P0002' },
      { ref: 'John 3:16', para_id: 'P0042' },            // no such paragraph: must be dropped
    ],
    main_points: [
      { text: 'Hope is not wishful thinking.', para_ids: ['P0002'] },
      { text: 'An anchor only works when it is attached to something that does not move.', para_ids: ['P0003'] },
    ],
    quotes: [
      { para_id: 'P0003', text: 'Storms do not prove that God has left.' },
      { para_id: 'P0003', text: 'Storms prove that God is always near.' },   // not in the transcript: must be dropped
    ],
  },
};

const meetingAnswer = {
  title: 'Quarterly planning meeting',
  summary: 'The team reviewed the launch timeline, moved budget into paid media and agreed to open a new role.',
  topics: [
    { title: 'Client portal launch timeline', start_para: 'P0001', end_para: 'P0001' },
    { title: 'Budget moved into paid media', start_para: 'P0002', end_para: 'P0002' },
    { title: 'New account manager role', start_para: 'P0003', end_para: 'P0003' },
  ],
  key_points: [{ text: 'The client portal goes live on March fifteenth.', para_ids: ['P0001'] }],
  decisions: [{ text: 'Move ten thousand dollars from events into paid media.', para_ids: ['P0002'] }],
  action_items: [
    { task: 'Update the forecast', owner: 'Sarah', due: 'Friday', para_ids: ['P0002'] },
    { task: 'Write the job description', owner: 'David', due: 'next week', para_ids: ['P0003'] },
  ],
  sermon: null,
};

/** A realistic streamed Messages response: a thinking block, then the text in several deltas. */
function sse(text, { stop = 'end_turn', model = 'claude-opus-5-6' } = {}) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const chunks = text.match(/[\s\S]{1,300}/g) || [];
  return ev('message_start', { message: { id: 'msg_test', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage: { input_tokens: 900, output_tokens: 1 } } })
    + ev('content_block_start', { index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } })
    + ev('content_block_stop', { index: 0 })
    + ev('ping', {})
    + ev('content_block_start', { index: 1, content_block: { type: 'text', text: '' } })
    + chunks.map((c) => ev('content_block_delta', { index: 1, delta: { type: 'text_delta', text: c } })).join('')
    + ev('content_block_stop', { index: 1 })
    + ev('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 400 } })
    + ev('message_stop', {});
}
const sseReply = (obj, opts) => ({ contentType: 'text/event-stream', body: sse(typeof obj === 'string' ? obj : JSON.stringify(obj), opts) });
const anthropicError = (status, type, message) => ({ status, body: { type: 'error', error: { type, message }, request_id: 'req_test' } });

// ---------- browser and mocks ----------

const { server, port } = await startServer(0);
const browser = await chromium.launch();
const page = await browser.newPage();
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(String(e)));

const external = [];                 // every request that is not to the local test server
page.on('request', (r) => { if (new URL(r.url()).hostname !== '127.0.0.1') external.push(`${r.method()} ${r.url()}`); });

const calls = { anthropic: [], gemini: [], openai: [], groq: [], custom: [] };
const handlers = {};
const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
async function mock(name, pattern) {
  await page.route(pattern, async (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    let body = null;
    try { body = JSON.parse(req.postData() || 'null'); } catch { /* not JSON */ }
    const entry = { url: req.url(), method: req.method(), headers: await req.allHeaders(), body };
    calls[name].push(entry);
    const resp = await handlers[name](entry, calls[name].length);
    if (resp.abort) return route.abort('failed');       // what the page sees when the browser blocks a request
    await route.fulfill({
      status: resp.status ?? 200,
      headers: { ...cors, 'content-type': resp.contentType ?? 'application/json', ...(resp.headers || {}) },
      body: typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body),
    });
  });
}
await mock('anthropic', 'https://api.anthropic.com/**');
await mock('gemini', 'https://generativelanguage.googleapis.com/**');
await mock('openai', 'https://api.openai.com/**');
await mock('groq', 'https://api.groq.com/**');
await mock('custom', 'https://llm.example.test/**');
const reset = () => { for (const k of Object.keys(calls)) calls[k].length = 0; external.length = 0; };

// A bare page on the app's origin, so the spec does not depend on index.html (owned by another module).
await page.route('**/__notes_spec__.html', (r) => r.fulfill({ contentType: 'text/html', body: '<!doctype html><title>notes spec</title>' }));
await page.goto(`http://127.0.0.1:${port}/__notes_spec__.html`);

await page.evaluate(async () => {
  const [notes, db, settings, events, validate, scripture, mapreduce, prompts] = await Promise.all([
    import('/js/notes/index.js'), import('/js/core/db.js'), import('/js/core/settings.js'), import('/js/core/events.js'),
    import('/js/notes/validate.js'), import('/js/notes/scripture.js'), import('/js/notes/mapreduce.js'), import('/js/notes/prompts.js'),
  ]);
  await settings.loadSettings();
  window.T = { notes, db, settings, events, validate, scripture, mapreduce, prompts, busEvents: [] };
  events.bus.on('notes-changed', (p) => window.T.busEvents.push(p));
  window.T.newRec = async (id, title, kind, paragraphs) => {
    await db.putRecording({
      id, title, kind, mode: 'session', createdAt: paragraphs[0].startWall, endedAt: paragraphs.at(-1).endWall, status: 'done',
      elapsedMs: 0, audioMs: 0, bytes: 0, mime: 'audio/webm', bitrate: 12000, skipSilence: false, segmentCount: 1, gaps: [],
      heartbeatAt: 0, source: 'web',
      transcript: { status: 'done', engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', segmentsDone: 1, updatedAt: Date.now(), error: null },
      notes: { status: 'none', backend: null, model: null, updatedAt: 0, error: null },
    });
    // The transcript as the transcription module stores it: one part per segment.
    await db.putTranscriptPart({
      recId: id, segIdx: 0, engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', at: Date.now(),
      items: paragraphs.map((p) => ({ startWall: p.startWall, endWall: p.endWall, text: p.text, speaker: p.speaker })),
    });
  };
  // Runs generateNotes and reports the outcome in a form that survives the trip back to Node.
  window.T.gen = async (id, opts, paragraphs, retry) => {
    const progress = [];
    try {
      const notes = await window.T.notes.generateNotes(id, { ...opts, onProgress: (p) => progress.push(p), _test: { paragraphs, retry } });
      return { notes, progress, stored: await db.getNotes(id), rec: await db.getRecording(id) };
    } catch (e) {
      return { error: { name: e.name, message: e.message }, progress, stored: await db.getNotes(id), rec: await db.getRecording(id) };
    }
  };
});

const setSetting = (name, value) => page.evaluate(([n, v]) => window.T.settings.setSetting(n, v), [name, value]);
const setKeys = (keys) => page.evaluate(async (k) => {
  const { settings } = window.T;
  for (const p of ['anthropic', 'gemini', 'openai', 'groq', 'custom']) await settings.setSetting('key_' + p, k[p] || '');
  await settings.setSetting('notesBackend', k.notesBackend || 'auto');
  await settings.setSetting('notesModel', k.notesModel || '');
  await settings.setSetting('customBaseUrl', k.customBaseUrl || '');
}, keys);
const fast = { baseMs: 20, tries: 3 };

try {
  // ---------- 1. findScriptureRefs ----------
  const refCases = [
    ['Please turn with me to Hebrews chapter six verse nineteen. We have this hope', ['Hebrews 6:19']],
    ['Romans chapter fifteen verse thirteen says, may the God of hope fill you', ['Romans 15:13']],
    ['John 3:16', ['John 3:16']],
    ['For God so loved the world, John three sixteen.', ['John 3:16']],
    ['Read John 3:16-18 tonight', ['John 3:16-18']],
    ['Psalm 23 is a favourite', ['Psalm 23']],
    ['Psalm one verses one through five', ['Psalm 1:1-5']],
    ['Psalm 1, verses 1 through 5', ['Psalm 1:1-5']],
    ['1 Corinthians 13:4-7', ['1 Corinthians 13:4-7']],
    ['First Corinthians thirteen is the love chapter', ['1 Corinthians 13']],
    ['see 1st Cor 13:4', ['1 Corinthians 13:4']],
    ['II Timothy 3:16', ['2 Timothy 3:16']],
    ['Second Timothy one seven', ['2 Timothy 1:7']],
    ['Gen. 1:1 and Rev 21:4', ['Genesis 1:1', 'Revelation 21:4']],
    ['Ps 119:105', ['Psalm 119:105']],
    ['Psalm one nineteen', ['Psalm 119']],
    ['Acts two thirty-eight', ['Acts 2:38']],
    ['Matthew chapters five through seven', ['Matthew 5-7']],
    ['Philippians 4:6 and 7', ['Philippians 4:6-7']],
    ['Romans 8:28, 30', ['Romans 8:28, 30']],
    ['John 3:16 and 2 Corinthians 5:17', ['John 3:16', '2 Corinthians 5:17']],
    ['Jude 24', ['Jude 1:24']],
    ['Song of Solomon 2:4', ['Song of Solomon 2:4']],
    ['Matt 5:3-10; Jn 1:1', ['Matthew 5:3-10', 'John 1:1']],
    ['turn to Isaiah fifty-three', ['Isaiah 53']],
    ['Mark chapter four, verse thirty-five', ['Mark 4:35']],
    ['Ephesians 2, verses 8 and 9', ['Ephesians 2:8-9']],
    ['Romans eight twenty eight', ['Romans 8:28']],
    ['1 John 4:8', ['1 John 4:8']],
    ['proverbs three, verses five and six', ['Proverbs 3:5-6']],
    // the ways speech recognisers write a spoken reference
    ['John 3.16', ['John 3:16']],
    ['Romans 8.28', ['Romans 8:28']],
    ['John 316', ['John 3:16']],
    ['John 3 16', ['John 3:16']],
    ['Philippians 4 13', ['Philippians 4:13']],
    ['Hebrews 11 1', ['Hebrews 11:1']],
    ['Ephesians 2, 8 and 9', ['Ephesians 2:8-9']],
    ['Matthew 28, 19 through 20', ['Matthew 28:19-20']],
    ['Genesis 1:1 to 2:3', ['Genesis 1:1-2:3']],
    ['Matthew 5, 6 and 7 are the Sermon on the Mount', ['Matthew 5']],
    ['In Mark 10 we read about the rich young man', ['Mark 10']],
    ['John 3 says you must be born again', ['John 3']],
    ['Job 1 for us as a church is to love people', []],
    ['Mark 10 on your calendar', []],
    ['Ruth 2 daughters came with her', []],
    ['Numbers 7 and 8 on the list', []],
    ['Acts 2.5 million people', []],
    // ordinary words that are also book names, and numbers that are not chapters
    ['mark my words, this will pass', []],
    ['He lost his job in 2020 and found another job 2 weeks later', []],
    ['the acts of kindness we saw', []],
    ['the numbers 3 and 4 are on the board', []],
    ['numbers one through five are on the list', []],
    ['Mark 5 items on your list', []],
    ['I gave John 3 dollars', []],
    ['I told john three times', []],
    ['the time is 5:30 and we start', []],
    ['Peter 3 times denied him', []],
    ['we have 2 kings 3 queens in the deck', []],
    ['John 45 is not a chapter', []],
    ['That is job one for us', []],
  ];
  const refResults = await page.evaluate((cases) => cases.map(([t]) => window.T.notes.findScriptureRefs(t).map((r) => r.ref)), refCases);
  refCases.forEach(([text, expected], i) => {
    ok(`scripture: "${text.slice(0, 48)}" -> ${expected.length ? expected.join(' | ') : 'nothing'}`, j(refResults[i]) === j(expected), `got ${j(refResults[i])}`);
  });
  const fixtureRefs = await page.evaluate((t) => window.T.notes.findScriptureRefs(t), sermonText);
  ok('scripture: sermon fixture has Hebrews 6:19 and Romans 15:13', j(fixtureRefs.map((r) => r.ref)) === j(['Hebrews 6:19', 'Romans 15:13']), j(fixtureRefs));
  ok('scripture: index points at the reference in the text', sermonText.slice(fixtureRefs[0]?.index).startsWith('Hebrews chapter six'), j(fixtureRefs[0]));
  ok('scripture: meeting fixture has no references', (await page.evaluate((t) => window.T.notes.findScriptureRefs(t), meetingText)).length === 0);
  ok('scripture: all 66 books are known', (await page.evaluate(() => new Set(window.T.scripture.BOOK_NAMES).size)) === 66);

  // ---------- 2. validate repairs ----------
  const v = await page.evaluate((paras) => {
    const { validate } = window.T;
    const ids = ['P0001', 'P0002', 'P0003', 'P0004', 'P0005', 'P0006', 'P0007', 'P0008'];
    const out = {};
    // a gap (P0004, P0005 uncovered), a late start (P0002) and an early end (P0007)
    out.gaps = validate.repairTopics([{ title: 'One', start_para: 'P0002', end_para: 'P0003' }, { title: 'Two', start_para: 'P0006', end_para: 'P0007' }], ids);
    // overlap, wrong order, a duplicate start and an unknown id
    out.overlap = validate.repairTopics([
      { title: 'B', start_para: 'P0004', end_para: 'P0008' }, { title: 'A', start_para: 'P0001', end_para: 'P0005' },
      { title: 'A again', start_para: 'P0001', end_para: 'P0002' }, { title: 'Ghost', start_para: 'P0999', end_para: 'P1000' },
    ], ids);
    out.empty = validate.repairTopics([], ids, 'Whole talk');
    out.sloppyIds = validate.repairTopics([{ title: 'X', start_para: 'p1', end_para: '[P0003]' }, { title: 'Y', start_para: 4, end_para: 8 }], ids);
    out.cover = [out.gaps, out.overlap, out.empty, out.sloppyIds].map((t) => validate.topicsCoverAll(t, ids));
    out.notCover = validate.topicsCoverAll([{ title: 'x', start_para: 'P0001', end_para: 'P0003' }, { title: 'y', start_para: 'P0005', end_para: 'P0008' }], ids);
    out.paraIds = validate.cleanParaIds(['P0002', 'P0099', 'p3', 'P0002', null], new Set(ids));
    out.quotes = validate.cleanQuotes([
      { para_id: 'P0003', text: 'Storms do not prove that God has left.' },            // exact
      { para_id: 'P0003', text: '"Storms prove that you need an anchor."' },           // wrapped in quotation marks
      { para_id: 'P0001', text: 'Storms prove that you need an anchor.' },              // right words, wrong paragraph
      { para_id: 'P0003', text: 'Storms never prove that God has left you.' },          // paraphrase: dropped
      { para_id: 'P0002', text: 'Hope is not wishful thinking. Storms do not prove' },  // joined from two paragraphs: dropped
    ], paras);
    const full = validate.validateNotes({
      title: '  Anchored in Hope ', summary: 'S',
      topics: [{ title: 'Only one', start_para: 'P0002', end_para: 'P0002' }],
      key_points: [{ text: 'Point', para_ids: ['P0002', 'P0404'] }, { text: '', para_ids: ['P0001'] }],
      decisions: 'none', action_items: [{ task: 'Pray', owner: null, para_ids: ['P0004'] }],
      sermon: { scripture_refs: [{ ref: 'Hebrews 6:19', para_id: 'P0001' }, { ref: 'Luke 1:1', para_id: 'P0077' }], main_points: [], quotes: [{ para_id: 'P0003', text: 'made up words here' }] },
    }, paras, { kind: 'sermon' });
    out.full = full;
    out.fullCover = validate.topicsCoverAll(full.topics, paras.map((p) => p.id));
    out.meetingSermon = validate.validateNotes({ sermon: { scripture_refs: [{ ref: 'John 3:16', para_id: 'P0001' }] } }, paras, { kind: 'meeting', fallbackTitle: 'Untitled' });
    out.fenced = validate.parseJsonLoose('Here are the notes:\n```json\n{"title":"T","topics":[]}\n```\nHope that helps.');
    out.braces = validate.parseJsonLoose('Sure. {"title":"T2"} Done.');
    try { validate.parseJsonLoose('{"title": "cut off'); out.bad = 'parsed'; } catch (e) { out.bad = e.name; }
    return out;
  }, sermonParas);
  ok('validate: gaps closed, first topic pulled to the start, last runs to the end',
    j(v.gaps) === j([{ title: 'One', start_para: 'P0001', end_para: 'P0005' }, { title: 'Two', start_para: 'P0006', end_para: 'P0008' }]), j(v.gaps));
  ok('validate: overlaps removed, order fixed, unknown ids dropped',
    j(v.overlap) === j([{ title: 'A', start_para: 'P0001', end_para: 'P0003' }, { title: 'B', start_para: 'P0004', end_para: 'P0008' }]), j(v.overlap));
  ok('validate: no topics becomes one topic over everything', j(v.empty) === j([{ title: 'Whole talk', start_para: 'P0001', end_para: 'P0008' }]), j(v.empty));
  ok('validate: sloppy ids (p1, [P0003], 4) are understood', j(v.sloppyIds.map((t) => [t.start_para, t.end_para])) === j([['P0001', 'P0003'], ['P0004', 'P0008']]), j(v.sloppyIds));
  ok('validate: every repaired topic list covers all paragraphs', v.cover.every(Boolean) && v.notCover === false, j(v.cover));
  ok('validate: unknown paragraph ids dropped from a point', j(v.paraIds) === j(['P0002', 'P0003']), j(v.paraIds));
  ok('validate: exact quotes kept, paraphrase and joined quote dropped',
    j(v.quotes) === j([{ para_id: 'P0003', text: 'Storms do not prove that God has left.' }, { para_id: 'P0003', text: 'Storms prove that you need an anchor.' }]), j(v.quotes));
  ok('validate: every kept quote is a substring of its paragraph', v.quotes.every((q) => sermonParas.find((p) => p.id === q.para_id).text.includes(q.text)));
  ok('validate: full answer repaired (title trimmed, lists cleaned, bad ref and quote dropped)',
    v.full.title === 'Anchored in Hope' && v.fullCover && v.full.key_points.length === 1 && j(v.full.key_points[0].para_ids) === j(['P0002'])
    && v.full.decisions.length === 0 && j(v.full.action_items) === j([{ task: 'Pray', owner: '', due: '', para_ids: ['P0004'] }])
    && j(v.full.sermon.scripture_refs) === j([{ ref: 'Hebrews 6:19', para_id: 'P0001' }]) && v.full.sermon.quotes.length === 0, j(v.full));
  ok('validate: a meeting never carries sermon notes', v.meetingSermon.sermon === null && v.meetingSermon.title === 'Untitled');
  ok('validate: JSON read through a code fence and through commentary', v.fenced.title === 'T' && v.braces.title === 'T2');
  ok('validate: cut-off JSON is reported, not guessed at', v.bad === 'NotesParseError', v.bad);

  // ---------- resolveBackend ----------
  await setKeys({});
  ok('resolveBackend: no keys means basic', j(await page.evaluate(() => window.T.notes.resolveBackend())) === j({ id: 'basic' }));
  await setKeys({ gemini: 'g-key', groq: 'gsk-key', notesModel: 'gpt-5.5' });
  ok('resolveBackend: auto takes the first service with a key and ignores another service\'s model',
    j(await page.evaluate(() => window.T.notes.resolveBackend())) === j({ id: 'gemini', model: 'gemini-3.5-flash' }));
  await setKeys({ gemini: 'g-key', anthropic: 'sk-ant-x', notesBackend: 'openai' });
  ok('resolveBackend: a chosen service without a key means basic', j(await page.evaluate(() => window.T.notes.resolveBackend())) === j({ id: 'basic' }));
  await setKeys({ gemini: 'g-key', anthropic: 'sk-ant-x' });
  ok('resolveBackend: Claude comes first in auto', j(await page.evaluate(() => window.T.notes.resolveBackend())) === j({ id: 'anthropic', model: 'claude-opus-5-6' }));
  ok('NOTES_BACKENDS lists the five services with their defaults', j(await page.evaluate(() => window.T.notes.NOTES_BACKENDS.map((b) => [b.id, b.defaultModel, b.keySetting])))
    === j([['anthropic', 'claude-opus-5-6', 'key_anthropic'], ['gemini', 'gemini-3.5-flash', 'key_gemini'], ['openai', 'gpt-5.5', 'key_openai'], ['groq', 'llama-3.3-70b-versatile', 'key_groq'], ['custom', '', 'key_custom']]));

  // ---------- 3. generateNotes with Claude ----------
  const KEY = 'sk-ant-test-LONGHAND-0123456789';
  await setKeys({ anthropic: KEY });
  await page.evaluate(([p]) => window.T.newRec('rec_sermon', 'Sunday service', 'sermon', p), [sermonParas]);
  reset();
  handlers.anthropic = () => sseReply(sermonAnswer);
  let r = await page.evaluate(([p]) => window.T.gen('rec_sermon', {}, p), [sermonParas]);
  const a = calls.anthropic[0] || { headers: {}, body: {} };
  ok('claude: one POST to /v1/messages', calls.anthropic.length === 1 && a.method === 'POST' && a.url === 'https://api.anthropic.com/v1/messages', a.url);
  ok('claude: key is in the x-api-key header and nowhere in the URL or body', a.headers['x-api-key'] === KEY && !a.url.includes(KEY) && !j(a.body).includes(KEY));
  ok('claude: version, content type and browser-access headers', a.headers['anthropic-version'] === '2026-10-21' && a.headers['content-type'] === 'application/json'
    && a.headers['anthropic-dangerous-direct-browser-access'] === 'true', j([a.headers['anthropic-version'], a.headers['content-type']]));
  ok('claude: default model claude-opus-5-6', a.body.model === 'claude-opus-5-6', a.body.model);
  ok('claude: no temperature, top_p, top_k or thinking budget', !('temperature' in a.body) && !('top_p' in a.body) && !('top_k' in a.body) && !a.body.thinking?.budget_tokens);
  ok('claude: streamed, effort set, answer held to the notes schema', a.body.stream === true && a.body.max_tokens >= 16000 && a.body.output_config?.effort === 'medium'
    && a.body.output_config?.format?.type === 'json_schema' && a.body.output_config.format.schema?.additionalProperties === false, j(a.body.output_config?.effort));
  ok('claude: refusal fallback requested with its beta header', a.body.fallbacks === 'default' && a.headers['anthropic-beta'] === 'server-side-fallback-2026-07-01');
  const userMsg = a.body.messages?.[0]?.content || '';
  ok('claude: transcript sent as numbered paragraphs with clock times', a.body.messages?.length === 1 && /\[P0001 \| 10:30\s?AM\] Good morning church\./.test(userMsg) && userMsg.includes('[P0004 |'), userMsg.slice(0, 200));
  ok('claude: system prompt carries the rules and the sermon instructions', typeof a.body.system === 'string' && a.body.system.includes('character for character')
    && a.body.system.includes('sermon.scripture_refs') && a.body.system.includes('"para_ids"'));
  ok('claude: returns StructuredNotes from the AI', !r.error && r.notes.generated_by === 'ai' && r.notes.backend === 'anthropic' && r.notes.model === 'claude-opus-5-6'
    && r.notes.kind === 'sermon' && r.notes.title === 'Anchored in Hope', j(r.error || r.notes));
  ok('claude: notes stored with putNotes', j(r.stored) === j(r.notes));
  ok('claude: Recording.notes is done with backend and model', r.rec.notes.status === 'done' && r.rec.notes.backend === 'anthropic' && r.rec.notes.model === 'claude-opus-5-6'
    && r.rec.notes.error === null && r.rec.notes.updatedAt > 0, j(r.rec.notes));
  ok('claude: bus notes-changed emitted', (await page.evaluate(() => window.T.busEvents.filter((e) => e.recId === 'rec_sermon').length)) >= 2);
  ok('claude: invented quote dropped, real quote kept', j(r.notes?.sermon?.quotes) === j([{ para_id: 'P0003', text: 'Storms do not prove that God has left.' }]), j(r.notes?.sermon?.quotes));
  ok('claude: scripture ref with an unknown paragraph dropped, others tidied', j(r.notes?.sermon?.scripture_refs) === j([{ ref: 'Hebrews 6:19', para_id: 'P0001' }, { ref: 'Romans 15:13', para_id: 'P0002' }]), j(r.notes?.sermon?.scripture_refs));
  ok('claude: unknown paragraph id dropped from a key point', j(r.notes?.key_points?.[0]?.para_ids) === j(['P0002']));
  ok('claude: topics cover P0001 to P0004', r.notes?.topics?.[0]?.start_para === 'P0001' && r.notes?.topics?.at(-1)?.end_para === 'P0004');
  ok('claude: progress reported', r.progress.length >= 2 && r.progress.at(-1).fraction === 1);

  // ---------- 4. invalid JSON, then valid ----------
  reset();
  handlers.anthropic = (_e, n) => (n === 1 ? sseReply('Here are your notes: {"title": "Anchored in Hope", "summary": "cut') : sseReply(sermonAnswer));
  r = await page.evaluate(([p]) => window.T.gen('rec_sermon', {}, p), [sermonParas]);
  ok('retry: unreadable JSON is asked for once more', calls.anthropic.length === 2, `requests: ${calls.anthropic.length}`);
  ok('retry: the second request says the first could not be read', (calls.anthropic[1]?.body.messages[0].content || '').includes('could not be read as JSON')
    && !(calls.anthropic[0]?.body.messages[0].content || '').includes('could not be read as JSON'));
  ok('retry: the second answer is used', !r.error && r.notes.title === 'Anchored in Hope' && r.rec.notes.status === 'done', j(r.error));

  reset();
  handlers.anthropic = () => sseReply('I am sorry, I cannot produce JSON today.');
  r = await page.evaluate(([p]) => window.T.gen('rec_sermon', {}, p), [sermonParas]);
  ok('retry: two unreadable answers stop with a plain message, after exactly two requests', calls.anthropic.length === 2 && r.error?.name === 'UserError'
    && /could not be read/.test(r.error.message) && r.rec.notes.status === 'error' && r.rec.notes.error === r.error.message, j(r.error));
  ok('retry: earlier notes are kept when a new run fails', r.stored?.title === 'Anchored in Hope');

  reset();
  handlers.anthropic = (_e, n) => (n === 1 ? sseReply('{"title":', { stop: 'schema_enforcement_failed' }) : sseReply(sermonAnswer));
  r = await page.evaluate(([p]) => window.T.gen('rec_sermon', {}, p), [sermonParas]);
  ok('retry: schema_enforcement_failed is discarded and asked again', calls.anthropic.length === 2 && !r.error, j(r.error));

  // ---------- 8. errors ----------
  reset();
  handlers.anthropic = () => anthropicError(401, 'authentication_error', 'invalid x-api-key');
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, f), [sermonParas, fast]);
  ok('errors: 401 gives the key message without retrying', calls.anthropic.length === 1 && r.error?.name === 'UserError' && /key was not accepted/.test(r.error.message)
    && !r.error.message.includes(KEY) && r.rec.notes.status === 'error', j(r.error));

  reset();
  handlers.anthropic = (_e, n) => (n <= 2 ? anthropicError(529, 'overloaded_error', 'Overloaded') : sseReply(sermonAnswer));
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, f), [sermonParas, fast]);
  ok('errors: overloaded (529) is retried until it works', calls.anthropic.length === 3 && !r.error && r.rec.notes.status === 'done', `requests ${calls.anthropic.length} ${j(r.error)}`);
  ok('errors: retries keep the same full request', calls.anthropic.every((c) => c.body.output_config?.format && c.body.fallbacks === 'default'));

  reset();
  handlers.anthropic = () => anthropicError(529, 'overloaded_error', 'Overloaded');
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, f), [sermonParas, fast]);
  ok('errors: still overloaded after the retries gives a plain message', calls.anthropic.length === 3 && /busy or not responding/.test(r.error?.message || ''), j(r.error));

  reset();
  handlers.anthropic = () => ({ ...anthropicError(429, 'rate_limit_error', 'Rate limited'), headers: { 'retry-after': '0' } });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, f), [sermonParas, fast]);
  ok('errors: 429 is retried, then explained', calls.anthropic.length === 3 && /limiting how fast/.test(r.error?.message || ''), j(r.error));

  reset();
  handlers.anthropic = () => ({ contentType: 'text/event-stream', body: 'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n' });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, { ...f, tries: 2 }), [sermonParas, fast]);
  ok('errors: an overloaded error inside the stream is retried too', calls.anthropic.length === 2 && /busy or not responding/.test(r.error?.message || ''), j(r.error));

  reset();
  handlers.anthropic = () => sseReply('', { stop: 'refusal' });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, f), [sermonParas, fast]);
  ok('errors: stop_reason refusal gives a plain message and is not retried', calls.anthropic.length === 1 && r.error?.name === 'UserError' && /declined to write notes/.test(r.error.message), j(r.error));

  reset();
  handlers.anthropic = () => sseReply(JSON.stringify(sermonAnswer).slice(0, 300), { stop: 'max_tokens' });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, f), [sermonParas, fast]);
  ok('errors: stop_reason max_tokens gives a plain message and half an answer is never stored', calls.anthropic.length === 1 && /cut off/.test(r.error?.message || '')
    && r.rec.notes.status === 'error' && r.stored?.title === 'Anchored in Hope', j(r.error));

  reset();
  handlers.anthropic = async () => { await new Promise((res) => setTimeout(res, 400)); return sseReply(sermonAnswer); };
  r = await page.evaluate(async ([p]) => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    try { await window.T.notes.generateNotes('rec_sermon', { signal: ac.signal, _test: { paragraphs: p } }); return { name: 'no error' }; }
    catch (e) { return { name: e.name, rec: await window.T.db.getRecording('rec_sermon') }; }
  }, [sermonParas]);
  ok('cancel: AbortError passes through and the earlier status is put back', r.name === 'AbortError' && r.rec.notes.status === 'error', j(r.name));

  // Older or unusual Claude model: the fuller request is turned down with 400, the plain one is sent instead.
  reset();
  handlers.anthropic = (e) => (e.body.output_config ? anthropicError(400, 'invalid_request_error', 'output_config: Extra inputs are not permitted') : sseReply('```json\n' + JSON.stringify(sermonAnswer) + '\n```', { model: 'claude-haiku-5-5' }));
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', { model: 'claude-haiku-5-5' }, p, f), [sermonParas, fast]);
  const [h1, h2] = calls.anthropic;
  ok('claude: Haiku is sent no fallback setting', h1?.body.model === 'claude-haiku-5-5' && !('fallbacks' in h1.body) && !h1.headers['anthropic-beta']);
  ok('claude: a 400 on the fuller request falls back to a plain JSON-in-prompt request', calls.anthropic.length === 2 && !h2?.body.output_config && !r.error
    && r.notes.model === 'claude-haiku-5-5' && r.notes.title === 'Anchored in Hope', j(r.error));

  // If the browser refuses the request that carries the extra beta header, the plain request still gets through.
  reset();
  handlers.anthropic = (e) => (e.headers['anthropic-beta'] ? { abort: true } : sseReply(sermonAnswer, { model: 'claude-sonnet-5-6' }));
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', { model: 'claude-sonnet-5-6' }, p, f), [sermonParas, fast]);
  ok('claude: a blocked fuller request is followed by the plain one', calls.anthropic.length === 2 && calls.anthropic[0].body.fallbacks === 'default'
    && !calls.anthropic[1].headers['anthropic-beta'] && !('fallbacks' in calls.anthropic[1].body) && !r.error && r.notes.model === 'claude-sonnet-5-6', j(r.error));
  reset();
  handlers.anthropic = () => ({ abort: true });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_sermon', {}, p, { ...f, tries: 2 }), [sermonParas, fast]);
  ok('errors: no connection gives a plain message', /No connection to Claude/.test(r.error?.message || '') && r.rec.notes.status === 'error', j(r.error));

  // testNotesKey
  reset();
  handlers.anthropic = () => ({ body: { id: 'claude-opus-5-6', type: 'model', display_name: 'Claude Opus 5.6' } });
  let tk = await page.evaluate(() => window.T.notes.testNotesKey('anthropic').then((x) => x, (e) => ({ error: e.message })));
  ok('testNotesKey: a working key resolves { ok: true } with a free model lookup', tk.ok === true && calls.anthropic[0]?.method === 'GET'
    && calls.anthropic[0].url === 'https://api.anthropic.com/v1/models/claude-opus-5-6' && calls.anthropic[0].headers['x-api-key'] === KEY, j(tk));
  handlers.anthropic = () => anthropicError(401, 'authentication_error', 'invalid x-api-key');
  tk = await page.evaluate(() => window.T.notes.testNotesKey('anthropic').then((x) => x, (e) => ({ error: e.message, name: e.name })));
  ok('testNotesKey: a bad key throws UserError', tk.name === 'UserError' && /key was not accepted/.test(tk.error), j(tk));
  tk = await page.evaluate(() => window.T.notes.testNotesKey('openai').then((x) => x, (e) => ({ error: e.message, name: e.name })));
  ok('testNotesKey: no key saved is explained', tk.name === 'UserError' && /Add your OpenAI key/.test(tk.error), j(tk));

  // ---------- 5. Gemini and OpenAI-compatible ----------
  await page.evaluate(([p]) => window.T.newRec('rec_meeting', 'Quarterly planning', 'meeting', p), [meetingParas]);
  await setKeys({ gemini: 'AIza-test-key', notesBackend: 'gemini' });
  reset();
  handlers.gemini = () => ({ body: { candidates: [{ content: { role: 'model', parts: [{ text: '```json\n' + JSON.stringify(meetingAnswer) + '\n```' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 700 } } });
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', {}, p), [meetingParas]);
  const g = calls.gemini[0] || { headers: {}, body: {}, url: '' };
  ok('gemini: generateContent on the default model, key in the header and not in the URL', calls.gemini.length === 1
    && g.url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:generateContent' && g.headers['x-goog-api-key'] === 'AIza-test-key' && !g.url.includes('key='), g.url);
  ok('gemini: asks for JSON with responseMimeType', g.body.generationConfig?.responseMimeType === 'application/json' && g.body.systemInstruction?.parts?.[0]?.text.includes('This recording is a meeting')
    && g.body.contents?.[0]?.parts?.[0]?.text.includes('[P0001 |'));
  ok('gemini: notes stored, meeting lists kept, sermon null', !r.error && r.notes.backend === 'gemini' && r.notes.model === 'gemini-3.5-flash' && r.notes.sermon === null
    && r.notes.action_items.length === 2 && r.notes.action_items[0].owner === 'Sarah' && r.notes.decisions.length === 1 && r.rec.notes.status === 'done', j(r.error));
  reset();
  handlers.gemini = () => ({ status: 400, body: { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] } } });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_meeting', {}, p, f), [meetingParas, fast]);
  ok('gemini: a wrong key (which Gemini reports as 400) gives the key message', calls.gemini.length === 1 && /Gemini \(Google\) key was not accepted/.test(r.error?.message || ''), j(r.error));

  const chat = (obj) => ({ body: { id: 'chatcmpl-test', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(obj) }, finish_reason: 'stop' }], usage: { prompt_tokens: 700, completion_tokens: 300 } } });
  await setKeys({ openai: 'sk-openai-test', notesBackend: 'openai' });
  reset();
  handlers.openai = () => chat(meetingAnswer);
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', {}, p), [meetingParas]);
  const o = calls.openai[0] || { headers: {}, body: {}, url: '' };
  ok('openai: chat completions with a bearer key, gpt-5.5 and json_object', calls.openai.length === 1 && o.url === 'https://api.openai.com/v1/chat/completions'
    && o.headers.authorization === 'Bearer sk-openai-test' && o.body.model === 'gpt-5.5' && o.body.response_format?.type === 'json_object' && !('temperature' in o.body)
    && o.body.messages?.[0]?.role === 'system' && o.body.messages?.[1]?.role === 'user', j([o.url, o.body.model]));
  ok('openai: notes returned and stored', !r.error && r.notes.backend === 'openai' && r.notes.model === 'gpt-5.5' && r.notes.topics.length === 3 && r.stored.backend === 'openai', j(r.error));
  reset();
  handlers.openai = () => ({ status: 429, body: { error: { message: 'You exceeded your current quota', type: 'insufficient_quota', code: 'insufficient_quota' } } });
  r = await page.evaluate(([p, f]) => window.T.gen('rec_meeting', {}, p, f), [meetingParas, fast]);
  ok('openai: out of credit is explained and not retried', calls.openai.length === 1 && /out of credit/.test(r.error?.message || ''), j(r.error));

  await setKeys({ groq: 'gsk-test', openai: 'sk-openai-test', notesBackend: 'auto' });
  reset();
  handlers.groq = () => chat(meetingAnswer);
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', { backend: 'groq' }, p), [meetingParas]);
  ok('groq: explicit backend uses the Groq endpoint and model', calls.groq.length === 1 && calls.openai.length === 0 && calls.groq[0].url === 'https://api.groq.com/openai/v1/chat/completions'
    && calls.groq[0].body.model === 'llama-3.3-70b-versatile' && calls.groq[0].headers.authorization === 'Bearer gsk-test' && r.notes?.backend === 'groq', j(r.error));

  // Groq in JSON mode fails the request when the model writes JSON it cannot parse. That is an unreadable
  // answer, not a bad request: it gets the one retry the contract asks for.
  const groqJsonFail = (failed) => ({ status: 400, body: { error: { message: "Failed to generate JSON. Please adjust your prompt. See 'failed_generation' for more details.", type: 'invalid_request_error', code: 'json_validate_failed', failed_generation: failed } } });
  reset();
  handlers.groq = (_e, n) => (n === 1 ? groqJsonFail('{"title": "Quarterly planning", "summary": "cut off') : chat(meetingAnswer));
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', { backend: 'groq' }, p), [meetingParas]);
  ok('groq: json_validate_failed is asked for once more and the second answer is used', calls.groq.length === 2 && !r.error && r.notes?.title === meetingAnswer.title
    && (calls.groq[1]?.body.messages.at(-1).content || '').includes('could not be read as JSON'), j(r.error || calls.groq.length));
  reset();
  handlers.groq = () => groqJsonFail('```json\n' + JSON.stringify(meetingAnswer) + '\n```');
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', { backend: 'groq' }, p), [meetingParas]);
  ok('groq: a rejected answer that can be read after all (code fence) is used without a second request', calls.groq.length === 1 && !r.error && r.notes?.title === meetingAnswer.title, j(r.error || calls.groq.length));
  reset();
  handlers.groq = () => groqJsonFail('');
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', { backend: 'groq' }, p), [meetingParas]);
  ok('groq: two such failures end with the "could not be read" message after exactly two requests', calls.groq.length === 2 && /could not be read/.test(r.error?.message || ''), j(r.error));

  // Valid JSON of the wrong shape must not be stored as empty notes.
  reset();
  handlers.groq = () => chat({ notes: meetingAnswer });
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', { backend: 'groq' }, p), [meetingParas]);
  ok('shape: notes wrapped under one key are unwrapped', calls.groq.length === 1 && !r.error && r.notes?.title === meetingAnswer.title && r.notes.key_points.length === meetingAnswer.key_points.length, j(r.error || r.notes?.title));
  reset();
  handlers.groq = () => chat({ error: 'I could not process the transcript', status: 'failed' });
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', { backend: 'groq' }, p), [meetingParas]);
  ok('shape: an answer with no notes in it is retried once, then reported, never stored as empty notes', calls.groq.length === 2 && /could not be read/.test(r.error?.message || '') && r.rec.notes.status === 'error', j([r.error, calls.groq.length, r.rec.notes.status]));
  const shape = await page.evaluate((paras) => {
    const { validate } = window.T;
    const wrapped = validate.validateNotes({ notes: { title: 'Real title', summary: 'Real summary', key_points: [{ text: 'A point', para_ids: ['P0001'] }] } }, paras, { kind: 'meeting' });
    return { title: wrapped.title, summary: wrapped.summary, points: wrapped.key_points.length, none: validate.unwrapNotes({ error: 'x' }), two: validate.unwrapNotes({ a: { title: 'x' }, b: { title: 'y' } }) };
  }, meetingParas);
  ok('shape: validateNotes reads a wrapped answer; unwrapNotes refuses what it cannot place', shape.title === 'Real title' && shape.summary === 'Real summary' && shape.points === 1 && shape.none === null && shape.two === null, j(shape));

  await setKeys({ custom: 'custom-key', notesBackend: 'custom', notesModel: 'my-local-model', customBaseUrl: 'https://llm.example.test/v1/' });
  reset();
  handlers.custom = (e) => (e.body.response_format ? { status: 400, body: { error: { message: 'response_format is not supported' } } } : chat(meetingAnswer));
  r = await page.evaluate(([p]) => window.T.gen('rec_meeting', {}, p), [meetingParas]);
  ok('custom: uses the saved address and model, and copes with a server that has no JSON mode', calls.custom.length === 2 && calls.custom[0].url === 'https://llm.example.test/v1/chat/completions'
    && calls.custom[0].body.model === 'my-local-model' && !calls.custom[1].body.response_format && r.notes?.backend === 'custom' && r.notes?.model === 'my-local-model', j(r.error || calls.custom.map((c) => c.url)));

  // ---------- 6. map-reduce on a 60,000 word transcript ----------
  const WORDS = 'we talked about the plan for the quarter and what each team needs from the others before the next review'.split(' ');
  const longParas = [];
  let clock = T0;
  for (let i = 0; i < 667; i++) {
    const words = [];
    for (let w = 0; w < 90; w++) words.push(WORDS[(i * 7 + w) % WORDS.length]);
    // Every twentieth paragraph follows a one-minute pause: those are where the blocks should be cut.
    clock += i > 0 && i % 20 === 0 ? 60000 : 1000;
    longParas.push({ id: 'P' + String(i + 1).padStart(4, '0'), startWall: clock, endWall: clock + 35000, text: `Paragraph ${i + 1}. ${words.join(' ')}.`, speaker: i % 2 ? 'Speaker 2' : 'Speaker 1' });
    clock += 35000;
  }
  const totalWords = longParas.reduce((n, p) => n + p.text.split(/\s+/).length, 0);
  await page.evaluate(([p]) => window.T.newRec('rec_long', 'All-day planning', 'meeting', p.slice(0, 3)), [longParas]);
  await setKeys({ anthropic: KEY });
  reset();
  let inFlight = 0, maxInFlight = 0;
  const mapCalls = [], reduceCalls = [];
  handlers.anthropic = async (e) => {
    const user = e.body.messages[0].content;
    inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((res) => setTimeout(res, 120));
    inFlight--;
    if (user.includes('<part_notes>')) {
      reduceCalls.push(user);
      return sseReply({ title: 'All-day planning session', summary: 'A long planning day.', topics: [], key_points: [{ text: 'The teams agreed what they need from each other.', para_ids: ['P0001', 'P0400', 'P9999'] }], decisions: [], action_items: [], sermon: null });
    }
    const ids = [...user.matchAll(/^\[(P\d+) \|/gm)].map((m) => m[1]);
    mapCalls.push({ ids, user });
    const third = Math.floor(ids.length / 3);
    // Deliberately untidy: the first topic starts late, there is a gap, and the last topic stops early.
    return sseReply({
      title: `Part starting ${ids[0]}`, summary: 'Part summary.',
      topics: [
        { title: `Plan from ${ids[0]}`, start_para: ids[2], end_para: ids[third - 5] },
        { title: `Needs from ${ids[third]}`, start_para: ids[third], end_para: ids[2 * third] },
        { title: `Review from ${ids[2 * third + 1]}`, start_para: ids[2 * third + 1], end_para: ids[ids.length - 4] },
      ],
      key_points: [{ text: `Point from ${ids[0]}`, para_ids: [ids[0]] }],
      decisions: [{ text: `Decision near ${ids[third]}`, para_ids: [ids[third]] }],
      action_items: [], sermon: null,
    });
  };
  r = await page.evaluate(([p]) => window.T.gen('rec_long', {}, p), [longParas]);
  ok(`map-reduce: ${totalWords} words go out as several map requests`, totalWords >= 60000 && mapCalls.length === 7, `map requests: ${mapCalls.length}`);
  ok('map-reduce: exactly one reduce request, sent after the maps', reduceCalls.length === 1 && calls.anthropic.at(-1).body.messages[0].content.includes('<part_notes>'));
  ok('map-reduce: at most three requests at a time, and really in parallel', maxInFlight === 3, `max in flight ${maxInFlight}`);
  const sentIds = mapCalls.flatMap((m) => m.ids).sort();
  ok('map-reduce: every paragraph is sent exactly once', sentIds.length === 667 && j(sentIds) === j(longParas.map((p) => p.id)));
  const sizes = mapCalls.map((m) => m.ids.length * 92);
  ok('map-reduce: blocks are about 9,000 words', sizes.every((s) => s > 6500 && s < 11500), j(sizes));
  ok('map-reduce: blocks are cut at the long pauses', mapCalls.every((m) => (Number(m.ids[0].slice(1)) - 1) % 20 === 0), j(mapCalls.map((m) => m.ids[0])));
  ok('map-reduce: each part is told its place', mapCalls.every((m) => /part \d of 7 of one long recording/.test(m.user)));
  ok('map-reduce: the reduce request carries part notes, not the transcript', !reduceCalls[0]?.includes('[P0001 |') && reduceCalls[0]?.includes('"part":7') && reduceCalls[0]?.includes('Decision near'));
  const cover = await page.evaluate(([topics, ids]) => window.T.validate.topicsCoverAll(topics, ids), [r.notes?.topics || [], longParas.map((p) => p.id)]);
  ok('map-reduce: topics cover every paragraph in order with no gaps', !r.error && cover && r.notes.topics.length === 21 && r.notes.topics[0].start_para === 'P0001' && r.notes.topics.at(-1).end_para === 'P0667', j(r.error || r.notes?.topics?.length));
  ok('map-reduce: overall title and summary come from the reduce step', r.notes?.title === 'All-day planning session' && r.notes?.summary === 'A long planning day.' && j(r.notes.key_points[0].para_ids) === j(['P0001', 'P0400']));
  ok('map-reduce: a list the reduce step left empty is filled from the parts', r.notes?.decisions.length === 7);
  ok('map-reduce: progress counts blocks then the combining step', r.progress.some((p) => p.phase === 'notes' && p.total === 8 && p.done === 3) && r.progress.some((p) => p.phase === 'combining')
    && r.progress.at(-1).fraction === 1 && r.progress.every((p, i) => i === 0 || p.fraction >= r.progress[i - 1].fraction), j(r.progress.map((p) => [p.phase, p.done])));
  ok('map-reduce: stored and marked done', r.stored?.topics.length === 21 && r.rec.notes.status === 'done');

  // ---------- 7. basicNotes: no AI, no network ----------
  await setKeys({ anthropic: KEY });       // a key is present, and basic must still not use it
  reset();
  handlers.anthropic = () => sseReply(sermonAnswer);
  const b = await page.evaluate(async ([p]) => {
    const notes = await window.T.notes.basicNotes('rec_sermon', 'sermon', { _test: { paragraphs: p } });
    const again = await window.T.notes.basicNotes('rec_sermon', 'sermon', { _test: { paragraphs: p } });
    const meeting = await window.T.notes.basicNotes('rec_sermon', 'meeting', { _test: { paragraphs: p } });
    return { notes, same: JSON.stringify(notes) === JSON.stringify(again), meeting, cover: window.T.validate.topicsCoverAll(notes.topics, p.map((x) => x.id)) };
  }, [sermonParas]);
  ok('basic: scripture references found in the sermon text', j(b.notes.sermon.scripture_refs) === j([{ ref: 'Hebrews 6:19', para_id: 'P0001' }, { ref: 'Romans 15:13', para_id: 'P0002' }]), j(b.notes.sermon));
  ok('basic: topics are sections titled by clock time', b.notes.topics.length === 3 && b.notes.topics.every((t) => /^\d{1,2}:\d{2}\s?[AP]M to \d{1,2}:\d{2}\s?[AP]M$/.test(t.title))
    && /^10:30\s?AM to 10:39\s?AM$/.test(b.notes.topics[0].title) && /^10:50\s?AM to 10:51\s?AM$/.test(b.notes.topics[2].title), j(b.notes.topics));
  ok('basic: a new section after ten minutes and after a long gap, covering every paragraph', b.cover && j(b.notes.topics.map((t) => [t.start_para, t.end_para])) === j([['P0001', 'P0002'], ['P0003', 'P0003'], ['P0004', 'P0004']]));
  ok('basic: shape is StructuredNotes with no AI content', b.notes.generated_by === 'basic' && b.notes.backend === 'basic' && b.notes.model === null && b.notes.summary === ''
    && b.notes.title === 'Sunday service' && b.notes.key_points.length === 0 && b.notes.decisions.length === 0 && b.notes.action_items.length === 0
    && b.notes.sermon.main_points.length === 0 && b.notes.sermon.quotes.length === 0, j(b.notes));
  ok('basic: the same input gives the same notes, and a meeting has no sermon section', b.same && b.meeting.sermon === null);
  r = await page.evaluate(([p]) => window.T.gen('rec_sermon', { backend: 'basic' }, p), [sermonParas]);
  ok('basic: generateNotes with backend basic stores the notes and marks the recording', !r.error && r.stored.generated_by === 'basic' && r.rec.notes.status === 'done' && r.rec.notes.backend === 'basic' && r.rec.notes.model === null, j(r.error));
  await setKeys({});
  r = await page.evaluate(([p]) => window.T.gen('rec_sermon', {}, p), [sermonParas]);
  ok('basic: with no key saved, generateNotes returns basic notes', !r.error && r.notes.generated_by === 'basic' && r.notes.sermon.scripture_refs.length === 2, j(r.error));
  ok('basic: no network request at all', external.length === 0 && calls.anthropic.length === 0, j(external));
  // ---------- 7b. sermons: the preacher only ----------
  // A sermon recorded from the pews carries the neighbours as well. With the setting on, those paragraphs are
  // kept out of what the notes AI is shown, while the transcript itself is untouched.
  const pewParas = [
    { id: 'P0001', startWall: sermonParas[0].startWall, endWall: sermonParas[0].endWall, text: 'Our hope is an anchor for the soul.', speaker: 'Speaker 1', aside: false },
    { id: 'P0002', startWall: sermonParas[0].endWall + 1000, endWall: sermonParas[0].endWall + 3000, text: 'Did you remember to park on the other road?', speaker: 'Speaker 2', aside: true },
    { id: 'P0003', startWall: sermonParas[0].endWall + 5000, endWall: sermonParas[0].endWall + 9000, text: 'Storms do not prove the anchor has failed.', speaker: 'Speaker 1', aside: false },
  ];
  const sentToAi = () => JSON.stringify(calls.anthropic.map((c) => c.body));
  await setKeys({ anthropic: KEY });
  handlers.anthropic = () => sseReply(sermonAnswer);

  await setSetting('mainVoiceOnly', true);
  reset();
  await page.evaluate(([p]) => window.T.gen('rec_sermon', { kind: 'sermon' }, p), [pewParas]);
  let shown = sentToAi();
  ok('preacher only: the neighbour\'s remark never reaches the notes AI',
    !/park on the other road/.test(shown) && /anchor for the soul/.test(shown) && /Storms do not prove/.test(shown), shown.slice(0, 400));

  reset();
  await page.evaluate(([p]) => window.T.gen('rec_sermon', { kind: 'meeting' }, p), [pewParas]);
  ok('preacher only: a meeting is left alone, because everyone in a meeting is meant to be heard',
    /park on the other road/.test(sentToAi()), sentToAi().slice(0, 400));

  await setSetting('mainVoiceOnly', false);
  reset();
  await page.evaluate(([p]) => window.T.gen('rec_sermon', { kind: 'sermon' }, p), [pewParas]);
  ok('preacher only: with the setting off, nothing is left out', /park on the other road/.test(sentToAi()), sentToAi().slice(0, 400));

  // Everything marked as an aside would leave nothing to write notes from, so the whole transcript is used.
  await setSetting('mainVoiceOnly', true);
  reset();
  await page.evaluate(([p]) => window.T.gen('rec_sermon', { kind: 'sermon' }, p.map((x) => ({ ...x, aside: true }))), [pewParas]);
  ok('preacher only: when every voice looks like an aside, the transcript is used whole rather than dropped',
    /anchor for the soul/.test(sentToAi()) && /park on the other road/.test(sentToAi()), sentToAi().slice(0, 400));
  await setSetting('mainVoiceOnly', false);

  r = await page.evaluate(() => window.T.gen('rec_sermon', {}, []));
  ok('no transcript: a plain message instead of empty notes', r.error?.name === 'UserError' && /no transcript/.test(r.error.message), j(r.error));

  ok('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
} catch (err) {
  failed++;
  console.log(`FAIL - spec crashed :: ${err?.stack || err}`);
} finally {
  await browser.close();
  server.close();
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall notes checks passed');
process.exit(failed ? 1 : 0);
