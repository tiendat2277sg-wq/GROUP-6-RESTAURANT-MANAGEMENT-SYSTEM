import { runExpirySweep, runPaymentPoll } from './cronService.js';
import { runOtpLifecycleCleanup } from '../utils/otpService.js';
import { runReservationReminders } from './reminderService.js';
import { sweepNoShows } from './noShowSweeper.js';
import { runStaleDataCleanup } from './staleDataCleaner.js';

export const MAINTENANCE_INTERVALS = {otp:300, reminders:900, noShows:300, staleData:1800};

const maintenanceJobs = [
  ['expiry', 0, runExpirySweep],
  ['payments', 0, runPaymentPoll],
  ['otp', MAINTENANCE_INTERVALS.otp, runOtpLifecycleCleanup],
  ['reminders', MAINTENANCE_INTERVALS.reminders, runReservationReminders],
  ['no-shows', MAINTENANCE_INTERVALS.noShows, sweepNoShows],
  ['stale-data', MAINTENANCE_INTERVALS.staleData, runStaleDataCleanup],
];

// The maintenance route owns the distributed lock. Mark a job complete only after success.
export async function runMaintenanceJobs(redis, namespace, jobs = maintenanceJobs) {
  const errors = [];
  for (const [name, seconds, run] of jobs) {
    const key = `${namespace}:${name}:done`;
    try {
      if (seconds && await redis.exists(key)) continue;
      const result = await run();
      if (result?.failed?.length) throw new Error(result.failed.join(', '));
      if (seconds) await redis.set(key, '1', {EX:seconds});
    } catch (error) {
      errors.push(new Error(`${name}: ${error.message}`, {cause:error}));
    }
  }
  if (errors.length) throw new AggregateError(errors, errors.map(error => error.message).join('; '));
}
