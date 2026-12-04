import test from "node:test";
import assert from "node:assert/strict";
import { bindParams, isConnectionLost } from "../src/utils/sqlParams.js";

const fakeRequest = () => ({ inputs: {}, input(k, v) { this.inputs[k] = v; } });

test("binds ? in order", () => {
  const r = fakeRequest();
  const sql = bindParams(r, "SELECT * FROM t WHERE a = ? AND b = ?", [1, "x"]);
  assert.equal(sql, "SELECT * FROM t WHERE a = @app_param_0 AND b = @app_param_1");
  assert.deepEqual(r.inputs, { app_param_0: 1, app_param_1: "x" });
});

test("ignores ? inside string literals and keeps escapes", () => {
  const r = fakeRequest();
  const sql = bindParams(r, "SELECT N'why?' AS q, 'it''s ?' AS z WHERE id = ?", [7]);
  assert.equal(sql, "SELECT N'why?' AS q, 'it''s ?' AS z WHERE id = @app_param_0");
  assert.deepEqual(r.inputs, { app_param_0: 7 });
});

test("ignores ? inside comments and bracketed identifiers", () => {
  const r = fakeRequest();
  const sql = bindParams(r, "SELECT [a?b] -- really?\n/* ? */ FROM t WHERE x = ?", [3]);
  assert.match(sql, /\[a\?b\] -- really\?\n\/\* \? \*\/ FROM t WHERE x = @app_param_0$/);
  assert.deepEqual(r.inputs, { app_param_0: 3 });
});

test("LIKE patterns with ? placeholders still bind", () => {
  const r = fakeRequest();
  const sql = bindParams(r, "WHERE name LIKE CONCAT('%', ?, '%')", ["ab"]);
  assert.equal(sql, "WHERE name LIKE CONCAT('%', @app_param_0, '%')");
});

test("isConnectionLost", () => {
  assert.equal(isConnectionLost({ code: "ECONNRESET" }), true);
  assert.equal(isConnectionLost(new Error("read: socket hang up")), true);
  assert.equal(isConnectionLost(new Error("Invalid column")), false);
  assert.equal(isConnectionLost(null), false);
});
