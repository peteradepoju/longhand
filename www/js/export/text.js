// Markdown and plain-text writers. Both take a DocModel and return a string.

// Characters that would turn ordinary speech into Markdown formatting by accident.
const mdEscape = (s) => String(s)
  .replace(/([\\`*_[\]<])/g, '\\$1')
  // A line that happens to start like a heading, quote or list item.
  .replace(/^(\s*)([#>+-])(\s)/, '$1\\$2$3')
  .replace(/^(\s*\d+)([.)])(\s)/, '$1\\$2$3');

const paraPrefix = (b, bold) => {
  const parts = [];
  if (b.time) parts.push(bold ? `**${b.time}**` : `[${b.time}]`);
  if (b.speaker) parts.push(bold ? `**${mdEscape(b.speaker)}:**` : `${b.speaker}:`);
  return parts.length ? parts.join(' ') + ' ' : '';
};

export function toMarkdown(model) {
  const out = [`# ${mdEscape(model.title)}`, ''];
  if (model.meta.length) out.push(`*${model.meta.map(mdEscape).join(' · ')}*`, '');
  for (const b of model.blocks) {
    switch (b.type) {
      case 'h1': out.push(`# ${mdEscape(b.text)}`, ''); break;
      case 'h2': out.push(`## ${mdEscape(b.text)}`, ''); break;
      case 'h3': out.push(`### ${mdEscape(b.text)}`, ''); break;
      case 'p': out.push(paraPrefix(b, true) + mdEscape(b.text), ''); break;
      case 'ul': out.push(...b.items.map((t) => `- ${mdEscape(t)}`), ''); break;
      case 'ol': out.push(...b.items.map((t, i) => `${i + 1}. ${mdEscape(t)}`), ''); break;
      case 'gap': out.push(`> *${mdEscape(b.text)}*`, ''); break;
      default: break;
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}

export function toText(model) {
  const rule = (text, ch) => ch.repeat(Math.min(Math.max(text.length, 3), 72));
  const out = [model.title, rule(model.title, '='), ''];
  if (model.meta.length) out.push(model.meta.join(' | '), '');
  for (const b of model.blocks) {
    switch (b.type) {
      case 'h1': out.push('', b.text, rule(b.text, '='), ''); break;
      case 'h2': out.push('', b.text.toUpperCase(), rule(b.text, '-'), ''); break;
      case 'h3': out.push('', `-- ${b.text} --`, ''); break;
      case 'p': out.push(paraPrefix(b, false) + b.text, ''); break;
      case 'ul': out.push(...b.items.map((t) => `  - ${t}`), ''); break;
      case 'ol': out.push(...b.items.map((t, i) => `  ${i + 1}. ${t}`), ''); break;
      case 'gap': out.push(`[${b.text}]`, ''); break;
      default: break;
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n';
}
