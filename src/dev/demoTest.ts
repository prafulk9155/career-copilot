// Unit test for the public demo's limits: npm run test:demo
import assert from "node:assert/strict";
import { DemoLimiter, DemoLimitError } from "../server/demo.js";

const t0 = Date.parse("2026-12-22T10:00:00Z");
const limiter = new DemoLimiter(2, 4);
limiter.take("a", t0);
limiter.take("a", t0 + 1000);
assert.throws(() => limiter.take("a", t0 + 2000), DemoLimitError, "third run in an hour is refused");
limiter.take("b", t0 + 3000); // another visitor is not affected
limiter.take("a", t0 + 61 * 60 * 1000); // an hour later it works again
assert.throws(() => limiter.take("c", t0 + 62 * 60 * 1000), /limit for today/, "daily total");
limiter.take("c", t0 + 24 * 60 * 60 * 1000); // next day
console.log("\u2713 demo limits: per visitor, daily total, reset");
