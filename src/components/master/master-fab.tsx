'use client';

import { useI18n } from '@/lib/i18n';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { cn } from '@/lib/utils';
import { usePhoneTyping } from '@/lib/viewport/phone-typing';
import { useMasterStore } from '@/stores/master-store';
import { countWaiting } from './master-decisions';
import { MasterIcon } from './master-icon';

/**
 * The Master under the thumb on a phone. It stands on top of whatever input bar
 * or question the screen ends with (`--phone-composer`, `--phone-prompt`), and
 * leaves while the keyboard is open.
 */
export function MasterFab() {
  const { t } = useI18n();
  const isOpen = useMasterStore((state) => state.mode !== 'closed');
  const unseen = useMasterStore((state) => state.unseen);
  const running = useMasterStore((state) => state.snapshot?.running ?? false);
  const waiting = useMasterStore((state) => countWaiting(state.snapshot));
  const isTyping = usePhoneTyping();
  if (isOpen || isTyping) return null;

  return (
    <button
      {...telemetryClickAttributes('master.fab.open', 'master')}
      type="button"
      onClick={() => useMasterStore.getState().setMode('home')}
      aria-label={waiting > 0 ? `${t('master.open')}, ${t('master.sections.decide')} ${waiting}` : t('master.open')}
      className={cn(
        'fixed bottom-36 right-3 z-40 flex h-[52px] w-[52px] items-center justify-center rounded-full bg-(--accent) text-white shadow-lg active:scale-95',
        'supports-[anchor-name:--a]:bottom-[calc(max(anchor(--phone-composer_top,env(safe-area-inset-bottom,0px)),anchor(--phone-prompt_top,0px))+12px)]',
      )}
      data-testid="master-fab"
    >
      <MasterIcon className="h-7 w-7" />
      {waiting > 0 ? (
        <span className="absolute -right-0.5 -top-0.5 flex h-5 min-w-5 items-center justify-center rounded-full bg-(--warning) px-1 text-[11px] font-bold text-(--chat-bg)">
          {waiting > 9 ? '9+' : waiting}
        </span>
      ) : (running || unseen) && (
        <span className={cn(
          'absolute right-0.5 top-0.5 h-3 w-3 rounded-full border-2 border-(--chat-bg)',
          running ? 'animate-pulse bg-(--success)' : 'bg-(--warning)',
        )} />
      )}
    </button>
  );
}
