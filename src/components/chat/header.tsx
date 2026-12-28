'use client';

import { ProviderLogoMark, getProviderBrand } from './provider-brand';
import { SessionProjectBadge } from './session-project-badge';
import { useState, useRef, useEffect, useCallback, useContext } from 'react';
import { createPortal } from 'react-dom';
import {
  Archive,
  ArchiveRestore,
  CircleStop,
  Pencil,
  Check,
  X as XIcon,
  MoreHorizontal,
  GitBranch,
  Search,
  Terminal,
  MessageSquare,
} from 'lucide-react';
import { getTitleGeneratingStyle } from '@/lib/title-generating-style';
import { useSessionStore } from '@/stores/session-store';
import { useTaskStore } from '@/stores/task-store';
import { usePanelStore, selectActiveTab, EMPTY_PANELS, TabIdContext } from '@/stores/panel-store';
import { useSessionCrud } from '@/hooks/use-session-crud';
import { useIsSessionAwaitingUser } from '@/hooks/use-session-awaiting-user';
import { useProjectViewSession } from '@/hooks/use-project-view-workspace-state';
import { cn } from '@/lib/utils';
import { PHONE_TOUCH_TARGET } from '@/lib/ui/touch-target';
import { useI18n } from '@/lib/i18n';
import { TaskContextMenu } from './task-context-menu';
import { wsClient } from '@/lib/ws/client';
import { SINGLE_PANEL_CONTENT_SHELL } from './single-panel-shell';
import styles from './header.module.css';
import { ShortcutTooltip } from '@/components/keyboard/shortcut-tooltip';
import { setPanelTitleDragData } from '@/lib/dnd/panel-session-drag';
import { MessageSearchBar } from './message-search-bar';
import { TerminalGoalHistoryButton, TerminalGoalHistoryPopover } from '@/components/terminal/terminal-goal-history';
import { supportsTerminalGoal } from '@/lib/terminal/terminal-goal-support';
import {
  CODEX_NATIVE_COMMAND_EVENT,
  type CodexNativeCommandEventDetail,
} from '@/lib/chat/codex-native-command-events';
import { useIsSessionProcessing } from '@/hooks/use-session-processing';
import { resolveSessionRuntimePresentation } from '@/lib/session/session-runtime-presentation';
import { supportsTerminalChatView } from '@/lib/terminal/terminal-chat-view-support';
import { useElectronPlatform } from '@/hooks/use-electron-platform';
import { usePhoneViewport } from '@/hooks/use-phone-viewport';
import { useTerminalGoalHistory } from '@/hooks/use-terminal-goal-history';
import { usePhoneSessionActionsSlotStore } from '@/stores/phone-session-actions-slot-store';
import { useTabStore } from '@/stores/tab-store';
import { useTerminalViewMode } from '@/hooks/use-terminal-view-mode';
import { useTerminalViewModeStore } from '@/stores/terminal-view-mode-store';
import { resolveSessionBranchPresentation } from '@/lib/session/session-branch-presentation';
import { requestSessionArchive } from '@/lib/session/session-archive-client';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';

interface HeaderProps {
  sessionId: string;
  panelId: string;
  projectViewDir?: string | null;
  isSinglePanel?: boolean;
  peek?: {
    onClose: () => void;
    closeButtonRef: React.RefObject<HTMLButtonElement | null>;
  };
  search?: {
    isOpen: boolean;
    query: string;
    matchCount: number;
    activeMatchIndex: number;
    hasMore: boolean;
    onOpen: () => void;
    onClose: () => void;
    onQueryChange: (query: string) => void;
    onNext: () => void;
    onPrevious: () => void;
  };
}

export function Header({ sessionId, panelId, projectViewDir, isSinglePanel = false, search, peek }: HeaderProps) {
  const { t } = useI18n();
  const tabId = useContext(TabIdContext);
  const session = useProjectViewSession(sessionId, projectViewDir);
  const dragSessionId = session?.id ?? null;
  const taskId = session?.taskId;
  const linkedTask = useTaskStore((state) =>
    taskId ? state.getTask(taskId) : undefined
  );
  const isGeneratingTitle = useSessionStore((state) => state.generatingTitleIds.has(sessionId));
  const { renameSession, generateTitle, deleteSession } = useSessionCrud();
  const isProcessing = useIsSessionProcessing(sessionId);
  const isAwaitingUser = useIsSessionAwaitingUser(sessionId, session?.kind);

  // PTY 세션을 읽기 전용 채팅으로 덮어 보는 토글. transcript를 되읽을 수 있는
  // provider에서만 노출한다 — 그 외에는 보여줄 대화가 없다.
  const terminalViewMode = useTerminalViewMode(sessionId);
  const setTerminalViewMode = useTerminalViewModeStore((state) => state.setMode);
  const canToggleTerminalView = session?.kind === 'terminal'
    && supportsTerminalChatView(session?.provider);
  const isTerminalChatView = canToggleTerminalView && terminalViewMode === 'chat';

  // Multi-panel unread indicator — active panel's unread is auto-cleared by
  // panel-wrapper, so this only appears on inactive panel headers.
  const hasUnread = !isSinglePanel && ((session?.unreadCount ?? 0) > 0);

  // session-store에서 상태 변경 액션 가져오기
  const updateLinkedTaskWorkflowStatus = useSessionStore((state) => state.updateLinkedTaskWorkflowStatus);
  // Unit 4: 패널 닫기 버튼 (REQ-13, BR-CLOSE-004)
  const panels = usePanelStore((state) => selectActiveTab(state)?.panels ?? EMPTY_PANELS);
  const closePanel = usePanelStore((state) => state.closePanel);
  const assignSession = usePanelStore((state) => state.assignSession);
  const panelCount = Object.keys(panels).length;
  const panel = panels[panelId];

  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [titleInput, setTitleInput] = useState(session?.title || '');
  const titleRef = useRef<HTMLHeadingElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [titleMinWidth, setTitleMinWidth] = useState(0);
  const [titleInputWidth, setTitleInputWidth] = useState(0);

  // Context menu state
  const [menuAnchorRect, setMenuAnchorRect] = useState<DOMRect | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const suppressTitleClickAfterDragRef = useRef(false);

  // On a phone a lone panel's header folds into the tab bar, which already
  // names the Session, so the two do not take a row each. Searching and
  // renaming need the full width and bring the row back while they last. An
  // Electron window keeps both rows: its tab bar is also the titlebar.
  const isPhoneViewport = usePhoneViewport();
  const electronPlatform = useElectronPlatform();
  const actionsSlot = usePhoneSessionActionsSlotStore((state) => state.slot);
  const isTabActive = useTabStore((state) => state.activeTabId === tabId);
  const foldsIntoTabBar = isPhoneViewport
    && !electronPlatform
    && isSinglePanel
    && !peek
    && !search?.isOpen
    && !isEditingTitle
    && actionsSlot !== null;
  const goalHistory = useTerminalGoalHistory(
    sessionId,
    foldsIntoTabBar && session?.kind === 'terminal' && supportsTerminalGoal(session.provider),
  );
  const [goalHistoryAnchor, setGoalHistoryAnchor] = useState<DOMRect | null>(null);
  const closeGoalHistory = useCallback(() => setGoalHistoryAnchor(null), []);

  const handleTitleSave = () => {
    if (titleInput.trim() && session && titleInput.trim() !== session.title) {
      renameSession(session.id, titleInput.trim());
    }
    setIsEditingTitle(false);
  };

  const handleTitleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Enter') handleTitleSave();
    else if (e.key === 'Escape') {
      setTitleInput(session?.title || '');
      setIsEditingTitle(false);
    }
  };

  const handleMoreClick = useCallback((e: React.MouseEvent) => {
    // stopPropagation keeps the surrounding row from picking the tap up, but it
    // also means the menu's own outside-click watcher never sees a click on the
    // trigger. Without a toggle branch here, re-tapping the button while the
    // menu is open does nothing and the user is stuck reaching for empty space.
    e.stopPropagation();
    setMenuAnchorRect((prev) => {
      if (prev) return null;
      const rect = moreButtonRef.current?.getBoundingClientRect();
      return rect ?? null;
    });
  }, []);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setMenuAnchorRect(new DOMRect(e.clientX, e.clientY, 0, 0));
  }, []);

  const handleCloseMenu = useCallback(() => {
    setMenuAnchorRect(null);
  }, []);

  const handleStatusChange = useCallback((status: string) => {
    if (!session?.taskId) return;
    updateLinkedTaskWorkflowStatus(sessionId, status);
  }, [session?.taskId, sessionId, updateLinkedTaskWorkflowStatus]);

  const isSingleSessionTask = Boolean(linkedTask && linkedTask.sessions.length === 1);
  const currentTaskStatus = linkedTask?.workflowStatus ?? session?.workflowStatus;

  const handleArchive = useCallback(() => {
    requestSessionArchive(sessionId);
  }, [sessionId]);

  const handleUnarchive = useCallback(() => {
    requestSessionArchive(sessionId, false);
  }, [sessionId]);

  const handleDelete = useCallback(() => {
    deleteSession(sessionId);
  }, [sessionId, deleteSession]);

  const handleRenameFromMenu = useCallback(() => {
    setTitleInput(session?.title || '');
    const nextMinWidth = titleRef.current?.offsetWidth ?? 0;
    setTitleMinWidth(nextMinWidth);
    setTitleInputWidth(nextMinWidth + 16);
    setIsEditingTitle(true);
  }, [session?.title]);

  useEffect(() => {
    const handleNativeCommand = (event: Event) => {
      const detail = (event as CustomEvent<CodexNativeCommandEventDetail>).detail;
      if (detail?.sessionId === sessionId && detail.action === 'rename') {
        handleRenameFromMenu();
      }
    };
    window.addEventListener(CODEX_NATIVE_COMMAND_EVENT, handleNativeCommand);
    return () => window.removeEventListener(CODEX_NATIVE_COMMAND_EVENT, handleNativeCommand);
  }, [handleRenameFromMenu, sessionId]);

  const handleTitleButtonClick = useCallback(() => {
    if (suppressTitleClickAfterDragRef.current) return;
    setTitleInput(session?.title || '');
    const nextMinWidth = titleRef.current?.offsetWidth ?? 0;
    setTitleMinWidth(nextMinWidth);
    setTitleInputWidth(nextMinWidth + 16);
    setIsEditingTitle(true);
  }, [session?.title]);

  const handleTitleDragStart = useCallback((e: React.DragEvent<HTMLButtonElement>) => {
    if (!dragSessionId) {
      e.preventDefault();
      return;
    }
    suppressTitleClickAfterDragRef.current = true;
    const didSet = setPanelTitleDragData(e.dataTransfer, {
      tabId,
      panelId,
      sessionId: dragSessionId,
    });
    if (!didSet) e.preventDefault();
  }, [dragSessionId, panelId, tabId]);

  const handleTitleDragEnd = useCallback(() => {
    window.setTimeout(() => {
      suppressTitleClickAfterDragRef.current = false;
    }, 150);
  }, []);

  const handleStopProcess = useCallback(() => {
    wsClient.stopSession(sessionId);
  }, [sessionId]);

  const handleRestartProcess = useCallback(() => {
    wsClient.restartSession(sessionId);
  }, [sessionId]);

  const branchPresentation = resolveSessionBranchPresentation({
    worktreeBranch: session?.worktreeBranch,
    scopeBranch: session?.scopeBranch,
  });
  const branchTitle = branchPresentation
    ? `${t('chat.branchLabel')}: ${branchPresentation.branch}${
        session?.worktreeDeletedAt ? ` · ${t('chat.worktreeDeleted')}` : ''
      }`
    : undefined;

  useEffect(() => {
    if (!isEditingTitle) {
      return;
    }

    const frameId = requestAnimationFrame(() => {
      const measuredWidth = Math.max(measureRef.current?.offsetWidth ?? titleMinWidth, titleMinWidth) + 16;
      setTitleInputWidth(measuredWidth);
    });

    return () => cancelAnimationFrame(frameId);
  }, [isEditingTitle, titleInput, titleMinWidth]);

  if (!session) return null;
  const runtimePresentation = resolveSessionRuntimePresentation(session);
  const isCompact = session.kind === 'terminal';
  const contextMenu = menuAnchorRect && (
    <TaskContextMenu
      anchorRect={menuAnchorRect}
      triggerRef={moreButtonRef}
      currentStatus={isSingleSessionTask ? currentTaskStatus : undefined}
      isArchived={session.archived ?? false}
      isRunning={runtimePresentation.showRunning}
      onStatusChange={isSingleSessionTask ? handleStatusChange : undefined}
      onStopProcess={runtimePresentation.canStop ? handleStopProcess : undefined}
      onArchive={!session.archived ? handleArchive : undefined}
      onUnarchive={session.archived && !session.taskId ? handleUnarchive : undefined}
      onRename={handleRenameFromMenu}
      onDelete={handleDelete}
      onGenerateTitle={() => generateTitle(sessionId)}
      onRestartProcess={runtimePresentation.canStop ? handleRestartProcess : undefined}
      onShowGoalHistory={foldsIntoTabBar && goalHistory.length > 0
        ? () => setGoalHistoryAnchor(menuAnchorRect)
        : undefined}
      onClose={handleCloseMenu}
    />
  );
  const searchButton = session.kind !== 'terminal' && (
    <button
      type="button"
      onClick={search?.onOpen}
      {...telemetryClickAttributes('chat_header.search', 'chat_header')}
      title={t('chat.search.open')}
      aria-label={t('chat.search.open')}
      className={cn(
        'rounded p-0.5 transition-all duration-150',
        'text-(--text-muted) hover:text-(--sidebar-text-active)',
        'hover:bg-(--sidebar-hover)',
        PHONE_TOUCH_TARGET,
        !search && 'pointer-events-none opacity-40',
      )}
      data-testid="message-search-open-button"
    >
      <Search className="h-3.5 w-3.5" />
    </button>
  );
  const moreButton = (
    <button
      ref={moreButtonRef}
      onClick={handleMoreClick}
      {...telemetryClickAttributes('chat_header.more', 'chat_header')}
      className={cn(
        'rounded p-0.5 transition-all duration-150',
        'text-(--text-muted) hover:text-(--sidebar-text-active)',
        'hover:bg-(--sidebar-hover)',
        PHONE_TOUCH_TARGET,
        'opacity-100'
      )}
      data-testid="header-more-button"
      aria-label="More options"
      aria-haspopup="menu"
      aria-expanded={menuAnchorRect !== null}
    >
      <MoreHorizontal className="h-3.5 w-3.5" />
    </button>
  );

  if (foldsIntoTabBar) {
    // Background tabs stay mounted; only the one on screen may use the slot.
    if (!isTabActive) return null;
    const nextMode = isTerminalChatView ? 'terminal' : 'chat';
    const nextModeLabel = nextMode === 'terminal' ? t('chat.viewAsTerminal') : t('chat.viewAsChat');
    return createPortal(
      <>
        {canToggleTerminalView && (
          <button
            type="button"
            onClick={() => setTerminalViewMode(sessionId, nextMode)}
            {...telemetryClickAttributes(
              nextMode === 'terminal' ? 'chat_header.view_mode.terminal' : 'chat_header.view_mode.chat',
              'chat_header',
            )}
            title={nextModeLabel}
            aria-label={nextModeLabel}
            className={cn('text-(--text-secondary) active:bg-(--sidebar-hover)', PHONE_TOUCH_TARGET)}
            data-testid="terminal-view-toggle"
          >
            {nextMode === 'terminal'
              ? <Terminal className="h-4 w-4" aria-hidden="true" />
              : <MessageSquare className="h-4 w-4" aria-hidden="true" />}
          </button>
        )}
        {searchButton}
        {moreButton}
        {contextMenu}
        {goalHistoryAnchor && (
          <TerminalGoalHistoryPopover
            history={goalHistory}
            anchor={goalHistoryAnchor}
            onClose={closeGoalHistory}
          />
        )}
      </>,
      actionsSlot,
    );
  }

  return (
    <div
      className={cn(
        isCompact && styles.compact,
        'h-9 border-b border-(--chat-header-border) bg-(--chat-header-bg)',
        // At Phone viewport the row's four controls are 44px tall, which a
        // 36px row would clip. The height follows the targets instead of
        // being restated, so it stays right if the floor ever moves (#259).
        'max-sm:h-auto',
      )}
      data-peek={peek ? "true" : undefined}
      data-search-open={Boolean(search?.isOpen)}
      onContextMenu={handleContextMenu}
    >
      <div
        className={cn(
          'group/header flex h-full w-full items-center justify-between gap-2.5',
          isSinglePanel && !isCompact ? SINGLE_PANEL_CONTENT_SHELL : 'px-2.5',
          // 44px targets take 176px of the 283px this row has at 360px. The
          // slack is taken back from the padding and the gap rather than from
          // the four controls, because the title is what is left to lose (#259).
          'max-sm:gap-1 max-sm:px-2',
        )}
      >
        {/* Left: Session title */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5 overflow-hidden max-sm:gap-1">
        {isProcessing && (
          <div className="h-3.5 w-3.5 shrink-0 rounded-full border-2 border-(--success)/30 border-t-(--success) animate-spin" />
        )}

        {isAwaitingUser ? (
          <span
            className="h-[7px] w-[7px] shrink-0 rounded-full bg-[#facc15] attention-dot-blink"
            data-testid="header-attention-indicator"
            aria-label={t('status.inputRequired')}
          />
        ) : hasUnread && (
          <span
            className="h-[6px] w-[6px] shrink-0 rounded-full bg-[#facc15]"
            data-testid="header-unread-indicator"
            aria-label="Unread messages"
          />
        )}

        {/* Hidden span to measure input text width (same font as h2) */}
        <span
          ref={measureRef}
          className="absolute invisible whitespace-pre text-[15px] font-semibold leading-none"
          aria-hidden="true"
        >
          {titleInput}
        </span>

        {isEditingTitle ? (
          <div className="flex items-center gap-1.5">
            <input
              {...telemetryClickAttributes('chat_header.title_input', 'chat_header')}
              type="text"
              value={titleInput}
              onChange={(e) => setTitleInput(e.target.value)}
              onBlur={handleTitleSave}
              onKeyDown={handleTitleKeyDown}
              style={{ width: titleInputWidth }}
              className="h-6 rounded border border-(--input-border) bg-(--input-bg) px-2 py-0 text-[15px] font-semibold leading-none text-(--text-primary) focus:outline-none focus:ring-1 focus:ring-(--accent)"
              autoFocus
            />
            <button {...telemetryClickAttributes('chat_header.title_save', 'chat_header')} onClick={handleTitleSave} className="rounded p-0.5 text-(--success) hover:bg-(--sidebar-hover)">
              <Check className="h-3.5 w-3.5" />
            </button>
            <button {...telemetryClickAttributes('chat_header.title_cancel', 'chat_header')} onClick={() => { setTitleInput(session.title); setIsEditingTitle(false); }} className="rounded p-0.5 text-(--text-muted) hover:bg-(--sidebar-hover)">
              <XIcon className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : (
          <div className="flex min-w-0 flex-1 items-center gap-1.5 max-sm:gap-1">
            <button
              {...telemetryClickAttributes('chat_header.title_action', 'chat_header')}
              type="button"
              draggable
              onClick={handleTitleButtonClick}
              onDragStart={handleTitleDragStart}
              onDragEnd={handleTitleDragEnd}
              className="group flex h-full min-w-0 flex-1 cursor-grab items-center gap-1.5 text-left active:cursor-grabbing max-sm:gap-1"
              data-testid="panel-title-drag-handle"
            >
              <span className="inline-flex shrink-0 items-center gap-1">
                <SessionProjectBadge session={session} />
                <ProviderLogoMark
                  providerId={session.provider}
                  className="h-4 w-4 rounded"
                  iconClassName="h-3 w-3"
                  title={getProviderBrand(session.provider).displayName}
                  aria-label={getProviderBrand(session.provider).displayName}
                />
              </span>

              {/* The mobile workspace tab already names this PTY session.
                  Peek has no tab, so it retains its only visible title. */}
              <span className={cn(
                'flex min-w-0 shrink items-center gap-1 max-sm:flex-1',
                isCompact && !peek && 'max-sm:hidden',
              )}>
                <h2
                  ref={titleRef}
                  className={cn(
                    isCompact && styles.title,
                    'truncate text-[15px] font-semibold leading-none text-(--text-primary)',
                    isGeneratingTitle && 'title-generating'
                  )}
                  style={isGeneratingTitle ? getTitleGeneratingStyle(session.id) : undefined}
                >
                  {session.title}
                </h2>
                <Pencil
                  className={cn(
                    isCompact && styles.detail,
                    'h-3 w-3 shrink-0 text-(--text-muted) opacity-0 transition-opacity',
                    // Below the Phone viewport step the hint is simply shown: `hover:`
                    // compiles to `@media (hover: hover)`, so on a phone no rule exists
                    // to reveal it. The reveal is kept from `sm` up (#250).
                    !isGeneratingTitle && 'opacity-100 sm:opacity-0 sm:group-hover:opacity-100'
                  )}
                />
              </span>

              {branchPresentation && (
                <>
                  <span className={cn("h-3 w-px shrink-0 bg-(--divider) opacity-70 max-sm:hidden", isCompact && styles.detail)} aria-hidden="true" />
                  <span
                    className={cn(
                      isCompact && styles.detail,
                      'inline-flex min-w-0 max-w-[min(18rem,35vw)] shrink items-center gap-1',
                      'text-[11px] font-normal leading-none text-(--text-secondary)',
                      'max-sm:hidden',
                      session.worktreeDeletedAt && 'text-(--status-error-text)'
                    )}
                    title={branchTitle}
                    aria-label={branchTitle}
                    data-testid="header-branch-chip"
                  >
                    <GitBranch className="h-3 w-3 shrink-0" aria-hidden="true" />
                    <span className="min-w-0 truncate">{branchPresentation.branch}</span>
                  </span>
                </>
              )}

              {/* Inert grab area, so the title button is draggable past the end
                  of its text. At Phone viewport there is no free space for it
                  to absorb and no panel to drag a session onto, and its 16px
                  minimum comes straight out of the title (#259). */}
              <span className="min-w-4 flex-1 max-sm:hidden" aria-hidden="true" />
            </button>
          </div>
        )}

        </div>

        {/* Right: actions */}
        <div
          className={cn(
            'ml-auto flex shrink-0 items-center gap-2',
            // Dropping the gap at Phone viewport does not bring the glyphs
            // closer together: each sits centred in 44px, so two neighbours
            // are ~26px apart where the 18px boxes used to be 8px apart. The
            // 24px it returns goes to the title.
            'max-sm:gap-0',
          )}
        >
          <div className={cn("flex items-center gap-2 max-sm:gap-0", isCompact && styles.actions)}>
            {search?.isOpen ? (
              <MessageSearchBar
                query={search.query}
                matchCount={search.matchCount}
                activeMatchIndex={search.activeMatchIndex}
                hasMore={search.hasMore}
                onQueryChange={search.onQueryChange}
                onNext={search.onNext}
                onPrevious={search.onPrevious}
                onClose={search.onClose}
              />
            ) : (
              <>
              {session.kind === 'terminal' && supportsTerminalGoal(session.provider) && (
                <TerminalGoalHistoryButton sessionId={sessionId} />
              )}
              {canToggleTerminalView && (
                <div
                  role="group"
                  aria-label={t('chat.viewMode')}
                  className="flex shrink-0 items-center gap-px rounded bg-(--sidebar-hover) p-px"
                  data-testid="terminal-view-toggle"
                >
                  {(['terminal', 'chat'] as const).map((mode) => {
                    const selected = mode === (isTerminalChatView ? 'chat' : 'terminal');
                    return (
                      <ShortcutTooltip key={mode} id="toggle-terminal-view" label={t('shortcut.toggleTerminalView')}>
                      <button
                        type="button"
                        onClick={() => {
                          if (!selected) setTerminalViewMode(sessionId, mode);
                        }}
                        {...telemetryClickAttributes(
                          mode === 'terminal' ? 'chat_header.view_mode.terminal' : 'chat_header.view_mode.chat',
                          'chat_header',
                        )}
                        title={mode === 'terminal' ? t('chat.viewAsTerminal') : t('chat.viewAsChat')}
                        aria-label={mode === 'terminal' ? t('chat.viewAsTerminal') : t('chat.viewAsChat')}
                        aria-pressed={selected}
                        className={cn(
                          'flex h-[18px] items-center justify-center rounded-sm px-1.5 text-[10px] font-medium leading-none whitespace-nowrap',
                          'focus-visible:outline-1 focus-visible:outline-offset-1 focus-visible:outline-(--accent)',
                          PHONE_TOUCH_TARGET,
                          selected
                            ? 'bg-black/10 text-(--text-primary) ring-1 ring-inset ring-black/15 dark:bg-white/15 dark:ring-white/20'
                            : 'text-(--text-muted) hover:bg-(--chat-header-bg) hover:text-(--text-secondary)',
                        )}
                      >
                        {mode === 'terminal'
                          ? <Terminal className="h-3.5 w-3.5 sm:hidden" aria-hidden="true" />
                          : <MessageSquare className="h-3.5 w-3.5 sm:hidden" aria-hidden="true" />}
                        <span className="hidden sm:inline">
                          {mode === 'terminal' ? t('chat.terminalMode') : t('chat.chatMode')}
                        </span>
                      </button>
                      </ShortcutTooltip>
                    );
                  })}
                </div>
              )}
              {searchButton}
              </>
            )}

            {runtimePresentation.canStop && (
              <div className="hidden sm:contents">
              <ShortcutTooltip id="stop-session" label={t('status.stopProcess')}>
              <button
                type="button"
                onClick={handleStopProcess}
                {...telemetryClickAttributes('chat_header.stop', 'chat_header')}
                title={t('status.stopProcess')}
                aria-label={t('status.stopProcess')}
                data-testid="header-stop-process"
                className={cn(
                  'rounded p-0.5 text-(--text-muted) transition-colors hover:bg-(--sidebar-hover) hover:text-(--error)',
                  PHONE_TOUCH_TARGET,
                )}
              >
                <CircleStop className="h-3.5 w-3.5" />
              </button>
              </ShortcutTooltip>
              </div>
            )}

            {(!session.archived || !session.taskId) && (
              <div className="hidden sm:contents">
              <ShortcutTooltip id="archive-session" label={t(session.archived ? 'task.contextMenu.unarchive' : 'task.contextMenu.archive')}>
              <button
                type="button"
                onClick={session.archived ? handleUnarchive : handleArchive}
                {...telemetryClickAttributes(
                  session.archived ? 'chat_header.unarchive' : 'chat_header.archive',
                  'chat_header',
                )}
                title={t(session.archived ? 'task.contextMenu.unarchive' : 'task.contextMenu.archive')}
                aria-label={t(session.archived ? 'task.contextMenu.unarchive' : 'task.contextMenu.archive')}
                data-testid="header-archive"
                className={cn(
                  'rounded p-0.5 text-(--text-muted) transition-colors hover:bg-(--sidebar-hover) hover:text-(--text-primary)',
                  PHONE_TOUCH_TARGET,
                )}
              >
                {session.archived
                  ? <ArchiveRestore className="h-3.5 w-3.5" />
                  : <Archive className="h-3.5 w-3.5" />}
              </button>
              </ShortcutTooltip>
              </div>
            )}

            {moreButton}
          </div>

          {/* 세션 닫기 / 패널 닫기 버튼 */}
          {/* 세션 열림 → 세션 해제(빈 패널), 멀티패널 빈 상태 → 패널 닫기, 싱글패널 빈 상태 → 숨김 */}
          {(peek || panelCount >= 2 || panel?.sessionId) && (
            <button
              ref={peek?.closeButtonRef}
              onClick={() => {
                if (peek) {
                  peek.onClose();
                } else if (panel?.sessionId) {
                  assignSession(panelId, null);
                } else {
                  closePanel(panelId);
                }
              }}
              {...telemetryClickAttributes('chat_header.close_panel', 'chat_header')}
              title={peek ? t('common.close') : panel?.sessionId ? t('chat.closeSession') : t('panel.closePanel')}
              aria-label={peek ? t('common.close') : panel?.sessionId ? t('chat.closeSession') : t('panel.closePanel')}
              data-testid={peek ? "kanban-session-peek-close" : "panel-close-button"}
              className={cn(
                'rounded p-0.5 transition-colors hover:bg-(--sidebar-hover)',
                PHONE_TOUCH_TARGET,
                peek && 'flex h-11 w-11 shrink-0 items-center justify-center',
              )}
            >
              <XIcon className={cn('text-(--text-muted)', peek ? 'h-4 w-4' : 'h-3.5 w-3.5')} />
            </button>
          )}
        </div>
      </div>

      {/* Context menu — rendered in portal */}
      {contextMenu}
    </div>
  );
}
