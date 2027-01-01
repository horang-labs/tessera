import { NextResponse, type NextRequest } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import logger from '@/lib/logger';
import { getMasterHost } from '@/lib/master/host';
import { connectTelegram, disconnectTelegram, TelegramError } from '@/lib/notifications/telegram';

async function changeBot(
  request: NextRequest,
  change: (userId: string) => Promise<void>,
): Promise<NextResponse> {
  const auth = await requireAuthenticatedUserId(request);
  if ('response' in auth) return auth.response;
  try {
    const host = await getMasterHost(auth.userId);
    if (!host) return NextResponse.json({ error: 'The Master is not running' }, { status: 503 });
    await change(auth.userId);
    await host.telegram.sync();
    // A new bot is useless until the user's chat is known, so the code is shown at once.
    if (!host.telegram.view().pairedName) host.telegram.startPairing();
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof TelegramError) {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.code === 'delivery_failed' ? 502 : 400 },
      );
    }
    logger.error({ error }, 'The Telegram bot could not be changed');
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/** Use this bot. Its token is never returned. */
export function PUT(request: NextRequest) {
  return changeBot(request, async (userId) => {
    const body = await request.json().catch(() => null) as { token?: unknown } | null;
    await connectTelegram(userId, body?.token);
  });
}

export function DELETE(request: NextRequest) {
  return changeBot(request, disconnectTelegram);
}
