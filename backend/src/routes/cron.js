import express from 'express';
import {randomUUID, timingSafeEqual} from 'node:crypto';
import {getRealtimeClients} from '../redis.js';
import {ensureSocketReady} from '../socket.js';
import {runMaintenanceJobs} from '../services/maintenanceJobs.js';

export function createMaintenanceRouter({
  ready = ensureSocketReady,
  realtime = getRealtimeClients,
  runJobs = runMaintenanceJobs,
  secret = () => process.env.CRON_SECRET,
} = {}) {
  const router = express.Router();
  router.get('/maintenance', async (req, res) => {
    const keySecret = secret();
    const expected = keySecret ? `Bearer ${keySecret}` : '';
    const actual = String(req.headers.authorization || '');
    if (!expected || Buffer.byteLength(actual) !== Buffer.byteLength(expected)
      || !timingSafeEqual(Buffer.from(actual), Buffer.from(expected))) {
      return res.status(401).json({error:'Unauthorized'});
    }

    await ready();
    const {pub} = await realtime();
    const key = `phurai:${process.env.VERCEL_ENV || 'local'}:maintenance`;
    const token = randomUUID();
    // Longer than this function's 300-second maximum execution duration.
    if (!await pub.set(key, token, {NX:true, EX:360})) return res.json({skipped:true});
    try {
      await runJobs(pub, key);
      return res.json({ok:true});
    } finally {
      await pub.eval("if redis.call('get',KEYS[1]) == ARGV[1] then return redis.call('del',KEYS[1]) else return 0 end", {
        keys:[key], arguments:[token],
      });
    }
  });
  return router;
}

export default createMaintenanceRouter();
