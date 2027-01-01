import type { StoredDecision } from './store';
import { escapeHtml } from './telegram-format';
import type { TelegramTexts } from './telegram-texts';
import type { MasterJobPhase, MasterJobView, MasterPullRequest, MasterState } from './types';

const MAX_LINE_CHARS = 140;
const MAX_JOBS = 12;
const MAX_FINISHED = 3;
const FINISHED_FOR_MS = 24 * 60 * 60_000;
const URGENCY: MasterJobPhase[] = ['needs_user', 'idle', 'working', 'checking', 'watching'];

/** The one message that always shows how things stand. Its first line is all a pinned bar has room for. */
export function renderBoard(state: MasterState, texts: TelegramTexts, now = Date.now()): string {
  const active = state.jobs.filter((job) => job.state === 'active')
    .sort((a, b) => URGENCY.indexOf(a.phase) - URGENCY.indexOf(b.phase));
  const finished = state.jobs
    .filter((job) => job.state === 'done' && !job.putAway && job.updatedAt > now - FINISHED_FOR_MS)
    .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_FINISHED);
  const loose = state.decisions.filter((decision) => !decision.jobId);
  const waiting = state.decisions.length + active
    .reduce((sum, job) => sum + job.tasks.filter((task) => task.permission).length, 0);
  return [
    active.length + waiting === 0 ? texts.noWork : `<b>${[
      waiting > 0 && `${texts.phases.needs_user} ${waiting}`,
      active.length > 0 && `${texts.active} ${active.length}`,
    ].filter(Boolean).join(' · ')}</b>`,
    ...loose.map((decision) => `🟠 ${line(decision.question)}`),
    ...active.slice(0, MAX_JOBS).map((job) => renderJob(job, state, texts)),
    active.length > MAX_JOBS && `+${active.length - MAX_JOBS}`,
    finished.map((job) => `✅ ${line(job.title)}`).join('\n'),
  ].filter(Boolean).join('\n\n');
}

export function renderOfflineBoard(state: MasterState, texts: TelegramTexts): string {
  return [
    `<b>${texts.offline}</b>`,
    state.jobs.filter((job) => job.state === 'active').slice(0, MAX_JOBS)
      .map((job) => `⚪ ${line(job.title)}`).join('\n'),
  ].filter(Boolean).join('\n\n');
}

function renderJob(job: MasterJobView, state: MasterState, texts: TelegramTexts): string {
  const working = job.tasks.filter((task) => task.state === 'running').at(-1);
  const isTroubled = working?.health && working.health.state !== 'on_track';
  const pullRequest = job.tasks.map((task) => task.facts?.pullRequest).filter(Boolean).at(-1);
  const detail = job.phase === 'needs_user'
    ? state.decisions.find((decision) => decision.jobId === job.id)?.question
      ?? job.tasks.find((task) => task.permission)?.permission?.text
    : working ? working.health?.headline || working.stage || job.next : job.next;
  const mark = job.phase === 'needs_user' || isTroubled ? '🟠' : job.phase === 'idle' ? '⚪' : '🔵';
  return [
    `${mark} <b>${line(job.title)}</b> · ${texts.phases[job.phase]}`,
    detail && line(detail),
    pullRequest && renderPullRequest(pullRequest, texts),
  ].filter(Boolean).join('\n');
}

function renderPullRequest(pullRequest: MasterPullRequest, texts: TelegramTexts): string {
  const condition = pullRequest.state !== 'open' ? pullRequest.state
    : pullRequest.conflict ? 'conflict'
      : pullRequest.checks === 'none' ? null : pullRequest.checks;
  return `<a href="${escapeHtml(pullRequest.url).replace(/"/g, '&quot;')}">PR #${pullRequest.number}</a>${condition ? ` ${texts.pullRequest[condition]}` : ''}`;
}

function line(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return escapeHtml(flat.length > MAX_LINE_CHARS ? `${flat.slice(0, MAX_LINE_CHARS - 1)}…` : flat);
}

/** Which job a message is about, so several can share one chat. */
export function renderTitle(title: string | undefined, isDone = false): string {
  return title ? `${isDone ? '✅ ' : ''}<b>${line(title)}</b>\n` : '';
}

export function renderDecision(
  decision: StoredDecision,
  jobTitle: string | undefined,
  texts: TelegramTexts,
): string {
  const recommended = decision.options[decision.recommended ?? -1];
  return `${renderTitle(jobTitle)}${[
    `❓ ${decision.question}`,
    decision.context,
    decision.options.filter((option) => option.detail)
      .map((option) => `• ${option.label}: ${option.detail}`).join('\n'),
    recommended && [texts.recommend(recommended.label), decision.reason].filter(Boolean).join(' '),
  ].filter((part): part is string => Boolean(part)).map(escapeHtml).join('\n\n')}`;
}

export function renderSettledDecision(
  decision: StoredDecision,
  jobTitle: string | undefined,
  answer: string,
): string {
  return `${renderTitle(jobTitle)}${escapeHtml(`❓ ${decision.question}`)}\n\n${escapeHtml(answer)}`;
}
