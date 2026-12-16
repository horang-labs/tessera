/**
 * Session Orchestrator
 *
 * High-level server-side session lifecycle coordinator.
 */

import { terminalManager } from '../terminal/shared-terminal-manager';
import { ProcessManager } from '../cli/process-manager';
import * as dbSessions from '../db/sessions';
import {
  SessionCreateResult,
  SessionResumeResult,
  SessionCreateOptions,
  SessionResumeOptions,
} from './types';
import {
  createSessionWithLifecycle,
  resumeSessionWithLifecycle,
} from './session-orchestrator-lifecycle';
import logger from '../logger';
import { sessionHistory } from '../session-history';
import { syncSingleSessionTaskTitleFromSession } from '../task-title-sync';
import { clearCachedSessionPr } from '../github/session-pr-sync';
import {
  withExclusiveTesseraSessionOperation,
  withTesseraSessionOperation,
} from '../terminal/terminal-handoff-lock';
import {
  syncCodexThreadDelete,
  syncCodexThreadName,
} from './codex-thread-lifecycle';

const MAX_SESSIONS = 20;

/**
 * Session Orchestrator
 *
 * Manages session lifecycle: create, close, resume, rename, delete
 */
export class SessionOrchestrator {
  constructor(private processManager: ProcessManager) {}

  /**
   * Create a new session
   *
   * @param userId - User ID from auth
   * @param options - Session creation options
   * @returns Session creation result
   * @throws Error if session limit reached or CLI spawn fails
   */
  async createSession(
    userId: string,
    options: SessionCreateOptions
  ): Promise<SessionCreateResult> {
    const canCreate = await this.enforceSessionLimit(userId);
    if (!canCreate) {
      throw new Error('Maximum session limit reached (20 sessions)');
    }

    return createSessionWithLifecycle({
      options,
      processManager: this.processManager,
      userId,
    });
  }

  /**
   * Close a session
   *
   * @param userId - User ID from auth
   * @param sessionId - Session ID to close
   */
  async closeSession(userId: string, sessionId: string): Promise<void> {
    try {
      // Kill CLI process
      await this.processManager.closeSession(sessionId);

      logger.info({ userId, sessionId }, 'Session closed');
    } catch (err) {
      logger.error({
        userId,
        sessionId,
        error: err,
        }, 'Failed to close session');

      throw err;
    }
  }

  /**
   * Resume a session from saved history
   *
   * @param userId - User ID from auth
   * @param sessionId - Session ID to resume
   * @param options - Resume options
   * @returns Session resume result
   */
  async resumeSession(
    userId: string,
    sessionId: string,
    options: SessionResumeOptions = {}
  ): Promise<SessionResumeResult> {
    return withTesseraSessionOperation(sessionId, () =>
      resumeSessionWithLifecycle({
        options,
        processManager: this.processManager,
        sessionId,
        userId,
      })
    );
  }

  /**
   * Rename a session
   *
   * @param userId - User ID from auth
   * @param sessionId - Session ID to rename
   * @param newTitle - New session title
   * @param options.hasCustomTitle - Pin state to store with the title (default: pinned).
   *   Undoing an agent title change passes the pre-change state so the pin is left as it was.
   */
  async renameSession(
    userId: string,
    sessionId: string,
    newTitle: string,
    options: { hasCustomTitle?: boolean } = {},
  ): Promise<void> {
    // Validate title
    if (newTitle.length > 100) {
      throw new Error('Title too long (max 100 characters)');
    }

    return withExclusiveTesseraSessionOperation(sessionId, async () => {
      const session = dbSessions.getSession(sessionId);
      if (!session || session.deleted) {
        throw new Error('Session not found');
      }

      await syncCodexThreadName(session, newTitle, userId);
      try {
        dbSessions.updateSession(sessionId, {
          title: newTitle,
          has_custom_title: options.hasCustomTitle === false ? 0 : 1,
        });
        syncSingleSessionTaskTitleFromSession(sessionId, newTitle);
      } catch (error) {
        dbSessions.updateSession(sessionId, {
          title: session.title,
          has_custom_title: session.has_custom_title,
        });
        syncSingleSessionTaskTitleFromSession(sessionId, session.title);
        try {
          await syncCodexThreadName(session, session.title, userId);
        } catch (compensationError) {
          logger.error({ sessionId, error: compensationError }, 'Failed to compensate Codex thread rename');
        }
        throw error;
      }

      logger.info({ userId, sessionId, newTitle }, 'Session renamed');
    });
  }

  /**
   * Delete a session
   *
   * @param userId - User ID from auth
   * @param sessionId - Session ID to delete
   * @throws Error if session not found or permission denied
   */
  async deleteSession(userId: string, sessionId: string): Promise<void> {
    return withExclusiveTesseraSessionOperation(sessionId, async () => {
      terminalManager.preventSessionOpen(sessionId, userId);
      try {
        const session = dbSessions.getSession(sessionId);
        if (!session) {
          throw new Error('Session not found');
        }

        await terminalManager.closeSession(sessionId, userId);

        // Kill process if running
        const activeProcesses = this.processManager.getUserProcesses(userId);
        const isRunning = activeProcesses.some((p) => p.sessionId === sessionId);

        if (isRunning) {
          logger.info({ userId, sessionId }, 'Terminating CLI process before deletion');
          await this.processManager.closeSession(sessionId);
        }

        // Remote-first: a failed Codex delete must preserve local metadata and
        // canonical history so the stopped session can still be resumed.
        await syncCodexThreadDelete(session, userId);
        dbSessions.softDeleteSession(sessionId);

        try {
          await sessionHistory.deleteSession(sessionId);
        } catch (error) {
          logger.warn({ userId, sessionId, error }, 'Session deleted but history cleanup failed');
        }
        clearCachedSessionPr(sessionId);
        try {
          dbSessions.deleteSession(sessionId);
        } catch (error) {
          logger.warn({ userId, sessionId, error }, 'Session soft-deleted but database cleanup failed');
        }

        logger.info({ userId, sessionId }, 'Session deleted successfully');
      } catch (err) {
        logger.error({
          userId,
          sessionId,
          error: err,
          }, 'Failed to delete session');

        throw err;
      } finally {
        terminalManager.allowSessionOpen(sessionId, userId);
      }
    });
  }

  /**
   * Enforce session limit (max 20)
   *
   * @param userId - User ID from auth
   * @returns True if user can create more sessions, false if at limit
   */
  async enforceSessionLimit(userId: string): Promise<boolean> {
    const activeProcesses = this.processManager.getUserProcesses(userId);
    return activeProcesses.length < MAX_SESSIONS;
  }
}

// Singleton instance
import { processManager } from '../cli/process-manager';

// globalThis to survive Next.js hot reload and webpack/tsx module boundary
const SO_KEY = Symbol.for('tessera.sessionOrchestrator');
const _g = globalThis as unknown as Record<symbol, SessionOrchestrator>;
export const sessionOrchestrator: SessionOrchestrator =
  _g[SO_KEY] || (_g[SO_KEY] = new SessionOrchestrator(processManager));
