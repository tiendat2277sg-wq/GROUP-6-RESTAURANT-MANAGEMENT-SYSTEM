import test from 'node:test';
import assert from 'node:assert/strict';
import { createLazyMaintenance } from '../src/middleware/lazyMaintenance.js';

const run = async (mw, method, path) => { let nexted = false; await mw({ method, path }, {}, () => { nexted = true; }); return nexted; };

test('runs the expiry sweep at most once per interval for watched GET routes', async () => {
  let calls = 0, t = 0;
  const mw = createLazyMaintenance({ sweep: async () => { calls++; }, intervalMs: 1000, now: () => t, enabled: () => true });
  assert.equal(await run(mw, 'GET', '/reservations/settings'), true);
  assert.equal(await run(mw, 'GET', '/staff/tables'), true);
  assert.equal(calls, 1);
  t = 1500;
  await run(mw, 'GET', '/staff/tables');
  assert.equal(calls, 2);
});

test('ignores writes and unrelated routes, and never blocks on sweep errors', async () => {
  let calls = 0;
  const mw = createLazyMaintenance({ sweep: async () => { calls++; throw new Error('db down'); }, now: () => 0, intervalMs: 1, enabled: () => true });
  assert.equal(await run(mw, 'POST', '/reservations'), true);
  assert.equal(await run(mw, 'GET', '/menu'), true);
  assert.equal(calls, 0);
  assert.equal(await run(mw, 'GET', '/reservations/x'), true);
  assert.equal(calls, 1);
});

test('runs extra jobs every extra interval and isolates failures', async () => {
  const calls = [];
  let t = 0;
  const mw = createLazyMaintenance({
    sweep: async () => {}, intervalMs: 1000, extraIntervalMs: 5000, now: () => t, enabled: () => true,
    extraJobs: [['a', async () => { calls.push('a'); throw new Error('x'); }], ['b', async () => { calls.push('b'); }]],
  });
  await run(mw, 'GET', '/staff/tables');
  assert.deepEqual(calls, ['a', 'b']);
  t = 2000;
  await run(mw, 'GET', '/staff/tables');
  assert.deepEqual(calls, ['a', 'b']);
  t = 6000;
  await run(mw, 'GET', '/staff/tables');
  assert.deepEqual(calls, ['a', 'b', 'a', 'b']);
});
