/**
 * CLI spawn helper — bridges WSL on Windows when agentEnvironment is 'wsl'.
 *
 * Public responsibilities:
 * - resolve the configured agent environment
 * - invalidate shared caches when settings change
 * - expose PATH-normalized env + spawn entrypoint
 *
 * Platform/path probing details live in spawn-cli-runtime.ts.
 */
import { invalidateGitReads } from '@/lib/git/git-read-cache';
import type { ChildProcess, SpawnOptions } from 'child_process';
import logger from '@/lib/logger';
import { SettingsManager } from '../settings/manager';
import type { AgentEnvironment } from '../settings/types';
import { invalidateClaudeConfigDirCache } from '../skill/skill-loader';
import { getSpawnCliCache } from './spawn-cli-cache';
import {
  buildSpawnEnvironment,
  invalidateSpawnCliRuntimeCache,
  normalizeCwdForCliEnvironment,
  resolveDefaultAgentEnvironment,
  spawnCliProcess,
  type SpawnCliRuntimeOptions,
} from './spawn-cli-runtime';

const spawnCliCache = getSpawnCliCache();

/**
 * Resolve the agent environment setting.
 * Cached per user in globalThis so Next route handlers and the WS server share it.
 */
export async function getAgentEnvironment(userId?: string): Promise<AgentEnvironment> {
  if (userId) {
    const cachedEnvironment = spawnCliCache.agentEnvironmentByUserId.get(userId);
    if (cachedEnvironment) {
      return cachedEnvironment;
    }

    try {
      const settings = await SettingsManager.load(userId);
      const resolvedEnvironment = settings.agentEnvironment || 'native';
      spawnCliCache.agentEnvironmentByUserId.set(userId, resolvedEnvironment);
      return resolvedEnvironment;
    } catch {
      // Fall through to platform detection
    }
  }

  if (!spawnCliCache.defaultAgentEnvironment) {
    spawnCliCache.defaultAgentEnvironment = resolveDefaultAgentEnvironment();
  }

  return spawnCliCache.defaultAgentEnvironment;
}

/** Invalidate the cached environment (call when settings change). */
export function invalidateAgentEnvironmentCache(userId?: string): void {
  invalidateGitReads();
  if (userId) {
    spawnCliCache.agentEnvironmentByUserId.delete(userId);
  } else {
    spawnCliCache.agentEnvironmentByUserId.clear();
    spawnCliCache.defaultAgentEnvironment = null;
  }

  invalidateSpawnCliRuntimeCache(spawnCliCache);
  // The Claude config dir is resolved per environment (its WSL probe spawns a
  // process); drop it too so a native↔wsl switch cannot serve a stale path.
  invalidateClaudeConfigDirCache();
}

/**
 * Finder-launched Electron apps do not inherit the user's login-shell PATH.
 * Merge it back in so globally installed CLIs remain discoverable.
 */
export function buildSpawnEnv(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return buildSpawnEnvironment(baseEnv, spawnCliCache);
}

export { normalizeCwdForCliEnvironment };

/**
 * Spawn a CLI command with WSL bridge support.
 * Returns the same ChildProcess as child_process.spawn.
 *
 * Writing to stdin can race the child's death (a timeout kill, a WSL bridge
 * dropping). That reaches us as an 'error' event on stdin, and without a
 * listener it becomes an uncaughtException that shuts the whole server down.
 * The failure itself is still reported by the caller's close/timeout handling.
 */
export function spawnCli(
  command: string,
  args: string[],
  options: SpawnOptions,
  agentEnv: AgentEnvironment,
  runtimeOptions?: SpawnCliRuntimeOptions,
): ChildProcess {
  const child = spawnCliProcess(command, args, options, agentEnv, spawnCliCache, runtimeOptions);
  child.stdin?.on('error', (error: NodeJS.ErrnoException) => {
    logger.warn({ command, pid: child.pid, code: error.code, error: error.message }, 'CLI stdin write failed');
  });
  return child;
}

export type { SpawnCliRuntimeOptions };
