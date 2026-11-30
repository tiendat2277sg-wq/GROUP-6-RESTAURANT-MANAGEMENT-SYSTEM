import test from "node:test";
import assert from "node:assert/strict";
import { scheduleJob, stopAllJobs, listJobs } from "../src/services/jobScheduler.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("never overlaps runs of the same job", async () => {
  let concurrent = 0, maxConcurrent = 0, runs = 0;
  scheduleJob("slow", 10, async () => {
    concurrent += 1; maxConcurrent = Math.max(maxConcurrent, concurrent); runs += 1;
    await sleep(50);
    concurrent -= 1;
  });
  await sleep(160);
  stopAllJobs();
  assert.equal(maxConcurrent, 1);
  assert.ok(runs >= 2 && runs <= 4, `runs=${runs}`);
});

test("errors are contained and reported", async () => {
  const seen = [];
  scheduleJob("boom", 10, () => { throw new Error("x"); }, { onError: (n, e) => seen.push([n, e.message]) });
  await sleep(40);
  stopAllJobs();
  assert.ok(seen.length >= 1);
  assert.deepEqual(seen[0], ["boom", "x"]);
});

test("stopAllJobs clears registry; duplicate names are ignored", () => {
  const a = scheduleJob("dup", 1000, () => {});
  const b = scheduleJob("dup", 1000, () => {});
  assert.equal(a, b);
  assert.equal(listJobs().length, 1);
  stopAllJobs();
  assert.equal(listJobs().length, 0);
});
