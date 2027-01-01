'use client';

import { Select } from '@/components/ui/select';
import { useI18n } from '@/lib/i18n';
import { MASTER_EFFORTS, MASTER_MODELS, type MasterConfig } from '@/lib/master/types';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { cn } from '@/lib/utils';
import { useMasterStore } from '@/stores/master-store';

const MODEL_OPTIONS = MASTER_MODELS.map((model) => ({
  value: model, label: `${model[0]!.toUpperCase()}${model.slice(1)}`,
}));

/** Model and thinking strength, changeable in the middle of a conversation. */
export function MasterModelControls({ config, className }: { config: MasterConfig; className?: string }) {
  const { t } = useI18n();
  const request = useMasterStore((state) => state.request);
  const change = (patch: Partial<MasterConfig>) => void request({ action: 'configure', config: patch });

  return (
    <>
      <div className={cn('min-w-0', className)}>
        <Select
          {...telemetryClickAttributes('master.model.select', 'master')}
          aria-label={t('master.model')}
          value={config.model}
          options={MODEL_OPTIONS}
          onValueChange={(model) => change({ model: model as MasterConfig['model'] })}
          className="rounded-lg px-2.5 py-1.5 text-xs max-sm:min-h-[40px]"
        />
      </div>
      <div className={cn('min-w-0', className)}>
        <Select
          {...telemetryClickAttributes('master.effort.select', 'master')}
          aria-label={t('master.effort')}
          value={config.effort}
          options={MASTER_EFFORTS.map((effort) => ({ value: effort, label: t(`master.efforts.${effort}`) }))}
          onValueChange={(effort) => change({ effort: effort as MasterConfig['effort'] })}
          className="rounded-lg px-2.5 py-1.5 text-xs max-sm:min-h-[40px]"
        />
      </div>
    </>
  );
}
