import { IGNORED_WORKSPACE_DIR_NAMES, isHiddenWorkspaceRelativePath } from './hidden-workspace-path';

/** File tabs name files outside the workspace by absolute path, always with `/`. */
export function isAbsoluteFileTabPath(filePath: string): boolean {
  return /^(?:\/|[A-Za-z]:\/)/.test(filePath);
}

/** Files the workspace watcher never reports, so an open tab has to check them itself. */
export function isUnwatchedFileTabPath(filePath: string): boolean {
  return isAbsoluteFileTabPath(filePath)
    || isHiddenWorkspaceRelativePath(filePath)
    || filePath.split('/').slice(0, -1).some((part) => IGNORED_WORKSPACE_DIR_NAMES.has(part));
}
