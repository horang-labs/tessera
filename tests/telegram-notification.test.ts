import assert from 'node:assert/strict';
import { mkdtempSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'tessera-telegram-'));
process.env.TESSERA_DATA_DIR = dataDir;
const realFetch = globalThis.fetch;
const TOKEN = `123456789:${'a'.repeat(35)}`;

test.after(async () => {
  globalThis.fetch = realFetch;
  await rm(dataDir, { recursive: true, force: true });
});

function stubTelegram(results: Record<string, unknown>) {
  const calls: Array<{ method: string; body: Record<string, unknown> }> = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const method = String(url).split('/').at(-1)!;
    calls.push({ method, body: JSON.parse(String(init.body)) });
    if (!(method in results)) return Response.json({ ok: false }, { status: 401 });
    return Response.json({ ok: true, result: results[method] });
  }) as typeof fetch;
  return calls;
}

test('connecting pairs the latest private chat and never exposes the token', async () => {
  const telegram = await import('../src/lib/notifications/telegram');
  await assert.rejects(telegram.sendTelegramNotification('u', 'x'), { code: 'not_connected' });
  await assert.rejects(telegram.connectTelegram('u', 'nonsense'), { code: 'invalid_token' });

  stubTelegram({ getMe: { username: 'my_bot' }, getUpdates: [] });
  await assert.rejects(telegram.connectTelegram('u', TOKEN), { code: 'start_required', botUsername: 'my_bot' });
  assert.deepEqual(await telegram.getTelegramStatus('u'), { connected: false });

  const calls = stubTelegram({
    getMe: { username: 'my_bot' },
    getUpdates: [
      { message: { chat: { id: 7, type: 'private', first_name: 'Me' } } },
      { message: { chat: { id: -9, type: 'group' } } },
    ],
    sendMessage: {},
  });
  const status = await telegram.connectTelegram('u', ` ${TOKEN} `);
  assert.deepEqual(status, { connected: true, botUsername: 'my_bot', chatName: 'Me' });
  await telegram.sendTelegramNotification('u', 'done');
  assert.equal(calls.at(-1)?.body.chat_id, 7);
  assert.equal(calls.at(-1)?.body.text, 'done');
  if (process.platform !== 'win32') {
    assert.equal(statSync(path.join(dataDir, 'notifications', 'telegram-u.json')).mode & 0o777, 0o600);
  }

  globalThis.fetch = (async () => { throw new Error(`failed ${TOKEN}`); }) as typeof fetch;
  await assert.rejects(telegram.sendTelegramNotification('u', 'x'), (error: Error) => (
    !JSON.stringify([error.message, String(error.cause)]).includes(TOKEN)
  ));

  await telegram.disconnectTelegram('u');
  assert.deepEqual(await telegram.getTelegramStatus('u'), { connected: false });
});

test('a Session notification leads with the message and links to the Session', async () => {
  const { formatSessionNotification } = await import('../src/lib/control/session-notifier');
  const input = { sessionId: 'a b', title: 'Title', message: 'Done' };
  assert.equal(
    formatSessionNotification({ ...input, advertisedAddress: 'http://100.64.0.1:32123' }),
    'Done\n\nTitle\nhttp://100.64.0.1:32123/chat?session=a+b',
  );
  assert.equal(formatSessionNotification({ ...input, advertisedAddress: null }), 'Done\n\nTitle');
});
