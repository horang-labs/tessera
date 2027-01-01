'use client';

import type { ReactNode } from 'react';
import { ArrowLeft, Check, Circle, ExternalLink } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import type { MasterCriterion, MasterJobView, MasterSnapshot, MasterTaskView } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET, PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { JobPhaseLabel } from './master-board';
import { DecisionCard, PermissionCard } from './master-decisions';
import { MasterFactsLine } from './master-facts';
import { formatAgo, useNow } from './master-time';

/** What was asked, what shows it is done, who works on it, and what happened so far. */
export function MasterJobDetail({ job, snapshot, onBack, onOpenSession }: {
  job: MasterJobView;
  snapshot: MasterSnapshot;
  onBack: () => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t, language } = useI18n();
  const now = useNow();
  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="master-job-detail">
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-6 px-5 py-5 max-sm:px-4 max-sm:py-3">
        <header>
          <button
            {...telemetryClickAttributes('master.job.back', 'master')}
            type="button"
            onClick={onBack}
            className={cn('-ml-1 flex items-center gap-1 p-1 text-xs text-(--text-muted) hover:text-(--text-primary)', PHONE_TOUCH_TARGET_HEIGHT)}
          >
            <ArrowLeft className="h-3.5 w-3.5" />
            {t('master.backToBoard')}
          </button>
          <div className="mt-2 flex items-start gap-3">
            <h3 className="min-w-0 flex-1 break-words text-lg font-semibold leading-6 text-(--text-primary)">{job.title}</h3>
            <span className="mt-1"><JobPhaseLabel job={job} /></span>
          </div>
          <p className="mt-1.5 whitespace-pre-wrap break-words text-sm leading-6 text-(--text-secondary)">{job.goal}</p>
        </header>

        {job.outcome && (
          <Block title={t(job.state === 'done' ? 'master.outcome' : 'master.dropReason')}>
            <p className="break-words text-sm leading-6 text-(--text-primary)">{job.outcome}</p>
          </Block>
        )}

        {snapshot.decisions.filter((decision) => decision.jobId === job.id).map((decision) => (
          <DecisionCard key={decision.id} decision={decision} />
        ))}
        {job.tasks.flatMap((task) => task.permission ? [(
          <PermissionCard
            key={task.permission.id}
            permission={task.permission}
            title={task.title}
            onOpenSession={() => onOpenSession(task.id)}
          />
        )] : [])}

        {job.criteria.length > 0 && (
          <Block title={t('master.criteria')}>
            <ul className="flex flex-col gap-2.5">
              {job.criteria.map((criterion) => <Criterion key={criterion.text} criterion={criterion} />)}
            </ul>
          </Block>
        )}

        {job.state === 'active' && job.next && (
          <Block title={t('master.next')}>
            <p className="break-words text-sm text-(--text-primary)">{job.next}</p>
          </Block>
        )}

        {job.tasks.length > 0 && (
          <Block title={t('master.workers')}>
            <ul className="divide-y divide-(--divider) overflow-hidden rounded-xl border border-(--divider) bg-(--input-bg)">
              {[...job.tasks].reverse().map((task) => (
                <Worker key={task.id} task={task} now={now} onOpen={() => onOpenSession(task.id)} />
              ))}
            </ul>
          </Block>
        )}

        {job.events.length > 0 && (
          <Block title={t('master.history')}>
            <ol className="flex flex-col gap-1.5 text-xs text-(--text-secondary)">
              {[...job.events].reverse().map((event) => (
                <li key={`${event.at}-${event.kind}`} className="flex gap-3">
                  <time className="w-16 shrink-0 text-(--text-muted)">{formatAgo(event.at, now, language)}</time>
                  <span className="min-w-0 break-words">
                    {t(`master.events.${event.kind}`)}
                    {event.text && <span className="text-(--text-muted)"> · {event.text}</span>}
                  </span>
                </li>
              ))}
            </ol>
          </Block>
        )}
      </div>
    </div>
  );
}

function Block({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section>
      <h4 className="mb-2 text-xs font-medium text-(--text-muted)">{title}</h4>
      {children}
    </section>
  );
}

function Criterion({ criterion }: { criterion: MasterCriterion }) {
  const { t } = useI18n();
  return (
    <li className="flex gap-2.5">
      {criterion.evidence
        ? <Check className="mt-0.5 h-4 w-4 shrink-0 text-(--success)" aria-label={t('master.confirmed')} />
        : <Circle className="mt-0.5 h-4 w-4 shrink-0 text-(--text-muted)" aria-label={t('master.notConfirmed')} />}
      <div className="min-w-0 text-sm leading-5">
        <p className="break-words text-(--text-primary)">{criterion.text}</p>
        {criterion.evidence && (
          <p className="mt-0.5 break-words text-xs leading-5 text-(--text-secondary)">
            {criterion.evidence}
            {criterion.url && (
              <a
                {...telemetryClickAttributes('master.evidence.open', 'master')}
                href={criterion.url}
                target="_blank"
                rel="noreferrer"
                className="ml-1.5 inline-flex items-center gap-1 text-(--accent) hover:underline"
              >
                {t('master.openEvidence')}
                <ExternalLink className="h-3 w-3" />
              </a>
            )}
          </p>
        )}
      </div>
    </li>
  );
}

function Worker({ task, now, onOpen }: { task: MasterTaskView; now: number; onOpen: () => void }) {
  const { t, language } = useI18n();
  const preparing = task.id.startsWith('preparing-');
  const canOpen = task.kind === 'session' && !preparing;
  const look = task.state === 'running' ? task.health : undefined;
  const line = look?.headline || (task.state === 'running' ? task.stage : task.progress)
    || task.lastAnswer?.replace(/[*`#]+/g, '');
  return (
    <li>
      <div className="flex items-start gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <p className="break-words text-sm font-medium text-(--text-primary)">{task.title}</p>
          <p className="truncate text-[11px] text-(--text-muted)">
            {[
              preparing && task.state === 'running' ? t('master.preparing') : t(`master.states.${task.state}`),
              formatAgo(look?.at ?? task.updatedAt, now, language),
              task.kind === 'research' ? t('master.research') : task.branch,
            ].filter(Boolean).join(' · ')}
          </p>
          {line && (
            <p className={cn(
              'mt-1 line-clamp-3 break-words text-xs leading-5',
              look && look.state !== 'on_track' ? 'text-(--status-warning-text)' : 'text-(--text-secondary)',
            )}>
              {line}
            </p>
          )}
          {task.facts && <MasterFactsLine facts={task.facts} className="mt-1" />}
        </div>
        {canOpen && (
          <button
            {...telemetryClickAttributes('master.task.open', 'master')}
            type="button"
            onClick={onOpen}
            aria-label={`${t('master.openTask')}: ${task.title}`}
            className={cn('shrink-0 rounded-md px-2 py-1 text-xs text-(--accent) hover:bg-(--sidebar-hover)', PHONE_TOUCH_TARGET)}
          >
            {t('master.openTask')}
          </button>
        )}
      </div>
    </li>
  );
}
