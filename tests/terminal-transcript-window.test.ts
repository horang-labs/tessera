import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createClaudeTranscriptDecoderState,
  decodeClaudeTranscriptLine,
  readClaudeTranscriptImage,
} from '@/lib/cli/providers/claude-code/transcript-decoder';
import { MAX_PAGE_MESSAGES, TerminalTranscriptWindow } from '@/lib/session/terminal-transcript-window';

const directory = mkdtempSync(path.join(tmpdir(), 'tessera-transcript-window-'));
const timestamp = '2027-01-01T00:00:00.000Z';
let fileCount = 0;

const user = (text: string) => ({ type: 'user', uuid: `u-${text}`, timestamp, message: { content: text } });
const thinking = (text: string) => ({
  type: 'assistant', timestamp, message: { content: [{ type: 'thinking', thinking: text }] },
});
const call = (id: string, file = '/a.ts') => ({
  type: 'assistant', timestamp,
  message: { content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: file } }] },
});
const result = (id: string, toolUseResult?: unknown) => ({
  type: 'user', timestamp,
  message: { content: [{ type: 'tool_result', tool_use_id: id, content: `out ${id}` }] },
  ...(toolUseResult ? { toolUseResult } : {}),
});
const serialize = (records: unknown[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('');

function open(records: unknown[], initialBytes?: number) {
  const filePath = path.join(directory, `${fileCount += 1}.jsonl`);
  writeFileSync(filePath, serialize(records));
  let decoded = 0;
  const window = new TerminalTranscriptWindow(filePath, 'session', () => {
    const state = createClaudeTranscriptDecoderState('session');
    return {
      decode: (line) => { decoded += 1; return decodeClaudeTranscriptLine(line, state); },
      readImage: readClaudeTranscriptImage,
    };
  }, initialBytes);
  return { filePath, window, decodedLines: () => decoded };
}

test('a single long agent turn is split into bounded pages that join without gaps', async () => {
  const records: unknown[] = [user('start')];
  for (let i = 0; i < 900; i += 1) records.push(thinking(`t${i}`), call(`c${i}`), result(`c${i}`));
  const { window } = open(records, 20_000);

  const pages = [await window.readPage({ limit: 25 })];
  assert.ok(pages[0].messages.length <= MAX_PAGE_MESSAGES);
  while (pages[0].hasMore) {
    pages.unshift(await window.readPage({ limit: 100, beforeBytes: pages[0].nextBeforeBytes }));
  }
  const messages = pages.flatMap((page) => page.messages);
  assert.equal(messages.length, 1 + 900 * 2);
  assert.equal(new Set(messages.map((message) => message.id)).size, messages.length);
  assert.ok(messages.every((message) => message.type !== 'tool_call'
    || (message.status === 'completed' && message.toolName === 'Read')));
});

test('opening a long transcript decodes only its end, and growth decodes only the addition', async () => {
  const records = Array.from({ length: 5_000 }, (_, i) => user(`m${i}`));
  const { window, filePath, decodedLines } = open(records, 20_000);

  const first = await window.readPage({ limit: 25 });
  assert.equal(first.messages.length, 25);
  const opened = decodedLines();
  assert.ok(opened < 500, `decoded ${opened} lines`);

  // A line the CLI is still writing must wait until it is complete.
  const added = serialize([user('새 메시지')]);
  const split = Buffer.byteLength(added) - 10;
  appendFileSync(filePath, Buffer.from(added).subarray(0, split));
  assert.equal((await window.readPage({ limit: 25 })).messages.at(-1)?.id, 'u-m4999');
  appendFileSync(filePath, Buffer.from(added).subarray(split));

  const refreshed = await window.readPage({ fromBytes: first.nextBeforeBytes });
  assert.deepEqual(
    refreshed.messages.map((message) => message.id),
    [...first.messages.map((message) => message.id), 'u-새 메시지'],
  );
  assert.equal(decodedLines(), opened + 1);
});

test('a result written later completes the call already on screen', async () => {
  const { window, filePath } = open([user('go'), call('c1')]);
  assert.equal((await window.readPage()).messages[1].type, 'tool_call');
  appendFileSync(filePath, serialize([result('c1')]));
  const { messages } = await window.readPage();
  assert.equal(messages.length, 2);
  assert.equal((messages[1] as { status?: string }).status, 'completed');
});

test('a rewritten transcript replaces the old conversation', async () => {
  const { window, filePath } = open([user('old'), user('older')]);
  await window.readPage();
  writeFileSync(filePath, serialize([user('new'), user('conversation'), user('longer')]));
  assert.deepEqual(
    (await window.readPage()).messages.map((message) => message.id),
    ['u-new', 'u-conversation', 'u-longer'],
  );
});

test('image bytes stay out of the page and are read back from the transcript', async () => {
  const base64 = Buffer.from('image bytes').toString('base64');
  const image = { type: 'image', file: { base64, type: 'image/jpeg', originalSize: 11 } };
  const { window } = open([
    user('look'), call('img', '/shot.jpg'), result('img', image),
    ...Array.from({ length: 500 }, (_, i) => user(`m${i}`)),
  ], 5_000);

  // Also reachable when the call sits before the window.
  await window.readPage({ limit: 5 });
  assert.deepEqual(await window.readImage('img'), { base64, mimeType: 'image/jpeg' });
  assert.equal((await window.findToolParams('img'))?.file_path, '/shot.jpg');
  const page = JSON.stringify(await window.readPage({ fromBytes: 0 }));
  assert.ok(page.includes('tool-image?toolUseId=img'));
  assert.ok(!page.includes(base64));
});
