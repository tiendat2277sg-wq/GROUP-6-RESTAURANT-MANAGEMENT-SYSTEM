import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');

test('promotion delete/toggle use promotion_id (not promo_code_id)', () => {
  const src = read('../src/controllers/promotionsController.js');
  assert.match(src, /DELETE FROM dbo\.Promotions/);
  assert.doesNotMatch(src, /DELETE FROM dbo\.PromoCodes\s+WHERE\s+promo_code_id/i);
});

test('revenue is computed from the shared receiptRows in every report', () => {
  for (const f of ['adminAnalyticsController.js', 'adminController.js']) {
    assert.match(read(`../src/controllers/${f}`), /receiptRows/, `${f} must use receiptRows`);
  }
  assert.match(read('../src/routes/staff.js'), /receiptRows/);
});

test('debug/maintenance endpoints stay removed', () => {
  const menu = read('../src/routes/menu.routes.js');
  assert.doesNotMatch(menu, /fix-404/);
  assert.doesNotMatch(menu, /\/sync/);
});

test('unrouted test-data helpers are not exposed as routes', () => {
  const routes = fs.readdirSync(new URL('../src/routes/', import.meta.url))
    .map((f) => read(`../src/routes/${f}`)).join('\n');
  assert.doesNotMatch(routes, /seedTestReservations|clearTestReservations/);
});

test('error responses on touched routes do not leak raw 500 messages', () => {
  assert.doesNotMatch(read('../src/controllers/menuController.js'), /status\(500\)\.json\(\{ success: false, message: error\.message \}\)/);
  assert.doesNotMatch(read('../src/routes/ai.routes.js'), /message: error\.message/);
  assert.doesNotMatch(read('../src/routes/staff.js'), /message: error\.message \|\| "Failed to upload report"/);
});

// The production DB has triggers on dbo.Orders (SQL Server error 334 when OUTPUT has no INTO).
// Any INSERT/UPDATE on Orders or KitchenTickets with a bare OUTPUT breaks checkout with HTTP 500.
test('writes to Orders/KitchenTickets never use OUTPUT without INTO', () => {
  const files = [
    '../src/controllers/ordersController.js',
    '../src/controllers/qrSessionController.js',
    '../src/controllers/staffReservationController.js',
    '../src/repositories/OrderRepository.js',
  ];
  for (const f of files) {
    const src = read(f);
    const stmts = src.split(/(?=INSERT INTO dbo\.(?:Orders|KitchenTickets)\b|UPDATE dbo\.Orders\b)/i).slice(1);
    for (const s of stmts) {
      const head = s.slice(0, 700);
      const out = head.match(/OUTPUT\s+(?:INSERTED|DELETED)\.[^\n]*/i);
      if (out) assert.match(out[0], /\bINTO\b/i, `${f}: bare OUTPUT near "${s.slice(0, 60).replace(/\s+/g, ' ')}"`);
    }
  }
});

test('updatePromotion saves the description field', () => {
  const src = read('../src/controllers/promotionsController.js');
  const upd = src.slice(src.indexOf('export const updatePromotion'));
  assert.match(upd, /description\s*=\s*CASE WHEN @hasDescription/);
});

test('item counts are translated as a whole word, never "Món" + "s"', () => {
  for (const f of ['menu/components/MenuCartDrawer.jsx', 'reservations/components/PreorderModal.jsx', 'reservations/components/PreorderPanel.jsx', 'staff-dashboard/components/ReservationManagement.jsx']) {
    assert.doesNotMatch(read(`../../frontend/src/features/${f}`), /translateLabel\("item"\)\}\{/, `${f} appends "s" to a translated word`);
  }
});

test('protected pages send guests to the sign-in form, not the bare home page', () => {
  assert.match(read('../../frontend/src/features/auth/components/RequireRole.jsx'), /Navigate to="\/login"/);
});
