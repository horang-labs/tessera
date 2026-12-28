import { NextRequest, NextResponse } from 'next/server';
import { sessionOrchestrator } from '@/lib/session/session-orchestrator';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import { getSession } from '@/lib/db/sessions';
import { broadcastSessionMutation, getOriginClientIdFromRequest } from '@/lib/ws/mutation-broadcast';
import logger from '@/lib/logger';
import { syncSessionCardTitle } from '@/lib/control/session-progress';
import {
  isSessionOperationConflictError,
  isTerminalHandoffConflictError,
} from '@/lib/terminal/terminal-handoff-lock';

/**
 * PATCH /api/sessions/[id]/rename - Rename a session
 */
export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: sessionId } = await params;

  try {
    const auth = await requireAuthenticatedUserId(req);
    if ('response' in auth) {
      return auth.response;
    }
    const { userId } = auth;
    const body = await req.json();
    const { title, hasCustomTitle } = body;

    if (!title || typeof title !== 'string') {
      return NextResponse.json(
        { error: 'Title is required and must be a string' },
        { status: 400 }
      );
    }

    if (hasCustomTitle !== undefined && typeof hasCustomTitle !== 'boolean') {
      return NextResponse.json(
        { error: 'hasCustomTitle must be a boolean' },
        { status: 400 }
      );
    }

    await sessionOrchestrator.renameSession(
      userId,
      sessionId,
      title,
      hasCustomTitle === undefined ? {} : { hasCustomTitle },
    );
    // Undoing an agent title keeps the hover card in step with the restored title.
    if (hasCustomTitle !== undefined) syncSessionCardTitle(sessionId, title);

    logger.info({ userId, sessionId, title }, 'Session renamed via API');

    const session = getSession(sessionId);
    broadcastSessionMutation(userId, {
      kind: 'updated',
      projectId: session?.project_id,
      sessionId,
      taskId: session?.task_id ?? undefined,
      originClientId: getOriginClientIdFromRequest(req),
    });

    return NextResponse.json({ success: true, title });
  } catch (err: any) {
    if (err.message.includes('Title too long')) {
      return NextResponse.json(
        { error: 'Title too long (max 100 characters)' },
        { status: 400 }
      );
    }

    if (isTerminalHandoffConflictError(err) || isSessionOperationConflictError(err)) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: 409 },
      );
    }

    logger.error({
      sessionId,
      error: err,
      }, 'Failed to rename session');
    return NextResponse.json(
      { error: 'Failed to rename session' },
      { status: 500 }
    );
  }
}
