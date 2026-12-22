import fs from 'node:fs/promises';
import path from 'node:path';
import { getTesseraDataPath } from '../tessera-data-dir';

const TELEGRAM_API = 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_PATTERN = /^\d{5,20}:[A-Za-z0-9_-]{30,100}$/;
export const MAX_NOTIFICATION_LENGTH = 300;

/** Held only in a server-side file: UserSettings is sent to every client. */
interface TelegramConnection {
  botToken: string;
  botUsername: string;
  chatId: number;
  chatName: string;
}

export interface TelegramConnectionStatus {
  connected: boolean;
  botUsername?: string;
  chatName?: string;
}

export type TelegramErrorCode =
  | 'invalid_token'
  | 'start_required'
  | 'not_connected'
  | 'delivery_failed';

/** Messages never contain the bot token, so they are safe to log and return. */
export class TelegramError extends Error {
  constructor(
    readonly code: TelegramErrorCode,
    message: string,
    readonly botUsername?: string,
  ) {
    super(message);
    this.name = 'TelegramError';
  }
}

function connectionPath(userId: string): string {
  return getTesseraDataPath('notifications', `telegram-${encodeURIComponent(userId)}.json`);
}

async function readConnection(userId: string): Promise<TelegramConnection | null> {
  try {
    return JSON.parse(await fs.readFile(connectionPath(userId), 'utf8')) as TelegramConnection;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function writeConnection(userId: string, connection: TelegramConnection): Promise<void> {
  const target = connectionPath(userId);
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  try {
    await fs.writeFile(temporary, JSON.stringify(connection, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.rename(temporary, target);
  } catch (error) {
    await fs.unlink(temporary).catch(() => undefined);
    throw error;
  }
}

async function callTelegram<T>(botToken: string, method: string, body: object = {}): Promise<T> {
  let response: Response;
  let payload: { ok?: boolean; result?: T };
  try {
    response = await fetch(`${TELEGRAM_API}/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    payload = await response.json();
  } catch {
    // The original error is dropped on purpose: the request URL holds the token.
    throw new TelegramError('delivery_failed', 'Telegram could not be reached.');
  }
  if (response.status === 401 || response.status === 404) {
    throw new TelegramError('invalid_token', 'Telegram rejected the bot token.');
  }
  if (!response.ok || !payload.ok) {
    throw new TelegramError('delivery_failed', `Telegram refused ${method} (HTTP ${response.status}).`);
  }
  return payload.result as T;
}

export async function getTelegramStatus(userId: string): Promise<TelegramConnectionStatus> {
  const connection = await readConnection(userId);
  return connection
    ? { connected: true, botUsername: connection.botUsername, chatName: connection.chatName }
    : { connected: false };
}

interface TelegramUpdate {
  message?: { chat: { id: number; type: string; first_name?: string; username?: string } };
}

/** Pair the bot with the private chat that most recently messaged it. */
export async function connectTelegram(userId: string, token: unknown): Promise<TelegramConnectionStatus> {
  const botToken = typeof token === 'string' ? token.trim() : '';
  if (!TOKEN_PATTERN.test(botToken)) {
    throw new TelegramError('invalid_token', 'The bot token is not valid.');
  }
  const bot = await callTelegram<{ username: string }>(botToken, 'getMe');
  const updates = await callTelegram<TelegramUpdate[]>(botToken, 'getUpdates', {
    offset: -20,
    allowed_updates: ['message'],
  });
  const chat = updates.map((update) => update.message?.chat)
    .filter((item) => item?.type === 'private').at(-1);
  if (!chat) {
    throw new TelegramError('start_required', 'Send /start to the bot first.', bot.username);
  }
  await writeConnection(userId, {
    botToken,
    botUsername: bot.username,
    chatId: chat.id,
    chatName: chat.first_name || chat.username || String(chat.id),
  });
  return getTelegramStatus(userId);
}

export async function disconnectTelegram(userId: string): Promise<void> {
  await fs.rm(connectionPath(userId), { force: true });
}

export async function sendTelegramNotification(userId: string, text: string): Promise<void> {
  const connection = await readConnection(userId);
  if (!connection) throw new TelegramError('not_connected', 'Telegram is not connected.');
  await callTelegram(connection.botToken, 'sendMessage', {
    chat_id: connection.chatId,
    text,
    link_preview_options: { is_disabled: true },
  });
}
