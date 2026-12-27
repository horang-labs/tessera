'use client';

import {
  memo,
  useCallback,
  useState,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
} from 'react';
import { useBoardStore } from '@/stores/board-store';
import { useSessionStore } from '@/stores/session-store';
import { useCollectionStore } from '@/stores/collection-store';
import { useTaskStore } from '@/stores/task-store';
import { useChatStore } from '@/stores/chat-store';
import { useSelectionStore } from '@/stores/selection-store';
import { usePanelStore, selectActiveTab } from '@/stores/panel-store';
import { useTabStore } from '@/stores/tab-store';
import { useSettingsStore } from '@/stores/settings-store';
import { getProviderSessionRuntimeConfig } from '@/lib/settings/provider-defaults';
import { captureTelemetryEvent } from '@/lib/telemetry/client';
import { useSessionCrud } from '@/hooks/use-session-crud';
import {
  useSessionClickHandlers,
  tryForwardClickToMainWindow,
} from '@/hooks/use-session-click-handlers';
import { getKanbanMultiSessionDragIds, setKanbanChatDragData } from '@/lib/dnd/panel-session-drag';
import {
  getKanbanScopeProjectIds,
  selectKanbanProjectionItems,
} from '@/lib/kanban/board-scope';
import { WORKFLOW_STATUS_ORDER } from '@/types/task-entity';
import type { WorkflowStatus, TaskEntity } from '@/types/task-entity';
import { TASK_DND_MIME, TASK_MULTI_DND_MIME } from '@/types/task';
import type { UnifiedSession } from '@/types/chat';
import { mergeTasksWithLiveSessions } from '@/lib/tasks/merge-tasks-with-live-sessions';
import { selectRunningKanbanItems } from '@/lib/kanban/running-filter';
import { CollectionFilterBar } from './collection-filter-bar';
import { PortfolioFilterBar } from './portfolio-filter-bar';
import { KanbanItemFilter } from './kanban-item-filter';
import { KanbanChatColumn, KanbanWorkflowColumn } from './kanban-column';
import { KanbanScrollControls } from './kanban-scroll-controls';
import { TaskContextMenu } from '@/components/chat/task-context-menu';
import {
  canPrepareTask,
  useProjectHasPreparationScript,
  useWorktreePreparation,
} from '@/hooks/use-worktree-preparation';
import { DeleteSessionDialog } from '@/components/chat/delete-session-dialog';
import { DeleteTaskDialog } from '@/components/chat/delete-task-dialog';
import { wsClient } from '@/lib/ws/client';
import { fetchWithClientId } from '@/lib/api/fetch-with-client-id';
import {
  getKanbanScrollPosition,
  getKanbanScrollPositionKey,
  saveKanbanScrollPosition,
} from '@/lib/kanban-scroll-position';
import type { Collection } from '@/types/collection';
import { resolveSessionRuntimePresentation } from '@/lib/session/session-runtime-presentation';
import { resolveVisibleWorkspaceSessionId } from '@/lib/session/active-workspace-session';
import type { AgentExecutionMode } from '@/lib/session/agent-execution-mode';
import { buildTaskChildSession } from '@/lib/session/task-child-session';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import {
  useOriginProjectRepresentation,
  useProjectViewRepresentation,
  useProjectViewSessions,
} from '@/hooks/use-project-view-workspace-state';
import { ALL_PROJECTS_SENTINEL } from '@/lib/constants/project-strip';
import { useI18n } from '@/lib/i18n';

/**
 * KanbanBoard -- collection-based kanban with Chat column + Workflow columns.
 *
 * Layout:
 *   [Filter bar: All | collection1 | collection2 | ...]
 *   [Todo] [Doing] [Review] [Done] | [Chat col]
 *
 * - Chat cards: direct Sessions from the active Project View projection
 * - Workflow columns: tasks grouped by workflowStatus
 * - Collection filter: narrows both chat and task items by collectionId
 */
const EMPTY_COLLECTIONS: Collection[] = [];
const SCROLL_ANCHOR_EPSILON = 1;
const SCROLL_END_SNAP_THRESHOLD = 16;
const RESIZE_SCROLL_SUPPRESSION_MS = 500;

interface ScrollSnapshot {
  clientWidth: number;
  scrollLeft: number;
  scrollWidth: number;
}

export const KanbanBoard = memo(function KanbanBoard() {
  const { t } = useI18n();
  const scrollAreaId = useId();
  const scrollAreaRef = useRef<HTMLDivElement>(null);
  const scrollSnapshotRef = useRef<ScrollSnapshot>({
    clientWidth: 0,
    scrollLeft: 0,
    scrollWidth: 0,
  });
  const anchorRightEdgeRef = useRef<number | null>(null);
  const anchorAtRightEndRef = useRef(false);
  const suppressScrollAnchorUpdateRef = useRef(false);
  const hasRestoredScrollPositionRef = useRef(false);
  const scrollPositionKeyRef = useRef<string>('');

  // Board store
  const selectedProjectDir = useBoardStore((s) => s.selectedProjectDir);
  const activeCollectionFilter = useBoardStore((s) => s.activeCollectionFilter);
  const setCollectionFilter = useBoardStore((s) => s.setCollectionFilter);
  const isKanbanRunningFilterActive = useBoardStore((s) => s.isKanbanRunningFilterActive);
  const setKanbanRunningFilterActive = useBoardStore((s) => s.setKanbanRunningFilterActive);
  const peekSessionId = useBoardStore((s) => s.peekSessionId);
  const peekFileRef = useBoardStore((s) => s.peekFileRef);
  const openSessionPeek = useBoardStore((s) => s.openSessionPeek);
  const closeSessionPeek = useBoardStore((s) => s.closeSessionPeek);
  const kanbanSessionOpenMode = useSettingsStore(
    (state) => state.settings.kanbanSessionOpenMode,
  );

  // Collection store
  const collectionsByProject = useCollectionStore((s) => s.collectionsByProject);
  const loadedCollectionProjects = useCollectionStore((s) => s.loadedProjects);

  // Session store
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const selectionSessionId = resolveVisibleWorkspaceSessionId({
    activeSessionId,
    peekSessionId,
    isKanbanPeekLayout: kanbanSessionOpenMode === 'peek',
  });
  const scrollPositionKey = getKanbanScrollPositionKey(
    selectedProjectDir,
    activeCollectionFilter,
    isKanbanRunningFilterActive,
  );
  const [portfolioProjectFilter, setPortfolioProjectFilter] = useState<string | null>(null);
  const isAllProjects = selectedProjectDir === ALL_PROJECTS_SENTINEL;
  const selectedRepresentation = useProjectViewRepresentation(
    isAllProjects ? null : selectedProjectDir,
  );
  const originRepresentation = useOriginProjectRepresentation();
  const scope = selectedProjectDir
    ? isAllProjects
      ? { kind: 'all-projects' as const, projectIds: originRepresentation.projects.map(
          (project) => project.encodedDir,
        ) }
      : { kind: 'project' as const, projectId: selectedProjectDir }
    : null;
  const scopeProjectIdsKey = JSON.stringify(getKanbanScopeProjectIds(scope));
  const scopeProjectIds = useMemo(
    () => JSON.parse(scopeProjectIdsKey) as string[],
    [scopeProjectIdsKey],
  );
  const scopeData = useMemo(
    () => {
      const representation = isAllProjects
        ? originRepresentation
        : selectedRepresentation
          ? {
              projects: [selectedRepresentation.project],
              sessions: selectedRepresentation.sessions,
              tasks: selectedRepresentation.tasks,
            }
          : { projects: [], sessions: [], tasks: [] };
      return {
        ...representation,
        collectionsByProject: Object.fromEntries(
          scopeProjectIds.map((projectId) => [
            projectId,
            collectionsByProject[projectId] ?? EMPTY_COLLECTIONS,
          ]),
        ),
      };
    }, [collectionsByProject, isAllProjects, originRepresentation, scopeProjectIds, selectedRepresentation],
  );
  const focusedProjectId = isAllProjects
    ? portfolioProjectFilter
    : scope?.kind === 'project'
      ? scope.projectId
      : null;
  const collections = focusedProjectId
    ? collectionsByProject[focusedProjectId] ?? EMPTY_COLLECTIONS
    : EMPTY_COLLECTIONS;
  const collectionsLoadedForProject = focusedProjectId
    ? Boolean(loadedCollectionProjects[focusedProjectId])
    : false;

  useEffect(function keepKanbanViewportAnchoredOnResize() {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;
    let trailingScrollFrame: number | null = null;
    let trailingResizeFrame: number | null = null;
    let resizeSuppressTimeout: ReturnType<typeof setTimeout> | null = null;

    const captureScrollPosition = (updateAnchor: boolean) => {
      if (updateAnchor) {
        if (scrollArea.scrollLeft > SCROLL_ANCHOR_EPSILON) {
          const rightEdge = scrollArea.scrollLeft + scrollArea.clientWidth;
          anchorAtRightEndRef.current =
            scrollArea.scrollWidth - rightEdge <= SCROLL_END_SNAP_THRESHOLD;
          anchorRightEdgeRef.current = anchorAtRightEndRef.current
            ? scrollArea.scrollWidth
            : rightEdge;
        } else {
          anchorAtRightEndRef.current = false;
          anchorRightEdgeRef.current = null;
        }
      }

      scrollSnapshotRef.current = {
        clientWidth: scrollArea.clientWidth,
        scrollLeft: scrollArea.scrollLeft,
        scrollWidth: scrollArea.scrollWidth,
      };
      if (scrollPositionKeyRef.current && hasRestoredScrollPositionRef.current) {
        saveKanbanScrollPosition(scrollPositionKeyRef.current, scrollArea.scrollLeft);
      }
    };

    const rememberScrollPosition = () => {
      captureScrollPosition(!suppressScrollAnchorUpdateRef.current);
      if (trailingScrollFrame !== null) {
        cancelAnimationFrame(trailingScrollFrame);
      }
      trailingScrollFrame = requestAnimationFrame(() => {
        trailingScrollFrame = null;
        captureScrollPosition(!suppressScrollAnchorUpdateRef.current);
      });
    };

    rememberScrollPosition();
    scrollArea.addEventListener('scroll', rememberScrollPosition, { passive: true });

    if (typeof ResizeObserver === 'undefined') {
      return () => {
        if (trailingScrollFrame !== null) {
          cancelAnimationFrame(trailingScrollFrame);
        }
        if (trailingResizeFrame !== null) {
          cancelAnimationFrame(trailingResizeFrame);
        }
        if (resizeSuppressTimeout !== null) {
          clearTimeout(resizeSuppressTimeout);
        }
        scrollArea.removeEventListener('scroll', rememberScrollPosition);
      };
    }

    const suppressAnchorUpdatesDuringResize = () => {
      suppressScrollAnchorUpdateRef.current = true;
      if (resizeSuppressTimeout !== null) {
        clearTimeout(resizeSuppressTimeout);
      }
      resizeSuppressTimeout = setTimeout(() => {
        suppressScrollAnchorUpdateRef.current = false;
        resizeSuppressTimeout = null;
      }, RESIZE_SCROLL_SUPPRESSION_MS);
    };

    const applyRightEdgeAnchor = (anchorRightEdge: number) => {
      const currentClientWidth = scrollArea.clientWidth;
      const currentScrollWidth = scrollArea.scrollWidth;
      const maxScrollLeft = Math.max(0, currentScrollWidth - currentClientWidth);
      suppressAnchorUpdatesDuringResize();
      scrollArea.scrollLeft = Math.max(
        0,
        Math.min(maxScrollLeft, anchorRightEdge - currentClientWidth),
      );
      scrollSnapshotRef.current = {
        clientWidth: currentClientWidth,
        scrollLeft: scrollArea.scrollLeft,
        scrollWidth: currentScrollWidth,
      };
    };

    const resizeObserver = new ResizeObserver(() => {
      const previous = scrollSnapshotRef.current;
      const nextClientWidth = scrollArea.clientWidth;
      const nextScrollWidth = scrollArea.scrollWidth;
      const measuredRightEdge =
        scrollArea.scrollLeft > SCROLL_ANCHOR_EPSILON
          ? scrollArea.scrollLeft + previous.clientWidth
          : null;
      const previousScrollWidth = previous.scrollWidth || nextScrollWidth;
      if (
        measuredRightEdge !== null &&
        previousScrollWidth - measuredRightEdge <= SCROLL_END_SNAP_THRESHOLD
      ) {
        anchorAtRightEndRef.current = true;
      }
      let anchorRightEdge =
        anchorAtRightEndRef.current
          ? previousScrollWidth
          : anchorRightEdgeRef.current === null
          ? measuredRightEdge
          : measuredRightEdge === null
            ? anchorRightEdgeRef.current
            : Math.max(anchorRightEdgeRef.current, measuredRightEdge);
      if (
        anchorRightEdge !== null &&
        previousScrollWidth - anchorRightEdge <= SCROLL_END_SNAP_THRESHOLD
      ) {
        anchorRightEdge = previousScrollWidth;
      }

      if (
        previous.clientWidth > 0 &&
        anchorRightEdge !== null &&
        Math.abs(previous.clientWidth - nextClientWidth) > SCROLL_ANCHOR_EPSILON
      ) {
        anchorRightEdgeRef.current = anchorRightEdge;
        applyRightEdgeAnchor(anchorRightEdge);
        if (trailingResizeFrame !== null) {
          cancelAnimationFrame(trailingResizeFrame);
        }
        trailingResizeFrame = requestAnimationFrame(() => {
          trailingResizeFrame = null;
          applyRightEdgeAnchor(anchorRightEdge);
        });
      }

      scrollSnapshotRef.current = {
        clientWidth: nextClientWidth,
        scrollLeft: scrollArea.scrollLeft,
        scrollWidth: nextScrollWidth,
      };
    });

    resizeObserver.observe(scrollArea);

    return () => {
      if (trailingScrollFrame !== null) {
        cancelAnimationFrame(trailingScrollFrame);
      }
      if (trailingResizeFrame !== null) {
        cancelAnimationFrame(trailingResizeFrame);
      }
      if (resizeSuppressTimeout !== null) {
        clearTimeout(resizeSuppressTimeout);
      }
      resizeObserver.disconnect();
      scrollArea.removeEventListener('scroll', rememberScrollPosition);
    };
  }, []);

  useLayoutEffect(function restoreKanbanScrollPosition() {
    const scrollArea = scrollAreaRef.current;
    if (!scrollArea) return;

    hasRestoredScrollPositionRef.current = false;
    scrollPositionKeyRef.current = scrollPositionKey;

    const savedScrollLeft = getKanbanScrollPosition(scrollPositionKey);
    const restore = () => {
      const maxScrollLeft = Math.max(0, scrollArea.scrollWidth - scrollArea.clientWidth);
      scrollArea.scrollLeft = Math.max(0, Math.min(maxScrollLeft, savedScrollLeft));
      scrollSnapshotRef.current = {
        clientWidth: scrollArea.clientWidth,
        scrollLeft: scrollArea.scrollLeft,
        scrollWidth: scrollArea.scrollWidth,
      };
      hasRestoredScrollPositionRef.current = true;
      saveKanbanScrollPosition(scrollPositionKey, scrollArea.scrollLeft);
    };

    // Restore once during the commit so a filter-mode transition cannot paint at
    // scrollLeft=0, then once more after layout settles (cards may resize the row).
    restore();
    const restoreFrame = requestAnimationFrame(restore);

    return () => {
      cancelAnimationFrame(restoreFrame);
    };
  }, [scrollPositionKey]);

  // Load project-scoped board data without exposing the All Projects sentinel
  // to APIs that require a real project ID.
  useEffect(() => {
    if (scopeProjectIds.length === 0) return;
    const setCurrent = !isAllProjects;
    void Promise.all(
      scopeProjectIds.flatMap((projectId) => [
        useCollectionStore.getState().loadCollections(projectId, { setCurrent }),
        useTaskStore.getState().loadTasks(projectId, { setCurrent }),
      ]),
    );
  }, [isAllProjects, scopeProjectIds]);

  useEffect(() => {
    if (!isAllProjects) {
      setPortfolioProjectFilter(null);
      return;
    }
    if (
      portfolioProjectFilter &&
      !scopeProjectIds.includes(portfolioProjectFilter)
    ) {
      setPortfolioProjectFilter(null);
    }
  }, [isAllProjects, portfolioProjectFilter, scopeProjectIds]);

  useEffect(() => {
    if (isAllProjects && activeCollectionFilter) {
      setCollectionFilter(null);
    }
  }, [activeCollectionFilter, isAllProjects, setCollectionFilter]);

  // Session CRUD
  const { deleteSession, generateTitle, renameSession } = useSessionCrud();

  // Get sessions and tasks for the active board scope. The optional portfolio
  // filter narrows the aggregate without changing the selected project scope.
  const allSessions = useMemo(() => {
    if (!portfolioProjectFilter || !isAllProjects) return scopeData.sessions;
    return scopeData.sessions.filter((session) => session.projectDir === portfolioProjectFilter);
  }, [isAllProjects, portfolioProjectFilter, scopeData.sessions]);

  const tasks = useMemo(() => {
    if (!portfolioProjectFilter || !isAllProjects) return scopeData.tasks;
    return scopeData.tasks.filter((task) => task.projectId === portfolioProjectFilter);
  }, [isAllProjects, portfolioProjectFilter, scopeData.tasks]);

  // The selected Project projection already separates direct Sessions from
  // immediate linked Worktrees. Do not infer that distinction again from the
  // canonical Session's taskId: the same Session is a linked child in A and a
  // direct Chat in C.
  const projectionItems = useMemo(
    () => selectKanbanProjectionItems({ sessions: allSessions, tasks }, activeCollectionFilter),
    [activeCollectionFilter, allSessions, tasks],
  );
  const liveProjectionItems = useMemo(() => ({
    tasks: mergeTasksWithLiveSessions(projectionItems.tasks, allSessions),
    chats: projectionItems.chats,
  }), [allSessions, projectionItems.chats, projectionItems.tasks]);
  const runningProjectionItems = useMemo(
    () => selectRunningKanbanItems({
      tasks: liveProjectionItems.tasks,
      chats: liveProjectionItems.chats,
    }),
    [liveProjectionItems.chats, liveProjectionItems.tasks],
  );
  const visibleProjectionItems = isKanbanRunningFilterActive
    ? runningProjectionItems
    : liveProjectionItems;
  const chatSessions = visibleProjectionItems.chats;

  // Apply collection filter
  const filteredChats = useMemo(() => {
    return chatSessions
      .filter((session) => !session.workflowStatus)
      .slice()
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }, [chatSessions]);

  const workflowChatsByStatus = useMemo(() => {
    const map: Record<WorkflowStatus, UnifiedSession[]> = {
      todo: [],
      in_progress: [],
      in_review: [],
      done: [],
    };
    for (const session of chatSessions) {
      const status = session.workflowStatus;
      if (status && map[status]) {
        map[status].push(session);
      }
    }
    for (const status of WORKFLOW_STATUS_ORDER) {
      map[status].sort((a, b) => a.sortOrder - b.sortOrder);
    }
    return map;
  }, [chatSessions]);

  const filteredTasks = visibleProjectionItems.tasks;

  useEffect(() => {
    if (!activeCollectionFilter) return;
    // Don't clear the filter while collections are still loading -- otherwise a
    // popout opened with a hydrated filter would see an empty collection list
    // and reset itself before loadCollections() resolves.
    if (!collectionsLoadedForProject) return;
    if (collections.some((collection) => collection.id === activeCollectionFilter)) return;
    setCollectionFilter(null);
  }, [activeCollectionFilter, collections, collectionsLoadedForProject, setCollectionFilter]);

  const selectedProject = useMemo(() => {
    if (!focusedProjectId) return null;
    return scopeData.projects.find((project) => project.encodedDir === focusedProjectId) ?? null;
  }, [focusedProjectId, scopeData.projects]);

  const portfolioFilterProjects = useMemo(() => {
    const items = selectKanbanProjectionItems(scopeData, null);
    const projectIds = new Set([
      ...items.chats.map((session) => session.projectDir),
      ...items.tasks.map((task) => task.projectId),
    ]);
    return scopeData.projects.filter((project) =>
      projectIds.has(project.encodedDir) || project.encodedDir === portfolioProjectFilter
    );
  }, [scopeData, portfolioProjectFilter]);

  const visibleProjects = useMemo(() => {
    if (!isAllProjects || !portfolioProjectFilter) return scopeData.projects;
    return scopeData.projects.filter((project) => project.encodedDir === portfolioProjectFilter);
  }, [isAllProjects, portfolioProjectFilter, scopeData.projects]);

  const activeCollection = useMemo(() => {
    if (!activeCollectionFilter) return null;
    return collections.find((collection) => collection.id === activeCollectionFilter) ?? null;
  }, [activeCollectionFilter, collections]);

  // Group tasks by workflow status
  const tasksByStatus = useMemo(() => {
    const map: Record<WorkflowStatus, TaskEntity[]> = {
      todo: [],
      in_progress: [],
      in_review: [],
      done: [],
    };
    for (const task of filteredTasks) {
      const status = task.workflowStatus;
      if (map[status]) {
        map[status].push(task);
      }
    }
    for (const status of WORKFLOW_STATUS_ORDER) {
      map[status].sort((a, b) => a.sortOrder - b.sortOrder);
    }
    return map;
  }, [filteredTasks]);

  // Compute ordered IDs for Shift+Click range select
  const orderedIds = useMemo(() => {
    const ids: string[] = [];
    // Match the rendered board order exactly so Shift+Click range selection
    // uses the same primary session IDs and intra-task session ordering.
    for (const status of WORKFLOW_STATUS_ORDER) {
      if (isAllProjects) {
        for (const project of visibleProjects) {
          for (const task of tasksByStatus[status]) {
            if (task.projectId !== project.encodedDir) continue;
            for (const session of task.sessions) {
              ids.push(session.id);
            }
          }
          for (const session of workflowChatsByStatus[status]) {
            if (session.projectDir === project.encodedDir) {
              ids.push(session.id);
            }
          }
        }
      } else {
        for (const task of tasksByStatus[status]) {
          for (const session of task.sessions) {
            ids.push(session.id);
          }
        }
        for (const session of workflowChatsByStatus[status]) {
          ids.push(session.id);
        }
      }
    }
    for (const session of filteredChats) {
      ids.push(session.id);
    }
    return ids;
  }, [filteredChats, isAllProjects, tasksByStatus, visibleProjects, workflowChatsByStatus]);

  // Click handlers
  const handleOpenSessionPeek = useCallback((session: UnifiedSession) => {
    openSessionPeek(session.id);
  }, [openSessionPeek]);
  const { handleSessionClick, handleSessionDoubleClick } = useSessionClickHandlers({
    orderedIds,
    onOpenSession: kanbanSessionOpenMode === 'peek' ? handleOpenSessionPeek : undefined,
  });

  useEffect(() => {
    if (kanbanSessionOpenMode !== 'peek' && (peekSessionId || peekFileRef)) {
      closeSessionPeek();
    }
  }, [closeSessionPeek, kanbanSessionOpenMode, peekFileRef, peekSessionId]);

  const handleChatDragStart = useCallback((sessionId: string, e: React.DragEvent) => {
    const selectionStore = useSelectionStore.getState();
    const isMultiDrag = selectionStore.selectedIds.size > 1 && selectionStore.selectedIds.has(sessionId);

    if (selectionStore.selectedIds.size > 0 && !selectionStore.selectedIds.has(sessionId)) {
      selectionStore.clearSelection();
    }

    setKanbanChatDragData(e.dataTransfer, sessionId);
    if (isMultiDrag) {
      e.dataTransfer.setData(TASK_MULTI_DND_MIME, JSON.stringify([...selectionStore.selectedIds]));
    }
    requestAnimationFrame(() => {
      useBoardStore.getState().setDragging(sessionId);
    });
  }, []);

  const handleChatDragEnd = useCallback((_e: React.DragEvent) => {
    useBoardStore.getState().setDragging(null);
    useBoardStore.getState().setDragOver(null);
    useBoardStore.getState().setDropIndicator(null);
  }, []);

  const handleChatSessionDragOver = useCallback((sessionId: string, status: string, e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes(TASK_DND_MIME)) return;

    const draggingSessionId = useBoardStore.getState().draggingTaskId;
    if (!draggingSessionId || draggingSessionId === sessionId) {
      if (useBoardStore.getState().dropIndicator) {
        useBoardStore.getState().setDropIndicator(null);
      }
      return;
    }

    const draggingSession = projectViewWorkspaceState.resolveSession(
      draggingSessionId,
      focusedProjectId ?? undefined,
    );
    const targetSession = projectViewWorkspaceState.resolveSession(
      sessionId,
      focusedProjectId ?? undefined,
    );
    const draggingStatus = draggingSession?.workflowStatus ?? 'chat';
    if (!draggingSession || !targetSession) {
      if (useBoardStore.getState().dropIndicator) {
        useBoardStore.getState().setDropIndicator(null);
      }
      return;
    }

    if (draggingSession.projectDir !== targetSession.projectDir) {
      if (useBoardStore.getState().dropIndicator) {
        useBoardStore.getState().setDropIndicator(null);
      }
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'none';
      return;
    }

    if (draggingStatus !== status) {
      if (useBoardStore.getState().dropIndicator) {
        useBoardStore.getState().setDropIndicator(null);
      }
      return;
    }

    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';

    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const midY = rect.top + rect.height / 2;
    const position = e.clientY < midY ? 'before' : 'after';
    const current = useBoardStore.getState().dropIndicator;

    if (current?.targetSessionId !== sessionId || current.position !== position) {
      useBoardStore.getState().setDropIndicator({ targetSessionId: sessionId, position });
    }
  }, [focusedProjectId]);

  const handleChatColumnDragOver = useCallback((status: string, e: React.DragEvent) => {
    const hasChatDrag = e.dataTransfer.types.includes(TASK_DND_MIME);
    const hasMultiDrag = e.dataTransfer.types.includes(TASK_MULTI_DND_MIME);
    if (status !== 'chat' || (!hasChatDrag && !hasMultiDrag)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    if (useBoardStore.getState().dragOverStatus !== 'chat') {
      useBoardStore.getState().setDragOver('chat');
    }
  }, []);

  const handleChatColumnDragLeave = useCallback((status: string, e: React.DragEvent) => {
    if (status !== 'chat') return;
    const related = e.relatedTarget as Node | null;
    if (related && (e.currentTarget as HTMLElement).contains(related)) return;
    if (useBoardStore.getState().dragOverStatus === 'chat') {
      useBoardStore.getState().setDragOver(null);
    }
    useBoardStore.getState().setDropIndicator(null);
  }, []);

  const handleChatColumnDrop = useCallback((status: string, e: React.DragEvent) => {
    e.preventDefault();
    const hasChatDrag = e.dataTransfer.types.includes(TASK_DND_MIME);
    const hasMultiDrag = e.dataTransfer.types.includes(TASK_MULTI_DND_MIME);
    if (status !== 'chat' || (!hasChatDrag && !hasMultiDrag)) return;

    const sessionId = hasChatDrag ? e.dataTransfer.getData(TASK_DND_MIME) : '';
    const indicator = useBoardStore.getState().dropIndicator;
    const session = sessionId
      ? projectViewWorkspaceState.resolveSession(sessionId, focusedProjectId ?? undefined)
      : undefined;
    const multiSessionIds = getKanbanMultiSessionDragIds(e.dataTransfer);

    if (multiSessionIds.length > 1) {
      const sessionStore = useSessionStore.getState();
      let movedCount = 0;

      for (const selectedSessionId of multiSessionIds) {
        const selectedSession = projectViewWorkspaceState.resolveSession(
          selectedSessionId,
          focusedProjectId ?? undefined,
        );
        if (
          !selectedSession ||
          selectedSession.taskId ||
          !scopeProjectIds.includes(selectedSession.projectDir) ||
          !selectedSession.workflowStatus
        ) {
          continue;
        }

        sessionStore.updateChatWorkflowStatus(
          selectedSessionId,
          null,
          focusedProjectId ?? undefined,
        );
        movedCount += 1;
      }

      if (movedCount > 0) {
        useBoardStore.getState().flashDrop(sessionId || multiSessionIds[0]);
        useSelectionStore.getState().clearSelection();
        void captureTelemetryEvent('workspace_item_moved', {
          item_type: 'chat',
          move_kind: 'workflow_status',
          item_count: movedCount,
        });
      }

      useBoardStore.getState().setDragging(null);
      useBoardStore.getState().setDragOver(null);
      useBoardStore.getState().setDropIndicator(null);
      return;
    }

    if (sessionId && session?.workflowStatus) {
      useSessionStore.getState().updateChatWorkflowStatus(
        sessionId,
        null,
        focusedProjectId ?? undefined,
      );
      useBoardStore.getState().flashDrop(sessionId);
      void captureTelemetryEvent('workspace_item_moved', {
        item_type: 'chat',
        move_kind: 'workflow_status',
        item_count: 1,
      });
    } else if (sessionId && session) {
      const ids = filteredChats
        .filter((item) => item.projectDir === session.projectDir)
        .map((item) => item.id);
      const filtered = ids.filter((id) => id !== sessionId);

      if (indicator) {
        const targetIdx = filtered.indexOf(indicator.targetSessionId);
        if (targetIdx !== -1) {
          const insertIdx = indicator.position === 'before' ? targetIdx : targetIdx + 1;
          filtered.splice(insertIdx, 0, sessionId);
        }
      } else {
        filtered.push(sessionId);
      }

      useSessionStore.getState().reorderProjectSessions(
        focusedProjectId ?? session.projectDir,
        filtered,
      );
      useBoardStore.getState().flashDrop(sessionId);
      void captureTelemetryEvent('workspace_item_moved', {
        item_type: 'chat',
        move_kind: 'reorder',
        item_count: 1,
      });
    }

    useBoardStore.getState().setDragging(null);
    useBoardStore.getState().setDragOver(null);
    useBoardStore.getState().setDropIndicator(null);
  }, [filteredChats, focusedProjectId, scopeProjectIds]);

  const [quickCreateTarget, setQuickCreateTarget] = useState<{
    column: 'chat' | WorkflowStatus;
    projectId: string;
  } | null>(null);

  const handleToggleQuickCreate = useCallback((
    column: 'chat' | WorkflowStatus,
    projectId: string,
  ) => {
    setQuickCreateTarget((current) => (
      current?.column === column && current.projectId === projectId
        ? null
        : { column, projectId }
    ));
  }, []);

  const handleCloseQuickCreate = useCallback(() => {
    setQuickCreateTarget(null);
  }, []);

  const handleKanbanRunningFilterChange = useCallback((active: boolean) => {
    const scrollArea = scrollAreaRef.current;
    if (scrollArea) {
      saveKanbanScrollPosition(scrollPositionKey, scrollArea.scrollLeft);
    }
    setQuickCreateTarget(null);
    setKanbanRunningFilterActive(active);
    const boardStore = useBoardStore.getState();
    boardStore.setDragging(null);
    boardStore.setDragOver(null);
    boardStore.setDropIndicator(null);
  }, [scrollPositionKey, setKanbanRunningFilterActive]);

  const handlePortfolioProjectFilter = useCallback((projectId: string | null) => {
    setQuickCreateTarget(null);
    setPortfolioProjectFilter(projectId);
  }, []);

  // Context menu handlers for kanban chat cards
  const handleCardStatusChange = useCallback((sessionId: string, status: string) => {
    useSessionStore.getState().updateChatWorkflowStatus(
      sessionId,
      status === 'chat' ? null : status as WorkflowStatus,
      focusedProjectId ?? undefined,
    );
  }, [focusedProjectId]);

  const handleCardArchive = useCallback((taskId: string) => {
    useSessionStore.getState().toggleArchive(taskId, true);
  }, []);

  const handleCardUnarchive = useCallback((taskId: string) => {
    useSessionStore.getState().toggleArchive(taskId, false);
  }, []);

  // Delete session dialog
  const [sessionToDelete, setSessionToDelete] = useState<UnifiedSession | null>(null);
  const [taskToDelete, setTaskToDelete] = useState<TaskEntity | null>(null);
  const handleCardDelete = useCallback((taskId: string) => {
    const session = projectViewWorkspaceState.resolveSession(taskId);
    if (session) setSessionToDelete(session);
  }, []);

  const handleConfirmDelete = useCallback(async () => {
    if (!sessionToDelete) return;
    await deleteSession(sessionToDelete.id);
    setSessionToDelete(null);
  }, [sessionToDelete, deleteSession]);

  const handleConfirmTaskDelete = useCallback(async () => {
    if (!taskToDelete) return;
    await useTaskStore.getState().deleteWorktree(taskToDelete.id);
    setTaskToDelete(null);
  }, [taskToDelete]);

  const handleCardRename = useCallback(async (sessionId: string, newTitle: string) => {
    await renameSession(sessionId, newTitle);
  }, [renameSession]);

  const handleCardOpenInNewTab = useCallback(async (taskId: string) => {
    if (tryForwardClickToMainWindow(taskId, 'pin')) return;
    useTabStore.getState().createTabWithSession(taskId);
  }, []);

  const handleCardGenerateTitle = useCallback(async (taskId: string) => {
    await generateTitle(taskId);
  }, [generateTitle]);

  const handleCardStopProcess = useCallback((taskId: string) => {
    wsClient.stopSession(taskId);
    projectViewWorkspaceState.markSessionRead(taskId);
  }, []);

  const handleCardRestartProcess = useCallback((sessionId: string) => {
    wsClient.restartSession(sessionId);
    projectViewWorkspaceState.markSessionRead(sessionId);
  }, []);

  // Card click handler
  const handleChatClick = useCallback((session: UnifiedSession, event?: React.MouseEvent) => {
    handleSessionClick(session, event);
  }, [handleSessionClick]);

  const handleChatDoubleClick = useCallback((session: UnifiedSession) => {
    if (kanbanSessionOpenMode === 'peek') return;
    handleSessionDoubleClick(session);
  }, [handleSessionDoubleClick, kanbanSessionOpenMode]);

  // ── Create a new canonical Session in an existing linked Worktree ──

  const handleCreateSessionInTask = useCallback(async (
    task: TaskEntity,
    requestedProviderId?: string,
    requestedExecutionMode?: AgentExecutionMode,
  ) => {
    try {
      // If active panel already has a session, create a new tab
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

      const res = await fetchWithClientId('/api/sessions', {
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
      if (!res.ok) throw new Error('Failed to create session');
      const data = await res.json();
      // Add session to store and open in panel
      const newSession = buildTaskChildSession(task, data);
      const newSessionId = newSession.id;

      useSessionStore.getState().addSession(newSession);
      useChatStore.getState().loadHistory(newSessionId, []);

      if (useSettingsStore.getState().settings.kanbanSessionOpenMode === 'peek') {
        useBoardStore.getState().openSessionPeek(newSessionId);
      }

      // Assign to active panel
      {
        const ps = usePanelStore.getState();
        ps.assignSession(
          selectActiveTab(ps)?.activePanelId ?? '',
          newSessionId,
        );
        useTabStore.getState().syncTabProjectFromSession(ps.activeTabId, newSessionId);
      }

      // Refresh task store and session store
      await useTaskStore.getState().loadTasks(task.projectViewId);
      await useSessionStore.getState().loadProjects();

      void captureTelemetryEvent('session_created', {
        provider_id: data.provider || providerId,
        has_task: true,
        has_worktree: Boolean(task.worktreeBranch),
        has_collection: Boolean(task.collectionId),
        session_kind: data.kind ?? 'chat',
      });
    } catch (err) {
      console.error('Failed to add session to task:', err);
    }
  }, []);

  // ── Task context menu state ──

  const { requestPreparation, preparationConfirmDialog } = useWorktreePreparation();
  const [taskMenuAnchor, setTaskMenuAnchor] = useState<{ task: TaskEntity; rect: DOMRect } | null>(null);
  const taskMenuProjectHasScript = useProjectHasPreparationScript(taskMenuAnchor?.task.projectId);
  const [renamingTaskId, setRenamingTaskId] = useState<string | null>(null);

  const handleTaskContextMenu = useCallback((task: TaskEntity, anchorRect: DOMRect) => {
    setTaskMenuAnchor({ task, rect: anchorRect });
  }, []);

  const handleTaskMenuClose = useCallback(() => {
    setTaskMenuAnchor(null);
  }, []);

  const handleTaskRunPreparation = useCallback(() => {
    if (!taskMenuAnchor) return;
    requestPreparation(taskMenuAnchor.task.id);
    setTaskMenuAnchor(null);
  }, [requestPreparation, taskMenuAnchor]);

  // Task context menu action handlers
  const handleTaskStatusChange = useCallback((status: string) => {
    if (!taskMenuAnchor) return;
    useTaskStore.getState().updateTask(taskMenuAnchor.task.id, { workflowStatus: status as WorkflowStatus });
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const handleTaskDelete = useCallback(() => {
    if (!taskMenuAnchor) return;
    setTaskToDelete(taskMenuAnchor.task);
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const handleTaskArchive = useCallback(() => {
    if (!taskMenuAnchor) return;
    void useTaskStore.getState().toggleTaskArchive(taskMenuAnchor.task.id, true);
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const handleTaskGenerateTitle = useCallback(async () => {
    if (!taskMenuAnchor) return;
    const primarySession = taskMenuAnchor.task.sessions[0];
    if (primarySession) {
      await generateTitle(primarySession.id);
    }
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor, generateTitle]);

  const handleTaskOpenInNewTab = useCallback(() => {
    if (!taskMenuAnchor) return;
    const primarySession = taskMenuAnchor.task.sessions[0];
    if (primarySession) {
      if (!tryForwardClickToMainWindow(primarySession.id, 'pin')) {
        useTabStore.getState().createTabWithSession(primarySession.id);
      }
    }
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const handleTaskStopProcess = useCallback(() => {
    if (!taskMenuAnchor) return;
    for (const s of taskMenuAnchor.task.sessions) {
      const liveSession = projectViewWorkspaceState.resolveSession(
        s.id,
        taskMenuAnchor.task.projectViewId,
      );
      if (resolveSessionRuntimePresentation(liveSession ?? s).canStop) {
        wsClient.stopSession(s.id);
        projectViewWorkspaceState.markSessionRead(s.id);
      }
    }
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const handleTaskRestartProcess = useCallback(() => {
    if (!taskMenuAnchor) return;
    for (const session of taskMenuAnchor.task.sessions) {
      const liveSession = projectViewWorkspaceState.resolveSession(
        session.id,
        taskMenuAnchor.task.projectViewId,
      );
      if (resolveSessionRuntimePresentation(liveSession ?? session).canStop) {
        wsClient.restartSession(session.id);
        projectViewWorkspaceState.markSessionRead(session.id);
      }
    }
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const handleChatMoveToCollection = useCallback((sessionId: string, collectionId: string | null) => {
    useSessionStore.getState().updateSessionCollection(
      sessionId,
      collectionId,
      focusedProjectId ?? undefined,
    );
  }, [focusedProjectId]);

  const handleTaskMoveToCollection = useCallback((collectionId: string | null) => {
    if (!taskMenuAnchor) return;
    void useTaskStore.getState().updateTask(
      taskMenuAnchor.task.id,
      { collectionId },
      taskMenuAnchor.task.projectViewId,
    );
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const taskMenuSessions = useProjectViewSessions(
    taskMenuAnchor?.task.sessions.map((session) => session.id) ?? [],
    taskMenuAnchor?.task.projectViewId,
  );
  const taskMenuSessionsById = new Map(
    taskMenuSessions.map((session) => [session.id, session]),
  );
  const taskMenuIsRunning = taskMenuAnchor?.task.sessions.some((session) => {
    const liveSession = taskMenuSessionsById.get(session.id);
    return resolveSessionRuntimePresentation(liveSession ?? session).canStop;
  }) ?? false;
  const handleTaskRename = useCallback(async (taskId: string, newTitle: string) => {
    await useTaskStore.getState().updateTask(taskId, { title: newTitle });
  }, []);

  const handleTaskRenameComplete = useCallback((taskId: string) => {
    setRenamingTaskId((current) => (current === taskId ? null : current));
  }, []);

  const handleTaskRenameStart = useCallback(() => {
    if (!taskMenuAnchor) return;
    setRenamingTaskId(taskMenuAnchor.task.id);
    setTaskMenuAnchor(null);
  }, [taskMenuAnchor]);

  const headerControls = (
    <div className="flex shrink-0 items-center gap-2">
      <KanbanItemFilter
        running={isKanbanRunningFilterActive}
        runningCount={runningProjectionItems.count}
        onChange={handleKanbanRunningFilterChange}
      />
    </div>
  );
  // Running is a visibility filter only. Creation and DnD remain available so
  // live work can be moved or started without switching back to All.
  const columnInteractionMode = 'editable' as const;
  return (
    <div
      className="relative flex h-full w-full flex-col overflow-hidden bg-(--board-bg)"
      data-testid="kanban-board"
    >
      {isAllProjects ? (
        <PortfolioFilterBar
          projects={portfolioFilterProjects}
          activeProjectId={portfolioProjectFilter}
          onProjectFilter={handlePortfolioProjectFilter}
          trailingControls={headerControls}
        />
      ) : (
        <CollectionFilterBar
          collections={collections}
          activeFilter={activeCollectionFilter}
          onFilter={setCollectionFilter}
          trailingControls={headerControls}
        />
      )}

      {/* Horizontal scroll container stays mounted so resize/scroll observers remain valid. */}
      <div
        id={scrollAreaId}
        ref={scrollAreaRef}
        className="flex-1 overflow-x-auto overflow-y-hidden scrollbar-none"
        data-kanban-scroll-area="true"
        data-testid="kanban-scroll-area"
      >
        <div
          className="inline-flex gap-3 h-full px-4 py-4 min-w-max"
          data-testid="kanban-columns-row"
        >
            {/* Workflow columns */}
            {WORKFLOW_STATUS_ORDER.map((status) => (
              <KanbanWorkflowColumn
                key={status}
                status={status}
                projectViewId={focusedProjectId}
                tasks={tasksByStatus[status]}
                chats={workflowChatsByStatus[status]}
                collection={activeCollection}
                collections={collections}
                collectionsByProject={scopeData.collectionsByProject}
                projects={visibleProjects}
                groupByProject={isAllProjects}
                createProject={selectedProject}
                activeSessionId={selectionSessionId}
                quickCreateProjectId={
                  quickCreateTarget?.column === status ? quickCreateTarget.projectId : null
                }
                interactionMode={columnInteractionMode}
                runningSessionsOnly={isKanbanRunningFilterActive}
                onToggleQuickCreate={handleToggleQuickCreate}
                onCloseQuickCreate={handleCloseQuickCreate}
                onSessionClick={handleChatClick}
                onSessionDoubleClick={handleChatDoubleClick}
                onChatDragStart={handleChatDragStart}
                onChatDragEnd={handleChatDragEnd}
                onChatDragOver={handleChatSessionDragOver}
                onAddSession={handleCreateSessionInTask}
                onTaskContextMenu={handleTaskContextMenu}
                onTaskRename={handleTaskRename}
                onChatArchive={handleCardArchive}
                onChatUnarchive={handleCardUnarchive}
                onChatStatusChange={handleCardStatusChange}
                onSessionRename={handleCardRename}
                onSessionDelete={handleCardDelete}
                onSessionOpenInNewTab={handleCardOpenInNewTab}
                onSessionGenerateTitle={handleCardGenerateTitle}
                onSessionStopProcess={handleCardStopProcess}
                onSessionRestartProcess={handleCardRestartProcess}
                renamingTaskId={renamingTaskId}
                onTaskRenameComplete={handleTaskRenameComplete}
              />
            ))}

            {/* Divider */}
            <div className="w-px bg-(--divider) mx-2 self-stretch opacity-50 shrink-0" />

            {/* Chat column */}
            <KanbanChatColumn
              chats={filteredChats}
              collection={activeCollection}
              collections={collections}
              collectionsByProject={scopeData.collectionsByProject}
              projects={visibleProjects}
              groupByProject={isAllProjects}
              createProject={selectedProject}
              activeSessionId={selectionSessionId}
              quickCreateProjectId={
                quickCreateTarget?.column === 'chat' ? quickCreateTarget.projectId : null
              }
              interactionMode={columnInteractionMode}
              onCardDragStart={handleChatDragStart}
              onCardDragEnd={handleChatDragEnd}
              onCardDragOver={handleChatSessionDragOver}
              onColumnDragOver={handleChatColumnDragOver}
              onColumnDragLeave={handleChatColumnDragLeave}
              onColumnDrop={handleChatColumnDrop}
              onCardClick={handleChatClick}
              onCardDoubleClick={handleChatDoubleClick}
              onToggleQuickCreate={handleToggleQuickCreate}
              onCloseQuickCreate={handleCloseQuickCreate}
              onCardStatusChange={handleCardStatusChange}
              onCardArchive={handleCardArchive}
              onCardUnarchive={handleCardUnarchive}
              onCardRename={handleCardRename}
              onCardDelete={handleCardDelete}
              onCardOpenInNewTab={handleCardOpenInNewTab}
              onCardGenerateTitle={handleCardGenerateTitle}
              onCardMoveToCollection={handleChatMoveToCollection}
              onCardStopProcess={handleCardStopProcess}
              onCardRestartProcess={handleCardRestartProcess}
            />
        </div>
      </div>
      <KanbanScrollControls scrollAreaId={scrollAreaId} scrollAreaRef={scrollAreaRef} />

      {/* Task context menu -- rendered in portal via TaskContextMenu */}
      {taskMenuAnchor && (
        <TaskContextMenu
          anchorRect={taskMenuAnchor.rect}
          currentStatus={taskMenuAnchor.task.workflowStatus}
          isArchived={false}
          collections={collectionsByProject[taskMenuAnchor.task.projectId] ?? EMPTY_COLLECTIONS}
          currentCollectionId={taskMenuAnchor.task.collectionId ?? null}
          onStatusChange={handleTaskStatusChange}
          onMoveToCollection={handleTaskMoveToCollection}
          onArchive={handleTaskArchive}
          onUnarchive={() => setTaskMenuAnchor(null)}
          onRename={handleTaskRenameStart}
          onDelete={handleTaskDelete}
          onOpenInNewTab={handleTaskOpenInNewTab}
          onGenerateTitle={handleTaskGenerateTitle}
          isRunning={taskMenuIsRunning}
          onStopProcess={taskMenuIsRunning ? handleTaskStopProcess : undefined}
          onRestartProcess={taskMenuIsRunning ? handleTaskRestartProcess : undefined}
          onRunPreparation={
            canPrepareTask(taskMenuAnchor.task, taskMenuProjectHasScript)
              ? handleTaskRunPreparation
              : undefined
          }
          onClose={handleTaskMenuClose}
        />
      )}

      {preparationConfirmDialog}

      {/* Delete session confirmation dialog */}
      <DeleteSessionDialog
        session={sessionToDelete}
        isOpen={sessionToDelete !== null}
        onConfirm={handleConfirmDelete}
        onCancel={() => setSessionToDelete(null)}
      />

      <DeleteTaskDialog
        task={taskToDelete}
        isOpen={taskToDelete !== null}
        onConfirm={handleConfirmTaskDelete}
        onCancel={() => setTaskToDelete(null)}
      />

    </div>
  );
});
