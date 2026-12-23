import * as fs from 'fs/promises';
import {
  getFilesystemPathModule,
  isAbsoluteFilesystemPath,
  isWindowsStyleFilesystemPath,
} from '@/lib/filesystem/host-path';
import {
  formatPathForAgentDisplay,
  formatWindowsHostedWslDisplayPath,
  resolveAgentReportedPath,
} from '@/lib/filesystem/path-environment';
import type { AgentEnvironment } from '@/lib/settings/types';
import { getRuntimePlatform } from '@/lib/system/runtime-platform';
import { WorkspaceFileError, withFsDeadline } from './workspace-file-io';
import { isInsideWorkspacePath } from './workspace-file-read-target';

/** Turn an absolute path as the user or agent wrote it into one this server can open. */
async function toHostPath(filePath: string, environment: AgentEnvironment): Promise<string> {
  // A user on WSL pastes `E:\...` and `\\wsl.localhost\...` as readily as `/mnt/e/...`.
  if (getRuntimePlatform() === 'linux' && isWindowsStyleFilesystemPath(filePath)) {
    return formatWindowsHostedWslDisplayPath(filePath, null);
  }
  return resolveAgentReportedPath(filePath, environment);
}

/**
 * Name a file the way a file tab does: relative inside the Session's workspace,
 * otherwise absolute in the agent's own spelling with forward slashes.
 */
export async function resolveDisplayedFile(options: {
  path: string;
  /** Directory a relative path starts from. */
  cwd: string;
  workspaceRoot: string | null;
  environment: AgentEnvironment;
}): Promise<{ displayPath: string; hostPath: string }> {
  const { environment, workspaceRoot } = options;
  const rawPath = options.path.trim();
  let hostPath: string;
  if (isAbsoluteFilesystemPath(rawPath)) {
    hostPath = await toHostPath(rawPath, environment);
  } else {
    const cwd = await toHostPath(options.cwd, environment);
    hostPath = getFilesystemPathModule(cwd).resolve(cwd, rawPath);
  }
  const pathModule = getFilesystemPathModule(hostPath);
  hostPath = pathModule.normalize(hostPath);

  if (workspaceRoot) {
    const realRoot = await withFsDeadline(fs.realpath(workspaceRoot)).catch(() => workspaceRoot);
    for (const root of new Set([workspaceRoot, realRoot])) {
      if (getFilesystemPathModule(root) !== pathModule) continue;
      const relativePath = pathModule.relative(root, hostPath);
      if (relativePath && isInsideWorkspacePath(root, hostPath, pathModule)) {
        return { displayPath: relativePath.replace(/\\/g, '/'), hostPath };
      }
    }
  }
  return {
    displayPath: formatPathForAgentDisplay(hostPath, environment).replace(/\\/g, '/'),
    hostPath,
  };
}

/**
 * Split a file tab's path into the folder that bounds the access and the path
 * inside it. A file outside the workspace is bounded by its own folder.
 */
export async function resolveFileTabAccess(
  rawPath: string,
  environment: AgentEnvironment,
  resolveWorkspaceRoot: () => Promise<string | null>,
): Promise<{ root: string; path: string }> {
  if (!isAbsoluteFilesystemPath(rawPath)) {
    const root = await resolveWorkspaceRoot();
    if (!root) {
      throw new WorkspaceFileError('missing_work_dir', 'Session has no working directory', 422);
    }
    return { root, path: rawPath };
  }
  if (rawPath.includes('\0')) {
    throw new WorkspaceFileError('invalid_file_path', 'Invalid file path', 400);
  }
  const hostPath = await toHostPath(rawPath, environment);
  const pathModule = getFilesystemPathModule(hostPath);
  return { root: pathModule.dirname(hostPath), path: pathModule.basename(hostPath) };
}
