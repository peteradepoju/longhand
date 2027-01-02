// The Notes and Transcript tabs of a recording. Both are drawn from the same document model the exports
// use, so what is on screen is what ends up in Word, PDF and Google Docs.
import { buildDocModel } from '../export/index.js';
import { getParagraphs } from '../stt/index.js';
import { h, clear, append } from './dom.js';

// A 20 hour day is a few thousand paragraphs. Drawing them all at once would freeze a phone, so the
// transcript is drawn a page at a time.
const PAGE = 200;

/**
 * Loads everything once and returns { notes: blocks[], transcript: blocks[] }.
 * Transcript paragraphs carry startWall so a tap on the time can play the audio from there.
 */
export async function loadDocument(recId) {
  const [model, paragraphs] = await Promise.all([
    buildDocModel(recId, { timestamps: true }),
    getParagraphs(recId).catch(() => []),
  ]);
  const cut = model.blocks.findIndex((b) => b.type === 'h2' && b.text === 'Transcript');
  const notes = cut === -1 ? model.blocks : model.blocks.slice(0, cut);
  const transcript = cut === -1 ? [] : model.blocks.slice(cut + 1);
  // The model prints one 'p' block per paragraph, in order, so the two lists line up one to one.
  let i = 0;
  for (const b of transcript) if (b.type === 'p') b.startWall = paragraphs[i++]?.startWall ?? null;
  // The document's title is only worth showing above the notes when it is the one the notes AI wrote; the
  // recording's own name is already at the top of the screen.
  return { notes, transcript, paragraphCount: i, title: model.title };
}

function blockEl(b, onTime) {
  switch (b.type) {
    case 'h2': return h('h2', { class: 'doc-h2', text: b.text });
    case 'h3': return h('h3', { class: 'doc-h3', text: b.text });
    case 'ul': return h('ul', { class: 'doc-list' }, b.items.map((t) => h('li', { text: t })));
    case 'ol': return h('ol', { class: 'doc-list' }, b.items.map((t) => h('li', { text: t })));
    case 'gap': return h('p', { class: 'doc-gap', text: b.text });
    default: {
      const time = b.time && onTime && b.startWall
        ? h('button', { type: 'button', class: 'para-time', 'aria-label': `Play from ${b.time}`, onclick: () => onTime(b.startWall), text: b.time })
        : b.time ? h('span', { class: 'para-time', text: b.time }) : null;
      const base = time ? 'para' : 'doc-p';
      return h('p', { class: b.aside ? `${base} aside` : base }, time,
        h('span', { class: 'para-text' }, b.speaker ? h('strong', { class: 'speaker', text: `${b.speaker}: ` }) : null, b.text));
    }
  }
}

export function renderNotes(host, blocks, emptyText, title = '') {
  clear(host);
  if (!blocks.length) { host.appendChild(h('p', { class: 'empty-note', text: emptyText })); return; }
  if (title) host.appendChild(h('p', { class: 'doc-title', id: 'notes-title-line', text: title }));
  append(host, blocks.map((b) => blockEl(b, null)));
}

/** Draws the transcript a page at a time. onTime(wallMs) is called when a paragraph's time is pressed. */
export function renderTranscript(host, blocks, { onTime, emptyText, shown = PAGE } = {}) {
  clear(host);
  if (!blocks.length) { host.appendChild(h('p', { class: 'empty-note', text: emptyText })); return { shown: 0 }; }
  const list = h('div', { class: 'transcript', id: 'transcript' });
  const state = { shown: 0 };
  const more = h('button', { type: 'button', class: 'btn show-more', id: 'show-more' });

  const draw = (upTo) => {
    const end = Math.min(blocks.length, upTo);
    const frag = document.createDocumentFragment();
    for (let i = state.shown; i < end; i++) frag.appendChild(blockEl(blocks[i], onTime));
    list.appendChild(frag);
    state.shown = end;
    const left = blocks.length - end;
    more.hidden = left <= 0;
    more.textContent = `Show more (${left.toLocaleString()} ${left === 1 ? 'paragraph' : 'paragraphs'} to go)`;
  };
  more.addEventListener('click', () => draw(state.shown + PAGE));
  // When the transcript is redrawn because new parts arrived, keep as much on screen as before.
  draw(Math.max(PAGE, shown));
  append(host, [list, more]);
  return state;
}
