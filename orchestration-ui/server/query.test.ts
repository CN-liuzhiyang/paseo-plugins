import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { STOPPED_WINDOW_MS } from "../shared/bar";
import { flowRows } from "./flows";
import { createRunQuery } from "./query";
import { createRunIndex } from "./runs";

const NOW = Date.parse("2026-01-08T04:00:00.000Z");
const MINUTE = 60_000;
const time = (ms: number) => new Date(ms).toISOString();

async function fixture(t: TestContext, now = () => NOW) {
  const dir = await mkdtemp(path.join(tmpdir(), "orchestration-query-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const index = createRunIndex({ now });
  const query = createRunQuery(index.all, now);
  const raw = (id: string, data: string) => writeFile(path.join(dir, id + ".jsonl"), data);
  const run = (id: string, at: number, start: object = {}, end: object | null = {}) => {
    const head = { v: 1, seq: 0, runId: id, kind: "run.start", ts: time(at), flow: { name: "inventory" }, ...start };
    const tail = { v: 1, seq: 1, runId: id, kind: "run.end", ts: time(at + 10), outcome: "done", durationMs: 10, ...end };
    return raw(id, (end === null ? [head] : [head, tail]).map((row) => JSON.stringify(row)).join("\n") + "\n");
  };
  return { dir, run, raw, index, find: (request: Partial<Parameters<typeof query>[2]> = {}) =>
    query(dir, 15 * MINUTE, { text: "", timeZone: "UTC", ...request }) };
}

test("search uses every word, an optional #, full summaries, reasons, sanitized affairs, ID and input title", async (t) => {
  const f = await fixture(t);
  await f.run("run-1", NOW - 1, { input: { version: "rc", artifact: "releases/receipt-68423.json", title: "Inventory recount" },
    affair: { key: "ops\u202E-8", label: "Stock audit" } }, { summary: "Checked the complete manifest. ".repeat(25) + "MISSING SERIAL",
    error: { name: "VerificationError", message: "Pallet mismatch" } });
  await f.run("run-2", NOW - 2, { input: { id: 68243 } }, { summary: "Checked a missing serial" });
  const res = await f.find({ text: " #68423 SERIAL inVenTORY Pallet " });
  assert.equal(res.matchedRuns, 1);
  const { run, snippet } = res.chains[0]!.head;
  assert.equal(run.runId, "run-1");
  assert.equal(run.affairKey, "ops -8");
  assert.ok(run.inputIds.includes("68423"));
  assert.match(snippet ?? "", /68423/);
  assert.match(snippet ?? "", /SERIAL/);
  assert.equal((await f.find({ text: "Stock run-1 recount" })).matchedRuns, 1);
  assert.equal((await f.find({ text: "doesn't-exist 68423" })).matchedRuns, 0);
});

test("flow, status, affair and half-open local dates intersect on the same attempt", async (t) => {
  const f = await fixture(t);
  const from = Date.parse("2026-01-07T16:00:00.000Z");
  const until = Date.parse("2026-01-08T16:00:00.000Z");
  const affair = { key: "count", label: "Cycle count" };
  const stopped = { outcome: "stopped", stop: { reason: "More records needed" } };
  await f.run("old", from - 1, { affair }, stopped);
  await f.run("match", from, { affair }, stopped);
  await f.run("different-flow", from + 1, { affair, resumeOf: "match", flow: { name: "verify" } }, stopped);
  await f.run("different-affair", from + 2, { affair: { key: "another", label: "Cycle count" } }, stopped);
  await f.run("different-status", from + 3, { affair }, { outcome: "timeout" });
  await f.run("excluded-midnight", until, { affair }, stopped);
  await f.run("legacy", from + 4, { affair: { label: "Cycle count" } }, stopped);
  const filters = { flow: "inventory", status: "stopped", affair: "key:count", from, until, timeZone: "Asia/Shanghai" } as const;
  const res = await f.find(filters);
  assert.deepEqual(res.chains.map(({ head, headIsLatest }) => [head.run.runId, head.ordinal, headIsLatest]), [["match", 1, false]]);
  assert.equal(res.facets.days.find(({ value }) => value === "2026-01-08")?.count, 1);
  assert.equal(res.facets.statuses.find(({ value }) => value === "timeout")?.count, 1);
  assert.equal((await f.find({ affair: "label:Cycle count" })).matchedRuns, 1);
  const expanded = await f.find({ ...filters, snapshot: res.snapshot!, chain: res.chains[0]!.key });
  assert.deepEqual(expanded.members.map(({ run, matched }) => [run.runId, matched]), [["different-flow", false], ["match", true]]);
});

test("chains, missing predecessors, cycles and forks each keep their recorded members once", async (t) => {
  const f = await fixture(t);
  await f.run("alpha", NOW - 100);
  await f.run("beta", NOW - 90, { resumeOf: "alpha" });
  await f.run("fork", NOW - 80, { resumeOf: "alpha" });
  await f.run("gamma", NOW - 70, { resumeOf: "beta", flow: { name: "verify" } });
  await f.run("chain-break", NOW - 60, { resumeOf: "missing" });
  await f.run("after-break", NOW - 50, { resumeOf: "chain-break" });
  await f.run("loop-1", NOW - 40, { resumeOf: "loop-2" });
  await f.run("loop-2", NOW - 30, { resumeOf: "loop-1" });
  await f.run("same-name", NOW - 20);
  const result = await f.find();
  const expected = [["same-name", 1, true], ["loop-2", 2, false], ["after-break", 2, false], ["gamma", 3, true], ["fork", 1, true]];
  assert.deepEqual(result.chains.map(({ key, count, complete }) => [key, count, complete]), expected);
  const groups = await Promise.all(result.chains.map(({ key }) => f.find({ snapshot: result.snapshot!, chain: key })));
  assert.equal(new Set(groups.flatMap(({ members }) => members.map(({ run }) => run.runId))).size, 9);
  assert.deepEqual(groups[3]?.members.map(({ run, ordinal }) => [run.runId, ordinal]), [["gamma", 3], ["beta", 2], ["alpha", 1]]);
  assert.equal(result.recent.length, 5);
  const filtered = await f.find({ flow: "inventory", status: "done" });
  assert.deepEqual(filtered.chains.find(({ key }) => key === "gamma")?.members?.map(({ matched }) => matched), [false, true, true]);
});

test("snapshot cursors page stable ties across a new arrival and catalog statistics cover every file", async (t) => {
  const f = await fixture(t);
  await Promise.all(Array.from({ length: 205 }, (_, i) => f.run("r-" + String(i).padStart(3, "0"), NOW - i % 2)));
  const first = await f.find();
  assert.equal(first.total, 205);
  assert.equal(first.chains.length, 30);
  assert.equal(first.recent.length, 20);
  await f.run("new-arrival", NOW + 1);
  const newHead = await f.find();
  assert.notEqual(newHead.snapshot, first.snapshot);
  assert.equal(newHead.chains[0]?.head.run.runId, "new-arrival");
  const ids = first.chains.map(({ key }) => key);
  let cursor = first.next;
  while (cursor !== null) {
    const page = await f.find({ snapshot: first.snapshot!, cursor });
    ids.push(...page.chains.map(({ key }) => key));
    cursor = page.next;
  }
  assert.equal(ids.length, 205);
  assert.equal(new Set(ids).size, 205);
  assert.deepEqual(ids.slice(0, 4), ["r-000", "r-002", "r-004", "r-006"]);
  const scan = await f.index.all(f.dir, 15 * MINUTE);
  const catalog = flowRows({ ok: false, detail: "offline" }, scan.runs);
  assert.equal(catalog.flows[0]?.runCount, 206);
  assert.equal(catalog.flows[0]?.latest?.runId, "new-arrival");
  assert.equal((await f.find({ snapshot: "unknown", cursor: 30 })).state, "expired");
});

test("awaiting approvals and recent unresolved runs stay visible through search; the loss cutoff is inclusive", async (t) => {
  let now = NOW;
  const f = await fixture(t, () => now);
  const waitingFixture = await readFile(path.join(import.meta.dirname, "../fixtures/docfix-waiting.jsonl"), "utf8");
  const rows = waitingFixture.trim().split("\n").map((line) => JSON.parse(line));
  const shift = NOW - Date.parse(rows.at(-1).ts);
  await f.raw("pending", rows.map((row) => JSON.stringify({ ...row, runId: "pending", ts: time(Date.parse(row.ts) + shift) })).join("\n") + "\n");
  await f.run("recent-loss", NOW - STOPPED_WINDOW_MS, {}, null);
  await f.run("old-loss", NOW - STOPPED_WINDOW_MS - 1, {}, null);
  await f.run("active", NOW - 3000, {}, null);
  await f.run("unknown-effect", NOW - MINUTE, {}, { outcome: "stopped", stop: { kind: "unknown", title: "Record change", reason: "Check whether the change was applied" } });
  await f.raw("unreadable", "not json\n");
  const result = await f.find({ text: "nothing-matches", status: "done" });
  assert.equal(result.matchedRuns, 0);
  assert.deepEqual(result.todo.map(({ runId }) => runId), ["pending", "unknown-effect", "recent-loss"]);
  assert.deepEqual(result.active.map(({ runId }) => runId), ["active"]);
  assert.ok(result.recent.some(({ status }) => status === "unreadable"));
  now++;
  assert.deepEqual((await f.find({ status: "lost" })).todo.map(({ runId }) => runId), ["pending", "unknown-effect"]);
  assert.equal((await f.find({ status: "lost" })).matchedRuns, 2);
});
