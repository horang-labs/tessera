import { getSession } from '@/lib/db/sessions';
import { getMasterHost } from '@/lib/master/host';
import { TelegramError } from '@/lib/notifications/telegram';
import { loadMachineSettings } from '@/lib/settings/machine-settings';
import { ControlOperationError, type ControlSessionNotifier } from './service';
import { createRequiredControlUserIdResolver } from './required-user-context';

export function buildSessionLink(sessionId: string, advertisedAddress: string | null): string | undefined {
  if (!advertisedAddress) return undefined;
  const link = new URL('/chat', advertisedAddress);
  link.searchParams.set('session', sessionId);
  return link.toString();
}

/** Everything written to the user arrives in their one chat, the one with the Master. */
export function createMasterControlSessionNotifier(options: {
  resolveUserId?: () => Promise<string | undefined>;
}): ControlSessionNotifier {
  const requireUserId = createRequiredControlUserIdResolver(options);
  return {
    async notify(from, message) {
      const userId = await requireUserId();
      const session = 'sessionId' in from ? getSession(from.sessionId) : undefined;
      if ('sessionId' in from && (!session || session.deleted)) {
        throw new ControlOperationError('SESSION_NOT_FOUND', 'Session not found.', 404, { sessionId: from.sessionId });
      }
      const host = await getMasterHost(userId);
      if (!host) throw new ControlOperationError('INSTANCE_UNAVAILABLE', 'The Master is not running.', 503);
      const link = session && buildSessionLink(session.id, (await loadMachineSettings()).advertisedAddress);
      try {
        await host.master.relay({
          from: 'source' in from ? from.source : session!.title,
          sessionId: session?.id,
          text: link ? `${message}\n\n${link}` : message,
        });
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        if (error.code === 'not_connected') {
          throw new ControlOperationError(
            'NOTIFICATION_NOT_CONFIGURED',
            'The Master has no Telegram chat with the user. They can connect it in the Master\'s settings in Tessera.',
            409,
          );
        }
        throw new ControlOperationError('NOTIFICATION_FAILED', error.message, 502);
      }
    },
  };
}
