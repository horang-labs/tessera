import { NextResponse, type NextRequest } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import logger from '@/lib/logger';
import {
  connectTelegram,
  disconnectTelegram,
  getTelegramStatus,
  MAX_NOTIFICATION_LENGTH,
  sendTelegramNotification,
  TelegramError,
} from '@/lib/notifications/telegram';

async function handle(
  request: NextRequest,
  action: (userId: string) => Promise<object>,
): Promise<NextResponse> {
  const auth = await requireAuthenticatedUserId(request);
  if ('response' in auth) return auth.response;
  try {
    return NextResponse.json(await action(auth.userId));
  } catch (error) {
    if (error instanceof TelegramError) {
      return NextResponse.json(
        { error: error.message, code: error.code, botUsername: error.botUsername },
        { status: error.code === 'delivery_failed' ? 502 : 400 },
      );
    }
    logger.error({ error }, 'Telegram notification settings failed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

export function GET(request: NextRequest) {
  return handle(request, getTelegramStatus);
}

/** Connect with a bot token. The token is never returned. */
export function PUT(request: NextRequest) {
  return handle(request, async (userId) => {
    const body = await request.json().catch(() => null) as { token?: unknown } | null;
    return connectTelegram(userId, body?.token);
  });
}

/** Send a test notification. */
export function POST(request: NextRequest) {
  return handle(request, async (userId) => {
    const body = await request.json().catch(() => null) as { message?: unknown } | null;
    const message = typeof body?.message === 'string' ? body.message.trim() : '';
    await sendTelegramNotification(userId, (message || 'Tessera').slice(0, MAX_NOTIFICATION_LENGTH));
    return { sent: true };
  });
}

export function DELETE(request: NextRequest) {
  return handle(request, async (userId) => {
    await disconnectTelegram(userId);
    return { connected: false };
  });
}
