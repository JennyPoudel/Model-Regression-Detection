/**
 * A requests-per-minute limiter for network calls. Free-tier providers cap
 * requests per minute (Gemini Flash-Lite at about 15), and concurrency alone
 * doesn't help: 8 fast calls in parallel still arrive in the same second.
 *
 * It spaces call STARTS evenly at 60 000 / rpm milliseconds apart. The
 * gateway calls it right before each network attempt, retries included,
 * and never on a cache hit, so a fully cached run is never slowed down.
 */
export type RateLimiter = () => Promise<void>;

export function createRateLimiter(
  requestsPerMinute: number,
  clock: { now: () => number; sleep: (ms: number) => Promise<void> } = {
    now: () => Date.now(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  },
): RateLimiter {
  if (!(requestsPerMinute > 0)) throw new Error(`requestsPerMinute must be positive, got ${requestsPerMinute}`);
  const spacingMs = 60_000 / requestsPerMinute;
  let nextSlot = 0;

  return async () => {
    // Reserve a slot synchronously, before awaiting, so concurrent callers
    // each get a distinct slot instead of all seeing the same nextSlot.
    const now = clock.now();
    const slot = Math.max(now, nextSlot);
    nextSlot = slot + spacingMs;
    if (slot > now) await clock.sleep(slot - now);
  };
}
