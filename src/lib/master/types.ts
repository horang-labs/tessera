/** Shared by the server and the app; keep this file free of server imports. */
export const MASTER_MODELS = ['fable', 'opus', 'sonnet', 'haiku'] as const;
export const MASTER_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export type MasterModel = typeof MASTER_MODELS[number];
export type MasterEffort = typeof MASTER_EFFORTS[number];
export type MasterSurface = 'app' | 'telegram';

export interface MasterConfig {
  model: MasterModel;
  effort: MasterEffort;
  /** Also report finished work and questions to Telegram when the request came from the app. */
  telegramReports: boolean;
  /** Look after work unasked: Sessions that get stuck, and what happens to pull requests. */
  proactive: boolean;
}

export interface MasterEntry {
  id: string;
  at: number;
  kind: 'user' | 'master' | 'notice' | 'decision';
  text: string;
  surface?: MasterSurface;
  /** What the message refers to: the title of a job, or the question it answers. */
  about?: string;
  /** The job a message of the Master is about. */
  jobId?: string;
  pictures?: MasterPicture[];
  /** Written by a Session or a program outside Tessera, not by the Master: data, shown as it is. */
  relay?: { from: string; sessionId?: string; telegramMessageIds: number[] };
  /** Decisions only: the question's ID while it is open, then what was answered. */
  decisionId?: string;
  answer?: string;
  /** Notices about a note: the note as it was before, so the change can be undone. */
  note?: { id: string; before: MasterNote | null; undone?: boolean };
  /** Notices only: which translated line to show. `text` holds the variable part. */
  notice?: MasterNotice;
  /** Names of the tools the Master used before this answer. */
  tools?: string[];
}

/** The most one message in the app may carry. */
export const MAX_MESSAGE_CHARS = 32_000;
export const MAX_MESSAGE_PICTURES = 5;
/**
 * The API takes 5 MB of base64. Claude Code shrinks a new picture by itself but not
 * one in the history, where a larger picture would make every later answer fail.
 */
export const MAX_PICTURE_BYTES = 3_700_000;

export interface MasterPicture {
  /** Served at /api/master/pictures/<id>. */
  id: string;
  /** Empty for what the user sent. */
  caption: string;
}

export type MasterNotice =
  | 'login'
  | 'limit'
  | 'busy'
  | 'not_found'
  | 'failed'
  | 'stopped'
  | 'new_conversation'
  | 'compacted'
  | 'restarted'
  | 'paused'
  | 'permission_allowed'
  | 'permission_denied'
  | 'telegram_failed'
  | 'note_saved'
  | 'note_removed';

export interface MasterPermissionRequest {
  id: string;
  text: string;
  stateAt: number;
  /** The user cannot see here all of what they would allow, so it can only be denied. */
  truncated: boolean;
}

export type MasterTaskState = 'running' | 'done' | 'question' | 'permission' | 'stopped';

export type MasterHealthState = 'on_track' | 'struggling' | 'stuck';

/** What an outside look at a working Session found. */
export interface MasterHealth {
  state: MasterHealthState;
  headline: string;
  at: number;
}

export interface MasterPullRequest {
  number: number;
  url: string;
  state: 'open' | 'merged' | 'closed';
  draft: boolean;
  checks: 'none' | 'running' | 'passed' | 'failed';
  failedChecks: string[];
  review: 'none' | 'approved' | 'changes_requested';
  conflict: boolean;
  comments: number;
}

/** Read from Git and GitHub, not from what an agent says. */
export interface MasterFacts {
  at: number;
  commits: number;
  files: number;
  insertions: number;
  deletions: number;
  uncommitted: number;
  pullRequest?: MasterPullRequest;
}

/** One Session or web research that works on a job. */
export interface MasterTask {
  id: string;
  jobId: string;
  kind: 'session' | 'research';
  title: string;
  state: MasterTaskState;
  projectName?: string;
  branch?: string;
  provider?: string;
  createdAt: number;
  updatedAt: number;
  /** The Session's last answer, shortened. */
  lastAnswer?: string;
  permission?: MasterPermissionRequest;
  health?: MasterHealth;
  facts?: MasterFacts;
}

/** A task with the progress its own agent reports. */
export interface MasterTaskView extends MasterTask {
  stage?: string;
  progress?: string;
  remaining?: string;
}

/** One thing that has to be true for a job to be done, and what shows that it is. */
export interface MasterCriterion {
  text: string;
  evidence?: string;
  url?: string;
}

export const MASTER_JOB_EVENTS = [
  'started', 'answered', 'asked', 'decided', 'stuck', 'checks_failed', 'checks_passed',
  'reviewed', 'conflict', 'merged', 'pr_closed', 'reopened', 'done', 'dropped',
] as const;

export interface MasterJobEvent {
  at: number;
  kind: typeof MASTER_JOB_EVENTS[number];
  text?: string;
}

/** An outcome the user asked for, whatever number of Sessions it takes. */
export interface MasterJob {
  id: string;
  title: string;
  goal: string;
  criteria: MasterCriterion[];
  state: 'active' | 'done' | 'dropped';
  /** What happens next, in the Master's words. */
  next?: string;
  outcome?: string;
  /** The user has seen the outcome and put it away. */
  putAway: boolean;
  projectName?: string;
  createdAt: number;
  updatedAt: number;
  events: MasterJobEvent[];
}

/** Derived from the real state of Sessions and questions, never from what was said. */
export type MasterJobPhase =
  | 'needs_user' | 'working' | 'checking' | 'watching' | 'idle' | 'done' | 'dropped';

export interface MasterJobView extends MasterJob {
  phase: MasterJobPhase;
  tasks: MasterTaskView[];
}

export interface MasterDecisionOption {
  label: string;
  detail?: string;
}

/** Something only the user can settle. */
export interface MasterDecision {
  id: string;
  jobId?: string;
  question: string;
  context?: string;
  options: MasterDecisionOption[];
  /** Index of the option the Master would take. */
  recommended?: number;
  reason?: string;
  at: number;
}

/** A rule is passed on to every Session it applies to; a fact is for the Master alone. */
export interface MasterNote {
  id: string;
  kind: 'rule' | 'fact';
  text: string;
  projectId?: string;
  projectName?: string;
  at: number;
}

export interface MasterTelegramView {
  /** A bot is connected in Settings. */
  botUsername: string | null;
  /** The person allowed to command the Master, or null when nobody is. */
  pairedName: string | null;
  pairing: { code: string; expiresAt: number } | null;
  problem: 'conflict' | 'unauthorized' | 'unreachable' | null;
}

export interface MasterState {
  config: MasterConfig;
  running: boolean;
  /** Tool the Master is using right now. */
  activeTool: string | null;
  jobs: MasterJobView[];
  decisions: MasterDecision[];
  notes: MasterNote[];
  telegram: MasterTelegramView;
}

export interface MasterSnapshot extends MasterState {
  entries: MasterEntry[];
  /** The answer being written. */
  draft: string;
}

export type MasterServerMessage =
  | { type: 'master_update'; state: MasterState; entries: MasterEntry[] }
  | { type: 'master_draft'; text: string };
