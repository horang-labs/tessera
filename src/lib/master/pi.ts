/**
 * The part of pi's agent API the Master uses, typed by hand because the
 * vendored bundle carries no declarations (see scripts/build-pi-agent.mjs).
 */
import {
  Agent as VendoredAgent,
  createAssistantMessageEventStream as vendoredStream,
} from './vendor/pi-agent';

export interface PiText { type: 'text'; text: string }
export interface PiImage { type: 'image'; data: string; mimeType: string }
export interface PiToolCall {
  type: 'toolCall';
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface PiUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface PiUserMessage {
  role: 'user';
  content: string | Array<PiText | PiImage>;
  timestamp: number;
  /** Set by the Master: which input this message came from. */
  inputId?: string;
  /** Set by the Master: files of the pictures in it, whose bytes are not saved with the conversation. */
  pictures?: Array<{ path: string; mimeType: string }>;
}

export interface PiAssistantMessage {
  role: 'assistant';
  content: Array<PiText | PiToolCall>;
  api: string;
  provider: string;
  model: string;
  responseId?: string;
  usage: PiUsage;
  stopReason: 'stop' | 'length' | 'toolUse' | 'error' | 'aborted';
  errorMessage?: string;
  timestamp: number;
}

export interface PiToolResultMessage {
  role: 'toolResult';
  toolCallId: string;
  toolName: string;
  content: Array<PiText | PiImage>;
  isError: boolean;
  timestamp: number;
}

export interface PiSystemMessage { role: 'system'; content: unknown; timestamp: number }

export type PiMessage =
  | PiUserMessage
  | PiAssistantMessage
  | PiToolResultMessage
  | PiSystemMessage;

export type PiAssistantEvent =
  | { type: 'start'; partial: PiAssistantMessage }
  | { type: 'text_delta'; contentIndex: number; delta: string; partial: PiAssistantMessage }
  | { type: 'done'; reason: 'stop' | 'length' | 'toolUse'; message: PiAssistantMessage }
  | { type: 'error'; reason: 'error' | 'aborted'; error: PiAssistantMessage };

export interface PiAssistantStream {
  push(event: PiAssistantEvent): void;
}

export interface PiTool {
  name: string;
  label: string;
  description: string;
  parameters: Record<string, unknown>;
  execute(
    toolCallId: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ content: PiText[]; details: unknown; isError?: boolean }>;
}

export type PiAgentEvent =
  | { type: 'agent_start' | 'turn_start' | 'turn_end' | 'agent_end' }
  | { type: 'message_start' | 'message_update' | 'message_end'; message: PiMessage }
  | { type: 'tool_execution_start'; toolCallId: string; toolName: string; args: unknown }
  | { type: 'tool_execution_update'; toolCallId: string; toolName: string }
  | { type: 'tool_execution_end'; toolCallId: string; toolName: string; isError: boolean };

export type PiStreamFn = (
  model: unknown,
  context: { messages: PiMessage[] },
  options?: { signal?: AbortSignal },
) => PiAssistantStream;

export interface PiAgent {
  state: { messages: PiMessage[]; isStreaming: boolean };
  subscribe(listener: (event: PiAgentEvent) => void | Promise<void>): () => void;
  prompt(message: PiUserMessage | PiUserMessage[]): Promise<void>;
  steer(message: PiUserMessage): void;
  followUp(message: PiUserMessage): void;
  clearAllQueues(): void;
  abort(): void;
  waitForIdle(): Promise<void>;
}

export function createPiAgent(options: {
  messages: PiMessage[];
  tools: PiTool[];
  streamFn: PiStreamFn;
}): PiAgent {
  return new (VendoredAgent as unknown as new (options: unknown) => PiAgent)({
    initialState: {
      systemPrompt: '',
      messages: options.messages,
      tools: options.tools,
      // The model and effort are resolved per step by the stream function.
      model: { id: 'master', name: 'master', api: 'claude-code', provider: 'claude-code' },
      thinkingLevel: 'off',
    },
    streamFn: options.streamFn,
    steeringMode: 'all',
    followUpMode: 'all',
  });
}

export function createPiAssistantStream(): PiAssistantStream {
  return vendoredStream() as unknown as PiAssistantStream;
}

export function emptyPiUsage(): PiUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}
