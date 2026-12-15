import assert from "node:assert/strict";
import { test } from "node:test";
import { OMAKASE_SEAT_CODES } from "../src/utils/omakaseAreaSeeder.js";
import { checkTableCount } from "../src/utils/tableBookingRules.js";

test("Omakase has eight fixed seats and requires one seat per guest", () => {
  assert.deepEqual(OMAKASE_SEAT_CODES, [
    "OMK-01", "OMK-02", "OMK-03", "OMK-04", "OMK-05", "OMK-06", "OMK-07", "OMK-08",
  ]);
  const areaNames = ["Omakase Area"];
  assert.equal(checkTableCount({ areaNames, tableCount: 8, guestCount: 8 }), null);
  assert.equal(checkTableCount({ areaNames, tableCount: 2, guestCount: 2 }), null);
  assert.ok(checkTableCount({ areaNames, tableCount: 1, guestCount: 2 }));
  assert.ok(checkTableCount({ areaNames, tableCount: 3, guestCount: 2, diningPurpose: "birthday" }));
  assert.equal(checkTableCount({ areaNames: ["Standard Area"], tableCount: 1, guestCount: 2 }), null);
});
