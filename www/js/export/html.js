// HTML writer for "Copy formatted". The result is pasted into Word, Google Docs, Notion or an email, so it
// is plain semantic HTML with no classes or styles: the destination applies its own look.
// This string only ever goes to the clipboard, never into this app's DOM, and every value is escaped.
import { escapeHtml } from '../core/util.js';

export function toHtml(model) {
  const e = escapeHtml;
  const out = [`<h1>${e(model.title)}</h1>`];
  if (model.meta.length) out.push(`<p><em>${e(model.meta.join(' · '))}</em></p>`);
  for (const b of model.blocks) {
    switch (b.type) {
      case 'h1': case 'h2': case 'h3': out.push(`<${b.type}>${e(b.text)}</${b.type}>`); break;
      case 'p': {
        const lead = (b.time ? `<strong>${e(b.time)}</strong> ` : '') + (b.speaker ? `<strong>${e(b.speaker)}:</strong> ` : '');
        out.push(`<p>${lead}${e(b.text)}</p>`);
        break;
      }
      case 'ul': case 'ol': out.push(`<${b.type}>${b.items.map((t) => `<li>${e(t)}</li>`).join('')}</${b.type}>`); break;
      case 'gap': out.push(`<p><em>${e(b.text)}</em></p>`); break;
      default: break;
    }
  }
  return out.join('\n');
}
