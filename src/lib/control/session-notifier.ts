import { getSession } from '@/lib/db/sessions';
import { sendTelegramNotification, TelegramError } from '@/lib/notifications/telegram';
import { loadMachineSettings } from '@/lib/settings/machine-settings';
import { ControlOperationError, type ControlSessionNotifier } from './service';
import { createRequiredControlUserIdResolver } from './required-user-context';

/** The message comes first because a phone's push preview shows only the first lines. */
export function formatSessionNotification(input: {
  sessionId: string;
  title: string;
  message: string;
  advertisedAddress: string | null;
}): string {
  const lines = [input.message, '', input.title];
  if (input.advertisedAddress) {
    const link = new URL('/chat', input.advertisedAddress);
    link.searchParams.set('session', input.sessionId);
    lines.push(link.toString());
  }
  return lines.join('\n');
}

/** Push one line from the calling Session to the user's phone. */
export function createTelegramControlSessionNotifier(options: {
  resolveUserId?: () => Promise<string | undefined>;
}): ControlSessionNotifier {
  const requireUserId = createRequiredControlUserIdResolver(options);
  return {
    async notify(sessionId, message) {
      const userId = await requireUserId();
      const session = getSession(sessionId);
      if (!session || session.deleted) {
        throw new ControlOperationError('SESSION_NOT_FOUND', 'Session not found.', 404, { sessionId });
      }
      const { advertisedAddress } = await loadMachineSettings();
      try {
        await sendTelegramNotification(userId, formatSessionNotification({
          sessionId, title: session.title, message, advertisedAddress,
        }));
      } catch (error) {
        if (!(error instanceof TelegramError)) throw error;
        if (error.code === 'not_connected') {
          throw new ControlOperationError(
            'NOTIFICATION_NOT_CONFIGURED',
            'Phone notifications are not connected. The user can connect Telegram in Tessera Settings > General.',
            409,
          );
        }
        throw new ControlOperationError('NOTIFICATION_FAILED', error.message, 502);
      }
    },
  };
}
