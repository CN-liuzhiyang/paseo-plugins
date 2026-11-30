import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createChats, type ChatPaseo } from "../server/chat";
import { chainStop, checkChain, inputPrint } from "../server/lib/flow-chain.mjs";
import { eventsOf } from "../server/lib/events.mjs";
import { eventsFile } from "../server/lib/flows.mjs";
import { linkContext } from "../server/lib/links.mjs";
import { append, fold, read } from "../server/lib/log.mjs";
import * as ops from "../server/lib/ops.mjs";
import { policyProblems } from "../server/lib/policy.mjs";
import { pointPrint } from "../../orchestration/runtime/resume-point.mjs";
import { world } from "./kit";

const ID = "sync-test";
const FLOW = "paseo-sync";
const CHAT = "main-chat";
const INPUT = { to: "v0.18.1", mode: "live" };
const POINT = { flow: FLOW, input: INPUT, from: "核对 CI", spends: "maybe" };
const ERROR = { name: "FlowRetryable:ci:Error", message: "network unavailable" };
const BLOCKED = { name: "RepairBlocked", message: "macOS runner unavailable" };
const RESOLUTION = "查明原因：GitHub 没有分配 macOS runner。\n已重跑失败任务，核对新任务已分配机器。\n";

type Run = {
  runId: string;
  failed: string;
  said: number | null;
  chainAuth?: { said: number; inputPrint: string };
  authorizedByRoot?: string;
  autoResume?: string;
  resolved?: { text: string; stopPrint: string };
  trial?: boolean;
  resumeOf?: string;
  marks: Array<{ key: string; text: string }>;
};

function setup() {
  const w = world();
  w.at(Date.now());
  const runtime = path.join(w.dir, "fake-orch.mjs");
  const prepare = path.join(w.dir, "prepare.mjs");
  const logs = path.join(w.dir, "logs");
  const policyFile = path.join(w.root, "policy.json");
  const configFile = path.join(w.dir, "orch.json");
  const launchFile = path.join(w.dir, "launch.jsonl");
  const refuseFile = path.join(w.dir, "refuse");
  mkdirSync(path.join(logs, "runs"), { recursive: true });
  mkdirSync(w.root, { recursive: true });
  process.env.AFFAIR_NODE = process.execPath;
  process.env.ORCH_CONFIG = configFile;
  process.env.ORCH_LOG_DIR = logs;
  writeFileSync(configFile, JSON.stringify({ stewards: { "*": { agent: "fake-steward" } }, hosts: { other: "fake-pairing-link" } }));
  writeFileSync(prepare, `console.log(JSON.stringify({value:${JSON.stringify(INPUT)},summary:"fixture"}));`);
  const statusUrl = new URL("../../orchestration/runtime/status.mjs", import.meta.url).href;
  const configUrl = new URL("../../orchestration/runtime/config.mjs", import.meta.url).href;
  writeFileSync(runtime, `
    import { appendFileSync, existsSync, unlinkSync, writeFileSync } from "node:fs";
    import os from "node:os";
    import path from "node:path";
    import { runStatus } from ${JSON.stringify(statusUrl)};
    import { loadConfig } from ${JSON.stringify(configUrl)};
    const [command, target, ...args] = process.argv.slice(2);
    const logDir = process.env.ORCH_LOG_DIR;
    const now = new Date().toISOString();
    if (command === "status") {
      const at = args[args.indexOf("--spawned-at") + 1];
      console.log(JSON.stringify(runStatus({ dir: logDir, runId: target, spawnedAt: at ? Number(at) : null })));
    } else if (command === "gate-carrier") {
      console.log(JSON.stringify({ carrier: "model" }));
    } else if (command === "run" || command === "resume") {
      const runId = args[args.indexOf("--run-id") + 1];
      const flow = ${JSON.stringify(FLOW)};
      const config = loadConfig();
      appendFileSync(${JSON.stringify(launchFile)}, JSON.stringify({ command, target, runId, expect: args[args.indexOf("--expect") + 1], config }) + "\\n");
      const claim = path.join(logDir, "runs", runId + ".claim");
      const info = { pid: process.ppid, hostname: os.hostname(), startedAt: now };
      if (existsSync(${JSON.stringify(refuseFile)})) {
        unlinkSync(${JSON.stringify(refuseFile)});
        writeFileSync(claim, JSON.stringify({ ...info, refused: "fixture refused before starting" }));
        process.exit(2);
      }
      writeFileSync(claim, JSON.stringify(info));
      writeFileSync(path.join(logDir, "runs", runId + ".jsonl"), JSON.stringify({ v:1, seq:0, ts:now, kind:"run.start", runId, flow:{ name:flow }, ...(command === "resume" ? { resumeOf:target } : {}) }) + "\\n");
    }
  `);
  w.ctx.policy = { ...w.ctx.policy, flows: { orch: runtime, logDir: logs, perDay: 100, [FLOW]: { prepare, kinds: ["gcp"] } } };
  writeFileSync(policyFile, JSON.stringify(w.ctx.policy));
  const put = (entries: Array<Record<string, unknown>>) => append(w.root, ID, entries, { now: w.now() });
  put([{ kind: "created", id: ID, title: "同步验收", link: "gcp:12345", workdir: w.dir }, { kind: "workspace", workspaceId: "work" }, { kind: "chat", agentId: CHAT }, { kind: "status", status: "watching" }]);
  const lines = () => read(w.root, ID);
  const state = () => ({ ...fold(lines(), w.ctx.policy), lines: lines() });
  const ctx = () => ({ ...w.ctx, flowNow: new Map() });
  const main = () => ({ ...ctx(), by: "chat", agentId: CHAT, chatFor: ID });
  const hear = (text: string) => ops.hear(w.ctx, ID, text);
  const cli = (...args: string[]) => {
    const bin = path.resolve(import.meta.dirname, "../bin/affair.mjs");
    const result = spawnSync(process.execPath, [bin, "--root", w.root, "--json", "flow", ID, FLOW, ...args], {
      env: { ...process.env, PASEO_AGENT_ID: CHAT }, cwd: w.dir, encoding: "utf8",
    });
    assert.equal(result.stderr, "");
    const answer = JSON.parse(result.stdout);
    assert.equal(result.status, answer.ok ? 0 : 1);
    return answer;
  };
  const start = async () => {
    const said = await hear("用 paseo-sync 一路跑下去，发布前让我确认");
    return cli("--chain", "--said-seq", String(said.seq));
  };
  const finish = (runId: string, details: Record<string, unknown> = {}, gates: string[] = [], releaseAction = "") => {
    const file = eventsFile(logs, runId);
    const current = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const ts = new Date().toISOString();
    const changes: Array<Record<string, unknown>> = gates.flatMap((outcome, i) => {
      const start = { kind: "call.start", type: "gate", callId: `gate-${i}`, title: "发布前确认" };
      return outcome === "waiting" ? [start] : [start, { kind: "call.end", callId: `gate-${i}`, ok: true, output: { outcome } }];
    });
    if (releaseAction) {
      changes.unshift({ kind: "phase.start", phase: "release" }, { kind: "call.start", type: "do", callId: "action", name: releaseAction, title: releaseAction, phase: "release" });
      changes.push({ kind: "call.end", callId: "action", ok: false }, { kind: "phase.end", phase: "release" });
    }
    const end = { kind: "run.end", outcome: "failed", error: ERROR, cost: { totalUsd: 0.1 }, resume: POINT, ...details };
    const all = [...current, ...[...changes, end].map((ev, i) => ({ v: 1, seq: current.length + i, runId, ts, ...ev }))];
    writeFileSync(file, all.map((ev) => JSON.stringify(ev)).join("\n") + "\n");
  };
  const runs = () => (state().flows as Run[]).filter((f) => !f.failed);
  const launches = () => readFileSync(launchFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const scan = (instance = w.ctx) => ops.flowSync(instance, ID);
  const manual = () => ops.flow(main(), ID, FLOW, { resume: true, chain: true });
  const textFile = (name: string, text: string) => {
    w.file(name, text);
    return path.join(w.dir, name);
  };
  const resolutionFile = textFile("resolved.txt", RESOLUTION);
  const resolved = () => ops.flow(main(), ID, FLOW, { resume: true, chain: true, resolvedFile: resolutionFile });
  const failNextLaunch = () => writeFileSync(refuseFile, "refuse");
  return { ...w, state, put, lines, cli, start, hear, finish, runs, launches, scan, manual, resolved, resolutionFile, textFile, failNextLaunch, main, ctx };
}

test("CLI chain authorization survives reload, retries once, hands back, resumes in chat, and ends", async () => {
  const w = setup();
  const sent: string[] = [];
  const paseo = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle" } }), send: async (text: string) => { sent.push(text); } }) } } as unknown as ChatPaseo;
  const chat = createChats({ ctx: w.ctx(), paseo, state: w.state, write: (_id, entries) => void w.put(entries), view: () => ({ rows: [], asks: [] }), changed() {}, log() {} });
  const first = await w.start();
  assert.equal(first.ok, true, first.text);
  const root = w.runs()[0];
  assert.equal(root.chainAuth?.inputPrint, pointPrint(POINT));
  assert.equal(root.chainAuth?.said, root.said);
  assert.deepEqual(w.launches()[0].config, {}, "actual runtime config loader sees no steward or remote host");
  w.put([{ kind: "chat.turn", agentId: CHAT }]);
  w.finish(first.runId, { error: { ...ERROR, message: "network unavailable at 2026-11-30T10:12:11.000Z D:/orch/runs/11111111-1111-1111-1111-111111111111/ci.log" } });
  const restarted = w.ctx();
  await Promise.all([w.scan(restarted), w.scan(w.ctx())]);
  await chat.tellFinished(ID);
  assert.equal(sent.length, 0);
  assert.equal(w.launches().length, 2);
  const retry = w.runs().at(-1)!;
  assert.equal(retry.authorizedByRoot, first.runId);
  assert.equal(retry.said, null);
  const timeline = eventsOf(w.state(), w.now(), w.ctx().policy, linkContext(w.ctx().policy, "gcp:12345"), { labelOf: (tool: string) => ({ name: tool }) });
  assert.ok(timeline.items.some((event: any) => event.kind === "flow" && event.children[0].text === retry.autoResume));

  w.finish(retry.runId, { error: { ...ERROR, message: "network unavailable at 2026-11-30T10:13:19.999Z D:\\orch\\runs\\22222222-2222-2222-2222-222222222222\\ci.log" } });
  await w.scan(w.ctx());
  await chat.tellFinished(ID);
  await chat.tellFinished(ID);
  assert.equal(w.launches().length, 2);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /同一处连续停了两次.*--resume --chain/);

  const resumed = w.cli("--resume", "--chain");
  assert.equal(resumed.ok, true, resumed.text);
  assert.equal(w.launches()[2].expect, pointPrint(POINT));
  w.finish(resumed.runId, { outcome: "done", error: null, resume: null });
  await w.scan(w.ctx());
  const ended = w.cli("--resume", "--chain");
  assert.match(ended.text, /已完成.*授权已经结束/);
  const old = w.cli("--again", "--chain", "--said-seq", String(root.said));
  assert.match(old.text, /之前那几轮|已经起过/);
  assert.equal(w.launches().length, 3);
  if (process.env.AFFAIR_CHAIN_TRANSCRIPT) {
    for (const text of [first.text, retry.autoResume, sent[0].split("\n")[1], resumed.text, ended.text]) console.log(text);
  }
  await chat.stop();
});

test("withdrawal, pause, stop and reopen, inactivity, scope, budget, and daily cap block both entry points", async (t) => {
  const cases: Array<[string, (w: ReturnType<typeof setup>, first: string) => void | Promise<unknown>, RegExp]> = [
    ["withdrawn", (w) => { w.put([{ kind: "undo", target: w.runs()[0].said }]); }, /撤回/],
    ["spoken pause", (w) => w.hear("我先暂停一下，等我看完"), /他说过暂停/],
    ["spoken stop", (w) => w.hear("这次停止"), /他说过暂停/],
    ["pause command", async (w) => {
      const tomorrow = new Date(w.now() + 24 * 60 * 60_000 + 8 * 60 * 60_000).toISOString().slice(0, 16).replace("T", " ");
      const paused = await ops.pause(w.main(), ID, tomorrow);
      assert.equal(paused.ok, true, paused.text);
    }, /事项已暂停/],
    ["closed", (w) => { w.put([{ kind: "status", status: "done" }]); }, /事项已关闭/],
    ["stop and reopen", async (w) => { await ops.stop(w.ctx(), ID); w.put([{ kind: "status", status: "watching" }]); }, /事项已暂停/],
    ["expired", (w) => w.advance(25 * 60 * 60_000), /24 小时/],
    ["workspace changed", (w) => { w.put([{ kind: "workspace", workspaceId: "new-workspace" }]); }, /目标或工作区已变/],
    ["target changed", (w, id) => w.finish(id, { resume: { ...POINT, input: { ...INPUT, to: "v0.18.2" } } }), /输入已变/],
    ["mode changed", (w, id) => w.finish(id, { resume: { ...POINT, input: { ...INPUT, mode: "dry" } } }), /输入已变/],
    ["budget", (w) => { w.put([{ kind: "mode", mode: "drive" }, { kind: "budget", usd: 0.10 }]); }, /额度已用完/],
    ["daily cap", (w) => { w.ctx().policy.flows.perDay = 1; }, /一天的上限/],
  ];
  for (const [name, change, reason] of cases) await t.test(name, async () => {
    const w = setup();
    const first = await w.start();
    assert.equal(first.ok, true, first.text);
    w.finish(first.runId);
    await change(w, first.runId);
    await w.scan(w.ctx());
    assert.match(w.runs()[0].marks.find((m) => m.key === "chain-stop")!.text, reason);
    assert.match((await w.manual()).text, reason);
    assert.equal(w.launches().length, 1);
  });
});

test("classification requires a known retry signal and keeps the publication gate and human stops closed", () => {
  const base = { state: "ended", outcome: "failed", error: ERROR, resume: { ...POINT, print: pointPrint(POINT) } };
  for (const state of ["waiting", "denied", "expired", "error"]) assert.match(chainStop({ ...base, gates: [{ state }] }).refusal!, /确认卡/);
  for (const name of ["FlowNeedsHuman", "ResolutionNeedsHuman", "ResolutionScopeViolation", "ResolutionAgentUnsettled", "RepairBlocked", "RepairInterrupted", "RepairBudgetExceeded", "RepairRoundsExceeded", "RepairProtectedFile"]) {
    assert.ok(chainStop({ ...base, error: { name, message: "arbitrary language" } }).refusal, name);
    assert.ok(chainStop({ ...base, error: { name, message: "arbitrary language" } }, true).fingerprint, name);
  }
  for (const stop of [{ outcome: "failed", error: { name: "UnknownError" } }, { outcome: "stopped", stop: { reason: "FlowNeedsHuman:review review asks for changes" } }, { outcome: "timeout" }, { state: "lost" }]) {
    assert.ok(chainStop({ ...base, ...stop }).refusal, JSON.stringify(stop));
  }
  const wait = (kind: string) => chainStop({ ...base, outcome: "stopped", stop: { reason: `FlowWait:${kind} wait` } });
  assert.ok(wait("CI").fingerprint && wait("release").fingerprint);
  assert.notEqual(wait("CI").fingerprint, wait("release").fingerprint);
  assert.notEqual(chainStop(base).fingerprint, chainStop({ ...base, error: { ...ERROR, name: "FlowRetryable:review:Error" } }).fingerprint);
  assert.notEqual(chainStop(base).fingerprint, chainStop({ ...base, error: { ...ERROR, message: "different failure" } }).fingerprint);
  const ordered = { extra: [{ b: 1, a: "x" }], ...INPUT };
  assert.equal(inputPrint(FLOW, ordered), pointPrint({ ...POINT, input: ordered }));
});

test("after a restart, a pause beyond the newest chat page is read before any automatic launch", async () => {
  const w = setup();
  const first = await w.start();
  assert.equal(first.ok, true, first.text);
  w.finish(first.runId);
  const requests: Array<{ direction?: string }> = [];
  const paseo = { agents: { ref: () => ({ timeline: {
    subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
    refetch: async (options: { direction?: string }) => {
      requests.push(options);
      if (!options.direction) return { entries: [] };
      if (options.direction === "tail") return { entries: [], hasOlder: true, startCursor: "older" };
      return { entries: [{ timestamp: new Date(w.now() + 1000).toISOString(), item: { type: "user_message", messageId: "pause-while-offline", text: "先别自动续跑" } }] };
    },
  } }) } } as unknown as ChatPaseo;
  const restarted = w.ctx();
  const chats = createChats({ ctx: restarted, paseo, state: w.state, write: (_id, entries) => void w.put(entries), view: () => ({ rows: [], asks: [] }), changed() {}, log() {} });
  await ops.flowSync(restarted, ID, (since) => chats.recordRecentWords(ID, since));
  assert.ok(requests.some((api) => api.direction === "before"));
  assert.match(w.runs()[0].marks.find((m) => m.key === "chain-stop")!.text, /他说过暂停/);
  assert.equal(w.launches().length, 1);
  await chats.stop();
});

test("blocking reasons reach handoff and main chat without a launch", async (t) => {
  for (const [detail, gates, reason] of [
    [{ error: { name: "RepairBlocked" } }, [], /修复需要人工判断/],
    [{ error: { name: "RepairBudgetExceeded" } }, [], /修复额度已用尽/],
    [{ error: { name: "RepairProtectedFile" } }, [], /受保护/],
    [{ error: { name: "ResolutionScopeViolation" } }, [], /超出了允许范围/],
    [{}, ["waiting"], /等他点确认卡/],
    [{}, ["denied"], /确认卡被拒绝/],
    [{}, ["expired"], /确认卡已超时/],
  ] as const) await t.test(String(reason), async () => {
    const w = setup();
    const first = await w.start();
    w.finish(first.runId, detail, [...gates]);
    await w.scan(w.ctx());
    assert.match(w.runs()[0].marks.find((m) => m.key === "chain-stop")!.text, reason);
    assert.match((await w.manual()).text, reason);
    assert.equal(w.launches().length, 1);
  });
});

test("a refused start spends no chain allowance and is retryable; trial and former main chat cannot borrow it", async () => {
  const w = setup();
  const first = await w.start();
  w.finish(first.runId);
  w.failNextLaunch();
  await w.scan(w.ctx());
  assert.equal(w.runs().length, 1);
  assert.match(w.runs()[0].marks.at(-1)!.text, /没起成/);
  w.ctx().policy.flows.chainMaxResumes = 1;
  assert.equal((await w.manual()).ok, true);
  w.finish(w.runs().at(-1)!.runId);
  assert.match((await w.manual()).text, /续跑上限（1 次）/);
  w.put([{ kind: "chat", agentId: "new-chat" }]);
  assert.match((await w.manual()).text, /主对话/);

  const trial = setup();
  await trial.hear("试跑");
  assert.match(trial.cli("--trial", "--chain").text, /试跑不能/);
  const started = trial.cli("--trial");
  assert.equal(started.ok, true, started.text);
  trial.finish(started.runId);
  assert.equal(trial.runs()[0].chainAuth, undefined);
  assert.match((await trial.manual()).text, /试跑/);
  await trial.hear("试跑继续");
  assert.equal((await ops.flow(trial.main(), ID, FLOW, { resume: true })).ok, true);
  assert.equal(trial.runs().at(-1)!.trial, true);
  assert.equal(trial.runs().at(-1)!.authorizedByRoot, undefined);
});

test("a fresh statement can authorize resuming an old run, with default limit 10 and no stale chain", async () => {
  const w = setup();
  await w.hear("用 paseo-sync 跑一次");
  const old = w.cli();
  assert.equal(old.ok, true, old.text);
  w.finish(old.runId);
  assert.match((await w.manual()).text, /没有续跑授权/);
  const said = await w.hear("接着一路跑到需要我决定");
  const first = w.cli("--resume", "--chain", "--said-seq", String(said.seq));
  assert.equal(first.ok, true, first.text);
  const root = w.runs().at(-1)!;
  assert.equal(root.resumeOf, old.runId);
  assert.equal(root.chainAuth?.said, said.seq);
  let parent = first.runId;
  for (let i = 0; i < 10; i++) {
    w.finish(parent);
    const next = await w.manual();
    assert.equal(next.ok, true, next.text);
    parent = next.runId;
  }
  w.finish(parent);
  assert.match((await w.manual()).text, /续跑上限（10 次）/);
  assert.equal(w.runs().filter((r) => r.authorizedByRoot === root.runId).length, 10);
  await w.hear("重来一次");
  const newest = w.cli("--again");
  assert.equal(newest.ok, true, newest.text);
  await w.scan(w.ctx());
  assert.equal(w.runs().at(-1)!.chainAuth, undefined);
  assert.equal(w.runs().at(-1)!.authorizedByRoot, undefined);
  assert.equal(w.launches().length, 13);
});

test("CLI resolution leaves an audit trail and refuses a third resume at the same stop", async () => {
  const w = setup();
  const first = await w.start();
  assert.equal(first.ok, true, first.text);
  w.finish(first.runId, { error: { ...BLOCKED, message: `${BLOCKED.message} at 2026-11-30T10:12:11Z` } });
  await w.scan();
  const args = ["--resume", "--chain"];
  const missing = w.cli(...args);
  assert.match(missing.text, /查明并处理后用 --resume --chain --resolved-file/);
  assert.match(w.runs()[0].marks.find((m) => m.key === "chain-stop")!.text, /--resolved-file/);
  assert.match(w.cli(...args, "--resolved-file").text, /要带一个/);
  assert.match(w.cli(...args, "--resolved-file", path.join(w.dir, "missing.txt")).text, /读不到/);
  assert.match(w.cli(...args, "--resolved-file", w.textFile("empty.txt", "\uFEFF  \r\n")).text, /不能为空/);
  assert.match(w.cli(...args, "--resolved-file", w.textFile("long.txt", "字".repeat(501))).text, /最多 500 字/);
  const malformed = path.join(w.dir, "invalid.txt");
  writeFileSync(malformed, Buffer.from([0xc3, 0x28]));
  assert.match(w.cli(...args, "--resolved-file", malformed).text, /UTF-8/);
  assert.match(w.cli("--resume", "--resolved-file", w.resolutionFile).text, /只和 --resume --chain/);
  assert.match(w.cli("--chain", "--resolved-file", w.resolutionFile).text, /只和 --resume --chain/);
  assert.match(w.cli(...args, "--said-seq", String(w.runs()[0].said), "--resolved-file", w.resolutionFile).text, /沿用已有授权/);
  assert.equal(w.launches().length, 1);

  const withFile = () => w.cli(...args, "--resolved-file", w.resolutionFile);
  const second = withFile();
  assert.equal(second.ok, true, second.text);
  const timeline = eventsOf(w.state(), w.now(), w.ctx().policy, linkContext(w.ctx().policy, "gcp:12345"), { labelOf: (tool: string) => ({ name: tool }) });
  assert.ok(timeline.items.some((row: any) => row.kind === "flow" && row.children[0].text === `主对话查明并处理后续跑：${RESOLUTION.trim().replace(/\s+/g, " ")}`));
  assert.equal(w.lines().find((l) => l.kind === "flow" && l.runId === second.runId).resolved.text, RESOLUTION);
  assert.equal(w.runs()[1].said, null);
  assert.equal(w.runs()[1].authorizedByRoot, first.runId);
  assert.equal(w.launches()[1].expect, pointPrint(POINT));

  w.finish(second.runId, { error: { ...BLOCKED, message: `${BLOCKED.message} at 2026-11-30T10:13:12Z` } });
  const third = withFile();
  assert.equal(third.ok, true, third.text);
  assert.equal(w.runs()[1].resolved?.stopPrint, w.runs()[2].resolved?.stopPrint);
  w.finish(third.runId, { error: { ...BLOCKED, message: `${BLOCKED.message} at 2026-11-30T10:14:13Z` } });
  const refused = withFile();
  assert.equal(refused.ok, false);
  assert.match(refused.text, /同一处重复停，主对话的处理没解决问题，请他看/);
  assert.equal(w.launches().length, 3);
  if (process.env.AFFAIR_CHAIN_TRANSCRIPT) {
    for (const step of [first, missing, second, third, refused]) console.log(step.text);
  }
});

test("three distinct human stops spend the default resolution allowance, including review before publication", async () => {
  const w = setup();
  let run = await w.start();
  assert.equal(run.ok, true, run.text);
  for (const name of ["FlowNeedsHuman", "RepairProtectedFile", "review"]) {
    if (name === "review") w.finish(run.runId, { outcome: "stopped", stop: { reason: "FlowNeedsHuman:review update the tests" }, error: null }, [], "review");
    else w.finish(run.runId, { error: { name, message: `different problem: ${name}` } });
    run = await w.resolved();
    assert.equal(run.ok, true, run.text);
  }
  w.finish(run.runId, { error: BLOCKED });
  assert.match((await w.resolved()).text, /查明后续跑的上限（3 次）/);
  assert.equal(w.launches().length, 4);
});

test("configured resolution allowance counts only launched resolutions", async () => {
  const w = setup();
  const first = await w.start();
  w.finish(first.runId, { error: BLOCKED });
  w.ctx().policy.flows.chainMaxResolvedResumes = -1;
  assert.ok(policyProblems(w.ctx().policy).some((problem) => problem.key === "flows.chainMaxResolvedResumes"));
  w.ctx().policy.flows.chainMaxResolvedResumes = 0;
  assert.match((await w.resolved()).text, /上限（0 次）/);
  w.ctx().policy.flows.chainMaxResolvedResumes = 1;
  w.failNextLaunch();
  assert.match((await w.resolved()).text, /没接上/);
  assert.equal(w.runs().length, 1);
  const second = await w.resolved();
  assert.equal(second.ok, true, second.text);
  w.finish(second.runId, { error: { ...BLOCKED, message: "different issue" } });
  assert.match((await w.resolved()).text, /查明后续跑的上限（1 次）/);
});

test("resolved file cannot override chain, budget, scope or end-state checks", async (t) => {
  type Fixture = ReturnType<typeof setup>;
  const cases: Array<{
    name: string; reason: RegExp;
    start?: (w: Fixture) => Promise<any>;
    change?: (w: Fixture) => void | Promise<unknown>;
    detail?: Record<string, unknown>; gate?: string; releaseAction?: string;
  }> = [
    { name: "waiting", gate: "waiting", reason: /等他点确认卡/ },
    { name: "denied", gate: "denied", reason: /确认卡被拒绝/ },
    { name: "expired", gate: "expired", reason: /确认卡已超时/ },
    { name: "tag before gate", releaseAction: "tag", reason: /打 tag 阶段/ },
    { name: "tag after approval", releaseAction: "tag", gate: "allowed", reason: /打 tag 阶段/ },
    { name: "unidentified release step", releaseAction: "unknown", reason: /无法确认发布阶段/ },
    { name: "budget", change: (w) => { w.put([{ kind: "mode", mode: "drive" }, { kind: "budget", usd: 0.10 }]); }, reason: /额度已用完/ },
    { name: "daily cap", change: (w) => { w.ctx().policy.flows.perDay = 1; }, reason: /一天的上限/ },
    { name: "total cap", change: (w) => { w.ctx().policy.flows.chainMaxResumes = 0; }, reason: /已到续跑上限（0 次）/ },
    { name: "paused", change: (w) => w.hear("我先暂停一下"), reason: /他说过暂停/ },
    { name: "stopped", change: (w) => w.hear("这次停止"), reason: /他说过暂停/ },
    { name: "ended", change: (w) => w.hear("这次结束"), reason: /他说过暂停/ },
    { name: "closed", change: (w) => { w.put([{ kind: "status", status: "done" }]); }, reason: /事项已关闭/ },
    { name: "withdrawn", change: (w) => { w.put([{ kind: "undo", target: w.runs()[0].said }]); }, reason: /授权原话已撤回/ },
    { name: "expired chain", change: (w) => w.advance(24 * 60 * 60_000), reason: /24 小时/ },
    { name: "different workspace", change: (w) => { w.put([{ kind: "workspace", workspaceId: "another" }]); }, reason: /目标或工作区已变/ },
    { name: "different target", detail: { resume: { ...POINT, input: { ...INPUT, to: "v0.18.2" } } }, reason: /输入已变/ },
    { name: "different mode", detail: { resume: { ...POINT, input: { ...INPUT, mode: "dry" } } }, reason: /模式或输入已变/ },
    { name: "different input", detail: { resume: { ...POINT, input: { ...INPUT, pollIntervalMs: 42 } } }, reason: /输入已变/ },
    { name: "timeout", detail: { outcome: "timeout" }, reason: /流程超时/ },
    { name: "no resume point", detail: { resume: null }, reason: /没有明确的续跑位置/ },
    { name: "no chain", start: async (w) => { await w.hear("跑一次"); return w.cli(); }, reason: /没有续跑授权/ },
    { name: "trial", start: async (w) => { await w.hear("试跑"); return w.cli("--trial"); }, reason: /这次是试跑/ },
    { name: "changed main chat", change: (w) => { w.put([{ kind: "chat", agentId: "new-chat" }]); }, reason: /只有这件事的主对话/ },
    { name: "ordinary retry", detail: { error: ERROR }, reason: /只用于需要人工处理/ },
  ];
  for (const { name, reason, start, change, detail, gate, releaseAction } of cases) await t.test(name, async () => {
    const w = setup();
    const run = await (start ? start(w) : w.start());
    assert.equal(run.ok, true, run.text);
    w.finish(run.runId, { error: BLOCKED, ...detail }, gate ? [gate] : [], releaseAction);
    await change?.(w);
    const result = await w.resolved();
    assert.equal(result.ok, false, result.text);
    assert.match(result.text, reason);
    assert.equal(w.launches().length, 1);
  });
});

test("only one concurrent resolution launches and a newer run supersedes a stale stop", async () => {
  const w = setup();
  const first = await w.start();
  w.finish(first.runId, { error: BLOCKED });
  const stopped = { state: "ended", outcome: "failed", flow: FLOW, error: BLOCKED, resume: { ...POINT, print: pointPrint(POINT) } };
  const replies = await Promise.all([w.resolved(), w.resolved()]);
  assert.equal(replies.filter((reply) => reply.ok).length, 1);
  assert.match(replies.find((reply) => !reply.ok)!.text, /已有更新的运行/);
  assert.match(checkChain(w.ctx(), w.state(), w.runs()[0], stopped, false, true).fail!, /已有更新的运行/);
  assert.equal(w.launches().length, 2);
});

test("a recent resume cannot extend the 24-hour window for resolutions", async () => {
  const w = setup();
  const first = await w.start();
  w.finish(first.runId);
  w.advance(23 * 60 * 60_000);
  const second = await w.manual();
  assert.equal(second.ok, true, second.text);
  w.finish(second.runId, { error: BLOCKED });
  w.advance(60 * 60_000);
  assert.match((await w.resolved()).text, /续跑授权已超过 24 小时/);
  assert.equal(w.launches().length, 2);
});
