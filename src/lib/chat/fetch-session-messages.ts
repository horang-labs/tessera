const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 2;

/**
 * Reads a page of session messages, giving up on a request that stalls.
 *
 * A phone that slept or changed networks can leave a request pending forever,
 * and the chat view shows "Loading" for as long as it does. Only a stalled or
 * failed connection is retried; an HTTP error is returned to the caller.
 */
export async function fetchSessionMessages(
  sessionId: string,
  params: URLSearchParams,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<{ response: Response; result: any }> {
  for (let attempt = 1; ; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/messages?${params}`, {
        signal: controller.signal,
      });
      // The body can stall as well, so it is read under the same timeout.
      return { response, result: response.ok ? await response.json() : null };
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error;
    } finally {
      clearTimeout(timer);
    }
  }
}
