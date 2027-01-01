'use client';

import { stepAsidePhoneSidebar } from '@/lib/viewport/phone-overlay-step-aside';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';
import { ChevronRight, Plus, Tag } from 'lucide-react';
import { cn } from '@/lib/utils';
import { PHONE_TOUCH_TARGET } from '@/lib/ui/touch-target';
import { collectionGroupContainsSession } from '@/lib/chat/build-collection-groups';
import {
  getCollectionSessionSnapshots,
  getPrioritizedCollectionIndicatorStatus,
} from '@/lib/chat/collection-status-indicator';
import { getProviderSessionRuntimeConfig } from '@/lib/settings/provider-defaults';
import { fetchWithClientId } from '@/lib/api/fetch-with-client-id';
import { captureTelemetryEvent } from '@/lib/telemetry/client';
import { telemetryClickAttributes, telemetryIgnoreAttributes } from '@/lib/telemetry/ui-click';
import { useBoardStore } from '@/stores/board-store';
import { useAnySessionAwaitingUser } from '@/hooks/use-session-awaiting-user';
import { useAnyProjectViewSessionUnread } from '@/hooks/use-project-view-session-unread';
import { useProjectViewSessions } from '@/hooks/use-project-view-workspace-state';
import { useChatStore } from '@/stores/chat-store';
import { useCollectionStore } from '@/stores/collection-store';
import { usePanelStore, selectActiveTab } from '@/stores/panel-store';
import { useSessionStore } from '@/stores/session-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useTabStore } from '@/stores/tab-store';
import { useTaskStore } from '@/stores/task-store';
import type { UnifiedSession } from '@/types/chat';
import type { Collection } from '@/types/collection';
import type { TaskEntity, TaskSession } from '@/types/task-entity';
import { useI18n } from '@/lib/i18n';
import { CollectionQuickCreateSheet } from './collection-quick-create-sheet';
import {
  ChatItemRow,
  CollectionContextMenu,
  CollectionHeaderMenu,
  TaskItemRow,
  type ContextMenuState,
} from './collection-group-sections';
import { DeleteTaskDialog } from './delete-task-dialog';
import { ItemStatusIndicator } from './work-item-primitives';
import { useSessionProcessingSummary } from '@/hooks/use-session-processing';
import { resolveSessionRuntimePresentation } from '@/lib/session/session-runtime-presentation';
import {
  canPrepareTask,
  useProjectHasPreparationScript,
  useWorktreePreparation,
} from '@/hooks/use-worktree-preparation';
import type { AgentExecutionMode } from '@/lib/session/agent-execution-mode';
import { buildTaskChildSession } from '@/lib/session/task-child-session';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import {
  SIDEBAR_TREE_CHEVRON,
  SIDEBAR_TREE_CHILD_INDENT,
  SIDEBAR_TREE_INDENT_GUIDE,
  SIDEBAR_TREE_LEADING_SLOT,
  SIDEBAR_TREE_ROW_GUTTER,
  SIDEBAR_TREE_ROW_SPACING,
  SIDEBAR_TREE_TWISTIE_SLOT,
} from './sidebar-tree-layout';

async function createSessionInTask(
  task: TaskEntity,
  requestedProviderId?: string,
  requestedExecutionMode?: AgentExecutionMode,
) {
  stepAsidePhoneSidebar();
  try {
    const panelState = usePanelStore.getState();
    const tabData = selectActiveTab(panelState);
    const activePanel = tabData?.panels[tabData.activePanelId ?? ''];

    if (activePanel?.sessionId != null) {
      useTabStore.getState().createTab();
    }

    const settings = useSettingsStore.getState().settings;
    const providerId = requestedProviderId?.trim() || task.sessions[0]?.provider?.trim();
    if (!providerId) {
      throw new Error('Cannot add a session to this task because it has no provider');
    }
    const runtimeConfig = getProviderSessionRuntimeConfig(settings, providerId);

    const sessionResponse = await fetchWithClientId('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workDir: task.workDir || undefined,
        parentProjectId: task.projectId,
        taskId: task.id,
        collectionId: task.collectionId || undefined,
        worktreeBranch: task.worktreeBranch || undefined,
        ...runtimeConfig,
        providerId,
        ...(requestedExecutionMode && { executionMode: requestedExecutionMode }),
      }),
    });
    if (!sessionResponse.ok) throw new Error('Failed to create session');

    const sessionData = await sessionResponse.json();
    const newSession = buildTaskChildSession(task, sessionData);
    const newSessionId = newSession.id;

    useSessionStore.getState().addSession(newSession);
    useChatStore.getState().loadHistory(newSessionId, []);

    const latestPanelState = usePanelStore.getState();
    latestPanelState.assignSession(
      selectActiveTab(latestPanelState)?.activePanelId ?? '',
      newSessionId,
    );
    useTabStore.getState().syncTabProjectFromSession(latestPanelState.activeTabId, newSessionId);

    await useTaskStore.getState().loadTasks(task.projectViewId);
    await useSessionStore.getState().loadProjects();

    void captureTelemetryEvent('session_created', {
      provider_id: sessionData.provider || providerId,
      has_task: true,
      has_worktree: Boolean(task.worktreeBranch),
      has_collection: Boolean(task.collectionId),
    });
  } catch (error) {
    console.error('Failed to add session to task:', error);
  }
}

export type CollectionGroupOrderedItem = {
  type: 'task' | 'chat';
  id: string;
};

export interface CollectionGroupProps {
  collection: Collection | null;
  contextMenuCollections?: Collection[];
  projectId: string;
  projectDir: string;
  tasks: TaskEntity[];
  chats: UnifiedSession[];
  orderedItems?: CollectionGroupOrderedItem[];
  collapsed: boolean;
  onToggleCollapse: () => void;
  onSessionClick: (session: UnifiedSession, event?: React.MouseEvent) => void;
  onSessionDoubleClick?: (session: UnifiedSession) => void;
  activeSessionId: string | null;
  isDragActive: boolean;
  isDragOver: boolean;
  isGroupDragging: boolean;
  isGroupDragOver: boolean;
  onItemDragStart: (
    type: 'task' | 'chat',
    id: string,
    collectionId: string | null,
    projectId: string,
    e: React.DragEvent,
  ) => void;
  onItemDragEnd: (e: React.DragEvent) => void;
  onCollectionDragOver: (collectionScopeId: string, projectId: string, e: React.DragEvent) => void;
  onCollectionDragLeave: (collectionScopeId: string, projectId: string, e: React.DragEvent) => void;
  onCollectionDrop: (collectionId: string | null, projectId: string, e: React.DragEvent) => void;
  onItemDragOverItem: (
    targetId: string,
    collectionScopeId: string,
    targetType: 'task' | 'chat',
    projectId: string,
    e: React.DragEvent,
  ) => void;
  dropIndicator: { targetId: string; position: 'before' | 'after' } | null;
  onGroupDragStart: (
    groupScopeId: string,
    collectionId: string | null,
    projectId: string,
    e: React.DragEvent,
  ) => void;
  onGroupDragEnd: (e: React.DragEvent) => void;
  onGroupDragOver: (e: React.DragEvent) => void;
  onGroupDragLeave: (e: React.DragEvent) => void;
  onGroupDrop: (e: React.DragEvent) => void;
  onTaskRename?: (taskId: string, newTitle: string) => void;
  onTaskDelete?: (taskId: string) => void;
  onSessionRename?: (sessionId: string, newTitle: string) => void;
  onSessionDelete?: (sessionId: string) => void;
  onSessionArchive?: (sessionId: string, task?: TaskEntity) => void;
  onSessionOpenInNewTab?: (sessionId: string) => void;
  onSessionGenerateTitle?: (sessionId: string) => void;
  onSessionStopProcess?: (sessionId: string) => void;
  onSessionRestartProcess?: (sessionId: string) => void;
  onTaskStatusChange?: (taskId: string, status: string) => void;
  onChatStatusChange?: (sessionId: string, status: string) => void;
  disableDnd?: boolean;
  allowPanelSessionDnd?: boolean;
  hideHeader?: boolean;
  groupIdOverride?: string;
  headerLabel?: string;
  hideHeaderActions?: boolean;
  disableAutoExpand?: boolean;
  /** Per-Worktree Sessions to list under the Worktree instead of all of them (Recent Work). */
  taskSessionsOverride?: ReadonlyMap<string, TaskSession[]>;
  /** Project name per row, keyed `task:<id>` / `chat:<id>`, for groups that mix Projects. */
  itemProjectLabels?: ReadonlyMap<string, string>;
}

export const CollectionGroup = memo(function CollectionGroup({
  collection,
  contextMenuCollections,
  projectId,
  projectDir,
  tasks,
  chats,
  orderedItems,
  collapsed,
  onToggleCollapse,
  onSessionClick,
  onSessionDoubleClick,
  activeSessionId,
  isDragActive,
  isDragOver,
  isGroupDragging,
  isGroupDragOver,
  onItemDragStart,
  onItemDragEnd,
  onCollectionDragOver,
  onCollectionDragLeave,
  onCollectionDrop,
  onItemDragOverItem,
  dropIndicator,
  onGroupDragStart,
  onGroupDragEnd,
  onGroupDragOver,
  onGroupDragLeave,
  onGroupDrop,
  onTaskRename,
  onTaskDelete,
  onSessionRename,
  onSessionDelete,
  onSessionArchive,
  onSessionOpenInNewTab,
  onSessionGenerateTitle,
  onSessionStopProcess,
  onSessionRestartProcess,
  onTaskStatusChange,
  onChatStatusChange,
  disableDnd = false,
  allowPanelSessionDnd = false,
  hideHeader = false,
  groupIdOverride,
  headerLabel,
  hideHeaderActions = false,
  disableAutoExpand = false,
  taskSessionsOverride,
  itemProjectLabels,
}: CollectionGroupProps) {
  const { t } = useI18n();
  const isUncategorized = collection === null && !groupIdOverride;
  const collectionLabel = headerLabel ?? collection?.label ?? t('task.creation.noCollection');
  const totalItems = tasks.length + chats.length;
  const collectionId = groupIdOverride ?? collection?.id ?? '__uncategorized';
  const collectionScopeId = `${projectId}::${collectionId}`;
  const justDroppedId = useBoardStore((state) => state.justDroppedId);
  const draggingItemId = useBoardStore((state) => state.draggingCollectionItem?.id);
  const setCollectionCollapsed = useBoardStore((state) => state.setCollectionCollapsed);
  const isEmpty = totalItems === 0;
  const isCollapsed = isEmpty || (!hideHeader && collapsed);
  const collectionSessionSnapshots = useMemo(
    () => getCollectionSessionSnapshots(tasks, chats),
    [tasks, chats],
  );
  const collectionSessionIds = useMemo(
    () => collectionSessionSnapshots.map((session) => session.id),
    [collectionSessionSnapshots],
  );
  const resolvedCollectionSessions = useProjectViewSessions(collectionSessionIds, projectId);
  const resolvedCollectionSessionsById = new Map(
    resolvedCollectionSessions.map((session) => [session.id, session]),
  );
  const hasVisibleRuntimeSession = collectionSessionSnapshots.some((snapshot) => (
    resolveSessionRuntimePresentation(
      resolvedCollectionSessionsById.get(snapshot.id) ?? snapshot,
    ).showRunning
  ));
  const {
    hasProcessingSession,
    hasTerminalProcessingSession,
  } = useSessionProcessingSummary(collectionSessionSnapshots);
  const hasUnreadSession = useAnyProjectViewSessionUnread(
    collectionSessionIds,
    activeSessionId,
  );
  const hasAwaitingUserSession = useAnySessionAwaitingUser(collectionSessionSnapshots);
  const collectionIndicatorStatus = getPrioritizedCollectionIndicatorStatus({
    hasVisibleRuntimeSession,
    hasProcessingSession,
    hasTerminalProcessingSession,
    hasUnreadSession,
    hasAwaitingUserSession,
  });

  useEffect(() => {
    if (hideHeader || disableAutoExpand) return;
    if (activeSessionId && collapsed && collectionGroupContainsSession({ tasks, chats }, activeSessionId)) {
      setCollectionCollapsed(collectionScopeId, false);
    }
    // Only trigger on activeSessionId changes — manual collapse must not be overridden
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);

  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
  const [renamingItem, setRenamingItem] = useState<{ type: 'task' | 'chat'; id: string } | null>(null);
  const [isEditingCollection, setIsEditingCollection] = useState(false);
  const [editingLabel, setEditingLabel] = useState('');
  const [isQuickCreateOpen, setIsQuickCreateOpen] = useState(false);
  const [taskIdToDelete, setTaskIdToDelete] = useState<string | null>(null);

  const editInputRef = useRef<HTMLInputElement>(null);
  const quickCreateTriggerRef = useRef<HTMLButtonElement>(null);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const chatById = useMemo(() => new Map(chats.map((session) => [session.id, session])), [chats]);
  const contextMenuTask = contextMenu?.type === 'task' && !contextMenu.isSubSession
    ? taskById.get(contextMenu.targetId)
    : undefined;
  // The Session a menu stars: the row's own Session, or a Worktree row's only
  // Session. A multi-Session Worktree header has no single Session to star.
  const contextMenuFavoriteSessionId = contextMenu?.type === 'chat'
    ? contextMenu.targetId
    : contextMenuTask?.sessions.length === 1
      ? contextMenuTask.sessions[0]?.id
      : undefined;
  const projectHasPreparationScript = useProjectHasPreparationScript(contextMenuTask?.projectId);
  const { requestPreparation, preparationConfirmDialog } = useWorktreePreparation();

  const openItemContextMenu = useCallback(
    (
      event: React.MouseEvent,
      type: 'chat' | 'task',
      id: string,
      currentCollectionId: string | null,
      isSubSession?: boolean,
    ) => {
      const task = type === 'task'
        ? useTaskStore.getState().getTask(id) ?? taskById.get(id)
        : undefined;
      const isRunning =
        type === 'chat'
          ? resolveSessionRuntimePresentation(
              projectViewWorkspaceState.resolveSession(id, projectId)
                ?? chatById.get(id)
                ?? { isRunning: false },
            ).canStop
          : task?.sessions.some((session) => {
              const liveSession = projectViewWorkspaceState.resolveSession(
                session.id,
                projectId,
              );
              return resolveSessionRuntimePresentation(liveSession ?? session).canStop;
            }) ?? false;

      const session = type === 'chat'
        ? projectViewWorkspaceState.resolveSession(id, projectId) ?? chatById.get(id)
        : undefined;
      const currentStatus =
        type === 'task'
          ? (task?.workflowStatus ?? 'todo')
          : !isSubSession
            ? (session?.workflowStatus ?? 'chat')
            : undefined;

      setContextMenu({
        x: event.clientX,
        y: event.clientY,
        type,
        targetId: id,
        currentCollectionId,
        isRunning,
        isSubSession,
        currentStatus,
      });
    },
    [chatById, projectId, taskById],
  );

  const startEditingCollection = useCallback(() => {
    if (!collection) return;
    setEditingLabel(collection.label);
    setIsEditingCollection(true);
  }, [collection]);

  const finishItemRename = useCallback(() => setRenamingItem(null), []);
  const closeContextMenu = useCallback(() => setContextMenu(null), []);

  const commitCollectionRename = useCallback(() => {
    if (!collection) return;

    const trimmedLabel = editingLabel.trim();
    setIsEditingCollection(false);

    if (trimmedLabel && trimmedLabel !== collection.label) {
      useCollectionStore.getState().updateCollection(collection.id, trimmedLabel, collection.color);
    }
  }, [collection, editingLabel]);

  useEffect(() => {
    if (isEditingCollection && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [isEditingCollection]);

  const handleContextMenuRename = useCallback(() => {
    if (!contextMenu) return;
    setRenamingItem({ type: contextMenu.type, id: contextMenu.targetId });
  }, [contextMenu]);

  const handleContextMenuDelete = useCallback(() => {
    if (!contextMenu) return;

    if (contextMenu.type === 'task') {
      setTaskIdToDelete(contextMenu.targetId);
      return;
    }

    onSessionDelete?.(contextMenu.targetId);
  }, [contextMenu, onSessionDelete]);

  const handleContextMenuArchive = useCallback(() => {
    if (!contextMenu) return;

    // A sub-session row targets the session itself, never its task.
    if (contextMenu.type === 'task' && !contextMenu.isSubSession) {
      void useTaskStore.getState().toggleTaskArchive(contextMenu.targetId, true);
      return;
    }

    onSessionArchive?.(contextMenu.targetId);
  }, [contextMenu, onSessionArchive]);

  const handleContextMenuGenerateTitle = useCallback(() => {
    if (!contextMenu || !onSessionGenerateTitle) return;

    const task = contextMenu.type === 'task'
      ? useTaskStore.getState().getTask(contextMenu.targetId) ?? taskById.get(contextMenu.targetId)
      : undefined;
    const targetSessionId =
      contextMenu.type === 'task'
        ? task?.sessions[0]?.id
        : contextMenu.targetId;

    if (targetSessionId) {
      onSessionGenerateTitle(targetSessionId);
    }
  }, [contextMenu, onSessionGenerateTitle, taskById]);

  const handleContextMenuStopProcess = useCallback(() => {
    if (!contextMenu || !onSessionStopProcess) return;

    if (contextMenu.type === 'chat') {
      onSessionStopProcess(contextMenu.targetId);
      return;
    }

    const task = useTaskStore.getState().getTask(contextMenu.targetId) ?? taskById.get(contextMenu.targetId);
    for (const session of task?.sessions ?? []) {
      const liveSession = projectViewWorkspaceState.resolveSession(
        session.id,
        task?.projectViewId,
      );
      if (resolveSessionRuntimePresentation(liveSession ?? session).canStop) {
        onSessionStopProcess(session.id);
      }
    }
  }, [contextMenu, onSessionStopProcess, taskById]);

  const handleContextMenuRestartProcess = useCallback(() => {
    if (!contextMenu || !onSessionRestartProcess) return;

    if (contextMenu.type === 'chat') {
      onSessionRestartProcess(contextMenu.targetId);
      return;
    }

    const task = useTaskStore.getState().getTask(contextMenu.targetId) ?? taskById.get(contextMenu.targetId);
    for (const session of task?.sessions ?? []) {
      const liveSession = projectViewWorkspaceState.resolveSession(session.id, task?.projectViewId);
      if (resolveSessionRuntimePresentation(liveSession ?? session).canStop) {
        onSessionRestartProcess(session.id);
      }
    }
  }, [contextMenu, onSessionRestartProcess, taskById]);

  const renderTaskRow = (task: TaskEntity) => (
    <TaskItemRow
      key={`task:${task.id}`}
      task={task}
      displaySessions={taskSessionsOverride?.get(task.id)}
      activeSessionId={activeSessionId}
      onSessionClick={onSessionClick}
      onSessionDoubleClick={onSessionDoubleClick}
      onContextMenu={openItemContextMenu}
      isDragging={draggingItemId === task.id}
      isJustDropped={justDroppedId === task.id}
      dropIndicatorBefore={dropIndicator?.targetId === task.id && dropIndicator.position === 'before'}
      dropIndicatorAfter={dropIndicator?.targetId === task.id && dropIndicator.position === 'after'}
      onDragStart={(event) => onItemDragStart('task', task.id, task.collectionId ?? null, projectId, event)}
      onDragEnd={onItemDragEnd}
      onDragOverItem={(event) => onItemDragOverItem(task.id, collectionScopeId, 'task', projectId, event)}
      onRename={onTaskRename}
      onSessionRename={onSessionRename}
      onSessionArchive={onSessionArchive}
      renamingSessionId={renamingItem?.type === 'chat' ? renamingItem.id : null}
      isRenameRequested={renamingItem?.type === 'task' && renamingItem.id === task.id}
      onRenameComplete={finishItemRename}
      onAddSession={(providerId, executionMode) => createSessionInTask(task, providerId, executionMode)}
      onStopProcess={onSessionStopProcess}
      disableDnd={disableDnd}
      allowPanelSessionDnd={allowPanelSessionDnd}
      projectLabel={itemProjectLabels?.get(`task:${task.id}`)}
    />
  );

  const renderChatRow = (session: UnifiedSession) => (
    <ChatItemRow
      key={`chat:${session.id}`}
      session={session}
      activeSessionId={activeSessionId}
      onSessionClick={onSessionClick}
      onSessionDoubleClick={onSessionDoubleClick}
      onContextMenu={openItemContextMenu}
      isDragging={draggingItemId === session.id}
      isJustDropped={justDroppedId === session.id}
      dropIndicatorBefore={dropIndicator?.targetId === session.id && dropIndicator.position === 'before'}
      dropIndicatorAfter={dropIndicator?.targetId === session.id && dropIndicator.position === 'after'}
      onDragStart={(event) => onItemDragStart('chat', session.id, session.collectionId ?? null, projectId, event)}
      onDragEnd={onItemDragEnd}
      onDragOverItem={(event) => onItemDragOverItem(session.id, collectionScopeId, 'chat', projectId, event)}
      onRename={onSessionRename}
      isRenameRequested={renamingItem?.type === 'chat' && renamingItem.id === session.id}
      onRenameComplete={finishItemRename}
      onArchive={onSessionArchive}
      onStopProcess={onSessionStopProcess}
      disableDnd={disableDnd}
      allowPanelSessionDnd={allowPanelSessionDnd}
      projectLabel={itemProjectLabels?.get(`chat:${session.id}`)}
    />
  );

  return (
    <div
      className={cn(
        'relative mt-0.5 first:mt-0',
        isGroupDragging && 'opacity-40',
        isGroupDragOver && 'rounded-lg ring-2 ring-(--accent) ring-inset',
      )}
      onDragOver={(event) => {
        if (disableDnd) return;
        onCollectionDragOver(collectionScopeId, projectId, event);
        onGroupDragOver(event);
      }}
      onDragLeave={(event) => {
        if (disableDnd) return;
        onCollectionDragLeave(collectionScopeId, projectId, event);
        onGroupDragLeave(event);
      }}
      onDrop={(event) => {
        if (disableDnd) return;
        onCollectionDrop(collection?.id ?? null, projectId, event);
        onGroupDrop(event);
      }}
      role="region"
      aria-label={collectionLabel}
      data-testid={`collection-group-${collectionId}`}
    >
      {!hideHeader && (
        <div
          {...telemetryClickAttributes('collection.section.toggle', 'workspace_list')}
          draggable={!disableDnd && !isUncategorized}
          onDragStart={
            !disableDnd && !isUncategorized
              ? (event) => onGroupDragStart(collectionScopeId, collection?.id ?? null, projectId, event)
              : undefined
          }
          onDragEnd={!disableDnd && !isUncategorized ? onGroupDragEnd : undefined}
          className={cn(
            'group/collection relative flex select-none items-center rounded-md transition-colors duration-150',
            SIDEBAR_TREE_ROW_GUTTER,
            SIDEBAR_TREE_ROW_SPACING,
            !isEmpty && 'cursor-pointer',
            !disableDnd && !isUncategorized && 'cursor-grab active:cursor-grabbing',
            'hover:bg-(--sidebar-hover)/60',
            isUncategorized && 'opacity-70',
            isDragOver && !isGroupDragOver && 'bg-[color-mix(in_srgb,var(--accent)_12%,transparent)]',
          )}
          onClick={isEmpty ? undefined : onToggleCollapse}
          data-testid={`collection-header-${collectionId}`}
        >
          <span className={SIDEBAR_TREE_TWISTIE_SLOT} aria-hidden>
            {!isEmpty && (
              <ChevronRight
                className={cn(SIDEBAR_TREE_CHEVRON, !isCollapsed && 'rotate-90')}
                data-testid={`collection-twistie-${collectionId}`}
              />
            )}
          </span>
          <div className={cn('relative', SIDEBAR_TREE_LEADING_SLOT)}>
            <Tag className="h-3.5 w-3.5 text-(--text-muted)" />
            {collectionIndicatorStatus && isCollapsed && (
              <span data-testid={`collection-status-indicator-${collectionId}`}>
                <ItemStatusIndicator
                  isProcessing={collectionIndicatorStatus === 'processing'}
                  isAwaitingUser={collectionIndicatorStatus === 'awaiting-user'}
                  hasUnread={collectionIndicatorStatus === 'unread'}
                  isRunning={collectionIndicatorStatus === 'running'}
                  placement="corner"
                  surface="sidebar"
                />
              </span>
            )}
          </div>

          {isEditingCollection ? (
            <input
              {...telemetryClickAttributes('collection.rename_input', 'workspace_list')}
              ref={editInputRef}
              value={editingLabel}
              onChange={(event) => setEditingLabel(event.target.value)}
              onBlur={commitCollectionRename}
              onKeyDown={(event) => {
                if (event.key === 'Enter') commitCollectionRename();
                if (event.key === 'Escape') setIsEditingCollection(false);
              }}
              onClick={(event) => event.stopPropagation()}
              className="min-w-0 flex-1 rounded border border-(--accent) bg-transparent px-1 py-0.5 text-[0.8125rem] font-medium leading-snug outline-none"
              style={{ color: 'var(--sidebar-text-active)' }}
            />
          ) : (
            <span
              className="flex flex-1 items-center gap-1.5 leading-snug"
              style={{ color: 'var(--sidebar-text-active)' }}
            >
              <span className="truncate text-[0.8125rem] font-medium">{collectionLabel}</span>
              <span className="tabular-nums text-[0.625rem] font-normal text-(--text-muted) opacity-50">
                {totalItems}
              </span>
            </span>
          )}

          {!hideHeaderActions && (
            <div
              {...telemetryIgnoreAttributes('event_boundary')}
              className={cn(
                'flex items-center gap-0.5 transition-opacity duration-150',
                // Below the Phone viewport step these stay visible: a phone has
                // no hover, so a hover-revealed control is one it can never
                // find. The reveal is kept from `sm` up, where a pointer is
                // what actually drives the UI.
                isQuickCreateOpen
                  ? 'opacity-100'
                  : 'opacity-100 sm:opacity-0 sm:group-hover/collection:opacity-100',
              )}
              onClick={(event) => event.stopPropagation()}
            >
              <button
                {...telemetryClickAttributes('collection.quick_create.open', 'workspace_list')}
                ref={quickCreateTriggerRef}
                type="button"
                onClick={() => setIsQuickCreateOpen((prev) => !prev)}
                className={cn(
                  'rounded p-0.5 text-(--text-muted) transition-colors hover:bg-(--sidebar-hover) hover:text-(--sidebar-text-active)',
                  // #244 made this visible on a phone; being visible and being
                  // hittable are different properties, and 15px was the second
                  // one missing (#259).
                  PHONE_TOUCH_TARGET,
                  isQuickCreateOpen && 'bg-(--sidebar-hover) text-(--sidebar-text-active)',
                )}
                aria-label="Create in collection"
                data-testid={`collection-quick-create-toggle-${collectionId}`}
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
              {!isUncategorized && (
                <CollectionHeaderMenu collectionId={collectionId} onEdit={startEditingCollection} />
              )}
            </div>
          )}
        </div>
      )}

      {!hideHeader && !hideHeaderActions && isQuickCreateOpen && (
        <CollectionQuickCreateSheet
          collection={collection}
          projectId={projectId}
          projectDir={projectDir}
          anchorRef={quickCreateTriggerRef}
          onClose={() => setIsQuickCreateOpen(false)}
        />
      )}

      {!isCollapsed && (
        <div
          className={cn('relative space-y-px', !hideHeader && SIDEBAR_TREE_CHILD_INDENT)}
        >
          {!hideHeader && totalItems > 0 && <div aria-hidden className={SIDEBAR_TREE_INDENT_GUIDE} />}
          {orderedItems ? (
            orderedItems.map((item) => {
              if (item.type === 'task') {
                const task = taskById.get(item.id);
                return task ? renderTaskRow(task) : null;
              }

              const session = chatById.get(item.id);
              return session ? renderChatRow(session) : null;
            })
          ) : (
            <>
              {tasks.map((task) => renderTaskRow(task))}

              {chats.length > 0 && (
                <div className="relative space-y-px">
                  {tasks.length > 0 && (
                    <div className="pointer-events-none absolute -top-px left-4 right-4 h-px bg-(--divider) opacity-20" />
                  )}
                  {chats.map((session) => renderChatRow(session))}
                </div>
              )}
            </>
          )}

          {totalItems === 0 && (
            <div
              className={cn(
                'px-3 py-2 text-center text-[0.6875rem] font-normal text-(--text-muted) transition-opacity duration-200',
                isDragActive ? 'opacity-35' : 'opacity-0',
                isDragOver && 'text-(--accent) opacity-70',
              )}
            >
              Drop here
            </div>
          )}
        </div>
      )}


      {contextMenu && (
        <CollectionContextMenu
          menu={contextMenu}
          projectViewId={projectId}
          favoriteSessionId={contextMenuFavoriteSessionId}
          collections={contextMenuCollections}
          onClose={closeContextMenu}
          onRename={handleContextMenuRename}
          onDelete={handleContextMenuDelete}
          onArchive={handleContextMenuArchive}
          onOpenInNewTab={contextMenu.type === 'chat' ? () => onSessionOpenInNewTab?.(contextMenu.targetId) : undefined}
          onGenerateTitle={onSessionGenerateTitle ? handleContextMenuGenerateTitle : undefined}
          onStopProcess={contextMenu.isRunning ? handleContextMenuStopProcess : undefined}
          onRestartProcess={contextMenu.isRunning ? handleContextMenuRestartProcess : undefined}
          onRunPreparation={
            contextMenuTask && canPrepareTask(contextMenuTask, projectHasPreparationScript)
              ? () => requestPreparation(contextMenuTask.id)
              : undefined
          }
          onStatusChange={
            contextMenu.type === 'task' && !contextMenu.isSubSession && onTaskStatusChange
              ? (status) => onTaskStatusChange(contextMenu.targetId, status)
              : contextMenu.type === 'chat' && !contextMenu.isSubSession && onChatStatusChange
                ? (status) => onChatStatusChange(contextMenu.targetId, status)
              : undefined
          }
        />
      )}

      {preparationConfirmDialog}

      {taskIdToDelete && (
        <DeleteTaskDialog
          task={tasks.find((task) => task.id === taskIdToDelete) ?? null}
          isOpen={taskIdToDelete !== null}
          onConfirm={async () => {
            onTaskDelete?.(taskIdToDelete);
            setTaskIdToDelete(null);
          }}
          onCancel={() => setTaskIdToDelete(null)}
        />
      )}
    </div>
  );
});
