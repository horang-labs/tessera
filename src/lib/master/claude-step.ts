import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveProviderCliCommand } from '@/lib/cli/provider-command';
import { getAgentEnvironment, spawnCli } from '@/lib/cli/spawn-cli';
import { formatPathForAgentDisplay } from '@/lib/filesystem/path-environment';
import { buildClaudeStepRequest, MASTER_TOOL_PREFIX } from './claude-transcript';
import {
  createPiAssistantStream,
  emptyPiUsage,
  type PiAssistantMessage,
  type PiMessage,
  type PiStreamFn,
  type PiTool,
} from './pi';

const DIRECTORY_PREFIX = 'tessera-master-';
const STALE_DIRECTORY_MS = 24 * 60 * 60_000;
const STEP_TIMEOUT_MS = 5 * 60_000;
const MAX_LINE_CHARS = 16 * 1024 * 1024;
const RETRY_DELAYS_MS = [3_000, 15_000];

export type MasterFailure = 'login' | 'limit' | 'busy' | 'not_found' | 'failed';

/** `message` is the failure code followed by the CLI's own words. */
export class MasterModelError extends Error {
  constructor(readonly failure: MasterFailure, detail = '') {
    super(detail ? `${failure}: ${detail}` : failure);
    this.name = 'MasterModelError';
  }
}

export function readMasterFailure(errorMessage: string | undefined): MasterFailure {
  const code = errorMessage?.split(':', 1)[0];
  return code === 'login' || code === 'limit' || code === 'busy' || code === 'not_found'
    ? code
    : 'failed';
}

export interface ClaudeStepOptions {
  userId: string;
  model: string;
  effort: string;
  systemPrompt: string;
  messages: readonly PiMessage[];
  tools: readonly Pick<PiTool, 'name' | 'description' | 'parameters'>[];
  /** Claude Code's own tools. Empty for the Master, web tools for research. */
  builtInTools?: string;
  maxTurns?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onText?: (text: string) => void;
}

export interface ClaudeStepResult {
  content: PiAssistantMessage['content'];
  responseId?: string;
  usage: PiAssistantMessage['usage'];
}

type Frame = Record<string, any>;

const STEP_ENVIRONMENT = {
  DISABLE_AUTOUPDATER: '1',
  DISABLE_AUTO_COMPACT: '1',
  ENABLE_TOOL_SEARCH: 'false',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  CLAUDE_CODE_DISABLE_ATTACHMENTS: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: '1',
  CLAUDE_CODE_PROMPT_CACHE_TTL: '1h',
};

function cleanEnvironment(): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => (
    key !== 'CLAUDECODE' && key !== 'NODE_ENV' && key !== 'MAX_THINKING_TOKENS'
    && !key.startsWith('CLAUDE_CODE_') && !key.startsWith('TESSERA_')
  ))) as NodeJS.ProcessEnv;
  return Object.assign(env, STEP_ENVIRONMENT);
}

function failureFrom(result: Frame | null, fault: Frame | null, stderr: string): MasterModelError {
  const status = Number(result?.api_error_status ?? fault?.api_error_status) || 0;
  const kind = String(fault?.error ?? '');
  const detail = String(result?.result ?? stderr ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (/^(authentication_failed|oauth_org_not_allowed)$/.test(kind) || status === 401) {
    return new MasterModelError('login', detail);
  }
  if (/^(rate_limit|billing_error)$/.test(kind) || status === 402 || status === 429) {
    return new MasterModelError('limit', detail);
  }
  if (/^(server_error|overloaded)$/.test(kind) || status === 408 || status >= 500) {
    return new MasterModelError('busy', detail);
  }
  return new MasterModelError('failed', detail);
}

/** The catalog is served over the CLI's own stdin/stdout, so nothing extra has to start across WSL. */
function answerCatalogRequest(message: Frame, tools: ClaudeStepOptions['tools']): Frame {
  const result = message.method === 'initialize'
    ? {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'tessera', version: '1' },
      }
    : message.method === 'tools/list'
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.parameters,
            _meta: { 'anthropic/alwaysLoad': true },
          })),
        }
      // The Master runs the tools itself once this step has ended.
      : {};
  return { jsonrpc: '2.0', id: message.id ?? 0, result };
}

/** One model request through the user's own signed-in Claude Code. */
export async function runClaudeStep(options: ClaudeStepOptions): Promise<ClaudeStepResult> {
  const environment = await getAgentEnvironment(options.userId);
  const command = await resolveProviderCliCommand('claude-code', 'claude', environment, options.userId);
  const sessionId = randomUUID();
  const directory = await mkdtemp(path.join(os.tmpdir(), DIRECTORY_PREFIX));
  try {
    const request = buildClaudeStepRequest(options.messages, {
      sessionId,
      cwd: formatPathForAgentDisplay(directory, environment),
      toolNames: new Set(options.tools.map((tool) => tool.name)),
    });
    // Passed as files: quotes and empty values do not survive every shell
    // between this server and the CLI, and a Windows command line is short.
    const place = async (name: string, content: string): Promise<string> => {
      const file = path.join(directory, name);
      await writeFile(file, content, { encoding: 'utf8', mode: 0o600 });
      return formatPathForAgentDisplay(file, environment);
    };
    const resume = request.history.length > 0
      ? await place(
          `${sessionId}.jsonl`,
          `${request.history.map((record) => JSON.stringify(record)).join('\n')}\n`,
        )
      : null;
    const settings = await place('settings.json', JSON.stringify({
      disableAllHooks: true,
      autoMemoryEnabled: false,
    }));
    const systemPrompt = await place('system.md', options.systemPrompt);
    const catalog = options.tools.length > 0
      ? await place('mcp.json', JSON.stringify({
          mcpServers: { tessera: { type: 'sdk', name: 'tessera' } },
        }))
      : null;
    const args = [
      '--print', '--verbose',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--include-partial-messages',
      '--model', options.model,
      '--effort', options.effort,
      '--system-prompt-file', systemPrompt,
      '--max-turns', String(options.maxTurns ?? 1),
      '--no-session-persistence',
      '--strict-mcp-config',
      '--setting-sources=',
      '--settings', settings,
      `--tools=${options.builtInTools ?? ''}`,
      ...(options.builtInTools ? ['--allowedTools', options.builtInTools] : []),
      '--permission-mode', 'dontAsk',
      '--disable-slash-commands',
      '--no-chrome',
      ...(catalog ? ['--mcp-config', catalog] : []),
      ...(resume ? ['--resume', resume] : ['--session-id', sessionId]),
    ];
    return await new Promise<ClaudeStepResult>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(new MasterModelError('failed', 'aborted'));
        return;
      }
      const child = spawnCli(command, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: directory,
        env: cleanEnvironment(),
      }, environment, { guestEnvironment: STEP_ENVIRONMENT });
      const content: ClaudeStepResult['content'] = [];
      const seen = new Set<string>();
      const usage = emptyPiUsage();
      let responseId: string | undefined;
      let text = '';
      let asked = false;
      let result: Frame | null = null;
      let fault: Frame | null = null;
      let stderr = '';
      let buffer = '';
      let settled = false;

      const settle = (finish: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        child.kill();
        finish();
      };
      const onAbort = () => settle(() => reject(new MasterModelError('failed', 'aborted')));
      const timer = setTimeout(
        () => settle(() => reject(new MasterModelError('busy', 'The model did not answer in time.'))),
        options.timeoutMs ?? STEP_TIMEOUT_MS,
      );
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const send = (frame: Frame) => { child.stdin?.write(`${JSON.stringify(frame)}\n`); };

      const onFrame = (frame: Frame) => {
        if (frame.type === 'control_request') {
          if (frame.request?.subtype !== 'mcp_message') return;
          send({
            type: 'control_response',
            response: {
              subtype: 'success',
              request_id: frame.request_id,
              response: { mcp_response: answerCatalogRequest(frame.request.message, options.tools) },
            },
          });
        } else if (frame.type === 'control_response') {
          if (asked) return;
          asked = true;
          send(request.input);
        } else if (frame.type === 'system' && frame.subtype === 'api_retry') {
          // The CLI asks again from the start; the words so far are withdrawn.
          text = '';
          options.onText?.(text);
        } else if (frame.type === 'stream_event') {
          const event = frame.event ?? {};
          if (event.type === 'message_start' && text) text += '\n\n';
          if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
            text += event.delta.text;
            options.onText?.(text);
          }
        } else if (frame.type === 'assistant') {
          if (typeof frame.error === 'string') {
            fault = frame;
            return;
          }
          responseId = frame.message?.id ?? responseId;
          for (const block of frame.message?.content ?? []) {
            if (block.type === 'text' && block.text) {
              content.push({ type: 'text', text: block.text });
            } else if (block.type === 'tool_use' && !seen.has(block.id)) {
              seen.add(block.id);
              const name = String(block.name);
              content.push({
                type: 'toolCall',
                id: block.id,
                name: name.startsWith(MASTER_TOOL_PREFIX) ? name.slice(MASTER_TOOL_PREFIX.length) : name,
                arguments: block.input ?? {},
              });
            }
          }
        } else if (frame.type === 'result') {
          result = frame;
          usage.input = frame.usage?.input_tokens ?? 0;
          usage.output = frame.usage?.output_tokens ?? 0;
          usage.cacheRead = frame.usage?.cache_read_input_tokens ?? 0;
          usage.cacheWrite = frame.usage?.cache_creation_input_tokens ?? 0;
          usage.totalTokens = usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
          child.stdin?.end();
          // A step that asks for tools always ends as `error_max_turns`.
          const failed = frame.is_error && frame.subtype !== 'error_max_turns';
          settle(() => {
            if (failed || fault) reject(failureFrom(frame, fault, stderr));
            else if (content.length === 0) reject(new MasterModelError('busy', 'The model returned no answer.'));
            else resolve({ content, responseId, usage });
          });
        }
      };

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        buffer += chunk;
        let end: number;
        while ((end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (!line) continue;
          try {
            onFrame(JSON.parse(line) as Frame);
          } catch {
            // Notices printed between frames are not part of the answer.
          }
        }
        if (buffer.length > MAX_LINE_CHARS) {
          settle(() => reject(new MasterModelError('failed', 'The answer was too large.')));
        }
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => { stderr = `${stderr}${chunk}`.slice(-4_000); });
      child.on('error', (error: NodeJS.ErrnoException) => settle(() => reject(
        new MasterModelError(error.code === 'ENOENT' ? 'not_found' : 'failed', error.message),
      )));
      child.on('close', (code) => settle(() => reject(
        code === 127 ? new MasterModelError('not_found', stderr) : failureFrom(result, fault, stderr),
      )));

      send({
        type: 'control_request',
        request_id: 'init',
        request: {
          subtype: 'initialize',
          ...(options.tools.length > 0 ? { sdkMcpServers: ['tessera'] } : {}),
        },
      });
    });
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** A server that was killed could not remove the conversation copy of its last step. */
export async function removeStaleStepDirectories(): Promise<void> {
  const names = await readdir(os.tmpdir()).catch(() => []);
  for (const name of names.filter((entry) => entry.startsWith(DIRECTORY_PREFIX))) {
    const directory = path.join(os.tmpdir(), name);
    const info = await stat(directory).catch(() => null);
    if (!info?.isDirectory() || Date.now() - info.mtimeMs < STALE_DIRECTORY_MS) continue;
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
  }
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

/** Adapts single Claude steps to pi's streaming contract, which never throws. */
export function createClaudeStreamFn(resolve: () => Promise<{
  userId: string;
  model: string;
  effort: string;
  systemPrompt: string;
  tools: readonly PiTool[];
}>, runStep: typeof runClaudeStep = runClaudeStep): PiStreamFn {
  return (_model, context, streamOptions) => {
    const stream = createPiAssistantStream();
    const signal = streamOptions?.signal;
    const partial: PiAssistantMessage = {
      role: 'assistant',
      content: [],
      api: 'claude-code',
      provider: 'claude-code',
      model: '',
      usage: emptyPiUsage(),
      stopReason: 'stop',
      timestamp: Date.now(),
    };
    void (async () => {
      try {
        const selection = await resolve();
        partial.model = selection.model;
        stream.push({ type: 'start', partial });
        for (let attempt = 0; ; attempt += 1) {
          try {
            const result = await runStep({
              ...selection,
              messages: context.messages,
              signal,
              onText: (text) => {
                partial.content = text ? [{ type: 'text', text }] : [];
                stream.push({ type: 'text_delta', contentIndex: 0, delta: '', partial });
              },
            });
            const usesTools = result.content.some((block) => block.type === 'toolCall');
            const message: PiAssistantMessage = {
              ...partial,
              ...result,
              stopReason: usesTools ? 'toolUse' : 'stop',
            };
            stream.push({ type: 'done', reason: usesTools ? 'toolUse' : 'stop', message });
            return;
          } catch (error) {
            const passing = error instanceof MasterModelError && error.failure === 'busy';
            if (!passing || signal?.aborted || attempt >= RETRY_DELAYS_MS.length) throw error;
            await wait(RETRY_DELAYS_MS[attempt]!, signal);
          }
        }
      } catch (error) {
        const reason = signal?.aborted ? 'aborted' : 'error';
        stream.push({
          type: 'error',
          reason,
          error: {
            ...partial,
            stopReason: reason,
            errorMessage: error instanceof Error ? error.message : String(error),
          },
        });
      }
    })();
    return stream;
  };
}
