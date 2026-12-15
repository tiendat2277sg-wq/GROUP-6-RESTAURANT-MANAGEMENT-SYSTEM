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
