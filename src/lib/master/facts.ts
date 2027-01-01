import { getSessionWorktreeContext } from '@/lib/db/sessions';
import { createGhRunner } from '@/lib/github/gh-cli';
import type { AgentEnvironment } from '@/lib/settings/types';
import { createGitRunner } from '@/lib/worktrees/git-runner';
import type { MasterFacts, MasterPullRequest } from './types';

const GIT_TIMEOUT_MS = 20_000;
const PULL_REQUEST_FIELDS = 'number,url,state,isDraft,reviewDecision,mergeable,headRefOid,statusCheckRollup,comments';

interface Place { workDir: string; environment: AgentEnvironment }

interface GitHubCheck {
  name?: string;
  context?: string;
  status?: string;
  conclusion?: string;
  state?: string;
}

interface GitHubPullRequest {
  number: number;
  url: string;
  state: string;
  isDraft?: boolean;
  reviewDecision?: string;
  mergeable?: string;
  headRefOid?: string;
  statusCheckRollup?: GitHubCheck[];
  comments?: unknown[];
}

async function git({ workDir, environment }: Place, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await createGitRunner(environment)(
      ['-C', workDir, ...args], { readOnly: true, timeoutMs: GIT_TIMEOUT_MS },
    );
    return stdout.trim();
  } catch {
    return null;
  }
}

function placeOf(sessionId: string, environment: AgentEnvironment): Place | null {
  const workDir = getSessionWorktreeContext(sessionId)?.workDir;
  return workDir ? { workDir, environment } : null;
}

export async function readHeadCommit(
  sessionId: string,
  environment: AgentEnvironment,
): Promise<string | undefined> {
  const place = placeOf(sessionId, environment);
  return (place && await git(place, 'rev-parse', 'HEAD')) || undefined;
}

/** What the Session really changed since `startCommit`. Null outside a repository. */
export async function readFacts(
  sessionId: string,
  environment: AgentEnvironment,
  startCommit: string | undefined,
  known?: MasterPullRequest,
): Promise<MasterFacts | null> {
  const place = placeOf(sessionId, environment);
  if (!place) return null;
  const head = await git(place, 'rev-parse', 'HEAD');
  if (!head) return null;
  const start = startCommit ?? head;
  const [status, count, stat] = await Promise.all([
    git(place, 'status', '--porcelain'),
    git(place, 'rev-list', '--count', `${start}..HEAD`),
    git(place, 'diff', '--shortstat', start),
  ]);
  const number = (pattern: RegExp) => Number(pattern.exec(stat ?? '')?.[1] ?? 0);
  const untracked = (status ?? '').split('\n').filter((line) => line.startsWith('??')).length;
  const commits = Number(count ?? 0);
  return {
    at: Date.now(),
    commits,
    files: number(/(\d+) files? changed/) + untracked,
    insertions: number(/(\d+) insertion/),
    deletions: number(/(\d+) deletion/),
    uncommitted: (status ?? '').split('\n').filter(Boolean).length,
    pullRequest: commits > 0 || known
      ? await readPullRequest(sessionId, environment, known?.number) ?? known
      : undefined,
  };
}

/**
 * The pull request of the Session's branch. Null when there is none or GitHub
 * cannot be asked. One followed already stays the one after it is merged.
 */
export async function readPullRequest(
  sessionId: string,
  environment: AgentEnvironment,
  knownNumber?: number,
): Promise<MasterPullRequest | null> {
  const place = placeOf(sessionId, environment);
  const branch = place && await git(place, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (!branch || branch === 'HEAD') return null;
  const result = await createGhRunner(environment)([
    'pr', 'list', '--head', branch, '--state', 'all', '--limit', '10', '--json', PULL_REQUEST_FIELDS,
  ], { cwd: place.workDir });
  if (result.exitCode !== 0) return null;
  let found: GitHubPullRequest[];
  try {
    found = JSON.parse(result.stdout) as GitHubPullRequest[];
  } catch {
    return null;
  }
  const commit = await git(place, 'rev-parse', 'HEAD');
  // A branch name used before may still carry an older, closed pull request.
  const current = found.find((item) => item.state === 'OPEN')
    ?? found.find((item) => item.number === knownNumber || item.headRefOid === commit);
  return current ? summarizePullRequest(current) : null;
}

export function summarizePullRequest(value: GitHubPullRequest): MasterPullRequest {
  const checks = value.statusCheckRollup ?? [];
  const failed = checks.filter((check) => (
    /^(FAILURE|TIMED_OUT|STARTUP_FAILURE|ACTION_REQUIRED|CANCELLED|ERROR)$/.test(check.conclusion || check.state || '')
  ));
  const running = checks.some((check) => (
    check.status ? check.status !== 'COMPLETED' : /^(PENDING|EXPECTED)$/.test(check.state ?? '')
  ));
  return {
    number: value.number,
    url: value.url,
    state: value.state === 'MERGED' ? 'merged' : value.state === 'OPEN' ? 'open' : 'closed',
    draft: value.isDraft === true,
    // A failure is worth knowing before the remaining checks end.
    checks: failed.length > 0 ? 'failed' : running ? 'running' : checks.length > 0 ? 'passed' : 'none',
    failedChecks: failed.map((check) => check.name || check.context || '').filter(Boolean).slice(0, 10),
    review: value.reviewDecision === 'APPROVED' ? 'approved'
      : value.reviewDecision === 'CHANGES_REQUESTED' ? 'changes_requested' : 'none',
    conflict: value.mergeable === 'CONFLICTING',
    comments: value.comments?.length ?? 0,
  };
}

export type PullRequestChange =
  | 'checks_failed' | 'checks_passed' | 'reviewed' | 'conflict' | 'merged' | 'pr_closed';

/** What happened between two looks that someone has to act on or know about. */
export function comparePullRequests(before: MasterPullRequest, after: MasterPullRequest): PullRequestChange[] {
  if (after.state !== before.state) {
    return after.state === 'merged' ? ['merged'] : after.state === 'closed' ? ['pr_closed'] : [];
  }
  const changes: PullRequestChange[] = [];
  if (after.checks === 'failed' && before.checks !== 'failed') changes.push('checks_failed');
  if (after.checks === 'passed' && before.checks !== 'passed') changes.push('checks_passed');
  if ((after.review !== before.review && after.review !== 'none') || after.comments > before.comments) {
    changes.push('reviewed');
  }
  if (after.conflict && !before.conflict) changes.push('conflict');
  return changes;
}

export function describeFacts(facts: MasterFacts): string {
  const { pullRequest: pr } = facts;
  return [
    facts.commits > 0 ? `${facts.commits} new commits` : 'no new commits',
    facts.files > 0
      ? `${facts.files} files changed (+${facts.insertions} -${facts.deletions})`
      : 'no files changed',
    ...(facts.uncommitted > 0 ? [`${facts.uncommitted} uncommitted files`] : []),
    ...(pr ? [describePullRequest(pr)] : []),
  ].join(', ');
}

export function describePullRequest(pr: MasterPullRequest): string {
  return [
    `PR #${pr.number} ${pr.draft ? 'draft' : pr.state} ${pr.url}`,
    `checks ${pr.checks}${pr.failedChecks.length > 0 ? ` (${pr.failedChecks.join(', ')})` : ''}`,
    ...(pr.review !== 'none' ? [pr.review.replace('_', ' ')] : []),
    ...(pr.conflict ? ['has merge conflicts'] : []),
    ...(pr.comments > 0 ? [`${pr.comments} comments`] : []),
  ].join(', ');
}

/** The changes themselves, for judging them. */
export async function readChanges(
  sessionId: string,
  environment: AgentEnvironment,
  startCommit: string | undefined,
): Promise<string> {
  const place = placeOf(sessionId, environment);
  if (!place) throw new Error('This Session has no folder.');
  const start = startCommit ?? 'HEAD';
  const [log, status, diff] = await Promise.all([
    git(place, 'log', '--oneline', '-20', `${start}..HEAD`),
    git(place, 'status', '--short'),
    git(place, 'diff', '--stat', '--patch', start),
  ]);
  if (diff === null) throw new Error('The changes could not be read.');
  return [
    `Commits:\n${log || '(none)'}`,
    `Uncommitted:\n${status || '(none)'}`,
    `Diff:\n${diff || '(none)'}`,
  ].join('\n\n');
}
