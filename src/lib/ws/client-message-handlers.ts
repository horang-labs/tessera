import { v4 as uuidv4 } from 'uuid';
import type { ProviderMeta } from '@/lib/cli/providers/types';
import type { CliStatusEntry } from '@/lib/cli/connection-checker';
import { applySessionReplayEventsToStores } from '@/lib/chat/apply-session-replay-events';
import { restoreSessionReplay } from '@/lib/chat/restore-session-replay';
import { scheduleTerminalChatRefresh } from '@/lib/chat/terminal-chat-live-refresh';
import {
  finalizeInFlightTurn,
  startTurnInFlight,
  stopTurnInFlight,
} from '@/lib/chat/session-client-effects';
import { serverMessageToReplayEvents } from '@/lib/chat/server-message-to-replay-events';
import { useChatStore } from '@/stores/chat-store';
import { useBoardStore } from '@/stores/board-store';
import { getRenderedViewMode } from '@/lib/viewport/rendered-view-mode';
import { useTerminalSessionStore } from '@/stores/terminal-session-store';
import { useTerminalGoalStore } from '@/stores/terminal-goal-store';
import { useCommandStore } from '@/stores/command-store';
import { useGitPanelStore } from '@/stores/git-panel-store';
import { useNotificationStore } from '@/stores/notification-store';
import { useRateLimitStore } from '@/stores/rate-limit-store';
import { useSessionStore } from '@/stores/session-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useMasterStore } from '@/stores/master-store';
import { useSessionPrStore } from '@/stores/session-pr-store';
import { useSkillAnalysisStore } from '@/stores/skill-analysis-store';
import { useTaskStore } from '@/stores/task-store';
import { useTabStore } from '@/stores/tab-store';
import { useUsageStore } from '@/stores/usage-store';
import { useCollectionStore } from '@/stores/collection-store';
import { i18n } from '@/lib/i18n';
import type { ServerTransportMessage } from './message-types';
import { getClientId } from './client-id';
import { fetchWithClientId } from '@/lib/api/fetch-with-client-id';
import { captureTelemetryPromptTurnFinished } from '@/lib/telemetry/client';
import { invalidateProviderSessionOptionsClientCache } from '@/hooks/use-provider-session-options';
import { resolveVisibleWorkspaceSessionId } from '@/lib/session/active-workspace-session';
import { reconcileActiveSessionSurface } from '@/lib/session/reconcile-active-session-surface';
import { retireProjectViewSessionSurfaces } from '@/lib/projects/project-view-open-surfaces';
import {
  projectViewWorkspaceState,
  refreshProjectViewWorkspaceMutation,
} from '@/lib/projects/project-view-workspace-state-client';
import {
  completePendingTerminalRebound,
  getPendingTerminalRebound,
  isPendingTerminalReboundSource,
  listPendingTerminalReboundDestinations,
  recordPendingTerminalRebound,
  removePendingTerminalReboundSource,
  retainPendingTerminalRebounds,
  takePendingTerminalReboundsForDestination,
} from '@/lib/terminal/terminal-session-rebound-reservations';
import {
  beginSessionRestart,
  finishSessionRestart,
  isSessionRestarting,
} from '@/lib/session/session-restart-lifecycle';

interface HandleIncomingServerMessageOptions {
  msg: ServerTransportMessage;
  providersListCallbacks: Map<string, (providers: ProviderMeta[] | null) => void>;
  cliStatusCallbacks: Map<string, (results: CliStatusEntry[] | null | undefined) => void>;
  terminalPromptCallbacks?: Map<string, (result: TerminalPromptSubmitResult) => void>;
  wasReconnect: boolean;
}

export type TerminalPromptSubmitResult =
  | { accepted: true }
  | {
      accepted: false;
      reason: 'server' | 'connection' | 'timeout';
      message?: string;
    };

/**
 * Server rejections of a manual /compact. Each one means no compaction started,
 * so an optimistically opened compacting bar has to be closed.
 * @see compactSessionFromWebSocket
 */
const COMPACT_REQUEST_ERROR_CODES = new Set([
  'session_compact_in_progress',
  'session_compact_unavailable',
  'session_compact_failed',
]);

function getVisibleWorkspaceSessionId(activeSessionId: string | null): string | null {
  const boardState = useBoardStore.getState();
  const settingsState = useSettingsStore.getState();
  return resolveVisibleWorkspaceSessionId({
    activeSessionId,
    peekSessionId: boardState.peekSessionId,
    // The rendered mode, so this agrees with what chat-layout passes for the
    // same screen — a phone renders the list and has no peek layout.
    isKanbanPeekLayout:
      getRenderedViewMode() === 'board'
      && settingsState.settings.kanbanSessionOpenMode === 'peek'
      && !settingsState.sidebarCollapsed,
  });
}

export function handleIncomingServerMessage({
  msg,
  providersListCallbacks,
  cliStatusCallbacks,
  terminalPromptCallbacks = new Map(),
  wasReconnect,
}: HandleIncomingServerMessageOptions): { wasReconnect: boolean } {
  const chatStore = useChatStore.getState();
  const sessionStore = useSessionStore.getState();

  switch (msg.type) {
    case 'session_created':
      addCreatedSession(msg, sessionStore);
      return { wasReconnect };

    case 'session_started':
      sessionStore.markSessionRunning(msg.sessionId, msg.sessionId, {
        model: msg.model,
        reasoningEffort: msg.reasoningEffort,
        serviceTier: msg.serviceTier,
        fastMode: msg.fastMode,
        sessionMode: msg.sessionMode,
        accessMode: msg.accessMode,
      });
      useTaskStore.getState().setLinkedSessionRunning(msg.sessionId, true);
      return { wasReconnect };

    case 'session_closed':
      sessionStore.removeSession(msg.sessionId);
      useTerminalSessionStore.getState().clearSession(msg.sessionId);
      useTerminalGoalStore.getState().clearSession(msg.sessionId);
      chatStore.clearSession(msg.sessionId);
      useUsageStore.getState().clearUsage(msg.sessionId);
      useCommandStore.getState().clearSession(msg.sessionId);
      useSessionPrStore.getState().clearSession(msg.sessionId);
      return { wasReconnect };

    case 'session_stopped': {
      const stoppedSession = projectViewWorkspaceState.resolveSession(msg.sessionId);
      const stoppedKind = stoppedSession?.kind
        ?? useTaskStore.getState().getTaskBySessionId(msg.sessionId)?.sessions
          .find((session) => session.id === msg.sessionId)?.kind;
      sessionStore.markSessionStopped(msg.sessionId);
      useTaskStore.getState().setLinkedSessionRunning(msg.sessionId, false);
      finalizeInFlightTurn(msg.sessionId, { clearPrompt: true });
      void captureTelemetryPromptTurnFinished(msg.sessionId, 'stopped');
      // The session was stopped, so any workflow still flagged running can no
      // longer emit its terminal task_notification — settle it instead of
      // leaving the card spinning forever.
      chatStore.settleRunningWorkflows(msg.sessionId, 'failed');
      chatStore.setTodoSnapshot(msg.sessionId, []);
      // A stopped or dead CLI never closes a compaction it had opened.
      chatStore.setCompacting(msg.sessionId, null);
      sessionStore.setSessionWorkflowRunning(msg.sessionId, false);
      useCommandStore.getState().clearSession(msg.sessionId);
      // PTY surfaces retire on terminal_session_runtime so a provider session
      // rebound can transfer the existing panel first. GUI sessions have no
      // later runtime event, so stopping one must retire its surface here.
      if (stoppedKind && stoppedKind !== 'terminal' && !isSessionRestarting(msg.sessionId)) {
        retireProjectViewSessionSurfaces(msg.sessionId);
      }
      return { wasReconnect };
    }

    case 'session_restarting':
      beginSessionRestart(msg.sessionId);
      finalizeInFlightTurn(msg.sessionId, { clearPrompt: true });
      void captureTelemetryPromptTurnFinished(msg.sessionId, 'stopped');
      chatStore.settleRunningWorkflows(msg.sessionId, 'failed');
      chatStore.setTodoSnapshot(msg.sessionId, []);
      chatStore.setCompacting(msg.sessionId, null);
      sessionStore.setSessionWorkflowRunning(msg.sessionId, false);
      useCommandStore.getState().clearSession(msg.sessionId);
      return { wasReconnect };

    case 'session_restarted':
      finishSessionRestart(msg.sessionId, true);
      return { wasReconnect };

    case 'session_restart_failed':
      finishSessionRestart(msg.sessionId, false, msg.message);
      sessionStore.markSessionStopped(msg.sessionId);
      useTaskStore.getState().setLinkedSessionRunning(msg.sessionId, false);
      useNotificationStore.getState().showToast(msg.message, 'error');
      return { wasReconnect };

    case 'replay_events':
      sessionStore.touchSessionActivity(msg.sessionId, getLatestReplayEventTimestamp(msg.events));
      if (shouldStartTurnFromReplayEvents(sessionStore, msg.sessionId, msg.events)) {
        startTurnInFlight(msg.sessionId);
        sessionStore.updateSessionStatus(msg.sessionId, 'running');
      }
      applySessionReplayEventsToStores(msg.sessionId, msg.events);
      return { wasReconnect };

    case 'tool_progress':
      // Live-only liveness tick for an in-flight tool card; not persisted,
      // not a replay event — just patch the running card's progress.
      chatStore.updateToolCallProgress(msg.sessionId, msg.toolUseId, {
        elapsedTimeSeconds: msg.elapsedTimeSeconds,
        ...(msg.heartbeat !== undefined ? { heartbeat: msg.heartbeat } : {}),
        ...(msg.taskId !== undefined ? { taskId: msg.taskId } : {}),
      });
      return { wasReconnect };

    case 'notification':
      sessionStore.touchSessionActivity(msg.sessionId);
      handleNotificationMessage(msg, getVisibleWorkspaceSessionId(sessionStore.activeSessionId));
      if (msg.event === 'completed') {
        finalizeInFlightTurn(msg.sessionId, { clearPrompt: true });
        void captureTelemetryPromptTurnFinished(msg.sessionId, 'success');
        sessionStore.updateSessionStatus(msg.sessionId, 'completed');
      } else if (msg.event === 'input_required') {
        stopTurnInFlight(msg.sessionId);
        void captureTelemetryPromptTurnFinished(msg.sessionId, 'input_required');
        sessionStore.updateSessionStatus(msg.sessionId, 'running');
      }
      applySessionReplayEventsToStores(
        msg.sessionId,
        serverMessageToReplayEvents(msg),
      );
      return { wasReconnect };

    case 'session_state': {
      // 유령 running 방지는 store의 runtimeExited 마커가 담당한다. 세션 목록의
      // isRunning으로 여기서 드롭하면, 목록이 낡아 있는 동안(HTTP refetch 전)
      // 도착한 진짜 running이 영구 유실된다 — session_state는 hook 이벤트
      // 시점에만 push되고 재전송이 없다.
      const changed = useTerminalSessionStore.getState().applySessionState(msg);
      // 이 세션을 읽기 전용 채팅으로 보고 있으면 transcript를 다시 읽는다. 상태가
      // 안 바뀐 훅(도구 연타 중의 running)도 대화는 늘어나므로 changed와 무관하게
      // 건다 — 내부에서 debounce되고, 채팅 뷰가 아니면 즉시 반환한다.
      scheduleTerminalChatRefresh(msg.sessionId);
      if (changed && msg.status === 'running') {
        const location = useTabStore.getState().findSessionLocation(msg.sessionId);
        if (location) useTabStore.getState().pinTab(location.tabId);
      }
      if (changed && (msg.status === 'completed' || msg.status === 'input_required')) {
        const result = msg.status === 'completed' ? 'success' : 'input_required';
        void captureTelemetryPromptTurnFinished(msg.sessionId, result);
        void captureTelemetryPromptTurnFinished(msg.terminalId, result);
        void handleTerminalSessionStateMessage(
          msg,
          getVisibleWorkspaceSessionId(sessionStore.activeSessionId),
        );
      }
      return { wasReconnect };
    }

    case 'terminal_goal':
      useTerminalGoalStore.getState().applyGoal(msg.sessionId, msg.goal);
      return { wasReconnect };

    case 'terminal_goal_history':
      useTerminalGoalStore.getState().setHistory(msg.sessionId, msg.history);
      return { wasReconnect };

    case 'terminal_goal_ended_snapshot':
      useTerminalGoalStore.getState().setEndedSnapshot(msg.goals);
      return { wasReconnect };

    case 'terminal_session_runtime':
      sessionStore.setSessionRunning(msg.sessionId, msg.running);
      useTaskStore.getState().setLinkedSessionRunning(msg.sessionId, msg.running);
      if (msg.running) {
        removePendingTerminalReboundSource(msg.terminalId, msg.sessionId);
        useTerminalSessionStore.getState().markRuntimeStarted(msg.sessionId);
      } else {
        useTerminalSessionStore.getState().markRuntimeStopped(msg.sessionId);
        // A goal only steers a live CLI; the server stops tracking it too.
        useTerminalGoalStore.getState().clearSession(msg.sessionId);
        cancelPendingTerminalReboundsForDestination(msg.sessionId);
        if (!isSessionRestarting(msg.sessionId)) {
          retireStoppedTerminalSessionSurface(msg.sessionId);
        }
      }
      return { wasReconnect };

    case 'terminal_session_rebound':
      applyTerminalSessionRebound(msg.terminalId, msg.previousSessionId, msg.sessionId);
      return { wasReconnect };

    case 'terminal_session_runtime_snapshot': {
      const authoritativeReboundTerminalIds = new Set(
        (msg.reboundSessions ?? []).map((rebound) => rebound.terminalId),
      );
      retainPendingTerminalRebounds(authoritativeReboundTerminalIds);
      for (const rebound of msg.reboundSessions ?? []) {
        recordTerminalSessionRebound(
          rebound.terminalId,
          rebound.previousSessionId,
          rebound.sessionId,
        );
      }
      for (const terminalId of authoritativeReboundTerminalIds) {
        applyOrLoadPendingTerminalRebound(terminalId);
      }
      sessionStore.applyTerminalRuntimeSnapshot(msg.activeSessionIds);
      const activeTerminalIds = new Set(msg.activeSessionIds);
      for (const destinationSessionId of listPendingTerminalReboundDestinations()) {
        if (!activeTerminalIds.has(destinationSessionId)) {
          cancelPendingTerminalReboundsForDestination(destinationSessionId);
        }
      }
      for (const sessionId of msg.activeSessionIds) {
        useTerminalSessionStore.getState().markRuntimeStarted(sessionId);
      }
      // terminal-session-store에 이미 hook 상태가 있는 세션은 세션 목록(projects)
      // 로드 전이라도 snapshot 기준으로 정리한다 — 연결 직후에는 projects가 아직
      // 비어 있어 아래 순회가 아무것도 강등하지 못한다.
      for (const sessionId of Object.keys(useTerminalSessionStore.getState().bySessionId)) {
        if (!activeTerminalIds.has(sessionId)) {
          useTerminalSessionStore.getState().markRuntimeStopped(sessionId);
        }
      }
      for (const session of projectViewWorkspaceState.getCanonicalSessions()) {
        // 생성 중인 낙관적 세션(temp-)은 서버 스냅샷에 있을 수 없다 — 여기서
        // retire하면 POST 왕복 중 WS 재연결이 생성 중인 탭을 닫아버린다.
        if (session.id.startsWith('temp-')) continue;
        if (session.kind !== 'terminal') continue;
        const isActive = activeTerminalIds.has(session.id);
        useTaskStore.getState().setLinkedSessionRunning(session.id, isActive);
        if (isActive) continue;
        useTerminalSessionStore.getState().markRuntimeStopped(session.id);
        if (isPendingTerminalReboundSource(session.id)) continue;
        // This is also the first snapshot after an Electron/server cold start.
        // Keep persisted PTY surfaces so their retained TerminalPanel can
        // recreate and resume the runtime. A live exit still retires through
        // terminal_session_runtime.
      }
      return { wasReconnect };
    }

    case 'interactive_prompt':
      sessionStore.touchSessionActivity(msg.sessionId);
      handleInteractivePromptMessage(
        msg,
        getVisibleWorkspaceSessionId(sessionStore.activeSessionId),
      );
      return { wasReconnect };

    // The message was accepted, but its CLI is held until the worktree's
    // blocking preparation finishes. Only sent when a message actually waits.
    case 'session_awaiting_preparation':
      chatStore.setAwaitingPreparation(msg.sessionId, true);
      return { wasReconnect };

    case 'session_preparation_settled':
      chatStore.setAwaitingPreparation(msg.sessionId, false);
      return { wasReconnect };

    case 'error': {
      const errRequestId = 'requestId' in msg ? (msg as { requestId?: string }).requestId : undefined;
      if (errRequestId && terminalPromptCallbacks.has(errRequestId)) {
        const callback = terminalPromptCallbacks.get(errRequestId);
        terminalPromptCallbacks.delete(errRequestId);
        callback?.({
          accepted: false,
          reason: 'server',
          message: msg.message,
        });
        return { wasReconnect };
      }
      if (errRequestId && providersListCallbacks.has(errRequestId)) {
        providersListCallbacks.get(errRequestId)?.(null);
        providersListCallbacks.delete(errRequestId);
      }
      if (errRequestId && cliStatusCallbacks.has(errRequestId)) {
        // `null` is reserved for an actual WebSocket disconnect. A request
        // failure is `undefined` so the UI can keep its last good observation
        // and report a probe error instead of claiming the socket disconnected.
        cliStatusCallbacks.get(errRequestId)?.(undefined);
        cliStatusCallbacks.delete(errRequestId);
      }
      console.error('WebSocket error:', msg);
      useNotificationStore.getState().showToast(
        msg.message || 'An error occurred',
        'error',
      );
      if (msg.sessionId) {
        stopTurnInFlight(msg.sessionId);
        void captureTelemetryPromptTurnFinished(msg.sessionId, 'failed');
        // The compacting bar is opened optimistically for providers that only
        // report a finished compaction (Codex). If the server refused the
        // request there is no completion event coming, so close it here rather
        // than leave the bar up until the staleness cutoff.
        if (COMPACT_REQUEST_ERROR_CODES.has(msg.code)) {
          chatStore.setCompacting(msg.sessionId, null);
        }
      }
      return { wasReconnect };
    }

    case 'cli_down':
      if (isSessionRestarting(msg.sessionId)) return { wasReconnect };
      applySessionReplayEventsToStores(msg.sessionId, serverMessageToReplayEvents(msg));
      finalizeInFlightTurn(msg.sessionId, { clearPrompt: true });
      void captureTelemetryPromptTurnFinished(msg.sessionId, 'failed');
      // The CLI parser now synthesizes a failed workflow_event on exit
      // (protocol-parser.handleProcessExit), which is the durable fix. This
      // in-memory settle is a belt-and-suspenders backup covering the rare case
      // where that event is missed/reordered, so the live view never shows a
      // card spinning past the session's death.
      chatStore.settleRunningWorkflows(msg.sessionId, 'failed');
      chatStore.setTodoSnapshot(msg.sessionId, []);
      // A stopped or dead CLI never closes a compaction it had opened.
      chatStore.setCompacting(msg.sessionId, null);
      sessionStore.setSessionWorkflowRunning(msg.sessionId, false);
      sessionStore.updateSessionStatus(msg.sessionId, 'error');
      chatStore.addMessage(msg.sessionId, {
        id: uuidv4(),
        type: 'text',
        role: 'system',
        content: i18n.t('chat.sessionStopped', { exitCode: msg.exitCode, message: msg.message }),
        timestamp: new Date().toISOString(),
      });
      return { wasReconnect };

    case 'session_history':
      restoreSessionReplay(msg.sessionId, {
        messages: msg.messages,
        usage: msg.usage,
        contextUsage: msg.contextUsage,
        activeInteractivePrompt: msg.activeInteractivePrompt,
        todoSnapshot: msg.todoSnapshot,
      });
      return { wasReconnect };

    case 'session_list':
      return {
        wasReconnect: handleSessionListMessage(msg, wasReconnect),
      };

    case 'unread_cleared':
      sessionStore.clearUnreadCount(msg.sessionId);
      useNotificationStore.getState().markSessionAsRead(msg.sessionId);
      return { wasReconnect };

    case 'rate_limit_update':
      useRateLimitStore.getState().updateRateLimit({
        providerId: msg.providerId,
        windows: msg.windows,
        limitId: msg.limitId,
        limitName: msg.limitName,
        planType: msg.planType,
        updatedAt: msg.updatedAt,
      });
      return { wasReconnect };

    case 'model_config_updated':
      invalidateProviderSessionOptionsClientCache(msg.providerId);
      return { wasReconnect };

    case 'commands_ready':
    case 'commands_list':
      useCommandStore.getState().setCommands(msg.sessionId, msg.commands);
      return { wasReconnect };

    case 'skills_changed':
      useCommandStore.getState().invalidateSession(msg.sessionId);
      return { wasReconnect };

    case 'providers_list':
      providersListCallbacks.get(msg.requestId)?.(msg.providers);
      providersListCallbacks.delete(msg.requestId);
      return { wasReconnect };

    case 'cli_status_result':
      cliStatusCallbacks.get(msg.requestId)?.(msg.results);
      cliStatusCallbacks.delete(msg.requestId);
      return { wasReconnect };

    case 'terminal_prompt_accepted': {
      const callback = terminalPromptCallbacks.get(msg.requestId);
      if (!callback) return { wasReconnect };
      terminalPromptCallbacks.delete(msg.requestId);
      callback({ accepted: true });
      return { wasReconnect };
    }

    case 'skill_analysis_progress':
      useSkillAnalysisStore.getState().handleProgress(msg);
      return { wasReconnect };

    case 'session_title_updated':
      handleSessionTitleUpdatedMessage(msg);
      return { wasReconnect };

    case 'session_title_generation':
      sessionStore.setGeneratingTitle(msg.sessionId, msg.isGenerating);
      return { wasReconnect };

    case 'worktree_diff_stats':
      sessionStore.applyDiffStatsUpdate(msg.sessionIds, msg.stats ?? null, msg.workDir);
      useTaskStore.getState().applyDiffStatsUpdate(msg.taskIds, msg.stats ?? null);
      if (msg.autoPromotedTaskIds?.length) {
        useTaskStore.getState().applyWorkflowStatusPromotions(msg.autoPromotedTaskIds);
      }
      return { wasReconnect };

    case 'task_pr_status_update':
      useTaskStore.getState().applyPrStatusUpdate(
        msg.taskId,
        msg.prStatus,
        msg.prStatusKnown,
        msg.prUnsupported,
        msg.remoteBranchExists,
        msg.workflowStatus,
      );
      return { wasReconnect };

    case 'session_pr_status_update':
      useSessionPrStore.getState().applyPrStatusUpdate(
        msg.sessionId,
        msg.prStatus,
        msg.prStatusKnown,
        msg.prUnsupported,
        msg.remoteBranchExists,
      );
      return { wasReconnect };

    case 'session_mutated':
      if (msg.originClientId && msg.originClientId === getClientId()) {
        return { wasReconnect };
      }
      if (msg.sessionId && msg.archived !== undefined) {
        projectViewWorkspaceState.applySessionArchiveMutation(msg.sessionId, msg.archived);
      }
      if (msg.sessionId && msg.titleChange?.source === 'agent') {
        useNotificationStore.getState().showSessionTitleChangeToast({
          sessionId: msg.sessionId,
          label: sessionStore.projects.find((p) => p.sessions.some((s) => s.id === msg.sessionId))?.displayName,
          previousTitle: msg.titleChange.previousTitle,
          previousPinned: msg.titleChange.previousPinned,
          title: msg.titleChange.title,
        });
      }
      void refreshProjectViewWorkspaceMutation(msg);
      return { wasReconnect };

    case 'task_mutated':
      if (msg.originClientId && msg.originClientId === getClientId()) {
        return { wasReconnect };
      }
      if (msg.taskId && (
        msg.title !== undefined
        || msg.workflowStatus !== undefined
        || msg.preparationStatus !== undefined
        || msg.archived !== undefined
      )) {
        projectViewWorkspaceState.applyTaskMutation({
          taskId: msg.taskId,
          sessionId: msg.sessionId,
          ...(msg.title !== undefined && { title: msg.title }),
          ...(msg.workflowStatus !== undefined && { workflowStatus: msg.workflowStatus }),
          ...(msg.preparationStatus !== undefined && {
            preparationStatus: msg.preparationStatus,
          }),
          ...(msg.archived !== undefined && { archived: msg.archived }),
        });
      }
      void refreshProjectViewWorkspaceMutation(msg);
      return { wasReconnect };

    case 'collection_mutated':
      if (msg.originClientId && msg.originClientId === getClientId()) {
        return { wasReconnect };
      }
      void useCollectionStore.getState().loadCollections(msg.projectId, { force: true, setCurrent: false });
      return { wasReconnect };

    case 'git_panel_state':
      useGitPanelStore.getState().applyGitPanelData(msg.sessionId, msg.data);
      if (msg.data.diffStats !== undefined) {
        sessionStore.applyDiffStatsUpdate([msg.sessionId], msg.data.diffStats ?? null);
        if (msg.data.taskId) {
          useTaskStore.getState().applyDiffStatsUpdate(
            [msg.data.taskId],
            msg.data.diffStats ?? null,
          );
        }
      }
      return { wasReconnect };

    default:
      return { wasReconnect };
  }
}

function applyTerminalSessionRebound(
  terminalId: string,
  previousSessionId: string,
  sessionId: string,
): void {
  recordTerminalSessionRebound(terminalId, previousSessionId, sessionId);
  applyOrLoadPendingTerminalRebound(terminalId);
}

function recordTerminalSessionRebound(
  terminalId: string,
  previousSessionId: string,
  sessionId: string,
): void {
  recordPendingTerminalRebound(terminalId, previousSessionId, sessionId);
  const terminalStore = useTerminalSessionStore.getState();
  terminalStore.rebindSessionState(previousSessionId, sessionId, terminalId);
  useSessionStore.getState().setSessionRunning(previousSessionId, false);
}

function applyOrLoadPendingTerminalRebound(terminalId: string): void {
  if (tryApplyPendingTerminalRebound(terminalId)) {
    return;
  }
  void Promise.resolve(useSessionStore.getState().loadProjects()).then(
    () => { tryApplyPendingTerminalRebound(terminalId); },
    () => {},
  );
}

function tryApplyPendingTerminalRebound(terminalId: string): boolean {
  const pending = getPendingTerminalRebound(terminalId);
  if (!pending) return true;
  const terminalState = useTerminalSessionStore.getState()
    .bySessionId[pending.destinationSessionId];
  if (terminalState?.runtimeExited) {
    cancelPendingTerminalReboundsForDestination(pending.destinationSessionId);
    return true;
  }
  const sessionStore = useSessionStore.getState();
  if (!projectViewWorkspaceState.resolveSession(pending.destinationSessionId)) return false;

  useTabStore.getState().rebindSessionSurface(
    [...pending.sourceSessionIds],
    pending.destinationSessionId,
  );
  sessionStore.setSessionRunning(pending.destinationSessionId, true);
  completePendingTerminalRebound(terminalId);
  if (useSessionStore.getState().activeSessionId === pending.destinationSessionId) {
    reconcileActiveSessionSurface(pending.destinationSessionId);
  }
  return true;
}

function cancelPendingTerminalReboundsForDestination(sessionId: string): void {
  for (const { pending } of takePendingTerminalReboundsForDestination(sessionId)) {
    for (const sourceSessionId of pending.sourceSessionIds) {
      retireStoppedTerminalSessionSurface(sourceSessionId);
    }
  }
}

function retireStoppedTerminalSessionSurface(sessionId: string): void {
  const session = projectViewWorkspaceState.resolveSession(sessionId);
  if (session?.kind !== 'terminal' || session.archived) return;
  retireProjectViewSessionSurfaces(sessionId);
}

function replayEventsIndicateActiveTurn(
  events: Extract<ServerTransportMessage, { type: 'replay_events' }>['events'],
): boolean {
  return events.some((event) => {
    switch (event.type) {
      case 'user_message':
      case 'assistant_message':
      case 'assistant_message_chunk':
      case 'thinking_start':
      case 'thinking_delta':
        return true;
      case 'progress_hook':
        return event.hookEvent === 'waiting_for_task' || event.progressType === 'waiting_for_task';
      case 'tool_call':
        return event.status === 'running';
      case 'interactive_prompt_response':
        return true;
      default:
        return false;
    }
  });
}

function getLatestReplayEventTimestamp(
  events: Extract<ServerTransportMessage, { type: 'replay_events' }>['events'],
): string | undefined {
  let latest: string | undefined;
  for (const event of events) {
    if (!event.timestamp) continue;
    if (!latest || event.timestamp > latest) {
      latest = event.timestamp;
    }
  }
  return latest;
}

function shouldStartTurnFromReplayEvents(
  sessionStore: ReturnType<typeof useSessionStore.getState>,
  sessionId: string,
  events: Extract<ServerTransportMessage, { type: 'replay_events' }>['events'],
): boolean {
  if (!replayEventsIndicateActiveTurn(events)) {
    return false;
  }

  // A completed background session may receive a late replay chunk after the
  // completion notification. Keep the unread notification as the visible state
  // until the user opens or marks the session as read.
  if (projectViewWorkspaceState.isSessionUnread(sessionId)) {
    return false;
  }

  return true;
}

function addCreatedSession(
  msg: Extract<ServerTransportMessage, { type: 'session_created' }>,
  sessionStore: ReturnType<typeof useSessionStore.getState>,
): void {
  const totalSessions = projectViewWorkspaceState.getCanonicalSessions().length;
  const isRestoringExistingSurface = Boolean(
    useTabStore.getState().findSessionSurface(msg.sessionId),
  );
  // Session exists in DB but has no backing runtime yet. GUI sessions start on
  // first input; PTY sessions start when their terminal view is first opened.
  sessionStore.addSession({
    id: msg.sessionId,
    title: i18n.t('chat.sessionDefaultTitle', { count: totalSessions + 1 }),
    projectDir: msg.projectId,
    originProjectId: msg.projectId,
    workDir: msg.workDir,
    isRunning: false,
    hasStarted: false,
    status: msg.kind === 'terminal' ? 'stopped' : 'starting',
    createdAt: new Date().toISOString(),
    lastModified: new Date().toISOString(),
    archived: false,
    kind: msg.kind,
    provider: msg.provider,
    model: msg.model,
    reasoningEffort: msg.reasoningEffort,
    serviceTier: msg.serviceTier,
    fastMode: msg.fastMode,
    sessionMode: msg.sessionMode,
    accessMode: msg.accessMode,
    sortOrder: 0,
  }, { activate: !isRestoringExistingSurface });
}

function handleNotificationMessage(
  msg: Extract<ServerTransportMessage, { type: 'notification' }>,
  activeSessionId: string | null,
): void {
  const notificationStore = useNotificationStore.getState();
  const sessionStore = useSessionStore.getState();

  if (msg.sessionId !== activeSessionId) {
    notificationStore.addNotification({
      sessionId: msg.sessionId,
      type: msg.event === 'completed' ? 'completed' : 'input_required',
      preview: msg.preview,
      actions: msg.actions,
    });
    sessionStore.incrementUnreadCount(msg.sessionId);
    return;
  }

  notificationStore.playSound();
}

async function handleTerminalSessionStateMessage(
  msg: Extract<ServerTransportMessage, { type: 'session_state' }>,
  activeSessionId: string | null,
): Promise<void> {
  // The Master hears about its own Sessions and tells the user what matters.
  if (await useMasterStore.getState().isFollowing(msg.sessionId, msg.stateAt ?? undefined)) return;
  const notificationStore = useNotificationStore.getState();
  if (msg.sessionId === activeSessionId) {
    notificationStore.playSound();
    return;
  }

  const added = notificationStore.addNotification({
    sessionId: msg.sessionId,
    type: msg.status === 'completed' ? 'completed' : 'input_required',
    preview: msg.preview
      ?? (msg.status === 'completed'
        ? 'Terminal task completed'
        : 'Terminal is waiting for input'),
    dedupKey: msg.stateAt != null
      ? `${msg.sessionId}:${msg.status}:${msg.stateAt}`
      : undefined,
  });
  if (added) useSessionStore.getState().incrementUnreadCount(msg.sessionId);
}

function handleInteractivePromptMessage(
  msg: Extract<ServerTransportMessage, { type: 'interactive_prompt' }>,
  activeSessionId: string | null,
): void {
  stopTurnInFlight(msg.sessionId);
  applySessionReplayEventsToStores(msg.sessionId, serverMessageToReplayEvents(msg));

  if (msg.sessionId === activeSessionId) {
    return;
  }

  const notificationStore = useNotificationStore.getState();
  const isAskUserQuestion = msg.promptType === 'ask_user_question';
  const isPlanApproval = msg.promptType === 'plan_approval';
  notificationStore.addNotification({
    sessionId: msg.sessionId,
    type: isPlanApproval ? 'plan_approval' : isAskUserQuestion ? 'ask_user_question' : 'permission_request',
    preview: isPlanApproval
      ? i18n.t('notifications.planApprovalWaiting')
      : isAskUserQuestion
        ? (msg.data.questions?.[0]?.question ?? i18n.t('notifications.questionWaiting'))
        : i18n.t('notifications.permissionWaiting', { tool: msg.data.toolName ?? 'Tool' }),
  });
  useSessionStore.getState().incrementUnreadCount(msg.sessionId);
}

function handleSessionListMessage(
  msg: Extract<ServerTransportMessage, { type: 'session_list' }>,
  wasReconnect: boolean,
): boolean {
  const generatingSessionIds: string[] = [];
  const titleGeneratingSessionIds = msg.titleGeneratingSessionIds ?? [];
  const chatStore = useChatStore.getState();
  useSessionStore.getState().applyGuiRuntimeSnapshot(
    msg.sessions.map((session) => session.id),
  );
  for (const session of msg.sessions || []) {
    const hasActivePrompt = Boolean(session.activeInteractivePrompt);
    if ('activeInteractivePrompt' in session) {
      chatStore.setActiveInteractivePrompt(session.id, session.activeInteractivePrompt ?? null);
      if (hasActivePrompt) {
        stopTurnInFlight(session.id);
      }
    }
    if ('todoSnapshot' in session) {
      chatStore.setTodoSnapshot(session.id, session.todoSnapshot ?? []);
    }
    if (session.isGenerating && !hasActivePrompt) {
      generatingSessionIds.push(session.id);
    } else if (!hasActivePrompt) {
      stopTurnInFlight(session.id);
    }
  }

  if (generatingSessionIds.length > 0) {
    chatStore.setTurnsInFlight(generatingSessionIds);
  }
  useSessionStore.getState().setGeneratingTitleIds(titleGeneratingSessionIds);

  if (msg.sessions.length > 0 && wasReconnect) {
    useNotificationStore.getState().showToast(
      i18n.t('notifications.runningCliProcesses', { count: msg.sessions.length }),
      'warning',
    );
  }

  return false;
}

function handleSessionTitleUpdatedMessage(
  msg: Extract<ServerTransportMessage, { type: 'session_title_updated' }>,
): void {
  const sessionStore = useSessionStore.getState();
  const previousTitle = msg.previousTitle;
  const nextTitle = msg.title;

  sessionStore.updateSessionTitle(msg.sessionId, nextTitle, msg.hasCustomTitle ?? true);
  useTaskStore.getState().syncLinkedTaskTitle(msg.sessionId, nextTitle);
  if (msg.silent) {
    return;
  }
  useNotificationStore.getState().showToastWithAction(
    `"${nextTitle}"`,
    'success',
    {
      label: 'Undo',
      onClick: () => {
        sessionStore.updateSessionTitle(msg.sessionId, previousTitle, false);
        useTaskStore.getState().syncLinkedTaskTitle(msg.sessionId, previousTitle);
        fetchWithClientId(`/api/sessions/${msg.sessionId}/rename`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: previousTitle }),
        })
          .then((response) => {
            if (!response.ok) {
              throw new Error('rename failed');
            }
          })
          .catch(() => {
            sessionStore.updateSessionTitle(msg.sessionId, nextTitle, true);
            useTaskStore.getState().syncLinkedTaskTitle(msg.sessionId, nextTitle);
            useNotificationStore.getState().showToast('Failed to undo title', 'error');
          });
      },
    },
  );
}
