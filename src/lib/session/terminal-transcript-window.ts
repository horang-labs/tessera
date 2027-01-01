/**
 * A decoded view of the tail of one append-only provider transcript.
 *
 * Transcripts of long PTY sessions reach gigabytes and grow on every tool call,
 * so decoding the whole file per chat request took many seconds and never
 * became cacheable while the agent worked. A window decodes only the end of the
 * file, extends forward by reading what was appended, and is rebuilt from
 * further back only when someone scrolls past its start.
 *
 * Every message remembers the byte offset of the line that created it. Offsets
 * do not depend on where a window starts, so they serve as page cursors and as
 * the source of generated message ids.
 */

import fsp from 'node:fs/promises';
import { groupMessages } from '@/lib/chat/group-messages';
import {
  createSessionReplayAccumulator,
  type SessionReplayAccumulator,
  type SessionReplayState,
} from '@/lib/session-replay-reducer';
import type { SessionHistoryEvent } from '@/lib/session-replay-types';
import { buildImageToolResult } from '@/lib/tool-results/tool-image';
import type { EnhancedMessage } from '@/types/chat';

export interface TranscriptImage {
  base64: string;
  mimeType: string;
}

/** Stateful line decoder for one pass over one transcript. */
export interface TerminalTranscriptLineDecoder {
  decode(line: string): SessionHistoryEvent[] | Promise<SessionHistoryEvent[]>;
  /** Inline image a tool-result line carries, for serving its bytes on demand. */
  readImage?(line: string): TranscriptImage | null;
}

export interface TranscriptPage {
  messages: EnhancedMessage[];
  todoSnapshot: SessionReplayState['todoSnapshot'];
  hasMore: boolean;
  nextBeforeBytes: number;
}

export interface TranscriptPageOptions {
  /** Visual groups per page. */
  limit?: number;
  /** Return messages older than this cursor. */
  beforeBytes?: number;
  /** Return everything from this cursor on, e.g. to refresh what is on screen. */
  fromBytes?: number;
}

export const INITIAL_WINDOW_BYTES = 8 * 1024 * 1024;
const WINDOW_GROWTH_FACTOR = 4;
const READ_CHUNK_BYTES = 1024 * 1024;
const PROBE_BYTES = 64;
const NEWLINE = 0x0a;

/**
 * One agent turn is a single visual group however many tool calls it makes, so
 * a group limit alone let a page carry thousands of messages.
 */
export const MAX_PAGE_MESSAGES = 200;
/** Upper bound for a refresh of an already loaded range. */
export const MAX_REFRESH_MESSAGES = 1000;

/** Ids the reducer derives from list position, which differs between windows. */
const POSITIONAL_ID = /^(hist-(?:user|assistant|system|progress|thinking))-\d+(?=-|$)/;

interface ImageRange {
  offset: number;
  length: number;
}

export class TerminalTranscriptWindow {
  private start = 0;
  /** Just past the last complete line consumed. */
  private end = 0;
  private probe: Buffer = Buffer.alloc(0);
  private opened = false;
  private decoder!: TerminalTranscriptLineDecoder;
  private replay!: SessionReplayAccumulator;
  private origins: number[] = [];
  private seenToolCalls = new Set<string>();
  private images = new Map<string, ImageRange>();
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly filePath: string,
    private readonly sessionId: string,
    private readonly createDecoder: () => TerminalTranscriptLineDecoder,
    private readonly initialBytes = INITIAL_WINDOW_BYTES,
  ) {}

  readPage(options: TranscriptPageOptions = {}): Promise<TranscriptPage> {
    return this.exclusive(async (handle, size) => {
      await this.sync(handle, size);
      for (;;) {
        const page = this.buildPage(options);
        if (page) return page;
        await this.growBackward(handle, size);
      }
    });
  }

  findToolParams(toolUseId: string): Promise<Record<string, any> | null> {
    return this.exclusive(async (handle, size) => {
      await this.syncUntilToolCall(handle, size, toolUseId);
      const messages = this.replay.state.messages;
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message.type === 'tool_call' && message.toolUseId === toolUseId) {
          return message.toolParams ?? null;
        }
      }
      return null;
    });
  }

  readImage(toolUseId: string): Promise<TranscriptImage | null> {
    return this.exclusive(async (handle, size) => {
      await this.syncUntilToolCall(handle, size, toolUseId);
      const range = this.images.get(toolUseId);
      if (!range) return null;
      const line = await readBytes(handle, range.offset, range.length);
      return this.decoder.readImage?.(line.toString('utf8')) ?? null;
    });
  }

  /** Runs one operation at a time: they share the decoder and message state. */
  private exclusive<T>(
    operation: (handle: fsp.FileHandle, size: number) => Promise<T>,
  ): Promise<T> {
    const run = this.queue.then(async () => {
      const handle = await fsp.open(this.filePath, 'r');
      try {
        return await operation(handle, (await handle.stat()).size);
      } catch (error) {
        // The state may be half-applied; rebuild it on the next request.
        this.opened = false;
        throw error;
      } finally {
        await handle.close();
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async sync(handle: fsp.FileHandle, size: number): Promise<void> {
    if (!this.opened || !(await this.isContinuation(handle, size))) {
      await this.rebuild(handle, size, Math.max(0, size - this.initialBytes));
      return;
    }
    if (size > this.end) await this.consume(handle, this.end, size, false);
  }

  /** False when the file was rewritten instead of appended to. */
  private async isContinuation(handle: fsp.FileHandle, size: number): Promise<boolean> {
    if (size < this.end) return false;
    if (this.probe.length === 0) return true;
    const current = await readBytes(handle, this.end - this.probe.length, this.probe.length);
    return current.equals(this.probe);
  }

  private async syncUntilToolCall(
    handle: fsp.FileHandle,
    size: number,
    toolUseId: string,
  ): Promise<void> {
    await this.sync(handle, size);
    while (this.start > 0 && !this.seenToolCalls.has(toolUseId)) {
      await this.growBackward(handle, size);
    }
  }

  private growBackward(handle: fsp.FileHandle, size: number): Promise<void> {
    const span = Math.max(size - this.start, this.initialBytes) * WINDOW_GROWTH_FACTOR;
    return this.rebuild(handle, size, Math.max(0, size - span));
  }

  private async rebuild(handle: fsp.FileHandle, size: number, start: number): Promise<void> {
    this.opened = false;
    this.start = start;
    this.end = start;
    this.probe = Buffer.alloc(0);
    this.decoder = this.createDecoder();
    this.replay = createSessionReplayAccumulator(this.sessionId, { lazyToolOutput: false });
    this.origins = [];
    this.seenToolCalls = new Set();
    this.images = new Map();

    if (start > 0) {
      // The first line can hold format metadata the decoder depends on (Codex
      // writes its CLI version there).
      const head = await readBytes(handle, 0, Math.min(READ_CHUNK_BYTES, size));
      const newline = head.indexOf(NEWLINE);
      if (newline > 0) await this.decoder.decode(head.subarray(0, newline).toString('utf8'));
    }
    await this.consume(handle, start, size, start > 0);
    this.opened = true;
  }

  /** Decodes complete lines in [from, to). A trailing partial line is left for later. */
  private async consume(
    handle: fsp.FileHandle,
    from: number,
    to: number,
    skipPartialLine: boolean,
  ): Promise<void> {
    let position = from;
    let lineStart = from;
    let skipping = skipPartialLine;
    let partial: Buffer[] = [];

    while (position < to) {
      const chunk = await readBytes(handle, position, Math.min(READ_CHUNK_BYTES, to - position));
      if (chunk.length === 0) break;
      let cursor = 0;
      for (;;) {
        const newline = chunk.indexOf(NEWLINE, cursor);
        if (newline < 0) break;
        const nextStart = position + newline + 1;
        if (!skipping) {
          const tail = chunk.subarray(cursor, newline);
          const line = partial.length ? Buffer.concat([...partial, tail]) : tail;
          await this.applyLine(line.toString('utf8'), lineStart, line.length);
        }
        skipping = false;
        partial = [];
        cursor = newline + 1;
        lineStart = nextStart;
      }
      if (!skipping && cursor < chunk.length) partial.push(chunk.subarray(cursor));
      position += chunk.length;
    }

    this.end = lineStart;
    const probeLength = Math.min(PROBE_BYTES, this.end);
    this.probe = await readBytes(handle, this.end - probeLength, probeLength);
  }

  private async applyLine(line: string, offset: number, length: number): Promise<void> {
    for (const event of await this.decoder.decode(line)) {
      if (event.type === 'tool_call' && event.toolUseId) {
        // Its call sits before the window. Dropping the result here keeps it
        // from showing as an anonymous tool; the page that holds the call is
        // served from a larger window where the two are paired.
        const isOrphan = this.start > 0
          && event.toolName === 'Tool'
          && !this.seenToolCalls.has(event.toolUseId);
        if (isOrphan) continue;
        this.seenToolCalls.add(event.toolUseId);
      }
      this.replay.apply(this.detachImage(event, offset, length));

      const messages = this.replay.state.messages;
      for (let i = this.origins.length; i < messages.length; i += 1) {
        const ordinal = i - firstIndexAtOffset(this.origins, offset);
        const message = messages[i];
        const id = message.id.replace(POSITIONAL_ID, `$1-${offset}-${ordinal}`);
        if (id !== message.id) messages[i] = { ...message, id } as EnhancedMessage;
        this.origins.push(offset);
      }
    }
  }

  /** Swaps inline image bytes for a URL that reads them back from this line. */
  private detachImage(
    event: SessionHistoryEvent,
    offset: number,
    length: number,
  ): SessionHistoryEvent {
    if (event.type !== 'tool_call' || !event.toolUseId || !this.decoder.readImage) return event;
    const result = event.toolUseResult as Record<string, unknown> | undefined;
    if (result?.kind !== 'file_read' || result.contentType !== 'image' || !result.base64) return event;
    this.images.set(event.toolUseId, { offset, length });
    return { ...event, toolUseResult: buildImageToolResult(this.sessionId, event.toolUseId) };
  }

  /** Null when the window has to reach further back to fill the page. */
  private buildPage(options: TranscriptPageOptions): TranscriptPage | null {
    const { messages, todoSnapshot } = this.replay.state;
    const { fromBytes, beforeBytes } = options;
    const endIndex = beforeBytes === undefined
      ? messages.length
      : firstIndexAtOffset(this.origins, beforeBytes);

    let startIndex: number;
    if (fromBytes !== undefined) {
      const oldestAllowed = Math.max(0, endIndex - MAX_REFRESH_MESSAGES);
      startIndex = Math.max(firstIndexAtOffset(this.origins, fromBytes), oldestAllowed);
      if (startIndex === 0 && this.start > fromBytes) return null;
    } else {
      const limit = options.limit ?? 100;
      const candidates = messages.slice(
        Math.max(0, endIndex - Math.max(MAX_PAGE_MESSAGES, limit)),
        endIndex,
      );
      const groups = groupMessages(candidates);
      const firstGroup = groups.length > limit ? groups[groups.length - limit] : null;
      const firstMessage = firstGroup
        ? firstGroup.kind === 'single' ? firstGroup.message : firstGroup.messages[0]
        : candidates[0];
      startIndex = endIndex - candidates.length
        + Math.max(0, firstMessage ? candidates.indexOf(firstMessage) : 0);
      if (startIndex === 0 && this.start > 0) return null;
    }

    // A cursor addresses a line, so messages from one line stay on one page.
    if (startIndex < endIndex) {
      startIndex = firstIndexAtOffset(this.origins, this.origins[startIndex]);
    }
    const hasMore = startIndex > 0 || this.start > 0;
    return {
      messages: messages.slice(startIndex, endIndex),
      todoSnapshot,
      hasMore,
      nextBeforeBytes: hasMore ? this.origins[startIndex] ?? fromBytes ?? this.end : 0,
    };
  }
}

/** Index of the first message whose line starts at or after `offset`. */
function firstIndexAtOffset(origins: number[], offset: number): number {
  let low = 0;
  let high = origins.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (origins[middle] < offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

async function readBytes(
  handle: fsp.FileHandle,
  position: number,
  length: number,
): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, position + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}
