import { runExpirySweep } from '../services/cronService.js';

// Serverless hosts (Vercel Hobby) cannot run a once-a-minute cron, so expired unpaid
// reservation holds would otherwise stay open. Run the expiry sweep opportunistically,
// at most once per interval per instance, before reservation/table reads.
const DEFAULT_INTERVAL_MS = 60_000;
const SWEEP_TIMEOUT_MS = 8_000;
const WATCHED = /^\/(reservations|staff|manager|customer|tables|public)(\/|$)/;

export function createLazyMaintenance({
  sweep = runExpirySweep,
  intervalMs = DEFAULT_INTERVAL_MS,
  now = () => Date.now(),
  enabled = () => process.env.LAZY_MAINTENANCE !== 'off',
} = {}) {
  let lastRun = -Infinity;
  return async function lazyMaintenance(req, _res, next) {
    try {
      if (enabled() && req.method === 'GET' && WATCHED.test(req.path) && now() - lastRun >= intervalMs) {
        lastRun = now();
        await Promise.race([
          Promise.resolve().then(sweep),
          new Promise((resolve) => setTimeout(resolve, SWEEP_TIMEOUT_MS).unref?.()),
        ]);
      }
    } catch (error) {
      console.error('[lazyMaintenance] expiry sweep failed:', error.message);
    }
    next();
  };
}

export default createLazyMaintenance();
