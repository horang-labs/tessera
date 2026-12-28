import { NextRequest, NextResponse } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import { listFavoriteSessions } from '@/lib/db/sessions';
import logger from '@/lib/logger';
import type { FavoriteSessionSummary } from '@/types/session-favorite';

/**
 * GET /api/sessions/favorites
 * Every starred Session across Projects, newest star first. Read from the
 * database because Worktree-linked Sessions of unloaded Projects are not in
 * the client's stores.
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuthenticatedUserId(req);
  if ('response' in auth) return auth.response;

  try {
    const favorites: FavoriteSessionSummary[] = listFavoriteSessions().map((row) => ({
      id: row.id,
      title: row.title,
      projectId: row.project_id,
      projectName: row.project_name,
      taskId: row.task_id,
      provider: row.provider,
      favoritedAt: row.favorited_at,
    }));
    return NextResponse.json({ favorites });
  } catch (err: unknown) {
    logger.error({ error: err }, 'Failed to list favorite sessions');
    return NextResponse.json({ error: 'Failed to list favorite sessions' }, { status: 500 });
  }
}
