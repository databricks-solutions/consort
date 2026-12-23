// Poll WITHOUT overlap: the next pull starts only after the previous one settles, then waits the
// interval. A `setInterval` poll fires on the clock whether or not the last request finished, so when
// the server slows its requests pile up; a fan-out page polls several per lane, and the pile filled the
// browser's per-host connection pool. The live `/api/state` poll then queued behind it until its own
// timeout, so the board froze on the PREVIOUS sprint's lanes with no error. Returns the stop function.
export function pollSerially(pull: () => Promise<unknown>, intervalMs: number): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const tick = async () => {
    if (stopped) return;
    try {
      await pull();
    } catch {
      /* best-effort: the next tick retries */
    }
    if (!stopped) timer = setTimeout(tick, intervalMs);
  };
  void tick();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
