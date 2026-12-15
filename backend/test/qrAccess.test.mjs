import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createQrAccess } from '../src/middleware/qrAccess.js';

const makeRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  return res;
};
const makeReq = ({ token, body = {}, params = {} } = {}) => ({
  get: (h) => (h.toLowerCase() === 'x-table-token' ? token : undefined),
  body, params,
});
const run = async (mw, req) => {
  const res = makeRes();
  let nexted = false;
  await mw(req, res, () => { nexted = true; });
  return { res, nexted };
};

test('submit: no token -> 401, query never runs', async () => {
  let calls = 0;
  const { requireQrSession } = createQrAccess(async () => { calls++; return [[{}]]; });
  const { res, nexted } = await run(requireQrSession, makeReq({ body: { sessionId: 5 } }));
  assert.equal(res.statusCode, 401); assert.equal(nexted, false); assert.equal(calls, 0);
});

test('submit: bad session id -> 401', async () => {
  const { requireQrSession } = createQrAccess(async () => [[{}]]);
  for (const sessionId of [undefined, 0, -1, 'abc', 1.5, 2 ** 40]) {
    const { res, nexted } = await run(requireQrSession, makeReq({ token: 't', body: { sessionId } }));
    assert.equal(res.statusCode, 401, `sessionId=${sessionId}`); assert.equal(nexted, false);
  }
});

test('submit: token that does not match the session -> 403', async () => {
  const { requireQrSession } = createQrAccess(async () => [[]]);
  const { res, nexted } = await run(requireQrSession, makeReq({ token: 'wrong', body: { sessionId: 5 } }));
  assert.equal(res.statusCode, 403); assert.equal(nexted, false);
});

test('submit: matching token -> next(), and the SQL binds id + token', async () => {
  let seen;
  const { requireQrSession } = createQrAccess(async (sql, params) => { seen = { sql, params }; return [[{ ok: 1 }]]; });
  const { res, nexted } = await run(requireQrSession, makeReq({ token: 'abc', body: { sessionId: 7 } }));
  assert.equal(nexted, true); assert.equal(res.statusCode, 200);
  assert.deepEqual(seen.params, [7, 'abc']);
  assert.match(seen.sql, /session_status = N'Active'/);
});

test('item: no token, bad id, wrong token, good token', async () => {
  let rows = [];
  const { requireQrItemAccess } = createQrAccess(async () => [rows]);
  assert.equal((await run(requireQrItemAccess, makeReq({ params: { itemId: '3' } }))).res.statusCode, 401);
  assert.equal((await run(requireQrItemAccess, makeReq({ token: 't', params: { itemId: 'x' } }))).res.statusCode, 401);
  assert.equal((await run(requireQrItemAccess, makeReq({ token: 't', params: { itemId: '3' } }))).res.statusCode, 403);
  rows = [{ ok: 1 }];
  assert.equal((await run(requireQrItemAccess, makeReq({ token: 't', params: { itemId: '3' } }))).nexted, true);
});

test('database error fails closed with 500, never next()', async () => {
  const { requireQrItemAccess } = createQrAccess(async () => { throw new Error('db down'); });
  const { res, nexted } = await run(requireQrItemAccess, makeReq({ token: 't', params: { itemId: '3' } }));
  assert.equal(res.statusCode, 500); assert.equal(nexted, false);
  assert.doesNotMatch(JSON.stringify(res.body), /db down/);
});

// Regression guard: these public routes change orders, so each must keep its access check.
test('routes/public.js keeps the QR access checks on every order-changing route', () => {
  const src = fs.readFileSync(new URL('../src/routes/public.js', import.meta.url), 'utf8');
  const need = [
    [/router\.post\("\/qr-order\/submit",\s*requireQrSession,/, 'POST /qr-order/submit'],
    [/router\.delete\("\/qr-order\/items\/:itemId",\s*requireQrItemAccess,/, 'DELETE /qr-order/items/:itemId'],
    [/router\.patch\("\/qr-order\/items\/:itemId\/quantity",\s*requireQrItemAccess,/, 'PATCH /qr-order/items/:itemId/quantity'],
  ];
  for (const [re, name] of need) assert.match(src, re, `${name} lost its access check`);
});

test('public review endpoint only accepts paid orders', () => {
  const src = fs.readFileSync(new URL('../src/controllers/reviewsController.js', import.meta.url), 'utf8');
  assert.match(src, /order_status !== 'Paid'/);
});

test('menu page keeps sending X-Table-Token on every public QR order call', () => {
  const root = new URL('../../frontend/src/features/menu/', import.meta.url);
  for (const f of ['pages/MenuPage.jsx', 'components/MenuCartDrawer.jsx', 'components/MenuHistoryDrawer.jsx']) {
    const src = fs.readFileSync(new URL(f, root), 'utf8');
    const calls = src.match(/\/api\/public\/qr-order\/(submit|items)/g) || [];
    const withToken = src.match(/X-Table-Token/g) || [];
    assert.ok(withToken.length >= calls.length, `${f}: ${calls.length} QR call(s) but ${withToken.length} X-Table-Token header(s)`);
  }
});
