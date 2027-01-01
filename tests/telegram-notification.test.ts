import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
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

test('a bot is kept privately, and an older connection file is still read', async () => {
  const telegram = await import('../src/lib/notifications/telegram');
  await assert.rejects(telegram.connectTelegram('u', 'nonsense'), { code: 'invalid_token' });
  stubTelegram({ getMe: { username: 'my_bot' } });
  await telegram.connectTelegram('u', ` ${TOKEN} `);
  const file = path.join(dataDir, 'notifications', 'telegram-u.json');
  assert.deepEqual(await telegram.readTelegramConnection('u'), { botToken: TOKEN, botUsername: 'my_bot' });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);

  writeFileSync(file, JSON.stringify({ botToken: TOKEN, botUsername: 'old_bot', chatId: 7, chatName: 'Me' }));
  assert.equal((await telegram.readTelegramConnection('u'))?.botUsername, 'old_bot');

  globalThis.fetch = (async () => { throw new Error(`failed ${TOKEN}`); }) as typeof fetch;
  await assert.rejects(telegram.callTelegram(TOKEN, 'getMe'), (error: Error) => (
    !JSON.stringify([error.message, String(error.cause)]).includes(TOKEN)
  ));
  await telegram.disconnectTelegram('u');
  assert.equal(await telegram.readTelegramConnection('u'), null);
});

test('a message from a Session links to it when Tessera has an address', async () => {
  const { buildSessionLink } = await import('../src/lib/control/session-notifier');
  assert.equal(buildSessionLink('a b', 'http://100.64.0.1:32123'), 'http://100.64.0.1:32123/chat?session=a+b');
  assert.equal(buildSessionLink('a b', null), undefined);
});
