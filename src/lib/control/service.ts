import type { SessionSummary } from '../session/session-summary';
import { formatPathForAgentDisplay } from '@/lib/filesystem/path-environment';
import {
  validateProjectEnvironment,
  type ProjectFilesystemKind,
} from '@/lib/projects/environment-policy';
import type { AgentEnvironment } from '@/lib/settings/types';
import type {
  TerminalLaunchRuntimeState,
  TerminalSessionSnapshot,
  TerminalSessionWaitCondition,
} from '@/lib/terminal/terminal-manager';
import {
  isTerminalNamedKey,
  type TerminalNamedKey,
} from '@/lib/terminal/session-control-input';
import type {
  PreparationPhase,
  PreparationStatus,
} from '@/lib/projects/preparation-status-policy';
import type { WorktreeCreationSource } from '@/lib/worktrees/create';
import { CONTROL_API_VERSION } from './runtime-descriptor';

export type ControlErrorCode =
  | 'BRANCH_REQUIRED'
  | 'BRANCH_ALREADY_EXISTS'
  | 'BRANCH_ALREADY_CHECKED_OUT'
  | 'BRANCH_NOT_FOUND'
  | 'CALLER_CONTEXT_UNAVAILABLE'
  | 'COLLECTION_NOT_FOUND'
  | 'CONTROL_VERSION_MISMATCH'
  | 'FILE_HAS_UNSAVED_CHANGES'
  | 'FILE_NOT_FOUND'
  | 'FILE_NOT_OPEN'
  | 'INSTANCE_UNAVAILABLE'
  | 'INVALID_USAGE'
  | 'INVALID_START_POINT'
  | 'PROJECT_ENVIRONMENT_MISMATCH'
  | 'PROJECT_NOT_FOUND'
  | 'START_POINT_REQUIRED'
  | 'PREPARATION_FAILED'
  | 'PREPARATION_TIMEOUT'
  | 'PROVIDER_NOT_SUPPORTED'
  | 'INITIAL_PROMPT_TOO_LARGE'
  | 'INPUT_NOT_ACCEPTED'
  | 'NOTIFICATION_FAILED'
  | 'NOTIFICATION_NOT_CONFIGURED'
  | 'SESSION_NOT_FOUND'
  | 'SESSION_ARCHIVE_CONFLICT'
  | 'SESSION_DELETE_CONFLICT'
  | 'SESSION_RENAME_CONFLICT'
  | 'SESSION_NOT_FRESH'
  | 'SESSION_RUNTIME_ALREADY_RUNNING'
  | 'SESSION_RUNTIME_NOT_RUNNING'
  | 'UI_UNAVAILABLE'
  | 'WAIT_TIMEOUT'
  | 'WORKTREE_ARCHIVE_CONFLICT'
  | 'WORKTREE_UNAVAILABLE'
  | 'WORKTREE_CREATE_FAILED'
  | 'WORKTREE_NOT_FOUND'
  | 'WORKTREE_PERSIST_FAILED'
  | 'UNAUTHORIZED';

export interface ControlCallerContext {
  agentEnvironment: AgentEnvironment;
  projectId?: string;
  sessionId?: string;
  worktreeId?: string;
}

export interface ControlProjectRecord {
  id: string;
  decodedPath: string;
  displayName: string;
  visible: boolean;
}

export interface PublicProjectDto {
  id: string;
  displayName: string;
  path: string;
  visible: boolean;
  agentEnvironmentCompatibility: {
    agentEnvironment: AgentEnvironment;
    filesystemKind: ProjectFilesystemKind;
    compatible: boolean;
  };
}

export interface ControlProjectSource {
  list(): ControlProjectRecord[];
  get(projectId: string): ControlProjectRecord | undefined;
}

export interface ControlWorktreeSessionRecord {
  sessionId: string;
  title: string;
  provider: string;
  updatedAt: string;
}

export interface ControlWorktreeRecord {
  worktreeId: string;
  projectId: string;
  title: string;
  branch: string | null;
  filesystemPath: string | null;
  preparationStatus: PreparationStatus;
  preparationPhase: PreparationPhase;
  /** The user-made Collection holding this Worktree, or null when it is in none. */
  collectionId: string | null;
  sessions: ControlWorktreeSessionRecord[];
}

export interface ControlWorktreeSource {
  list(projectId: string): ControlWorktreeRecord[] | Promise<ControlWorktreeRecord[]>;
  get(worktreeId: string): ControlWorktreeRecord | undefined;
}

export interface ControlCollectionRecord {
  collectionId: string;
  projectId: string;
  label: string;
  color: string;
}

/** Collections are made by the user in the app; Control only reads them. */
export interface ControlCollectionSource {
  /** Collections of one Project in the order the app shows them. */
  list(projectId: string): ControlCollectionRecord[];
  /** True only when the Collection belongs to exactly that Project. */
  exists(projectId: string, collectionId: string): boolean;
}

/** Puts a Worktree into a Collection (or takes it out) and refreshes every window. */
export interface ControlWorktreeCollectionMover {
  move(worktreeId: string, collectionId: string | null): Promise<void>;
}

/** Shows or closes a file beside a Session in the user's windows. */
export interface ControlFileViewer {
  show(request: ControlFileViewRequest & { sessionId: string }): Promise<PublicFileViewDto>;
}

export interface ControlFileViewRequest {
  path: string;
  cwd: string;
  action: 'open' | 'close';
  side: boolean;
}

export interface PublicFileViewDto {
  path: string;
  /** Where the file is now shown, or null once closed. */
  placement: 'side' | 'tab' | null;
}

/** Archives and restores with the app's own lifecycle and refreshes every window. */
export interface ControlArchiver {
  setWorktreeArchived(worktreeId: string, archived: boolean): Promise<void>;
  unarchiveSession(sessionId: string): Promise<void>;
}

export interface PublicWorktreeArchiveDto {
  worktreeId: string;
  archived: boolean;
}

export interface PublicCollectionDto {
  collectionId: string;
  label: string;
  color: string;
}

export interface PublicMovedWorktreeDto {
  worktreeId: string;
  collectionId: string | null;
}

export interface ControlSessionRecord {
  sessionId: string;
  worktreeId: string;
  projectId: string;
  title: string;
  provider: string;
  providerState: string | null;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  updatedAt: string;
}

export type PublicSessionDto = Omit<ControlSessionRecord, 'providerState'>;

export interface PublicDeletedSessionDto {
  sessionId: string;
  deleted: true;
  worktreeRemoved: false;
}

export interface PublicArchivedSessionDto {
  sessionId: string;
  archived: true;
  worktreeRemoved: false;
}

export interface ControlSessionSource {
  list(worktreeId: string): ControlSessionRecord[];
  get(sessionId: string, options?: { includeArchived?: boolean }): ControlSessionRecord | undefined;
}

/** Any non-deleted Session, chat or terminal, managed or not, archived or not. */
export interface ControlSessionSearchRecord {
  sessionId: string;
  title: string;
  projectId: string | null;
  projectName: string | null;
  worktreeId: string | null;
  worktreeTitle: string | null;
  branch: string | null;
  provider: string;
  kind: 'chat' | 'terminal';
  archived: boolean;
  createdAt: string;
  updatedAt: string;
  providerSessionId: string | null;
  /** Exactly as the CLI reported it, so it is already in the caller's path style. */
  transcriptPath: string | null;
}

export type PublicSessionSearchResultDto = ControlSessionSearchRecord;

export interface ControlSessionSearchRequest {
  query: string;
  projectId?: string;
  includeArchived: boolean;
  limit: number;
}

export const CONTROL_SESSION_SEARCH_DEFAULT_LIMIT = 20;
export const CONTROL_SESSION_SEARCH_MAX_LIMIT = 100;

export interface ControlSessionCatalog {
  search(request: ControlSessionSearchRequest): {
    sessions: ControlSessionSearchRecord[];
    total: number;
  };
  get(sessionId: string): ControlSessionSearchRecord | undefined;
}

export interface ControlSessionOpenOutcome {
  /** UI connections the request reached. */
  deliveredClients: number;
  /** UI connections that showed the Session on screen. */
  openedClients: number;
}

export interface ControlSessionOpener {
  open(sessionId: string): Promise<ControlSessionOpenOutcome>;
}

export interface PublicOpenedSessionDto {
  sessionId: string;
  opened: true;
  openedClients: number;
}

/** Same limit the app's own rename enforces. */
export const CONTROL_SESSION_TITLE_MAX_LENGTH = 100;

export interface ControlSessionRenamer {
  rename(sessionId: string, title: string): Promise<void>;
}

export interface PublicRenamedSessionDto {
  sessionId: string;
  title: string;
}

export const CONTROL_CODEX_SERVICE_TIERS = ['fast', 'default'] as const;
export type ControlCodexServiceTier = typeof CONTROL_CODEX_SERVICE_TIERS[number];

export function isControlCodexServiceTier(value: unknown): value is ControlCodexServiceTier {
  return typeof value === 'string'
    && CONTROL_CODEX_SERVICE_TIERS.some((serviceTier) => serviceTier === value);
}

export interface ControlSessionCreationRequest {
  worktreeId: string;
  provider: string;
  title?: string;
  model?: string;
  reasoningEffort?: string;
  serviceTier?: ControlCodexServiceTier;
}

export interface ControlSessionStartRequest {
  sessionId: string;
  initialPrompt?: string;
  allowPreparationFailure?: boolean;
}

export interface ControlSessionLaunchRequest extends ControlSessionCreationRequest {
  initialPrompt?: string;
  allowPreparationFailure?: boolean;
}

export interface ControlSessionMutator {
  delete(sessionId: string): Promise<void>;
  archive(sessionId: string): Promise<void>;
  create(request: ControlSessionCreationRequest): Promise<ControlSessionRecord>;
  start(request: ControlSessionStartRequest): Promise<{ terminalId: string }>;
  removeCreated(sessionId: string): Promise<void>;
}

export interface ControlSessionObserver {
  read(sessionId: string): Promise<TerminalSessionSnapshot>;
  wait(
    sessionId: string,
    condition: TerminalSessionWaitCondition,
    timeoutMs: number,
  ): Promise<TerminalSessionSnapshot>;
}

export interface ControlSessionRuntimeController {
  prompt(sessionId: string, text: string): Promise<TerminalSessionSnapshot>;
  sendKeys(sessionId: string, keys: TerminalNamedKey[]): Promise<TerminalSessionSnapshot>;
  stop(sessionId: string): Promise<TerminalSessionSnapshot>;
}

export interface ControlSessionPromptRequest {
  sessionId: string;
  text: string;
}

export interface ControlSessionKeysRequest {
  sessionId: string;
  keys: TerminalNamedKey[];
}

export interface ControlSessionWaitRequest {
  sessionId: string;
  condition: TerminalSessionWaitCondition;
  timeoutSeconds?: number;
}

export interface ControlWorktreeCreationRequest {
  project: ControlProjectRecord;
  branch: string;
  startPoint: string;
  source?: WorktreeCreationSource;
  title?: string;
  collectionId?: string;
}

export interface ControlCreatedWorktreeRecord {
  worktree: ControlWorktreeRecord;
  startPoint: string;
}

export interface ControlWorktreeCreator {
  create(request: ControlWorktreeCreationRequest): Promise<ControlCreatedWorktreeRecord>;
}

export class ControlWorktreeCreationError extends Error {
  constructor(
    readonly code: Extract<ControlErrorCode,
      | 'BRANCH_ALREADY_EXISTS'
      | 'BRANCH_ALREADY_CHECKED_OUT'
      | 'BRANCH_NOT_FOUND'
      | 'INVALID_START_POINT'
      | 'PREPARATION_FAILED'
      | 'PREPARATION_TIMEOUT'
      | 'WORKTREE_CREATE_FAILED'
      | 'WORKTREE_PERSIST_FAILED'>,
    message: string,
    readonly httpStatus: number,
    readonly details: Record<string, unknown> = {},
    readonly worktree?: ControlWorktreeRecord,
    readonly startPoint?: string,
  ) {
    super(message);
    this.name = 'ControlWorktreeCreationError';
  }
}

export type ControlProjectSelector =
  | { kind: 'current' }
  | { kind: 'project'; projectId: string };

export interface PublicWorktreeDto {
  worktreeId: string;
  projectId: string;
  title: string;
  branch: string | null;
  path: string | null;
  preparation: {
    status: PreparationStatus;
    phase: PreparationPhase;
    afterRunning: boolean;
  };
  collectionId: string | null;
  sessions: ControlWorktreeSessionRecord[];
}

export interface PublicCreatedWorktreeDto extends PublicWorktreeDto {
  startPoint: string;
}

export interface ControlStatusDto {
  appVersion: string;
  controlVersion: typeof CONTROL_API_VERSION;
  instanceId: string;
  connectionState: 'connected';
  callerContext: Omit<ControlCallerContext, 'agentEnvironment'> | null;
}

const MAX_NOTIFICATION_CHARS = 16_000;
const MAX_SOURCE_CHARS = 60;

export interface ControlSessionNotifier {
  /** `from` is the calling Session, or the name an outside program gave itself. */
  notify(from: { sessionId: string } | { source: string }, message: string): Promise<void>;
}

export type SessionProgressPatch = Partial<Pick<SessionSummary, 'title' | 'purpose' | 'progress' | 'stage' | 'remaining'>>;
type SessionProgress = { sessionId: string; title: string; titlePinned: boolean; card: SessionSummary | null };

export interface ControlService {
  sessionProgress(context: ControlCallerContext, fields?: Record<string, unknown>): Promise<SessionProgress>;
  notify(body: { message?: unknown; source?: unknown }, context: ControlCallerContext): Promise<{ sessionId: string | null; sent: true }>;
  status(context: ControlCallerContext): Promise<ControlStatusDto>;
  listProjects(context: ControlCallerContext): Promise<{ projects: PublicProjectDto[] }>;
  showProject(projectId: string, context: ControlCallerContext): Promise<PublicProjectDto>;
  listWorktrees(
    selector: ControlProjectSelector,
    context: ControlCallerContext,
  ): Promise<{ worktrees: PublicWorktreeDto[] }>;
  showWorktree(worktreeId: string, context: ControlCallerContext): Promise<PublicWorktreeDto>;
  listCollections(
    selector: ControlProjectSelector,
    context: ControlCallerContext,
  ): Promise<{ projectId: string; collections: PublicCollectionDto[] }>;
  createWorktree(
    request: {
      selector: ControlProjectSelector;
      branch: string;
      startPoint: string;
      source?: WorktreeCreationSource;
      title?: string;
      collectionId?: string;
    },
    context: ControlCallerContext,
  ): Promise<PublicCreatedWorktreeDto>;
  moveWorktree(
    worktreeId: string,
    collectionId: string | null,
    context: ControlCallerContext,
  ): Promise<PublicMovedWorktreeDto>;
  viewFile(request: ControlFileViewRequest, context: ControlCallerContext): Promise<PublicFileViewDto>;
  setWorktreeArchived(
    worktreeId: string,
    archived: boolean,
    context: ControlCallerContext,
  ): Promise<PublicWorktreeArchiveDto>;
  listSessions(
    worktreeId: string,
    context: ControlCallerContext,
  ): Promise<{ sessions: PublicSessionDto[] }>;
  showSession(sessionId: string, context: ControlCallerContext): Promise<PublicSessionDto>;
  searchSessions(
    request: {
      query: string;
      selector?: ControlProjectSelector;
      includeArchived: boolean;
      limit?: number;
    },
    context: ControlCallerContext,
  ): Promise<{ sessions: PublicSessionSearchResultDto[]; total: number; truncated: boolean }>;
  openSession(sessionId: string, context: ControlCallerContext): Promise<PublicOpenedSessionDto>;
  renameSession(
    sessionId: string,
    title: string,
    context: ControlCallerContext,
  ): Promise<PublicRenamedSessionDto>;
  deleteSession(sessionId: string, context: ControlCallerContext): Promise<PublicDeletedSessionDto>;
  archiveSession(sessionId: string, context: ControlCallerContext): Promise<PublicArchivedSessionDto>;
  unarchiveSession(
    sessionId: string,
    context: ControlCallerContext,
  ): Promise<{ sessionId: string; archived: false }>;
  createSession(
    request: ControlSessionCreationRequest,
    context: ControlCallerContext,
  ): Promise<PublicSessionDto>;
  startSession(
    request: ControlSessionStartRequest,
    context: ControlCallerContext,
  ): Promise<{ session: PublicSessionDto; terminalId: string }>;
  launchSession(
    request: ControlSessionLaunchRequest,
    context: ControlCallerContext,
  ): Promise<{ session: PublicSessionDto; terminalId: string }>;
  readSession(
    sessionId: string,
    context: ControlCallerContext,
  ): Promise<TerminalSessionSnapshot>;
  waitForSession(
    request: ControlSessionWaitRequest,
    context: ControlCallerContext,
  ): Promise<TerminalSessionSnapshot>;
  promptSession(
    request: ControlSessionPromptRequest,
    context: ControlCallerContext,
  ): Promise<TerminalSessionSnapshot>;
  sendSessionKeys(
    request: ControlSessionKeysRequest,
    context: ControlCallerContext,
  ): Promise<TerminalSessionSnapshot>;
  stopSession(
    sessionId: string,
    context: ControlCallerContext,
  ): Promise<TerminalSessionSnapshot>;
}

export class ControlOperationError extends Error {
  constructor(
    readonly code: ControlErrorCode,
    message: string,
    readonly httpStatus: number,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = 'ControlOperationError';
  }
}

export class ControlSessionStartError extends ControlOperationError {
  constructor(
    code: ControlErrorCode,
    message: string,
    httpStatus: number,
    details: Record<string, unknown>,
    readonly runtimeState: TerminalLaunchRuntimeState = 'unowned',
  ) {
    super(code, message, httpStatus, details);
    this.name = 'ControlSessionStartError';
  }

  get runtimeSpawned(): boolean {
    return this.runtimeState === 'spawned';
  }

  get runtimeOwned(): boolean {
    return this.runtimeState !== 'unowned';
  }
}

function requireArchiver(archiver: ControlArchiver | undefined): ControlArchiver {
  if (!archiver) {
    throw new ControlOperationError(
      'INSTANCE_UNAVAILABLE', 'This Tessera runtime cannot change archive states.', 503,
    );
  }
  return archiver;
}

export function createControlService(options: {
  appVersion: string;
  runtimeId: string;
  projects: ControlProjectSource;
  worktrees: ControlWorktreeSource;
  worktreeCreator?: ControlWorktreeCreator;
  collections?: ControlCollectionSource;
  worktreeCollectionMover?: ControlWorktreeCollectionMover;
  archiver?: ControlArchiver;
  fileViewer?: ControlFileViewer;
  sessions?: ControlSessionSource;
  sessionMutator?: ControlSessionMutator;
  sessionObserver?: ControlSessionObserver;
  sessionController?: ControlSessionRuntimeController;
  sessionCatalog?: ControlSessionCatalog;
  sessionOpener?: ControlSessionOpener;
  sessionRenamer?: ControlSessionRenamer;
  sessionNotifier?: ControlSessionNotifier;
  sessionProgress?: (id: string, patch?: SessionProgressPatch) => Promise<SessionProgress>;
}): ControlService {
  const {
    appVersion,
    runtimeId,
    projects,
    worktrees,
    worktreeCreator,
    collections,
    worktreeCollectionMover,
    archiver,
    fileViewer,
    sessions,
    sessionMutator,
    sessionObserver,
    sessionController,
    sessionCatalog,
    sessionOpener,
    sessionRenamer,
  } = options;

  return {
    async status(context) {
      return {
        appVersion,
        controlVersion: CONTROL_API_VERSION,
        instanceId: runtimeId,
        connectionState: 'connected',
        callerContext: publicCallerContext(context),
      };
    },

    async listProjects(context) {
      return {
        projects: projects.list().map((project) => toPublicProject(project, context)),
      };
    },

    async showProject(projectId, context) {
      const project = projects.get(projectId);
      if (!project) {
        throw new ControlOperationError(
          'PROJECT_NOT_FOUND',
          'The requested Project does not exist.',
          404,
          { projectId },
        );
      }
      return toPublicProject(project, context);
    },

    async listWorktrees(selector, context) {
      const projectId = resolveSelectedProjectId(selector, context);
      if (!projects.get(projectId)) {
        throw new ControlOperationError(
          'PROJECT_NOT_FOUND',
          'The requested Project does not exist.',
          404,
          { projectId },
        );
      }
      return {
        worktrees: (await worktrees.list(projectId)).map((worktree) => (
          toPublicWorktree(worktree, context)
        )),
      };
    },

    async showWorktree(worktreeId, context) {
      const worktree = worktrees.get(worktreeId);
      if (!worktree) {
        throw new ControlOperationError(
          'WORKTREE_NOT_FOUND',
          'The requested Worktree does not exist.',
          404,
          { worktreeId },
        );
      }
      return toPublicWorktree(worktree, context);
    },

    async listCollections(selector, context) {
      const projectId = resolveSelectedProjectId(selector, context);
      if (!projects.get(projectId)) {
        throw new ControlOperationError(
          'PROJECT_NOT_FOUND',
          'The requested Project does not exist.',
          404,
          { projectId },
        );
      }
      return {
        projectId,
        collections: requireCollections(collections).list(projectId).map((collection) => ({
          collectionId: collection.collectionId,
          label: collection.label,
          color: collection.color,
        })),
      };
    },

    async moveWorktree(worktreeId, collectionId) {
      const source = requireCollections(collections);
      if (!worktreeCollectionMover) {
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE',
          'This Tessera runtime cannot move Worktrees.',
          503,
        );
      }
      const worktree = requireWorktree(worktrees, worktreeId);
      if (collectionId !== null) {
        requireProjectCollection(source, worktree.projectId, collectionId);
      }
      await worktreeCollectionMover.move(worktreeId, collectionId);
      return { worktreeId, collectionId };
    },

    async viewFile(request, context) {
      if (!context.sessionId) {
        throw new ControlOperationError(
          'CALLER_CONTEXT_UNAVAILABLE', 'A managed caller Session is required.', 400,
        );
      }
      if (!fileViewer) {
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE', 'This Tessera runtime cannot show files.', 503,
        );
      }
      return fileViewer.show({ ...request, sessionId: context.sessionId });
    },

    async setWorktreeArchived(worktreeId, archived) {
      await requireArchiver(archiver).setWorktreeArchived(worktreeId, archived);
      return { worktreeId, archived };
    },

    async createWorktree(request, context) {
      if (!request.branch || !request.branch.trim()) {
        throw new ControlOperationError(
          'BRANCH_REQUIRED',
          'A new Worktree branch is required.',
          400,
        );
      }
      if (!request.startPoint || !request.startPoint.trim()) {
        throw new ControlOperationError(
          'START_POINT_REQUIRED',
          'A Worktree start point is required.',
          400,
        );
      }
      if (request.title !== undefined && !request.title.trim()) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          'A Worktree title must not be empty.',
          400,
        );
      }

      const projectId = resolveSelectedProjectId(request.selector, context);
      const project = projects.get(projectId);
      if (!project) {
        throw new ControlOperationError(
          'PROJECT_NOT_FOUND',
          'The requested Project does not exist.',
          404,
          { projectId },
        );
      }
      // Checked before anything is created so a wrong ID never leaves a stray Worktree.
      if (request.collectionId !== undefined) {
        requireProjectCollection(
          requireCollections(collections),
          projectId,
          request.collectionId,
        );
      }
      const compatibility = validateProjectEnvironment(
        project.decodedPath,
        context.agentEnvironment,
      );
      if (!compatibility.ok) {
        throw new ControlOperationError(
          'PROJECT_ENVIRONMENT_MISMATCH',
          compatibility.error ?? 'The Project is not compatible with the caller environment.',
          400,
          {
            projectId,
            agentEnvironment: context.agentEnvironment,
            filesystemKind: compatibility.filesystemKind,
          },
        );
      }
      if (!worktreeCreator) {
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE',
          'This Tessera runtime cannot create Worktrees.',
          503,
        );
      }

      let created: ControlCreatedWorktreeRecord;
      try {
        created = await worktreeCreator.create({
          project,
          branch: request.branch,
          startPoint: request.startPoint,
          ...(request.source === undefined ? {} : { source: request.source }),
          ...(request.title === undefined ? {} : { title: request.title }),
          ...(request.collectionId === undefined ? {} : { collectionId: request.collectionId }),
        });
      } catch (error) {
        if (!(error instanceof ControlWorktreeCreationError)) throw error;
        const details = error.worktree && error.startPoint
          ? {
              ...error.details,
              worktree: {
                ...toPublicWorktree(error.worktree, context),
                startPoint: error.startPoint,
              },
            }
          : error.details;
        throw new ControlOperationError(error.code, error.message, error.httpStatus, details);
      }
      return {
        ...toPublicWorktree(created.worktree, context),
        startPoint: created.startPoint,
      };
    },

    async listSessions(worktreeId) {
      requireWorktree(worktrees, worktreeId);
      const support = requireSessionSupport(sessions, sessionMutator);
      return {
        sessions: support.sessions.list(worktreeId).map(toPublicSession),
      };
    },

    async showSession(sessionId) {
      const support = requireSessionSupport(sessions, sessionMutator);
      return toPublicSession(requireSession(support.sessions, sessionId));
    },

    async searchSessions(request, context) {
      if (!sessionCatalog) {
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE',
          'This Tessera runtime cannot search Sessions.',
          503,
        );
      }
      const limit = request.limit ?? CONTROL_SESSION_SEARCH_DEFAULT_LIMIT;
      if (!Number.isInteger(limit) || limit < 1 || limit > CONTROL_SESSION_SEARCH_MAX_LIMIT) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          `The Session search limit must be an integer from 1 to ${CONTROL_SESSION_SEARCH_MAX_LIMIT}.`,
          400,
        );
      }
      if (request.query.length > 512 || /[\u0000-\u001f\u007f]/.test(request.query)) {
        throw new ControlOperationError('INVALID_USAGE', 'The Session search query is invalid.', 400);
      }
      let projectId: string | undefined;
      if (request.selector) {
        projectId = resolveSelectedProjectId(request.selector, context);
        if (!projects.get(projectId)) {
          throw new ControlOperationError(
            'PROJECT_NOT_FOUND',
            'The requested Project does not exist.',
            404,
            { projectId },
          );
        }
      }
      const result = sessionCatalog.search({
        query: request.query,
        ...(projectId === undefined ? {} : { projectId }),
        includeArchived: request.includeArchived,
        limit,
      });
      return {
        sessions: result.sessions.map((session) => ({ ...session })),
        total: result.total,
        truncated: result.total > result.sessions.length,
      };
    },

    async openSession(sessionId) {
      if (!sessionCatalog || !sessionOpener) {
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE',
          'This Tessera runtime cannot open Sessions.',
          503,
        );
      }
      if (!sessionCatalog.get(sessionId)) {
        throw new ControlOperationError(
          'SESSION_NOT_FOUND',
          'The requested Session does not exist.',
          404,
          { sessionId },
        );
      }
      const outcome = await sessionOpener.open(sessionId);
      if (outcome.openedClients === 0) {
        throw new ControlOperationError(
          'UI_UNAVAILABLE',
          outcome.deliveredClients === 0
            ? 'No Tessera window is connected to show the Session.'
            : 'No visible Tessera window showed the Session.',
          409,
          { sessionId, deliveredClients: outcome.deliveredClients },
        );
      }
      return { sessionId, opened: true, openedClients: outcome.openedClients };
    },

    async notify(body, context) {
      if (!options.sessionNotifier) throw new ControlOperationError('INSTANCE_UNAVAILABLE', 'Messages to the user are unavailable.', 503);
      const message = typeof body.message === 'string' ? body.message.replace(/\r\n?/g, '\n').trim() : '';
      if (!message || message.length > MAX_NOTIFICATION_CHARS || /[^\P{Cc}\n\t]/u.test(message)) {
        throw new ControlOperationError(
          'INVALID_USAGE', `A message must be plain text of 1-${MAX_NOTIFICATION_CHARS} characters.`, 400,
        );
      }
      if (context.sessionId) {
        await options.sessionNotifier.notify({ sessionId: context.sessionId }, message);
        return { sessionId: context.sessionId, sent: true };
      }
      const source = typeof body.source === 'string' ? body.source.trim() : '';
      if (!source || source.length > MAX_SOURCE_CHARS || /\p{Cc}/u.test(source)) {
        throw new ControlOperationError(
          'INVALID_USAGE', `Outside a Session, say who is writing with --source (one line of 1-${MAX_SOURCE_CHARS} characters).`, 400,
        );
      }
      await options.sessionNotifier.notify({ source }, message);
      return { sessionId: null, sent: true };
    },

    async sessionProgress(context, fields) {
      if (!context.sessionId) throw new ControlOperationError('CALLER_CONTEXT_UNAVAILABLE', 'A managed caller Session is required.', 400);
      if (!options.sessionProgress) throw new ControlOperationError('INSTANCE_UNAVAILABLE', 'Session progress is unavailable.', 503);
      if (!fields) return options.sessionProgress(context.sessionId);
      const patch: SessionProgressPatch = {};
      for (const [key, value] of Object.entries(fields)) {
        if (key !== 'title' && key !== 'purpose' && key !== 'progress' && key !== 'stage' && key !== 'remaining') {
          throw new ControlOperationError('INVALID_USAGE', 'Unknown Session progress field.', 400);
        }
        const limit = key === 'title' ? 55 : 140;
        if (typeof value !== 'string' || Array.from(value.trim()).length > limit ||
            /\p{Cc}/u.test(value) || (key === 'title' && !value.trim())) {
          throw new ControlOperationError('INVALID_USAGE', `Invalid ${key} (maximum ${limit} characters).`, 400);
        }
        patch[key] = value.trim();
      }
      if (!Object.keys(patch).length) throw new ControlOperationError('INVALID_USAGE', 'Supply at least one progress field.', 400);
      return options.sessionProgress(context.sessionId, patch);
    },

    async renameSession(sessionId, title) {
      if (!sessionCatalog || !sessionRenamer) {
        throw new ControlOperationError(
          'INSTANCE_UNAVAILABLE',
          'This Tessera runtime cannot rename Sessions.',
          503,
        );
      }
      const trimmed = title.trim();
      if (!trimmed || /[\u0000-\u001f\u007f]/.test(trimmed)) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          'A Session title must be a non-empty single line.',
          400,
        );
      }
      if (trimmed.length > CONTROL_SESSION_TITLE_MAX_LENGTH) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          `A Session title must be at most ${CONTROL_SESSION_TITLE_MAX_LENGTH} characters.`,
          400,
        );
      }
      if (!sessionCatalog.get(sessionId)) {
        throw new ControlOperationError(
          'SESSION_NOT_FOUND',
          'The requested Session does not exist.',
          404,
          { sessionId },
        );
      }
      await sessionRenamer.rename(sessionId, trimmed);
      return { sessionId, title: trimmed };
    },

    async archiveSession(sessionId) {
      const support = requireSessionSupport(sessions, sessionMutator);
      requireSession(support.sessions, sessionId, { includeArchived: true });
      await support.mutator.archive(sessionId);
      return { sessionId, archived: true, worktreeRemoved: false };
    },

    async unarchiveSession(sessionId) {
      await requireArchiver(archiver).unarchiveSession(sessionId);
      return { sessionId, archived: false };
    },

    async deleteSession(sessionId) {
      const support = requireSessionSupport(sessions, sessionMutator);
      requireSession(support.sessions, sessionId, { includeArchived: true });
      await support.mutator.delete(sessionId);
      return { sessionId, deleted: true, worktreeRemoved: false };
    },

    async createSession(request) {
      requireWorktree(worktrees, request.worktreeId);
      const support = requireSessionSupport(sessions, sessionMutator);
      validateSessionCreationRequest(request);
      return toPublicSession(await support.mutator.create(request));
    },

    async startSession(request) {
      const support = requireSessionSupport(sessions, sessionMutator);
      const session = requireSession(support.sessions, request.sessionId);
      const launched = await support.mutator.start(request);
      return { session: toPublicSession(session), terminalId: launched.terminalId };
    },

    async launchSession(request) {
      requireWorktree(worktrees, request.worktreeId);
      const support = requireSessionSupport(sessions, sessionMutator);
      validateSessionCreationRequest(request);
      const created = await support.mutator.create(request);
      try {
        const launched = await support.mutator.start({
          sessionId: created.sessionId,
          initialPrompt: request.initialPrompt,
          allowPreparationFailure: request.allowPreparationFailure,
        });
        return { session: toPublicSession(created), terminalId: launched.terminalId };
      } catch (error) {
        if (!(error instanceof ControlSessionStartError) || !error.runtimeOwned) {
          await support.mutator.removeCreated(created.sessionId);
        }
        throw error;
      }
    },

    async readSession(sessionId) {
      const observer = requireSessionObserver(sessions, sessionObserver);
      requireSession(observer.sessions, sessionId);
      return observer.observer.read(sessionId);
    },

    async waitForSession(request) {
      const observer = requireSessionObserver(sessions, sessionObserver);
      requireSession(observer.sessions, request.sessionId);
      const timeoutSeconds = request.timeoutSeconds ?? 600;
      if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3_600) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          'The Session wait timeout must be an integer from 1 to 3600 seconds.',
          400,
        );
      }
      if (!isSessionWaitCondition(request.condition)) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          'The Session wait condition is not supported.',
          400,
        );
      }
      return observer.observer.wait(
        request.sessionId,
        request.condition,
        timeoutSeconds * 1_000,
      );
    },

    async promptSession(request) {
      const controller = requireSessionController(sessions, sessionController);
      requireSession(controller.sessions, request.sessionId);
      if (!request.text.trim()) {
        throw new ControlOperationError(
          'INPUT_NOT_ACCEPTED',
          'The Session prompt must not be empty.',
          409,
          { sessionId: request.sessionId },
        );
      }
      return controller.controller.prompt(request.sessionId, request.text);
    },

    async sendSessionKeys(request) {
      const controller = requireSessionController(sessions, sessionController);
      requireSession(controller.sessions, request.sessionId);
      if (request.keys.length === 0 || !request.keys.every(isTerminalNamedKey)) {
        throw new ControlOperationError(
          'INVALID_USAGE',
          'At least one supported Session key is required.',
          400,
        );
      }
      return controller.controller.sendKeys(request.sessionId, request.keys);
    },

    async stopSession(sessionId) {
      const controller = requireSessionController(sessions, sessionController);
      requireSession(controller.sessions, sessionId);
      return controller.controller.stop(sessionId);
    },
  };
}

function requireWorktree(
  worktrees: ControlWorktreeSource,
  worktreeId: string,
): ControlWorktreeRecord {
  const worktree = worktrees.get(worktreeId);
  if (worktree) return worktree;
  throw new ControlOperationError(
    'WORKTREE_NOT_FOUND',
    'The requested Worktree does not exist.',
    404,
    { worktreeId },
  );
}

function requireCollections(
  collections: ControlCollectionSource | undefined,
): ControlCollectionSource {
  if (collections) return collections;
  throw new ControlOperationError(
    'INSTANCE_UNAVAILABLE',
    'This Tessera runtime cannot read Collections.',
    503,
  );
}

function requireProjectCollection(
  collections: ControlCollectionSource,
  projectId: string,
  collectionId: string,
): void {
  if (collections.exists(projectId, collectionId)) return;
  throw new ControlOperationError(
    'COLLECTION_NOT_FOUND',
    'The requested Collection does not exist in this Project.',
    404,
    { collectionId, projectId },
  );
}

function requireSessionSupport(
  sessions: ControlSessionSource | undefined,
  sessionMutator: ControlSessionMutator | undefined,
): { sessions: ControlSessionSource; mutator: ControlSessionMutator } {
  if (sessions && sessionMutator) return { sessions, mutator: sessionMutator };
  throw new ControlOperationError(
    'INSTANCE_UNAVAILABLE',
    'This Tessera runtime cannot operate Sessions.',
    503,
  );
}

function requireSessionObserver(
  sessions: ControlSessionSource | undefined,
  sessionObserver: ControlSessionObserver | undefined,
): { sessions: ControlSessionSource; observer: ControlSessionObserver } {
  if (sessions && sessionObserver) return { sessions, observer: sessionObserver };
  throw new ControlOperationError(
    'INSTANCE_UNAVAILABLE',
    'This Tessera runtime cannot observe Sessions.',
    503,
  );
}

function requireSessionController(
  sessions: ControlSessionSource | undefined,
  sessionController: ControlSessionRuntimeController | undefined,
): { sessions: ControlSessionSource; controller: ControlSessionRuntimeController } {
  if (sessions && sessionController) return { sessions, controller: sessionController };
  throw new ControlOperationError(
    'INSTANCE_UNAVAILABLE',
    'This Tessera runtime cannot control Sessions.',
    503,
  );
}

function isSessionWaitCondition(value: unknown): value is TerminalSessionWaitCondition {
  return value === 'running'
    || value === 'turn-complete'
    || value === 'input-required'
    || value === 'runtime-exit';
}

function requireSession(
  sessions: ControlSessionSource,
  sessionId: string,
  options?: { includeArchived?: boolean },
): ControlSessionRecord {
  const session = sessions.get(sessionId, options);
  if (session) return session;
  throw new ControlOperationError(
    'SESSION_NOT_FOUND',
    'The requested Session does not exist.',
    404,
    { sessionId },
  );
}

function validateSessionCreationRequest(
  request: Pick<
    ControlSessionCreationRequest,
    'provider' | 'title' | 'model' | 'reasoningEffort' | 'serviceTier'
  >,
): void {
  if (!request.provider.trim()) {
    throw new ControlOperationError(
      'PROVIDER_NOT_SUPPORTED',
      'An explicit supported provider is required.',
      400,
    );
  }
  if (request.title !== undefined && !request.title.trim()) {
    throw new ControlOperationError('INVALID_USAGE', 'A Session title must not be empty.', 400);
  }
  const provider = request.provider.trim();
  if (
    (request.model !== undefined || request.reasoningEffort !== undefined)
    && provider !== 'claude-code'
    && provider !== 'codex'
  ) {
    throw new ControlOperationError(
      'INVALID_USAGE',
      'Session model and effort selection is supported only for Claude Code and Codex.',
      400,
    );
  }
  if (request.serviceTier !== undefined && provider !== 'codex') {
    throw new ControlOperationError(
      'INVALID_USAGE',
      'Session fast mode selection is supported only for Codex.',
      400,
    );
  }
  if (request.serviceTier !== undefined && !isControlCodexServiceTier(request.serviceTier)) {
    throw new ControlOperationError('INVALID_USAGE', 'The Session fast mode is invalid.', 400);
  }
  validateSessionSelectionValue(request.model, 'model', 512);
  validateSessionSelectionValue(request.reasoningEffort, 'effort', 64);
}

function validateSessionSelectionValue(
  value: string | undefined,
  label: 'model' | 'effort',
  maxLength: number,
): void {
  if (value === undefined) return;
  if (!value.trim() || value.length > maxLength || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ControlOperationError(
      'INVALID_USAGE',
      `The Session ${label} is invalid.`,
      400,
    );
  }
}

function toPublicSession(session: ControlSessionRecord): PublicSessionDto {
  return {
    sessionId: session.sessionId,
    worktreeId: session.worktreeId,
    projectId: session.projectId,
    title: session.title,
    provider: session.provider,
    ...(session.model === undefined ? {} : { model: session.model }),
    ...(session.reasoningEffort === undefined
      ? {}
      : { reasoningEffort: session.reasoningEffort }),
    ...(session.serviceTier === undefined ? {} : { serviceTier: session.serviceTier }),
    updatedAt: session.updatedAt,
  };
}

function resolveSelectedProjectId(
  selector: ControlProjectSelector,
  context: ControlCallerContext,
): string {
  if (selector.kind === 'project') return selector.projectId;
  if (context.projectId) return context.projectId;
  throw new ControlOperationError(
    'CALLER_CONTEXT_UNAVAILABLE',
    'The current Project is unavailable outside a managed caller context.',
    400,
  );
}

function publicCallerContext(
  context: ControlCallerContext,
): Omit<ControlCallerContext, 'agentEnvironment'> | null {
  const callerContext: Omit<ControlCallerContext, 'agentEnvironment'> = {};
  if (context.projectId) callerContext.projectId = context.projectId;
  if (context.sessionId) callerContext.sessionId = context.sessionId;
  if (context.worktreeId) callerContext.worktreeId = context.worktreeId;
  return Object.keys(callerContext).length > 0 ? callerContext : null;
}

function toPublicProject(
  project: ControlProjectRecord,
  context: ControlCallerContext,
): PublicProjectDto {
  const compatibility = validateProjectEnvironment(
    project.decodedPath,
    context.agentEnvironment,
  );
  return {
    id: project.id,
    displayName: project.displayName,
    path: formatPathForAgentDisplay(project.decodedPath, context.agentEnvironment),
    visible: project.visible,
    agentEnvironmentCompatibility: {
      agentEnvironment: context.agentEnvironment,
      filesystemKind: compatibility.filesystemKind,
      compatible: compatibility.ok,
    },
  };
}

function toPublicWorktree(
  worktree: ControlWorktreeRecord,
  context: ControlCallerContext,
): PublicWorktreeDto {
  return {
    worktreeId: worktree.worktreeId,
    projectId: worktree.projectId,
    title: worktree.title,
    branch: worktree.branch,
    path: worktree.filesystemPath === null
      ? null
      : formatPathForAgentDisplay(worktree.filesystemPath, context.agentEnvironment),
    preparation: {
      status: worktree.preparationStatus,
      phase: worktree.preparationPhase,
      afterRunning: worktree.preparationStatus === 'running'
        && worktree.preparationPhase === 'after',
    },
    collectionId: worktree.collectionId ?? null,
    sessions: worktree.sessions.map((session) => ({ ...session })),
  };
}
