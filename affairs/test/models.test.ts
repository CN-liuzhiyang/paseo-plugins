import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolvedChatCreateOptions } from "../server/lib/chat.mjs";
import { dispatch } from "../server/lib/dispatch.mjs";
import { append, load, read } from "../server/lib/log.mjs";
import { followModels } from "../server/lib/model-notices.mjs";
import { makeCtx, requestLook, syncPlan } from "../server/lib/ops.mjs";
import { DEFAULT_POLICY } from "../server/lib/policy.mjs";
import * as schedule from "../server/lib/schedule.mjs";
import { scratch, T0 } from "./kit";

const HOUR = 3_600_000;
const SONNET = "claude/sonnet@latest";
const SOL = "codex/sol@latest";
const OPUS = "claude/opus@latest";
const OLD = "claude/claude-sonnet-5-6";
const NEW = "claude/claude-sonnet-5-7";
const role = (provider = SONNET, thinking = "high") => ({ provider, thinking, mode: "bypassPermissions", estimateUsd: 0.02 });
const valid = (tier: string, provider: string, extra = {}) =>
  ({ tier, provider, thinking: "high", heldBack: null, error: null, source: "list", roles: [], ...extra });

function fixture({ enabled = true } = {}) {
  const root = scratch("affair-models-");
  const roles = { glance: role(enabled ? SONNET : OLD) };
  const policy = { ...DEFAULT_POLICY, roles, workDir: path.join(root, "work"), push: { ...DEFAULT_POLICY.push, to: "fake-recipient" }, flows: { logDir: root } };
  const plan = { id: "schedule", status: "active", target: { type: "new-agent", config: { provider: "claude", model: OLD.split("/")[1], thinkingOptionId: "high" as string | null } } };
  const commands: string[][] = [];
  const patches: object[] = [];
  const queries: unknown[][] = [];
  let now = T0;
  let rows = [valid(SONNET, OLD)];
  let error = "";
  const build = () => makeCtx({
    root, policy, paseoHome: "", now: () => now,
    modelQuery: async (_command: unknown, requests: unknown[]) => {
      queries.push(requests);
      if (error) throw new Error(error);
      return { models: rows };
    },
    patchSchedule: async (id: string, patch: object) => {
      assert.equal(id, plan.id);
      patches.push(patch);
      Object.assign(plan.target.config, patch);
    },
    run: async (args: string[]) => {
      commands.push(args);
      return { exitCode: 0, stdout: args[0] === "ls" ? "" : JSON.stringify(plan), stderr: "" };
    },
  });
  return {
    root, policy, ctx: build(), build, commands, patches, queries, plan,
    set: (...items: typeof rows) => { rows = items; error = ""; },
    fail: (message: string) => { error = message; },
    hour: () => { now += HOUR; },
  };
}

test("chat starts on the resolved model, and a known chat's saved options stay on its original model", async () => {
  const f = fixture();
  const id = "model-chat";
  append(f.root, id, [{ kind: "created", id, title: "chat", mode: "drive" }], { now: T0 });
  const state = load(f.root, id, f.policy);
  f.ctx.models.background();
  await f.ctx.models.refresh();
  const old = await resolvedChatCreateOptions(f.ctx, state);
  assert.equal(old.config.provider, OLD);
  f.set(valid(SONNET, NEW));
  await f.ctx.models.refresh();
  const made = await resolvedChatCreateOptions(f.ctx, state);
  assert.equal(made.config.provider, NEW);
  assert.equal(old.config.provider, OLD);
  assert.equal(f.queries.length, 2, "only refresh looks up the list in the plugin");
});

test("looks are created with a full model and synced in place when the model or thinking changes", async () => {
  const f = fixture();
  const id = "model-look";
  append(f.root, id, [
    { kind: "created", id, title: "watch", links: ["gcp:fake"] },
    { kind: "schedule", scheduleId: f.plan.id },
  ], { now: T0 });
  await schedule.create(f.ctx, { id, workspaceId: "workspace", atMs: T0 + HOUR, command: "affair" });
  assert.equal(f.commands[0][f.commands[0].indexOf("--provider") + 1], OLD);

  f.set(valid(SONNET, NEW));
  f.plan.target.config.thinkingOptionId = "low";
  const upgraded = f.build();
  assert.deepEqual(await syncPlan(upgraded, id), { changed: ["model"], problem: "" });
  assert.deepEqual(f.patches, [{ provider: "claude", model: "claude-sonnet-5-7", thinkingOptionId: "high" }]);
  assert.equal(read(f.root, id).some((entry) => entry.kind === "schedule.fix"), false);
  assert.deepEqual(await syncPlan(upgraded, id), { changed: [], problem: "" });
  f.plan.target.config.thinkingOptionId = null;
  assert.equal((await requestLook(upgraded, id, "manual")).ok, true);
  assert.equal(f.plan.target.config.thinkingOptionId, "high");
  assert.equal(f.commands.at(-1)?.[1], "run-once");
  assert.equal(f.patches.length, 2);
});

test("dispatch approves the full provider and keeps it in the record used to match a launched worker", async () => {
  const f = fixture();
  f.set(valid(SONNET, NEW));
  const id = "model-dispatch";
  const work = path.join(f.policy.workDir, id);
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(work, "README.md"), "# Model dispatch\n");
  const contract = path.join(work, "contract.md");
  writeFileSync(contract, "# Contract\n");
  append(f.root, id, [
    { kind: "created", id, title: "dispatch" },
    { kind: "workspace", workspaceId: "workspace", projectId: "project" },
    { kind: "chat", agentId: "main-chat", why: "first" },
    { kind: "budget", usd: 1 },
  ], { now: T0 });
  process.env.PASEO_AGENT_ID = "main-chat";
  try {
    const result = await dispatch(f.ctx, id, { contract });
    assert.ok(result.ok, result.text);
    assert.equal(result.createAgent?.provider, NEW);
    assert.equal(result.createAgent?.settings.thinkingOptionId, "high");
    assert.equal(read(f.root, id).findLast((entry) => entry.kind === "dispatch.approved")?.model, NEW);
  } finally {
    delete process.env.PASEO_AGENT_ID;
  }
});

test("with only fixed models there is no catalogue call and sync does not change hand-tuned plans", async () => {
  const f = fixture({ enabled: false });
  f.plan.target.config.model = "other-manual-model";
  const state = { id: "manual", status: "watching", scheduleId: f.plan.id, roleName: "glance", links: ["gcp:fake"] };
  await f.ctx.models.refresh();
  assert.equal((await f.ctx.models.pick(role(OLD))).provider, OLD);
  assert.deepEqual(await schedule.sync(f.ctx, state), { changed: [], problem: "" });
  assert.deepEqual(f.queries, []);
  assert.deepEqual(f.patches, []);
});

test("the last model survives a failed refresh in memory and a failed command after restart", async () => {
  const f = fixture();
  f.ctx.models.background();
  await f.ctx.models.refresh();
  f.fail("catalogue process offline");
  await f.ctx.models.refresh();
  assert.equal((await f.ctx.models.pick(role())).provider, OLD);
  assert.match(f.ctx.models.problems()[0].text, /catalogue process offline/);

  await assert.rejects(f.build().models.pick(role()), /affair doctor.*catalogue process offline/);
  writeFileSync(path.join(f.root, "model-resolutions.json"), JSON.stringify({
    version: 1, models: [{ host: "remote", tier: SONNET, thinking: "high", provider: OLD }, { host: null, tier: SONNET, thinking: "high", provider: NEW }],
  }));
  assert.equal((await f.build().models.pick(role())).provider, NEW);
});

test("model upgrades and thinking holdbacks are batched once, including after a restart", async () => {
  const f = fixture();
  const messages: Array<{ title: string; text: string; idempotencyKey: string }> = [];
  const deliver = async (channel: string, message: typeof messages[number]) => {
    assert.equal(channel, "popo");
    messages.push(message);
  };
  const start = () => followModels(f.build(), { deliver, quiet: () => false, log: assert.fail });
  let watcher = start();
  f.set(valid(SONNET, OLD), valid(SOL, "codex/gpt-6.1-sol", { roles: ["reviewer"] }), valid(OPUS, "claude/claude-opus-5-6", { thinking: "xhigh" }));
  await watcher.refresh();
  assert.equal(messages.length, 0, "first observations are only baselines");
  f.hour();
  f.set(valid(SONNET, NEW), valid(SOL, "codex/gpt-6.2-sol", { roles: ["reviewer"] }), valid(OPUS, "claude/claude-opus-5-6", { thinking: "xhigh", heldBack: "claude/claude-opus-5-7" }));
  await watcher.refresh();
  assert.equal(messages.length, 1);
  assert.match(messages[0].text, /GPT Sol 6.1 → GPT Sol 6.2（审查角色）/);
  assert.match(messages[0].text, /Opus 5.7 没有 xhigh 档，先留在 Opus 5.6/);
  assert.match(messages[0].text, /Sonnet 5.6 → Sonnet 5.7/);
  await watcher.refresh();
  await watcher.stop();
  watcher = start();
  f.hour();
  await watcher.refresh();
  assert.equal(messages.length, 1);
  const file = path.join(f.root, "model-notices.json");
  assert.ok(existsSync(file));
  assert.equal(JSON.parse(readFileSync(file, "utf8")).pending, null);
});

test("quiet hours defer the batch and a failed delivery retries on the next hour with the same key", async () => {
  const f = fixture();
  const attempts: string[] = [];
  const failures: string[] = [];
  let quiet = true;
  const deliver = async (_channel: string, { idempotencyKey }: { idempotencyKey: string }) => {
    attempts.push(idempotencyKey);
    if (attempts.length === 1) throw new Error("fake delivery unavailable");
  };
  const start = () => followModels(f.build(), { deliver, quiet: () => quiet, log: (message: string) => failures.push(message) });
  let watcher = start();
  await watcher.refresh();
  f.set(valid(SONNET, NEW));
  f.hour();
  await watcher.refresh();
  assert.deepEqual(attempts, []);
  quiet = false;
  f.hour();
  await watcher.refresh();
  assert.equal(attempts.length, 1);
  assert.match(failures[0], /fake delivery unavailable/);
  await watcher.stop();
  watcher = start();
  await watcher.refresh();
  assert.equal(attempts.length, 1);
  f.hour();
  await watcher.refresh();
  await watcher.refresh();
  assert.deepEqual(attempts, [attempts[0], attempts[0]]);
});
