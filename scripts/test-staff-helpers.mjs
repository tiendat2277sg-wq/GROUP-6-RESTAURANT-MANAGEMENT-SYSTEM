import test from 'node:test';
import assert from 'node:assert/strict';
import { countKdsOrders, groupKdsTickets } from '../frontend/src/features/staff-dashboard/utils/kdsHelpers.js';
test('KDS badge counts orders, same as cards (bug 12)', () => {
  const t = [{order_id:1},{order_id:1},{order_id:2}];
  assert.equal(countKdsOrders(t), 2);
  assert.equal(countKdsOrders(t), groupKdsTickets(t).length);
});
test('tickets without order_id group by table+sent_at', () => {
  assert.equal(countKdsOrders([{table_number:3,sent_at:'a'},{table_number:3,sent_at:'a'}]), 1);
});
import { computeGanttRange } from '../frontend/src/features/staff-dashboard/utils/ganttRange.js';
test('gantt range covers bookings after 20:00 and 22:00 (bug 15)', () => {
  const r = computeGanttRange({open_time:'10:00',close_time:'22:00'}, [{start_time:'21:30',end_time:'23:15'}]);
  assert.equal(r.closeMins, 24*60);
  assert.equal(computeGanttRange(null, []).closeMins, 22*60);
  assert.equal(computeGanttRange({open_time:'10:00',close_time:'20:00'}, []).closeMins, 20*60);
});
import { shouldAutoSend, kdsSendDeadline } from '../frontend/src/features/staff-dashboard/utils/kdsHelpers.js';
test('KDS auto-send deadline (bug 1)', () => {
  const now = new Date('2026-11-12T10:00:00');
  assert.equal(shouldAutoSend('2026-11-12T10:10:00', now), true);
  assert.equal(shouldAutoSend('2026-11-12T11:00:00', now), false);
  assert.equal(shouldAutoSend('2026-11-12T07:00:00', now), false);
  assert.equal(kdsSendDeadline('2026-11-12T10:15:00').getHours()*60 + kdsSendDeadline('2026-11-12T10:15:00').getMinutes(), 600);
});
import { readFileSync } from 'node:fs';
test('every confirm-dialog action has a config and a handler (bug 4)', () => {
  const src = readFileSync(new URL('../frontend/src/features/staff-dashboard/components/ReservationManagement.jsx', import.meta.url), 'utf8');
  const cfgBlock = src.slice(src.indexOf('const CONFIRM_ACTIONS = {'), src.indexOf('const TIMELINE_ACTION_COLOR'));
  const cfgKeys = [...cfgBlock.matchAll(/^  ([a-z_]+): \{/gm)].map(m => m[1]);
  const dispatched = [...src.matchAll(/setConfirmDialog\(\{ action: "([a-z_]+)"/g)].map(m => m[1]);
  assert.ok(dispatched.length >= 5);
  for (const a of new Set(dispatched.filter(x => x !== "view"))) {
    assert.ok(cfgKeys.includes(a), `no CONFIRM_ACTIONS entry for "${a}"`);
    assert.ok(src.includes(`confirmDialog.action === "${a}"`), `no handler branch for "${a}"`);
  }
});
