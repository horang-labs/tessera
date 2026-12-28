'use client';

import { memo, useState, useCallback, useMemo, useRef } from 'react';
import type React from 'react';
import { GitBranch, MessageSquare, Plus, Tag } from 'lucide-react';
import { cn } from '@/lib/utils';
import { getSessionTabGroupState } from '@/lib/workspace-tabs/session-tab-state';
import { useKanbanSessionTabState } from '@/hooks/use-session-tab-state';
import { SessionTabLabel } from '@/components/chat/session-tab-label';
import { useI18n } from '@/lib/i18n';
import { getTitleGeneratingStyle } from '@/lib/title-generating-style';
import { setKanbanTaskDragData, setPanelSessionDragData } from '@/lib/dnd/panel-session-drag';
import { useArchiveConfirm } from '@/hooks/use-archive-confirm';
import { useSubSessionCap } from '@/hooks/use-sub-session-cap';
import { useSubSessionReorder } from '@/hooks/use-sub-session-reorder';
import { useCollectionStore } from '@/stores/collection-store';
import { useBoardStore } from '@/stores/board-store';
import {
  useAnySessionAwaitingUser,
  useIsSessionAwaitingUser,
} from '@/hooks/use-session-awaiting-user';
import { useSettingsStore } from '@/stores/settings-store';
import { useSessionStore } from '@/stores/session-store';
import {
  useAnyProjectViewSessionUnread,
  useProjectViewSessionUnread,
} from '@/hooks/use-project-view-session-unread';
import {
  useProjectViewSession,
  useProjectViewSessions,
} from '@/hooks/use-project-view-workspace-state';
import { useSelectionStore } from '@/stores/selection-store';
import { useTaskStore } from '@/stores/task-store';
import { TASK_MULTI_DND_MIME } from '@/types/task';
import type { UnifiedSession } from '@/types/chat';
import type { Collection } from '@/types/collection';
import { CHAT_WORKFLOW_ICON_COLOR, CHAT_WORKFLOW_ICON_FILL } from '@/types/task-entity';
import type { TaskEntity, TaskSession, WorkflowStatus } from '@/types/task-entity';
import { TaskContextMenu } from '@/components/chat/task-context-menu';
import { ProviderQuickMenu } from '@/components/chat/provider-quick-menu';
import type { AgentExecutionMode } from '@/lib/session/agent-execution-mode';
import { useInlineRename } from '@/hooks/use-inline-rename';
import {
  ArchiveConfirmButton,
  getWorktreeIconClass,
  InlineRenameInput,
  ItemStatusIndicator,
  OverflowMenuButton,
  StopProcessButton,
  WorkflowMessageSquareIcon,
} from '@/components/chat/work-item-primitives';
import { DiffStatsBadge } from '@/components/chat/diff-stats-badge';
import { ProviderLogoMark } from '@/components/chat/provider-brand';
import { TaskPrBadge, detectPrMismatch, prMismatchTooltip } from '@/components/chat/task-pr-badge';
import { TaskPreparationBadge } from '@/components/task/task-preparation-view';
import {
  useIsSessionProcessing,
  useSessionProcessingSummary,
} from '@/hooks/use-session-processing';
import { useTerminalGoalIndicator } from '@/hooks/use-terminal-goal-indicator';
import { GoalTitleTicker, useHasActiveGoalObjective } from '@/components/chat/goal-title-ticker';
import { resolveSessionRuntimePresentation } from '@/lib/session/session-runtime-presentation';
import { toLinkedWorktreeSession } from '@/lib/worktrees/linked-worktree-presentation';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import { captureTelemetryUiControl } from '@/lib/telemetry/client';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import {
  SIDEBAR_TREE_WORKTREE_CARD_CHILD_BRANCH,
  SIDEBAR_TREE_WORKTREE_CHILD_CONNECTOR_OFFSET,
} from '@/components/chat/sidebar-tree-layout';

// --- Helpers ---

const KANBAN_PROVIDER_MARK_CLASS = 'h-3.5 w-3.5 rounded-[3px]';
const KANBAN_PROVIDER_ICON_CLASS = 'h-2 w-2';

function formatRelativeTime(
  timestamp: string | undefined,
  t: (key: string, params?: Record<string, unknown>) => string,
): string {
  if (!timestamp) return '';
  const date = new Date(timestamp);
  const now = new Date();
  const diff = now.getTime() - date.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(minutes / 60);
  const days = Math.floor(hours / 24);

  if (minutes < 1) return t('time.just');
  if (minutes < 60) return t('time.minutesAgo', { minutes });
  if (hours < 24) return t('time.hoursAgo', { hours });
  if (days < 7) return t('time.daysAgo', { days });
  return date.toLocaleDateString();
}

/** Collection name label with Tag icon (matching list view) */
function CollectionLabel({
  collectionId,
  projectId,
  isActive,
}: {
  collectionId?: string | null;
  projectId: string;
  isActive?: boolean;
}) {
  const { t } = useI18n();
  const collectionsByProject = useCollectionStore((state) => state.collectionsByProject);
  const config = collectionId
    ? collectionsByProject[projectId]?.find((collection) => collection.id === collectionId)
    : null;
  const label = collectionId ? config?.label : t('task.creation.noCollection');

  if (!label) return null;

  return (
    <span className={cn(
      'inline-flex items-center gap-1 text-[0.6875rem]',
      isActive ? 'text-(--text-primary) opacity-55' : 'text-(--text-muted)',
    )}>
      <Tag className="w-2.5 h-2.5" />
      {label}
    </span>
  );
}

// ============================================================
// KanbanChatCard -- card for direct Sessions in the active Project View
// ============================================================

interface KanbanChatCardProps {
  session: UnifiedSession;
  isActive: boolean;
  dragEnabled?: boolean;
  dropIndicatorBefore?: boolean;
  dropIndicatorAfter?: boolean;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
  onDragOverItem?: (e: React.DragEvent) => void;
  onClick: (event?: React.MouseEvent) => void;
  onDoubleClick: () => void;
  onStatusChange?: (taskId: string, status: string) => void;
  onArchive?: (taskId: string) => void;
  onUnarchive?: (taskId: string) => void;
  onRename?: (taskId: string, newTitle: string) => void;
  onDelete?: (taskId: string) => void;
  onOpenInNewTab?: (taskId: string) => void;
  onGenerateTitle?: (taskId: string) => void;
  onMoveToCollection?: (taskId: string, collectionId: string | null) => void;
  onStopProcess?: (sessionId: string) => void;
  onRestartProcess?: (sessionId: string) => void;
  collections?: Collection[];
}

export const KanbanChatCard = memo(function KanbanChatCard({
  session,
  isActive,
  dragEnabled = true,
  dropIndicatorBefore,
  dropIndicatorAfter,
  onDragStart,
  onDragEnd,
  onDragOverItem,
  onClick,
  onDoubleClick,
  onStatusChange,
  onArchive,
  onUnarchive,
  onRename,
  onDelete,
  onOpenInNewTab,
  onGenerateTitle,
  onMoveToCollection,
  onStopProcess,
  onRestartProcess,
  collections: scopedCollections,
}: KanbanChatCardProps) {
  const { t } = useI18n();
  const currentProjectCollections = useCollectionStore((state) => state.collections);
  const collections = scopedCollections ?? currentProjectCollections;
  const tabState = useKanbanSessionTabState(session.id);
  const isSelected = useSelectionStore((s) => s.selectedIds.has(session.id));
  const showProviderIcons = useSettingsStore((s) => s.settings.showProviderIcons);
  const isProcessing = useIsSessionProcessing(session.id, session.kind);
  const goalIndicator = useTerminalGoalIndicator(session.id);
  const cardSessionIds = useMemo(() => [session.id], [session.id]);
  const hasActiveGoal = useHasActiveGoalObjective(cardSessionIds);
  const isAwaitingUser = useIsSessionAwaitingUser(session.id, session.kind);
  const isGeneratingTitle = useSessionStore((s) => s.generatingTitleIds.has(session.id));
  const isJustDropped = useBoardStore((s) => s.justDroppedId === session.id);
  const isDragging = useBoardStore((s) => s.draggingTaskId === session.id);
  const [isHovered, setIsHovered] = useState(false);
  const [menuAnchorRect, setMenuAnchorRect] = useState<DOMRect | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const {
    inputRef: renameInputRef,
    isRenaming,
    renameValue,
    setRenameValue,
    startRenaming,
    confirmRename,
    cancelRename,
  } = useInlineRename({
    initialValue: session.title,
    onRename: (newTitle) => onRename?.(session.id, newTitle),
  });

  const timeStr = formatRelativeTime(session.createdAt, t);
  const workflowStatus = session.workflowStatus;
  const workflowColor = workflowStatus
    ? CHAT_WORKFLOW_ICON_COLOR[workflowStatus]
    : null;
  const workflowIconFill = workflowStatus
    ? CHAT_WORKFLOW_ICON_FILL[workflowStatus]
    : null;
  // unreadCount는 session-store에서 직접 구독한다. prop의 session.unreadCount는
  // board→scope→column 경유라, 완료 시 terminal-session-store(isProcessing) 리렌더와
  // board 리렌더 타이밍이 어긋나면 낡은 값을 읽어 unread를 놓친다(칸반 카드는 memo).
  // 리스트뷰가 쓰는 것과 같은 직접 구독으로 타이밍을 일치시킨다.
  const hasCanonicalUnread = useProjectViewSessionUnread(session.id);
  const hasUnread = !isActive && hasCanonicalUnread;
  const runtimePresentation = resolveSessionRuntimePresentation(session);
  const visibleUnread = session.kind === 'terminal' && isProcessing ? false : hasUnread;
  const stripeClass = isAwaitingUser
    ? 'task-stripe task-stripe-attention'
    : visibleUnread
      ? 'task-stripe task-stripe-unread'
      : isProcessing
        ? 'task-stripe task-stripe-processing'
        : runtimePresentation.showRunning
          ? 'task-stripe task-stripe-running'
          : null;
  const stripeLabel = isAwaitingUser
    ? t('status.inputRequired')
    : visibleUnread
      ? t('status.unreadNotification')
      : isProcessing
        ? t('status.processing')
        : runtimePresentation.showRunning
          ? t('status.sessionRunning')
          : null;
  const titleAnimationKey = isGeneratingTitle
    ? `${session.id}:generating`
    : `${session.id}:${session.title}:${session.hasCustomTitle ? 'custom' : 'plain'}`;

  const handleMoreClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const rect = moreButtonRef.current?.getBoundingClientRect();
    if (rect) setMenuAnchorRect(rect);
  }, []);

  const handleCloseMenu = useCallback(() => setMenuAnchorRect(null), []);

  const handleStatusChange = useCallback((status: string) => {
    onStatusChange?.(session.id, status);
  }, [session.id, onStatusChange]);

  const handleArchive = useCallback(() => onArchive?.(session.id), [session.id, onArchive]);
  const handleUnarchive = useCallback(() => onUnarchive?.(session.id), [session.id, onUnarchive]);
  const canArchiveSession = !session.taskId && Boolean(onArchive && onUnarchive);
  const handleRename = useCallback(() => {
    handleCloseMenu();
    startRenaming();
  }, [handleCloseMenu, startRenaming]);
  const handleDelete = useCallback(() => onDelete?.(session.id), [session.id, onDelete]);
  const handleOpenInNewTab = useCallback(() => onOpenInNewTab?.(session.id), [session.id, onOpenInNewTab]);

  const handleStopProcess = useCallback(() => onStopProcess?.(session.id), [session.id, onStopProcess]);
  const handleRestartProcess = useCallback(() => onRestartProcess?.(session.id), [session.id, onRestartProcess]);
  const {
    isConfirmingArchive,
    handleArchiveClick,
    resetArchiveConfirm,
  } = useArchiveConfirm(handleArchive);

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = new DOMRect(e.clientX, e.clientY, 0, 0);
    setMenuAnchorRect(rect);
  }, []);

  return (
    <>
      {dropIndicatorBefore && (
        <div className="mx-2 h-0.5 rounded-full bg-(--accent) transition-opacity duration-100" />
      )}
      <div
        role="button"
        tabIndex={0}
        draggable={dragEnabled && !isRenaming}
        onDragStart={dragEnabled && !isRenaming ? onDragStart : undefined}
        onDragEnd={dragEnabled && !isRenaming ? onDragEnd : undefined}
        onDragOver={dragEnabled ? onDragOverItem : undefined}
        data-telemetry-ignore="manual_capture"
        onClick={(e) => {
          if (!isRenaming) {
            void captureTelemetryUiControl('board.chat.open', 'workspace_board');
            onClick(e);
          }
        }}
        onDoubleClick={() => {
          if (!isRenaming) onDoubleClick();
        }}
        onKeyDown={(e) => {
          if (isRenaming) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onClick();
          }
        }}
        onContextMenu={isRenaming ? undefined : handleContextMenu}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => {
          setIsHovered(false);
          resetArchiveConfirm();
        }}
        className={cn(
          // Base layout — flatter card, consistent with list view
          'session-tab-surface group/card relative w-full rounded-lg p-2.5 px-3',
          'text-left select-none',
          dragEnabled ? 'cursor-grab' : 'cursor-default',
          'transition-all duration-150',
          stripeClass,
          isDragging
            ? [
                'cursor-grabbing',
                'border-2 border-dashed',
                '[&>*]:invisible',
              ]
            : [
                'border',
                'bg-(--board-card-bg)',
                'border-(--board-card-border)',
                !(tabState === 'current' && !isSelected) && [
                  'hover:bg-(--board-card-hover-bg)',
                  'hover:border-(--board-card-hover-border)',
                ],
                tabState === 'current' && !isSelected && [
                  'bg-[color-mix(in_srgb,var(--accent)_8%,var(--board-card-bg))]',
                  'border-[color-mix(in_srgb,var(--accent)_26%,var(--board-card-border))]',
                  'ring-1 ring-inset ring-[color-mix(in_srgb,var(--accent)_18%,transparent)]',
                ],
                isSelected && [
                  'bg-[color-mix(in_srgb,var(--accent)_6%,var(--board-card-bg))]',
                  'border-[color-mix(in_srgb,var(--accent)_24%,var(--board-card-border))]',
                  'ring-1 ring-[color-mix(in_srgb,var(--accent)_14%,transparent)]',
                ],
                isJustDropped && 'drop-flash',
              ],
        )}
        data-session-tab-state={tabState}
        style={isDragging ? {
          backgroundColor: 'color-mix(in srgb, var(--accent) 4%, transparent)',
          borderColor: 'color-mix(in srgb, var(--accent) 30%, transparent)',
          boxShadow: 'none',
        } : undefined}
        data-testid="kanban-card"
        data-card-type="chat"
        data-summary-session={session.id}
        data-session-id={session.id}
        title={stripeLabel ?? undefined}
      >
        {/* Main row: icon + content */}
        <div className="flex items-start gap-2.5">
          {/* Provider mark aligns with the first title line; the chat bubble sits
              one text line below it, mirroring the worktree card's branch icon. */}
          <span className="mt-[3px] flex flex-col shrink-0 items-center gap-[5px]">
            {showProviderIcons && (
              <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                <ProviderLogoMark
                  providerId={session.provider}
                  className={KANBAN_PROVIDER_MARK_CLASS}
                  iconClassName={KANBAN_PROVIDER_ICON_CLASS}
                  data-testid={`kanban-chat-agent-icon-${session.id}`}
                />
                <ItemStatusIndicator
                  isProcessing={isProcessing}
                  isAwaitingUser={isAwaitingUser}
                  hasUnread={hasUnread}
                  isRunning={runtimePresentation.showRunning}
                  sessionKind={session.kind}
                  placement="corner"
                  surface="board"
                  goal={goalIndicator}
                />
              </span>
            )}
            <span
              className={cn(
                'relative flex h-3.5 w-3.5 shrink-0 items-center justify-center',
                showProviderIcons && 'translate-y-[1px]',
              )}
            >
              {workflowColor && workflowIconFill ? (
                <WorkflowMessageSquareIcon
                  className="h-3.5 w-3.5 opacity-95"
                  style={{ color: workflowColor }}
                  fillColor={workflowIconFill}
                  testId={`kanban-chat-bubble-${session.id}`}
                />
              ) : (
                <MessageSquare
                  className={cn(
                    'h-3.5 w-3.5',
                    tabState === 'current' && !isSelected ? 'text-(--text-primary) opacity-70' : 'text-(--text-secondary) opacity-75',
                  )}
                  data-testid={`kanban-chat-bubble-${session.id}`}
                />
              )}
              {!showProviderIcons && (
                <ItemStatusIndicator
                  isProcessing={isProcessing}
                  isAwaitingUser={isAwaitingUser}
                  hasUnread={hasUnread}
                  isRunning={runtimePresentation.showRunning}
                  sessionKind={session.kind}
                  placement="corner"
                  surface="board"
                  goal={goalIndicator}
                />
              )}
            </span>
          </span>

          {/* Content */}
          <div className="flex-1 min-w-0">
            {/* Title — 2 lines max */}
            {isRenaming ? (
              <InlineRenameInput
                telemetrySurface="workspace_board"
                inputRef={renameInputRef}
                value={renameValue}
                onValueChange={setRenameValue}
                onConfirm={confirmRename}
                onCancel={cancelRename}
                className="w-full border-b border-(--accent) bg-transparent text-[0.8125rem] font-medium leading-[1.45] text-(--text-primary) outline-none"
                testId="kanban-card-title-input"
              />
            ) : (
              <div data-session-tab-current={tabState === 'current'}
                key={titleAnimationKey}
                className={cn(
                  'session-tab-title text-[0.8125rem] leading-[1.45] line-clamp-2',
                  isGeneratingTitle
                    ? 'title-generating font-medium'
                    : cn('font-medium', session.hasCustomTitle && 'title-fade-in', hasActiveGoal && 'goal-title'),
                  'text-(--text-primary)',
                )}
                style={isGeneratingTitle ? getTitleGeneratingStyle(session.id) : undefined}
                data-testid="kanban-card-title"
              >
                {isGeneratingTitle ? 'Generating title...' : session.title}
              </div>
            )}
            <GoalTitleTicker sessionIds={cardSessionIds} variant="line" className="mt-1" />

            {/* Meta row: time + collection */}
            <div className="flex items-center gap-2 flex-wrap min-w-0 mt-1.5">
              {timeStr && (
                <span
                  className={cn("text-[0.625rem] shrink-0 whitespace-nowrap", tabState === 'current' && !isSelected ? 'text-(--text-primary) opacity-55' : 'text-(--text-muted) opacity-60')}
                  data-testid="kanban-card-time"
                >
                  {timeStr}
                </span>
              )}

              <CollectionLabel
                collectionId={session.collectionId}
                projectId={session.projectDir}
                isActive={tabState === 'current' && !isSelected}
              />
              <DiffStatsBadge stats={session.diffStats} className="ml-auto" />
            </div>
          </div>
          {!isRenaming && <SessionTabLabel state={tabState} />}
        </div>

        {/* Hover action buttons — aligned with the title's first line. */}
        <div
          className={cn(
            'absolute right-2 top-2.5 z-10 flex items-center gap-0.5 pl-6',
            (isHovered || menuAnchorRect) && !isRenaming ? 'opacity-100' : 'opacity-0 pointer-events-none',
            'transition-opacity duration-150',
          )}
          style={{
            background: (isHovered || menuAnchorRect) && !isRenaming
              ? `linear-gradient(to right, transparent, ${
                  tabState === 'current' && !isSelected
                    ? 'var(--session-tab-current-bg)'
                    : 'var(--board-card-hover-bg)'
                } 40%)`
              : undefined,
          }}
        >
          {runtimePresentation.canStop && onStopProcess && (
            <StopProcessButton
              telemetryControl="task.stop"
              telemetrySurface="workspace_board"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                handleStopProcess();
              }}
              className="p-0.5 rounded text-(--error) transition-all duration-150 hover:bg-[color-mix(in_srgb,var(--error)_10%,transparent)] active:scale-90"
              testId="kanban-quick-stop-button"
            />
          )}
          {canArchiveSession && (
            <ArchiveConfirmButton
              telemetryControl="task.archive_toggle"
              telemetrySurface="workspace_board"
              isConfirming={isConfirmingArchive}
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                handleArchiveClick();
              }}
              className={cn(
                'p-0.5 rounded transition-all duration-150',
                isConfirmingArchive
                  ? 'text-(--success) bg-[color-mix(in_srgb,var(--success)_10%,transparent)]'
                  : tabState === 'current' && !isSelected
                    ? 'text-(--text-primary) opacity-60 hover:opacity-100'
                    : 'text-(--text-muted) hover:text-(--accent-light)',
                'hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]',
              )}
              testId="kanban-quick-archive-button"
              confirmTitle="Click again to archive"
              idleTitle="Archive"
            />
          )}
          <OverflowMenuButton
            telemetryControl="task.menu.open"
            telemetrySurface="workspace_board"
            buttonRef={moreButtonRef}
            onClick={handleMoreClick}
            size="compact"
            className={cn(
              tabState === 'current' && !isSelected
                ? 'text-(--text-primary) opacity-60 hover:opacity-100'
                : 'text-(--text-muted) hover:text-(--accent-light)',
              'hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]',
            )}
            ariaExpanded={menuAnchorRect !== null}
            testId="kanban-more-button"
          />
        </div>
      </div>

      {/* Context menu -- rendered in portal */}
      {menuAnchorRect && (
        <TaskContextMenu
          anchorRect={menuAnchorRect}
          currentStatus={session.workflowStatus ?? 'chat'}
          allowChatStatus={!session.taskId}
          isArchived={session.archived ?? false}
          collections={collections}
          currentCollectionId={session.collectionId ?? null}
          onStatusChange={onStatusChange ? handleStatusChange : undefined}
          onMoveToCollection={
            onMoveToCollection ? (collectionId) => onMoveToCollection(session.id, collectionId) : undefined
          }
          onArchive={canArchiveSession ? handleArchive : undefined}
          onUnarchive={canArchiveSession ? handleUnarchive : undefined}
          onRename={handleRename}
          onDelete={handleDelete}
          onOpenInNewTab={handleOpenInNewTab}
          onGenerateTitle={onGenerateTitle ? () => onGenerateTitle(session.id) : undefined}
          isRunning={runtimePresentation.showRunning}
          onStopProcess={runtimePresentation.canStop ? handleStopProcess : undefined}
          onRestartProcess={runtimePresentation.canStop ? handleRestartProcess : undefined}
          onClose={handleCloseMenu}
        />
      )}
      {dropIndicatorAfter && (
        <div className="mx-2 h-0.5 rounded-full bg-(--accent) transition-opacity duration-100" />
      )}
    </>
  );
});

// ============================================================
// KanbanTaskCard -- card for workflow tasks
// ============================================================

interface KanbanTaskCardProps {
  /** Hide stopped child rows while the board's Running filter is on. */
  runningSessionsOnly?: boolean;
  task: TaskEntity;
  activeSessionId: string | null;
  dragEnabled?: boolean;
  /** True when THIS card is the one being dragged */
  isDragging?: boolean;
  /** Drop indicator above/below */
  dropIndicatorBefore?: boolean;
  dropIndicatorAfter?: boolean;
  onSessionClick: (session: UnifiedSession, event?: React.MouseEvent) => void;
  onSessionDoubleClick: (session: UnifiedSession) => void;
  onDragStart?: (e: React.DragEvent) => void;
  onDragEnd?: (e: React.DragEvent) => void;
  onDragOverItem?: (e: React.DragEvent) => void;
  onAddSession?: (task: TaskEntity, providerId?: string, executionMode?: AgentExecutionMode) => void;
  onContextMenu?: (task: TaskEntity, anchorRect: DOMRect) => void;
  onRename?: (taskId: string, newTitle: string) => void;
  onSessionRename?: (sessionId: string, newTitle: string) => void;
  onSessionDelete?: (sessionId: string) => void;
  onSessionOpenInNewTab?: (sessionId: string) => void;
  onSessionGenerateTitle?: (sessionId: string) => void;
  onSessionStopProcess?: (sessionId: string) => void;
  onSessionRestartProcess?: (sessionId: string) => void;
  isRenameRequested?: boolean;
  onRenameComplete?: () => void;
}

export const KanbanTaskCard = memo(function KanbanTaskCard({
  task,
  runningSessionsOnly = false,
  activeSessionId,
  dragEnabled = true,
  isDragging: isDraggingProp,
  dropIndicatorBefore,
  dropIndicatorAfter,
  onSessionClick,
  onSessionDoubleClick,
  onDragStart: onDragStartProp,
  onDragEnd: onDragEndProp,
  onDragOverItem,
  onAddSession,
  onContextMenu,
  onRename,
  onSessionRename,
  onSessionDelete,
  onSessionOpenInNewTab,
  onSessionGenerateTitle,
  onSessionStopProcess,
  onSessionRestartProcess,
  isRenameRequested,
  onRenameComplete,
}: KanbanTaskCardProps) {
  const { t, language } = useI18n();
  const [isHovered, setIsHovered] = useState(false);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const addButtonRef = useRef<HTMLButtonElement>(null);
  const [providerMenuAnchor, setProviderMenuAnchor] = useState<DOMRect | null>(null);
  const sessionCount = task.sessions.length;
  const isMultiSession = sessionCount > 1;
  const expanded = isMultiSession;
  const taskSessionIds = task.sessions.map((s) => s.id);
  // Live status from session store (same pattern as list view TaskItemRow)
  const resolvedTaskSessions = useProjectViewSessions(taskSessionIds, task.projectViewId);
  const resolvedTaskSessionsById = useMemo(
    () => new Map(resolvedTaskSessions.map((session) => [session.id, session])),
    [resolvedTaskSessions],
  );
  const runningSessions = task.sessions.filter((session) =>
    resolveSessionRuntimePresentation(resolvedTaskSessionsById.get(session.id) ?? session).showRunning
  );
  const hasVisibleRuntimeSession = runningSessions.length > 0;
  // Only the rows are filtered. The card stays grouped by the full session count,
  // and reorder/archive/stop keep working on every session of the Worktree.
  const listedSessions = runningSessionsOnly ? runningSessions : task.sessions;
  const { visibleSessions, hiddenCount, showToggle, revealed, toggle } = useSubSessionCap(task.id, listedSessions);
  const subSessionReorder = useSubSessionReorder(task.id, task.sessions);
  const taskTabState = useKanbanSessionTabState(task.sessions.map((session) => session.id));
  const visibleTaskTabState = useKanbanSessionTabState(visibleSessions.map((session) => session.id));
  const tabState = getSessionTabGroupState(taskTabState, visibleTaskTabState, expanded);
  const isActive = tabState === 'current';
  const primarySessionId = task.sessions[0]?.id;
  const isGeneratingTitle = useSessionStore((state) =>
    primarySessionId ? state.generatingTitleIds.has(primarySessionId) : false,
  );
  const isJustDropped = useBoardStore((s) => s.justDroppedId === task.id);
  const isPending = task.isPending === true;
  const isSelected = useSelectionStore((s) =>
    primarySessionId ? s.selectedIds.has(primarySessionId) : false,
  );
  const showProviderIcons = useSettingsStore((s) => s.settings.showProviderIcons);
  // Skip mismatch detection when PR sync is unsupported — we can't trust the
  // (likely empty) prStatus, so flagging "no PR" would be false-positive noise.
  const prMismatch = task.prUnsupported || task.prStatusKnown === false
    ? null
    : detectPrMismatch(task.workflowStatus, task.prStatus);
  const prMismatchReason = prMismatch ? prMismatchTooltip(prMismatch, task.prStatus?.number, t) : null;

  // Left-edge status stripe — mirrors the session status dot so the signal
  // lives on two channels (dot for precision, stripe for ambient/peripheral).
  //
  // Priority: processing (animated) > awaiting user input > unread > running > PR mismatch.

  // DnD: subscribe to draggingTaskId to dim the card being dragged
  const storeDragging = useBoardStore((s) => s.draggingTaskId === task.id);
  const isDragging = isDraggingProp ?? storeDragging;

  const getLiveSession = useCallback((taskSession: TaskSession): UnifiedSession => {
    return toLinkedWorktreeSession(
      task,
      taskSession,
      resolvedTaskSessionsById.get(taskSession.id),
    );
  }, [resolvedTaskSessionsById, task]);
  const {
    hasProcessingSession,
    hasTerminalProcessingSession,
    terminalGoal,
  } = useSessionProcessingSummary(task.sessions, activeSessionId);
  const taskGoalSessionIds = useMemo(() => task.sessions.map((s) => s.id), [task.sessions]);
  const hasActiveGoal = useHasActiveGoalObjective(taskGoalSessionIds);
  const hasAwaitingUserSession = useAnySessionAwaitingUser(task.sessions);
  // task에 활성 세션이 하나라도 있으면 unread를 통째로 억제하던 `!isActive` 가드를
  // 제거한다. multi-session task에서 한 세션이 활성이면 다른 완료+안읽음 세션의 unread가
  // 다 숨겨져 초록 running 스트라이프로 밀리던 버그(리스트뷰는 단일세션+활성일 때만
  // 억제해 이 문제가 없었다). 활성 세션 자체는 아래 개별 제외로 이미 빠진다.
  const hasVisibleTaskUnread = useAnyProjectViewSessionUnread(
    taskSessionIds,
    activeSessionId,
  );
  const hasTaskStatus = hasProcessingSession || hasAwaitingUserSession || hasVisibleTaskUnread || hasVisibleRuntimeSession;

  // PTY turn processing is the live state and outranks stale unread. Once the
  // turn completes, processing clears and the unread completion becomes yellow.
  const visibleTaskUnread = hasTerminalProcessingSession
    ? false
    : hasVisibleTaskUnread;

  // Left-edge status stripe — mirrors the session dot so the signal
  // travels on two channels. PTY processing outranks stale unread state.
  // Applied as a card-level class so the stroke follows `rounded-lg`
  // corners instead of drawing a straight line past them.
  const stripeClass = hasAwaitingUserSession
    ? 'task-stripe task-stripe-attention'
    : visibleTaskUnread
      ? 'task-stripe task-stripe-unread'
      : hasProcessingSession
        ? 'task-stripe task-stripe-processing'
        : hasVisibleRuntimeSession
          ? 'task-stripe task-stripe-running'
          : null;
  const stripeLabel = hasAwaitingUserSession
    ? t('status.inputRequired')
    : visibleTaskUnread
      ? t('status.unreadNotification')
      : hasProcessingSession
        ? t('status.processing')
        : hasVisibleRuntimeSession
          ? t('status.sessionRunning')
          : null;

  const handleCardClick = useCallback((e: React.MouseEvent) => {
    // Modifier clicks select the card, whose selection identity is the primary
    // session; a plain click opens the first session the card actually lists.
    const isSelectionClick = e.metaKey || e.ctrlKey || e.shiftKey;
    const targetSession = (isSelectionClick ? undefined : listedSessions[0]) ?? task.sessions[0];
    if (!targetSession) return;
    onSessionClick(getLiveSession(targetSession), e);
  }, [task.sessions, listedSessions, getLiveSession, onSessionClick]);

  const handleCardDoubleClick = useCallback(() => {
    if (task.sessions.length === 1) {
      onSessionDoubleClick(getLiveSession(task.sessions[0]));
    }
  }, [task.sessions, getLiveSession, onSessionDoubleClick]);

  const handleMoreClick = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    const rect = moreButtonRef.current?.getBoundingClientRect();
    if (rect) onContextMenu?.(task, rect);
  }, [task, onContextMenu]);

  const handleAddSession = useCallback((e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    // Always open the menu — even with a single provider the session still needs
    // its PTY/GUI choice.
    const rect = addButtonRef.current?.getBoundingClientRect();
    if (rect) setProviderMenuAnchor(rect);
  }, []);

  const handleProviderMenuClose = useCallback(() => setProviderMenuAnchor(null), []);

  const handleProviderSelect = useCallback((providerId: string, executionMode: AgentExecutionMode) => {
    onAddSession?.(task, providerId, executionMode);
  }, [task, onAddSession]);

  const handleArchiveTask = useCallback(() => {
    void useTaskStore.getState().toggleTaskArchive(task.id, true);
  }, [task.id]);

  const {
    isConfirmingArchive,
    handleArchiveClick,
    resetArchiveConfirm,
  } = useArchiveConfirm(handleArchiveTask);
  const handleStopProcess = useCallback((e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    e.preventDefault();

    for (const session of task.sessions) {
      const liveSession = projectViewWorkspaceState.resolveSession(
        session.id,
        task.projectViewId,
      );
      if (resolveSessionRuntimePresentation(liveSession ?? session).canStop) {
        onSessionStopProcess?.(session.id);
      }
    }
  }, [onSessionStopProcess, task.projectViewId, task.sessions]);
  const {
    inputRef: renameInputRef,
    isRenaming,
    renameValue,
    setRenameValue,
    confirmRename,
    cancelRename,
  } = useInlineRename({
    initialValue: task.title,
    isRenameRequested,
    onRename: (newTitle) => onRename?.(task.id, newTitle),
    onRenameComplete,
  });

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    if (isRenaming) return;
    e.preventDefault();
    e.stopPropagation();
    onContextMenu?.(task, new DOMRect(e.clientX, e.clientY, 0, 0));
  }, [isRenaming, onContextMenu, task]);

  // DnD handlers
  const handleDragStart = useCallback((e: React.DragEvent) => {
    if (isRenaming) return;
    if (onDragStartProp) {
      onDragStartProp(e);
    } else {
      const selectionStore = useSelectionStore.getState();
      const isMultiDrag = Boolean(
        primarySessionId &&
        selectionStore.selectedIds.size > 1 &&
        selectionStore.selectedIds.has(primarySessionId)
      );

      if (
        primarySessionId &&
        selectionStore.selectedIds.size > 0 &&
        !selectionStore.selectedIds.has(primarySessionId)
      ) {
        selectionStore.clearSelection();
      }

      setKanbanTaskDragData(e.dataTransfer, task.id, primarySessionId);
      if (isMultiDrag) {
        e.dataTransfer.setData(TASK_MULTI_DND_MIME, JSON.stringify([...selectionStore.selectedIds]));
      }
      requestAnimationFrame(() => {
        useBoardStore.getState().setDragging(task.id);
      });
    }
  }, [isRenaming, onDragStartProp, primarySessionId, task.id]);

  const handleDragEnd = useCallback((e: React.DragEvent) => {
    if (onDragEndProp) {
      onDragEndProp(e);
    } else {
      useBoardStore.getState().setDragging(null);
      useBoardStore.getState().setDropIndicator(null);
    }
  }, [onDragEndProp]);

  return (
    <>
      {/* Drop indicator -- before */}
      {dropIndicatorBefore && (
        <div className="mx-2 h-0.5 rounded-full bg-(--accent) transition-opacity duration-100" />
      )}
      <div
        role="button"
        tabIndex={isPending ? -1 : 0}
        aria-disabled={isPending || undefined}
        draggable={dragEnabled && !isRenaming && !isPending}
        onDragStart={dragEnabled ? handleDragStart : undefined}
        onDragEnd={dragEnabled ? handleDragEnd : undefined}
        onDragOver={dragEnabled ? onDragOverItem : undefined}
        data-telemetry-ignore="manual_capture"
        onClick={(e) => {
          if (isPending || isRenaming) return;
          void captureTelemetryUiControl('board.task.open', 'workspace_board');
          handleCardClick(e);
        }}
        onDoubleClick={() => {
          if (isPending || isRenaming) return;
          handleCardDoubleClick();
        }}
        onKeyDown={(e) => {
          if (isPending || isRenaming) return;
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            handleCardClick(e as unknown as React.MouseEvent);
          }
        }}
        onContextMenu={!isPending && onContextMenu ? handleContextMenu : undefined}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => {
          setIsHovered(false);
          resetArchiveConfirm();
        }}
        className={cn(
          // Base layout — flatter card, consistent with list view
          'session-tab-surface group/card relative w-full rounded-lg p-2.5 px-3',
          'text-left select-none',
          dragEnabled ? 'cursor-grab' : 'cursor-default',
          'transition-all duration-150',
          stripeClass,
          isPending && 'pointer-events-none opacity-60',
          // Dragging state -- dashed placeholder
          isDragging
            ? [
                'cursor-grabbing',
                'border-2 border-dashed',
                '[&>*]:invisible',
              ]
            : [
                // Normal card styles
                'border',
                'bg-(--board-card-bg)',
                'border-(--board-card-border)',
                // Hover: subtle bg change (no lift)
                !(tabState === 'current' && !isSelected) && [
                  'hover:bg-(--board-card-hover-bg)',
                  'hover:border-(--board-card-hover-border)',
                ],
                // Active (when one of its sessions is active)
                tabState === 'current' && !isSelected && [
                  'bg-[color-mix(in_srgb,var(--accent)_8%,var(--board-card-bg))]',
                  'border-[color-mix(in_srgb,var(--accent)_26%,var(--board-card-border))]',
                  'ring-1 ring-inset ring-[color-mix(in_srgb,var(--accent)_18%,transparent)]',
                ],
                isSelected && [
                  'bg-[color-mix(in_srgb,var(--accent)_6%,var(--board-card-bg))]',
                  'border-[color-mix(in_srgb,var(--accent)_24%,var(--board-card-border))]',
                  'ring-1 ring-[color-mix(in_srgb,var(--accent)_14%,transparent)]',
                ],
                // Just-dropped flash
                isJustDropped && 'drop-flash',
              ],
        )}
        data-session-tab-state={tabState}
        style={isDragging ? {
          backgroundColor: 'color-mix(in srgb, var(--accent) 4%, transparent)',
          borderColor: 'color-mix(in srgb, var(--accent) 30%, transparent)',
          boxShadow: 'none',
        } : undefined}
        data-testid="kanban-card"
        data-card-type="task"
        data-task-id={task.id}
        data-summary-session={task.sessions.length === 1 ? primarySessionId : undefined}
        data-session-id={primarySessionId}
        data-pr-mismatch={prMismatch ?? undefined}
        title={stripeLabel ?? undefined}
      >
        {/* Main row: icon + content */}
        <div className="flex items-stretch gap-2.5">
          {/* Provider mark aligns with the first title line; the branch icon sits
              one text line below it, not at the bottom of the whole card. */}
          <span className="mt-[3px] flex flex-col shrink-0 items-center gap-[5px]">
            {showProviderIcons ? (
              <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                <ProviderLogoMark
                  providerId={task.sessions[0]?.provider}
                  className={KANBAN_PROVIDER_MARK_CLASS}
                  iconClassName={KANBAN_PROVIDER_ICON_CLASS}
                  data-testid={`kanban-task-agent-icon-${task.id}`}
                />
                <ItemStatusIndicator
                  isProcessing={hasProcessingSession}
                  isAwaitingUser={hasAwaitingUserSession}
                  hasUnread={visibleTaskUnread}
                  isRunning={hasVisibleRuntimeSession}
                  sessionKind={hasTerminalProcessingSession ? 'terminal' : undefined}
                  placement="corner"
                  surface="board"
                  goal={terminalGoal}
                />
              </span>
            ) : !task.worktreeBranch && hasTaskStatus ? (
              <span className="relative flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                <ItemStatusIndicator
                  isProcessing={hasProcessingSession}
                  isAwaitingUser={hasAwaitingUserSession}
                  hasUnread={visibleTaskUnread}
                  isRunning={hasVisibleRuntimeSession}
                  sessionKind={hasTerminalProcessingSession ? 'terminal' : undefined}
                  placement="inline"
                  surface="board"
                  goal={terminalGoal}
                />
              </span>
            ) : null}
            {task.worktreeBranch ? (
              <span
                title={
                  task.worktreeDeletedAt
                    ? t('task.worktree.deletedWithDate', {
                        branch: task.worktreeBranch,
                        date: new Date(task.worktreeDeletedAt).toLocaleDateString(language),
                      })
                    : task.worktreeMissing
                      ? t('task.worktree.missing', { branch: task.worktreeBranch })
                    : task.worktreeBranch
                }
                className={cn(
                  'relative flex h-3.5 w-3.5 shrink-0 items-center justify-center',
                  showProviderIcons && 'translate-y-[1px]',
                )}
              >
                <GitBranch
                  className={cn(
                    'w-3.5 h-3.5',
                    task.worktreeDeletedAt || task.worktreeMissing
                      ? 'text-(--status-error-text) opacity-70'
                      : getWorktreeIconClass(task.workflowStatus),
                  )}
                />
                {(task.worktreeDeletedAt || task.worktreeMissing) && (
                  <span
                    aria-hidden
                    className="absolute -top-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-(--status-error-text) ring-1 ring-(--board-card-bg)"
                  />
                )}
                {prMismatch && (
                  <span
                    title={prMismatchReason ?? undefined}
                    aria-label={prMismatchReason ?? undefined}
                    className="absolute -bottom-0.5 -right-0.5 h-1.5 w-1.5 rounded-full bg-(--status-error-text) ring-1 ring-(--board-card-bg) cursor-help"
                    data-testid="task-pr-mismatch-badge"
                  />
                )}
                {!showProviderIcons && (
                  <ItemStatusIndicator
                    isProcessing={hasProcessingSession}
                    isAwaitingUser={hasAwaitingUserSession}
                    hasUnread={visibleTaskUnread}
                    isRunning={hasVisibleRuntimeSession}
                    sessionKind={hasTerminalProcessingSession ? 'terminal' : undefined}
                    placement="corner"
                    surface="board"
                    goal={terminalGoal}
                  />
                )}
              </span>
            ) : null}
            {prMismatch && !task.worktreeBranch && (
                <span
                  title={prMismatchReason ?? undefined}
                  aria-label={prMismatchReason ?? undefined}
                  className="flex h-3.5 w-3.5 shrink-0 items-center justify-center cursor-help"
                  data-testid="task-pr-mismatch-badge"
                >
                  <span className="h-1.5 w-1.5 rounded-full bg-(--status-error-text)" />
                </span>
            )}
          </span>

          {/* Content */}
          <div className="flex-1 min-w-0">
            {/* Title — 2 lines max */}
            {isRenaming ? (
              <InlineRenameInput
                telemetrySurface="workspace_board"
                inputRef={renameInputRef}
                value={renameValue}
                onValueChange={setRenameValue}
                onConfirm={confirmRename}
                onCancel={cancelRename}
                className="w-full border-b border-(--accent) bg-transparent text-[0.8125rem] font-medium leading-[1.45] text-(--text-primary) outline-none"
                testId="kanban-task-title-input"
              />
            ) : (
              <div data-session-tab-current={tabState === 'current'}
                className={cn(
                  'session-tab-title text-[0.8125rem] font-medium leading-[1.45] line-clamp-2',
                  isGeneratingTitle || isPending ? 'title-generating' : hasActiveGoal && 'goal-title',
                  'text-(--text-primary)',
                )}
                style={
                  isGeneratingTitle || isPending
                    ? getTitleGeneratingStyle(task.id)
                    : undefined
                }
              >
                {task.title}
              </div>
            )}
            <GoalTitleTicker sessionIds={taskGoalSessionIds} variant="line" className="mt-1" />

            {/* Meta row: collection + status indicators */}
            <div className="flex items-center gap-2 min-w-0 mt-1">
              <CollectionLabel
                collectionId={task.collectionId}
                projectId={task.projectId}
                isActive={isActive}
              />
              <span className="ml-auto inline-flex items-center gap-1.5">
                <TaskPreparationBadge
                  sessionId={primarySessionId ?? null}
                  status={task.preparationStatus}
                />
                <TaskPrBadge
                  workflowStatus={task.workflowStatus}
                  prStatus={task.prStatus}
                  prStatusKnown={task.prStatusKnown}
                  prUnsupported={task.prUnsupported}
                  remoteBranchExists={task.remoteBranchExists}
                  branchName={task.worktreeBranch}
                />
                <DiffStatsBadge stats={task.diffStats} />
              </span>
            </div>
          </div>
          {!isRenaming && <SessionTabLabel state={tabState} grouped={expanded} />}
        </div>

        {/* Hover action buttons — aligned with the title's first line. Height is
            capped so the meta row (PR badges, diff stats) stays exposed. */}
        <div
          className={cn(
            'absolute right-2 top-2.5 z-10 flex items-center gap-0.5 pl-6',
            isHovered && !isRenaming ? 'opacity-100' : 'opacity-0 pointer-events-none',
            'transition-opacity duration-150',
          )}
          style={{
            background: isHovered && !isRenaming
              ? `linear-gradient(to right, transparent, ${
                  isActive
                    ? 'var(--session-tab-current-bg)'
                    : 'var(--board-card-hover-bg)'
                } 40%)`
              : undefined,
          }}
        >
          {hasVisibleRuntimeSession && onSessionStopProcess && (
            <StopProcessButton
              telemetryControl="task.stop"
              telemetrySurface="workspace_board"
              onClick={handleStopProcess}
              className="p-0.5 rounded text-(--error) transition-all duration-150 hover:bg-[color-mix(in_srgb,var(--error)_10%,transparent)] active:scale-90"
              testId="kanban-task-quick-stop-button"
            />
          )}
          <ArchiveConfirmButton
            telemetryControl="task.archive_toggle"
            telemetrySurface="workspace_board"
            isConfirming={isConfirmingArchive}
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              handleArchiveClick();
            }}
            className={cn(
              'p-0.5 rounded transition-all duration-150',
              isConfirmingArchive
                ? 'text-(--success) bg-[color-mix(in_srgb,var(--success)_10%,transparent)]'
                : tabState === 'current'
                  ? 'text-(--text-primary) opacity-60 hover:opacity-100'
                  : 'text-(--text-muted) hover:text-(--accent-light) hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]',
            )}
            testId="kanban-task-quick-archive-button"
            confirmTitle="Click again to archive task"
            idleTitle="Archive task"
          />
          {/* Add new session to this task */}
          {onAddSession && (
            <button
              {...telemetryClickAttributes('board.task.add_session', 'workspace_board')}
              ref={addButtonRef}
              onClick={handleAddSession}
              className={cn(
                'p-0.5 rounded transition-all duration-150',
                isActive
                  ? 'text-(--text-primary) opacity-60 hover:opacity-100'
                  : 'text-(--text-muted) hover:text-(--accent) hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]',
                'active:scale-90',
              )}
              title="New session"
              data-testid="kanban-task-add-session-button"
              aria-haspopup="menu"
              aria-expanded={providerMenuAnchor !== null}
            >
              <Plus className="w-3.5 h-3.5" />
            </button>
          )}
          {onContextMenu && (
            <OverflowMenuButton
              telemetryControl="task.menu.open"
              telemetrySurface="workspace_board"
              buttonRef={moreButtonRef}
              onClick={handleMoreClick}
              className={cn(
                'p-0.5',
                isActive
                  ? 'text-(--text-primary) opacity-60 hover:opacity-100'
                  : 'text-(--text-muted) hover:text-(--accent-light) hover:bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]',
              )}
              testId="kanban-more-button"
            />
          )}
        </div>

        {/* Expanded session list with tree connectors (matching list view SubSessionRow) */}
        {!isDragging && expanded && isMultiSession && (
          <div className={cn(
            'relative mt-0.5 border-t border-(--divider) pt-0.5',
            SIDEBAR_TREE_WORKTREE_CARD_CHILD_BRANCH,
          )}>
            {/* Vertical tree line */}
            <div className="absolute left-0 top-[6px] bottom-2 w-px bg-(--divider)" />
            {visibleSessions.map((s) => (
              <KanbanSubSessionItem
                key={s.id}
                session={s}
                isActive={s.id === activeSessionId}
                onClick={(e) => {
                  e.stopPropagation();
                  onSessionClick(getLiveSession(s), e);
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  onSessionDoubleClick(getLiveSession(s));
                }}
                onRename={onSessionRename}
                onDelete={onSessionDelete}
                onOpenInNewTab={onSessionOpenInNewTab}
                onGenerateTitle={onSessionGenerateTitle}
                onStopProcess={onSessionStopProcess}
                onRestartProcess={onSessionRestartProcess}
                reorder={subSessionReorder}
              />
            ))}

            {showToggle && (
              <button
                {...telemetryClickAttributes('board.task.sessions.toggle', 'workspace_board')}
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  toggle();
                }}
                className="w-full px-2 py-1 text-left text-[0.6875rem] text-(--text-muted) hover:text-(--accent-light)"
                data-testid="kanban-sub-session-show-more"
              >
                {revealed ? t('task.showLess') : t('task.showMore', { count: hiddenCount })}
              </button>
            )}

            {/* Summary context row */}
            {task.summary && (
              <div className="flex items-center gap-1.5 px-2 py-1 text-[0.6875rem] text-(--text-muted) opacity-60">
                <span>&#128203;</span>
                <span className="truncate">Summary context</span>
              </div>
            )}
          </div>
        )}
      </div>
      {providerMenuAnchor && (
        <ProviderQuickMenu
          anchorRect={providerMenuAnchor}
          currentProviderId={task.sessions[0]?.provider}
          onSelect={handleProviderSelect}
          onClose={handleProviderMenuClose}
        />
      )}
      {/* Drop indicator -- after */}
      {dropIndicatorAfter && (
        <div className="mx-2 h-0.5 rounded-full bg-(--accent) transition-opacity duration-100" />
      )}
    </>
  );
});

// --- Sub-session item inside expanded task card (matching list view SubSessionRow) ---

function KanbanSubSessionItem({
  session,
  isActive,
  onClick,
  onDoubleClick,
  onRename,
  onDelete,
  onOpenInNewTab,
  onGenerateTitle,
  onStopProcess,
  onRestartProcess,
  reorder,
}: {
  session: TaskSession;
  isActive: boolean;
  reorder?: ReturnType<typeof useSubSessionReorder>;
  onClick: (e: React.MouseEvent) => void;
  onDoubleClick: (e: React.MouseEvent) => void;
  onRename?: (sessionId: string, newTitle: string) => void;
  onDelete?: (sessionId: string) => void;
  onOpenInNewTab?: (sessionId: string) => void;
  onGenerateTitle?: (sessionId: string) => void;
  onStopProcess?: (sessionId: string) => void;
  onRestartProcess?: (sessionId: string) => void;
}) {
  const [isHovered, setIsHovered] = useState(false);
  const [menuAnchorRect, setMenuAnchorRect] = useState<DOMRect | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const isProcessing = useIsSessionProcessing(session.id, session.kind);
  const goalIndicator = useTerminalGoalIndicator(session.id);
  const tabState = useKanbanSessionTabState(session.id);
  const isSelected = useSelectionStore((s) => s.selectedIds.has(session.id));
  const showProviderIcons = useSettingsStore((s) => s.settings.showProviderIcons);
  const liveSession = useProjectViewSession(session.id);
  const isGeneratingTitle = useSessionStore((state) => state.generatingTitleIds.has(session.id));
  const liveIsRunning = liveSession?.isRunning ?? session.isRunning;
  const runtimePresentation = resolveSessionRuntimePresentation({
    kind: liveSession?.kind ?? session.kind,
    isRunning: liveIsRunning,
  });
  const hasCanonicalUnread = useProjectViewSessionUnread(session.id);
  const hasLiveUnread = !isActive && hasCanonicalUnread;
  const isAwaitingUser = useIsSessionAwaitingUser(session.id, session.kind);
  const displayTitle = liveSession?.title ?? session.title;
  const isArchived = liveSession?.archived ?? false;
  const canOpenMenu = Boolean(
    onRename ||
      onDelete ||
      onOpenInNewTab ||
      onGenerateTitle ||
      (runtimePresentation.canStop && (onStopProcess || onRestartProcess)),
  );

  const {
    inputRef: renameInputRef,
    isRenaming,
    renameValue,
    setRenameValue,
    startRenaming,
    confirmRename,
    cancelRename,
  } = useInlineRename({
    initialValue: displayTitle,
    onRename: (newTitle) => onRename?.(session.id, newTitle),
  });

  const handleContextMenu = useCallback((e: React.MouseEvent) => {
    if (isRenaming || !canOpenMenu) return;
    e.preventDefault();
    e.stopPropagation();
    setMenuAnchorRect(new DOMRect(e.clientX, e.clientY, 0, 0));
  }, [canOpenMenu, isRenaming]);

  const handleMoreClick = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const rect = moreButtonRef.current?.getBoundingClientRect();
    if (rect) setMenuAnchorRect(rect);
  }, []);

  const handleCloseMenu = useCallback(() => setMenuAnchorRect(null), []);

  const handleRename = useCallback(() => {
    handleCloseMenu();
    startRenaming();
  }, [handleCloseMenu, startRenaming]);

  const handleDelete = useCallback(() => onDelete?.(session.id), [onDelete, session.id]);
  const handleOpenInNewTab = useCallback(() => onOpenInNewTab?.(session.id), [onOpenInNewTab, session.id]);
  const handleGenerateTitle = useCallback(() => onGenerateTitle?.(session.id), [onGenerateTitle, session.id]);
  const handleStopProcess = useCallback(() => onStopProcess?.(session.id), [onStopProcess, session.id]);
  const handleRestartProcess = useCallback(() => onRestartProcess?.(session.id), [onRestartProcess, session.id]);
  const handleDragStart = useCallback((e: React.DragEvent) => {
    if (isRenaming) {
      e.preventDefault();
      return;
    }
    e.stopPropagation();
    setPanelSessionDragData(e.dataTransfer, session.id);
    e.dataTransfer.effectAllowed = 'move';
  }, [isRenaming, session.id]);

  return (
    <>
      <div
        role="button"
        draggable={!isRenaming}
        onDragStart={(e) => {
          handleDragStart(e);
          reorder?.handleDragStart(session.id);
        }}
        onDragEnd={(e) => {
          e.stopPropagation();
          reorder?.handleDragEnd();
        }}
        onDragOver={(e) => reorder?.handleDragOver(e, session.id)}
        onDrop={(e) => reorder?.handleDrop(e, session.id)}
        data-telemetry-ignore="manual_capture"
        onClick={(e) => {
          if (!isRenaming) {
            void captureTelemetryUiControl('board.subsession.open', 'workspace_board');
            onClick(e);
          }
        }}
        onDoubleClick={(e) => {
          if (!isRenaming) onDoubleClick(e);
        }}
        onContextMenu={handleContextMenu}
        onMouseEnter={() => setIsHovered(true)}
        onMouseLeave={() => setIsHovered(false)}
        className={cn(
          'session-tab-surface relative flex items-center gap-1.5 px-2 py-1 my-px rounded',
          isRenaming ? 'cursor-default' : 'cursor-grab active:cursor-grabbing',
          reorder?.draggingSessionId === session.id && 'opacity-40',
          'text-[0.75rem] transition-colors duration-150',
          isSelected
            ? 'bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] text-(--text-primary) ring-1 ring-[color-mix(in_srgb,var(--accent)_18%,transparent)]'
            : tabState === 'current'
              ? 'bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-(--accent-light) font-medium'
              : 'text-(--text-secondary) hover:bg-(--sidebar-hover)',
        )}
        data-session-tab-state={tabState}
        data-summary-session={session.id}
        data-session-id={session.id}
        data-testid={`kanban-sub-session-${session.id}`}
        data-drop-position={reorder?.indicatorFor(session.id) ?? undefined}
      >
        {reorder?.indicatorFor(session.id) && (
          <div
            className={cn(
              'pointer-events-none absolute inset-x-0 h-0.5 rounded-full bg-(--accent)',
              reorder.indicatorFor(session.id) === 'before' ? '-top-px' : '-bottom-px',
            )}
          />
        )}
        {/* Tree connector line */}
        <div className={cn(
          'absolute top-1/2 h-px w-[10px] bg-(--divider)',
          SIDEBAR_TREE_WORKTREE_CHILD_CONNECTOR_OFFSET,
        )} />


        {showProviderIcons ? (
          <span className="relative flex shrink-0 items-center">
            <ProviderLogoMark
              providerId={session.provider}
              className={KANBAN_PROVIDER_MARK_CLASS}
              iconClassName={KANBAN_PROVIDER_ICON_CLASS}
              data-testid={`kanban-subsession-agent-icon-${session.id}`}
            />
            <ItemStatusIndicator
              isProcessing={isProcessing}
              isAwaitingUser={isAwaitingUser}
              hasUnread={hasLiveUnread}
              isRunning={runtimePresentation.showRunning}
              sessionKind={liveSession?.kind ?? session.kind}
              placement="corner"
              surface="board"
              goal={goalIndicator}
            />
          </span>
        ) : (
          <span className="relative flex w-1.5 shrink-0 items-center">
            <ItemStatusIndicator
              isProcessing={isProcessing}
              isAwaitingUser={isAwaitingUser}
              hasUnread={hasLiveUnread}
              isRunning={runtimePresentation.showRunning}
              sessionKind={liveSession?.kind ?? session.kind}
              placement="leading"
              surface="board"
              goal={goalIndicator}
            />
          </span>
        )}

        {isRenaming ? (
          <InlineRenameInput
            telemetrySurface="workspace_board"
            inputRef={renameInputRef}
            value={renameValue}
            onValueChange={setRenameValue}
            onConfirm={confirmRename}
            onCancel={cancelRename}
            className="min-w-0 flex-1 border-b border-(--accent) bg-transparent text-[0.75rem] text-(--text-primary) outline-none"
            testId="kanban-sub-session-title-input"
          />
        ) : (
          <span data-session-tab-current={tabState === 'current'}
            className={cn('session-tab-title flex-1 min-w-0 truncate', isGeneratingTitle && 'title-generating')}
            style={isGeneratingTitle ? getTitleGeneratingStyle(session.id) : undefined}
          >
            {isGeneratingTitle ? 'Generating title...' : displayTitle}
          </span>
        )}

        {!isRenaming && <SessionTabLabel state={tabState} />}

        {canOpenMenu && isHovered && !isRenaming && (
          <OverflowMenuButton
            telemetryControl="task.menu.open"
            telemetrySurface="workspace_board"
            buttonRef={moreButtonRef}
            onClick={handleMoreClick}
            size="compact"
            className="shrink-0 text-(--text-muted) hover:bg-(--sidebar-hover) hover:text-(--sidebar-text-active)"
            ariaExpanded={menuAnchorRect !== null}
            testId="kanban-sub-session-more-button"
          />
        )}
      </div>

      {canOpenMenu && menuAnchorRect && (
        <TaskContextMenu
          anchorRect={menuAnchorRect}
          isArchived={isArchived}
          onRename={handleRename}
          onDelete={handleDelete}
          onOpenInNewTab={onOpenInNewTab ? handleOpenInNewTab : undefined}
          onGenerateTitle={onGenerateTitle ? handleGenerateTitle : undefined}
          isRunning={runtimePresentation.showRunning}
          onStopProcess={runtimePresentation.canStop && onStopProcess ? handleStopProcess : undefined}
          onRestartProcess={runtimePresentation.canStop && onRestartProcess ? handleRestartProcess : undefined}
          onClose={handleCloseMenu}
        />
      )}
    </>
  );
}
