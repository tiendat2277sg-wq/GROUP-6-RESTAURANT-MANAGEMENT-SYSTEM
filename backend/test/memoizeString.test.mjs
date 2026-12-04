import test from "node:test";
import assert from "node:assert/strict";
import { memoizeString } from "../src/utils/memoizeString.js";
test("caches, bounds, passes non-strings through", () => {
  let calls = 0;
  const f = memoizeString((s) => { calls++; return s.toUpperCase(); }, 3);
  assert.equal(f("a"), "A"); assert.equal(f("a"), "A"); assert.equal(calls, 1);
  f("b"); f("c"); f("d"); f("a");
  assert.equal(calls, 5); // "a" was evicted
  assert.throws(() => f(5)); // non-strings go straight to fn
});
