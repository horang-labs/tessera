'use client';

import { useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import { telemetryClickAttributes } from '@/lib/telemetry/ui-click';
import { PHONE_TOUCH_TARGET_HEIGHT } from '@/lib/ui/touch-target';
import { cn } from '@/lib/utils';

/** The bot Tessera writes through. The pairing code follows by itself once it is accepted. */
export function MasterBotForm() {
  const { t } = useI18n();
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<'invalidToken' | 'connectFailed' | null>(null);

  const connect = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setBusy(true);
    setProblem(null);
    try {
      const response = await fetch('/api/master/telegram', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (!response.ok) {
        const { code } = await response.json().catch(() => ({})) as { code?: string };
        setProblem(code === 'invalid_token' ? 'invalidToken' : 'connectFailed');
      }
    } catch {
      setProblem('connectFailed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(event) => void connect(event)}>
      <p>{t('master.telegram.description')}</p>
      <label htmlFor="master-bot-token" className="mt-3 block text-(--text-primary)">{t('master.telegram.tokenLabel')}</label>
      <div className="mt-1 flex gap-2">
        <input
          {...telemetryClickAttributes('master.telegram.token', 'master')}
          id="master-bot-token"
          type="password"
          value={token}
          spellCheck={false}
          autoComplete="off"
          onChange={(event) => setToken(event.target.value)}
          className={cn('h-8 min-w-0 flex-1 rounded-md border border-(--divider) bg-(--chat-bg) px-2 font-mono text-(--text-primary) outline-none focus:border-(--accent)/60', PHONE_TOUCH_TARGET_HEIGHT)}
        />
        <Button
          {...telemetryClickAttributes('master.telegram.connect', 'master')}
          type="submit"
          size="sm"
          className={cn('shrink-0', PHONE_TOUCH_TARGET_HEIGHT)}
          disabled={busy || !token.trim()}
        >
          {t('master.telegram.connectBot')}
        </Button>
      </div>
      <p className="mt-2 text-(--text-muted)">{t('master.telegram.tokenHelp')}</p>
      {problem && <p role="alert" className="mt-2 text-(--error)">{t(`master.telegram.${problem}`)}</p>}
    </form>
  );
}
