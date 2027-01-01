'use client';

import { getPanelSplitSpec, isPanelLargeEnoughToSplit, type PanelSplitDirection } from '@/lib/panel/panel-split';
import { projectViewWorkspaceState } from '@/lib/projects/project-view-workspace-state-client';
import { isPhoneViewport } from '@/lib/viewport/phone-viewport';
import { isAbsoluteFileTabPath } from '@/lib/workspace-files/file-tab-path';
import { hasUnsavedWorkspaceFileEdits } from '@/lib/workspace-files/workspace-dirty-registry';
import type { ServerTransportMessage, WorkspaceFileRequestOutcome } from '@/lib/ws/message-types';
import { useBoardStore } from '@/stores/board-store';
import { usePanelStore } from '@/stores/panel-store';
import { useTabStore } from '@/stores/tab-store';
import { workspaceTargetKey } from '@/types/worktree';
import { canOpenFileInKanbanPeek, openWorkspaceFileTab } from './open-workspace-tab';
import {
  buildWorkspaceFileSessionId,
  parseWorkspaceFileSessionId,
  parseWorktreeFileSessionId,
  type WorkspaceFileRef,
} from './special-session';

export type WorkspaceFileRequest = Extract<ServerTransportMessage, { type: 'workspace_file_request' }>;

interface OpenFile {
  tabId: string;
  panelId: string;
  ref: WorkspaceFileRef;
}

function parseFileRef(sessionId: string | null): WorkspaceFileRef | null {
  if (!sessionId) return null;
  return parseWorkspaceFileSessionId(sessionId) ?? parseWorktreeFileSessionId(sessionId);
}

/**
 * Panels showing the requested file that belong to the Session: in its own tab,
 * or in a tab holding only files. One beside another Session is that Session's,
 * and switching to it would take the user somewhere unrelated.
 */
function findOpenFiles(
  sessionId: string,
  sessionTabId: string | undefined,
  worktreeId: string | null,
  path: string,
): OpenFile[] {
  const { tabPanels } = usePanelStore.getState();
  return useTabStore.getState().tabs.flatMap((tab) => {
    const panels = tabPanels[tab.id]?.panels ?? {};
    if (tab.id !== sessionTabId
      && !Object.values(panels).every((panel) => parseFileRef(panel.sessionId))) return [];
    return Object.entries(panels).flatMap(([panelId, panel]) => {
      const ref = parseFileRef(panel.sessionId);
      if (!ref || ref.kind !== 'file' || ref.path !== path) return [];
      const sameWorkspace = isAbsoluteFileTabPath(path)
        || (ref.type === 'workspace-file' && ref.sourceSessionId === sessionId)
        || (worktreeId !== null && ref.sourceWorktreeId === worktreeId);
      return sameWorkspace ? [{ tabId: tab.id, panelId, ref }] : [];
    });
  });
}

function hasUnsavedEdits(ref: WorkspaceFileRef): boolean {
  const key = workspaceTargetKey(ref.type === 'worktree-file'
    ? { kind: 'worktree', id: ref.sourceWorktreeId }
    : { kind: 'session', id: ref.sourceSessionId });
  return hasUnsavedWorkspaceFileEdits(key, ref.path);
}

function closeOpenFile({ tabId, panelId }: OpenFile): void {
  const panelStore = usePanelStore.getState();
  if (Object.keys(panelStore.tabPanels[tabId]?.panels ?? {}).length > 1) {
    panelStore.closePanelInTab(tabId, panelId);
  } else {
    useTabStore.getState().closeTab(tabId);
  }
}

function canSplit(panelId: string, direction: PanelSplitDirection): boolean {
  if (isPhoneViewport()) return false;
  const rect = document
    .querySelector(`[data-panel-wrapper="true"][data-panel-id="${panelId}"]`)
    ?.getBoundingClientRect();
  // A panel in a background tab has no size yet; the window is wide enough for one split.
  return !rect || rect.width === 0 || isPanelLargeEnoughToSplit(rect, direction);
}

/** Put the file beside the Session, stacking below files already shown there. */
function openBeside(
  location: { tabId: string; panelId: string },
  fileSessionId: string,
  existing: OpenFile | undefined,
): boolean {
  const panels = usePanelStore.getState().tabPanels[location.tabId]?.panels ?? {};
  const lastFilePanelId = Object.keys(panels).filter((id) => parseFileRef(panels[id].sessionId)).at(-1);
  const anchorId = lastFilePanelId ?? location.panelId;
  const { direction, position } = getPanelSplitSpec(lastFilePanelId ? 'down' : 'right');
  if (!canSplit(anchorId, direction)) return false;

  if (existing) closeOpenFile(existing);
  useTabStore.getState().setActiveTab(location.tabId);
  if (!usePanelStore.getState().splitPanel(anchorId, direction, fileSessionId, position)) return false;
  // The user keeps typing into the Session while watching the file.
  usePanelStore.getState().setActivePanelId(location.panelId);
  useTabStore.getState().pinTab(location.tabId);
  return true;
}

function handleInKanbanPeek(request: WorkspaceFileRequest): WorkspaceFileRequestOutcome {
  const board = useBoardStore.getState();
  if (board.peekSessionId !== request.sessionId) return 'declined';
  const current = board.peekFileRef;
  const isShown = current?.type === 'workspace-file'
    && current.kind === 'file'
    && current.path === request.path;
  if (request.action === 'close' && !isShown) return 'not_open';
  if (board.peekFileDirty && (request.action === 'close' || !isShown)) return 'unsaved';
  if (request.action === 'close') {
    board.closePeekFile();
    return 'closed';
  }
  board.openPeekFile({
    type: 'workspace-file', sourceSessionId: request.sessionId, kind: 'file', path: request.path,
  });
  return 'side';
}

/** Show or close a file in this window. `declined` means the Session is not on screen here. */
export function handleWorkspaceFileRequest(request: WorkspaceFileRequest): WorkspaceFileRequestOutcome {
  if (canOpenFileInKanbanPeek()) {
    const outcome = handleInKanbanPeek(request);
    // The file may still be open in a tab behind the board.
    if (request.action === 'open' || outcome === 'closed' || outcome === 'unsaved') return outcome;
  }

  const { sessionId, path } = request;
  const location = useTabStore.getState().findSessionLocation(sessionId);
  const worktreeId = (location
    ? usePanelStore.getState().tabPanels[location.tabId]?.panels[location.panelId]?.worktreeId
    : null)
    ?? projectViewWorkspaceState.resolveSession(sessionId)?.worktreeId
    ?? null;
  const openFiles = findOpenFiles(sessionId, location?.tabId, worktreeId, path);

  if (request.action === 'close') {
    if (openFiles.length === 0) return 'not_open';
    if (openFiles.some(({ ref }) => hasUnsavedEdits(ref))) return 'unsaved';
    openFiles.forEach(closeOpenFile);
    return 'closed';
  }

  if (!location) return 'declined';
  const beside = openFiles.find((file) => file.tabId === location.tabId);
  if (beside) {
    useTabStore.getState().setActiveTab(location.tabId);
    return 'side';
  }
  const [existing] = openFiles;
  if (request.side && !(existing && hasUnsavedEdits(existing.ref))
    && openBeside(location, buildWorkspaceFileSessionId(sessionId, 'file', path, worktreeId), existing)) {
    return 'side';
  }
  if (existing) {
    useTabStore.getState().setActiveTab(existing.tabId);
    usePanelStore.getState().setActivePanelId(existing.panelId);
    return 'tab';
  }
  useTabStore.getState().setActiveTab(location.tabId);
  openWorkspaceFileTab(sessionId, 'file', path, { worktreeId, newTab: true });
  return 'tab';
}
