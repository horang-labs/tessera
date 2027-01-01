'use client';

import { ShortcutTooltip } from '@/components/keyboard/shortcut-tooltip';
import { useI18n } from '@/lib/i18n';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';
import { countWaiting } from './master-decisions';
import { MasterIcon } from './master-icon';

/** Stands in for the sidebar's Master row while the sidebar is folded or shows the board. */
export function MasterButton() {
  const { t } = useI18n();
  const isOpen = useMasterStore((state) => state.mode !== 'closed');
  const unseen = useMasterStore((state) => state.unseen);
  const running = useMasterStore((state) => state.snapshot?.running ?? false);
  const waiting = useMasterStore((state) => countWaiting(state.snapshot));

  return (
    <ShortcutTooltip id="toggle-master" label={t('shortcut.toggleMaster')} hoverDelayMs={300}>
      <button
        {...telemetryClickAttributes('sidebar.master.toggle', 'sidebar')}
        type="button"
        onClick={() => useMasterStore.getState().setMode(isOpen ? 'closed' : 'home')}
        aria-label={t('master.open')}
        aria-expanded={isOpen}
        className={cn(
          'relative flex h-11 w-11 shrink-0 items-center justify-center transition-colors',
          isOpen ? 'text-(--sidebar-text-active)' : 'text-(--text-muted) hover:text-(--sidebar-text-active)',
        )}
        data-testid="project-strip-master"
      >
        {isOpen && <span className="absolute bottom-2 left-0 top-2 w-0.5 rounded-r bg-(--sidebar-text-active)" />}
        <MasterIcon className="h-5 w-5" />
        {waiting > 0 ? (
          <span className="absolute right-1 top-1 flex h-[14px] min-w-[14px] items-center justify-center rounded-full bg-(--warning) px-0.5 text-[9px] font-bold leading-none text-(--chat-bg)">
            {waiting > 9 ? '9+' : waiting}
          </span>
        ) : (running || unseen) && (
          <span className={cn(
            'absolute right-2 top-2 h-2 w-2 rounded-full',
            running ? 'animate-pulse bg-(--success)' : 'bg-(--accent)',
          )} />
        )}
      </button>
    </ShortcutTooltip>
  );
}
