import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { createChats, type ChatPaseo } from "../server/chat";
import { chainStop, inputPrint } from "../server/lib/flow-chain.mjs";
import { eventsOf } from "../server/lib/events.mjs";
import { eventsFile } from "../server/lib/flows.mjs";
import { linkContext } from "../server/lib/links.mjs";
import { append, fold, read } from "../server/lib/log.mjs";
import * as ops from "../server/lib/ops.mjs";
import { pointPrint } from "../../orchestration/runtime/resume-point.mjs";
import { world } from "./kit";

const ID = "sync-test";
const FLOW = "paseo-sync";
const CHAT = "main-chat";
const INPUT = { to: "v0.18.1", mode: "live" };
const POINT = { flow: FLOW, input: INPUT, from: "核对 CI", spends: "maybe" };
const ERROR = { name: "FlowRetryable:ci:Error", message: "network unavailable" };

type Run = {
  runId: string;
  failed: string;
  said: number | null;
  chainAuth?: { said: number; inputPrint: string };
  authorizedByRoot?: string;
  autoResume?: string;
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
  const finish = (runId: string, details: Record<string, unknown> = {}, gates: string[] = []) => {
    const file = eventsFile(logs, runId);
    const current = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const ts = new Date().toISOString();
    const changes = gates.flatMap((outcome, i) => {
      const start = { kind: "call.start", type: "gate", callId: `gate-${i}`, title: "发布前确认" };
      return outcome === "waiting" ? [start] : [start, { kind: "call.end", callId: `gate-${i}`, ok: true, output: { outcome } }];
    });
    const end = { kind: "run.end", outcome: "failed", error: ERROR, cost: { totalUsd: 0.1 }, resume: POINT, ...details };
    const all = [...current, ...[...changes, end].map((ev, i) => ({ v: 1, seq: current.length + i, runId, ts, ...ev }))];
    writeFileSync(file, all.map((ev) => JSON.stringify(ev)).join("\n") + "\n");
  };
  const runs = () => (state().flows as Run[]).filter((f) => !f.failed);
  const launches = () => readFileSync(launchFile, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  const scan = (instance = w.ctx) => ops.flowSync(instance, ID);
  const manual = () => ops.flow(main(), ID, FLOW, { resume: true, chain: true });
  const failNextLaunch = () => writeFileSync(refuseFile, "refuse");
  return { ...w, state, put, lines, cli, start, hear, finish, runs, launches, scan, manual, failNextLaunch, main, ctx };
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
