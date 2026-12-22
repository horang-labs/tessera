import type { ProjectGroup } from '@/types/chat';

export function getProjectIdsMissingTaskProjection(
  projects: ReadonlyArray<Pick<ProjectGroup, 'encodedDir'>>,
  loadedProjects: Record<string, boolean>,
  loadingProjects: Record<string, boolean>,
  attemptedProjectIds: ReadonlySet<string>,
): string[] {
  return projects
    .map((project) => project.encodedDir)
    .filter((projectId) =>
      !loadedProjects[projectId]
      && !loadingProjects[projectId]
      && !attemptedProjectIds.has(projectId)
    );
}

/** Load All Projects task projections in display order without request fan-out. */
export async function loadProjectTaskProjectionsSequentially(
  projectIds: readonly string[],
  loadProject: (projectId: string) => Promise<void>,
  shouldContinue: () => boolean = () => true,
): Promise<void> {
  for (const projectId of projectIds) {
    if (!shouldContinue()) return;
    await loadProject(projectId);
  }
}

export interface ProjectTaskProjectionPreloader {
  /** Queue every Project whose task projection is neither loaded, loading, nor already queued. */
  sync: (
    projects: ReadonlyArray<Pick<ProjectGroup, 'encodedDir'>>,
    loadedProjects: Record<string, boolean>,
    loadingProjects: Record<string, boolean>,
  ) => void;
  /** Stop queued loads and forget attempts, e.g. when leaving All Projects or unmounting. */
  reset: () => void;
}

/**
 * Each load flips the store's loading flags, which re-runs the caller's effect.
 * A queue cancelled by that effect's cleanup would stop after its first Project
 * while the rest stay marked as attempted, so their Worktree-only running
 * Sessions never reach the Running filter. Only `reset` ends a queue.
 */
export function createProjectTaskProjectionPreloader(
  loadProject: (projectId: string) => Promise<void>,
): ProjectTaskProjectionPreloader {
  const attemptedProjectIds = new Set<string>();
  let generation = 0;

  return {
    sync(projects, loadedProjects, loadingProjects) {
      const projectIds = getProjectIdsMissingTaskProjection(
        projects,
        loadedProjects,
        loadingProjects,
        attemptedProjectIds,
      );
      if (projectIds.length === 0) return;
      for (const projectId of projectIds) {
        attemptedProjectIds.add(projectId);
      }
      const queueGeneration = generation;
      void loadProjectTaskProjectionsSequentially(
        projectIds,
        loadProject,
        () => queueGeneration === generation,
      );
    },
    reset() {
      generation += 1;
      attemptedProjectIds.clear();
    },
  };
}
