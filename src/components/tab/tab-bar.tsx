'use client';

import { createPortal } from 'react-dom';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, GitBranch, LayoutGrid, LoaderCircle, Plus, PanelLeft, PanelRightClose, PanelRightOpen, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useElectronPlatform } from '@/hooks/use-electron-platform';
import { useTabStore } from '@/stores/tab-store';
import { usePanelStore } from '@/stores/panel-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useI18n } from '@/lib/i18n';
import { TAB_MIN_WIDTH, TAB_MAX_WIDTH } from '@/types/tab';
import { PANEL_NODE_DRAG_MIME, PANEL_SESSION_DRAG_MIME } from '@/types/panel';
import { useGitStore } from '@/stores/git-store';
import { usePhoneViewport } from '@/hooks/use-phone-viewport';
import { useTabHeaderSelection } from '@/hooks/use-tab-header-selection';
import { PHONE_TOUCH_TARGET } from '@/lib/ui/touch-target';
import { TabItem } from './tab-item';
import { TabContextMenu } from './tab-context-menu';
import { TabListControl } from './tab-list-control';
import { ShortcutTooltip } from '@/components/keyboard/shortcut-tooltip';
import { parsePanelNodeDragData, parsePanelTitleDragData } from '@/lib/dnd/panel-session-drag';
import { useMasterStore } from '@/stores/master-store';
import { ElectronWindowControls } from '@/components/layout/electron-window-controls';
import { focusPanelControl } from '@/lib/session/focus-session-panel';
import {
  TAB_SCROLL_EDGE_EPSILON,
  TAB_SCROLL_GUTTER,
  resolveTabScrollReveal,
} from '@/lib/tab/tab-scroll-reveal';
import { GitDesktopDeliveryControl } from '@/components/git/git-desktop-commit-control';
import { useSharedGitPanelController } from '@/components/git/git-panel-controller-context';
import { useWorkspacePeekStore } from '@/stores/workspace-peek-store';
import { usePhoneSessionActionsSlotStore } from '@/stores/phone-session-actions-slot-store';
import { openSingletonNewTab } from '@/lib/tab/open-singleton-new-tab';
import { moveTerminalPanelToNewTab } from '@/lib/tab/terminal-panel-to-new-tab';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { captureTelemetryEvent } from '@/lib/telemetry/client';

const TAB_SCROLL_MIN_STEP = 180;

function GitPhonePanelToggle({
  open,
  onToggle,
}: {
  open: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  const controller = useSharedGitPanelController();
  const changedFileCount = controller.data?.changedFilesTotal
    ?? controller.changedFileCount;
  const pending = controller.pendingVerb !== null;
  const baseLabel = open ? t('chat.closeGitPanel') : t('chat.openGitPanel');
  const accessibleLabel = [
    baseLabel,
    changedFileCount > 0 ? `${changedFileCount} ${t('gitPanel.commit.changedFiles')}` : null,
    pending ? t('task.status.inProgress') : null,
  ].filter(Boolean).join(' · ');

  return (
    <button
      type="button"
      className={cn(
        'electron-no-drag relative flex h-9 w-10 shrink-0 items-center justify-center border-l border-l-(--divider) transition-colors',
        PHONE_TOUCH_TARGET,
        'text-(--text-secondary) hover:bg-(--sidebar-hover) hover:text-(--text-primary)',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--accent)',
        open
          ? 'bg-(--accent)/14 text-(--accent) shadow-[inset_0_-2px_0_var(--accent)]'
          : 'bg-[color-mix(in_srgb,var(--chat-header-bg)_78%,var(--sidebar-hover))]',
      )}
      onClick={onToggle}
      {...telemetryClickAttributes('right_panel.toggle', 'tab_bar')}
      aria-label={accessibleLabel}
      aria-pressed={open}
      aria-busy={pending}
      title={accessibleLabel}
      data-testid="tab-bar-git-toggle"
    >
      <GitBranch size={18} data-testid="git-phone-stable-icon" />
      {changedFileCount > 0 ? (
        <span
          aria-hidden="true"
          data-testid="git-phone-changed-badge"
          className="absolute right-0.5 top-0.5 min-w-4 rounded-full bg-(--accent) px-1 text-center text-[9px] font-semibold leading-4 text-white tabular-nums"
        >
          {changedFileCount > 99 ? '99+' : changedFileCount}
        </span>
      ) : null}
      {pending ? (
        <span
          aria-hidden="true"
          data-testid="git-phone-pending-indicator"
          className="absolute bottom-0.5 left-0.5 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-(--chat-header-bg) text-(--accent)"
        >
          <LoaderCircle className="h-3 w-3 animate-spin" />
        </span>
      ) : null}
    </button>
  );
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/**
 * Renders the tab bar with tab items and the "+" button.
 * Reads all data from tab-store — no props required.
 */
export const TabBar = memo(function TabBar() {
  const { t } = useI18n();
  const electronPlatform = useElectronPlatform();
  const isMacElectron = electronPlatform === 'darwin';
  const isWindowsElectron = electronPlatform === 'win32';
  const isLinuxElectron = electronPlatform === 'linux';
  // Store subscriptions — minimal slices to avoid unnecessary re-renders
  const tabs = useTabStore((state) => state.tabs);
  const activeTabId = useTabStore((state) => state.activeTabId);
  const isPhoneViewport = usePhoneViewport();
  const { selectedTabIds, anchorTabId: mergeAnchorTabId, select: selectForMerge, clear: clearMergeSelection } = useTabHeaderSelection(
    tabs.map((tab) => tab.id), activeTabId, isPhoneViewport,
  );
  const selectedCount = selectedTabIds.size;
  const [mergeMenuAnchorId, setMergeMenuAnchorId] = useState<string | null>(null);
  const [mergePointer, setMergePointer] = useState<{ x: number; y: number } | null>(null);
  const mergeMenuPosition = useMemo(() => {
    const anchorId = mergeMenuAnchorId ?? mergeAnchorTabId;
    if (!anchorId || selectedCount < 2 || typeof document === 'undefined') return null;
    const anchor = document.querySelector(`[data-tab-id="${CSS.escape(anchorId)}"]`);
    if (!anchor) return null;
    const rect = anchor.getBoundingClientRect();
    return {
      left: Math.max(8, Math.min(mergePointer?.x ?? rect.left, window.innerWidth - 168)),
      top: Math.max(8, Math.min(Math.max((mergePointer?.y ?? rect.bottom) + 12, rect.bottom + 8), window.innerHeight - 44)),
    };
  }, [mergeAnchorTabId, mergeMenuAnchorId, mergePointer, selectedCount, tabs]);
  const sidebarCollapsed = useSettingsStore((state) => state.sidebarCollapsed);
  const toggleSidebar = useSettingsStore((state) => state.toggleSidebar);
  const gitPanelOpen = useGitStore((state) => state.isOpen);
  const masterPanelOpen = useMasterStore((state) => state.mode === 'dock');
  const toggleGitPanel = useGitStore((state) => state.toggle);
  const openGitPanel = useGitStore((state) => state.open);
  const handlePhoneGitToggle = useCallback(() => {
    if (gitPanelOpen) {
      toggleGitPanel();
      return;
    }
    openGitPanel();
  }, [gitPanelOpen, openGitPanel, toggleGitPanel]);

  // Scrollable container ref
  const containerRef = useRef<HTMLDivElement>(null);
  // Set while the user has scrolled the strip away from the active tab.
  const userScrolledRef = useRef(false);
  const [scrollState, setScrollState] = useState({
    canScrollLeft: false,
    canScrollRight: false,
  });

  // DnD state (BR-UI-020)
  const dragTabIdRef = useRef<string | null>(null);
  const [draggingTabId, setDraggingTabId] = useState<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);
  const [isCreateTabDragOver, setIsCreateTabDragOver] = useState(false);

  // Context menu state
  const [contextMenu, setContextMenu] = useState<{
    tabId: string;
    position: { x: number; y: number };
  } | null>(null);

  // Track previous tab count / active tab for the scroll-into-view effect.
  // The null sentinel makes the first run treat the active tab as "changed",
  // so a restored session opens with its active tab in view.
  const prevTabCountRef = useRef(tabs.length);
  const prevActiveTabIdRef = useRef<string | null>(null);

  const updateScrollState = useCallback(function updateScrollState() {
    const container = containerRef.current;
    if (!container) {
      setScrollState((prev) =>
        prev.canScrollLeft || prev.canScrollRight
          ? { canScrollLeft: false, canScrollRight: false }
          : prev,
      );
      return;
    }

    const maxScrollLeft = Math.max(0, container.scrollWidth - container.clientWidth);
    const next = {
      canScrollLeft: container.scrollLeft > TAB_SCROLL_EDGE_EPSILON,
      canScrollRight: container.scrollLeft < maxScrollLeft - TAB_SCROLL_EDGE_EPSILON,
    };

    setScrollState((prev) =>
      prev.canScrollLeft === next.canScrollLeft &&
      prev.canScrollRight === next.canScrollRight
        ? prev
        : next,
    );
  }, []);

  /** Scrolls the given tab clear of the overlaid scroll arrows. */
  const revealTab = useCallback(function revealTab(
    tabId: string,
    behavior: ScrollBehavior,
  ): void {
    const container = containerRef.current;
    if (!container) return;
    userScrolledRef.current = false;

    const tabElement = Array.from(
      container.querySelectorAll<HTMLElement>('[data-tab-id]'),
    ).find((element) => element.dataset.tabId === tabId);
    if (!tabElement) return;

    const containerRect = container.getBoundingClientRect();
    const tabRect = tabElement.getBoundingClientRect();
    const tabStart = tabRect.left - containerRect.left + container.scrollLeft;

    const { scrollLeft } = resolveTabScrollReveal({
      tabStart,
      tabEnd: tabStart + tabRect.width,
      scrollLeft: container.scrollLeft,
      viewportWidth: container.clientWidth,
      maxScrollLeft: Math.max(0, container.scrollWidth - container.clientWidth),
      gutter: TAB_SCROLL_GUTTER,
    });

    if (Math.abs(scrollLeft - container.scrollLeft) > TAB_SCROLL_EDGE_EPSILON) {
      container.scrollTo({ left: scrollLeft, behavior });
    }
  }, []);

  useEffect(
    function trackTabOverflow() {
      const container = containerRef.current;
      if (!container) return;

      let frameId = 0;
      const scheduleUpdate = () => {
        cancelAnimationFrame(frameId);
        frameId = requestAnimationFrame(updateScrollState);
      };

      scheduleUpdate();

      const resizeObserver =
        typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => {
          // The Git controls change width once a tab's status loads, which can
          // push the tab just activated under the right arrow.
          if (!userScrolledRef.current) revealTab(useTabStore.getState().activeTabId, 'instant');
          scheduleUpdate();
        });
      resizeObserver?.observe(container);
      container.addEventListener('scroll', scheduleUpdate, { passive: true });
      window.addEventListener('resize', scheduleUpdate);

      return () => {
        cancelAnimationFrame(frameId);
        resizeObserver?.disconnect();
        container.removeEventListener('scroll', scheduleUpdate);
        window.removeEventListener('resize', scheduleUpdate);
      };
    },
    [revealTab, updateScrollState],
  );

  useEffect(
    function syncTabOverflowAfterRender() {
      const frameId = requestAnimationFrame(updateScrollState);
      return () => cancelAnimationFrame(frameId);
    },
    [tabs, updateScrollState],
  );

  // Keep the active tab (including its close button) in view — on creation
  // (BR-UI-019) and on activation, which also covers keyboard tab switching.
  useEffect(
    function scrollActiveTabIntoView() {
      const isInitialSync = prevActiveTabIdRef.current === null;
      const tabAdded = tabs.length > prevTabCountRef.current;
      const activeTabChanged = activeTabId !== prevActiveTabIdRef.current;
      prevTabCountRef.current = tabs.length;
      prevActiveTabIdRef.current = activeTabId;

      if (tabAdded || activeTabChanged) {
        const behavior: ScrollBehavior = isInitialSync ? 'instant' : 'smooth';
        revealTab(activeTabId, behavior);
      }
      const frameId = requestAnimationFrame(updateScrollState);
      return () => cancelAnimationFrame(frameId);
    },
    [activeTabId, revealTab, tabs.length, updateScrollState],
  );

  // ---------------------------------------------------------------------------
  // Stable action callbacks
  // ---------------------------------------------------------------------------

  const setSessionActionsSlot = usePhoneSessionActionsSlotStore((state) => state.setSlot);

  const handleAddTab = useCallback(function handleAddTab() {
    openSingletonNewTab();
  }, []);

  const clearTabDragState = useCallback(function clearTabDragState() {
    dragTabIdRef.current = null;
    setDraggingTabId(null);
    setDragOverTabId(null);
  }, []);

  const hasPanelTitleDrag = useCallback(function hasPanelTitleDrag(e: React.DragEvent) {
    return e.dataTransfer.types.includes(PANEL_SESSION_DRAG_MIME);
  }, []);

  const hasPanelNodeDrag = useCallback(function hasPanelNodeDrag(e: React.DragEvent) {
    return e.dataTransfer.types.includes(PANEL_NODE_DRAG_MIME);
  }, []);

  const handlePanelTitleDropToNewTab = useCallback(function handlePanelTitleDropToNewTab(
    e: React.DragEvent,
  ): boolean {
    const payload = parsePanelTitleDragData(e.dataTransfer);
    if (!payload) return false;

    const panelStore = usePanelStore.getState();
    const tabStore = useTabStore.getState();
    const previousActiveTabId = tabStore.activeTabId;
    const sourceTabData = panelStore.tabPanels[payload.tabId];
    const sourcePanel = sourceTabData?.panels[payload.panelId];
    if (!sourceTabData || sourcePanel?.sessionId !== payload.sessionId) return false;

    panelStore.assignSessionInTab(payload.tabId, payload.panelId, null);

    const newTabId = tabStore.createTab(payload.sessionId, { insertAfterTabId: payload.tabId });
    if (previousActiveTabId && previousActiveTabId !== newTabId) {
      useTabStore.getState().setActiveTab(previousActiveTabId);
    }
    return true;
  }, []);

  const handlePanelNodeDropToNewTab = useCallback(function handlePanelNodeDropToNewTab(
    e: React.DragEvent,
  ): boolean {
    const payload = parsePanelNodeDragData(e.dataTransfer);
    if (!payload) return false;

    return moveTerminalPanelToNewTab(payload);
  }, []);

  const handleCreateTabDragOver = useCallback(function handleCreateTabDragOver(e: React.DragEvent) {
    if (!hasPanelTitleDrag(e) && !hasPanelNodeDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setIsCreateTabDragOver(true);
  }, [hasPanelNodeDrag, hasPanelTitleDrag]);

  const handleCreateTabDragLeave = useCallback(function handleCreateTabDragLeave() {
    setIsCreateTabDragOver(false);
  }, []);

  const handleCreateTabDrop = useCallback(function handleCreateTabDrop(e: React.DragEvent) {
    if (!hasPanelTitleDrag(e) && !hasPanelNodeDrag(e)) return;
    e.preventDefault();
    setIsCreateTabDragOver(false);
    if (handlePanelTitleDropToNewTab(e) || handlePanelNodeDropToNewTab(e)) {
      clearTabDragState();
    }
  }, [clearTabDragState, handlePanelNodeDropToNewTab, handlePanelTitleDropToNewTab, hasPanelNodeDrag, hasPanelTitleDrag]);

  const handleScrollTabs = useCallback(function handleScrollTabs(direction: 'left' | 'right') {
    const container = containerRef.current;
    if (!container) return;
    userScrolledRef.current = true;

    const distance = Math.max(TAB_SCROLL_MIN_STEP, Math.floor(container.clientWidth * 0.7));
    container.scrollBy({
      left: direction === 'left' ? -distance : distance,
      behavior: 'smooth',
    });
  }, []);

  // A plain mouse wheel only reports deltaY, which a horizontal strip ignores.
  // Trackpad swipes and Shift+wheel already arrive as deltaX and scroll natively.
  const handleTabWheel = useCallback(function handleTabWheel(e: React.WheelEvent<HTMLDivElement>) {
    userScrolledRef.current = true;
    if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
    const container = e.currentTarget;
    const unit = e.deltaMode === 1 ? 32 : e.deltaMode === 2 ? container.clientWidth : 1;
    container.scrollLeft += e.deltaY * unit;
  }, []);

  const handleTabActivate = useCallback(function handleTabActivate(tabId: string) {
    clearMergeSelection();
    useWorkspacePeekStore.getState().close();
    const tabStore = useTabStore.getState();
    const panelStore = usePanelStore.getState();
    const targetPanelId = panelStore.tabPanels[tabId]?.activePanelId;
    if (tabId !== tabStore.activeTabId) {
      tabStore.setActiveTab(tabId);
    }
    if (targetPanelId) {
      focusPanelControl(targetPanelId);
    }
  }, [clearMergeSelection]);

  const handleTabClose = useCallback(function handleTabClose(tabId: string) {
    useTabStore.getState().closeTab(tabId);
  }, []);

  const handleMergeTabs = useCallback(() => {
    const result = useTabStore.getState().mergeTabs([...selectedTabIds]);
    if (result.ok) clearMergeSelection();
  }, [clearMergeSelection, selectedTabIds]);

  const handleSelectForMerge = useCallback((tabId: string, mode: 'toggle' | 'range' | 'add-range', position: { x: number; y: number }) => {
    setMergeMenuAnchorId(tabId);
    setMergePointer(position);
    selectForMerge(tabId, mode);
  }, [selectForMerge]);

  // ---------------------------------------------------------------------------
  // Context menu handlers
  // ---------------------------------------------------------------------------

  const handleContextMenu = useCallback(function handleContextMenu(
    tabId: string,
    event: React.MouseEvent,
  ) {
    setContextMenu({ tabId, position: { x: event.clientX, y: event.clientY } });
  }, []);

  const handleContextMenuClose = useCallback(function handleContextMenuClose() {
    setContextMenu(null);
  }, []);

  const handleCloseOtherTabs = useCallback(function handleCloseOtherTabs() {
    if (contextMenu) useTabStore.getState().closeOtherTabs(contextMenu.tabId);
  }, [contextMenu]);

  const handleCloseTabsToLeft = useCallback(function handleCloseTabsToLeft() {
    if (contextMenu) useTabStore.getState().closeTabsToLeft(contextMenu.tabId);
  }, [contextMenu]);

  const handleCloseTabsToRight = useCallback(function handleCloseTabsToRight() {
    if (contextMenu) useTabStore.getState().closeTabsToRight(contextMenu.tabId);
  }, [contextMenu]);

  const handleCloseAllTabs = useCallback(function handleCloseAllTabs() {
    useTabStore.getState().closeAllTabs();
  }, []);

  // ---------------------------------------------------------------------------
  // DnD handlers
  // ---------------------------------------------------------------------------

  const handleDragStart = useCallback(function handleDragStart(
    tabId: string,
    _event: React.DragEvent,
  ) {
    dragTabIdRef.current = tabId;
    setDraggingTabId(tabId);
  },
  []);

  const handleDragOver = useCallback(function handleDragOver(
    tabId: string,
    _event: React.DragEvent,
  ) {
    // Only show reorder indicator for tab-to-tab drags (not session drags)
    if (!dragTabIdRef.current || tabId === dragTabIdRef.current) {
      setDragOverTabId(null);
      return;
    }
    setDragOverTabId(tabId);
  },
  []);

  const handleDrop = useCallback(function handleDrop(
    dropTabId: string,
    _event: React.DragEvent,
  ) {
    const dragTabId = dragTabIdRef.current;
    if (dragTabId && dragTabId !== dropTabId) {
      useTabStore.getState().reorderTab(dragTabId, dropTabId);
      void captureTelemetryEvent('workspace_item_moved', {
        item_type: 'tab',
        move_kind: 'reorder',
        item_count: 1,
      });
    }
    dragTabIdRef.current = null;
    setDraggingTabId(null);
    setDragOverTabId(null);
  },
  []);

  const handleDragEnd = useCallback(function handleDragEnd() {
    clearTabDragState();
  }, [clearTabDragState]);

  const handleClearDragOver = useCallback(function handleClearDragOver() {
    setDragOverTabId(null);
  }, []);

  // Drop zone after last tab — allows moving a tab to the end
  const [isEndZoneDragOver, setIsEndZoneDragOver] = useState(false);

  const handleEndZoneDragOver = useCallback(function handleEndZoneDragOver(e: React.DragEvent) {
    if (!dragTabIdRef.current && !hasPanelTitleDrag(e) && !hasPanelNodeDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setIsEndZoneDragOver(true);
  }, [hasPanelNodeDrag, hasPanelTitleDrag]);

  const handleEndZoneDragLeave = useCallback(function handleEndZoneDragLeave() {
    setIsEndZoneDragOver(false);
  }, []);

  const handleEndZoneDrop = useCallback(function handleEndZoneDrop(e: React.DragEvent) {
    e.preventDefault();
    setIsEndZoneDragOver(false);

    if (handlePanelTitleDropToNewTab(e) || handlePanelNodeDropToNewTab(e)) {
      clearTabDragState();
      return;
    }

    const dragTabId = dragTabIdRef.current;
    if (!dragTabId) return;
    const tabState = useTabStore.getState();
    const dragIndex = tabState.tabs.findIndex((tab) => tab.id === dragTabId);
    const didMove = dragIndex !== -1 && dragIndex !== tabState.tabs.length - 1;
    clearTabDragState();

    // Move dragged tab to end (direct splice, not reorderTab which inserts "before")
    useTabStore.setState((state) => {
      const dragIdx = state.tabs.findIndex(t => t.id === dragTabId);
      if (dragIdx === -1 || dragIdx === state.tabs.length - 1) return state;
      const newTabs = [...state.tabs];
      const [draggedTab] = newTabs.splice(dragIdx, 1);
      newTabs.push(draggedTab);
      return { tabs: newTabs };
    });
    if (didMove) {
      void captureTelemetryEvent('workspace_item_moved', {
        item_type: 'tab',
        move_kind: 'reorder',
        item_count: 1,
      });
    }
  }, [clearTabDragState, handlePanelNodeDropToNewTab, handlePanelTitleDropToNewTab]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  return (
    <div
      role="tablist"
      aria-label={t('chat.tabList')}
      className={cn(
        // `max-sm:h-auto` because `h-9` is the row this bar's controls are cut
        // to: a 44px target inside a 29px row overflows it instead of being
        // hittable, so below the Phone step the targets decide the height
        // (#270, and the same note in `touch-target.ts`).
        'flex items-stretch h-9 max-sm:h-auto border-b border-b-(--divider) bg-(--chat-header-bg) shrink-0',
        isWindowsElectron && 'electron-drag h-[40px] bg-(--electron-titlebar-bg) border-b-(--electron-titlebar-border) select-none',
        isWindowsElectron && !gitPanelOpen && !masterPanelOpen && 'pr-[152px]',
        isLinuxElectron && 'electron-drag h-[40px] bg-(--electron-titlebar-bg) border-b-(--electron-titlebar-border) select-none',
        isMacElectron && 'electron-drag h-10 border-b-(--chat-header-border) select-none',
        isMacElectron && sidebarCollapsed && 'pl-10'
      )}
      data-testid="tab-bar"
    >
      {/* Sidebar toggle — only visible when left panel is collapsed */}
      {sidebarCollapsed && (
        <button
          className={cn(
            'shrink-0 flex items-center justify-center w-9 h-9 text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--sidebar-hover) transition-colors border-r border-r-(--divider)',
            PHONE_TOUCH_TARGET,
            isWindowsElectron && 'electron-no-drag w-[40px] h-[39px]',
            isLinuxElectron && 'electron-no-drag w-[40px] h-[39px]',
            isMacElectron && 'electron-no-drag w-10 h-10'
          )}
          onClick={toggleSidebar}
          {...telemetryClickAttributes('sidebar.toggle', 'tab_bar')}
          aria-label={t('sidebar.expand')}
          data-testid="tab-bar-sidebar-toggle"
        >
          <PanelLeft size={16} />
        </button>
      )}

      {/* Scrollable tab items container.
          Below the Phone viewport step it is replaced — not hidden — by the tab
          list control: at 360px the strip has room for about one tab, so the
          other tabs are reachable only by scrubbing it blind (#247). Conditional
          render, so a desktop tree never contains the phone control and vice
          versa. */}
      {isPhoneViewport ? (
        <TabListControl
          tabs={tabs}
          activeTabId={activeTabId}
          onActivate={handleTabActivate}
          onClose={handleTabClose}
          onNewTab={handleAddTab}
        />
      ) : (
        <div className="relative flex min-w-0 items-stretch">
          {/*
            The scroll arrows are absolutely positioned over the strip (full height,
            w-7), so a tab parked flush against an edge has its close button covered
            (BR-UI-024). revealTab keeps the active tab clear of both gutters;
            scroll-px-8 makes browser-initiated scrolls (focusing the rename input,
            say) respect the same margin.
          */}
          <div
            ref={containerRef}
            // Keep the native no-drag rectangle on the clipped viewport, not on
            // each tab. Chromium does not clip child app-region rectangles to a
            // horizontal scroller, so scrolled-off tabs otherwise subtract the
            // adjacent AppHeader drag region.
            className="electron-no-drag flex min-w-0 items-stretch overflow-x-auto scroll-px-8 scrollbar-none"
            onWheel={handleTabWheel}
            data-testid="tab-bar-items"
          >
            {tabs.map((tab) => (
              <TabItem
                key={tab.id}
                tab={tab}
                isActive={tab.id === activeTabId}
                isPreview={tab.isPreview}
                isDragOver={tab.id === dragOverTabId}
                isDragging={tab.id === draggingTabId}
                isMergeSelected={selectedTabIds.has(tab.id)}
                style={{ minWidth: TAB_MIN_WIDTH, maxWidth: TAB_MAX_WIDTH }}
                onActivate={handleTabActivate}
                onSelectForMerge={handleSelectForMerge}
                onClose={handleTabClose}
                onDragStart={handleDragStart}
                onDragOver={handleDragOver}
                onClearDragOver={handleClearDragOver}
                onDrop={handleDrop}
                onDragEnd={handleDragEnd}
                onContextMenu={handleContextMenu}
              />
            ))}
          </div>

          <div
            aria-hidden
            className={cn(
              'pointer-events-none absolute inset-y-0 left-0 z-10 w-8 transition-opacity duration-150',
              scrollState.canScrollLeft ? 'opacity-100' : 'opacity-0',
            )}
            style={{ background: 'linear-gradient(to right, var(--chat-header-bg), transparent)' }}
          />
          <div
            aria-hidden
            className={cn(
              'pointer-events-none absolute inset-y-0 right-0 z-10 w-8 transition-opacity duration-150',
              scrollState.canScrollRight ? 'opacity-100' : 'opacity-0',
            )}
            style={{ background: 'linear-gradient(to left, var(--chat-header-bg), transparent)' }}
          />

          {scrollState.canScrollLeft && (
            <button
              {...telemetryClickAttributes('tab.scroll.previous', 'tab_bar')}
              type="button"
              className="electron-no-drag absolute inset-y-0 left-0 z-20 flex w-7 items-center justify-center bg-(--chat-header-bg) text-(--text-secondary) transition-colors hover:bg-(--sidebar-hover) hover:text-(--text-primary)"
              onClick={() => handleScrollTabs('left')}
              aria-label="Scroll tabs left"
              data-testid="tab-bar-scroll-left"
            >
              <ChevronLeft size={16} />
            </button>
          )}

          {scrollState.canScrollRight && (
            <button
              {...telemetryClickAttributes('tab.scroll.next', 'tab_bar')}
              type="button"
              className="electron-no-drag absolute inset-y-0 right-0 z-20 flex w-7 items-center justify-center bg-(--chat-header-bg) text-(--text-secondary) transition-colors hover:bg-(--sidebar-hover) hover:text-(--text-primary)"
              onClick={() => handleScrollTabs('right')}
              aria-label="Scroll tabs right"
              data-testid="tab-bar-scroll-right"
            >
              <ChevronRight size={16} />
            </button>
          )}
        </div>
      )}

      {!isPhoneViewport && mergeMenuPosition && typeof document !== 'undefined' ? createPortal(
        <div
          role="menu"
          data-testid="tab-bar-merge-menu"
          style={mergeMenuPosition}
          className="electron-no-drag fixed z-[9998] flex w-max items-center gap-1 rounded-md border border-white/20 bg-[#303841] p-1 text-[#f1f5f9] shadow-lg"
        >
          <button type="button" className="flex h-[26px] items-center gap-1.5 whitespace-nowrap rounded px-2 text-[12px] font-medium text-[#f1f5f9] hover:bg-white/10" onClick={handleMergeTabs} role="menuitem" data-testid="tab-bar-merge">
            <LayoutGrid size={14} className="text-(--accent)" />
            {t('chat.mergeTabs', { count: selectedCount })}
          </button>
          <span className="h-4 w-px bg-(--divider)" />
          <button type="button" className="rounded-md p-1 text-(--text-muted) hover:bg-(--sidebar-hover) hover:text-(--text-primary)" onClick={clearMergeSelection} aria-label="Clear tab selection">
            <X size={14} />
          </button>
        </div>, document.body,
      ) : null}

      {/* The active Session's actions, put here by its header (header.tsx). */}
      {isPhoneViewport && !electronPlatform && (
        <div
          ref={setSessionActionsSlot}
          className="peer flex shrink-0 items-stretch"
          data-testid="phone-session-actions"
        />
      )}

      {/* "+" button. On a phone it yields its width to the Session's actions;
          the tab list offers New Tab there. */}
      <ShortcutTooltip id="new-tab" label={t('shortcut.newTab')}>
        <button
          className={cn(
            'shrink-0 flex items-center justify-center w-7 h-9 text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--sidebar-hover) transition-colors',
            PHONE_TOUCH_TARGET,
            'peer-[:not(:empty)]:hidden!',
            isWindowsElectron && 'electron-no-drag h-[39px]',
            isLinuxElectron && 'electron-no-drag h-[39px]',
            isMacElectron && 'electron-no-drag h-10',
            isCreateTabDragOver && 'bg-(--accent)/14 text-(--accent) shadow-[inset_0_-2px_0_var(--accent)]'
          )}
          onClick={handleAddTab}
          {...telemetryClickAttributes('tab.new', 'tab_bar')}
          onDragOver={handleCreateTabDragOver}
          onDragLeave={handleCreateTabDragLeave}
          onDrop={handleCreateTabDrop}
          aria-label={t('chat.newTab')}
          data-testid="tab-bar-add"
        >
          <Plus size={16} />
        </button>
      </ShortcutTooltip>

      {/* Spacer — keep this area draggable for frameless Electron windows.
          It is also the end-drop target, letting the scroll content stay tight
          so the "+" button sits directly beside the last tab.
          It claims no width on a phone: it and the tab list control are both
          flex-1, so leaving it there would split the ~204px the control was
          given in two and cut the tab name to about six characters — against a
          spacer a browser on a phone can neither drag a window by nor drop onto.
          An Electron window keeps it at every width, narrow ones included, since
          a frameless titlebar with no drag region is a window that cannot be
          moved. */}
      <div
        className={cn(
          'electron-drag transition-colors',
          isPhoneViewport && !electronPlatform ? 'w-0 shrink-0' : 'flex-1',
          // A flex-1 item has a zero flex basis, so a crowded intrinsic-width tab
          // strip can otherwise consume every remaining pixel. The project header
          // above the sidebar is the window's drag lane; with the sidebar
          // collapsed it is gone, so keep a native hit target here.
          electronPlatform && sidebarCollapsed && 'min-w-4',
          (isCreateTabDragOver || isEndZoneDragOver) && 'bg-(--accent)/10',
        )}
        onDragOver={handleEndZoneDragOver}
        onDragLeave={handleEndZoneDragLeave}
        onDrop={handleEndZoneDrop}
        data-testid="tab-bar-new-tab-drop-zone"
      />

      {!isPhoneViewport ? <GitDesktopDeliveryControl /> : null}

      {/* One stable Git entry point on phone; desktop keeps the panel affordance. */}
      {isPhoneViewport ? (
        <GitPhonePanelToggle open={gitPanelOpen} onToggle={handlePhoneGitToggle} />
      ) : (
        <button
        className={cn(
          'electron-no-drag shrink-0 flex items-center justify-center w-7 h-9 transition-colors',
          PHONE_TOUCH_TARGET,
          'text-(--text-secondary) hover:text-(--text-primary) hover:bg-(--sidebar-hover)',
          'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-(--accent)',
          isWindowsElectron && 'h-[39px]',
          isLinuxElectron && 'h-[39px]',
          isMacElectron && 'electron-no-drag h-10',
          gitPanelOpen
            ? 'bg-(--accent)/14 text-(--accent) shadow-[inset_0_-2px_0_var(--accent)]'
            : 'bg-[color-mix(in_srgb,var(--chat-header-bg)_78%,var(--sidebar-hover))]'
        )}
        onClick={toggleGitPanel}
        {...telemetryClickAttributes('right_panel.toggle', 'tab_bar')}
        aria-label={gitPanelOpen ? t('chat.closeGitPanel') : t('chat.openGitPanel')}
        aria-pressed={gitPanelOpen}
        title={gitPanelOpen ? t('chat.closeGitPanel') : t('chat.openGitPanel')}
        data-testid="tab-bar-git-toggle"
      >
        {gitPanelOpen ? <PanelRightClose size={18} /> : <PanelRightOpen size={18} />}
        </button>
      )}

      {isLinuxElectron && !gitPanelOpen && !masterPanelOpen ? <ElectronWindowControls /> : null}

      {/* Tab context menu */}
      {contextMenu && (() => {
        const tabIdx = tabs.findIndex(t => t.id === contextMenu.tabId);
        return (
          <TabContextMenu
            position={contextMenu.position}
            hasTabsToLeft={tabIdx > 0}
            hasTabsToRight={tabIdx >= 0 && tabIdx < tabs.length - 1}
            hasOtherTabs={tabs.length > 1}
            onClose={handleContextMenuClose}
            onCloseTab={() => handleTabClose(contextMenu.tabId)}
            onCloseOtherTabs={handleCloseOtherTabs}
            onCloseTabsToLeft={handleCloseTabsToLeft}
            onCloseTabsToRight={handleCloseTabsToRight}
            onCloseAllTabs={handleCloseAllTabs}
          />
        );
      })()}
    </div>
  );
});
