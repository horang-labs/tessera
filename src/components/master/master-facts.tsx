'use client';

import { ExternalLink } from 'lucide-react';
import { useI18n } from '@/lib/i18n';
import type { MasterFacts, MasterPullRequest } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { cn } from '@/lib/utils';

const CHECKS_COLOR: Record<MasterPullRequest['checks'], string> = {
  none: 'text-(--text-muted)',
  running: 'text-(--status-warning-text)',
  passed: 'text-(--status-success-text)',
  failed: 'text-(--status-error-text)',
};

/** Numbers read from Git and GitHub, shown apart from what anyone says. */
export function MasterFactsLine({ facts, linked = true, className }: {
  facts: MasterFacts;
  /** Off inside a control that already leads somewhere. */
  linked?: boolean;
  className?: string;
}) {
  const { t } = useI18n();
  const { pullRequest } = facts;
  if (facts.files === 0 && facts.commits === 0 && !pullRequest) return null;
  const pullRequestText = pullRequest && (
    <>
      PR #{pullRequest.number}
      <span className={CHECKS_COLOR[pullRequest.checks]}>
        {pullRequest.state !== 'open'
          ? t(`master.facts.${pullRequest.state}`)
          : pullRequest.conflict ? t('master.facts.conflict')
            : pullRequest.checks !== 'none' ? t(`master.facts.checks_${pullRequest.checks}`) : t('master.facts.open')}
      </span>
    </>
  );
  return (
    <span className={cn('flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[11px] text-(--text-muted)', className)}>
      {facts.commits > 0 && <span>{t('master.facts.commits', { count: facts.commits })}</span>}
      {facts.files > 0 && (
        <span>
          {t('master.facts.files', { count: facts.files })}
          {' '}
          <span className="tabular-nums text-(--status-success-text)">+{facts.insertions}</span>
          {' '}
          <span className="tabular-nums text-(--status-error-text)">−{facts.deletions}</span>
        </span>
      )}
      {facts.uncommitted > 0 && <span>{t('master.facts.uncommitted', { count: facts.uncommitted })}</span>}
      {pullRequest && (linked ? (
        <a
          {...telemetryClickAttributes('master.pull_request.open', 'master')}
          href={pullRequest.url}
          target="_blank"
          rel="noreferrer"
          className="flex items-center gap-1 hover:underline"
        >
          {pullRequestText}
          <ExternalLink className="h-3 w-3" />
        </a>
      ) : <span className="flex items-center gap-1">{pullRequestText}</span>)}
    </span>
  );
}
