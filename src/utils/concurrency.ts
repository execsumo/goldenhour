/**
 * A tiny counting semaphore for bounding concurrent async operations.
 *
 * Why a leaf module: the Gemini client needs to cap in-flight HTTP requests
 * across two call sites (image fan-out and prompt enhancement), and the cap
 * logic is worth testing in isolation -- through the network layer it would
 * only be observable via fetch mocks and timing.
 */

/**
 * Creates a limiter allowing at most `limit` concurrent acquisitions.
 * Each acquisition resolves to a release function; call it exactly once when
 * the guarded operation finishes (calling it more than once is harmless).
 * Waiters are woken FIFO, one per release.
 */
export function createConcurrencyLimiter(limit: number): () => Promise<() => void> {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(`Concurrency limit must be a positive integer, got ${limit}`);
  }

  let active = 0;
  const waiters: Array<() => void> = [];

  return function acquire(): Promise<() => void> {
    return new Promise((resolve) => {
      const attempt = () => {
        if (active < limit) {
          active++;
          let released = false;
          resolve(() => {
            if (released) return;
            released = true;
            active--;
            // Hand the freed slot straight to the longest-waiting caller.
            // The woken attempt re-checks the count itself, so a stale wake-up
            // could only re-queue, never double-acquire.
            waiters.shift()?.();
          });
        } else {
          waiters.push(attempt);
        }
      };
      attempt();
    });
  };
}