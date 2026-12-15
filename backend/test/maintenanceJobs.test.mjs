import test from 'node:test';
import assert from 'node:assert/strict';
import {runMaintenanceJobs, MAINTENANCE_INTERVALS} from '../src/services/maintenanceJobs.js';

test('maintenance records only successful jobs and retries failed cleanup without delaying other jobs', async () => {
  const done = new Map();
  const redis = {
    async exists(key) { return done.has(key); },
    async set(key, _value, options) { done.set(key, options.EX); },
  };
  let cleanups = 0, reminders = 0;
  const jobs = [
    ['stale-data', MAINTENANCE_INTERVALS.staleData, () => (++cleanups === 1 ? {failed:['staleReservations']} : {})],
    ['reminders', MAINTENANCE_INTERVALS.reminders, () => { reminders++; }],
  ];
  await assert.rejects(runMaintenanceJobs(redis, 'fixture', jobs), /staleReservations/);
  await runMaintenanceJobs(redis, 'fixture', jobs);
  await runMaintenanceJobs(redis, 'fixture', jobs);
  assert.deepEqual([cleanups,reminders],[2,1]);
  assert.equal(done.get('fixture:stale-data:done'),1800);
  done.delete('fixture:stale-data:done');
  await runMaintenanceJobs(redis, 'fixture', jobs);
  assert.deepEqual([cleanups,reminders],[3,1]);
});


test('maintenance HTTP requests share one lease and retry after a failed worker', async t => {
  const {once} = await import('node:events');
  const {default:express} = await import('express');
  const {createMaintenanceRouter} = await import('../src/routes/cron.js');
  const started = Promise.withResolvers();
  const finish = Promise.withResolvers();
  const leases = new Map();
  let runs = 0;
  let released = 0;
  const redis = {
    async set(key, token, options) {
      assert.deepEqual(options,{NX:true,EX:360});
      if (leases.has(key)) return null;
      leases.set(key,token);
      return 'OK';
    },
    async eval(_script,{keys:[key],arguments:[owner]}) {
      assert.equal(leases.get(key),owner);
      leases.delete(key);
      released++;
      return 1;
    },
  };
  const app = express();
  app.use(createMaintenanceRouter({
    secret:()=> 'fixture-cron-secret',
    ready:async()=>{},
    realtime:async()=>({pub:redis}),
    runJobs:async() => {
      runs++;
      if (runs === 1) {
        started.resolve();
        await finish.promise;
        throw new Error('fixture failed job');
      }
    },
  }));
  app.use((_error,_req,res,_next)=>res.status(500).json({error:'fixture failure'}));
  const server = app.listen(0,'127.0.0.1');
  t.after(async()=> {
    finish.resolve();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  });
  await once(server,'listening');
  const url = `http://127.0.0.1:${server.address().port}/maintenance`;
  const request = headers => fetch(url,{headers,signal:AbortSignal.timeout(6000)});
  assert.equal((await request()).status,401);
  assert.equal(runs,0);
  const headers = {Authorization:'Bearer fixture-cron-secret'};
  const first = request(headers);
  await Promise.race([started.promise,first]);
  try {
    const parallel = await request(headers);
    assert.deepEqual(await parallel.json(),{skipped:true});
    assert.equal(runs,1);
  } finally {
    finish.resolve();
  }
  assert.equal((await first).status,500);
  assert.equal(leases.size,0);
  const retry = await request(headers);
  assert.deepEqual(await retry.json(),{ok:true});
  assert.deepEqual([runs,released,leases.size],[2,2,0]);
});
