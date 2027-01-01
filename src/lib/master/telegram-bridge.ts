import { randomInt, timingSafeEqual } from 'node:crypto';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getAgentEnvironment } from '@/lib/cli/spawn-cli';
import { formatPathForAgentDisplay } from '@/lib/filesystem/path-environment';
import logger from '@/lib/logger';
import {
  callTelegram,
  downloadTelegramFile,
  readTelegramConnection,
  TelegramError,
} from '@/lib/notifications/telegram';
import { SettingsManager } from '@/lib/settings/manager';
import { getTesseraDataPath } from '@/lib/tessera-data-dir';
import type { MasterAgent, MasterMessenger } from './master-agent';
import type { MasterInput, StoredDecision, StoredTask } from './store';
import { readKeptPicture } from './pictures';
import { TelegramBoard } from './telegram-board';
import { escapeHtml, markdownToTelegramHtml, splitForTelegram, splitPlainText } from './telegram-format';
import { renderBoard, renderDecision, renderSettledDecision, renderTitle } from './telegram-messages';
import { getTelegramTexts } from './telegram-texts';
import type { MasterEntry, MasterPicture, MasterTelegramView } from './types';

const POLL_SECONDS = 50;
const PAIRING_LIFETIME_MS = 10 * 60_000;
const MAX_PAIRING_ATTEMPTS = 5;
const TYPING_INTERVAL_MS = 4_500;
const RETRY_MIN_MS = 2_000;
const RETRY_MAX_MS = 60_000;
const SEND_ATTEMPTS = 3;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const MAX_BUTTON_CHARS = 60;
const MAX_MESSAGE_JOBS = 200;
const UPLOAD_TIMEOUT_MS = 60_000;
const INBOX_LIFETIME_MS = 7 * 24 * 60 * 60_000;
const IMAGE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif',
};

interface TelegramUser { id: number; first_name?: string; username?: string }
interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: { id: number; type: string };
  text?: string;
  caption?: string;
  photo?: Array<{ file_id: string; file_size?: number }>;
  document?: { file_id: string; file_name?: string };
  reply_to_message?: { message_id: number; text?: string; caption?: string };
  /** The part of that message the user marked. */
  quote?: { text: string };
  pinned_message?: object;
}
interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  callback_query?: {
    id: string;
    from: TelegramUser;
    data?: string;
    message?: { message_id: number; chat: { id: number } };
  };
}

interface Connection { token: string; botUsername: string }

interface Delivery {
  jobId?: string;
  /** Arrives without a sound. */
  isQuiet?: boolean;
  isDone?: boolean;
}

/** Lets one approved person command the Master from a private chat with their bot. */
export class TelegramBridge implements MasterMessenger {
  private connection: Connection | null = null;
  private polling: AbortController | null = null;
  private pairing: { code: string; expiresAt: number; attempts: number } | null = null;
  private problem: MasterTelegramView['problem'] = null;
  private typing: ReturnType<typeof setInterval> | null = null;
  private outbox: Promise<void> = Promise.resolve();
  private readonly permissionMessages = new Map<string, { messageId: number; text: string }>();

  private readonly board: TelegramBoard;

  constructor(private readonly master: MasterAgent) {
    this.board = new TelegramBoard({
      paired: () => this.paired(),
      state: () => master.state(),
      texts: () => this.texts(),
      call: (method, body, options) => this.call(method, body, options),
      save: () => master.store.save(),
    });
  }

  view(): MasterTelegramView {
    const paired = this.paired();
    return {
      botUsername: this.connection?.botUsername ?? null,
      pairedName: paired?.name ?? null,
      pairing: this.pairing && this.pairing.expiresAt > Date.now()
        ? { code: this.pairing.code, expiresAt: this.pairing.expiresAt }
        : null,
      problem: this.problem,
    };
  }

  /** Follow the connected bot. Call after it changed. */
  async sync(): Promise<void> {
    const saved = await readTelegramConnection(this.master.userId);
    this.connection = saved ? { token: saved.botToken, botUsername: saved.botUsername } : null;
    this.restartPolling();
    this.master.publish();
  }

  /** Nothing is read from Telegram until the user has asked for it here. */
  startPairing(): void {
    if (!this.connection) return;
    this.pairing = {
      code: String(randomInt(100_000, 1_000_000)),
      expiresAt: Date.now() + PAIRING_LIFETIME_MS,
      attempts: 0,
    };
    if (!this.polling) this.restartPolling();
    this.master.publish();
  }

  unpair(): void {
    this.pairing = null;
    this.board.remove();
    this.master.store.data.telegram = null;
    this.master.store.save();
    this.setTyping(false);
    this.restartPolling();
    this.master.publish();
  }

  pause(): void {
    this.polling?.abort();
    this.polling = null;
  }

  async close(): Promise<void> {
    this.pause();
    this.setTyping(false);
    await this.board.close();
  }

  refreshBoard(): void {
    this.board.refresh();
  }

  setTyping(active: boolean): void {
    if (this.typing) clearInterval(this.typing);
    this.typing = null;
    const paired = this.paired();
    if (!active || !paired) return;
    const show = () => void this.call('sendChatAction', {
      chat_id: paired.chatId, action: 'typing',
    }).catch(() => undefined);
    show();
    this.typing = setInterval(show, TYPING_INTERVAL_MS);
  }

  sendEntry(entry: MasterEntry, isQuiet: boolean): void {
    const { jobId, pictures } = entry;
    if (pictures) {
      this.sendPictures(pictures, jobId);
      return;
    }
    const isDone = entry.tools?.includes('finish_job') && this.master.jobs.get(jobId)?.state === 'done';
    void this.texts().then((texts) => this.say(
      entry.kind === 'notice' ? texts.notices[entry.notice ?? 'failed'] ?? entry.text : entry.text,
      { jobId, isQuiet, isDone },
    ));
  }

  /** Resolves with the message IDs once everything has arrived, and throws when it has not. */
  relay(from: string, text: string): Promise<number[]> {
    const ids: number[] = [];
    const task = this.outbox.then(async () => {
      for (const [index, chunk] of splitPlainText(text).entries()) {
        await this.persist(async () => {
          const paired = this.paired();
          if (!paired) throw new TelegramError('not_connected', 'The Master has no Telegram chat.');
          const sent = await this.call<{ message_id: number }>('sendMessage', {
            chat_id: paired.chatId,
            text: `${index === 0 ? renderTitle(from) : ''}${escapeHtml(chunk)}`,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            disable_notification: index > 0,
          });
          ids.push(sent.message_id);
        });
      }
      return ids;
    });
    this.outbox = task.then(() => undefined, () => undefined);
    return task;
  }

  private sendPictures(pictures: MasterPicture[], jobId: string | undefined): void {
    void this.post(async () => {
      const paired = this.paired();
      if (!paired) return;
      const files = (await Promise.all(pictures.map(({ id }) => readKeptPicture(id))))
        .filter((file) => file !== null);
      if (files.length === 0) return;
      const captions = pictures.map(({ caption }, index) => (
        escapeHtml(pictures.length > 1 ? `${index + 1}. ${caption}` : caption)
      ));
      const body = new FormData();
      body.set('chat_id', String(paired.chatId));
      files.forEach(({ data, mimeType }, index) => {
        body.set(`picture${index}`, new Blob([new Uint8Array(data)], { type: mimeType }), `${index}.${mimeType === 'image/png' ? 'png' : 'jpg'}`);
      });
      // Telegram shows the text of an album only when one picture alone carries it.
      const caption = { caption: `${this.titleOf(jobId)}${captions.join('\n')}`, parse_mode: 'HTML' };
      if (files.length === 1) {
        body.set('photo', 'attach://picture0');
        for (const [key, value] of Object.entries(caption)) body.set(key, value);
      } else {
        body.set('media', JSON.stringify(files.map((_, index) => ({
          type: 'photo', media: `attach://picture${index}`, ...(index === 0 ? caption : {}),
        }))));
      }
      const sent = await this.call<{ message_id: number } | Array<{ message_id: number }>>(
        files.length === 1 ? 'sendPhoto' : 'sendMediaGroup', body, { timeoutMs: UPLOAD_TIMEOUT_MS },
      );
      for (const message of [sent].flat()) this.rememberJob(message.message_id, jobId);
    });
  }

  openPermission(task: StoredTask): void {
    const request = task.permission;
    const paired = this.paired();
    if (!request || !paired) return;
    void this.post(async () => {
      const texts = await this.texts();
      if (this.master.tasks.get(task.id)?.permission?.id !== request.id) return;
      const text = `${this.titleOf(task.jobId)}${[
        `🔐 ${texts.permission}`,
        `<pre>${escapeHtml(request.text)}</pre>`,
        ...(request.truncated ? [texts.permissionCut] : []),
      ].join('\n\n')}`;
      const deny = { text: texts.deny, callback_data: `p:${request.id}:d` };
      const sent = await this.call<{ message_id: number }>('sendMessage', {
        chat_id: paired.chatId,
        text,
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [request.truncated
            ? [deny]
            : [{ text: texts.allow, callback_data: `p:${request.id}:a` }, deny]],
        },
      });
      this.permissionMessages.set(request.id, { messageId: sent.message_id, text });
      this.rememberJob(sent.message_id, task.jobId);
    });
  }

  closePermission(requestId: string, outcome?: 'allowed' | 'denied'): void {
    void this.post(async () => {
      const message = this.permissionMessages.get(requestId);
      const paired = this.paired();
      if (!message || !paired) return;
      this.permissionMessages.delete(requestId);
      const texts = await this.texts();
      await this.call('editMessageText', {
        chat_id: paired.chatId,
        message_id: message.messageId,
        text: `${message.text}\n\n${outcome ? texts[outcome] : texts.closed}`,
        parse_mode: 'HTML',
      });
    });
  }

  openDecision(decision: StoredDecision): void {
    const paired = this.paired();
    if (!paired) return;
    void this.post(async () => {
      if (!this.master.jobs.decisions().includes(decision)) return;
      // Asked again at the bottom: the old buttons would only be in the way.
      if (decision.telegramMessageId) {
        await this.call('deleteMessage', {
          chat_id: paired.chatId, message_id: decision.telegramMessageId,
        }).catch(() => undefined);
      }
      const sent = await this.call<{ message_id: number }>('sendMessage', {
        chat_id: paired.chatId,
        text: renderDecision(
          decision, this.master.jobs.get(decision.jobId)?.title, await this.texts(),
        ),
        parse_mode: 'HTML',
        ...(decision.options.length > 0 ? {
          reply_markup: {
            inline_keyboard: decision.options.map((option, index) => [{
              text: `${index === decision.recommended ? '⭐ ' : ''}${option.label}`.slice(0, MAX_BUTTON_CHARS),
              callback_data: `d:${decision.id}:${index}`,
            }]),
          },
        } : { reply_markup: { force_reply: true } }),
      });
      decision.telegramMessageId = sent.message_id;
      this.rememberJob(sent.message_id, decision.jobId);
      this.master.store.save();
    });
  }

  closeDecision(decision: StoredDecision, answer: string | null): void {
    void this.post(async () => {
      const paired = this.paired();
      if (!paired || !decision.telegramMessageId) return;
      await this.call('editMessageText', {
        chat_id: paired.chatId,
        message_id: decision.telegramMessageId,
        text: renderSettledDecision(
          decision,
          this.master.jobs.get(decision.jobId)?.title,
          answer === null ? (await this.texts()).closed : `✅ ${answer}`,
        ),
        parse_mode: 'HTML',
      });
    });
  }

  private paired() {
    const saved = this.master.store.data.telegram;
    // A different bot is a different chat, so its approval does not carry over.
    return saved && this.connection?.botUsername === saved.botUsername ? saved : null;
  }

  private titleOf(jobId: string | undefined, isDone = false): string {
    return renderTitle(this.master.jobs.get(jobId)?.title, isDone);
  }

  private rememberJob(messageId: number, jobId: string | undefined): void {
    const paired = this.paired();
    if (!paired || !jobId) return;
    paired.messageJobs = [...paired.messageJobs ?? [], [messageId, jobId] as [number, string]]
      .slice(-MAX_MESSAGE_JOBS);
    this.master.store.save();
  }

  private async texts() {
    const settings = await SettingsManager.load(this.master.userId, { silent: true }).catch(() => null);
    return getTelegramTexts(settings?.language);
  }

  private call<T>(method: string, body: object | FormData, options?: { timeoutMs?: number; signal?: AbortSignal }) {
    if (!this.connection) throw new TelegramError('not_connected', 'Telegram is not connected.');
    return callTelegram<T>(this.connection.token, method, body, options);
  }

  private async persist(task: () => Promise<void>): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        await task();
        return;
      } catch (error) {
        const known = error instanceof TelegramError ? error : undefined;
        const refused = known?.code === 'not_connected' || (known?.httpStatus !== undefined
          && known.httpStatus < 500 && known.httpStatus !== 429);
        if (refused || attempt >= SEND_ATTEMPTS) throw error;
        await sleep(known?.retryAfter ? known.retryAfter * 1_000 : RETRY_MIN_MS * attempt);
      }
    }
  }

  /** Messages leave one at a time, in order. */
  private post(task: () => Promise<void>): Promise<void> {
    this.outbox = this.outbox.then(() => this.persist(task)).catch((error) => {
      logger.warn({ error }, 'A Master message could not be sent to Telegram');
      this.master.addNotice('telegram_failed');
    });
    return this.outbox;
  }

  private say(markdown: string, { jobId, isQuiet = false, isDone }: Delivery = {}): void {
    const paired = this.paired();
    if (!paired || !markdown.trim()) return;
    for (const [index, chunk] of splitForTelegram(markdown).entries()) {
      void this.post(async () => {
        const message = {
          chat_id: paired.chatId,
          link_preview_options: { is_disabled: true },
          // One sound is enough for an answer that takes several messages.
          disable_notification: isQuiet || index > 0,
        };
        const title = index === 0 ? this.titleOf(jobId, isDone) : '';
        try {
          const sent = await this.call<{ message_id: number }>('sendMessage', {
            ...message, text: `${title}${markdownToTelegramHtml(chunk)}`, parse_mode: 'HTML',
          });
          this.rememberJob(sent.message_id, jobId);
        } catch (error) {
          // Telegram could not read the markup; the words still have to arrive.
          if (!(error instanceof TelegramError) || error.httpStatus !== 400) throw error;
          await this.call('sendMessage', { ...message, text: chunk });
        }
      });
    }
  }

  private restartPolling(): void {
    this.pause();
    this.problem = null;
    if (!this.connection || (!this.paired() && !this.pairing)) return;
    const controller = new AbortController();
    this.polling = controller;
    void this.poll(controller.signal);
  }

  private async poll(signal: AbortSignal): Promise<void> {
    const { data } = this.master.store;
    const botUsername = this.connection?.botUsername ?? '';
    let failures = 0;
    while (!signal.aborted) {
      try {
        if (data.telegramOffset?.botUsername !== botUsername) {
          // Skip whatever was sent before this bot could command the Master.
          const [latest] = await this.call<TelegramUpdate[]>('getUpdates', { offset: -1 }, { signal });
          data.telegramOffset = { botUsername, value: latest ? latest.update_id + 1 : 0 };
          this.master.store.save();
          void this.describeCommands();
        }
        const updates = await this.call<TelegramUpdate[]>('getUpdates', {
          offset: data.telegramOffset.value,
          timeout: POLL_SECONDS,
          allowed_updates: ['message', 'callback_query'],
        }, { signal, timeoutMs: (POLL_SECONDS + 15) * 1_000 });
        failures = 0;
        this.setProblem(null);
        for (const update of updates) {
          if (signal.aborted) return;
          await this.receive(update).catch((error) => {
            logger.warn({ error }, 'A Telegram message could not be handled');
          });
          // Only now may Telegram forget it.
          data.telegramOffset = { botUsername, value: update.update_id + 1 };
          await this.master.store.flush();
        }
        // Without an approved person there is nothing to read once the code is gone.
        if (!this.paired() && (!this.pairing || this.pairing.expiresAt <= Date.now())) {
          this.pairing = null;
          this.pause();
          this.master.publish();
        }
      } catch (error) {
        if (signal.aborted) return;
        failures += 1;
        const status = error instanceof TelegramError ? error.httpStatus : undefined;
        if (status === 409) this.setProblem('conflict');
        else if (status === 401 || status === 404) this.setProblem('unauthorized');
        else if (failures > 2) this.setProblem('unreachable');
        const retryAfter = error instanceof TelegramError ? error.retryAfter : undefined;
        const slow = status === 409 || status === 401 || status === 404;
        await sleep(
          retryAfter ? retryAfter * 1_000
            : slow ? RETRY_MAX_MS : Math.min(RETRY_MIN_MS * 2 ** (failures - 1), RETRY_MAX_MS),
          signal,
        );
      }
    }
  }

  private setProblem(problem: MasterTelegramView['problem']): void {
    if (this.problem === problem) return;
    this.problem = problem;
    this.master.publish();
  }

  private async describeCommands(): Promise<void> {
    const { commands } = await this.texts();
    await this.call('setMyCommands', {
      commands: Object.entries(commands).map(([command, description]) => ({ command, description })),
    }).catch(() => undefined);
  }

  private async receive(update: TelegramUpdate): Promise<void> {
    const message = update.message;
    if (message?.pinned_message) {
      // Telegram announces the pinned board; the board speaks for itself.
      if (message.chat.id === this.paired()?.chatId) {
        await this.call('deleteMessage', {
          chat_id: message.chat.id, message_id: message.message_id,
        }).catch(() => undefined);
      }
      return;
    }
    const query = update.callback_query;
    const sender = message?.from ?? query?.from;
    const chatId = message?.chat.id ?? query?.message?.chat.id;
    const paired = this.paired();
    if (!sender || paired?.senderId !== sender.id || paired.chatId !== chatId) {
      if (message) await this.tryPairing(message);
      return;
    }
    if (query) await this.receiveDecision(query.id, query.data ?? '');
    else if (message) await this.receiveMessage(message);
  }

  private async tryPairing(message: TelegramMessage): Promise<void> {
    const code = /^(?:\/start(?:@\w+)?\s+)?(\d{6})$/.exec(message.text?.trim() ?? '')?.[1];
    const { pairing } = this;
    if (!code || !pairing || !message.from || message.chat.type !== 'private') return;
    if (pairing.expiresAt <= Date.now()) return;
    pairing.attempts += 1;
    if (!timingSafeEqual(Buffer.from(code), Buffer.from(pairing.code))) {
      if (pairing.attempts >= MAX_PAIRING_ATTEMPTS) {
        this.pairing = null;
        this.master.publish();
      }
      return;
    }
    this.pairing = null;
    const name = message.from.first_name || message.from.username || String(message.from.id);
    this.master.store.data.telegram = {
      botUsername: this.connection!.botUsername,
      chatId: message.chat.id,
      senderId: message.from.id,
      name,
    };
    await this.master.store.flush();
    this.master.publish();
    this.say((await this.texts()).paired(name));
  }

  private async receiveDecision(queryId: string, data: string): Promise<void> {
    const [, kind, id, choice] = /^([pd]):([0-9a-f]+):([ad]|\d)$/.exec(data) ?? [];
    const handled = Boolean(id) && await (kind === 'd'
      ? this.master.decide(id!, { option: Number(choice) }, 'telegram')
      : this.master.answerPermission(id!, choice === 'a')
    ).catch(() => false);
    const texts = await this.texts();
    await this.call('answerCallbackQuery', {
      callback_query_id: queryId,
      text: !handled ? texts.closed
        : kind === 'd' ? '✅' : choice === 'a' ? texts.allowed : texts.denied,
    }).catch(() => undefined);
  }

  private async receiveMessage(message: TelegramMessage): Promise<void> {
    const texts = await this.texts();
    const typed = (message.text ?? message.caption ?? '').trim();
    switch (/^\/(\w+)(?:@\w+)?$/.exec(typed)?.[1]) {
      case 'start':
      case 'help':
        this.say(texts.help);
        return;
      case 'status': {
        void this.post(async () => {
          await this.call('sendMessage', {
            chat_id: message.chat.id,
            text: renderBoard(this.master.state(), texts),
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
          });
        });
        // Shown again at the bottom, where they can be answered.
        for (const decision of this.master.jobs.decisions()) this.openDecision(decision);
        return;
      }
      case 'stop': {
        const { running } = this.master.state();
        this.master.stop();
        this.say(running ? texts.stopped : texts.nothingRunning);
        return;
      }
      case 'new':
        await this.master.newConversation();
        this.say(texts.newConversation);
        return;
    }

    const replied = message.reply_to_message;
    const question = replied && this.master.jobs.decisions()
      .find((decision) => decision.telegramMessageId === replied.message_id);
    if (question && message.text && await this.master.decide(question.id, { text: typed }, 'telegram')) return;

    const attachments: string[] = [];
    const images: NonNullable<MasterInput['images']> = [];
    const file = message.document
      ?? message.photo?.filter((photo) => (photo.file_size ?? 0) <= MAX_IMAGE_BYTES).at(-1);
    if (file) {
      try {
        const saved = await this.saveFile(file.file_id, message.document?.file_name);
        attachments.push(`[Attached file: ${saved.agentPath}]`);
        if (saved.image) images.push(saved.image);
      } catch {
        this.say(texts.fileFailed);
        if (!typed) return;
      }
    } else if (!typed) {
      this.say(texts.unsupported);
      return;
    }
    const relayed = replied && this.master.store.data.entries
      .find((entry) => entry.relay?.telegramMessageIds.includes(replied.message_id));
    // Someone else's words must not reach the Master as the user's own.
    const quoted = relayed ? undefined : message.quote?.text ?? replied?.text ?? replied?.caption;
    const jobId = this.paired()?.messageJobs?.find(([id]) => id === replied?.message_id)?.[1];
    await this.master.send([
      ...(quoted ? [`> ${quoted.slice(0, 600).replaceAll('\n', '\n> ')}`] : []),
      typed,
      ...attachments,
    ].filter(Boolean).join('\n\n'), 'telegram', images, { jobId, relayId: relayed?.id });
    await this.call('setMessageReaction', {
      chat_id: message.chat.id,
      message_id: message.message_id,
      reaction: [{ type: 'emoji', emoji: '👀' }],
    }).catch(() => undefined);
  }

  private async saveFile(fileId: string, originalName?: string): Promise<{
    agentPath: string;
    image: { path: string; mimeType: string } | null;
  }> {
    const { data, extension } = await downloadTelegramFile(
      this.connection!.token, fileId, MAX_FILE_BYTES,
    );
    const inbox = getTesseraDataPath('master', 'inbox');
    await mkdir(inbox, { recursive: true, mode: 0o700 });
    await pruneInbox(inbox);
    const name = (originalName ?? `photo${extension}`)
      .replace(/[^\p{L}\p{N}._-]+/gu, '_').replace(/^\.+/, '').slice(-80) || 'file';
    const target = path.join(inbox, `${Date.now()}-${name}`);
    await writeFile(target, data, { mode: 0o600 });
    const mimeType = IMAGE_TYPES[path.extname(name).toLowerCase()];
    return {
      agentPath: formatPathForAgentDisplay(target, await getAgentEnvironment(this.master.userId)),
      image: mimeType && data.length <= MAX_IMAGE_BYTES ? { path: target, mimeType } : null,
    };
  }
}

async function pruneInbox(inbox: string): Promise<void> {
  const oldest = Date.now() - INBOX_LIFETIME_MS;
  await Promise.all((await readdir(inbox)).map(async (name) => {
    const file = path.join(inbox, name);
    const info = await stat(file).catch(() => null);
    if (info?.isFile() && info.mtimeMs < oldest) await unlink(file).catch(() => undefined);
  }));
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}
