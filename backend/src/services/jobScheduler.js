/**
 * Minimal in-process job scheduler.
 *
 * Replaces the loose `setInterval(...)` calls scattered over index.js and
 * cronService.js. Guarantees that matter in production:
 *   - no overlapping runs: a slow job is skipped (not stacked) on the next tick;
 *   - an error in one job never escapes or kills the process;
 *   - timers are unref'd so they never keep the process alive on shutdown;
 *   - one place to start/stop everything (graceful shutdown, tests).
 */
const jobs = new Map();

/**
 * @param {string} name unique job name (used in logs)
 * @param {number} everyMs interval in milliseconds
 * @param {() => Promise<unknown>|unknown} task
 * @param {{ runOnStart?: boolean, onError?: (name: string, err: Error) => void }} [options]
 */
export function scheduleJob(name, everyMs, task, options = {}) {
  if (jobs.has(name)) return jobs.get(name).handle;

  const state = { running: false, runs: 0, skipped: 0, lastError: null };
  const onError = options.onError || ((jobName, err) => console.warn(`[jobs] ${jobName} failed:`, err?.message || err));

  const tick = async () => {
    if (state.running) {
      state.skipped += 1;
      return;
    }
    state.running = true;
    try {
      await task();
      state.lastError = null;
    } catch (err) {
      state.lastError = err;
      onError(name, err);
    } finally {
      state.running = false;
      state.runs += 1;
    }
  };

  const timer = setInterval(tick, everyMs);
  timer.unref?.();
  const handle = { name, stop: () => stopJob(name), runNow: tick, state };
  jobs.set(name, { timer, handle });
  if (options.runOnStart) void tick();
  return handle;
}

export function stopJob(name) {
  const entry = jobs.get(name);
  if (!entry) return false;
  clearInterval(entry.timer);
  jobs.delete(name);
  return true;
}

export function stopAllJobs() {
  for (const name of [...jobs.keys()]) stopJob(name);
}

export function listJobs() {
  return [...jobs.values()].map(({ handle }) => ({ name: handle.name, ...handle.state, lastError: handle.state.lastError?.message || null }));
}
