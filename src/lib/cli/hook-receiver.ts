import type { IncomingMessage, ServerResponse } from 'http';
import { resolvePaneToken } from '@/lib/terminal/pane-token-registry';
import { wsServer } from '@/lib/ws/server';
import {
  getSession,
  markCodexTerminalSession,
  markOpenCodeTerminalSession,
} from '@/lib/db/sessions';
import { sessionHistory } from '@/lib/session-history';
import logger from '@/lib/logger';
import { terminalManager } from '@/lib/terminal/shared-terminal-manager';
import { refreshSessionDiffStateInBackground } from '@/lib/git/session-diff-refresh';
import { applyImmediateSessionTitle } from '@/lib/session/immediate-session-title';
import {
  CLAUDE_LIFECYCLE_EVENTS,
  claudeHookLifecycleHasWorkingSubagents,
  endInterruptedClaudeHookTurn,
  mapClaudeHookLifecycle,
} from '@/lib/cli/providers/claude-code/terminal-hook-lifecycle';
import { classifyAskUserQuestionEvent } from '@/lib/cli/providers/claude-code/ask-user-question-status';
import {
  extractTerminalProviderSessionIdentity,
  readPersistedTerminalProviderSessionId,
} from '@/lib/terminal/provider-session-identity';
import { getTerminalProviderSessionForTesseraSession } from '@/lib/db/terminal-provider-sessions';
import { cliProviderRegistry } from '@/lib/cli/providers/registry';
import { observeTerminalProviderSession } from '@/lib/terminal/provider-session-observation';
import { classifyPermissionRequestEvent } from './permission-request-status';
import { getAgentEnvironment } from '@/lib/cli/spawn-cli';
import {
  classifyCodexHookOrigin,
  CODEX_LIFECYCLE_EVENTS,
  mapCodexHookLifecycle,
  type CodexHookOrigin,
} from '@/lib/cli/providers/codex/terminal-hook-lifecycle';
import {
  isCodexHookPayloadOnForeignPane,
  shouldIgnoreForeignCodexHookIdentity,
} from './providers/codex/terminal-hook-identity';
import { shouldIgnoreForeignClaudeHookIdentity } from './providers/claude-code/terminal-hook-identity';
import {
  reopenTerminalHookTurn,
  supportsTerminalGoal,
  terminalGoalTracker,
} from '@/lib/terminal/terminal-goal-service';
import type { TerminalGoalTarget } from '@/lib/terminal/terminal-goal-tracker';
import type { PaneTokenEntry } from '@/lib/terminal/pane-token-registry';
import { isActiveTerminalGoal } from '@/types/terminal-goal';

const MAX_BODY_BYTES = 1_000_000;
/**
 * How long a Stop waits for the goal tracker to read the transcript tail. The
 * CLI blocks on the hook's curl, so this stays well under its 2s max-time; the
 * read is incremental and normally finishes in milliseconds.
 */
const GOAL_STOP_READ_TIMEOUT_MS = 800;

export type TerminalSessionStatus = 'running' | 'completed' | 'input_required' | 'idle';

type MappedHookStatus = {
  status: TerminalSessionStatus;
  preview?: string;
  hasWorkingSubagents?: boolean;
};

/** Records and broadcasts one hook-derived state for a live pane. */
function publishSessionState(
  entry: PaneTokenEntry,
  sessionId: string,
  event: string,
  mapped: MappedHookStatus,
): void {
  const message = {
    type: 'session_state',
    sessionId,
    terminalId: entry.terminalId,
    status: mapped.status,
    hookEvent: event,
    ...(mapped.hasWorkingSubagents ? { hasWorkingSubagents: true } : {}),
    // 이 상태 발생시각. recordSessionState가 저장해 replay 때 같은 값을 실으므로
    // 클라의 알림 dedup 키가 재연결/재전송에도 안정적으로 같은 완료를 가리킨다.
    stateAt: Date.now(),
    ...(mapped.preview ? { preview: mapped.preview } : {}),
  } as const;
  // 죽었거나 미소유인 pane의 늦은 curl은 브로드캐스트하지 않는다 — 이미
  // runtime 종료로 idle 처리된 세션에 유령 running을 그리게 된다. 클라이언트
  // 재연결 replay에도 없는 상태라 한 번 그려지면 스스로 꺼질 길이 없다.
  if (terminalManager.recordSessionState(message, entry.userId)) {
    wsServer.sendToUser(entry.userId, message);
  }
}

function resolveGoalProviderSessionId(
  sessionId: string,
  observedProviderSessionId: string | undefined,
): string {
  if (observedProviderSessionId) return observedProviderSessionId;
  const bound = getTerminalProviderSessionForTesseraSession(sessionId)?.provider_session_id;
  if (bound) return bound;
  const session = getSession(sessionId);
  return session ? readPersistedTerminalProviderSessionId(session) ?? '' : '';
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms).unref?.();
  });
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { req.destroy(); reject(new Error('hook body too large')); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function readString(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function completedStatus(payload: Record<string, unknown>): { status: 'completed'; preview?: string } {
  return { status: 'completed', preview: readString(payload.last_assistant_message) || undefined };
}

/**
 * stock Claude Notification은 권한요청/elicitation/idle 등에 두루 발화한다.
 * 구조화 필드 notification_type을 우선 신뢰하고, 없을 때만 message 키워드로 폴백한다
 * (elicitation_dialog는 message에 'permission'/'approv'가 없어 키워드만으로는 놓친다).
 */
function classifyNotification(payload: Record<string, unknown>): { status: TerminalSessionStatus; preview?: string } | null {
  const notificationType = readString(payload.notification_type) || readString(payload.notificationType);
  const message = readString(payload.message) || readString(payload.title);
  if (notificationType === 'permission_prompt' || notificationType === 'elicitation_dialog') {
    return { status: 'input_required', preview: message || undefined };
  }
  // 구조화 필드가 없는 payload를 위한 폴백(권한요청 문구 키워드).
  const m = message.toLowerCase();
  if (m.includes('permission') || m.includes('approv')) {
    return { status: 'input_required', preview: message || undefined };
  }
  return null; // idle/기타 Notification은 상태 승격 안 함
}

/**
 * OpenCode AskUserQuestion(질문 대기) payload에서 질문 본문 preview를 뽑는다.
 * 플러그인이 opencode question.asked properties를 그대로 실어 보내므로, 알려진
 * 위치를 순서대로 시도한다(구조가 버전에 따라 달라도 상태 승격은 유지).
 */
function readAskUserQuestionPreview(payload: Record<string, unknown>): string | undefined {
  const direct = readString(payload.question) || readString(payload.preview) || readString(payload.title);
  if (direct) return direct;
  const question = payload.question;
  if (question && typeof question === 'object') {
    const text = readString((question as Record<string, unknown>).text)
      || readString((question as Record<string, unknown>).title);
    if (text) return text;
  }
  return undefined;
}

/** hook_event_name → 상태. null이면 상태 승격 안 함(idle Notification 등). */
function mapEventToStatus(
  event: string,
  payload: Record<string, unknown>,
): { status: TerminalSessionStatus; preview?: string } | null {
  // OpenCode 주입 플러그인은 권한 승인 대기(opencode permission.asked)와 질문 대기
  // (question.asked)를 각각 PermissionRequest / AskUserQuestion 훅으로 보낸다. 둘 다
  // 사용자 입력 대기(사이드바 노란 깜빡점)로 승격한다. codex/claude와 달리 opencode는
  // stock Notification을 안 내므로 이 두 훅이 유일한 input_required 신호다.
  const permissionRequest = classifyPermissionRequestEvent(event, payload);
  if (permissionRequest) return permissionRequest;
  switch (event) {
    case 'SessionStart':
      return { status: 'idle' };
    case 'UserPromptSubmit': // 옵션 이벤트. 등록 시 즉시 running.
    case 'PostToolUse':
      return { status: 'running' };
    case 'Stop':
      // stock Stop payload엔 assistant 텍스트가 없다. 포크 필드가 있으면만 preview로.
      return completedStatus(payload);
    case 'AskUserQuestion':
      return { status: 'input_required', preview: readAskUserQuestionPreview(payload) };
    case 'Notification':
      return classifyNotification(payload);
    default:
      return null;
  }
}

function mapClaudeEventToStatus(
  terminalId: string,
  event: string,
  payload: Record<string, unknown>,
): { status: TerminalSessionStatus; preview?: string } | null {
  const permissionRequest = classifyPermissionRequestEvent(event, payload);
  if (permissionRequest) return permissionRequest;
  // AskUserQuestion 질문 카드가 뜬 동안은 input_required(사이드바 노란 깜빡점),
  // 답변 제출(PostToolUse) 시 running 복귀. lifecycle tracker는 이 이벤트를 모른다.
  const askUserQuestion = classifyAskUserQuestionEvent(event, payload);
  if (askUserQuestion) return askUserQuestion;
  const lifecycle = mapClaudeHookLifecycle(terminalId, event, payload);
  if (lifecycle) {
    // Stop/StopFailure가 턴을 닫으면 assistant preview를 실어 완료로 보낸다.
    // (StopFailure payload엔 통상 텍스트가 없어 preview는 undefined가 된다.)
    if ((event === 'Stop' || event === 'StopFailure') && lifecycle.status === 'completed') {
      return completedStatus(payload);
    }
    return {
      ...lifecycle,
      ...(claudeHookLifecycleHasWorkingSubagents(terminalId)
        ? { hasWorkingSubagents: true }
        : {}),
    };
  }
  // lifecycle 소유 이벤트의 null은 "의도적 무시"(턴 종료 후 늦은 curl 등)다.
  // 범용 폴백이 PostToolUse→running으로 되살리면 tombstone이 무력화된다.
  if (CLAUDE_LIFECYCLE_EVENTS.has(event)) return null;
  return mapEventToStatus(event, payload);
}

/**
 * codex hook_event_name → 상태. claude와 별도 테이블(이벤트명·대기 신호가 다름).
 * codex는 blocked를 안 낸다: 사람 입력 경계(PermissionRequest)를 input_required로 보낸다.
 * PermissionRequest 훅은 결정을 반환하지 않으므로 codex 자체 승인 TUI가 xterm에 그대로 뜬다.
 */
function mapCodexEventToStatus(
  terminalId: string,
  event: string,
  payload: Record<string, unknown>,
  origin: CodexHookOrigin,
): { status: TerminalSessionStatus; preview?: string } | null {
  const permissionRequest = classifyPermissionRequestEvent(event, payload);
  const lifecycle = mapCodexHookLifecycle(terminalId, event, origin);
  if (lifecycle) {
    if (lifecycle.status === 'input_required') return permissionRequest;
    if (event === 'Stop' && lifecycle.status === 'completed') return completedStatus(payload);
    return lifecycle;
  }
  // A null from a lifecycle-owned event is an intentional rejection (normally
  // delayed child traffic after the lead Stop), not a reason to fall back to
  // the old event→running mapping.
  if (CODEX_LIFECYCLE_EVENTS.has(event)) return null;
  return permissionRequest;
}

/**
 * POST /__tessera/hook 처리. 인증은 strict(401/403), 앱 처리 실패는 fail-open(204)로
 * claude 훅을 깨지 않는다. (S1 단계에서는 상태를 로깅만 하고, broadcast는 S4에서 켠다.)
 */
export async function handleHookRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const send = (code: number) => { res.statusCode = code; res.end(); };

  // 1) 인증 — strict
  const token = readString(req.headers['x-tessera-pane-token']);
  if (!token) return send(401);
  const entry = resolvePaneToken(token);
  if (!entry) return send(403);

  // 2) 파싱/매핑 — 실패는 fail-open(204)
  try {
    const raw = await readBody(req);
    const payload = JSON.parse(raw) as Record<string, unknown>;
    const event = readString(payload.hook_event_name) || readString(payload.hookEventName);
    const isCodex = entry.providerId === 'codex';
    const isOpenCode = entry.providerId === 'opencode';
    // A `codex exec` started from a Claude/OpenCode pane inherits the pane token
    // and would otherwise be read as that pane's own provider (a phantom /fork).
    if (isCodexHookPayloadOnForeignPane(
      entry.providerId,
      readString(payload.transcript_path) || readString(payload.transcriptPath),
    )) {
      logger.debug({
        providerId: entry.providerId,
        terminalId: entry.terminalId,
        event,
      }, 'Codex hook from a foreign pane ignored');
      return send(204);
    }
    const activeSessionId = entry.sessionId
      ? terminalManager.getSessionIdForTerminal(entry.terminalId, entry.userId)
      : null;
    let sessionId = activeSessionId ?? entry.sessionId;
    // /clear is the one hook-driven identity transition explicitly admitted
    // by the foreign-identity guard, and older Codex versions omit its rollout
    // path. Treat that reset boundary as lead-owned without transcript probing.
    const isCodexClear = isCodex
      && event === 'SessionStart'
      && readString(payload.source) === 'clear';
    const codexOrigin = isCodex
      ? isCodexClear
        ? 'lead'
        : await classifyCodexHookOrigin(payload, await getAgentEnvironment(entry.userId))
      : 'lead';
    if (isCodex) {
      logger.debug({ terminalId: entry.terminalId, event, codexOrigin }, 'Classified Codex hook origin');
    }
    // A collaboration child inherits the lead's session_id. Observing that
    // child payload as a root identity can replace the pane's resume binding.
    const providerIdentity = isCodex && codexOrigin !== 'lead'
      ? null
      : extractTerminalProviderSessionIdentity(entry.providerId, payload);
    if (activeSessionId && providerIdentity) {
      const boundProviderSessionId = getTerminalProviderSessionForTesseraSession(activeSessionId)
        ?.provider_session_id;
      const isClaude = entry.providerId === 'claude-code';
      let expectedProviderSessionId = boundProviderSessionId;
      if ((isCodex || isClaude) && !expectedProviderSessionId) {
        const activeSession = getSession(activeSessionId);
        expectedProviderSessionId = activeSession
          ? readPersistedTerminalProviderSessionId(activeSession)
          : undefined;
      }
      if (isCodex && shouldIgnoreForeignCodexHookIdentity({
        expectedProviderSessionId,
        observedProviderSessionId: providerIdentity.providerSessionId,
        event,
        source: readString(payload.source),
      })) {
        logger.debug({
          providerId: entry.providerId,
          expectedProviderSessionId,
          observedProviderSessionId: providerIdentity.providerSessionId,
          terminalId: entry.terminalId,
          event,
        }, 'Foreign Codex hook identity ignored');
        return send(204);
      }
      const backgroundFork = boundProviderSessionId
        ? await cliProviderRegistry.getProvider(entry.providerId)
          .resolveBackgroundTerminalSessionFork?.({
            currentProviderSessionId: boundProviderSessionId,
            observedProviderSessionId: providerIdentity.providerSessionId,
            userId: entry.userId,
          }) ?? null
        : null;
      const discoveredInBackground = payload.tessera_session_activation === 'background'
        || Boolean(backgroundFork);
      // A conversation moved to the background has no fork link, only a daemon job.
      const handedOffToBackground = isClaude
        && !discoveredInBackground
        && Boolean(expectedProviderSessionId)
        && expectedProviderSessionId !== providerIdentity.providerSessionId
        && await cliProviderRegistry.getProvider(entry.providerId)
          .isTerminalConversationHeldInBackground?.({
            providerSessionId: providerIdentity.providerSessionId,
            userId: entry.userId,
          }) === true;
      if (isClaude && shouldIgnoreForeignClaudeHookIdentity({
        expectedProviderSessionId,
        observedProviderSessionId: providerIdentity.providerSessionId,
        event,
        source: readString(payload.source),
        handedOffToBackground,
      })) {
        logger.debug({
          providerId: entry.providerId,
          expectedProviderSessionId,
          observedProviderSessionId: providerIdentity.providerSessionId,
          terminalId: entry.terminalId,
          event,
          source: readString(payload.source),
        }, 'Foreign Claude hook identity ignored');
        return send(204);
      }
      const observation = observeTerminalProviderSession({
        pane: entry,
        identity: providerIdentity,
        activation: discoveredInBackground ? 'background' : 'active',
        // A fork out of a worktree runs in the origin checkout, so the child
        // must not inherit the parent's directory.
        ...(backgroundFork?.workDir ? { workDir: backgroundFork.workDir } : {}),
        // SessionStart(source=clear) is a conversation reset, not a branch of the
        // current one: the child starts empty and must be titled like a new session.
        ...(event === 'SessionStart' && readString(payload.source) === 'clear'
          ? { origin: 'reset' as const }
          : {}),
      });
      if (observation.ignored) return send(204);
      sessionId = observation.sessionId;
    }
    // `/goal` lives only in the transcript; every lead hook is a cue to read
    // what the CLI appended. Collaboration children write their own rollout.
    const goalProviderSessionId = sessionId
      && supportsTerminalGoal(entry.providerId)
      && (!isCodex || codexOrigin === 'lead')
      ? resolveGoalProviderSessionId(sessionId, providerIdentity?.providerSessionId)
      : '';
    const goalTarget: TerminalGoalTarget | null = sessionId && goalProviderSessionId
      ? {
          sessionId,
          terminalId: entry.terminalId,
          userId: entry.userId,
          providerId: entry.providerId,
          providerSessionId: goalProviderSessionId,
          transcriptPath: readString(payload.transcript_path) || readString(payload.transcriptPath) || null,
        }
      : null;
    const goalRead = goalTarget ? terminalGoalTracker.observe(goalTarget) : null;
    if (goalTarget && event === 'UserPromptSubmit') {
      terminalGoalTracker.noteUserPrompt(entry.userId, goalTarget.sessionId);
    }
    if (goalTarget && (event === 'UserPromptSubmit' || (isCodex && event === 'PreToolUse'))) {
      // A new prompt — or, for Codex, whose hooks are delivered in order, any
      // new tool call — means the work went on past a deferred Stop.
      terminalGoalTracker.noteActivity(entry.userId, goalTarget.sessionId);
    }

    if (sessionId && entry.providerId === 'claude-code') {
      // An interrupt is inferred from Escape by the terminal manager, so the hook
      // lifecycle only learns here that the turn is over.
      const current = terminalManager.getSessionStateForSession(sessionId, entry.userId);
      if (current?.hookEvent === 'InterruptFallback') {
        endInterruptedClaudeHookTurn(entry.terminalId, current.stateAt ?? Date.now());
      }
    }

    let mapped: MappedHookStatus | null = isCodex
      ? mapCodexEventToStatus(entry.terminalId, event, payload, codexOrigin)
      : isOpenCode
        ? mapEventToStatus(event, payload)
        : mapClaudeEventToStatus(entry.terminalId, event, payload);
    if (
      !mapped
      && goalTarget
      && isCodex
      && (event === 'PreToolUse' || event === 'PostToolUse')
      && isActiveTerminalGoal(terminalGoalTracker.getGoal(entry.userId, goalTarget.sessionId))
    ) {
      // A goal continuation turn starts without UserPromptSubmit, so the Stop
      // tombstone would swallow its whole activity.
      reopenTerminalHookTurn(entry.providerId, entry.terminalId);
      mapped = mapCodexEventToStatus(entry.terminalId, event, payload, codexOrigin);
    }
    const turnCompleted = mapped?.status === 'completed';
    if (goalTarget && goalRead && event === 'Stop' && mapped?.status === 'completed') {
      // While a goal is active the CLI may keep going after this Stop: Claude's
      // evaluator runs beside this hook, Codex starts a continuation turn.
      await Promise.race([goalRead, delay(GOAL_STOP_READ_TIMEOUT_MS)]);
      const baseline = terminalManager.getSessionStateForSession(goalTarget.sessionId, entry.userId);
      const deferred = mapped;
      const goalSessionId = goalTarget.sessionId;
      const held = terminalGoalTracker.holdCompletion(entry.userId, goalSessionId, {
        release: () => {
          // Something newer (interrupt, runtime exit, new prompt) already
          // replaced the state this Stop would have closed.
          if (terminalManager.getSessionStateForSession(goalSessionId, entry.userId) !== baseline) return;
          publishSessionState(entry, goalSessionId, event, deferred);
        },
        onContinue: () => reopenTerminalHookTurn(entry.providerId, entry.terminalId),
      });
      if (held) {
        logger.debug({ sessionId: goalSessionId, terminalId: entry.terminalId }, 'Stop deferred while goal is active');
        mapped = null;
      }
    }
    if (event === 'SessionStart' && sessionId && (!isCodex || codexOrigin === 'lead')) {
      if (isCodex) {
        // codex rollout id를 provider_state에 캡처(resume용) + launched 마커 + kind.
        markCodexTerminalSession(sessionId, readString(payload.session_id));
      } else if (isOpenCode) {
        // invocation plugin이 고정한 target id만 별도 키에 저장해 GUI session과 교차 resume하지 않는다.
        const providerSessionId = providerIdentity?.providerSessionId ?? '';
        if (providerSessionId) {
          markOpenCodeTerminalSession(sessionId, providerSessionId);
        }
      }
      terminalManager.refreshAppearanceRestartAvailability(sessionId, entry.userId);
    }
    // 첫 프롬프트에서 동기 로컬 제목을 즉시 적용한다. 같은 프롬프트를 history에도
    // 기록해 수동 제목 생성과 이전 대화 미리보기에 활용한다.
    if (event === 'UserPromptSubmit' && sessionId && (!isCodex || codexOrigin === 'lead')) {
      const prompt = readString(payload.prompt);
      if (prompt) {
        sessionHistory.recordUserMessage(sessionId, prompt);
        const titleUpdate = applyImmediateSessionTitle(sessionId, prompt);
        if (titleUpdate) {
          wsServer.sendToUser(entry.userId, {
            type: 'session_title_updated',
            sessionId,
            title: titleUpdate.title,
            previousTitle: titleUpdate.previousTitle,
            hasCustomTitle: false,
            silent: true,
          });
        }
      }
    }
    // 실제 턴 완료 시 마지막 답변을 기록하고 Git 상태를 갱신한다. Claude는 lead Stop 뒤에도
    // background child가 실행될 수 있으므로 mapped 상태를 완료 경계로 사용한다.
    if (turnCompleted && sessionId) {
      refreshSessionDiffStateInBackground(sessionId, entry.userId, 'terminal lifecycle completion');
      const answer = readString(payload.last_assistant_message);
      if (answer) {
        sessionHistory.recordServerMessage(sessionId, { type: 'message', role: 'assistant', content: answer });
        sessionHistory.flushSession(sessionId);
      }
    }
    if (mapped && sessionId) {
      publishSessionState(entry, sessionId, event, mapped);
    }
  } catch (err) {
    logger.debug({ err }, 'Terminal hook parse/dispatch skipped (fail-open)');
  }
  return send(204);
}
