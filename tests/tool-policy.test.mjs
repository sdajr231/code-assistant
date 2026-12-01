import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { acquireService, dispatchTool, ToolFault } from "../lib/tool-policy.ts";

const policy = (options = {}) => ({
  signal: new AbortController().signal, deadline: Date.now() + 5000,
  timeoutMs: 100, readonly: true, onRetry: async () => {}, ...options,
});
const success = { ok: true, text: "ok" };
const unavailable = async () => { throw new ToolFault("transient", "disconnected"); };

test("a transient read retries once and preserves both attempt records", async () => {
  let calls = 0;
  const result = await dispatchTool(policy(), () => ++calls === 1 ? unavailable() : Promise.resolve(success));
  assert.equal(result.ok, true);
  assert.deepEqual(result.attempts.map((attempt) => attempt.failure), ["transient", undefined]);
});

test("an unanswered write stops once even when the adapter ignores cancellation", async () => {
  const result = await Promise.all([
    dispatchTool(policy({ service: "write", readonly: false, timeoutMs: 10 }), () => new Promise(() => {})),
    sleep(30),
  ]).then(([response]) => response);
  assert.equal(result.uncertain, true);
  assert.equal(result.failure, "timeout");
  assert.equal(result.attempts.length, 1);
});

test("Retry-After beyond the deadline blocks further dispatches to that service", async () => {
  const options = policy({ service: "limited", deadline: Date.now() + 1000 });
  const result = await dispatchTool(options, async () => { throw new ToolFault("transient", "429", 10000); });
  assert.equal(result.attempts.length, 1);
  assert.equal((await dispatchTool(options, async () => success)).failure, "busy");
  assert.equal((await dispatchTool(policy({ service: "healthy" }), async () => success)).ok, true);
});

test("three infrastructure failures open the circuit and one successful probe closes it", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const options = () => policy({ service: "unavailable", readonly: false });
  for (let i = 0; i < 3; i++) await dispatchTool(options(), unavailable);
  assert.equal((await dispatchTool(options(), async () => success)).failure, "circuit-open");
  now += 30001;
  let complete;
  const probe = dispatchTool(options(), () => new Promise((resolve) => { complete = resolve; }));
  assert.equal((await dispatchTool(options(), async () => success)).failure, "circuit-open");
  complete(success);
  assert.equal((await probe).ok, true);
  assert.equal((await dispatchTool(options(), async () => success)).ok, true);
});

test("cancelling backoff prevents the next attempt", async () => {
  const controller = new AbortController();
  const result = await dispatchTool(policy({ signal: controller.signal, onRetry: async () => controller.abort() }), unavailable);
  assert.equal(result.failure, "cancelled");
  assert.equal(result.attempts.length, 1);
});

test("a call in backoff stops when a concurrent failure opens the circuit", async () => {
  const service = "opens-during-backoff";
  const failure = () => dispatchTool(policy({ service, readonly: false }), unavailable);
  await failure();
  await failure();
  const result = await dispatchTool(policy({ service, onRetry: async () => { await failure(); } }), unavailable);
  assert.equal(result.failure, "circuit-open");
  assert.equal(result.attempts.length, 1);
});

test("the half-open probe makes only one attempt", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const service = "single-probe";
  for (let i = 0; i < 3; i++) await dispatchTool(policy({ service, readonly: false }), unavailable);
  now += 30001;
  const result = await dispatchTool(policy({ service }), unavailable);
  assert.equal(result.attempts.length, 1);
  assert.throws(() => acquireService(service), { kind: "circuit-open" });
});

test("invalid arguments, denied access and failed assertions do not retry", async () => {
  for (const kind of ["invalid", "denied"]) {
    const result = await dispatchTool(policy(), async () => { throw new ToolFault(kind, "invalid call"); });
    assert.equal(result.attempts.length, 1);
    assert.equal(result.failure, kind);
  }
  const result = await dispatchTool(policy({ readonly: false }), async () => ({ ok: false, text: "assertion failed", testResult: "failed" }));
  assert.equal(result.testResult, "failed");
  assert.equal(result.attempts.length, 1);
  assert.equal(result.uncertain, undefined);
});
