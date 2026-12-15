import { runExpirySweep } from '../services/cronService.js';
import { sweepNoShows } from '../services/noShowSweeper.js';
import { runStaleDataCleanup } from '../services/staleDataCleaner.js';
import { runReservationReminders } from '../services/reminderService.js';

// Serverless hosts (Vercel Hobby) cannot run cron jobs or setInterval, so the background
// housekeeping never runs there. Run it opportunistically, at most once per interval per
// instance, before reservation/table reads:
//  - expiry sweep of unpaid reservation holds (every minute)
//  - no-show marking, stuck "Cleaning" tables / stale data, reservation reminders (every 5 min)
const DEFAULT_INTERVAL_MS = 60_000;
const EXTRA_INTERVAL_MS = 300_000;
// A request waits at most this long for housekeeping; the work keeps running in the
// background so the first request after an idle minute is not stuck behind a cold DB.
const SWEEP_TIMEOUT_MS = 1_500;
const WATCHED = /^\/(reservations|staff|manager|customer|tables|public)(\/|$)/;

export const defaultExtraJobs = [
  ['no-shows', sweepNoShows],
  ['stale-data', () => runStaleDataCleanup()],
  ['reminders', () => runReservationReminders()],
];

export function createLazyMaintenance({
  sweep = runExpirySweep,
  extraJobs = [],
  intervalMs = DEFAULT_INTERVAL_MS,
  extraIntervalMs = EXTRA_INTERVAL_MS,
  now = () => Date.now(),
  enabled = () => process.env.LAZY_MAINTENANCE !== 'off',
} = {}) {
  let lastRun = -Infinity;
  let lastExtra = -Infinity;
  let extraRunning = false;
  const withTimeout = (fn) => Promise.race([
    Promise.resolve().then(fn),
    new Promise((resolve) => setTimeout(resolve, SWEEP_TIMEOUT_MS).unref?.()),
  ]);
  return async function lazyMaintenance(req, _res, next) {
    try {
      if (enabled() && req.method === 'GET' && WATCHED.test(req.path)) {
        if (now() - lastRun >= intervalMs) {
          lastRun = now();
          await withTimeout(sweep);
        }
        if (extraJobs.length && now() - lastExtra >= extraIntervalMs) {
          lastExtra = now();
          // Each job is independent: one failing must not stop the others.
          if (!extraRunning) {
            extraRunning = true;
            const all = Promise.allSettled(extraJobs.map(async ([name, run]) => {
              try { await run(); } catch (error) { console.error(`[lazyMaintenance] ${name} failed:`, error.message); }
            })).finally(() => { extraRunning = false; });
            await withTimeout(() => all);
          }
        }
      }
    } catch (error) {
      console.error('[lazyMaintenance] expiry sweep failed:', error.message);
    }
    next();
  };
}

export default createLazyMaintenance({ extraJobs: defaultExtraJobs });
