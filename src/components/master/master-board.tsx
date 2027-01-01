'use client';

import { useState, type ReactNode } from 'react';
import { Check, ChevronDown, ChevronRight } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import type { MasterJobPhase, MasterJobView, MasterSnapshot } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET, PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';
import { countWaiting, DecisionCard, PermissionCard } from './master-decisions';
import { MasterFactsLine } from './master-facts';
import { formatAgo, useNow } from './master-time';

const PHASE_DOT: Record<MasterJobPhase, string> = {
  needs_user: 'bg-(--warning)',
  working: 'bg-(--success) animate-pulse motion-reduce:animate-none',
  checking: 'bg-(--accent) animate-pulse motion-reduce:animate-none',
  watching: 'bg-(--workflow-review)',
  idle: 'bg-(--text-muted)',
  done: 'bg-(--success)',
  dropped: 'bg-(--text-muted)',
};

/** A Session the outside look found in trouble. */
export function readTrouble(job: MasterJobView) {
  const health = job.tasks.find((task) => (
    task.state === 'running' && task.health && task.health.state !== 'on_track'
  ))?.health;
  return health ?? null;
}

const PHASE_ORDER: MasterJobPhase[] = ['needs_user', 'idle', 'working', 'checking', 'watching'];

function urgency(job: MasterJobView): number {
  return readTrouble(job) ? 0.5 : PHASE_ORDER.indexOf(job.phase);
}

export function JobPhaseLabel({ job }: { job: MasterJobView }) {
  const { t } = useI18n();
  const trouble = job.phase === 'working' ? readTrouble(job) : null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-(--text-muted)">
      <span className={cn('h-2 w-2 rounded-full', trouble ? 'bg-(--warning)' : PHASE_DOT[job.phase])} />
      <span className={cn((trouble || job.phase === 'needs_user') && 'text-(--status-warning-text)')}>
        {trouble ? t(`master.health.${trouble.state}`) : t(`master.phases.${job.phase}`)}
      </span>
    </span>
  );
}

/** What needs the user comes first, then what is moving, then what came out. */
export function MasterBoard({ snapshot, onOpenJob, onOpenSession }: {
  snapshot: MasterSnapshot;
  onOpenJob: (jobId: string) => void;
  onOpenSession: (sessionId: string) => void;
}) {
  const { t } = useI18n();
  const [showPast, setShowPast] = useState(false);
  const { jobs, decisions } = snapshot;
  const newest = [...jobs].reverse();
  const active = newest.filter((job) => job.state === 'active').sort((a, b) => urgency(a) - urgency(b));
  const results = newest.filter((job) => job.state === 'done' && !job.putAway);
  const past = newest.filter((job) => job.state !== 'active' && !results.includes(job));
  const waiting = countWaiting(snapshot);
  const titleOf = (id?: string) => jobs.find((job) => job.id === id)?.title;

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain" data-testid="master-board">
      <div className="mx-auto flex w-full max-w-[720px] flex-col gap-7 px-5 py-6 max-sm:gap-6 max-sm:px-4 max-sm:py-4">
        {waiting > 0 && (
          <Section title={t('master.sections.decide')} count={waiting}>
            <div className="flex flex-col gap-2.5">
              {decisions.map((decision) => (
                <DecisionCard key={decision.id} decision={decision} jobTitle={titleOf(decision.jobId)} />
              ))}
              {jobs.flatMap((job) => job.tasks.flatMap((task) => task.permission ? [(
                <PermissionCard
                  key={task.permission.id}
                  permission={task.permission}
                  title={task.title}
                  onOpenSession={() => onOpenSession(task.id)}
                />
              )] : []))}
            </div>
          </Section>
        )}

        <Section title={t('master.sections.active')} count={active.length}>
          {active.length === 0
            ? <p className="text-xs text-(--text-muted)">{t('master.nothingActive')}</p>
            : <JobRows jobs={active} onOpenJob={onOpenJob} />}
        </Section>

        {results.length > 0 && (
          <Section title={t('master.sections.results')} count={results.length}>
            <JobRows jobs={results} onOpenJob={onOpenJob} />
          </Section>
        )}

        {past.length > 0 && (
          <section>
            <button
              {...telemetryClickAttributes('master.past.toggle', 'master')}
              type="button"
              onClick={() => setShowPast((shown) => !shown)}
              aria-expanded={showPast}
              className={cn('flex items-center gap-1 text-xs text-(--text-muted) hover:text-(--text-primary)', PHONE_TOUCH_TARGET_HEIGHT)}
            >
              <ChevronDown className={cn('h-3.5 w-3.5 transition-transform', !showPast && '-rotate-90')} />
              {t('master.sections.past')} {past.length}
            </button>
            {showPast && <div className="mt-2"><JobRows jobs={past} onOpenJob={onOpenJob} /></div>}
          </section>
        )}
      </div>
    </div>
  );
}

function Section({ title, count, children }: { title: string; count: number; children: ReactNode }) {
  return (
    <section>
      <h3 className="mb-2.5 flex items-baseline gap-2 text-sm font-semibold text-(--text-primary)">
        {title}
        {count > 0 && <span className="text-xs font-normal tabular-nums text-(--text-muted)">{count}</span>}
      </h3>
      {children}
    </section>
  );
}

function JobRows({ jobs, onOpenJob }: { jobs: MasterJobView[]; onOpenJob: (jobId: string) => void }) {
  return (
    <ul className="divide-y divide-(--divider) overflow-hidden rounded-xl border border-(--divider) bg-(--input-bg)">
      {jobs.map((job) => <JobRow key={job.id} job={job} onOpen={() => onOpenJob(job.id)} />)}
    </ul>
  );
}

function JobRow({ job, onOpen }: { job: MasterJobView; onOpen: () => void }) {
  const { t, language } = useI18n();
  const now = useNow();
  const request = useMasterStore((state) => state.request);
  const working = job.tasks.filter((task) => task.state === 'running').at(-1);
  const closed = job.state !== 'active';
  const isResult = job.state === 'done' && !job.putAway;
  const facts = job.tasks.filter((task) => task.facts).at(-1)?.facts;
  // Its age says how far the line can be trusted.
  const look = readTrouble(job) ?? working?.health;
  const line = closed ? job.outcome : look?.headline || working?.stage || job.next || job.goal;
  const at = look?.at ?? job.events.at(-1)?.at ?? job.createdAt;

  return (
    <li className="flex items-stretch" data-testid="master-job">
      <button
        {...telemetryClickAttributes('master.job.open', 'master')}
        type="button"
        onClick={onOpen}
        className="flex min-w-0 flex-1 flex-col gap-1 px-4 py-3 text-left hover:bg-(--sidebar-hover)"
      >
        <span className="flex w-full items-center gap-3">
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-(--text-primary)">{job.title}</span>
          <JobPhaseLabel job={job} />
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-(--text-muted)" />
        </span>
        {line && (
          <span className={cn('break-words text-[13px] leading-5 text-(--text-secondary)', closed ? 'line-clamp-3' : 'line-clamp-2')}>{line}</span>
        )}
        <span className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-(--text-muted)">
          <span>{formatAgo(at, now, language)}</span>
          {job.projectName && <span className="truncate">{job.projectName}</span>}
          {closed && job.criteria.length > 0 && job.state === 'done' && (
            <span className="flex items-center gap-1 text-(--status-success-text)">
              <Check className="h-3 w-3" />
              {t('master.checked', { count: job.criteria.length })}
            </span>
          )}
          {facts && <MasterFactsLine facts={facts} linked={false} />}
        </span>
      </button>
      {isResult && (
        <button
          {...telemetryClickAttributes('master.job.put_away', 'master')}
          type="button"
          onClick={() => void request({ action: 'put_away', jobId: job.id })}
          aria-label={`${t('master.putAway')}: ${job.title}`}
          title={t('master.putAway')}
          className={cn(
            'flex w-11 shrink-0 items-center justify-center border-l border-(--divider) text-(--text-muted) hover:bg-(--sidebar-hover) hover:text-(--text-primary)',
            PHONE_TOUCH_TARGET,
          )}
        >
          <Check className="h-4 w-4" />
        </button>
      )}
    </li>
  );
}
