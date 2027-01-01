'use client';

import type { ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { Button, buttonVariants } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { MasterSnapshot } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';
import { MasterBotForm } from './master-bot-form';
import { MasterModelControls } from './master-model-controls';

export function MasterSettings({ snapshot }: { snapshot: MasterSnapshot }) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const { config, telegram } = snapshot;
  const bot = telegram.botUsername;

  let telegramBody: ReactNode;
  if (!bot) {
    telegramBody = <MasterBotForm />;
  } else if (telegram.pairedName) {
    telegramBody = (
      <>
        <p>{t('master.telegram.paired', { name: telegram.pairedName, bot })}</p>
        <label className={cn('mt-3 flex items-center gap-2 text-(--text-primary)', PHONE_TOUCH_TARGET_HEIGHT)}>
          <input
            {...telemetryClickAttributes('master.telegram.reports', 'master')}
            type="checkbox"
            checked={config.telegramReports}
            onChange={(event) => void request({
              action: 'configure', config: { telegramReports: event.target.checked },
            })}
            className="h-4 w-4 shrink-0 accent-(--accent)"
          />
          {t('master.telegram.reports')}
        </label>
        <Button
          {...telemetryClickAttributes('master.telegram.unpair', 'master')}
          size="sm"
          variant="outline"
          className={cn('mt-3', PHONE_TOUCH_TARGET_HEIGHT)}
          onClick={() => void request({ action: 'unpair' })}
        >
          {t('master.telegram.unpair')}
        </Button>
      </>
    );
  } else if (telegram.pairing) {
    telegramBody = (
      <>
        <p className="select-all text-center font-mono text-2xl tracking-[0.3em] text-(--text-primary)" data-testid="master-pairing-code">
          {telegram.pairing.code}
        </p>
        <p className="mt-2">{t('master.telegram.pairHelp')}</p>
        <a
          {...telemetryClickAttributes('master.telegram.bot.open', 'master')}
          href={`https://t.me/${bot}?start=${telegram.pairing.code}`}
          target="_blank"
          rel="noreferrer"
          className={cn(buttonVariants({ size: 'sm' }), 'mt-3', PHONE_TOUCH_TARGET_HEIGHT)}
        >
          <ExternalLink className="h-3.5 w-3.5" />
          {t('master.telegram.openBot', { bot })}
        </a>
      </>
    );
  } else {
    telegramBody = (
      <>
        <p>{t('master.telegram.description')}</p>
        <Button
          {...telemetryClickAttributes('master.telegram.pair', 'master')}
          size="sm"
          className={cn('mt-3', PHONE_TOUCH_TARGET_HEIGHT)}
          onClick={() => void request({ action: 'pair' })}
        >
          {t('master.telegram.pair')}
        </Button>
      </>
    );
  }

  return (
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain text-xs leading-5 text-(--text-secondary)" data-testid="master-settings">
      <div className="mx-auto w-full max-w-[720px] px-5 py-6 max-sm:px-4 max-sm:py-4">
      <h3 className="text-sm font-medium text-(--text-primary)">{t('master.model')} · {t('master.effort')}</h3>
      <div className="mt-2 flex gap-2">
        <MasterModelControls config={config} className="flex-1" />
      </div>
      <p className="mt-2 text-(--text-muted)">{t('master.settingsNote')}</p>

      <h3 className="mt-6 text-sm font-medium text-(--text-primary)">{t('master.proactive.title')}</h3>
      <label className={cn('mt-2 flex items-start gap-2 text-(--text-primary)', PHONE_TOUCH_TARGET_HEIGHT)}>
        <input
          {...telemetryClickAttributes('master.proactive.toggle', 'master')}
          type="checkbox"
          checked={config.proactive}
          onChange={(event) => void request({ action: 'configure', config: { proactive: event.target.checked } })}
          className="mt-0.5 h-4 w-4 shrink-0 accent-(--accent)"
        />
        <span>
          {t('master.proactive.label')}
          <span className="block text-(--text-muted)">{t('master.proactive.description')}</span>
        </span>
      </label>

      <h3 className="mt-6 text-sm font-medium text-(--text-primary)">{t('master.telegram.title')}</h3>
      <div className="mt-2 rounded-lg border border-(--divider) bg-(--input-bg) p-3">
        {telegramBody}
        {telegram.problem && (
          <p role="alert" className="mt-3 text-(--error)">{t(`master.telegram.${telegram.problem}`)}</p>
        )}
        {bot && (
          <button
            {...telemetryClickAttributes('master.telegram.remove', 'master')}
            type="button"
            onClick={() => void fetch('/api/master/telegram', { method: 'DELETE' })}
            className={cn('mt-3 block text-(--text-muted) underline underline-offset-4 hover:text-(--text-primary)', PHONE_TOUCH_TARGET_HEIGHT)}
          >
            {t('master.telegram.removeBot', { bot })}
          </button>
        )}
      </div>
      </div>
    </div>
  );
}
