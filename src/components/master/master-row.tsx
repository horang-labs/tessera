'use client';

import { ShortcutTooltip } from '@/components/keyboard/shortcut-tooltip';
import { useI18n } from '@/lib/i18n';
import type { MasterSnapshot } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';
import { countWaiting } from './master-decisions';
import { MasterIcon } from './master-icon';

/** The one thing worth knowing now: a question first, then what is being worked on. */
function readHeadline(snapshot: MasterSnapshot | null): string | null {
  if (!snapshot) return null;
  const question = snapshot.decisions[0]?.question;
  if (question) return question;
  const active = snapshot.jobs.filter((job) => job.state === 'active');
  const asking = active.flatMap((job) => job.tasks).find((task) => task.permission);
  if (asking) return asking.permission!.text;
  const latest = active.sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return latest?.title ?? null;
}

/** The Master above all Projects in the sidebar: it is the one who works across them. */
export function MasterRow() {
  const { t } = useI18n();
  const isHome = useMasterStore((state) => state.mode === 'home');
  const unseen = useMasterStore((state) => state.unseen);
  const running = useMasterStore((state) => state.snapshot?.running ?? false);
  const waiting = useMasterStore((state) => countWaiting(state.snapshot));
  const active = useMasterStore((state) => (
    state.snapshot?.jobs.filter((job) => job.state === 'active').length ?? 0
  ));
  const headline = useMasterStore((state) => readHeadline(state.snapshot));

  return (
    <div className="shrink-0 border-b border-(--divider) bg-(--sidebar-bg) p-1.5">
      <ShortcutTooltip id="toggle-master" label={t('shortcut.toggleMaster')} hoverDelayMs={600}>
        <button
          {...telemetryClickAttributes('sidebar.master.toggle', 'sidebar')}
          type="button"
          onClick={() => useMasterStore.getState().setMode(isHome ? 'closed' : 'home')}
          aria-pressed={isHome}
          className={cn(
            'flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors',
            PHONE_TOUCH_TARGET_HEIGHT,
            isHome ? 'bg-(--sidebar-active)' : 'hover:bg-(--sidebar-hover)',
          )}
          data-testid="sidebar-master"
        >
          <span className="relative shrink-0 text-(--accent)">
            <MasterIcon className="h-6 w-6" />
            {unseen && waiting === 0 && (
              <span className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border-2 border-(--sidebar-bg) bg-(--text-primary)" />
            )}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate text-[13px] font-medium text-(--text-primary)">{t('master.title')}</span>
            {headline && (
              <span className="block truncate text-[11px] leading-4 text-(--text-secondary)">{headline}</span>
            )}
          </span>
          {waiting > 0 ? (
            <span
              role="img"
              aria-label={`${t('master.sections.decide')} ${waiting}`}
              className="flex h-[18px] min-w-[18px] shrink-0 items-center justify-center rounded-full bg-(--warning) px-1 text-[11px] font-semibold leading-none text-(--sidebar-bg)"
              data-testid="sidebar-master-waiting"
            >
              {waiting > 9 ? '9+' : waiting}
            </span>
          ) : (running || active > 0) && (
            <span
              role="img"
              aria-label={`${t('master.sections.active')} ${active}`}
              className="flex shrink-0 items-center gap-1.5 text-xs leading-none text-(--text-secondary)"
            >
              <span className={cn('h-1.5 w-1.5 rounded-full bg-(--success)', running && 'animate-pulse')} />
              {active > 0 && active}
            </span>
          )}
        </button>
      </ShortcutTooltip>
    </div>
  );
}
