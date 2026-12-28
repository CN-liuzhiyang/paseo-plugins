import assert from "node:assert/strict";
import { test } from "node:test";
import { getResultSummary, type Ran } from "./catalog";
import { foldEvents } from "../shared/run";
import { inputGroups } from "../shared/detail";
import { approvalsOf, elapsedOf, fallbackResult, historyTotals, overviewCost, overviewDuration, problemLines, resultText } from "../shared/run-overview";

const epoch = Date.parse("2026-01-01T00:00:00.000Z");
const time = (ms: number) => new Date(epoch + ms).toISOString();

test("fallback keeps revision labels and safely shortens a release link", () => {
  const result = resultText("Desktop r104；Mobile r82 · https://example.com/releases/v2.1.0?a=x;y", "完成");
  assert.equal(result.conclusion, "完成");
  assert.deepEqual(result.lines, [
    [{ text: "Desktop r104", url: null }],
    [{ text: "Mobile r82", url: null }],
    [{ text: "v2.1.0", url: "https://example.com/releases/v2.1.0?a=x;y" }],
  ]);
  assert.deepEqual(resultText("https://user:pass@example.com/", "完成").lines,
    [[{ text: "https://user:pass@example.com/", url: null }]]);
  assert.equal(resultText("已交付".repeat(100), "完成").lines[0]?.[0]?.text, "已交付".repeat(100));
});

test("history excludes gaps, merges overlap, and gives the scope of known prices", () => {
  const base = { runId: "earlier", status: "failed" as const, reason: "blocked", estimated: false, partial: false };
  const summary = historyTotals([
    { ...base, startedAt: time(0), endedAt: time(100), usd: 1 },
    { ...base, startedAt: time(50), endedAt: time(120), usd: null },
    { ...base, startedAt: time(150), endedAt: time(170), usd: 2, partial: true, estimated: true },
  ], true);
  assert.deepEqual(summary, { duration: 140, incompleteTime: false, usd: 3, priced: 2, partial: true, estimated: true });
  assert.equal(historyTotals([], false).incompleteTime, true);
});

test("input defaults use recorded values, distinguish omitted keys, and compare JSON structurally", () => {
  const groups = inputGroups({ changed: false, same: { b: 2, a: 1 }, legacy: "" }, { properties: {
    same: { default: { a: 1, b: 2 } }, changed: { default: true }, omitted: { default: null }, missing: {},
  } });
  assert.deepEqual(groups?.map(({ label, rows }) => [label, rows.map(({ key, present }) => [key, present])]), [
    ["改过的值", [["changed", true]]],
    ["默认值", [["same", true], ["omitted", false]]],
    ["已填写 · 默认值未知", [["legacy", true]]],
    ["未填写", [["missing", false]]],
  ]);
});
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

const stopped = (reason: string, summary: string | null = null, title: string | null = null) => {
  const { events, emit } = fixture();
  emit("run.end", 100, { outcome: "stopped", durationMs: 100, summary, stop: { reason, phase: null, kind: "flow", step: null, title } });
  return fallbackResult(foldEvents(events), null, "stopped");
};
const textOf = (result: ReturnType<typeof stopped>) => result.lines.map((parts) => parts.map(({ text }) => text).join(""));

test("a problem keeps readable lines, hides markup and repeats, and offers the original", () => {
  const reason = [
    "copy-a：更新完成，r100 → r200", "copy-b：其他问题；路径缺失", "原文末尾：路径缺失",
    "copy-c：冲突；<entry", '原文末尾：   props="none">', "<commit", '   revision="66721">', "<author>someone</author>", "</entry>",
  ].join("\n");
  const result = stopped(reason, "copy-a：更新完成，r100 → r200\ncopy-b：其他…");
  assert.deepEqual(textOf(result), ["copy-a：更新完成，r100 → r200", "copy-b：其他问题；路径缺失", "copy-c：冲突"]);
  assert.equal(result.problem, true);
  assert.equal(result.original, reason);
  assert.equal(result.detail, null);
});

test("a problem limits long output and never ends up empty", () => {
  const long = Array.from({ length: 82 }, (_, index) => `file-${index}.cpp:1: trailing whitespace.`).join("\n");
  assert.equal(textOf(stopped(long)).length, 8);
  assert.equal(stopped(long).original, long);
  assert.deepEqual(problemLines("<entry"), { lines: ["<entry"], cut: false });
  assert.deepEqual(problemLines("x".repeat(300)), { lines: ["x".repeat(240) + "…"], cut: true });
  assert.deepEqual(problemLines("Error: boom\n    at run (/a/b.mjs:1:2)"), { lines: ["Error: boom"], cut: true });
});

test("a short problem is its own headline, and a different summary stays visible", () => {
  assert.equal(stopped("等待过期").conclusion, "等待过期");
  assert.equal(stopped("等待过期").original, null);
  const review = stopped("独立复核要求修改\n报告已保存", "fork 1.8 → 1.9 · green", "复核");
  assert.equal(review.conclusion, "停在「复核」");
  assert.equal(review.detail, "fork 1.8 → 1.9 · green");
  assert.equal(stopped("看 https://example.com/pull/12").lines[0]?.[1]?.url, "https://example.com/pull/12");
});

test("a stop reads without the internal error name in front", () => {
  assert.deepEqual(problemLines("FlowNeedsHuman:review 独立复核要求修改").lines, ["独立复核要求修改"]);
});
