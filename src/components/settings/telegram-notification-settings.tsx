'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { Button } from '@/components/ui/button';
import { useI18n } from '@/lib/i18n';
import type { TelegramConnectionStatus, TelegramErrorCode } from '@/lib/notifications/telegram';
import { settingsTelemetryClickAttributes } from '@/lib/telemetry/ui-click';

type Notice = { kind: 'success' | 'error'; key: string; botUsername?: string };

const ERROR_KEYS: Partial<Record<TelegramErrorCode, string>> = {
  invalid_token: 'settings.telegram.invalidToken',
  start_required: 'settings.telegram.startRequired',
};

async function request<T>(method: string, body?: object): Promise<T> {
  const response = await fetch('/api/notifications/telegram', {
    method,
    cache: 'no-store',
    ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw payload;
  return payload as T;
}

function toErrorNotice(error: unknown): Notice {
  const { code, botUsername } = (error ?? {}) as { code?: TelegramErrorCode; botUsername?: string };
  return { kind: 'error', key: (code && ERROR_KEYS[code]) || 'settings.telegram.failed', botUsername };
}

export default function TelegramNotificationSettings() {
  const { t } = useI18n();
  const [status, setStatus] = useState<TelegramConnectionStatus | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    let cancelled = false;
    request<TelegramConnectionStatus>('GET').then(
      (next) => { if (!cancelled) setStatus(next); },
      (error) => {
        if (cancelled) return;
        setStatus({ connected: false });
        setNotice(toErrorNotice(error));
      },
    );
    return () => { cancelled = true; };
  }, []);

  const run = async (action: () => Promise<Notice | null>) => {
    setBusy(true);
    setNotice(null);
    try {
      setNotice(await action());
    } catch (error) {
      setNotice(toErrorNotice(error));
    } finally {
      setBusy(false);
    }
  };

  const connect = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    void run(async () => {
      setStatus(await request<TelegramConnectionStatus>('PUT', { token }));
      setToken('');
      return null;
    });
  };

  const sendTest = () => run(async () => {
    await request('POST', { message: t('settings.telegram.testMessage') });
    return { kind: 'success', key: 'settings.telegram.testSent' };
  });

  const disconnect = () => run(async () => {
    setStatus(await request<TelegramConnectionStatus>('DELETE'));
    return null;
  });

  return (
    <div className="space-y-3">
      <div>
        <h3 className="font-medium text-(--text-primary)">{t('settings.telegram.title')}</h3>
        <p className="mt-1 text-xs leading-5 text-(--text-muted)">
          {t('settings.telegram.description')}
        </p>
      </div>

      {status?.connected && (
        <div className="space-y-3" data-testid="telegram-connected">
          <p className="break-words text-sm text-(--text-secondary)">
            {t('settings.telegram.connected', {
              bot: status.botUsername ?? '',
              name: status.chatName ?? '',
            })}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              {...settingsTelemetryClickAttributes('settings.telegram.test')}
              type="button"
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => void sendTest()}
            >
              {t('settings.telegram.test')}
            </Button>
            <Button
              {...settingsTelemetryClickAttributes('settings.telegram.disconnect')}
              type="button"
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => void disconnect()}
            >
              {t('settings.telegram.disconnect')}
            </Button>
          </div>
        </div>
      )}

      {status && !status.connected && (
        <form onSubmit={connect}>
          <label htmlFor="telegram-bot-token" className="text-sm text-(--text-secondary)">
            {t('settings.telegram.tokenLabel')}
          </label>
          <div className="mt-2 flex gap-2">
            <input
              {...settingsTelemetryClickAttributes('settings.telegram.token')}
              id="telegram-bot-token"
              type="password"
              value={token}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setToken(event.target.value)}
              className="h-9 min-w-0 flex-1 rounded-md border border-(--divider) bg-(--input-bg) px-3 font-mono text-sm text-(--text-primary) outline-none focus:border-(--accent)/60"
            />
            <Button
              {...settingsTelemetryClickAttributes('settings.telegram.connect')}
              type="submit"
              variant="outline"
              className="shrink-0"
              disabled={busy || !token.trim()}
            >
              {t('settings.telegram.connect')}
            </Button>
          </div>
          <p className="mt-2 text-xs leading-5 text-(--text-muted)">
            {t('settings.telegram.tokenHelp')}
          </p>
        </form>
      )}

      {notice && (
        <p
          role={notice.kind === 'error' ? 'alert' : 'status'}
          className={notice.kind === 'error'
            ? 'text-xs leading-5 text-(--error)'
            : 'text-xs leading-5 text-(--text-secondary)'}
        >
          {t(notice.key)}
          {notice.botUsername && (
            <>
              {' '}
              <a
                href={`https://t.me/${notice.botUsername}`}
                target="_blank"
                rel="noreferrer"
                className="text-(--accent) underline underline-offset-4"
              >
                {t('settings.telegram.openBot')}
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}
