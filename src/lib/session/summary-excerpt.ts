import { open } from 'node:fs/promises';

// Most history bytes are tools and progress events. On a large gap sample the
// beginning and end instead of decoding an entire rollout on the request path.
const WINDOW = 128 * 1024;

export async function readSummaryExcerpt(file: string, offset: number, end: number) {
  const handle = await open(file, 'r');
  try {
    const start = offset <= end ? offset : 0;
    async function read(from: number, length: number, skipPartial: boolean) {
      const buffer = Buffer.alloc(length);
      const { bytesRead } = await handle.read(buffer, 0, length, from);
      const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
      if (skipPartial) lines.shift();
      const messages: string[] = [];
      for (const line of lines) {
        if (!line.includes('user_message') && !line.includes('assistant_message')) continue;
        try {
          const event = JSON.parse(line);
          if (!['user_message', 'assistant_message'].includes(event.type)) continue;
          const content = Array.isArray(event.content)
            ? event.content.filter((b: { type: string }) => b?.type === 'text').map((b: { text: string }) => b.text).join(' ')
            : event.content;
          if (typeof content !== 'string' || !content.trim()) continue;
          const excerpt = content.length > 900 ? content.slice(0, 400) + ' … ' + content.slice(-500) : content;
          messages.push(event.type + ': ' + excerpt);
        } catch { /* Boundary may cut through a large tool event. */ }
      }
      return messages;
    }
    const sampled = end - start > WINDOW * 2;
    const messages = sampled
      ? [...await read(start, WINDOW, false), ...await read(end - WINDOW, WINDOW, true)]
      : await read(start, end - start, false);
    return { messages: messages.length > 9 ? [messages[0], ...messages.slice(-8)] : messages,
      sampled: sampled || messages.length > 9 };
  } finally {
    await handle.close();
  }
}
