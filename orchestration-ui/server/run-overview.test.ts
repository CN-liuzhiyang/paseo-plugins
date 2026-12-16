import assert from "node:assert/strict";
import { test } from "node:test";
import { getResultSummary, type Ran } from "./catalog";
import { foldEvents } from "../shared/run";
import { approvalsOf, elapsedOf, fallbackResult, overviewCost, overviewDuration } from "../shared/run-overview";

const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const time = (ms: number) => new Date(epoch + ms).toISOString();
const fixture = () => {
  const events: unknown[] = [];
  const emit = (kind: string, ms: number, data: object) =>
    events.push({ v: 1, seq: events.length, runId: "fixture", kind, ts: time(ms), ...data });
  emit("run.start", 0, { flow: { name: "inventory", phases: [] }, input: {} });
  return { events, emit };
};

test("approval time clips and merges overlapping ranges, skips inherited gates and ignores enclosing calls", () => {
  const { events, emit } = fixture();
  emit("call.start", 10, { callId: "step", type: "step", name: "check" });
  const gate = (id: string, starts: number, ends: number, asked: number, decided?: number, reused = false) => {
    emit("call.start", starts, { callId: id, type: "gate", name: "gate", title: id, ...(reused ? { reused: { runId: "earlier", callId: "ask" } } : {}) });
    emit("call.end", ends, { callId: id, ok: true, output: {
      outcome: "expired", askedAt: time(asked), ...(decided === undefined ? {} : { decidedAt: time(decided), waitedMs: decided - asked }),
    } });
  };
  gate("first", 20, 70, -5, 70);
  gate("second", 60, 100, 60, 110);
  gate("inherited", 100, 100, -10, undefined, true);
  emit("call.end", 100, { callId: "step", ok: true, durationMs: 90 });
  emit("run.end", 100, { outcome: "stopped", durationMs: 100, stop: { reason: "等待过期" } });
  const run = foldEvents(events);
  assert.deepEqual(approvalsOf(run).map(({ title, verdict }) => [title, verdict?.outcome]), [["first", "expired"], ["second", "expired"]]);
  assert.deepEqual(elapsedOf(run, "stopped", epoch + 100), { total: 100, waiting: 100, rest: 0, percent: 100 });
  assert.equal(fallbackResult(run, null, "stopped").conclusion, "等待过期");
  for (const verdict of [{ askedAt: time(15) }, { askedAt: time(71), decidedAt: time(70) }]) {
    const altered = events.map((event) => {
      const row = event as { callId?: string; kind: string };
      return row.kind === "call.end" && row.callId === "first" ? { ...row, output: verdict } : row;
    });
    assert.equal(elapsedOf(foldEvents(altered), "stopped", epoch + 100).percent, null);
  }
  assert.equal(overviewDuration(43_207_817), "12 小时");
  assert.equal(overviewDuration(31_986), "32 秒");
});

test("partial fees use run totals and name their scope only when per-call amounts reconcile", () => {
  const { events, emit } = fixture();
  for (const [id, usd, total] of [["draft", 0.4, 0.4], ["revision", 0.2, 0.6]] as const) {
    emit("call.start", 10, { callId: id, type: "ask", name: "draft" });
    emit("call.end", 80, { callId: id, agentId: "same", cost: { usd, source: "sdk", agentTotal: { usd: total } } });
  }
  emit("call.start", 20, { callId: "gate", type: "gate", name: "gate" });
  emit("call.end", 100, { callId: "gate", cost: { usd: null } });
  const withTotal = (totalUsd: number) => foldEvents([...events, {
    v: 1, seq: events.length, ts: time(100), runId: "fixture", kind: "run.end", outcome: "done", durationMs: 100,
    cost: { totalUsd, partial: "provider price unavailable", estimated: true },
  }]);
  assert.deepEqual(overviewCost(withTotal(0.6)), { usd: 0.6, estimated: true, partial: true, callIds: ["draft", "revision"] });
  assert.deepEqual(overviewCost(withTotal(0.72)), { usd: 0.72, estimated: true, partial: true, callIds: [] });
  assert.equal(overviewCost(withTotal(0)).usd, null);
  assert.equal(overviewCost(foldEvents([])).usd, null);
});

test("summary adapter returns null for missing, older and invalid producers", async () => {
  const ran: Ran = { code: 0, stdout: "", stderr: "", failure: null };
  for (const stdout of ["{", "{}", '{"summary":null}', '{"summary":{"conclusion":""}}']) {
    assert.equal(await getResultSummary("/orch.mjs", "/logs", "fixture", async () => ({ ...ran, stdout })), null);
  }
  assert.equal(await getResultSummary("/orch.mjs", "/logs", "fixture", async () => ({ ...ran, code: 2 })), null);
  assert.equal(await getResultSummary("/orch.mjs", "/logs", "fixture", async () => { throw new Error("unavailable"); }), null);
  assert.equal(await getResultSummary(" ", "/logs", "fixture", async () => { assert.fail("unexpected spawn"); }), null);
  const summary = { conclusion: "完成" };
  assert.deepEqual(await getResultSummary("/orch.mjs", "/logs with spaces", "fixture", async (_file, args) => {
    assert.deepEqual(args, ["/orch.mjs", "summary", "fixture", "--log-dir=/logs with spaces"]);
    return { ...ran, stdout: JSON.stringify({ summary }) };
  }), summary);
});
