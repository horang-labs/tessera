const MAX_CHUNK_CHARS = 3_500;

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function formatInline(line: string): string {
  const kept: string[] = [];
  const keep = (html: string) => `\uE000${kept.push(html) - 1}\uE001`;
  const text = line
    .replace(/`([^`\n]+)`/g, (_match, code: string) => keep(`<code>${escapeHtml(code)}</code>`))
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_match, label: string, url: string) => (
      keep(`<a href="${escapeHtml(url).replace(/"/g, '&quot;')}">${escapeHtml(label)}</a>`)
    ))
    .replace(/https?:\/\/[^\s<>]+/g, (url) => keep(escapeHtml(url)));
  return escapeHtml(text)
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '<b>$1</b>')
    .replace(/(^|[\s(])\*(?=\S)([^*\n]+)(?<=\S)\*(?=$|[\s).,!?:;])/g, '$1<i>$2</i>')
    .replace(/\uE000(\d+)\uE001/g, (_match, index: string) => kept[Number(index)] ?? '');
}

/** The subset of Markdown the Master writes, in the tags Telegram accepts. */
export function markdownToTelegramHtml(markdown: string): string {
  const output: string[] = [];
  let code: string[] | null = null;
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) {
      if (code) {
        output.push(`<pre>${escapeHtml(code.join('\n'))}</pre>`);
        code = null;
      } else code = [];
    } else if (code) code.push(line);
    else {
      const heading = /^#{1,6}\s+(.+)$/.exec(line);
      const bullet = /^(\s*)[-*+]\s+(.+)$/.exec(line);
      output.push(heading
        ? `<b>${formatInline(heading[1]!).replace(/<\/?b>/g, '')}</b>`
        : bullet ? `${bullet[1]}• ${formatInline(bullet[2]!)}` : formatInline(line));
    }
  }
  if (code) output.push(`<pre>${escapeHtml(code.join('\n'))}</pre>`);
  return output.join('\n').trim();
}

/** For other people's text: no markup is read from it. */
export function splitPlainText(text: string): string[] {
  return splitForTelegram(text.replaceAll('```', "'''"));
}

/** Split before formatting, at the widest break that fits, keeping code fences closed. */
export function splitForTelegram(markdown: string, limit = MAX_CHUNK_CHARS): string[] {
  const chunks: string[] = [];
  let rest = markdown.trim();
  let inFence = false;
  while (rest) {
    let chunk = rest;
    if (rest.length > limit) {
      const head = rest.slice(0, limit);
      const cut = ['\n\n', '\n', ' ']
        .map((mark) => head.lastIndexOf(mark))
        .find((index) => index > limit / 2) ?? limit;
      chunk = rest.slice(0, cut);
    }
    rest = rest.slice(chunk.length).replace(/^\n+/, '');
    const opened = inFence;
    if ((chunk.match(/^\s*```/gm)?.length ?? 0) % 2 === 1) inFence = !inFence;
    chunks.push(`${opened ? '```\n' : ''}${chunk.trimEnd()}${inFence ? '\n```' : ''}`);
  }
  return chunks;
}
