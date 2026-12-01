import test from "node:test";
import assert from "node:assert/strict";
import { isRateLimit, rateLimitDelay } from "../src/utils/rateLimit.js";

test("FazerCards kutish vaqtini xabardan oladi", () => {
  assert.equal(rateLimitDelay({ message: "Слишком много запросов. Повторите через 44 с." }), 44000);
  assert.equal(rateLimitDelay({ message: "Повторите через 12 с." }), 12000);
  assert.equal(rateLimitDelay({ message: "Повторите через 2 минуты." }), 120000);
});

test("Retry-After sarlavhasi xabardan ustun", () => {
  assert.equal(rateLimitDelay({ retryAfter: "7", message: "Повторите через 44 с." }), 7000);
  assert.equal(rateLimitDelay({ retryAfterMs: 3000, message: "Повторите через 44 с." }), 3000);
});

test("429 va matndagi limit xatosi aniqlanadi", () => {
  assert.equal(isRateLimit({ status: 429 }), true);
  assert.equal(isRateLimit({ message: "Слишком много запросов" }), true);
  assert.equal(isRateLimit({ status: 500, message: "Server error" }), false);
});
