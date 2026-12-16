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

test('cancelling or changing an item recomputes service_charge, not just subtotal', () => {
  const src = read('../src/controllers/qrSessionController.js');
  assert.match(src, /async function recalcOrderChargesAndTotal/);
  assert.equal((src.match(/await recalcOrderChargesAndTotal\(conn, item\.order_id\)/g) || []).length, 2);
});

test('"Sake nigiri" is matched as salmon nigiri before the sake-drink rule', () => {
  const src = read('../../frontend/src/features/menu/data/menuAssets.js');
  assert.ok(src.indexOf("includes('sake nigiri')") > -1 && src.indexOf("includes('sake nigiri')") < src.indexOf("includes('sake')"));
});

test('cancel-confirm toast has a light background so its dark text is readable', () => {
  assert.match(read('../../frontend/src/features/menu/components/MenuCartDrawer.jsx'), /minWidth: '300px', background: '#ffffff'/);
});

test('table reset response only uses variables that exist', () => {
  const src = read('../src/controllers/staffController.js');
  const start = src.indexOf('export async function resetTable');
  const body = src.slice(start, src.indexOf('export async function markTableClean'));
  assert.doesNotMatch(body, /releasedTableIds/, 'resetTable referenced an undefined releasedTableIds (HTTP 500 after commit)');
});

test('reservation timeout can see the table it must free, and email.js has a db pool', () => {
  assert.match(read('../src/controllers/customer.controller.js'), /const \{ reservationId \} = await withTransaction/);
  assert.match(read('../src/email.js'), /import pool from "\.\/db\.js"/);
  assert.doesNotMatch(read('../src/controllers/managerReservationController.js'), /resolveShift\(/);
});

// Whole-backend version of the guard above: dbo.Orders has an enabled trigger in production, so no statement
// that writes to Orders may use OUTPUT without INTO (case-insensitive, any file).
test('no INSERT/UPDATE on dbo.Orders anywhere uses a bare OUTPUT', () => {
  const root = new URL('../src/', import.meta.url);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(new URL(`${e.name}/`, dir)))
      : /\.(m?js)$/.test(e.name) ? [new URL(e.name, dir)] : []);
  const bad = [];
  for (const file of walk(root)) {
    if (/test-|\.test\./.test(file.pathname)) continue;
    const src = fs.readFileSync(file, 'utf8');
    for (const m of src.matchAll(/(?:INSERT\s+INTO|UPDATE)\s+dbo\.Orders\b[\s\S]{0,900}?(?=`|;|\bSELECT\b)/gi)) {
      const out = m[0].match(/OUTPUT\s+(?:INSERTED|DELETED)\.[^\n]*/i);
      if (out && !/\bINTO\b/i.test(out[0])) bad.push(`${file.pathname.split('/src/')[1]}: ${out[0].trim()}`);
    }
  }
  assert.deepEqual(bad, []);
});

test('table stage and release labels are translated before display', () => {
  const stage = read('../../frontend/src/components/common/TableStageIndicator.jsx');
  assert.match(stage, /translateLabel\(table\.course_stage\)/);
  assert.match(stage, /translateLabel\(detail\)/);
  const rel = read('../../frontend/src/components/common/TableReleaseIndicator.jsx');
  assert.doesNotMatch(rel, /\{sourceLabel\}<\/span>/, 'source label must go through translateLabel');
});

test('table view ignores unpaid orders left by closed QR sessions', () => {
  const src = read('../src/controllers/tableController.js');
  assert.match(src, /qs\.session_status IN \(N'Active', N'Pending'\)/);
});

test('unpaid-hold expiry no longer relies on an in-request setTimeout', () => {
  assert.doesNotMatch(read('../src/controllers/customer.controller.js'), /setTimeout\(/);
  assert.match(read('../src/index.js'), /app\.use\('\/api', lazyMaintenance\)/);
});

test('every table-view active_order lookup ignores orders of closed QR sessions', () => {
  for (const f of ['../src/controllers/tableController.js', '../src/controllers/staffController.js', '../src/routes/staff.js']) {
    const src = read(f);
    assert.match(src, /qs\.session_status IN \(N'Active', N'Pending'\)/, f);
  }
});

test('resetTable refuses tables with an unpaid order unless forced', () => {
  const src = read('../src/controllers/staffController.js');
  assert.match(src, /code: "UNPAID_ORDER"/);
  assert.match(src, /req\.body\?\.force !== true/);
});

test('lazy maintenance also runs no-show, stale-data and reminder jobs', () => {
  const src = read('../src/middleware/lazyMaintenance.js');
  for (const name of ['sweepNoShows', 'runStaleDataCleanup', 'runReservationReminders']) assert.match(src, new RegExp(name));
});

test('QR session history is hidden once the session has been closed for over 15 minutes', () => {
  const src = read('../src/controllers/qrSessionController.js');
  assert.match(src, /session_status IN \(N'Active', N'Pending'\)\s*\n\s*OR closed_at >= DATEADD\(MINUTE, -15/);
});

test('table hold and payment wait are both fixed at 15 minutes and cannot be changed', async () => {
  const shared = await import('../../shared/reservationDeposit.js');
  assert.equal(shared.TABLE_HOLD_MINUTES, 15);
  assert.equal(shared.DEPOSIT_HOLD_MINUTES, 15);
  assert.match(read('../src/routes/staff.js'), /cannot be extended/);
  assert.match(read('../src/controllers/adminSettingsController.js'), /no_show_grace_default_min'\) setting_value = String\(TABLE_HOLD_MINUTES\)/);
  for (const f of ['../src/routes/reservations.js', '../src/controllers/customerReservationController.js']) {
    assert.doesNotMatch(read(f), /table_hold_min\) \|\| 15/, f);
  }
});

test('resetTable closes the open occupancy session and the stuck-Cleaning cleaner clears orphan sessions', () => {
  const staff = read('../src/controllers/staffController.js');
  assert.match(staff, /UPDATE dbo\.TableOccupancySessions[\s\S]{0,200}ManualRelease[\s\S]{0,120}table_id = \? AND released_at IS NULL/);
  assert.match(read('../src/services/staleDataCleaner.js'), /UPDATE dbo\.TableOccupancySessions/);
});

test('reservation list returns per-status totals for the summary cards', () => {
  assert.match(read('../src/controllers/managerReservationController.js'), /statusCounts/);
});

test('tables/status does not show a table as Reserved unless a booking for today is waiting', () => {
  assert.match(read('../src/routes/staff.js'), /row\.table_status === "Reserved" && row\.active_reservation_id == null \? "Available"/);
});

test('releasing a table cancels unstarted kitchen tickets of its abandoned order; cleaner clears orphans', () => {
  assert.match(read('../src/controllers/staffController.js'), /does not cook for a table that has been released/);
  assert.match(read('../src/services/staleDataCleaner.js'), /cancelOrphanKitchenTickets/);
});

test('no overtime penalty, online rule is shared, omakase only needs a valid start time', async () => {
  const bt = await import('../src/services/billTotals.js');
  assert.equal(bt.OMAKASE_OVERTIME_PERCENT, 0);
  const emp = read('../src/controllers/employeeController.js');
  const adm = read('../src/controllers/adminController.js');
  assert.doesNotMatch(emp, /@callerUserId OR sp\.user_id/);
  assert.doesNotMatch(adm, /u\.user_id = @callerUserId OR \(u\.last_login_at/);
  assert.match(read('../src/controllers/customerReservationController.js'), /startMin >= from && startMin < to/);
});

test('manager tables-filtered uses the same Reserved-only-for-today rule', () => {
  assert.match(read('../src/controllers/managerController.js'), /has_today_reservation/);
});

test('admin header sign-out is wired and overrun notification actions work for stored items', () => {
  assert.match(read('../../frontend/src/features/admin-dashboard/layout/AdminLayout.jsx'), /onSignOut=\{handleSignOut\}\n\s+extraAction/);
  const bell = read('../../frontend/src/components/notifications/NotificationBell.jsx');
  assert.match(bell, /getOverrunTableNumber/);
  assert.match(bell, /navigate\("\/staff\/tables"\)/);
  assert.match(bell, /Overrun Warning" && row\.is_read/);
});
