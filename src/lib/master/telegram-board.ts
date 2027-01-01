import logger from '@/lib/logger';
import { TelegramError } from '@/lib/notifications/telegram';
import type { StoredTelegram } from './store';
import { renderBoard, renderOfflineBoard } from './telegram-messages';
import type { TelegramTexts } from './telegram-texts';
import type { MasterState } from './types';

/** Changes come in bursts, and Telegram limits how often a message may be edited. */
const REFRESH_DELAY_MS = 3_000;
const RETRY_DELAY_MS = 60_000;
const OFFLINE_TIMEOUT_MS = 2_000;

interface BoardOptions {
  paired(): StoredTelegram | null;
  state(): MasterState;
  texts(): Promise<TelegramTexts>;
  call<T>(method: string, body: object, options?: { timeoutMs?: number }): Promise<T>;
  save(): void;
}

/** One pinned message that is rewritten without a sound whenever something changed. */
export class TelegramBoard {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private updating: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(private readonly options: BoardOptions) {}

  refresh(delay = REFRESH_DELAY_MS): void {
    if (this.closed || this.timer || !this.options.paired()) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.updating = this.updating.then(() => this.update()).catch((error) => {
        const status = error instanceof TelegramError ? error.httpStatus : undefined;
        logger.warn({ error }, 'The Telegram board could not be updated');
        if (status === undefined || status === 429 || status >= 500) {
          const wait = error instanceof TelegramError ? error.retryAfter : undefined;
          this.refresh(wait ? wait * 1_000 : RETRY_DELAY_MS);
        }
      });
    }, delay);
    this.timer.unref();
  }

  /** While Tessera is off nothing moves, and the board must not claim otherwise. */
  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    const paired = this.options.paired();
    if (!paired?.board) return;
    const text = renderOfflineBoard(this.options.state(), await this.options.texts());
    await this.edit(paired, text, OFFLINE_TIMEOUT_MS).catch(() => undefined);
  }

  /** Call before the chat is forgotten. */
  remove(): void {
    const paired = this.options.paired();
    if (!paired?.board) return;
    void this.options.call('deleteMessage', {
      chat_id: paired.chatId, message_id: paired.board.messageId,
    }).catch(() => undefined);
  }

  private async update(): Promise<void> {
    const paired = this.options.paired();
    if (this.closed || !paired) return;
    const state = this.options.state();
    const isBusy = state.decisions.length > 0 || state.jobs.some((job) => job.state === 'active');
    if (!paired.board && !isBusy) return;
    const text = renderBoard(state, await this.options.texts());
    if (paired.board?.text === text) return;
    if (paired.board) {
      try {
        await this.edit(paired, text);
        return;
      } catch (error) {
        // The user deleted it; a new one takes its place.
        if (!(error instanceof TelegramError) || error.httpStatus !== 400) throw error;
      }
    }
    const sent = await this.options.call<{ message_id: number }>('sendMessage', {
      chat_id: paired.chatId, disable_notification: true, ...format(text),
    });
    paired.board = { messageId: sent.message_id, text };
    this.options.save();
    await this.options.call('pinChatMessage', {
      chat_id: paired.chatId, message_id: sent.message_id, disable_notification: true,
    }).catch(() => undefined);
  }

  private async edit(paired: StoredTelegram, text: string, timeoutMs?: number): Promise<void> {
    await this.options.call('editMessageText', {
      chat_id: paired.chatId, message_id: paired.board!.messageId, ...format(text),
    }, { timeoutMs });
    paired.board = { ...paired.board!, text };
    this.options.save();
  }
}

function format(text: string) {
  return { text, parse_mode: 'HTML', link_preview_options: { is_disabled: true } };
}
