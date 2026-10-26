/**
 * Renders operator-written legal text. Format: "## Heading" lines and blank-line separated paragraphs.
 * Everything is rendered as React text, so markup typed into the editor is shown literally and never executed.
 */
export function parseLegal(body) {
  const blocks = [];
  let para = [];
  const flush = () => { if (para.length) blocks.push({ type: 'p', text: para.join('\n') }); para = []; };
  for (const raw of String(body ?? '').split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (/^##\s+/.test(line)) { flush(); blocks.push({ type: 'h2', text: line.replace(/^##\s+/, '') }); } else if (!line.trim()) flush();
    else para.push(line);
  }
  flush();
  return blocks;
}

export function LegalText({ body }) {
  return parseLegal(body).map((b, i) => (b.type === 'h2'
    ? <h2 key={i}>{b.text}</h2>
    : <p key={i} style={{ whiteSpace: 'pre-line' }}>{b.text}</p>));
}
