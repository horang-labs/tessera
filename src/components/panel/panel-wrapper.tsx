'use client';

import { memo, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { cn } from '@/lib/utils';
import { usePanelStore, TabIdContext, EMPTY_PANELS } from '@/stores/panel-store';
import { useSessionStore } from '@/stores/session-store';
import { toast } from '@/stores/notification-store';
import { useTabStore } from '@/stores/tab-store';
import { useSessionNavigation } from '@/hooks/use-session-navigation';
import { useProjectViewSessionUnread } from '@/hooks/use-project-view-session-unread';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import { PanelDropZone, type DropEdge } from './panel-drop-zone';
import {
  PANEL_NODE_DRAG_MIME,
  PANEL_SESSION_DRAG_MIME,
  SESSION_DRAG_MIME,
  TAB_DRAG_MIME,
  TAB_PANEL_TREE_DND_MIME,
} from '@/types/panel';
import { useSettingsStore } from '@/stores/settings-store';
import { useI18n } from '@/lib/i18n';
import {
  getInternalPathDropPaths,
  hasPathInsertDragData,
  hasWorkspaceFileDragData,
  isPathInsertOnlyDragData,
  isSessionReferenceDragData,
  parsePanelNodeDragData,
  parsePanelTitleDragData,
} from '@/lib/dnd/panel-session-drag';
import { insertSessionReferenceIntoTerminal } from '@/lib/session/session-reference';
import {
  insertFilePathIntoTerminal,
  resolvePanelTerminalId,
} from '@/lib/terminal/terminal-file-path-insert';
import { getTerminalPromptBounds } from '@/lib/terminal/terminal-surface-registry';
import {
  getNativeFileDropAbsolutePaths,
  isNativeFileDrag,
} from '@/lib/dnd/native-file-drop';
import { focusPanelControl } from '@/lib/session/focus-session-panel';
import { parseWorkspaceSpecialSessionId } from '@/lib/workspace-tabs/special-session';
import { captureTelemetryEvent } from '@/lib/telemetry/client';

/**
 * Drags that rearrange panes. They also carry `SESSION_DRAG_MIME`, so a
 * terminal pane must not mistake them for a context reference.
 */
const LAYOUT_DRAG_MIMES = [
  PANEL_SESSION_DRAG_MIME,
  PANEL_NODE_DRAG_MIME,
  TAB_DRAG_MIME,
  TAB_PANEL_TREE_DND_MIME,
] as const;

/**
 * A session dropped on the CLI's input box becomes a context reference;
 * everywhere else in the pane keeps the normal split/replace behaviour, which
 * is by far the more common drop. Used as the strip's height only when the
 * prompt cannot be located.
 */
const SESSION_INSERT_ZONE_FALLBACK_HEIGHT = 56;

/** Edge zone threshold — the outer 25% of each edge triggers a split. */
const EDGE_THRESHOLD = 0.25;
const MIN_PANEL_WIDTH = 250;
const MIN_PANEL_HEIGHT = 150;

/**
 * Compute which zone the cursor is in within a panel.
 * Outer 25% from each edge → split zone (left/right/top/bottom).
 * Inner area → center zone (replace/assign).
 * Left/right take priority over top/bottom for ambiguous corners.
 */
function computeDropEdge(clientX: number, clientY: number, rect: DOMRect): DropEdge {
  const x = (clientX - rect.left) / rect.width;
  const y = (clientY - rect.top) / rect.height;

  const distLeft = x;
  const distRight = 1 - x;
  const distTop = y;
  const distBottom = 1 - y;

  const minEdgeDist = Math.min(distLeft, distRight, distTop, distBottom);

  // If cursor is in the inner area (far from all edges), it's center
  if (minEdgeDist >= EDGE_THRESHOLD) return 'center';

  // Otherwise, determine which edge is closest
  if (minEdgeDist === distLeft) return 'left';
  if (minEdgeDist === distRight) return 'right';
  if (minEdgeDist === distTop) return 'top';
  return 'bottom';
}

interface PanelWrapperProps {
  panelId: string;
  children: React.ReactNode;
}

export const PanelWrapper = memo(function PanelWrapper({ panelId, children }: PanelWrapperProps) {
  const { t } = useI18n();
  const tabId = useContext(TabIdContext);
  const isActive = usePanelStore((s) => (
    s.activeTabId === tabId && s.tabPanels[tabId]?.activePanelId === panelId
  ));
  const isSinglePanel = usePanelStore((s) => Object.keys(s.tabPanels[tabId]?.panels ?? EMPTY_PANELS).length <= 1);
  const setActivePanelId = usePanelStore((s) => s.setActivePanelId);
  const inactivePanelDimming = useSettingsStore((s) => s.settings.inactivePanelDimming);

  const { viewSession } = useSessionNavigation();

  // --- DnD state ---
  const [dropEdge, setDropEdge] = useState<DropEdge | null>(null);
  const [insertPathHint, setInsertPathHint] = useState(false);
  /** Insert strip geometry relative to the pane; null when inactive. */
  const [sessionInsertZone, setSessionInsertZone] = useState<
    { top: number; height: number } | null
  >(null);
  const sessionInsertZoneRef = useRef(false);
  const dropEdgeRef = useRef<DropEdge | null>(null);
  const capturedDropRef = useRef<{ edge: DropEdge | null; sessionInsert: boolean } | null>(null);
  const dragCounterRef = useRef(0);
  const wrapperRef = useRef<HTMLDivElement>(null);

  // REQ-5: get sessionId for unread clearing
  const sessionId = usePanelStore((s) => s.tabPanels[tabId]?.panels[panelId]?.sessionId ?? null);
  const hasSessionUnread = useProjectViewSessionUnread(sessionId);
  // A file stays readable while the user types in the pane beside it.
  const showsFile = sessionId !== null && parseWorkspaceSpecialSessionId(sessionId) !== null;

  // REQ-5: Clear unread count when this panel becomes active
  useEffect(function markActiveSessionRead() {
    if (!isActive || !sessionId || !hasSessionUnread) return;
    projectViewWorkspaceState.markSessionRead(sessionId);
  }, [hasSessionUnread, isActive, sessionId]);

  // 패널 활성화 시 포커스 자동 이동
  useEffect(() => {
    if (!isActive) return;
    focusPanelControl(panelId);
  }, [isActive, panelId, sessionId]);

  const handleMouseDown = useCallback(() => {
    const ps = usePanelStore.getState();
    if (ps.tabPanels[ps.activeTabId]?.activePanelId !== panelId) {
      setActivePanelId(panelId);
    }
  }, [setActivePanelId, panelId]);

  // --- DnD handlers ---

  /**
   * A workspace file/folder dragged onto the center of a terminal pane inserts
   * its path into the prompt (Orca-style) instead of replacing the pane. Edge
   * drops keep the existing split-into-file-viewer behavior for files;
   * folders are insert-only and never split.
   */
  const resolveInsertTargetTerminalId = useCallback(() => {
    const ps = usePanelStore.getState();
    const panel = ps.tabPanels[ps.activeTabId]?.panels[panelId];
    return resolvePanelTerminalId(panel, (id) => (
      projectViewWorkspaceState.resolveSession(id)?.kind === 'terminal'
    ));
  }, [panelId]);

  const isTerminalPathInsertTarget = useCallback((e: React.DragEvent) => (
    (hasWorkspaceFileDragData(e.dataTransfer) || hasPathInsertDragData(e.dataTransfer)) &&
    resolveInsertTargetTerminalId() !== null
  ), [resolveInsertTargetTerminalId]);

  // OS (Finder/Explorer) file drops behave like folder drags: insert-only,
  // center-only, and accepted only over a terminal pane.
  const isNativeFilePathInsertTarget = useCallback((e: React.DragEvent) => (
    isNativeFileDrag(e.dataTransfer) && resolveInsertTargetTerminalId() !== null
  ), [resolveInsertTargetTerminalId]);

  /**
   * Terminal sessions render no composer, so a session dropped on the pane
   * itself is how they receive a reference — it is typed into the prompt the
   * way the composer would have inserted it.
   *
   * Layout drags carry the same session MIME but mean "move this pane", so
   * they keep the split/replace behaviour.
   */
  const isTerminalSessionRefTarget = useCallback((e: React.DragEvent) => {
    if (!isSessionReferenceDragData(e.dataTransfer)) return false;
    const isLayoutDrag = LAYOUT_DRAG_MIMES.some((mime) => e.dataTransfer.types.includes(mime));
    return !isLayoutDrag && resolveInsertTargetTerminalId() !== null;
  }, [resolveInsertTargetTerminalId]);

  /** Client-coordinate band that accepts the reference: the CLI's input box. */
  const resolveSessionInsertZoneBounds = useCallback((rect: DOMRect) => {
    const terminalId = resolveInsertTargetTerminalId();
    const promptBounds = terminalId ? getTerminalPromptBounds(terminalId) : null;
    return promptBounds ?? {
      top: rect.bottom - SESSION_INSERT_ZONE_FALLBACK_HEIGHT,
      bottom: rect.bottom,
    };
  }, [resolveInsertTargetTerminalId]);

  const isPanelCompatibleDrag = useCallback((e: React.DragEvent) => {
    // OS file drags carry the synthetic 'Files' type and no in-app payload;
    // accept only over a terminal pane, where the drop inserts the path.
    if (isNativeFileDrag(e.dataTransfer)) return isNativeFilePathInsertTarget(e);
    // Insert-only drags (folders) carry no session payload — accept them only
    // over a terminal pane, where the drop inserts the path.
    if (isPathInsertOnlyDragData(e.dataTransfer)) return isTerminalPathInsertTarget(e);
    const hasSessionDrag = e.dataTransfer.types.includes(SESSION_DRAG_MIME);
    const hasTabPanelTreeDrag = e.dataTransfer.types.includes(TAB_PANEL_TREE_DND_MIME);
    const hasPanelNodeDrag = e.dataTransfer.types.includes(PANEL_NODE_DRAG_MIME);
    if (!hasSessionDrag && !hasTabPanelTreeDrag && !hasPanelNodeDrag) return false;
    if (hasTabPanelTreeDrag && e.dataTransfer.getData(TAB_PANEL_TREE_DND_MIME) === tabId) return false;
    if (hasPanelNodeDrag) {
      const nodeDrag = parsePanelNodeDragData(e.dataTransfer);
      if (nodeDrag?.tabId === tabId && nodeDrag.panelId === panelId) return false;
    }
    // Yield to session-ref drop zone (MessageInput) — let it handle the drop
    if (hasSessionDrag && (e.target as HTMLElement)?.closest?.('[data-session-ref-drop]')) return false;
    return true;
  }, [panelId, tabId, isTerminalPathInsertTarget, isNativeFilePathInsertTarget]);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!isPanelCompatibleDrag(e)) return;
    e.preventDefault();
    dragCounterRef.current++;
  }, [isPanelCompatibleDrag]);

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (!isPanelCompatibleDrag(e)) return;
    e.preventDefault();
    const isNativeFile = isNativeFileDrag(e.dataTransfer);
    e.dataTransfer.dropEffect = isNativeFile ? 'copy' : 'move';

    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;

    const insertBounds = isTerminalSessionRefTarget(e)
      ? resolveSessionInsertZoneBounds(rect)
      : null;
    const inSessionInsertZone = insertBounds !== null
      && e.clientY >= insertBounds.top
      && e.clientY <= insertBounds.bottom;
    sessionInsertZoneRef.current = inSessionInsertZone;
    setSessionInsertZone(inSessionInsertZone && insertBounds
      ? { top: insertBounds.top - rect.top, height: insertBounds.bottom - insertBounds.top }
      : null);
    if (inSessionInsertZone) {
      dropEdgeRef.current = null;
      setDropEdge(null);
      setInsertPathHint(false);
      return;
    }

    // Insert-only drags (folders, OS files) have no split behavior, so the
    // whole pane acts as center.
    const edge = isNativeFile || isPathInsertOnlyDragData(e.dataTransfer)
      ? 'center'
      : computeDropEdge(e.clientX, e.clientY, rect);
    dropEdgeRef.current = edge;
    setDropEdge(edge);
    setInsertPathHint(
      edge === 'center' &&
      (isNativeFile ? isNativeFilePathInsertTarget(e) : isTerminalPathInsertTarget(e)),
    );
  }, [
    isPanelCompatibleDrag,
    isTerminalPathInsertTarget,
    isNativeFilePathInsertTarget,
    isTerminalSessionRefTarget,
    resolveSessionInsertZoneBounds,
  ]);

  // A child drop target (such as the PTY ChatView overlay) can intentionally
  // stop the bubbling `drop` event after handling its own payload. Clear this
  // pane's visual state during capture as well, so that ownership transfer
  // never leaves the panel-level highlight behind.
  const clearDropIndicators = useCallback(() => {
    dragCounterRef.current = 0;
    dropEdgeRef.current = null;
    sessionInsertZoneRef.current = false;
    setDropEdge(null);
    setInsertPathHint(false);
    setSessionInsertZone(null);
  }, []);

  const handleDropCapture = useCallback(() => {
    // Capture runs before handleDrop. Preserve its routing decision before
    // clearing the highlight, including when a child stops propagation.
    capturedDropRef.current = {
      edge: dropEdgeRef.current,
      sessionInsert: sessionInsertZoneRef.current,
    };
    clearDropIndicators();
  }, [clearDropIndicators]);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!isPanelCompatibleDrag(e)) return;
    e.preventDefault();
    dragCounterRef.current--;
    if (dragCounterRef.current <= 0) {
      dragCounterRef.current = 0;
      dropEdgeRef.current = null;
      sessionInsertZoneRef.current = false;
      setDropEdge(null);
      setInsertPathHint(false);
      setSessionInsertZone(null);
    }
  }, [isPanelCompatibleDrag]);

  const handleDrop = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    const currentEdge = capturedDropRef.current?.edge ?? dropEdgeRef.current;
    const droppedInSessionInsertZone = capturedDropRef.current?.sessionInsert ?? sessionInsertZoneRef.current;
    capturedDropRef.current = null;
    clearDropIndicators();

    // OS (Finder/Explorer) file drop → insert each absolute path into the PTY.
    if (currentEdge === 'center' && isNativeFilePathInsertTarget(e)) {
      const targetTerminalId = resolveInsertTargetTerminalId();
      const paths = getNativeFileDropAbsolutePaths(e.dataTransfer);
      if (targetTerminalId && paths.length > 0) {
        let inserted = false;
        for (const path of paths) {
          if (insertFilePathIntoTerminal(targetTerminalId, path)) inserted = true;
        }
        if (inserted) {
          usePanelStore.getState().setActivePanelId(panelId);
          focusPanelControl(panelId);
        }
      }
      return;
    }

    if (currentEdge === 'center' && isTerminalPathInsertTarget(e)) {
      const targetTerminalId = resolveInsertTargetTerminalId();
      const paths = getInternalPathDropPaths(e.dataTransfer);
      let inserted = false;
      if (targetTerminalId) {
        for (const path of paths) {
          if (insertFilePathIntoTerminal(targetTerminalId, path)) inserted = true;
        }
      }
      if (inserted) {
        usePanelStore.getState().setActivePanelId(panelId);
        focusPanelControl(panelId);
      }
      return;
    }

    // Session dropped on a terminal pane's insert strip → type its export
    // reference at the prompt, mirroring what the composer does for chat
    // sessions.
    if (droppedInSessionInsertZone && isTerminalSessionRefTarget(e)) {
      const referencedSessionId = e.dataTransfer.getData(SESSION_DRAG_MIME);
      const targetTerminalId = resolveInsertTargetTerminalId();
      if (referencedSessionId && targetTerminalId) {
        const title = projectViewWorkspaceState.resolveSession(referencedSessionId)?.title
          ?? referencedSessionId.slice(0, 8);
        // Unlike a path insert this needs a round trip (the session is exported
        // first), so the focus move waits for the text to actually land.
        void insertSessionReferenceIntoTerminal(targetTerminalId, referencedSessionId, title)
          .then((inserted) => {
            if (!inserted) return;
            usePanelStore.getState().setActivePanelId(panelId);
            focusPanelControl(panelId);
            void captureTelemetryEvent('workspace_item_moved', {
              item_type: 'session',
              move_kind: 'reference',
              item_count: 1,
            });
          })
          .catch(() => toast.error(t('errors.sessionExportFailed')));
      }
      return;
    }

    const droppedSessionId = e.dataTransfer.getData(SESSION_DRAG_MIME);
    const droppedTabTreeId = e.dataTransfer.getData(TAB_PANEL_TREE_DND_MIME);
    const panelNodeDrag = parsePanelNodeDragData(e.dataTransfer);
    const panelTitleDrag = parsePanelTitleDragData(e.dataTransfer);
    if (!currentEdge || (!droppedSessionId && !droppedTabTreeId && !panelNodeDrag)) return;
    const isTabDrag = e.dataTransfer.types.includes(TAB_DRAG_MIME);

    // Read fresh state for sessionId (avoid stale closure)
    const freshPs = usePanelStore.getState();
    const currentSessionId = freshPs.tabPanels[freshPs.activeTabId]?.panels[panelId]?.sessionId ?? null;

    const sourceTabData = droppedTabTreeId ? freshPs.tabPanels[droppedTabTreeId] : undefined;
    if (droppedTabTreeId === freshPs.activeTabId) return;
    if (droppedTabTreeId && sourceTabData) {
      const isEdgeSplit = currentEdge !== 'center';
      if (isEdgeSplit) {
        const rect = wrapperRef.current?.getBoundingClientRect();
        if (!rect) return;

        const isHorizontalSplit = currentEdge === 'left' || currentEdge === 'right';
        const nextPaneSize = isHorizontalSplit ? rect.width / 2 : rect.height / 2;
        const minPaneSize = isHorizontalSplit ? MIN_PANEL_WIDTH : MIN_PANEL_HEIGHT;
        if (nextPaneSize < minPaneSize) {
          toast.warning(t('panel.tooSmallToSplit'));
          return;
        }
      }

      const graftedActivePanelId = freshPs.graftTabIntoActiveTab(droppedTabTreeId, panelId, currentEdge);
      if (!graftedActivePanelId) return;

      const tabStore = useTabStore.getState();
      tabStore.closeTab(droppedTabTreeId);
      tabStore.pinTab(tabStore.activeTabId);

      const nextPanelStore = usePanelStore.getState();
      const nextTabData = nextPanelStore.tabPanels[nextPanelStore.activeTabId];
      const nextSessionId = nextTabData?.panels[graftedActivePanelId]?.sessionId ?? null;
      const session = nextSessionId
        ? projectViewWorkspaceState.resolveSession(nextSessionId)
        : null;
      if (session) {
        viewSession(session, { forceReload: true });
      }
      void captureTelemetryEvent('workspace_item_moved', {
        item_type: 'tab',
        move_kind: 'panel',
        item_count: 1,
      });
      return;
    }

    // No-op if dropped on the same panel that already has this session
    if (droppedSessionId && currentSessionId === droppedSessionId) return;

    const isEdgeSplit = currentEdge !== 'center';
    if (isEdgeSplit) {
      const rect = wrapperRef.current?.getBoundingClientRect();
      if (!rect) return;

      const isHorizontalSplit = currentEdge === 'left' || currentEdge === 'right';
      const nextPaneSize = isHorizontalSplit ? rect.width / 2 : rect.height / 2;
      const minPaneSize = isHorizontalSplit ? MIN_PANEL_WIDTH : MIN_PANEL_HEIGHT;
      if (nextPaneSize < minPaneSize) {
        toast.warning(t('panel.tooSmallToSplit'));
        return;
      }
    }

    const currentTabId = useTabStore.getState().activeTabId;
    const isPanelTitleDrag =
      panelTitleDrag?.sessionId === droppedSessionId &&
      panelTitleDrag.tabId === currentTabId &&
      panelTitleDrag.panelId !== panelId;

    if (isPanelTitleDrag) {
      const panelStore = usePanelStore.getState();
      const sourcePanelId = panelTitleDrag.panelId;
      const sourceTabData = panelStore.tabPanels[currentTabId];
      if (!sourceTabData?.panels[sourcePanelId]) return;

      if (currentEdge === 'center') {
        if (currentSessionId) {
          panelStore.assignSession(panelId, null);
          panelStore.assignSession(sourcePanelId, currentSessionId);
          panelStore.assignSession(panelId, droppedSessionId);
        } else {
          panelStore.assignSession(sourcePanelId, null);
          panelStore.assignSession(panelId, droppedSessionId);
        }

        usePanelStore.getState().setActivePanelId(panelId);
        useTabStore.getState().pinTab(currentTabId);

        const session = projectViewWorkspaceState.resolveSession(droppedSessionId);
        if (session) {
          viewSession(session, { forceReload: true });
        }
        void captureTelemetryEvent('workspace_item_moved', {
          item_type: 'session',
          move_kind: 'panel',
          item_count: 1,
        });
        return;
      }

      if (Object.keys(sourceTabData.panels).length > 1) {
        panelStore.closePanel(sourcePanelId);
      } else {
        panelStore.assignSession(sourcePanelId, null);
      }

      const direction: 'horizontal' | 'vertical' =
        currentEdge === 'left' || currentEdge === 'right' ? 'horizontal' : 'vertical';
      const position: 'before' | 'after' =
        currentEdge === 'left' || currentEdge === 'top' ? 'before' : 'after';
      const newPanelId = usePanelStore.getState().splitPanel(panelId, direction, droppedSessionId, position);
      if (newPanelId) {
        useTabStore.getState().pinTab(currentTabId);
        void captureTelemetryEvent('workspace_item_moved', {
          item_type: 'session',
          move_kind: 'panel',
          item_count: 1,
        });
      }

      const session = projectViewWorkspaceState.resolveSession(droppedSessionId);
      if (session) {
        viewSession(session, { forceReload: true });
      }
      return;
    }

    const isPanelNodeDrag =
      panelNodeDrag?.tabId === currentTabId &&
      panelNodeDrag.panelId !== panelId &&
      !isPanelTitleDrag;

    if (isPanelNodeDrag) {
      const panelStore = usePanelStore.getState();
      const sourcePanelId = panelNodeDrag.panelId;
      const sourceTabData = panelStore.tabPanels[currentTabId];
      if (!sourceTabData?.panels[sourcePanelId]) return;

      const movedPanelId = panelStore.movePanelNode(sourcePanelId, panelId, currentEdge);
      if (movedPanelId) {
        useTabStore.getState().pinTab(currentTabId);
        const nextTabData = usePanelStore.getState().tabPanels[currentTabId];
        const movedSessionId = nextTabData?.panels[movedPanelId]?.sessionId ?? null;
        const session = movedSessionId
          ? projectViewWorkspaceState.resolveSession(movedSessionId)
          : null;
        if (session) {
          viewSession(session, { forceReload: true });
        }
        void captureTelemetryEvent('workspace_item_moved', {
          item_type: 'session',
          move_kind: 'panel',
          item_count: 1,
        });
      }
      return;
    }

    // Move semantics: clear session from source.
    if (!droppedSessionId) return;
    const location = useTabStore.getState().findSessionLocation(droppedSessionId);
    if (location) {
      if (location.tabId === currentTabId) {
        // Same tab — clear the source panel
        usePanelStore.getState().assignSession(location.panelId, null);
      } else {
        const sourceTabData = usePanelStore.getState().tabPanels[location.tabId];
        const sourceSessionCount = Object.values(sourceTabData?.panels ?? {})
          .filter((panel) => panel.sessionId !== null)
          .length;

        if (isTabDrag && sourceSessionCount > 1) {
          usePanelStore.getState().assignSessionInTab(location.tabId, location.panelId, null);
        } else {
          // Cross-tab single-session move keeps existing tab drag behavior.
          useTabStore.getState().closeTab(location.tabId);
        }
      }
    }

    // Re-read fresh state after source-clearing mutation
    const freshState = usePanelStore.getState();
    let didMoveSession = false;
    if (currentEdge === 'center') {
      // Center zone — replace/assign session (no split)
      freshState.assignSession(panelId, droppedSessionId);
      didMoveSession = true;
    } else {
      // Edge zone — split the target panel, including empty panels.
      const direction: 'horizontal' | 'vertical' =
        currentEdge === 'left' || currentEdge === 'right' ? 'horizontal' : 'vertical';
      const position: 'before' | 'after' =
        currentEdge === 'left' || currentEdge === 'top' ? 'before' : 'after';
      const newPanelId = freshState.splitPanel(panelId, direction, droppedSessionId, position);
      if (newPanelId) {
        const tabStore = useTabStore.getState();
        tabStore.pinTab(tabStore.activeTabId);
        didMoveSession = true;
      }
    }

    if (didMoveSession) {
      void captureTelemetryEvent('workspace_item_moved', {
        item_type: 'session',
        move_kind: 'panel',
        item_count: 1,
      });
    }

    // Load session history
    const session = projectViewWorkspaceState.resolveSession(droppedSessionId);
    if (session) {
      viewSession(session, { forceReload: true });
    }
  }, [
    panelId,
    t,
    viewSession,
    isTerminalPathInsertTarget,
    isNativeFilePathInsertTarget,
    isTerminalSessionRefTarget,
    resolveInsertTargetTerminalId,
    clearDropIndicators,
  ]);

  return (
    <div
      ref={wrapperRef}
      data-panel-wrapper="true"
      data-panel-id={panelId}
      data-active={String(isActive)}
      data-testid="panel-wrapper"
      className={cn(
        'relative flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden border transition-opacity duration-150',
        isSinglePanel
          ? 'border-transparent'
          : 'border-(--divider)'
      )}
      style={
        !isSinglePanel && !isActive && !showsFile
          ? { opacity: 1 - (inactivePanelDimming / 100) * 0.6 }
          : undefined
      }
      onMouseDown={handleMouseDown}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDropCapture={handleDropCapture}
      onDrop={handleDrop}
    >
      {children}
      {dropEdge && (
        <PanelDropZone
          edge={dropEdge}
          label={insertPathHint ? t('panel.dropToInsertPath') : undefined}
        />
      )}
      {sessionInsertZone && (
        <div
          // Solid + denser fill so it never reads as the dashed split overlay.
          className="pointer-events-none absolute inset-x-1 z-50 flex items-center justify-center rounded-md border-2 border-solid border-(--accent) bg-(--accent)/25"
          style={{ top: sessionInsertZone.top, height: sessionInsertZone.height }}
          data-testid="session-insert-drop-zone"
        >
          <span className="rounded-md bg-(--accent) px-2 py-1 text-xs font-medium text-white shadow-sm">
            {t('panel.dropToInsertSessionReference')}
          </span>
        </div>
      )}
    </div>
  );
});
