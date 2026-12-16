import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { PaseoAgent } from "@getpaseo/client";
import { approvalConversation } from "./approval";

const runId = "release-demo";
const agentId = "carrier";
const start = Date.parse("2026-02-17T10:00:00Z");
const pending = {
  id: "gate-c1-1", provider: "orch-gate", name: "Review", kind: "tool",
  metadata: { runId, callId: "c1", sha256: "digest" },
} satisfies PaseoAgent["pendingPermissions"][number];
const carrier = {
  id: agentId, labels: { "orch-run": runId, "orch-call": "c1" }, pendingPermissions: [pending],
} as unknown as PaseoAgent;

test("approval navigation requires an open, unexpired call and the matching pending request", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "flow-approval-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const event = (kind: string, fields: object = {}) => ({ v: 1, runId, kind, ts: new Date(start).toISOString(), ...fields });
  const frames = [
    event("run.start", { flow: { name: "release-demo" } }),
    event("call.start", { type: "gate", callId: "c1", timeout: "1m", sha256: "digest" }),
    event("call.agent", { callId: "c1", agentId }),
  ];
  const file = path.join(dir, runId + ".jsonl");
  const write = (rows: object[]) => writeFile(file, rows.map((row, seq) => JSON.stringify({ ...row, seq })).join("\n") + "\n");
  const read = (agent: PaseoAgent | null = carrier, now = start + 15_000, callId = "c1") =>
    approvalConversation(dir, runId, callId, 900_000, async (id) => {
      assert.equal(id, agentId);
      return agent;
    }, () => now);

  await write(frames);
  assert.equal(await read(), agentId);
  assert.equal(await read(null), null);
  assert.equal(await read({ ...carrier, pendingPermissions: [] }), null, "answered in Paseo before the runtime recorded it");
  assert.equal(await read(carrier, start + 60_000), null, "the call timed out while the process was still running");
  assert.equal(await read(carrier, start, "c2"), null, "never substitutes another call");
  assert.equal(await read({ ...carrier, labels: { ...carrier.labels, "orch-run": "another-run" } }), null);
  for (const metadata of [{ ...pending.metadata, runId: "another-run" }, { ...pending.metadata, callId: "c2" }, { ...pending.metadata, sha256: "changed" }]) {
    assert.equal(await read({ ...carrier, pendingPermissions: [{ ...pending, metadata }] }), null);
  }
  await write([...frames.slice(0, 2), event("call.agent", { runId: "another-run", callId: "c1", agentId })]);
  assert.equal(await read(), null, "never uses a carrier from a foreign event");
  for (const outcome of ["allowed", "denied", "expired"]) {
    await write([...frames, event("call.end", { callId: "c1", output: { outcome } })]);
    assert.equal(await read(), null, `a recorded ${outcome} is already settled`);
  }
  await write([...frames, event("run.end", { outcome: "stopped" })]);
  assert.equal(await read(), null, "a terminal run no longer offers its approval");
});
