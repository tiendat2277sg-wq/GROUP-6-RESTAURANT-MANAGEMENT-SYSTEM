import assert from "node:assert/strict";
import { test } from "node:test";
import pool from "../src/db.js";
import { runReservationReminders } from "../src/services/reminderService.js";

test("a failed reminder remains pending and is marked sent only after a successful retry", async (t) => {
  const reservation = {
    reservation_id: 42,
    reservation_start_at: new Date("2026-12-07T11:00:00Z"),
    recipient_email: "guest@example.invalid",
    recipient_name: "Test Guest",
  };
  let sent = false;
  const updateIds = [];
  t.mock.method(pool, "query", async () => [sent ? [] : [reservation]]);
  t.mock.method(pool, "getConnection", async () => ({
    beginTransaction: async () => {},
    commit: async () => {},
    rollback: async () => {},
    release() {},
    async query(query, bindings) {
      if (query.includes("sp_getapplock")) return [[{ lock_result: 0 }]];
      if (query.includes("SET reminder_sent = 1")) {
        updateIds.push(...bindings);
        sent = true;
        return [[], {}];
      }
      return [sent ? [] : [reservation]];
    },
  }));
  const sendEmail = t.mock.fn(async () => ({ sent: false, error: "SMTP unavailable" }));
  await runReservationReminders({ sendEmail });
  assert.deepEqual(updateIds, []);
  assert.equal(sendEmail.mock.callCount(), 1);

  sendEmail.mock.mockImplementation(async () => ({ sent: true }));
  await runReservationReminders({ sendEmail });
  await runReservationReminders({ sendEmail });
  assert.deepEqual(updateIds, [42]);
  assert.equal(sendEmail.mock.callCount(), 2);
});
