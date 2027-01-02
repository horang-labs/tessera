"use client";

import { useSessionStore } from "@/stores/session-store";
import {
  BOARD_SIDEBAR_DEFAULT_WIDTH,
  BOARD_SIDEBAR_MIN_WIDTH,
  LIST_SIDEBAR_DEFAULT_WIDTH,
  LIST_SIDEBAR_MIN_WIDTH,
  useSettingsStore,
} from "@/stores/settings-store";
import { useBoardStore } from "@/stores/board-store";
import { useWebSocket } from "@/hooks/use-websocket";
import { useCrossWindowUiSync } from "@/hooks/use-cross-window-ui-sync";
import {
  useLoadedProjectViews,
  useProjectViewSession,
} from "@/hooks/use-project-view-workspace-state";
import { useResize } from "@/hooks/use-resize";
import { useCallback, useEffect, useRef, useState } from "react";
import dynamic from "next/dynamic";
import { KeyboardShortcutProvider } from "@/components/keyboard/keyboard-shortcut-provider";

const loadSettingsPanel = () => import("@/components/settings/settings-panel");
const SettingsPanel = dynamic(
  loadSettingsPanel,
  { ssr: false },
);
const MasterShell = dynamic(
  () => import("@/components/master/master-shell").then((m) => m.MasterShell),
  { ssr: false },
);
const MasterFab = dynamic(
  () => import("@/components/master/master-fab").then((m) => m.MasterFab),
  { ssr: false },
);
const ToastContainer = dynamic(
  () => import("@/components/notifications/toast-container").then((m) => m.ToastContainer),
  { ssr: false },
);
const UpdateNotifier = dynamic(
  () => import("@/components/update/update-notifier").then((m) => m.UpdateNotifier),
  { ssr: false },
);
import { SelectionActionBar } from "./selection-action-bar";
import { usePanelStore, selectActiveTab } from "@/stores/panel-store";
import { parseWorkspaceSpecialSessionId } from "@/lib/workspace-tabs/special-session";
import { useTabStore } from "@/stores/tab-store";
import { useTaskStore } from "@/stores/task-store";
import { TabBar } from "@/components/tab/tab-bar";
import { TabPanelHost } from "@/components/tab/tab-panel-host";
import { ElectronTitlebarThemeSync } from "@/components/layout/electron-titlebar";
import { LeftPanel } from "./left-panel";
const GitPanel = dynamic(
  () => import("@/components/git/git-panel").then((m) => m.GitPanel),
  { ssr: false },
);
import { useGitStore } from "@/stores/git-store";
import { cn } from "@/lib/utils";
import { useI18n } from "@/lib/i18n";
import { ALL_PROJECTS_SENTINEL } from "@/lib/constants/project-strip";
import {
  resolveCanonicalGitTargetSessionId,
  resolveActiveWorkspaceSessionId,
  resolveVisibleWorkspaceSessionId,
  shouldBridgeActiveSessionToPanel,
} from "@/lib/session/active-workspace-session";
import { activateSessionPanel } from "@/lib/session/focus-session-panel";
import { reconcileActiveSessionSurface } from "@/lib/session/reconcile-active-session-surface";
import { resolveSessionTabOpenMode } from "@/lib/terminal/terminal-preview-policy";
import { useEffectiveViewMode } from "@/hooks/use-effective-view-mode";
import { GitPanelControllerProvider } from "@/components/git/git-panel-controller-context";
import { findCompositeWorktreeId } from "@/lib/worktrees/linked-worktree-presentation";
import { WorktreePeek } from "@/components/worktree/worktree-peek";
import { useWorkspacePeekStore } from "@/stores/workspace-peek-store";
import { ChatAreaSkeleton } from "./chat-area-skeleton";
import { projectViewWorkspaceState } from "@/lib/projects/project-view-workspace-state-client";
import { PHONE_VIEWPORT_BREAKPOINT } from "@/lib/viewport/phone-viewport";
import { readUiStorageItem } from "@/lib/persistence/ui-storage";
import { TAB_STORE_KEY } from "@/types/tab";
import { MasterListener } from "@/components/master/master-listener";
import {
  SessionLinkOpener,
  SessionOpenRequestListener,
  WorkspaceFileRequestListener,
} from "@/components/session/session-open-request-listener";

const SIDEBAR_RESIZE_HANDLE_WIDTH = 1;
const GIT_PANEL_RESIZE_HANDLE_WIDTH = 1;
const RIGHT_AREA_MIN_WIDTH = 360;
const COMPACT_RIGHT_AREA_MIN_WIDTH = 240;
const COMPACT_VIEWPORT_BREAKPOINT = 1024;
const FALLBACK_VIEWPORT_WIDTH = 1440;
const KANBAN_SCROLL_AREA_SELECTOR = '[data-kanban-scroll-area="true"]';
const KANBAN_SCROLL_END_SNAP_THRESHOLD = 16;
const PROJECT_STRIP_WIDTH = 44;
const PHONE_PROJECT_STRIP_WIDTH = 32;

function getViewportWidth(): number {
  return typeof window === "undefined"
    ? FALLBACK_VIEWPORT_WIDTH
    : window.innerWidth;
}

function getSidebarMaxWidth(
  viewportWidth: number,
  gitPanelOpen: boolean,
  gitPanelWidth: number,
): number {
  const rightAreaMinWidth =
    viewportWidth < COMPACT_VIEWPORT_BREAKPOINT
      ? COMPACT_RIGHT_AREA_MIN_WIDTH
      : RIGHT_AREA_MIN_WIDTH;
  const ratioMaxWidth = Math.floor(viewportWidth * 0.8);
  const gitPanelReserved = gitPanelOpen
    ? gitPanelWidth + GIT_PANEL_RESIZE_HANDLE_WIDTH
    : 0;
  const reservedRightMaxWidth =
    viewportWidth -
    rightAreaMinWidth -
    SIDEBAR_RESIZE_HANDLE_WIDTH -
    gitPanelReserved;
  return Math.max(0, Math.min(ratioMaxWidth, reservedRightMaxWidth));
}

function getKanbanScrollArea(): HTMLDivElement | null {
  if (typeof document === "undefined") return null;
  return document.querySelector<HTMLDivElement>(KANBAN_SCROLL_AREA_SELECTOR);
}

export function ChatLayout() {
  const { t } = useI18n();
  const activeSessionId = useSessionStore((state) => state.activeSessionId);
  const activeTabId = useTabStore((state) => state.activeTabId);
  // The stored view mode, which is what the persisted sidebar width is keyed by.
  // What is on screen is `renderedViewMode` below — a phone shows the list
  // whatever this says, and must not write that back.
  const viewMode = useBoardStore((state) => state.viewMode);
  const renderedViewMode = useEffectiveViewMode();
  const peekSessionId = useBoardStore((state) => state.peekSessionId);
  const peekFileRef = useBoardStore((state) => state.peekFileRef);
  const peekFileSourceSessionId = useBoardStore(
    (state) => state.peekFileRef?.sourceSessionId ?? null,
  );
  const selectedBoardSessionId = useBoardStore((state) => state.selectedBoardSessionId);
  const selectedProjectDir = useBoardStore((state) => state.selectedProjectDir);
  const selectedBoardSession = useProjectViewSession(
    selectedBoardSessionId,
    selectedProjectDir,
  );
  const selectedBoardWorktreeId = selectedBoardSession?.worktreeId ?? null;
  const kanbanSessionOpenMode = useSettingsStore(
    (state) => state.settings.kanbanSessionOpenMode,
  );
  const activePanelSessionId = usePanelStore((state) => {
    const activeTabData = state.tabPanels[activeTabId];
    return activeTabData?.panels[activeTabData.activePanelId]?.sessionId ?? null;
  });
  const activePanelId = usePanelStore((state) =>
    state.tabPanels[activeTabId]?.activePanelId ?? null
  );
  const activePanelWorktreeId = usePanelStore((state) => {
    const activeTabData = state.tabPanels[activeTabId];
    const panel = activeTabData?.panels[activeTabData.activePanelId];
    const fileRef = panel?.sessionId ? parseWorkspaceSpecialSessionId(panel.sessionId) : null;
    return (fileRef && 'sourceWorktreeId' in fileRef ? fileRef.sourceWorktreeId : null)
      ?? panel?.worktreeId ?? null;
  });
  const peekWorktreeId = useWorkspacePeekStore(
    (state) => state.target?.worktreeId ?? null,
  );
  const peekProjectDir = useWorkspacePeekStore(
    (state) => state.target?.projectDir ?? null,
  );
  const activeTabProjectDir = useTabStore((state) =>
    state.tabs.find((tab) => tab.id === activeTabId)?.projectDir ?? null
  );
  const compositeWorktreeId = useTaskStore((state) =>
    findCompositeWorktreeId(
      activeTabProjectDir
        ? state.tasksByProject[activeTabProjectDir] ?? []
        : state.tasks,
      activePanelSessionId,
    )
  );
  const isKanbanPeekMode = renderedViewMode === 'board' && kanbanSessionOpenMode === 'peek';
  const activeEditorRef = isKanbanPeekMode
    ? peekFileRef
    : activePanelSessionId ? parseWorkspaceSpecialSessionId(activePanelSessionId) : null;
  const activeFileRef = activeEditorRef?.type === 'workspace-file' || activeEditorRef?.type === 'worktree-file'
    ? activeEditorRef
    : null;
  const openBoardGitSessionId = peekSessionId ?? peekFileSourceSessionId;
  const activeGitSessionId = isKanbanPeekMode
    ? openBoardGitSessionId
    : resolveActiveWorkspaceSessionId({
        activePanelSessionId,
        activeSessionId,
      });
  const activePanelWorkspaceSessionId = resolveActiveWorkspaceSessionId({
    activePanelSessionId,
    activeSessionId: null,
  });
  const activeGitWorktreeId = peekWorktreeId
    ?? (isKanbanPeekMode
      ? openBoardGitSessionId ? selectedBoardWorktreeId : null
      : activePanelWorktreeId ?? compositeWorktreeId);
  const activeGitTargetSessionId = resolveCanonicalGitTargetSessionId({
    activeSessionId: activeGitSessionId,
    peekWorktreeId,
  });

  const sidebarCollapsed = useSettingsStore((state) => state.sidebarCollapsed);
  const sidebarWidth = useSettingsStore(
    (state) => state.getSidebarWidth(viewMode, selectedProjectDir),
  );
  const loadSettings = useSettingsStore((state) => state.load);
  const setSidebarCollapsed = useSettingsStore(
    (state) => state.setSidebarCollapsed,
  );
  const setSidebarWidth = useSettingsStore((state) => state.setSidebarWidth);
  const projects = useLoadedProjectViews();
  const gitPanelOpen = useGitStore((state) => state.isOpen);
  const gitPanelWidth = useGitStore((state) => state.panelWidth);
  const setGitPanelWidth = useGitStore((state) => state.setPanelWidth);
  const closeGitPanel = useGitStore((state) => state.close);
  useWebSocket(); // Initialize WebSocket connection
  useCrossWindowUiSync(); // Mirror activeSessionId / selectedProjectDir to popouts

  // BR-PERSIST-001: persist tab/panel state with a short debounce.
  const persistDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const kanbanScrollAnchorRef = useRef<{ rightEdge: number; atEnd: boolean } | null>(null);
  const activeWorkspaceIdentity = `${activeTabId}:${activePanelId ?? ''}:${activePanelSessionId ?? ''}`;
  const peekWorkspaceIdentityRef = useRef(activeWorkspaceIdentity);
  const [viewportWidth, setViewportWidth] = useState(getViewportWidth);
  const initiallyHasProjects = projects.length > 0;
  const projectsLoadedRef = useRef(initiallyHasProjects);
  const [projectsLoaded, setProjectsLoaded] = useState(initiallyHasProjects);
  const isCompactViewport = viewportWidth < COMPACT_VIEWPORT_BREAKPOINT;
  const isPhoneViewport = viewportWidth < PHONE_VIEWPORT_BREAKPOINT;
  const isKanbanPeekLayout = isKanbanPeekMode && !sidebarCollapsed;
  const visibleWorkspaceSessionId = resolveVisibleWorkspaceSessionId({
    activeSessionId,
    peekSessionId,
    isKanbanPeekLayout,
  });

  const sidebarBaseMinWidth =
    viewMode === "board" ? BOARD_SIDEBAR_MIN_WIDTH : LIST_SIDEBAR_MIN_WIDTH;
  const sidebarMaxWidth = getSidebarMaxWidth(
    viewportWidth,
    gitPanelOpen,
    gitPanelWidth,
  );
  const sidebarMinWidth = Math.min(sidebarBaseMinWidth, sidebarMaxWidth);
  const effectiveSidebarWidth = Math.min(
    Math.max(sidebarWidth, sidebarMinWidth),
    sidebarMaxWidth,
  );

  useEffect(function loadUserSettings() {
    void loadSettings();
  }, [loadSettings]);

  useEffect(function preloadElectronSettingsPanel() {
    if (typeof window === "undefined") return;

    const electronApi = (window as Window & { electronAPI?: { isElectron?: boolean } }).electronAPI;
    if (!electronApi?.isElectron) return;

    const preload = () => {
      void loadSettingsPanel();
    };

    if ("requestIdleCallback" in window) {
      const idleId = window.requestIdleCallback(preload, { timeout: 2000 });
      return () => window.cancelIdleCallback(idleId);
    }

    const timeoutId = globalThis.setTimeout(preload, 1000);
    return () => globalThis.clearTimeout(timeoutId);
  }, []);

  useEffect(function closeWorktreePeekOutsideItsProject() {
    if (!peekProjectDir) return;
    const projectStillVisible = selectedProjectDir === peekProjectDir
      || selectedProjectDir === ALL_PROJECTS_SENTINEL;
    if (renderedViewMode !== 'list' || !projectStillVisible) {
      useWorkspacePeekStore.getState().close();
    }
  }, [peekProjectDir, renderedViewMode, selectedProjectDir]);

  useEffect(function closeWorktreePeekWhenWorkspaceChanges() {
    const previousIdentity = peekWorkspaceIdentityRef.current;
    peekWorkspaceIdentityRef.current = activeWorkspaceIdentity;
    if (peekProjectDir && previousIdentity !== activeWorkspaceIdentity) {
      useWorkspacePeekStore.getState().close();
    }
  }, [activeWorkspaceIdentity, peekProjectDir]);

  const captureKanbanScrollAnchor = useCallback(() => {
    const scrollArea = getKanbanScrollArea();
    if (!scrollArea || scrollArea.scrollLeft <= 1) {
      kanbanScrollAnchorRef.current = null;
      return;
    }

    const rightEdge = scrollArea.scrollLeft + scrollArea.clientWidth;
    const atEnd =
      scrollArea.scrollWidth - rightEdge <= KANBAN_SCROLL_END_SNAP_THRESHOLD;
    kanbanScrollAnchorRef.current = {
      rightEdge: atEnd ? scrollArea.scrollWidth : rightEdge,
      atEnd,
    };
  }, []);

  const restoreKanbanScrollAnchor = useCallback(() => {
    const anchor = kanbanScrollAnchorRef.current;
    if (!anchor) return;

    requestAnimationFrame(() => {
      const scrollArea = getKanbanScrollArea();
      if (!scrollArea) return;

      const rightEdge = anchor.atEnd ? scrollArea.scrollWidth : anchor.rightEdge;
      const maxScrollLeft = Math.max(0, scrollArea.scrollWidth - scrollArea.clientWidth);
      scrollArea.scrollLeft = Math.max(
        0,
        Math.min(maxScrollLeft, rightEdge - scrollArea.clientWidth),
      );
    });
  }, []);

  const handleSidebarWidthChange = useCallback(
    (width: number) => {
      setSidebarWidth(width, viewMode, selectedProjectDir);
      restoreKanbanScrollAnchor();
    },
    [restoreKanbanScrollAnchor, selectedProjectDir, setSidebarWidth, viewMode],
  );

  // REQ-002: Drag-to-resize hook
  const {
    isDragging: isSidebarDragging,
    handleMouseDown,
    handleDoubleClick,
  } = useResize({
    defaultWidth:
      viewMode === "board"
        ? BOARD_SIDEBAR_DEFAULT_WIDTH
        : LIST_SIDEBAR_DEFAULT_WIDTH,
    minWidth: sidebarMinWidth,
    maxWidth: sidebarMaxWidth,
    onWidthChange: handleSidebarWidthChange,
  });

  const handleSidebarResizeMouseDown = useCallback(
    (event: React.MouseEvent) => {
      captureKanbanScrollAnchor();
      handleMouseDown(event);
    },
    [captureKanbanScrollAnchor, handleMouseDown],
  );

  const handleSidebarResizeDoubleClick = useCallback(() => {
    captureKanbanScrollAnchor();
    handleDoubleClick();
    restoreKanbanScrollAnchor();
  }, [captureKanbanScrollAnchor, handleDoubleClick, restoreKanbanScrollAnchor]);

  const {
    isDragging: isGitDragging,
    handleMouseDown: handleGitMouseDown,
    handleDoubleClick: handleGitDoubleClick,
  } = useResize({
    defaultWidth: 320,
    minWidth: 240,
    maxWidth:
      typeof window !== "undefined" ? Math.floor(window.innerWidth * 0.5) : 800,
    onWidthChange: setGitPanelWidth,
    direction: "left",
  });

  // BR-INIT-001: 앱 마운트 시 tab-store에서 탭+패널 상태 복원
  useEffect(function restoreTabState() {
    try {
      useTabStore.getState().restoreFromLocalStorage();
    } catch (e) {
      console.warn(
        "[ChatLayout] restoreFromLocalStorage() threw unexpectedly:",
        e,
      );
    }
  }, []);

  // The visible tab/panel is the focus source of truth. In particular, opening
  // an empty tab must clear the previously selected Session before shutdown;
  // otherwise a background PTY resume steals focus on the next cold start.
  useEffect(function syncActivePanelToSessionSelection() {
    if (useSessionStore.getState().activeSessionId === activePanelWorkspaceSessionId) return;
    useSessionStore.getState().setActiveSession(activePanelWorkspaceSessionId);
  }, [activePanelWorkspaceSessionId, activeSessionId, activeWorkspaceIdentity]);

  // Load projects on mount (viewMode-agnostic — ensures board view has data too)
  useEffect(function loadProjects() {
    let cancelled = false;

    const activeTabData = selectActiveTab(usePanelStore.getState());
    const restoredActiveSessionId = activeTabData
      ?.panels[activeTabData.activePanelId]?.sessionId ?? null;
    const hasPersistedWorkspace = readUiStorageItem(TAB_STORE_KEY) !== null;

    void Promise.resolve(useSessionStore.getState().loadProjects(
      hasPersistedWorkspace
        ? {
            restoredActiveSessionId,
            restoredActiveTabId: useTabStore.getState().activeTabId,
          }
        : undefined,
    )).finally(() => {
      if (!cancelled && !projectsLoadedRef.current) {
        projectsLoadedRef.current = true;
        setProjectsLoaded(true);
      }
    });

    return () => {
      cancelled = true;
    };
  }, []);

  // Auto-initialize selectedProjectDir when projects load
  useEffect(
    function initSelectedProject() {
      if (!projectsLoaded) return;

      const current = useBoardStore.getState().selectedProjectDir;
      if (projects.length === 0) {
        if (current !== ALL_PROJECTS_SENTINEL) {
          useBoardStore.getState().setSelectedProjectDir(ALL_PROJECTS_SENTINEL);
        }
        return;
      }

      if (current === null) {
        const restoredProjectDir = useTabStore.getState().currentProjectDir;
        if (restoredProjectDir === ALL_PROJECTS_SENTINEL) {
          useBoardStore.getState().setSelectedProjectDir(restoredProjectDir);
          return;
        }
        if (restoredProjectDir && projects.some((p) => p.encodedDir === restoredProjectDir)) {
          useBoardStore.getState().setSelectedProjectDir(restoredProjectDir);
          return;
        }
        const proj = projects.find((p) => p.isCurrent) ?? projects[0];
        useBoardStore.getState().setSelectedProjectDir(proj.encodedDir);
      } else if (current === ALL_PROJECTS_SENTINEL) {
        return; // All Projects mode is always valid
      } else {
        const stillExists = projects.some((p) => p.encodedDir === current);
        if (!stillExists) {
          const restoredProjectDir = useTabStore.getState().currentProjectDir;
          if (restoredProjectDir === ALL_PROJECTS_SENTINEL) {
            useBoardStore.getState().setSelectedProjectDir(restoredProjectDir);
            return;
          }
          if (restoredProjectDir && projects.some((p) => p.encodedDir === restoredProjectDir)) {
            useBoardStore.getState().setSelectedProjectDir(restoredProjectDir);
            return;
          }
          const proj = projects.find((p) => p.isCurrent) ?? projects[0];
          useBoardStore.getState().setSelectedProjectDir(proj.encodedDir);
        }
      }
    },
    [projects, projectsLoaded],
  );

  // Bridge Effect: sync selectedProjectDir from board-store → tab-store project scope
  useEffect(
    function bridgeProjectSwitchToTabs() {
      if (selectedProjectDir === null) return;
      useTabStore.getState().switchProject(selectedProjectDir);
    },
    [selectedProjectDir],
  );

  // BR-PERSIST-001/002/003: debounced tab + panel state persistence (200ms)
  useEffect(
    function persistWorkspaceState() {
      function flushPersist() {
        clearTimeout(persistDebounceRef.current ?? undefined);
        persistDebounceRef.current = null;
        useTabStore.getState().persistToLocalStorage();
      }

      function schedulePersist() {
        clearTimeout(persistDebounceRef.current ?? undefined);
        persistDebounceRef.current = setTimeout(function debouncedPersist() {
          persistDebounceRef.current = null;
          useTabStore.getState().persistToLocalStorage();
        }, 200);
      }

      const unsubscribeTabs = useTabStore.subscribe(schedulePersist);
      const unsubscribePanels = usePanelStore.subscribe(schedulePersist);

      window.addEventListener("beforeunload", flushPersist);
      window.addEventListener("pagehide", flushPersist);

      schedulePersist();

      return function clearPersistDebounce() {
        flushPersist();
        unsubscribeTabs();
        unsubscribePanels();
        window.removeEventListener("beforeunload", flushPersist);
        window.removeEventListener("pagehide", flushPersist);
        clearTimeout(persistDebounceRef.current ?? undefined);
        persistDebounceRef.current = null;
      };
    },
    [],
  );

  useEffect(() => {
    if (visibleWorkspaceSessionId) {
      projectViewWorkspaceState.markSessionRead(visibleWorkspaceSessionId);
    }
  }, [visibleWorkspaceSessionId]);

  // Bridge Effect: sync activeSessionId from session-store → panel-store.
  useEffect(
    function bridgeActiveSessionToPanel() {
      if (!activeSessionId) return;
      // Once the restored workspace is visible, an intentionally empty active
      // panel outranks background runtime bookkeeping. User navigation opens or
      // assigns its target panel before selecting the Session.
      if (!shouldBridgeActiveSessionToPanel({
        activePanelSessionId,
        activePanelWorkspaceSessionId,
        renderedActiveSessionId: activeSessionId,
        currentActiveSessionId: useSessionStore.getState().activeSessionId,
        projectsLoaded,
      })) return;
      reconcileActiveSessionSurface(activeSessionId);
    },
    [
      activePanelSessionId,
      activePanelWorkspaceSessionId,
      activeSessionId,
      projectsLoaded,
      selectedProjectDir,
    ],
  );

  // When the last popout board window closes, refresh tasks/collections in the
  // main window so changes made in the popout become visible.
  useEffect(function reloadBoardOnPopoutClose() {
    if (typeof window === 'undefined') return;
    const electronApi = (window as Window & {
      electronAPI?: {
        isElectron?: boolean;
        onPopoutStateChanged?: (cb: (count: number) => void) => (() => void) | void;
      };
    }).electronAPI;
    if (!electronApi?.isElectron || !electronApi.onPopoutStateChanged) return;

    let prev = 0;
    const cleanup = electronApi.onPopoutStateChanged(async (next) => {
      const wasActive = prev > 0;
      prev = next;
      if (!wasActive || next !== 0) return;
      try {
        const { reloadBoardData } = await import('@/hooks/use-popout-active');
        await reloadBoardData();
      } catch (err) {
        console.warn('[ChatLayout] popout reload failed:', err);
      }
    });
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, []);

  // Listen for session-open requests forwarded from popout board windows.
  useEffect(function listenForPopoutOpenSession() {
    if (typeof window === 'undefined') return;
    const electronApi = (window as Window & {
      electronAPI?: {
        isElectron?: boolean;
        onPopoutOpenSession?: (
          cb: (payload: { sessionId: string; action: 'preview' | 'pin' }) => void
        ) => (() => void) | void;
      };
    }).electronAPI;
    if (!electronApi?.isElectron || !electronApi.onPopoutOpenSession) return;
    const cleanup = electronApi.onPopoutOpenSession(({ sessionId, action }) => {
      if (!sessionId) return;
      if (action === 'preview' && isKanbanPeekMode) {
        useBoardStore.getState().openSessionPeek(sessionId);
        return;
      }
      const tabStore = useTabStore.getState();
      const location = tabStore.findSessionLocation(sessionId);
      const session = projectViewWorkspaceState.resolveSession(sessionId);
      const shouldPin = action === 'pin'
        || (session ? resolveSessionTabOpenMode(session) === 'pinned' : false);
      if (shouldPin) {
        if (location) {
          activateSessionPanel(sessionId, { location });
          tabStore.pinTab(location.tabId);
        } else {
          tabStore.createTabWithSession(sessionId);
        }
      } else if (location) {
        activateSessionPanel(sessionId, { location });
      } else {
        tabStore.openPreview(sessionId);
      }
      useSessionStore.getState().setActiveSession(sessionId);
    });
    return () => {
      if (typeof cleanup === 'function') cleanup();
    };
  }, [isKanbanPeekMode]);

  // BR-TOGGLE-005: 반응형 강제 collapsed (<1024px)
  useEffect(() => {
    const handleResize = () => {
      const nextViewportWidth = window.innerWidth;
      setViewportWidth((current) =>
        current === nextViewportWidth ? current : nextViewportWidth,
      );
      if (nextViewportWidth < COMPACT_VIEWPORT_BREAKPOINT) {
        setSidebarCollapsed(true);
      }
    };

    handleResize();

    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, [setSidebarCollapsed]);

  return (
    <KeyboardShortcutProvider>
      <ElectronTitlebarThemeSync />
      <GitPanelControllerProvider
        sessionId={activeGitTargetSessionId}
        worktreeId={activeGitWorktreeId}
      >
      <div className="flex h-dvh flex-col overflow-hidden" data-testid="chat-layout">
        <div className="flex flex-1 overflow-hidden">
          {/* Left panel — project strip + header + content (list/kanban) */}
          <LeftPanel
            width={sidebarCollapsed
              ? isPhoneViewport
                ? PHONE_PROJECT_STRIP_WIDTH
                : PROJECT_STRIP_WIDTH
              : isCompactViewport
                ? "100vw"
                : effectiveSidebarWidth}
            collapsed={sidebarCollapsed}
            fillAvailable={isKanbanPeekLayout}
            className={cn(
              !sidebarCollapsed && isCompactViewport
                && "fixed inset-0 z-50 h-[100dvh] border-r-0 shadow-2xl",
            )}
          />
          {/* Resize handle */}
          {!isKanbanPeekLayout && !sidebarCollapsed && !isCompactViewport && (
                <div
                  className={cn(
                    "relative z-10 shrink-0 w-px h-full bg-transparent cursor-col-resize transition-all duration-150",
                    isSidebarDragging
                      ? "bg-(--accent) shadow-[0_0_6px_var(--accent)]"
                      : "hover:bg-(--accent) hover:shadow-[0_0_4px_var(--accent)]",
                  )}
                  onMouseDown={handleSidebarResizeMouseDown}
                  onDoubleClick={handleSidebarResizeDoubleClick}
                  role="separator"
                  aria-label={t("sidebar.resizeHandle")}
                  data-testid="sidebar-resize-handle"
                >
                  <div className="absolute inset-y-0 -left-[11px] w-[24px] cursor-col-resize" />
                </div>
          )}

          {/* Split mode keeps the existing tab workspace beside the board. */}
          {!isKanbanPeekLayout && (
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
              <TabBar />
              <div className="relative flex min-h-0 flex-1 overflow-hidden">
                <div
                  className="flex min-h-0 flex-1"
                  aria-hidden={peekWorktreeId ? true : undefined}
                  inert={peekWorktreeId ? true : undefined}
                >
                  {projectsLoaded
                    ? <TabPanelHost />
                    : <ChatAreaSkeleton isSinglePanel />}
                </div>
                <WorktreePeek />
              </div>
            </div>
          )}

          {/* Portal target for the Git diff drawer (rendered by GitPanel). */}
          <div id="git-diff-drawer-portal" />

          {/* Git Panel + Resize Handle */}
          {gitPanelOpen && (
            <>
              {!isCompactViewport && (
                <div
                  className={cn(
                    "relative z-10 shrink-0 w-1 h-full cursor-col-resize flex items-center justify-center transition-all duration-150",
                    isGitDragging
                      ? "[&>div]:bg-(--accent) [&>div]:shadow-[0_0_6px_var(--accent)]"
                      : "hover:[&>div]:bg-(--accent) hover:[&>div]:shadow-[0_0_4px_var(--accent)]",
                  )}
                  onMouseDown={handleGitMouseDown}
                  onDoubleClick={handleGitDoubleClick}
                  role="separator"
                  aria-label="Git panel resize handle"
                  data-testid="git-panel-resize-handle"
                >
                  <span className="absolute inset-y-0 -left-2 -right-2" />
                  <div className="pointer-events-none transition-all duration-150 bg-(--divider) w-px h-full" />
                </div>
              )}
              <GitPanel
                activeFileRef={activeFileRef}
                sessionId={activeGitTargetSessionId}
                isActive={Boolean(activeGitTargetSessionId)}
                worktreeId={activeGitWorktreeId}
                width={isCompactViewport ? "100vw" : gitPanelWidth}
                className={cn(
                  isCompactViewport
                    && "fixed inset-0 z-50 h-[100dvh] border-l-0 shadow-2xl",
                )}
                closeLabel={t("chat.closeGitPanel")}
                onClose={isCompactViewport ? closeGitPanel : undefined}
              />
            </>
          )}
          <MasterShell
            compact={isCompactViewport}
            leftInset={sidebarCollapsed || viewMode === "board" ? PROJECT_STRIP_WIDTH : effectiveSidebarWidth}
            maxDockWidth={Math.min(
              Math.floor(viewportWidth * 0.5),
              viewportWidth - (sidebarCollapsed ? PROJECT_STRIP_WIDTH : effectiveSidebarWidth)
                - (gitPanelOpen ? gitPanelWidth : 0) - RIGHT_AREA_MIN_WIDTH,
            )}
            openSessionId={activeGitTargetSessionId}
          />
        </div>
      </div>
      </GitPanelControllerProvider>
      <SettingsPanel />
      <ToastContainer />
      {isPhoneViewport && <MasterFab />}
      <MasterListener />
      <SessionOpenRequestListener />
      <WorkspaceFileRequestListener />
      <SessionLinkOpener projectsLoaded={projectsLoaded} />
      <UpdateNotifier />
      <SelectionActionBar />
    </KeyboardShortcutProvider>
  );
}
