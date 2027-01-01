import * as dbSessions from '@/lib/db/sessions';
import { getTerminalProviderSession } from '@/lib/db/terminal-provider-sessions';
import type { ControlCallerContext } from './service';

const CLAUDE_PROVIDER_ID = 'claude-code';

/**
 * Name the Session whose conversation is really calling.
 *
 * Claude Code runs background conversations in one shared daemon, and each of
 * them inherits the TESSERA_* variables of whichever Session started that
 * daemon. The conversation ID Claude gives its own commands stays correct, so
 * it wins over the injected Session when Tessera knows that conversation.
 */
export function resolveConversationCaller(
  context: ControlCallerContext,
  conversationId: string,
): ControlCallerContext {
  if (!context.sessionId) return context;
  // Another provider's CLI may merely have inherited the variable.
  const injected = dbSessions.getSession(context.sessionId);
  if (injected && injected.provider !== CLAUDE_PROVIDER_ID) return context;

  const sessionId = getTerminalProviderSession(CLAUDE_PROVIDER_ID, conversationId)?.tessera_session_id
    // A Session that never reported a conversation uses its own ID for it.
    ?? (dbSessions.getSession(conversationId)?.provider === CLAUDE_PROVIDER_ID ? conversationId : undefined);
  if (!sessionId || sessionId === context.sessionId) return context;
  const caller = dbSessions.getManagedSessionCallerContext(sessionId);
  if (!caller) return context;
  return { agentEnvironment: context.agentEnvironment, sessionId, ...caller };
}
