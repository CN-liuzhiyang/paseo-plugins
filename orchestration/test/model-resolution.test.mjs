import "./hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { checkEvents, readEvents } from "../runtime/events.mjs";
import { paseoExecutor } from "../runtime/executor.mjs";
import { checkFlow, define, flow, text } from "../runtime/flow.mjs";
import { Journal } from "../runtime/journal.mjs";
import { rememberModel } from "../runtime/model-resolution.mjs";
import { gateCarrier } from "../runtime/orch.mjs";
import { runFlow } from "../runtime/run.mjs";
import { runStatus } from "../runtime/status.mjs";
import committee from "../flows/committee.mjs";
import { committeeAnswers, fakeExecutor } from "./fake-executor.mjs";
import { tempDir } from "./temp.mjs";

const logDir = () => tempDir("orch-models-");
process.env.ORCH_LOG_DIR = await logDir();
const SOL = "codex/sol@latest";
const SONNET = "claude/sonnet@latest";
const OLD = "codex/gpt-6.1-sol";
const NEW = "codex/gpt-6.2-sol";
const row = (id, ...thinkingOptionIds) => ({ id, thinkingOptionIds });
const oldList = [row("gpt-6.1-sol", "high", "medium")];
const newList = [...oldList, row("gpt-6.2-sol", "high")];
const sonnet = [row("claude-sonnet-5-6", "high")];
const offline = () => { throw new Error("daemon unavailable"); };
const role = (provider, thinking = "high") => ({ provider, thinking, instructions: "", description: "test" });
const roster = (worker = role(SOL), roles = {}) => ({ defaultRole: "worker", roles: { worker, ...roles } });
const step = define({ name: "model", effects: "none", timeout: "1m", returns: { answer: text() }, prompt: ({ question }) => question });
const make = (run, grants = []) => flow({ name: "model-probe", description: "test", phases: [], inputs: {}, grants, run: (_, $) => run($) });
const ask = ($, options, question = "A") => $.ask(step, { question }, options);
const single = make(($) => ask($));
const cacheFile = (dir) => path.join(dir, "model-resolutions.json");
const cache = async (dir) => JSON.parse(await readFile(cacheFile(dir), "utf8"));
const resolutions = (events) => events.filter((e) => e.kind === "model.resolved");
const calls = (events) => events.filter((e) => e.kind === "call.start");
const warnings = (events) => events.filter((e) => e.kind === "log" && e.level === "warn").map((e) => e.message);
const carried = (first, prior = first) => ({ lineage: first.runId, resumeOf: prior.runId });

function fake(listModels, options) {
  const executor = fakeExecutor({ answer: (request) => ({ answer: request.provider }), ...options });
  const lists = [];
  executor.listModels = (family) => {
    lists.push(family);
    return listModels(family);
  };
  return { executor, lists };
}

async function run(target, dir, models, options = {}) {
  const { executor, lists } = fake(models);
  const result = await runFlow(target, { logDir: dir, cwd: "C:/work", caller: null, roster: roster(), executor, agentProbeDelays: [], ...options });
  const events = readEvents(result.events);
  assert.deepEqual(checkEvents(events, { strict: true, complete: true }), []);
  return { result, events, executor, lists };
}

test("a resolved run keeps its model through an upgrade and reuses its completed ask", async () => {
  const dir = await logDir();
  const target = make(async ($) => {
    const answer = await ask($);
    assert.equal(answer.answer, $.ctx.role("worker").provider);
    $.stop("continue here", answer);
  });
  const first = await run(target, dir, () => oldList);
  const update = await run(single, dir, () => newList);
  assert.deepEqual(update.result.value, { answer: NEW });
  assert.equal(resolutions(first.events)[0].source, "list");
  assert.equal(first.result.modelChanges, undefined);
  assert.equal(update.result.modelChanges.length, 1);
  assert.match(update.result.modelChanges[0], /6\.1-sol → codex\/gpt-6\.2-sol/);
  assert.deepEqual(update.result.modelChanges, runStatus({ dir, runId: update.result.runId }).modelChanges);
  assert.deepEqual(update.result.modelChanges, update.events.at(-1).modelChanges);
  const orch = fileURLToPath(new URL("../runtime/orch.mjs", import.meta.url));
  const { stdout } = await promisify(execFile)(process.execPath, [orch, "summary", update.result.runId, "--log-dir", dir]);
  assert.deepEqual(JSON.parse(stdout).modelChanges, update.result.modelChanges);

  const next = await run(target, dir, () => newList, carried(first.result));
  assert.equal(next.result.outcome, "stopped");
  assert.deepEqual(next.result.value, { answer: OLD });
  assert.equal(next.executor.requests.length, 0);
  assert.deepEqual(next.lists, []);
  assert.equal(calls(next.events)[0].provider, OLD);
  assert.equal(calls(next.events)[0].reused.runId, first.result.runId);
  assert.equal(resolutions(next.events)[0].source, "lineage");
  assert.equal((await cache(dir)).models[0].provider, NEW);
  assert.equal(next.result.modelChanges, undefined);
});

test("a pre-upgrade run with a fixed model keeps its step fingerprint when its role becomes a tier", async () => {
  const dir = await logDir();
  const target = make(async ($) => $.stop("continue here", await ask($)));
  const first = await run(target, dir, () => newList, { roster: roster(role(OLD)) });
  assert.deepEqual(resolutions(first.events), []);
  assert.deepEqual(first.lists, []);
  const next = await run(target, dir, () => newList, carried(first.result));
  assert.equal(next.result.outcome, "stopped");
  assert.deepEqual(next.result.value, { answer: OLD });
  assert.equal(next.executor.requests.length, 0);
  assert.equal(calls(next.events)[0].reused.runId, first.result.runId);
  assert.equal(resolutions(next.events)[0].source, "legacy");
  assert.deepEqual(next.lists, []);
  await assert.rejects(readFile(cacheFile(dir)), { code: "ENOENT" });
});

test("legacy calls outside the current tier cannot pin it", async () => {
  const dir = await logDir();
  const first = await run(single, dir, offline, { roster: roster(role("codex/gpt-6-luna")) });
  const next = await run(single, dir, () => newList, carried(first.result));
  assert.deepEqual(next.result.value, { answer: NEW });
  assert.equal(next.executor.requests.length, 1);
  assert.equal(resolutions(next.events)[0].source, "list");
});

test("legacy conflicts warn and use the last matching call in the nearest old run", async () => {
  const dir = await logDir();
  const first = await run(single, dir, offline, { roster: roster(role(OLD)) });
  const mixed = make(async ($) => {
    await ask($, { role: "worker", provider: OLD, thinking: "high" }, "An earlier call");
    return ask($);
  });
  const next = await run(mixed, dir, offline, { ...carried(first.result), roster: roster(role(NEW)) });
  const inspectRole = make(($) => $.ctx.role("worker").provider);
  const resumed = await run(inspectRole, dir, offline, carried(first.result, next.result));
  assert.equal(resumed.result.outcome, "done");
  assert.equal(resumed.result.value, NEW);
  assert.equal(resolutions(resumed.events)[0].source, "legacy");
  assert.deepEqual(warnings(resumed.events), [
    `${SOL} (thinking high): using ${NEW} from the most recent legacy call. Other legacy calls used ${OLD}`,
  ]);

  const later = await run(single, dir, offline, {
    ...carried(first.result, resumed.result), roster: roster(role("codex/gpt-6.3-sol")),
  });
  const pinned = await run(inspectRole, dir, offline, carried(first.result, later.result));
  assert.equal(pinned.result.value, NEW);
  assert.equal(resolutions(pinned.events)[0].source, "lineage");
  assert.deepEqual(warnings(pinned.events), []);
});

test("a legacy chain that upgraded from 6.1 to 6.2 reuses the completed 6.2 ask after switching to a tier", async () => {
  const dir = await logDir();
  const first = await run(single, dir, offline, { roster: roster(role(OLD)) });
  const next = await run(single, dir, offline, { ...carried(first.result), roster: roster(role(NEW)) });
  assert.equal(next.executor.requests.length, 1);
  const resumed = await run(single, dir, () => [...newList, row("gpt-6.3-sol", "high")], carried(first.result, next.result));
  assert.equal(resumed.result.outcome, "done");
  assert.deepEqual(resumed.result.value, { answer: NEW });
  assert.equal(resumed.executor.requests.length, 0);
  assert.deepEqual(resumed.lists, []);
  assert.equal(calls(resumed.events)[0].reused.runId, next.result.runId);
});

test("a call-site tier is carried through an ancestor that did not ask, including a fresh again", async () => {
  const dir = await logDir();
  const fixed = roster(role("claude/claude-sonnet-5-6"));
  const target = make(async ($) => {
    const first = await ask($, { provider: SOL, thinking: "high" });
    return $.again(first, "one more time", { fresh: true, provider: SOL, thinking: "high" });
  });
  const first = await run(target, dir, () => oldList, { roster: fixed });
  assert.deepEqual(first.executor.requests.map((r) => r.provider), [OLD, OLD]);
  assert.deepEqual(first.lists, ["codex"]);
  assert.equal(resolutions(first.events).length, 1);
  assert.equal(calls(first.events)[0].role, null);
  const bridge = await run(make(() => "nothing asked"), dir, offline, { ...carried(first.result), roster: fixed });
  assert.deepEqual(resolutions(bridge.events), []);
  const next = await run(target, dir, () => newList, { ...carried(first.result, bridge.result), roster: fixed });
  assert.deepEqual(next.result.value, { answer: OLD });
  assert.equal(next.executor.requests.length, 0);
  assert.equal(calls(next.events).length, 2);
  assert.ok(calls(next.events).every((e) => e.reused.runId === first.result.runId && e.provider === OLD));
  assert.deepEqual(next.lists, []);
});

test("parallel asks reserve their step names before waiting for a model list", async () => {
  const dir = await logDir();
  const target = make(async ($) => Promise.all([ask($, { provider: SOL, thinking: "high" }, "A"), ask($, {}, "B")]));
  const options = { roster: roster(role("claude/claude-sonnet-5-6")) };
  const first = await run(target, dir, async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    return oldList;
  }, options);
  const journal = new Journal({ dir, lineage: first.result.runId });
  assert.deepEqual(journal.get("ask:model#1").value, { answer: OLD });
  assert.deepEqual(journal.get("ask:model#2").value, { answer: "claude/claude-sonnet-5-6" });
  const next = await run(target, dir, () => newList, { ...options, ...carried(first.result) });
  assert.deepEqual(next.result.value, first.result.value);
  assert.equal(next.executor.requests.length, 0);
  assert.ok(calls(next.events).every((e) => e.reused.runId === first.result.runId));
});

test("model lists are shared across roles, different families start together, and failures wait for use", { timeout: 3_000 }, async () => {
  const dir = await logDir();
  const roles = roster(role(SOL), { other: role(SOL), relay: role("pi/relay/sol@latest") });
  const waiting = Promise.withResolvers();
  const list = async (family) => {
    if (family === "pi") {
      waiting.resolve();
      throw new Error("relay offline");
    }
    await waiting.promise;
    return newList;
  };
  const unused = await run(single, dir, list, { roster: roles });
  assert.deepEqual(unused.result.value, { answer: NEW });
  assert.deepEqual(unused.lists.sort(), ["codex", "pi"]);
  const needed = await run(make(($) => $.ctx.role("relay")), dir, list, { roster: roles });
  assert.equal(needed.result.outcome, "failed");
  assert.match(needed.result.error.message, /pi\/relay\/sol@latest.*relay offline/);
  assert.equal(needed.executor.requests.length, 0);
});

test("fixed providers and the no-model gate do not read any inventory", async () => {
  const dir = await logDir();
  const roles = roster(role(OLD), { gate: role("orch-gate/card", null) });
  const ran = await run(make(async ($) => {
    const answer = await ask($);
    const gate = await $.gate({ title: "Proceed", content: "Confirm", timeout: "2s" });
    return { ...answer, approved: gate.approved };
  }, ["gate:deny"]), dir, offline, { roster: roles, gatePollMs: 5 });
  assert.deepEqual(ran.result.value, { answer: OLD, approved: true });
  assert.deepEqual(ran.lists, []);
  assert.deepEqual(resolutions(ran.events), []);
  await assert.rejects(readFile(cacheFile(dir)), { code: "ENOENT" });
});

test("a failed or empty list uses the remembered model even across lines, and a corrupt file is rebuilt", async () => {
  const dir = await logDir();
  await run(single, dir, () => oldList);
  for (const list of [offline, () => []]) {
    const fallback = await run(single, dir, list);
    assert.deepEqual(fallback.result.value, { answer: OLD });
    assert.equal(resolutions(fallback.events)[0].source, "last");
    assert.equal(fallback.result.modelChanges, undefined);
  }
  for (const corrupt of ["{", '{"version":1,"models":[null]}']) {
    await writeFile(cacheFile(dir), corrupt);
    const failed = await run(single, dir, offline);
    assert.equal(failed.result.outcome, "failed");
    assert.match(failed.result.error.message, /has not been resolved before/);
    const recovered = await run(single, dir, () => newList);
    assert.deepEqual(recovered.result.value, { answer: NEW });
    assert.equal(recovered.result.modelChanges, undefined);
    assert.equal((await cache(dir)).models[0].provider, NEW);
  }
});

test("a list fallback warns once per family and keeps the original inventory error", async () => {
  const dir = await logDir();
  const roles = roster(role(SOL), { careful: role(SOL, "medium"), other: role(SONNET) });
  const target = make(async ($) => Promise.all([ask($), ask($, { role: "careful" }), ask($, { role: "other" })]));
  await run(target, dir, (family) => family === "codex" ? newList : sonnet, { roster: roles });
  const failure = "daemon unreachable\nError detail from CLI";
  const fallback = await run(target, dir, () => { throw new Error(failure); }, { roster: roles });
  assert.deepEqual(fallback.result.value, [{ answer: NEW }, { answer: OLD }, { answer: "claude/claude-sonnet-5-6" }]);
  assert.equal(resolutions(fallback.events).filter((event) => event.source === "last").length, 3);
  const lines = warnings(fallback.events).sort();
  assert.deepEqual(lines, ["claude", "codex"].map((family) =>
    `could not read the model list for "${family}". Using remembered models: ${failure}`));
});

test("thinking levels pin different models, and holding back is in live status and the end record", async () => {
  const dir = await logDir();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const running = run(make(async ($) => {
    entered.resolve();
    await release.promise;
    return ask($, { thinking: "high" });
  }), dir, () => newList, { runId: "held-back", roster: roster(role(SOL, "medium")) });
  let live;
  try {
    await entered.promise;
    live = runStatus({ dir, runId: "held-back" });
  } finally {
    release.resolve();
  }
  const first = await running;
  assert.equal(live.state, "running");
  assert.deepEqual(live.modelChanges, first.result.modelChanges);
  assert.match(live.modelChanges[0], /模型保留.*6\.1-sol.*6\.2-sol.*medium/);
  assert.deepEqual(first.result.value, { answer: NEW });
  assert.deepEqual(resolutions(first.events).map((e) => [e.thinking, e.provider]), [["medium", OLD], ["high", NEW]]);
  const later = await run(single, dir, offline, { roster: roster(role(SOL, "medium")) });
  assert.deepEqual(later.result.value, { answer: OLD });
});

test("parallel processes merge remembered entries into a complete JSON file", async () => {
  const dir = await logDir();
  const execute = promisify(execFile);
  const url = new URL("../runtime/model-resolution.mjs", import.meta.url).href;
  const writer = `import { rememberModel } from ${JSON.stringify(url)};
    const [dir, host] = process.argv.slice(1);
    await rememberModel(dir, { host, tier: "codex/sol@latest", thinking: "high", provider: "codex/gpt-6.2-sol", source: "list" });`;
  const hosts = Array.from({ length: 8 }, (_, index) => `host-${index}`);
  await Promise.all(hosts.map((host) => execute(process.execPath, ["--input-type=module", "-e", writer, dir, host])));
  assert.deepEqual((await cache(dir)).models.map((entry) => entry.host).sort(), hosts);
  assert.deepEqual(await readdir(dir), ["model-resolutions.json"]);
});

test("readers see complete remembered entries while a writer retries EPERM", { timeout: 3_000 }, async (t) => {
  const dir = await logDir();
  const storeModel = (provider) => rememberModel(dir, { host: null, tier: SOL, thinking: "high", provider, source: "list" });
  await storeModel(OLD);
  const original = fs.renameSync;
  let attempts = 0;
  const rename = t.mock.method(fs, "renameSync", (from, to) => {
    if (++attempts === 1) {
      assert.equal(JSON.parse(fs.readFileSync(to, "utf8")).models[0].provider, OLD);
      throw Object.assign(new Error("Windows reader has the file open"), { code: "EPERM" });
    }
    return original(from, to);
  });
  syncBuiltinESMExports();
  let reading = true;
  let reads = 0;
  const reader = (async () => {
    while (reading) {
      const state = await cache(dir);
      assert.equal(state.version, 1);
      assert.equal(state.models.length, 1);
      assert.ok([OLD, NEW].includes(state.models[0].provider));
      reads += 1;
      await delay(8);
    }
  })();
  void reader.catch(() => {});
  try {
    for (const provider of [NEW, OLD, NEW, OLD, NEW]) await storeModel(provider);
    while (reads < 2) await Promise.race([reader, delay(1)]); // a busy machine can finish writing first; a failed reader ends the wait
  } finally {
    reading = false;
    rename.mock.restore();
    syncBuiltinESMExports();
    await reader;
  }
  assert.ok(attempts > 5);
  assert.ok(reads > 1);
  assert.equal((await cache(dir)).models[0].provider, NEW);
  assert.deepEqual(await readdir(dir), ["model-resolutions.json"]);
});

test("the remote executor lists models on its own host with a timeout, and remembers that host separately", async () => {
  const dir = await logDir();
  const cliCalls = [];
  const cli = { runPaseoJson: async (args, options) => {
    cliCalls.push({ args, options });
    return oldList;
  } };
  const remote = fake(offline).executor;
  remote.listModels = paseoExecutor({ host: "remote-test", cli }).listModels;
  await run(single, dir, () => newList);
  const ran = await run(single, dir, offline, { host: "remote-test", executor: remote });
  assert.deepEqual(ran.result.value, { answer: OLD });
  assert.deepEqual(cliCalls, [{ args: ["provider", "models", "codex"], options: { cwd: undefined, host: "remote-test", timeoutMs: 10_000 } }]);
  const remoteOffline = await run(single, dir, offline, { host: "remote-test" });
  assert.deepEqual(remoteOffline.result.value, { answer: OLD });
  assert.equal(resolutions(remoteOffline.events)[0].host, "remote-test");
  assert.deepEqual((await run(single, dir, offline)).result.value, { answer: NEW });
});

test("check, gate-carrier and the steward resolve role tiers", async () => {
  const dir = await logDir();
  const roles = roster(role(OLD), { gate: role(SONNET), steward: role(SONNET) });
  const options = { roster: roles, executor: fake(() => sonnet).executor };
  assert.deepEqual(await gateCarrier(options), { role: "gate", provider: "claude/claude-sonnet-5-6", carrier: "model", family: "claude" });
  const broken = await checkFlow(single, { roster: roles, executor: fake(offline).executor });
  assert.equal(broken.ok, true);
  assert.match(broken.warnings.join(), /role "gate": claude\/sonnet@latest.*daemon unavailable/);
  assert.deepEqual((await checkFlow(single, options)).warnings, []);
  const { executor, lists } = fake(() => sonnet, { workspaces: [{ workspaceId: "ws-ops", cwd: "C:/work" }] });
  const ran = await run(make(($) => $.gate({ title: "Proceed", content: "Confirm", timeout: "2s" }), ["gate:deny"]), dir, offline,
    { roster: roles, executor, gatePollMs: 5, stewards: { "*": { workspace: "ws-ops" } } });
  assert.equal(ran.result.value.approved, true);
  assert.deepEqual(lists, ["claude"]);
  assert.deepEqual(executor.requests.map((r) => r.provider), ["claude/claude-sonnet-5-6", "claude/claude-sonnet-5-6"]);
  assert.equal(ran.events.find((e) => e.kind === "wake").started, true);
  assert.equal(calls(ran.events)[0].provider, "claude/claude-sonnet-5-6");
});

test("committee sees the actual model on each side of a cross-provider pair", async () => {
  const dir = await logDir();
  const { executor } = fake((family) => family === "claude" ? sonnet : newList, { answer: committeeAnswers({ convergeAt: 1 }) });
  const roles = roster(role(SONNET), { "reviewer-alt": role(SOL) });
  const input = { question: "What should we change?", committee: "cheap", rounds: 1, assessor: "worker" };
  const ran = await run(committee, dir, offline, { executor, roster: roles, input });
  assert.equal(ran.result.outcome, "done");
  assert.equal(ran.result.value.contrastingFamilies, true);
  assert.deepEqual(ran.result.value.members.map((member) => member.provider).sort(), ["claude/claude-sonnet-5-6", NEW]);
});
