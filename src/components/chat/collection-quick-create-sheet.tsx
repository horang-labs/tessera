'use client';

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { FolderGit2, MessageSquare, X as XIcon } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import { Select } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import { useSessionCrud } from '@/hooks/use-session-crud';
import { useWorktreeBaseRefs } from '@/hooks/use-worktree-base-refs';
import { useWorktreeSession } from '@/hooks/use-worktree-session';
import { WorktreeStartFromControl } from '@/components/task/worktree-start-from-control';
import {
  buildManagedWorktreePreviewPath,
  buildManagedWorktreeSlug,
  isManagedWorktreeSlugInputAllowed,
  normalizeManagedWorktreeBranchPrefix,
  normalizeManagedWorktreeSlug,
} from '@/lib/worktrees/naming';
import { useSettingsStore } from '@/stores/settings-store';
import type { Collection } from '@/types/collection';
import type { NewSessionDefaultKind } from '@/lib/settings/types';
import type { WorkflowStatus } from '@/types/task-entity';
import {
  CliProviderChipSelector,
  CliProviderRefreshButton,
} from './cli-provider-chip-selector';
import { SessionLocationSelector, useSessionLocation } from '@/components/session/session-location-selector';
import { useTaskStore } from '@/stores/task-store';
import { ExecutionModeSelector } from '@/components/session/execution-mode-selector';
import { getProviderExecutionCapabilities } from '@/lib/session/agent-execution-mode';
import { stepAsidePhoneSidebar } from '@/lib/viewport/phone-overlay-step-aside';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import {
  ANCHORED_VIEWPORT_MARGIN,
  resolveAnchoredAlignedLeft,
  resolveAnchoredSideLeft,
} from '@/lib/ui/anchored-viewport';

type QuickCreateMode = 'chat' | 'task';
type QuickCreatePlacement = 'side' | 'top';
type TaskTelemetrySource = 'kanban' | 'list' | 'new_session';

interface CollectionQuickCreateSheetProps {
  collection: Collection | null;
  collections?: Collection[];
  projectDir: string;
  projectId: string;
  /** Omit to follow the user's `defaultNewSessionKind` setting. */
  initialMode?: QuickCreateMode;
  availableModes?: QuickCreateMode[];
  workflowStatus?: WorkflowStatus;
  allowCollectionSelection?: boolean;
  className?: string;
  scopeId?: string;
  onClose: () => void;
  allowedModes?: Array<'chat' | 'task'>;
  boundaryRef?: RefObject<HTMLElement | null>;
  anchorRef?: RefObject<HTMLElement | null>;
  anchorPlacement?: QuickCreatePlacement;
  continuationSourceTitle?: string;
  onSessionCreated?: (sessionId: string) => void | Promise<void>;
}

const ANCHORED_SHEET_WIDTH = 272;
const ANCHORED_SHEET_GAP = 8;

interface CollectionQuickCreateModeShortcutInput {
  key: string;
  repeat: boolean;
  targetTagName: string;
  targetType: string;
  targetName: string;
  executionModeInputName: string;
}

export function shouldSubmitCollectionQuickCreateFromModeShortcut({
  key,
  repeat,
  targetTagName,
  targetType,
  targetName,
  executionModeInputName,
}: CollectionQuickCreateModeShortcutInput): boolean {
  return (
    key === ' '
    && !repeat
    && targetTagName === 'INPUT'
    && targetType === 'radio'
    && targetName === executionModeInputName
  );
}

/**
 * Which entry the sheet opens on. Callers that derive the kind from their own
 * context (a Kanban column) pass `initialMode` and keep winning; everyone else
 * follows the user's `defaultNewSessionKind` setting. A task default still
 * degrades to chat in a sheet that cannot create tasks.
 */
export function resolveQuickCreateInitialMode({
  initialMode,
  defaultNewSessionKind,
  availableModes,
  allowedModes,
}: {
  initialMode: QuickCreateMode | undefined;
  defaultNewSessionKind: NewSessionDefaultKind;
  availableModes: QuickCreateMode[];
  allowedModes: Array<'chat' | 'task'>;
}): QuickCreateMode {
  const requested = initialMode ?? defaultNewSessionKind;
  if (requested !== 'task') return 'chat';
  return availableModes.includes('task') && allowedModes.includes('task') ? 'task' : 'chat';
}

export function CollectionQuickCreateSheet({
  collection,
  collections = [],
  projectDir,
  projectId,
  initialMode,
  availableModes = ['chat', 'task'],
  workflowStatus,
  allowCollectionSelection = false,
  className,
  scopeId,
  onClose,
  allowedModes = ['chat', 'task'],
  boundaryRef,
  anchorRef,
  anchorPlacement = 'side',
  continuationSourceTitle,
  onSessionCreated,
}: CollectionQuickCreateSheetProps) {
  const { t } = useI18n();
  const { createSession } = useSessionCrud();
  const { createWorktreeSession } = useWorktreeSession();
  const branchPrefix = useSettingsStore((state) => state.settings.gitConfig.branchPrefix);
  const pathTemplate = useSettingsStore((state) => state.settings.managedWorktreePathTemplate);
  const defaultExecutionMode = useSettingsStore((state) => state.settings.agentExecutionMode);
  const defaultNewSessionKind = useSettingsStore((state) => state.settings.defaultNewSessionKind);
  const defaultCliProvider = useSettingsStore((state) => state.settings.defaultCliProvider);
  const resolvedInitialMode = resolveQuickCreateInitialMode({
    initialMode,
    defaultNewSessionKind,
    availableModes,
    allowedModes,
  });
  const [selectedProvider, setSelectedProvider] = useState('');
  const [executionMode, setExecutionModeState] = useState(defaultExecutionMode);
  const executionModeTouchedRef = useRef(false);
  const [isTaskExpanded, setIsTaskExpanded] = useState(resolvedInitialMode === 'task');
  const [taskTitle, setTaskTitle] = useState('');
  const [branchSlug, setBranchSlug] = useState(() => buildManagedWorktreeSlug());
  const [branchSlugEdited, setBranchSlugEdited] = useState(false);
  const [submittingMode, setSubmittingMode] = useState<'chat' | 'task' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawSelectedCollectionId, setSelectedCollectionId] = useState<string | null>(collection?.id ?? null);
  const containerRef = useRef<HTMLDivElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);
  const useAnchoredPortal = Boolean(anchorRef);
  const [anchoredPosition, setAnchoredPosition] = useState<{ left: number; top: number } | null>(null);
  const hasChatMode = availableModes.includes('chat');
  const hasTaskMode = availableModes.includes('task');
  const canCreateChat = hasChatMode && allowedModes.includes('chat');
  const canCreateTask = hasTaskMode && allowedModes.includes('task');
  const canSelectCollection = allowCollectionSelection;
  const resolvedScopeId = scopeId ?? collection?.id ?? 'uncategorized';
  const executionModeInputName = `collection-execution-mode-${resolvedScopeId}`;
  const isContinuation = Boolean(continuationSourceTitle);
  const location = useSessionLocation(projectId, projectDir);
  const selectedWorktree = isContinuation ? null : location.selectedWorktree;
  const canSubmitLocation = isContinuation || location.canSubmit;
  const taskTelemetrySource = resolveTaskTelemetrySource(scopeId);
  const isSelectedExecutionModeSupported = getProviderExecutionCapabilities(
    selectedProvider,
  )[executionMode];

  useEffect(() => {
    if (!executionModeTouchedRef.current) setExecutionModeState(defaultExecutionMode);
  }, [defaultExecutionMode]);

  const setExecutionMode = useCallback((nextMode: typeof executionMode) => {
    executionModeTouchedRef.current = true;
    setExecutionModeState(nextMode);
  }, []);

  const selectedCollection = useMemo(() => {
    if (!canSelectCollection) return collection;
    if (rawSelectedCollectionId === null) return null;
    return collections.find((item) => item.id === rawSelectedCollectionId) ?? null;
  }, [canSelectCollection, collection, collections, rawSelectedCollectionId]);

  useEffect(() => {
    if (!canSelectCollection) {
      setSelectedCollectionId(collection?.id ?? null);
    }
  }, [canSelectCollection, collection?.id]);

  useEffect(() => {
    if (!canCreateTask || resolvedInitialMode !== 'task') return;
    requestAnimationFrame(() => titleInputRef.current?.focus());
  }, [canCreateTask, resolvedInitialMode]);

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node;
      const sheetElement = containerRef.current;
      if (sheetElement?.contains(target)) return;
      const anchorElement = anchorRef?.current;
      if (anchorElement?.contains(target)) return;
      const boundaryElement = boundaryRef?.current;
      if (boundaryElement?.contains(target)) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    // Dismiss from the physical interaction boundary, not the compatibility
    // mouse event. The pointerdown that opened this sheet necessarily happened
    // before the click mounted it, while Android Chrome may emit a delayed
    // compatibility mousedown afterwards and retarget it to document.body.
    // Listening to that tail made the sheet open and immediately disappear.
    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [anchorRef, boundaryRef, onClose]);

  const updateAnchoredPosition = useCallback(() => {
    const anchorElement = anchorRef?.current;
    if (!anchorElement) return;
    const rect = anchorElement.getBoundingClientRect();
    const sheetWidth = containerRef.current?.offsetWidth ?? ANCHORED_SHEET_WIDTH;
    const sheetHeight = containerRef.current?.offsetHeight ?? 360;
    const viewportWidth = window.innerWidth;
    const viewportHeight = window.innerHeight;

    let left: number;
    let top: number;

    if (anchorPlacement === 'top') {
      const maxTop = Math.max(ANCHORED_VIEWPORT_MARGIN, viewportHeight - sheetHeight - ANCHORED_VIEWPORT_MARGIN);
      left = resolveAnchoredAlignedLeft({
        anchorRight: rect.right,
        elementWidth: sheetWidth,
        viewportWidth,
      });
      top = rect.top - sheetHeight - ANCHORED_SHEET_GAP;
      if (top < ANCHORED_VIEWPORT_MARGIN) {
        top = Math.min(rect.bottom + ANCHORED_SHEET_GAP, maxTop);
      }
    } else {
      left = resolveAnchoredSideLeft({
        anchorLeft: rect.left,
        anchorRight: rect.right,
        elementWidth: sheetWidth,
        viewportWidth,
        gap: ANCHORED_SHEET_GAP,
      });

      top = rect.top;
      if (top + sheetHeight > viewportHeight - ANCHORED_VIEWPORT_MARGIN) {
        top = Math.max(ANCHORED_VIEWPORT_MARGIN, viewportHeight - sheetHeight - ANCHORED_VIEWPORT_MARGIN);
      }
      if (top < ANCHORED_VIEWPORT_MARGIN) top = ANCHORED_VIEWPORT_MARGIN;
    }

    setAnchoredPosition((current) => current?.left === left && current.top === top ? current : { left, top });
  }, [anchorPlacement, anchorRef]);

  useLayoutEffect(() => {
    if (!useAnchoredPortal) return;
    updateAnchoredPosition();
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(updateAnchoredPosition);
    observer.observe(element);
    return () => observer.disconnect();
  }, [useAnchoredPortal, updateAnchoredPosition, isTaskExpanded, canSelectCollection]);

  useEffect(() => {
    if (!useAnchoredPortal) return;
    const handle = () => updateAnchoredPosition();
    window.addEventListener('resize', handle);
    window.addEventListener('scroll', handle, true);
    return () => {
      window.removeEventListener('resize', handle);
      window.removeEventListener('scroll', handle, true);
    };
  }, [useAnchoredPortal, updateAnchoredPosition]);

  const normalizedBranchPrefix = useMemo(
    () => normalizeManagedWorktreeBranchPrefix(branchPrefix),
    [branchPrefix]
  );
  const worktreePathPreview = useMemo(
    () => buildManagedWorktreePreviewPath(projectDir, branchPrefix, branchSlug, pathTemplate),
    [branchPrefix, branchSlug, pathTemplate, projectDir]
  );
  const {
    refs: baseRefs,
    selectedBaseRef,
    setSelectedBaseRef,
    creationMode: worktreeCreationMode,
    setCreationMode: setWorktreeCreationMode,
    worktreeSourceForCreate,
    isLoading: isLoadingBaseRefs,
    error: baseRefError,
  } = useWorktreeBaseRefs(canCreateTask ? projectDir : null);

  const handleCreateChat = useCallback(async () => {
    if (!canSubmitLocation) return;
    setError(null);
    if (!selectedProvider) {
      setError(t('errors.providerRequired'));
      return;
    }
    if (!isSelectedExecutionModeSupported) {
      setError(t('settings.executionMode.unsupported'));
      return;
    }
    setSubmittingMode('chat');
    try {
      const sessionId = await createSession({
        workDir: selectedWorktree?.workDir ?? projectDir,
        parentProjectId: projectId,
        taskId: selectedWorktree?.id,
        worktreeBranch: selectedWorktree?.worktreeBranch,
        providerId: selectedProvider,
        collectionId: selectedWorktree ? selectedWorktree.collectionId : selectedCollection?.id,
        executionMode,
      });
      if (!sessionId) return;

      if (selectedWorktree) await useTaskStore.getState().loadTasks(projectId, { setCurrent: false });
      await onSessionCreated?.(sessionId);
      onClose();
      // #258: creating is a stronger statement of intent than selecting —
      // nobody creates a session in order to keep browsing the list, and on a
      // phone the sidebar covers the session that was just made (three taps to
      // reach it was the worst case in the QA report). Last, after the sheet
      // has closed by its own path: `left-panel.tsx` renders this whole subtree
      // behind `!collapsed`, so collapsing mid-await would unmount the sheet
      // from under the rest of this function and take the error surface with
      // it. Above the Phone viewport step this is a no-op, which is also what
      // makes it harmless on the other surfaces that mount this sheet — the
      // composer, the message list, the board — where the sidebar is not what
      // the user is looking at.
      stepAsidePhoneSidebar();
    } finally {
      setSubmittingMode(null);
    }
  }, [canSubmitLocation, selectedWorktree, createSession, executionMode, isSelectedExecutionModeSupported, onClose, onSessionCreated, projectDir, projectId, selectedCollection?.id, selectedProvider, t]);

  const handleCreateTask = useCallback(async () => {
    setError(null);
    if (!selectedProvider) {
      setError(t('errors.providerRequired'));
      return;
    }
    if (!isSelectedExecutionModeSupported) {
      setError(t('settings.executionMode.unsupported'));
      return;
    }
    const trimmedTaskTitle = taskTitle.trim();
    if (!worktreeSourceForCreate) {
      setError(t('task.creation.errorCheckoutBranchRequired'));
      return;
    }

    let normalizedBranchSlug: string | undefined;
    if (worktreeSourceForCreate.mode === 'branch-off') {
      const rawBranchSlug = branchSlug.trim();
      if (!isManagedWorktreeSlugInputAllowed(rawBranchSlug)) {
        setError(t('task.creation.errorInvalidBranchSlug'));
        return;
      }
      normalizedBranchSlug = normalizeManagedWorktreeSlug(rawBranchSlug);
      if (!normalizedBranchSlug) {
        setError(t('task.creation.errorEmptyBranchSlug'));
        return;
      }
    }
    setSubmittingMode('task');
    let shouldClose = false;
    let createdSessionId: string | null = null;
    try {
      const result = await createWorktreeSession({
        projectDir,
        parentProjectId: projectId,
        providerId: selectedProvider,
        executionMode,
        taskTitle: trimmedTaskTitle || t('task.creation.title'),
        hasCustomTitle: trimmedTaskTitle.length > 0,
        worktreeSource: worktreeSourceForCreate,
        ...(worktreeSourceForCreate.mode === 'branch-off' && {
          branchSlug: normalizedBranchSlug,
          allowBranchSlugSuffix: !branchSlugEdited,
        }),
        suppressErrorToast: true,
        collectionId: selectedCollection?.id ?? undefined,
        workflowStatus,
        source: taskTelemetrySource,
      });
      if (!result.ok) {
        setError(
          result.code === 'name_unavailable'
            ? t('task.creation.errorBranchSlugTaken')
            : result.error ?? t('errors.unknownError')
        );
        return;
      }
      if (result.sessionId) {
        createdSessionId = result.sessionId;
        await onSessionCreated?.(result.sessionId);
      }
      shouldClose = true;
    } finally {
      setSubmittingMode(null);
    }
    if (shouldClose) {
      onClose();
      // #258, same rule as the chat path above, and last for the same reason.
      if (createdSessionId) stepAsidePhoneSidebar();
    }
  }, [
    createWorktreeSession,
    executionMode,
    isSelectedExecutionModeSupported,
    onClose,
    onSessionCreated,
    branchSlug,
    branchSlugEdited,
    projectDir,
    projectId,
    selectedCollection?.id,
    selectedProvider,
    t,
    taskTitle,
    taskTelemetrySource,
    workflowStatus,
    worktreeSourceForCreate,
  ]);

  const handleSheetKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const target = event.target;
    if (!(target instanceof HTMLInputElement)) return;
    if (!shouldSubmitCollectionQuickCreateFromModeShortcut({
      key: event.key,
      repeat: event.repeat,
      targetTagName: target.tagName,
      targetType: target.type,
      targetName: target.name,
      executionModeInputName,
    })) return;

    event.preventDefault();
    event.stopPropagation();
    if (submittingMode !== null) return;
    if (isTaskExpanded) {
      void handleCreateTask();
      return;
    }
    void handleCreateChat();
  }, [executionModeInputName, handleCreateChat, handleCreateTask, isTaskExpanded, submittingMode]);

  // A sheet that can only create one kind needs no choice first, so its header —
  // the part next to the control that opened it — carries the submit as well.
  // The footer button sits a full sheet height away from the pointer.
  const headerSubmitMode = isContinuation || canCreateChat === canCreateTask
    ? null
    : canCreateTask ? 'task' : 'chat';
  const canHeaderSubmit = submittingMode === null
    && Boolean(selectedProvider)
    && isSelectedExecutionModeSupported
    && (headerSubmitMode === 'task' ? Boolean(worktreeSourceForCreate) : canSubmitLocation);

  const sheetContainerClassName = useAnchoredPortal
    ? cn(
        // 17rem is a desktop width beside a sidebar, and it is `rem`, so at the
        // smallest font scale it resolves to 221px — a sheet that leaves 115px of a
        // 360px screen unused and wraps its own labels to pay for it (#262). Below
        // the Phone viewport step the sheet takes the width the screen has; from
        // `sm` up nothing changes. `updateAnchoredPosition` reads the rendered
        // width, so the clamp follows on its own.
        'fixed z-[10001] w-[calc(100vw-1.5rem)] sm:w-[17rem] max-w-[calc(100vw-1.5rem)] max-h-[calc(100dvh-1.5rem)] overflow-y-auto rounded-xl',
        'border border-[color-mix(in_srgb,var(--accent)_38%,var(--divider))]',
        'bg-[color-mix(in_srgb,var(--input-bg)_80%,var(--accent)_20%)]',
        'shadow-[0_24px_60px_rgba(0,0,0,0.46),0_0_0_1px_color-mix(in_srgb,var(--accent)_24%,transparent),0_0_34px_color-mix(in_srgb,var(--accent)_10%,transparent)] backdrop-blur-xl',
        className,
      )
    : cn(
        'absolute right-2 top-10 z-40 w-[min(17rem,calc(100vw-1.5rem))] max-h-[calc(100dvh-4rem)] overflow-y-auto rounded-xl',
        'border border-[color-mix(in_srgb,var(--accent)_38%,var(--divider))]',
        'bg-[color-mix(in_srgb,var(--input-bg)_80%,var(--accent)_20%)]',
        'shadow-[0_24px_60px_rgba(0,0,0,0.46),0_0_0_1px_color-mix(in_srgb,var(--accent)_24%,transparent),0_0_34px_color-mix(in_srgb,var(--accent)_10%,transparent)] backdrop-blur-xl',
        className,
      );

  const sheetStyle = useAnchoredPortal && anchoredPosition
    ? { left: anchoredPosition.left, top: anchoredPosition.top }
    : useAnchoredPortal
      ? { visibility: 'hidden' as const, left: -9999, top: -9999 }
      : undefined;

  const sheetMarkup = (
    <div
      data-telemetry-ignore="event_boundary"
      ref={containerRef}
      className={sheetContainerClassName}
      style={sheetStyle}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={handleSheetKeyDown}
      data-testid={`collection-quick-create-${resolvedScopeId}`}
    >
      <div className="flex items-center justify-between gap-2 border-b border-[color-mix(in_srgb,var(--accent)_28%,var(--divider))] bg-[color-mix(in_srgb,var(--accent)_18%,var(--input-bg))] px-2.5 py-2">
        <div className="min-w-0">
          <p className="text-[9px] font-semibold uppercase tracking-[0.1em] text-(--text-muted)">
            {isContinuation ? t('task.creation.continueFromLabel') : t('task.creation.collectionLabel')}
          </p>
          <p className="truncate text-[13px] font-semibold text-(--sidebar-text-active)">
            {isContinuation
              ? t('task.creation.continueSourcePrefix', { title: continuationSourceTitle ?? '' })
              : selectedCollection?.label ?? t('task.creation.noCollection')}
          </p>
        </div>
        {headerSubmitMode && (
          <button
            {...telemetryClickAttributes(headerSubmitMode === 'task' ? 'creation.submit.task' : 'creation.submit.chat', 'collection_create')}
            type="button"
            onClick={() => void (headerSubmitMode === 'task' ? handleCreateTask() : handleCreateChat())}
            disabled={!canHeaderSubmit}
            className="ml-auto shrink-0 rounded-md bg-(--accent) px-2.5 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-(--accent-hover) disabled:cursor-not-allowed disabled:opacity-60"
            data-testid={`collection-quick-submit-${resolvedScopeId}`}
          >
            {submittingMode !== null
              ? t('task.creation.creating')
              : t(headerSubmitMode === 'task' ? 'task.creation.submit' : 'chat.newSession')}
          </button>
        )}
        <button
          {...telemetryClickAttributes('creation.sheet.close', 'collection_create')}
          type="button"
          onClick={onClose}
          className="rounded p-0.5 text-(--text-muted) transition-colors hover:bg-(--sidebar-hover) hover:text-(--sidebar-text-active)"
          aria-label={t('common.close')}
        >
          <XIcon className="h-3 w-3" />
        </button>
      </div>

      <div className="px-2.5 py-2">
        <div className="space-y-2">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[9px] font-semibold uppercase tracking-[0.08em] text-(--text-muted)">
                {t('settings.provider.label')}
              </span>
              <CliProviderRefreshButton telemetrySurface="collection_create" />
            </div>
            <CliProviderChipSelector
              telemetrySurface="collection_create"
              value={selectedProvider}
              onChange={setSelectedProvider}
              preferredProviderId={defaultCliProvider}
              executionMode={executionMode}
              showRefresh={false}
              className="gap-1"
              chipClassName="px-2 py-0.5 text-[10px]"
            />
          </div>

          <div className="space-y-1">
            <span className="text-[9px] font-semibold uppercase tracking-[0.08em] text-(--text-muted)">
              {t('task.creation.agentUiLabel')}
            </span>
            <ExecutionModeSelector
              value={executionMode}
              onChange={setExecutionMode}
              providerId={selectedProvider}
              density="compact"
              name={executionModeInputName}
            />
          </div>

          {canSelectCollection && (isTaskExpanded || isContinuation || location.locationKind === 'project') && (
            <div className="space-y-1">
              <span className="text-[9px] font-semibold uppercase tracking-[0.08em] text-(--text-muted)">
                {t('task.creation.collectionLabel')}
              </span>
              <Select
                {...telemetryClickAttributes('creation.collection.input', 'collection_create')}
                value={rawSelectedCollectionId ?? ''}
                onValueChange={(value) => setSelectedCollectionId(value || null)}
                aria-label={t('task.creation.collectionLabel')}
                className="rounded-lg px-2.5 py-1.5 text-[13px]"
                data-testid={`collection-quick-create-select-${resolvedScopeId}`}
                options={[{ value: '', label: t('task.creation.noCollection') }, ...collections.map((item) => ({ value: item.id, label: item.label }))]}
              />
            </div>
          )}
        </div>

        {(canCreateChat || canCreateTask) && (
          <div
            className={cn(
              'mt-3 grid gap-1 rounded-lg border border-[color-mix(in_srgb,var(--accent)_12%,var(--divider))] bg-(--sidebar-bg) p-1',
              canCreateChat && canCreateTask ? 'grid-cols-2' : 'grid-cols-1',
            )}
          >
            {canCreateChat && (
              <button
                type="button"
                onClick={() => {
                  if (isContinuation) void handleCreateChat();
                  else setIsTaskExpanded(false);
                }}
                {...telemetryClickAttributes(isContinuation ? 'creation.submit.chat' : 'creation.mode.chat', 'collection_create')}
                disabled={submittingMode !== null || !selectedProvider || !isSelectedExecutionModeSupported}
                className={cn(
                  'flex w-full flex-col items-start rounded-lg border px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                  !isTaskExpanded
                    ? 'border-[color-mix(in_srgb,var(--accent)_24%,transparent)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]'
                    : 'border-transparent bg-transparent hover:border-(--accent)/16 hover:bg-[color-mix(in_srgb,var(--accent)_4%,transparent)]',
                )}
                data-testid={`collection-quick-create-chat-${resolvedScopeId}`}
              >
                <MessageSquare className="h-3.5 w-3.5 text-(--accent-hover)" />
                <span className="mt-1.5 block text-[13px] font-semibold text-(--sidebar-text-active)">
                  {isContinuation ? t('task.creation.continueChatLabel') : t('chat.newSession')}
                </span>
                <span className="mt-0.5 block text-[10px] leading-[13px] text-(--text-muted)">
                  {submittingMode === 'chat'
                    ? t('common.loading')
                    : isContinuation
                      ? t('task.creation.continueChatHint')
                      : t('task.creation.chatInstantHint')}
                </span>
              </button>
            )}

            {canCreateTask && (
              <button
                type="button"
                onClick={() => {
                  setIsTaskExpanded(true);
                  requestAnimationFrame(() => titleInputRef.current?.focus());
                }}
                {...telemetryClickAttributes('creation.mode.task', 'collection_create')}
                disabled={submittingMode !== null || !selectedProvider || !isSelectedExecutionModeSupported}
                className={cn(
                  'flex w-full flex-col items-start rounded-lg border px-2 py-1.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-60',
                  isTaskExpanded
                    ? 'border-[color-mix(in_srgb,var(--accent)_28%,transparent)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]'
                    : 'border-transparent bg-transparent hover:border-(--accent)/16 hover:bg-[color-mix(in_srgb,var(--accent)_4%,transparent)]',
                )}
                data-testid={`collection-quick-create-task-${resolvedScopeId}`}
              >
                <FolderGit2 className="h-3.5 w-3.5 text-(--accent-hover)" />
                <span className="mt-1.5 block text-[13px] font-semibold text-(--sidebar-text-active)">
                  {isContinuation ? t('task.creation.continueTaskLabel') : t('task.newChat.newTask')}
                </span>
                <span className="mt-0.5 block text-[10px] leading-[13px] text-(--text-muted)">
                  {isContinuation ? t('task.creation.continueTaskHint') : t('task.creation.taskWorktreeHint')}
                </span>
              </button>
            )}
          </div>
        )}

        {canCreateChat && !isTaskExpanded && !isContinuation && (
          <div className="mt-2 space-y-3 rounded-lg border border-(--divider) bg-(--sidebar-bg) p-2">
            <SessionLocationSelector location={location} disabled={submittingMode !== null} />
            {error && <p className="text-xs text-[color:var(--error)]" role="alert">{error}</p>}
            <div className="flex justify-end">
              <button type="button" {...telemetryClickAttributes('creation.submit.chat', 'collection_create')} onClick={() => void handleCreateChat()} disabled={submittingMode !== null || !selectedProvider || !isSelectedExecutionModeSupported || !canSubmitLocation} className="rounded-md bg-(--accent) px-2.5 py-1.5 text-xs font-medium text-white hover:bg-(--accent-hover) disabled:opacity-50" data-testid={`collection-chat-submit-${resolvedScopeId}`}>
                {submittingMode === 'chat' ? t('common.loading') : t('chat.newSession')}
              </button>
            </div>
          </div>
        )}

        {canCreateTask && isTaskExpanded && (
          <div className="mt-2 space-y-1.5 rounded-lg border border-[color-mix(in_srgb,var(--accent)_14%,var(--divider))] bg-(--sidebar-bg) p-2">
            <div className="space-y-1">
              <label
                htmlFor={`collection-task-title-${resolvedScopeId}`}
                className="text-[9px] font-semibold uppercase tracking-[0.08em] text-(--text-muted)"
              >
                {t('task.creation.titleLabel')}
              </label>
              <input
                {...telemetryClickAttributes('creation.task.title_input', 'collection_create')}
                ref={titleInputRef}
                id={`collection-task-title-${resolvedScopeId}`}
                type="text"
                value={taskTitle}
                onChange={(event) => setTaskTitle(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && submittingMode === null) {
                    event.preventDefault();
                    void handleCreateTask();
                  }
                }}
                placeholder={t('task.creation.titlePlaceholder')}
                className="w-full rounded-lg border border-(--divider) bg-(--input-bg) px-2.5 py-1.5 text-[13px] text-(--sidebar-text-active) outline-none transition-colors placeholder:text-(--text-muted) focus:border-(--accent)"
                data-testid={`collection-task-title-input-${resolvedScopeId}`}
              />
            </div>

            {worktreeCreationMode === 'branch-off' ? (
              <div className="space-y-1">
              <label
                htmlFor={`collection-task-branch-slug-${resolvedScopeId}`}
                className="text-[9px] font-semibold uppercase tracking-[0.08em] text-(--text-muted)"
              >
                {t('task.creation.branchPreviewLabel')}
              </label>
              <div
                className="flex items-center gap-1.5 rounded-lg border border-(--divider) bg-[color-mix(in_srgb,var(--accent)_4%,var(--input-bg))] px-2.5 py-1.5"
                data-testid={`collection-task-branch-preview-${collection?.id ?? 'uncategorized'}`}
              >
                <FolderGit2 className="h-3 w-3 shrink-0 text-(--text-muted)" />
                {normalizedBranchPrefix ? (
                  <span className="shrink-0 font-mono text-[11px] text-(--text-muted)">
                    {normalizedBranchPrefix}
                  </span>
                ) : null}
                <input
                  {...telemetryClickAttributes('creation.task.branch_input', 'collection_create')}
                  id={`collection-task-branch-slug-${resolvedScopeId}`}
                  type="text"
                  value={branchSlug}
                  onChange={(event) => {
                    setBranchSlugEdited(true);
                    setBranchSlug(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && submittingMode === null) {
                      event.preventDefault();
                      void handleCreateTask();
                    }
                  }}
                  placeholder={t('task.creation.branchSlugPlaceholder')}
                  className="min-w-0 flex-1 bg-transparent font-mono text-[11px] text-(--sidebar-text-active) outline-none placeholder:text-(--text-muted)"
                  data-testid={`collection-task-branch-slug-input-${resolvedScopeId}`}
                />
              </div>
              <p
                className="truncate px-1 font-mono text-[9px] text-(--text-muted)"
                title={worktreePathPreview}
                data-testid={`collection-task-worktree-path-preview-${resolvedScopeId}`}
              >
                {worktreePathPreview}
              </p>
              </div>
            ) : null}

            <WorktreeStartFromControl
              id={`collection-task-base-ref-${resolvedScopeId}`}
              testId={`collection-task-base-ref-${resolvedScopeId}`}
              refs={baseRefs}
              creationMode={worktreeCreationMode}
              selectedBaseRef={selectedBaseRef}
              isLoading={isLoadingBaseRefs}
              error={baseRefError}
              disabled={submittingMode !== null}
              compact
              onCreationModeChange={setWorktreeCreationMode}
              onSelectedBaseRefChange={setSelectedBaseRef}
            />

            {error && (
              <p className="text-[11px] text-[color:var(--error)]" role="alert">
                {error}
              </p>
            )}

            <div className="flex items-center justify-end gap-1.5">
              <button
                type="button"
                onClick={() => {
                  if (canCreateChat) {
                    setIsTaskExpanded(false);
                    return;
                  }
                  onClose();
                }}
                {...telemetryClickAttributes('creation.cancel', 'collection_create')}
                className="rounded-md px-2.5 py-1 text-[12px] text-(--text-muted) transition-colors hover:bg-(--sidebar-hover) hover:text-(--sidebar-text-active)"
              >
                {canCreateChat ? t('common.cancel') : t('common.close')}
              </button>
              <button
                type="button"
                onClick={() => void handleCreateTask()}
                {...telemetryClickAttributes('creation.submit.task', 'collection_create')}
                disabled={submittingMode !== null || !selectedProvider || !isSelectedExecutionModeSupported || !worktreeSourceForCreate}
                className="rounded-md bg-(--accent) px-2.5 py-1 text-[12px] font-medium text-white transition-colors hover:bg-(--accent-hover) disabled:cursor-not-allowed disabled:opacity-60"
                data-testid={`collection-task-submit-${resolvedScopeId}`}
              >
                {submittingMode === 'task'
                  ? t('task.creation.creating')
                  : isContinuation
                    ? t('task.creation.continueSubmit')
                    : t('task.creation.submit')}
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  if (useAnchoredPortal) {
    if (typeof document === 'undefined') return null;
    return createPortal(sheetMarkup, document.body);
  }

  return sheetMarkup;
}

function resolveTaskTelemetrySource(scopeId?: string): TaskTelemetrySource {
  if (scopeId?.startsWith('kanban-')) return 'kanban';
  if (scopeId?.startsWith('composer-')) return 'new_session';
  return 'list';
}
