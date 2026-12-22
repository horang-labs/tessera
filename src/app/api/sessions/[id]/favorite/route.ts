import { NextRequest, NextResponse } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import { getSession, updateSession } from '@/lib/db/sessions';
import { broadcastSessionMutation, getOriginClientIdFromRequest } from '@/lib/ws/mutation-broadcast';
import logger from '@/lib/logger';

/**
 * PATCH /api/sessions/[id]/favorite
 * Stars or unstars a Session. Works for standalone and Worktree-linked Sessions.
 * Body: { favorite: boolean }
 * Returns: { ok: true, favoritedAt: string | null }
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) {
  const auth = await requireAuthenticatedUserId(req);
  if ('response' in auth) return auth.response;

  const { id } = await params;
  if (!id || id.includes('..') || id.includes('/')) {
    return NextResponse.json({ error: 'Invalid session ID' }, { status: 400 });
  }

  const session = getSession(id);
  if (!session) {
    return NextResponse.json({ error: 'Session not found' }, { status: 404 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 });
  }

  const { favorite } = (body ?? {}) as { favorite?: unknown };
  if (typeof favorite !== 'boolean') {
    return NextResponse.json({ error: 'favorite must be a boolean' }, { status: 400 });
  }

  // Keep the original star time when the Session is already a favorite, so a
  // repeated request does not reorder it.
  const favoritedAt = favorite
    ? session.favorited_at ?? new Date().toISOString()
    : null;

  try {
    // Starring is not Session activity: leave updated_at (recent-work order) alone.
    updateSession(id, { favorited_at: favoritedAt }, { skipTimestamp: true });
    broadcastSessionMutation(auth.userId, {
      kind: 'updated',
      projectId: session.project_id,
      sessionId: id,
      taskId: session.task_id ?? undefined,
      originClientId: getOriginClientIdFromRequest(req),
    });
    return NextResponse.json({ ok: true, favoritedAt });
  } catch (err: unknown) {
    logger.error({ sessionId: id, error: err }, 'Failed to update session favorite');
    return NextResponse.json({ error: 'Failed to update session favorite' }, { status: 500 });
  }
}
