import { NextRequest, NextResponse } from 'next/server';
import { requireAuthenticatedUserId } from '@/lib/auth/api-auth';
import { invalidateProviderSessionOptionsCache } from '@/lib/cli/provider-session-options';
import { jsonError } from '@/lib/http/json-error';
import { triggerModelConfigRefresh } from '@/lib/model-config/refresh';

/** Fetch the model lists again because the user pressed refresh in Settings. */
export async function POST(request: NextRequest) {
  const auth = await requireAuthenticatedUserId(request);
  if ('response' in auth) return auth.response;

  const { ok, changed } = await triggerModelConfigRefresh('manual');
  // Codex and OpenCode lists come from their CLIs, so drop those too.
  invalidateProviderSessionOptionsCache(auth.userId);
  if (!ok) return jsonError('model_refresh_failed', 'Could not fetch the latest model list', 502);
  return NextResponse.json({ changed });
}
