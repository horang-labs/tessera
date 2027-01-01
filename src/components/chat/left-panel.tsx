'use client';

import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';

import { useState, useCallback } from 'react';
import dynamic from 'next/dynamic';
import { AppHeader } from '@/components/layout/app-header';
import { ProjectStrip } from './project-strip';
import { Sidebar } from './sidebar';
const KanbanBoard = dynamic(
  () => import('@/components/board/kanban-board').then((m) => m.KanbanBoard),
  { ssr: false },
);
import { FolderBrowserDialog } from './folder-browser-dialog';
import { DeleteProjectDialog } from './delete-project-dialog';
import { useBoardStore } from '@/stores/board-store';
import { useSettingsStore } from '@/stores/settings-store';
import { useSessionStore } from '@/stores/session-store';
import { useLoadedProjectViews } from '@/hooks/use-project-view-workspace-state';
import { useTabStore } from '@/stores/tab-store';
import { useFolderBrowserStore } from '@/stores/folder-browser-store';
import { useSessionCrud } from '@/hooks/use-session-crud';
import { usePopoutActive } from '@/hooks/use-popout-active';
import { useEffectiveViewMode } from '@/hooks/use-effective-view-mode';
import { ExternalLink } from 'lucide-react';
import { cn } from '@/lib/utils';
import { SessionPeek } from '@/components/board/session-peek';
import { MasterRow } from '@/components/master/master-row';
import { usePhoneViewport } from '@/hooks/use-phone-viewport';

interface LeftPanelProps {
  width: number | string;
  className?: string;
  collapsed?: boolean;
  fillAvailable?: boolean;
}

interface ProjectImportError extends Error {
  code?: string;
  status?: number;
}

export function LeftPanel({
  width,
  className,
  collapsed = false,
  fillAvailable = false,
}: LeftPanelProps) {
  const isFolderBrowserOpen = useFolderBrowserStore((state) => state.isOpen);
  const openFolderBrowser = useFolderBrowserStore((state) => state.open);
  const closeFolderBrowser = useFolderBrowserStore((state) => state.close);
  const [removeTarget, setRemoveTarget] = useState<string | null>(null);
  const viewMode = useEffectiveViewMode();
  const isPhone = usePhoneViewport();
  const peekSessionId = useBoardStore((state) => state.peekSessionId);
  const peekFileRef = useBoardStore((state) => state.peekFileRef);
  const closeSessionPeek = useBoardStore((state) => state.closeSessionPeek);
  const kanbanSessionOpenMode = useSettingsStore(
    (state) => state.settings.kanbanSessionOpenMode,
  );
  const projects = useLoadedProjectViews();
  const { deleteProject } = useSessionCrud();
  const { isActive: isPopoutActive, closePopouts } = usePopoutActive();

  const handleAddProject = openFolderBrowser;

  const handleFolderSelect = useCallback(async (folderPath: string) => {
    const res = await fetch('/api/projects', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folderPath }),
    });
    if (!res.ok) {
      const data = await res.json().catch(() => null) as { code?: string; error?: string } | null;
      const error = new Error(data?.error || 'Failed to add project') as ProjectImportError;
      error.code = data?.code;
      error.status = res.status;
      throw error;
    }

    await useSessionStore.getState().loadProjects();
    const { projectId } = await res.json() as { projectId: string };
    useBoardStore.getState().setSelectedProjectDir(projectId);
    useTabStore.getState().switchProject(projectId);
  }, []);

  return (
    <div
      className={cn(
        'flex overflow-hidden border-r border-(--divider)',
        fillAvailable ? 'min-w-0 flex-1' : 'shrink-0',
        className,
      )}
      style={fillAvailable
        ? { width: 0 }
        : { width: typeof width === 'number' ? `${width}px` : width }}
      data-testid="left-panel-container"
    >
      <ProjectStrip
        onAddProject={handleAddProject}
        onRemoveProject={setRemoveTarget}
        // A phone has the floating button instead.
        showMaster={!isPhone && (collapsed || viewMode === 'board')}
      />
      {!collapsed && <div className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <AppHeader />
        {viewMode === 'list' && <MasterRow />}
        <div className="min-h-0 flex-1 overflow-hidden relative">
          {viewMode === 'board'
            ? <KanbanBoard />
            : <Sidebar />}
          {viewMode === 'board' && isPopoutActive && (
            <div
              className="absolute inset-0 z-20 flex items-center justify-center bg-(--board-bg)/80 backdrop-blur-sm"
              data-testid="board-popout-lock"
            >
              <div className="flex flex-col items-center gap-3 px-6 py-5 max-w-sm text-center rounded-lg border border-(--divider) bg-(--sidebar-bg) shadow-lg">
                <ExternalLink className="w-6 h-6 text-(--text-muted)" />
                <div className="text-[0.875rem] font-semibold text-(--text-primary)">
                  Board open in another window
                </div>
                <div className="text-[0.8125rem] text-(--text-muted)">
                  The board view is currently popped out. Close the pop-out window to use it here.
                </div>
                <button
                  {...telemetryClickAttributes('board.popout.close', 'workspace_board')}
                  type="button"
                  onClick={() => { void closePopouts(); }}
                  className="mt-1 inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-(--accent) text-white text-[0.8125rem] font-medium cursor-pointer hover:opacity-90 transition-opacity"
                  data-testid="board-popout-close-btn"
                >
                  Close pop-out window
                </button>
              </div>
            </div>
          )}
        </div>
        {viewMode === 'board' && kanbanSessionOpenMode === 'peek' && (peekSessionId || peekFileRef) ? (
          <SessionPeek
            sessionId={peekSessionId ?? peekFileRef!.sourceSessionId}
            showSessionContent={Boolean(peekSessionId)}
            onClose={closeSessionPeek}
          />
        ) : null}
      </div>}
      <FolderBrowserDialog
        isOpen={isFolderBrowserOpen}
        onClose={closeFolderBrowser}
        onSelect={handleFolderSelect}
      />
      <DeleteProjectDialog
        project={removeTarget ? projects.find((p) => p.encodedDir === removeTarget) ?? null : null}
        isOpen={removeTarget !== null}
        onConfirm={async () => {
          if (removeTarget) await deleteProject(removeTarget);
          setRemoveTarget(null);
        }}
        onCancel={() => setRemoveTarget(null)}
      />
    </div>
  );
}
