import type { PiAssistantMessage, PiImage, PiMessage, PiText } from './pi';

/**
 * Turns the Master's own conversation into the private session file one
 * `claude --resume` step reads, plus the single message sent on stdin.
 *
 * The Master owns the conversation; Claude Code only carries one model request.
 * The shape follows aigc-studio's engine, which runs the same scheme.
 */
export const MASTER_TOOL_PREFIX = 'mcp__tessera__';

const CONTINUE = 'Continue the current request using the tool results above.';
const NO_RESPONSE = 'No response requested.';
const INTERRUPTED = 'The tool call was interrupted before it finished.';
const TRANSCRIPT_VERSION = '2.1.347';

type Block = Record<string, unknown>;

interface Entry {
  role: 'user' | 'assistant';
  content: Block[];
  timestamp: number;
  toolResults?: boolean;
  responseId?: string;
  model?: string;
}

export interface ClaudeStepRequest {
  history: Block[];
  input: Block;
}

/** A reply that failed or was stopped carries nothing the model should rely on. */
export function isUsableAssistantMessage(message: PiAssistantMessage): boolean {
  return message.stopReason !== 'error' && message.stopReason !== 'aborted';
}

function toBlocks(content: string | Array<PiText | PiImage>): Block[] {
  const blocks = typeof content === 'string' ? [{ type: 'text', text: content } as PiText] : content;
  return blocks.map((block) => block.type === 'image'
    ? {
        type: 'image',
        source: { type: 'base64', media_type: block.mimeType, data: block.data },
      }
    : { type: 'text', text: block.text || ' ' });
}

function toEntries(messages: readonly PiMessage[], toolNames: ReadonlySet<string>): Entry[] {
  const entries: Entry[] = [];
  const pending = new Map<string, number>();

  const addResult = (id: string, content: Block[], isError: boolean, timestamp: number) => {
    const result = { type: 'tool_result', tool_use_id: id, is_error: isError, content };
    const last = entries.at(-1);
    if (last?.toolResults) last.content.push(result);
    else entries.push({ role: 'user', content: [result], timestamp, toolResults: true });
  };
  // Every tool call needs an answer, or the API refuses the whole conversation.
  const settlePending = () => {
    for (const [id, timestamp] of pending) {
      addResult(id, [{ type: 'text', text: INTERRUPTED }], true, timestamp);
    }
    pending.clear();
  };

  for (const message of messages) {
    if (message.role === 'system') continue;
    if (message.role === 'toolResult') {
      if (!pending.delete(message.toolCallId)) continue;
      addResult(message.toolCallId, toBlocks(message.content), message.isError, message.timestamp);
      continue;
    }
    if (message.role === 'user') {
      settlePending();
      const last = entries.at(-1);
      if (last?.role === 'user' && !last.toolResults) last.content.push(...toBlocks(message.content));
      else entries.push({ role: 'user', content: toBlocks(message.content), timestamp: message.timestamp });
      continue;
    }
    if (!isUsableAssistantMessage(message)) continue;
    settlePending();
    const content = message.content.flatMap((block): Block[] => {
      if (block.type === 'text') return block.text.trim() ? [{ type: 'text', text: block.text }] : [];
      pending.set(block.id, message.timestamp);
      return [{
        type: 'tool_use',
        id: block.id,
        name: toolNames.has(block.name) ? `${MASTER_TOOL_PREFIX}${block.name}` : block.name,
        input: block.arguments,
      }];
    });
    if (content.length > 0) {
      entries.push({
        role: 'assistant',
        content,
        timestamp: message.timestamp,
        responseId: message.responseId,
        model: message.model,
      });
    }
  }
  settlePending();
  return entries;
}

function recordId(index: number): string {
  return `00000000-0000-4000-8000-${index.toString(16).padStart(12, '0')}`;
}

function assistantMessage(entry: Entry, index: number): Block {
  return {
    role: 'assistant',
    type: 'message',
    id: entry.responseId?.startsWith('msg_')
      ? entry.responseId
      : `msg_tessera${index.toString(16).padStart(16, '0')}`,
    model: entry.model ?? '<synthetic>',
    content: entry.content,
    stop_reason: entry.content.some((block) => block.type === 'tool_use') ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0,
    },
  };
}

function toRecord(entry: Entry, index: number, sessionId: string, cwd: string): Block {
  return {
    type: entry.role,
    uuid: recordId(index),
    parentUuid: index > 0 ? recordId(index - 1) : null,
    sessionId,
    timestamp: new Date(entry.timestamp).toISOString(),
    cwd,
    version: TRANSCRIPT_VERSION,
    userType: 'external',
    isSidechain: false,
    message: entry.role === 'assistant'
      ? assistantMessage(entry, index)
      : { role: 'user', content: entry.content },
    ...(entry.toolResults && index > 0 ? { sourceToolAssistantUUID: recordId(index - 1) } : {}),
  };
}

/** Marks the newest reusable block so the next step reads the conversation from cache. */
function markCacheBoundary(history: Block[], input: Block): void {
  const contents = [...history].reverse().map((record) => (
    (record.message as { content: Block[] }).content
  ));
  contents.push((input.message as { content: Block[] }).content);
  for (const content of contents) {
    const block = content.filter((candidate) => (
      candidate.type === 'tool_result'
      || (candidate.type === 'text' && Boolean(String(candidate.text).trim()))
    )).at(-1);
    if (!block) continue;
    block.cache_control = { type: 'ephemeral', ttl: '1h' };
    return;
  }
}

export function buildClaudeStepRequest(
  messages: readonly PiMessage[],
  options: { sessionId: string; cwd: string; toolNames: ReadonlySet<string> },
): ClaudeStepRequest {
  const entries = toEntries(messages, options.toolNames);
  const last = entries.pop();
  if (!last || last.role !== 'user') {
    throw new Error('The Master conversation has no new message to answer.');
  }

  const history: Block[] = [];
  const add = (entry: Entry) => {
    history.push(toRecord(entry, history.length, options.sessionId, options.cwd));
  };
  const text = (value: string): Block[] => [{ type: 'text', text: value }];
  entries.forEach((entry, index) => {
    add(entry);
    const next = entries[index + 1];
    if (!entry.toolResults || !next) return;
    // The CLI itself closes an unfinished tool-result boundary this way when it
    // resumes. Writing the same turns keeps the cached prefix identical.
    add({ role: 'assistant', content: text(NO_RESPONSE), timestamp: entry.timestamp });
    if (next.role === 'assistant') {
      add({ role: 'user', content: text(CONTINUE), timestamp: entry.timestamp });
    }
  });
  if (last.toolResults) add(last);

  const input: Block = {
    type: 'user',
    message: { role: 'user', content: last.toolResults ? text(CONTINUE) : last.content },
    parent_tool_use_id: null,
    session_id: options.sessionId,
  };
  markCacheBoundary(history, input);
  return { history, input };
}
