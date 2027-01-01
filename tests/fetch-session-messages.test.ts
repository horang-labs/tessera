import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchSessionMessages } from '@/lib/chat/fetch-session-messages';

function stall(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted'))));
}

test('a stalled request is retried instead of loading forever', async (t) => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls += 1;
    return calls === 1 ? stall(init.signal!) : Response.json({ messages: [1] });
  });
  const { result } = await fetchSessionMessages('s', new URLSearchParams(), 20);
  assert.deepEqual(result, { messages: [1] });
  assert.equal(calls, 2);
});

test('a connection that stays dead rejects so the view can report it', async (t) => {
  t.mock.method(globalThis, 'fetch', (_url: string, init: RequestInit) => stall(init.signal!));
  await assert.rejects(fetchSessionMessages('s', new URLSearchParams(), 20));
});
