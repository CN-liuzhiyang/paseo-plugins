import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { resolvedChatCreateOptions } from "../server/lib/chat.mjs";
import { dispatch } from "../server/lib/dispatch.mjs";
import { append, load, read } from "../server/lib/log.mjs";
import { followModels } from "../server/lib/model-notices.mjs";
import { answer, link, makeCtx, refreshPlanModel, requestLook, setupCard, syncPlan } from "../server/lib/ops.mjs";
import { DEFAULT_POLICY } from "../server/lib/policy.mjs";
import * as schedule from "../server/lib/schedule.mjs";
import { cronOf } from "../server/lib/time.mjs";
import { createEngine } from "../server/engine";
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
  const config: Record<string, string | null | undefined> = { provider: "claude", model: OLD.split("/")[1], thinkingOptionId: "high", modeId: "bypassPermissions" };
  const plan = { id: "schedule", status: "active", cadence: { expression: "" }, target: { type: "new-agent", config } };
  const broken = { inspect: "", patch: "" };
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
      if (broken.patch) throw new Error(broken.patch);
      patches.push(patch);
      Object.assign(plan.target.config, patch);
    },
    run: async (args: string[]) => {
      commands.push(args);
      if (broken.inspect && args[1] === "inspect") return { exitCode: 1, stdout: "", stderr: broken.inspect };
      if (args[1] === "ls") return { exitCode: 0, stdout: "[]", stderr: "" };
      if (args[1] === "update") plan.cadence.expression = args[args.indexOf("--cron") + 1];
      if (args[1] === "create") return { exitCode: 0, stdout: JSON.stringify({ id: "made", projectId: "made", workspaceId: "made" }), stderr: "" };
      return { exitCode: 0, stdout: args[0] === "ls" ? "" : JSON.stringify(plan), stderr: "" };
    },
  });
  return {
    root, policy, ctx: build(), build, commands, patches, queries, plan, broken,
    now: () => now,
    advance: (ms: number) => { now += ms; },
    /** A watched affair with this plan. */
    watch(id: string, extra: object[] = []) {
      append(root, id, [{ kind: "created", id, title: "watch", links: ["gcp:fake"], role: "glance", roleExplicit: false }, { kind: "schedule", scheduleId: plan.id }, ...extra], { now });
      return { flags: () => read(root, id).filter((l) => l.kind === "flag").map((l) => l.what), runs: () => commands.filter((c) => c[1] === "run-once").length };
    },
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
  assert.deepEqual(f.patches, [{ provider: "claude", model: "claude-sonnet-5-7", thinkingOptionId: "high", modeId: "bypassPermissions" }]);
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
  f.watch("manual");
  await f.ctx.models.refresh();
  assert.equal((await f.ctx.models.pick(role(OLD))).provider, OLD);
  assert.deepEqual(await syncPlan(f.ctx, "manual"), { changed: [], problem: "" });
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
  assert.deepEqual(f.ctx.models.problems(), [], "it still has a model, so nothing is asked of him");
  assert.match(f.ctx.models.warnings()[0], /catalogue process offline/);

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

test("a plan whose model cannot be changed still looks and still moves its time; each reason is noted once until it works again", async () => {
  const breaks: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ["list offline, nothing remembered", (f) => f.fail("offline")],
    ["inspect fails", (f) => { f.broken.inspect = "inspect broke"; }],
    ["SDK cannot connect", (f) => { f.broken.patch = "no endpoint"; }],
  ];
  for (const [name, damage] of breaks) {
    const f = fixture();
    f.set(valid(SONNET, NEW));
    damage(f);
    const next = f.now() + 2 * HOUR;
    const a = f.watch("stuck", [{ kind: "next", next: new Date(next).toISOString(), waitingFor: "x", verdict: "ok" }]);
    assert.equal((await requestLook(f.build(), "stuck", "catchup")).ok, true, name);
    assert.equal(a.runs(), 1, name);
    await requestLook(f.build(), "stuck", "manual");
    assert.deepEqual(a.flags(), ["model"], name);
    if (!f.broken.inspect) {
      assert.deepEqual((await syncPlan(f.build(), "stuck")).changed, ["rescheduled"], name);
      assert.equal(f.plan.cadence.expression, cronOf(next, f.policy.tz), name);
      assert.deepEqual(a.flags(), ["model"], name);
    }
    assert.equal(f.plan.target.config.model, OLD.split("/")[1], name);

    f.set(valid(SONNET, NEW));
    Object.assign(f.broken, { inspect: "", patch: "" });
    await syncPlan(f.build(), "stuck");
    assert.equal(f.plan.target.config.model, NEW.split("/")[1], name);
    f.plan.target.config.model = "older";
    damage(f);
    await requestLook(f.build(), "stuck", "manual");
    assert.deepEqual(a.flags(), ["model", "model"], `${name}: noted again after it worked`);
  }
});

test("the engine start makes the look that came due while the list is still being read", async () => {
  const f = fixture();
  f.fail("offline");
  const a = f.watch("due", [{ kind: "next", next: new Date(f.now() + HOUR).toISOString(), waitingFor: "x", verdict: "ok" }]);
  f.advance(2 * HOUR);
  const engine = createEngine({ ctx: f.build(), paseo: null, deliver: null, log: () => {} });
  await engine.start();
  await engine.stop();
  assert.equal(a.runs(), 1);
});

test("the hourly check changes the model and nothing else, and adds no lines for a plan that is over or unreadable", async () => {
  const f = fixture();
  f.set(valid(SONNET, NEW));
  const a = f.watch("hourly", [{ kind: "next", next: new Date(f.now() + HOUR).toISOString(), waitingFor: "x", verdict: "ok" }]);
  const lines = () => read(f.root, "hourly").length;
  const before = lines();
  f.plan.status = "paused";
  f.plan.cadence.expression = "by hand";
  await refreshPlanModel(f.build(), "hourly");
  assert.equal(f.plan.target.config.model, NEW.split("/")[1]);
  assert.deepEqual(f.commands.map((c) => c[1]), ["inspect"], "no resume, no new time");

  f.plan.target.config.model = "older";
  f.plan.status = "completed";
  await refreshPlanModel(f.build(), "hourly");
  f.broken.inspect = "gone";
  await assert.rejects(refreshPlanModel(f.build(), "hourly"), /gone/);
  assert.equal(lines(), before);
  assert.deepEqual(a.flags(), []);
});

test("a role on another provider brings its own mode, and one without a mode clears the old one", async () => {
  const f = fixture();
  f.set(valid(SOL, "codex/gpt-6.2-sol"));
  f.watch("moved");
  f.policy.roles.glance = { ...role(SOL), mode: "full-access" };
  await syncPlan(f.build(), "moved");
  assert.equal(f.plan.target.config.provider, "codex");
  assert.equal(f.plan.target.config.modeId, "full-access");
  delete (f.policy.roles.glance as { mode?: string }).mode;
  await syncPlan(f.build(), "moved");
  assert.equal(f.plan.target.config.modeId, null);
});

test("a link is kept when the plan cannot take the new role's model, and a later sync puts it in, for a tier and a fixed model", async () => {
  for (const provider of [SONNET, NEW]) {
    const f = fixture();
    f.set(valid(SONNET, NEW));
    f.policy.roles = { glance: role(OLD), other: role(provider) } as unknown as typeof f.policy.roles;
    f.policy.roleByKind = { task: "other" };
    f.watch("linked");
    f.broken.patch = "no endpoint";
    await link(f.build(), "linked", "rm", "gcp:fake");
    const result = await link(f.build(), "linked", "add", "task:new");
    assert.equal(result.ok, true);
    assert.match(result.text, /先用原来的/);
    assert.deepEqual(load(f.root, "linked").links, ["task:new"]);
    assert.equal(load(f.root, "linked").roleName, "other");
    f.broken.patch = "";
    f.policy.watchKinds = ["task"];
    await syncPlan(f.build(), "linked");
    assert.equal(f.plan.target.config.model, NEW.split("/")[1]);
  }
});

test("the config card: the same content is not asked again once answered with tiers, and is on each start without", async () => {
  for (const enabled of [true, false]) {
    const f = fixture({ enabled });
    const problems = [{ key: "handbooksDir", text: "missing" }];
    const asks = () => load(f.root, "D0").asks;
    await setupCard(f.ctx, problems);
    await setupCard(f.ctx, problems);
    assert.equal(asks().length, 1);
    await answer(f.ctx, "D0", asks()[0].id, "我知道了", "panel");
    assert.equal(asks()[0].state, "answered");
    await setupCard(f.ctx, problems);
    assert.equal(asks().length, enabled ? 1 : 2);
    await setupCard(f.ctx, [{ key: "handbooksDir", text: "something else" }]);
    assert.equal(asks().length, enabled ? 2 : 3);
  }
});

test("an unreadable notice record is kept aside and rebuilt, and later changes are pushed again; internal role names stay out", async () => {
  const f = fixture();
  const file = path.join(f.root, "model-notices.json");
  writeFileSync(file, "{ broken");
  const logs: string[] = [];
  const texts: string[] = [];
  const watcher = followModels(f.build(), { deliver: async (_channel, { text }) => void texts.push(text), quiet: () => false, log: (m) => logs.push(m) });
  f.set(valid(SONNET, OLD), valid(SOL, "codex/gpt-6.1-sol", { roles: ["internal-only"] }));
  await watcher.refresh();
  const kept = readdirSync(f.root).filter((name) => name.startsWith("model-notices.json.bad-"));
  assert.equal(kept.length, 1);
  assert.equal(readFileSync(path.join(f.root, kept[0]), "utf8"), "{ broken");
  assert.equal(logs.length, 1);
  f.hour();
  f.set(valid(SONNET, NEW), valid(SOL, "codex/gpt-6.2-sol", { roles: ["internal-only"] }));
  await watcher.refresh();
  assert.deepEqual(texts, ["Sonnet 5.6 → Sonnet 5.7（看一眼角色）\nGPT Sol 6.1 → GPT Sol 6.2"]);
  assert.equal(logs.length, 1);
});

test("a check that comes a moment before the hour still retries a failed push", async () => {
  const f = fixture();
  let attempts = 0;
  const watcher = followModels(f.build(), { deliver: async () => { attempts += 1; throw new Error("down"); }, quiet: () => false, log: () => {} });
  await watcher.refresh();
  f.set(valid(SONNET, NEW));
  await watcher.refresh();
  f.advance(HOUR - 5);
  await watcher.refresh();
  assert.equal(attempts, 2);
});
