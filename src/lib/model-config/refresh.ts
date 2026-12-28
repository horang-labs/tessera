import type { ServerTransportMessage } from '../ws/message-types';
import logger from '../logger';
import { invalidateProviderSessionOptionsCache } from '../cli/provider-session-options';
import {
  refreshRemoteModelConfig,
  type ModelConfigFetchReason,
  type ModelConfigRefreshResult,
} from './remote-config';
import type {
  TelemetryFormFactor,
  TelemetryPromptSource,
  TelemetryProvider,
} from '@/lib/telemetry/usage-dimensions';

// No periodic poll: the remote model config is refreshed (and the usage beacon counted)
// on app launch (server.ts), each Claude session creation (session-orchestrator-lifecycle),
// and each accepted prompt (the prompt-beacon route), plus the Settings refresh button.
// The reason is sent as
// X-Tessera-Event so the Worker can count these independently.

type BroadcastFn = (message: ServerTransportMessage) => void;

// Set by the server entrypoint, also used from Next route handlers (a separate module copy).
const BROADCAST_KEY = Symbol.for('tessera.modelConfigBroadcast');
const broadcastGlobal = globalThis as unknown as Record<symbol, BroadcastFn | undefined>;

export function setModelConfigBroadcast(fn: BroadcastFn): void {
  broadcastGlobal[BROADCAST_KEY] = fn;
}

/**
 * Refresh the remote model config for the given trigger. If the list changed, drop the
 * server-side provider-options cache and notify all connected clients so open model
 * dropdowns re-fetch. Never throws — safe to call fire-and-forget from the session path.
 */
export async function triggerModelConfigRefresh(
  reason: ModelConfigFetchReason,
  dimensions: {
    provider?: TelemetryProvider;
    source?: TelemetryPromptSource;
    formFactor?: TelemetryFormFactor;
  } = {},
): Promise<ModelConfigRefreshResult> {
  try {
    const result = await refreshRemoteModelConfig(reason, {}, dimensions);
    if (result.changed) {
      invalidateProviderSessionOptionsCache();
      broadcastGlobal[BROADCAST_KEY]?.({ type: 'model_config_updated', providerId: 'claude-code' });
      logger.info({ reason }, 'Model config updated from remote');
    }
    return result;
  } catch (error) {
    logger.error({ error, reason }, 'Model config refresh error');
    return { changed: false, ok: false };
  }
}
