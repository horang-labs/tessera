'use client';

import { useState } from 'react';
import { ArrowUp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { MasterDecision, MasterPermissionRequest, MasterSnapshot } from '@/lib/master/types';
import { telemetryClickAttributes, telemetryIgnoreAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET, PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';
import { toast } from '@/stores/notification-store';

const CARD = 'rounded-xl border border-[color-mix(in_srgb,var(--warning)_50%,transparent)] bg-(--input-bg) p-4 text-left';

export function countWaiting(snapshot: MasterSnapshot | null): number {
  if (!snapshot) return 0;
  return snapshot.decisions.length + snapshot.jobs
    .reduce((sum, job) => sum + job.tasks.filter((task) => task.permission).length, 0);
}

/** One question with what is needed to answer it on the spot. */
export function DecisionCard({ decision, jobTitle }: { decision: MasterDecision; jobTitle?: string }) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const [text, setText] = useState('');
  const [sending, setSending] = useState(false);

  const answer = async (body: { option: number } | { text: string }) => {
    if (sending) return;
    setSending(true);
    const sent = await request({ action: 'decide', decisionId: decision.id, ...body });
    setSending(false);
    if (!sent) toast.error(t('master.decisionGone'));
  };

  return (
    <article className={CARD} data-testid="master-decision">
      {jobTitle && <p className="mb-1 truncate text-[11px] text-(--text-muted)">{jobTitle}</p>}
      <h4 className="break-words text-sm font-semibold leading-5 text-(--text-primary)">{decision.question}</h4>
      {decision.context && (
        <p className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-5 text-(--text-secondary)">{decision.context}</p>
      )}
      {decision.options.length > 0 && (
        <ul className="mt-3 flex flex-col gap-1.5">
          {decision.options.map((option, index) => {
            const isRecommended = index === decision.recommended;
            return (
              <li key={option.label}>
                <button
                  {...telemetryClickAttributes('master.decision.answer', 'master')}
                  type="button"
                  disabled={sending}
                  onClick={() => void answer({ option: index })}
                  className={cn(
                    'flex w-full flex-col items-start justify-center rounded-lg border px-3 py-2 text-left transition-colors disabled:opacity-50',
                    PHONE_TOUCH_TARGET_HEIGHT,
                    isRecommended
                      ? 'border-(--accent) bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] hover:bg-[color-mix(in_srgb,var(--accent)_18%,transparent)]'
                      : 'border-(--divider) hover:bg-(--sidebar-hover)',
                  )}
                >
                  <span className="flex w-full items-center gap-2 text-[13px] font-medium text-(--text-primary)">
                    <span className="min-w-0 flex-1 break-words">{option.label}</span>
                    {isRecommended && <span className="shrink-0 text-[11px] text-(--accent)">{t('master.recommended')}</span>}
                  </span>
                  {option.detail && <span className="mt-0.5 break-words text-xs leading-4 text-(--text-secondary)">{option.detail}</span>}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {decision.reason && <p className="mt-2 break-words text-xs leading-4 text-(--text-muted)">{decision.reason}</p>}
      <form
        className="mt-3 flex items-center gap-1.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (text.trim()) void answer({ text: text.trim() });
        }}
      >
        <input
          {...telemetryIgnoreAttributes('non_action')}
          value={text}
          onChange={(event) => setText(event.target.value)}
          onKeyDown={(event) => event.stopPropagation()}
          placeholder={t('master.answerPlaceholder')}
          aria-label={t('master.answerPlaceholder')}
          className={cn(
            'h-8 min-w-0 flex-1 rounded-lg border border-(--divider) bg-transparent px-2.5 text-xs text-(--input-text) outline-none placeholder:text-(--input-placeholder) focus:border-(--accent) max-sm:text-base',
            PHONE_TOUCH_TARGET_HEIGHT,
          )}
        />
        {text.trim() && (
          <Button
            {...telemetryClickAttributes('master.decision.answer', 'master')}
            type="submit"
            size="icon"
            disabled={sending}
            className={cn('h-8 w-8 shrink-0 rounded-lg', PHONE_TOUCH_TARGET)}
            aria-label={t('master.send')}
          >
            <ArrowUp className="h-4 w-4" />
          </Button>
        )}
      </form>
    </article>
  );
}

/** What a Session may do is always the user's own decision, so it is asked word for word. */
export function PermissionCard({ permission, title, onOpenSession }: {
  permission: MasterPermissionRequest;
  title: string;
  onOpenSession: () => void;
}) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const decide = async (allow: boolean) => {
    if (!await request({ action: 'permission', requestId: permission.id, allow })) {
      toast.error(t('master.permissionGone'));
    }
  };
  return (
    <article className={CARD} data-testid="master-permission">
      <p className="mb-1 truncate text-[11px] text-(--text-muted)">{title}</p>
      <h4 className="text-sm font-semibold text-(--text-primary)">{t('master.permissionTitle')}</h4>
      <p className="mt-2 max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-(--tool-param-bg) p-2.5 font-mono text-[11px] text-(--text-primary)">
        {permission.text}
      </p>
      {permission.truncated && <p className="mt-2 text-[11px] text-(--text-muted)">{t('master.permissionCut')}</p>}
      <div className="mt-3 flex gap-2">
        {permission.truncated ? (
          <Button
            {...telemetryClickAttributes('master.task.open', 'master')}
            size="sm"
            className={cn('flex-1', PHONE_TOUCH_TARGET_HEIGHT)}
            onClick={onOpenSession}
          >
            {t('master.openTask')}
          </Button>
        ) : (
          <Button
            {...telemetryClickAttributes('master.permission.allow', 'master')}
            size="sm"
            className={cn('flex-1', PHONE_TOUCH_TARGET_HEIGHT)}
            onClick={() => void decide(true)}
          >
            {t('master.allow')}
          </Button>
        )}
        <Button
          {...telemetryClickAttributes('master.permission.deny', 'master')}
          size="sm"
          variant="outline"
          className={cn('flex-1', PHONE_TOUCH_TARGET_HEIGHT)}
          onClick={() => void decide(false)}
        >
          {t('master.deny')}
        </Button>
      </div>
    </article>
  );
}
