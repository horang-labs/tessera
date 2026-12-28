'use client';

import { useEffect, useRef, useCallback, useMemo } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, SyntheticEvent, RefObject } from 'react';
import { createPortal } from 'react-dom';
import { Archive, ArchiveRestore, CircleStop, History, Pencil, RefreshCw, RotateCcw, Trash2, ExternalLink, Sparkles } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useI18n } from '@/lib/i18n';
import { SIDEBAR_STATUS_GROUP_CONFIG, SIDEBAR_STATUS_GROUP_ORDER } from '@/types/task';
import type { Collection } from '@/types/collection';
import { useCloseOnEscape } from '@/hooks/use-close-on-escape';
import { useMenuNavigation } from '@/hooks/use-menu-navigation';
import { CollectionMoveSubmenu } from './collection-move-submenu';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';

export interface TaskContextMenuProps {
  anchorRect: DOMRect;
  triggerRef?: RefObject<HTMLElement | null>;
  currentStatus?: string;
  allowChatStatus?: boolean;
  isArchived: boolean;
  isRunning?: boolean;
  collections?: Collection[];
  currentCollectionId?: string | null;
  onStatusChange?: (status: string) => void;
  onMoveToCollection?: (collectionId: string | null) => void;
  onArchive?: () => void;
  onUnarchive?: () => void;
  onRename: () => void;
  onDelete: () => void;
  onOpenInNewTab?: () => void;
  onGenerateTitle?: () => void;
  onStopProcess?: () => void;
  onRestartProcess?: () => void;
  /** Runs the project's preparation script again on this task's worktree. */
  onRunPreparation?: () => void;
  /** Offered where the header has no room for its own goal-history button. */
  onShowGoalHistory?: () => void;
  onClose: () => void;
}

const MENU_WIDTH = 200;
const ITEM_HEIGHT = 32;
const PADDING = 6;

export function TaskContextMenu({
  anchorRect,
  triggerRef,
  currentStatus,
  allowChatStatus = false,
  isArchived,
  isRunning,
  collections = [],
  currentCollectionId = null,
  onStatusChange,
  onMoveToCollection,
  onArchive,
  onUnarchive,
  onRename,
  onDelete,
  onOpenInNewTab,
  onGenerateTitle,
  onStopProcess,
  onRestartProcess,
  onRunPreparation,
  onShowGoalHistory,
  onClose,
}: TaskContextMenuProps) {
  const { t } = useI18n();
  const menuRef = useRef<HTMLDivElement>(null);
  const hasArchiveAction = isArchived ? Boolean(onUnarchive) : Boolean(onArchive);

  useCloseOnEscape(onClose, { capture: true });

  const menuPos = useMemo(() => {
    if (typeof window === 'undefined') {
      return null;
    }

    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const statusCount = currentStatus && onStatusChange
      ? SIDEBAR_STATUS_GROUP_ORDER.filter((s) => (allowChatStatus || s !== 'chat') && s !== currentStatus).length
      : 0;
    const optionalItems = (isRunning && onStopProcess ? 1 : 0)
      + (isRunning && onRestartProcess ? 1 : 0)
      + (onMoveToCollection ? 1 : 0)
      + (onGenerateTitle ? 1 : 0)
      + (onOpenInNewTab ? 1 : 0)
      + (onShowGoalHistory ? 1 : 0);
    const statusSectionHeight = statusCount > 0 ? 20 + statusCount * ITEM_HEIGHT + 8 : 0;
    const stopProcessDividerHeight = isRunning && (onStopProcess || onRestartProcess) ? 8 : 0;
    const upperActionDividerHeight = onGenerateTitle || onMoveToCollection ? 8 : 0;
    const deleteDividerHeight = 8;
    const archiveItemCount = hasArchiveAction ? 1 : 0;
    const menuHeight = statusSectionHeight
      + ITEM_HEIGHT * (2 + archiveItemCount + optionalItems)
      + PADDING * 2
      + stopProcessDividerHeight
      + upperActionDividerHeight
      + deleteDividerHeight;

    let top = anchorRect.bottom + 4;
    let left = anchorRect.left;

    if (top + menuHeight > vh - 8) {
      top = anchorRect.top - menuHeight - 4;
    }
    if (left + MENU_WIDTH > vw - 8) {
      left = vw - MENU_WIDTH - 8;
    }
    if (left < 8) left = 8;

    return { top, left };
  }, [
    anchorRect,
    allowChatStatus,
    currentStatus,
    isRunning,
    onGenerateTitle,
    onMoveToCollection,
    onOpenInNewTab,
    onShowGoalHistory,
    onStatusChange,
    onStopProcess,
    onRestartProcess,
    hasArchiveAction,
  ]);

  useEffect(function handleOutsideClick() {
    function onPointerDown(e: PointerEvent) {
      const target = e.target as Node;
      if (!menuRef.current?.contains(target) && !triggerRef?.current?.contains(target)) {
        onClose();
      }
    }
    // Terminal touch handlers can suppress compatibility mouse events.
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [onClose, triggerRef]);

  useEffect(function focusFirstItem() {
    const firstItem = menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]');
    firstItem?.focus();
  }, []);

  const menuItemClass = cn(
    'w-full flex items-center gap-2 px-3 h-8 text-[12px] text-left rounded-md',
    'text-(--sidebar-text-active) transition-colors',
    'hover:bg-(--sidebar-hover) focus:bg-(--sidebar-hover) focus:outline-none',
    'cursor-default'
  );

  const destructiveItemClass = cn(
    'w-full flex items-center gap-2 px-3 h-8 text-[12px] text-left rounded-md',
    'text-(--error) transition-colors',
    'hover:bg-[color-mix(in_srgb,var(--error)_10%,transparent)]',
    'focus:bg-[color-mix(in_srgb,var(--error)_10%,transparent)] focus:outline-none',
    'cursor-default'
  );

  const navigateMenu = useMenuNavigation(menuRef);

  // The menu renders through a portal, so DOM-wise it sits on document.body —
  // but React still bubbles its events up the JSX tree, which lands on the card
  // that owns the menu. Without this, clicking Stop Process or Delete also fires
  // the card's onClick and opens Peek. Isolate every interaction event here.
  const stopEventPropagation = useCallback((e: SyntheticEvent) => {
    e.stopPropagation();
  }, []);

  const handleMenuKeyDown = useCallback((e: ReactKeyboardEvent<HTMLElement>) => {
    e.stopPropagation();
    navigateMenu(e);
  }, [navigateMenu]);

  const handleStatusChange = useCallback((status: string) => {
    onClose();
    onStatusChange?.(status);
  }, [onClose, onStatusChange]);

  const handleArchiveToggle = useCallback(() => {
    if (isArchived) {
      onUnarchive?.();
    } else {
      onArchive?.();
    }
    onClose();
  }, [isArchived, onArchive, onClose, onUnarchive]);

  const handleRename = useCallback(() => {
    onRename();
    onClose();
  }, [onClose, onRename]);

  const handleRunPreparation = useCallback(() => {
    onRunPreparation?.();
    onClose();
  }, [onClose, onRunPreparation]);

  const handleShowGoalHistory = useCallback(() => {
    onShowGoalHistory?.();
    onClose();
  }, [onClose, onShowGoalHistory]);

  const handleDelete = useCallback(() => {
    onDelete();
    onClose();
  }, [onClose, onDelete]);

  const handleOpenInNewTab = useCallback(() => {
    onOpenInNewTab?.();
    onClose();
  }, [onClose, onOpenInNewTab]);

  const handleGenerateTitle = useCallback(() => {
    onGenerateTitle?.();
    onClose();
  }, [onClose, onGenerateTitle]);

  const handleMoveToCollection = useCallback((collectionId: string | null) => {
    onMoveToCollection?.(collectionId);
    onClose();
  }, [onClose, onMoveToCollection]);

  const handleStopProcess = useCallback(() => {
    onStopProcess?.();
    onClose();
  }, [onClose, onStopProcess]);

  const handleRestartProcess = useCallback(() => {
    onRestartProcess?.();
    onClose();
  }, [onClose, onRestartProcess]);

  if (typeof document === 'undefined' || !menuPos) return null;

  const otherStatuses = currentStatus && onStatusChange
    ? SIDEBAR_STATUS_GROUP_ORDER.filter((s) => (allowChatStatus || s !== 'chat') && s !== currentStatus)
    : [];

  return createPortal(
    <div
      data-telemetry-ignore="event_boundary"
      ref={menuRef}
      role="menu"
      aria-label="Task options"
      className={cn(
        'fixed z-[9999] min-w-[200px] rounded-lg p-1.5',
        'bg-(--sidebar-bg) border border-(--divider)',
        'shadow-[0_8px_32px_rgba(0,0,0,0.24),0_2px_8px_rgba(0,0,0,0.16)]',
      )}
      style={{ top: menuPos.top, left: menuPos.left, width: MENU_WIDTH }}
      onKeyDown={handleMenuKeyDown}
      onClick={stopEventPropagation}
      onDoubleClick={stopEventPropagation}
      onMouseDown={stopEventPropagation}
      onContextMenu={stopEventPropagation}
      data-testid="task-context-menu"
    >
      {isRunning && (onStopProcess || onRestartProcess) && (
        <>
          {onStopProcess && (
            <button
              role="menuitem"
              className={cn(menuItemClass, 'text-(--error)')}
              onClick={handleStopProcess}
              {...telemetryClickAttributes('task.stop', 'task_menu')}
              data-testid="ctx-stop-process"
            >
              <CircleStop className="w-3.5 h-3.5 shrink-0" />
              <span>Stop Process</span>
            </button>
          )}
          {onRestartProcess && (
            <button
              role="menuitem"
              className={menuItemClass}
              onClick={handleRestartProcess}
              {...telemetryClickAttributes('task.restart', 'task_menu')}
              data-testid="ctx-restart-process"
            >
              <RotateCcw className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
              <span>{t('status.restartSession')}</span>
            </button>
          )}
          <div className="my-1 h-px bg-(--divider) opacity-40" />
        </>
      )}

      {otherStatuses.length > 0 && (
        <>
          <div className="px-2 pt-1 pb-0.5">
            <span className="text-[10px] font-semibold uppercase tracking-wider text-(--text-muted) opacity-60">
              {t('task.contextMenu.setStatus' as Parameters<typeof t>[0])}
            </span>
          </div>
          {otherStatuses.map((status) => {
            const config = SIDEBAR_STATUS_GROUP_CONFIG[status];
            const labelKey = config.label as Parameters<typeof t>[0];
            return (
              <button
                key={status}
                role="menuitem"
                className={menuItemClass}
                onClick={() => handleStatusChange(status)}
                {...telemetryClickAttributes('task.status.change', 'task_menu')}
                data-testid={`ctx-status-${status}`}
              >
                <span
                  className="w-2 h-2 rounded-full shrink-0"
                  style={{ background: config.color }}
                />
                <span>{t(labelKey)}</span>
              </button>
            );
          })}

          <div className="my-1 h-px bg-(--divider) opacity-40" />
        </>
      )}

      {onGenerateTitle && (
        <button
          role="menuitem"
          className={menuItemClass}
          onClick={handleGenerateTitle}
          {...telemetryClickAttributes('task.generate_title', 'task_menu')}
          data-testid="ctx-generate-title"
        >
          <Sparkles className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
          <span>{t('task.contextMenu.generateTitle' as Parameters<typeof t>[0])}</span>
        </button>
      )}

      {onRunPreparation && (
        <button
          role="menuitem"
          className={menuItemClass}
          onClick={handleRunPreparation}
          {...telemetryClickAttributes('task.run_preparation', 'task_menu')}
          data-testid="ctx-run-preparation"
        >
          <RefreshCw className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
          <span>{t('task.preparation.runNow')}</span>
        </button>
      )}

      {onMoveToCollection && (
        <CollectionMoveSubmenu
          collections={collections}
          currentCollectionId={currentCollectionId}
          onMoveToCollection={handleMoveToCollection}
          triggerClassName={menuItemClass}
          itemClassName={menuItemClass}
        />
      )}

      {(onGenerateTitle || onMoveToCollection) && (
        <div className="my-1 h-px bg-(--divider) opacity-40" />
      )}

      {hasArchiveAction && (
        <button
          role="menuitem"
          className={menuItemClass}
          onClick={handleArchiveToggle}
          {...telemetryClickAttributes('task.archive_toggle', 'task_menu')}
          data-testid="ctx-archive"
        >
          {isArchived ? (
            <>
              <ArchiveRestore className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
              <span>{t('task.contextMenu.unarchive' as Parameters<typeof t>[0])}</span>
            </>
          ) : (
            <>
              <Archive className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
              <span>{t('task.contextMenu.archive' as Parameters<typeof t>[0])}</span>
            </>
          )}
        </button>
      )}

      <button
        role="menuitem"
        className={menuItemClass}
        onClick={handleRename}
        {...telemetryClickAttributes('task.rename', 'task_menu')}
        data-testid="ctx-rename"
      >
        <Pencil className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
        <span>{t('task.contextMenu.rename' as Parameters<typeof t>[0])}</span>
      </button>

      {onShowGoalHistory && (
        <button
          role="menuitem"
          className={menuItemClass}
          onClick={handleShowGoalHistory}
          {...telemetryClickAttributes('task.goal_history', 'task_menu')}
          data-testid="ctx-goal-history"
        >
          <History className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
          <span>{t('terminalGoal.history.open')}</span>
        </button>
      )}

      {onOpenInNewTab && (
        <button
          role="menuitem"
          className={menuItemClass}
          onClick={handleOpenInNewTab}
          {...telemetryClickAttributes('task.open_new_tab', 'task_menu')}
          data-testid="ctx-open-new-tab"
        >
          <ExternalLink className="w-3.5 h-3.5 shrink-0 text-(--text-muted)" />
          <span>{t('task.contextMenu.openInNewTab' as Parameters<typeof t>[0])}</span>
        </button>
      )}

      <div className="my-1 h-px bg-(--divider) opacity-40" />

      <button
        role="menuitem"
        className={destructiveItemClass}
        onClick={handleDelete}
        {...telemetryClickAttributes('task.delete', 'task_menu')}
        data-testid="ctx-delete"
      >
        <Trash2 className="w-3.5 h-3.5 shrink-0" />
        <span>{t('task.contextMenu.delete' as Parameters<typeof t>[0])}</span>
      </button>
    </div>,
    document.body
  );
}
