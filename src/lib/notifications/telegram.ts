import fs from 'node:fs/promises';
import path from 'node:path';
import { getTesseraDataPath } from '../tessera-data-dir';

/** Overridable for a self-hosted Bot API server. */
const TELEGRAM_API = process.env.TESSERA_TELEGRAM_API_BASE || 'https://api.telegram.org';
const REQUEST_TIMEOUT_MS = 10_000;
const TOKEN_PATTERN = /^\d{5,20}:[A-Za-z0-9_-]{30,100}$/;

/** Held only in a server-side file: UserSettings is sent to every client. */
export interface TelegramConnection {
  botToken: string;
  botUsername: string;
}

export type TelegramErrorCode =
  | 'invalid_token'
  | 'not_connected'
  | 'delivery_failed';

/** Messages never contain the bot token, so they are safe to log and return. */
export class TelegramError extends Error {
  constructor(
    readonly code: TelegramErrorCode,
    message: string,
    readonly httpStatus?: number,
    /** Seconds Telegram asked to wait before the next call. */
    readonly retryAfter?: number,
  ) {
    super(message);
    this.name = 'TelegramError';
  }
}

function connectionPath(userId: string): string {
  return getTesseraDataPath('notifications', `telegram-${encodeURIComponent(userId)}.json`);
}

export async function readTelegramConnection(userId: string): Promise<TelegramConnection | null> {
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

export async function callTelegram<T>(
  botToken: string,
  method: string,
  /** FormData when files go along. */
  body: object | FormData = {},
  options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const timeout = AbortSignal.timeout(options.timeoutMs ?? REQUEST_TIMEOUT_MS);
  let response: Response;
  let payload: { ok?: boolean; result?: T; parameters?: { retry_after?: number } };
  try {
    response = await fetch(`${TELEGRAM_API}/bot${botToken}/${method}`, {
      method: 'POST',
      ...(body instanceof FormData
        ? { body }
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
      signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
    });
    payload = await response.json();
  } catch {
    // The original error is dropped on purpose: the request URL holds the token.
    throw new TelegramError('delivery_failed', 'Telegram could not be reached.');
  }
  if (response.status === 401 || response.status === 404) {
    throw new TelegramError('invalid_token', 'Telegram rejected the bot token.', response.status);
  }
  if (!response.ok || !payload.ok) {
    throw new TelegramError(
      'delivery_failed',
      `Telegram refused ${method} (HTTP ${response.status}).`,
      response.status,
      payload.parameters?.retry_after,
    );
  }
  return payload.result as T;
}

/** Fetch a file the user sent to the bot. */
export async function downloadTelegramFile(
  botToken: string,
  fileId: string,
  maxBytes: number,
): Promise<{ data: Buffer; extension: string }> {
  const file = await callTelegram<{ file_path?: string; file_size?: number }>(
    botToken, 'getFile', { file_id: fileId },
  );
  if (!file.file_path || (file.file_size ?? 0) > maxBytes) {
    throw new TelegramError('delivery_failed', 'The file is too large.');
  }
  try {
    const response = await fetch(`${TELEGRAM_API}/file/bot${botToken}/${file.file_path}`, {
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error();
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > maxBytes) throw new Error();
    return { data, extension: path.posix.extname(file.file_path) };
  } catch {
    // The original error is dropped on purpose: the request URL holds the token.
    throw new TelegramError('delivery_failed', 'The file could not be downloaded.');
  }
}

/** Who may use the bot is settled separately, by the Master's pairing code. */
export async function connectTelegram(userId: string, token: unknown): Promise<void> {
  const botToken = typeof token === 'string' ? token.trim() : '';
  if (!TOKEN_PATTERN.test(botToken)) {
    throw new TelegramError('invalid_token', 'The bot token is not valid.');
  }
  const bot = await callTelegram<{ username: string }>(botToken, 'getMe');
  await writeConnection(userId, { botToken, botUsername: bot.username });
}

export async function disconnectTelegram(userId: string): Promise<void> {
  await fs.rm(connectionPath(userId), { force: true });
}
