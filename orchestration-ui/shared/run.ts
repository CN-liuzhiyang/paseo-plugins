// A run as orchestration/EVENTS.md (v1) describes it, folded from its event stream.
//
// Pure and runtime-neutral: the daemon folds a file to summarize it for the list, the app folds
// the same events for the detail view, and both must agree on what a run's state is. Unknown
// kinds and unknown fields are ignored, as the contract requires; a line that breaks a known
// kind's shape is kept as a problem rather than guessed at.

import { affairOf, cleanLabel, type Affair } from "./affair";
import { parseDuration, staleAfterMs as sharedStaleAfterMs } from "./liveness.mjs";

export type Outcome = "done" | "stopped" | "failed" | "timeout";
export const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * `running` and `lost` are both "no run.end": which one depends on how long the file has been
 * quiet (see staleAfterMs). `starting` is a file whose first line is not complete yet.
 */
export type RunStatus = Outcome | "running" | "lost" | "starting";

export interface ErrorInfo {
  name: string;
  message: string;
}

export interface Fence {
  mode: string | null;
  enforced: boolean;
  note: string;
}

export interface Cost {
  usd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  source?: string;
  incomplete?: boolean;
  scope?: string;
  agentTotal?: Cost;
}

export interface PhaseDecl {
  id: string;
  title: string;
}

export interface Flow {
  name: string;
  description: string;
  phases: PhaseDecl[];
  inputs: unknown;
  grants: string[];
}

export interface RunStart {
  flow: Flow;
  source: string | null;
  input: unknown;
  caller: string | null;
  cwd: string | null;
  host: string | null;
  /** The runtime's process and machine; absent in files written before they were added. */
  pid: number | null;
  hostname: string | null;
  /** What the run is for, as its caller said (shared/affair.ts); absent in files written before it was added. */
  affair: Affair | null;
  affairKey?: string | null;
  /** The run this one carries on (`orch.mjs resume`); null for a run that started on its own. */
  resumeOf: string | null;
}

/** A Paseo workspace the runtime put this run's agents and gate cards in (the `workspace` event). */
export interface RunWorkspace {
  workspaceId: string;
  cwd: string | null;
}

/** Why a run stopped: the flow said so, an answer never passed its check, or a step that cannot be taken back left no result. */
export type StopKind = "flow" | "check" | "unknown";

export interface ResumeHint {
  from: string | null;
  spends: string | null;
}

export interface RunEnd {
  at: string;
  outcome: Outcome;
  value: unknown;
  /** `kind` and `step` are absent in older files: null, and the reader falls back to the reason. */
  stop: { reason: string; phase: string | null; kind: StopKind | null; step: string | null; title?: string | null } | null;
  error: ErrorInfo | null;
  durationMs: number | null;
  cost: { totalUsd: number | null; agentCount: number | null; partial: string | null; unknown?: boolean; estimated?: boolean } | null;
  caveats: string[];
  /** Newer runtimes: the flow's own one-line result. */
  summary: string | null;
  resume: ResumeHint | null;
  resumeRecorded?: boolean;
}

export interface AskInfo {
  role: string | null;
  provider: string;
  thinking: string | null;
  effects: string | null;
  fence: Fence | null;
  prompt: string | null;
  schema: unknown;
  schemaFingerprint: string | null;
  timeout: string | null;
  /** Newer runtimes: which output field is the call's one line. */
  headline: string | null;
}

export interface GateInfo {
  brief: string | null;
  content: string | null;
  sha256: string | null;
  timeout: string | null;
  /** Where the carrier agent writes, the path the person sees on the card. */
  holdPath: string | null;
  provider: string | null;
  fence: Fence | null;
}

export interface CallEnd {
  at: string;
  ok: boolean;
  durationMs: number | null;
  output: unknown;
  error: ErrorInfo | null;
  agentId: string | null;
  cost: Cost | null;
  /** How many times the agent answered; 1 is right the first time. Absent in older files. */
  rounds: number;
}

export type CallType = "ask" | "do" | "gate" | "step";

/** A call another call points at: this run's, or an earlier one's. */
export interface CallRef {
  runId: string;
  /** Null when the record was not written by a call (a probe, a hand-made settle). */
  callId: string | null;
}

/** One place in an answer that was sent back to the agent. `at` is a JSON pointer; "" is the whole answer. */
export interface FixProblem {
  at: string;
  say: string;
}

/** One round of sending the problems of an answer back to the same agent (`call.fix`, then `call.fixed`). */
export interface Fix {
  round: number;
  at: string;
  problems: FixProblem[];
  prompt: string | null;
  schema: unknown;
  /** Null until the agent hands the round back. */
  fixed: { at: string; answer: unknown; ok: boolean; cost: Cost | null; durationMs: number | null } | null;
}

/** What `wake` says about telling someone the run is over. */
export interface Wake {
  to: string | null;
  via: "explicit" | "caller" | "steward" | null;
  ok: boolean | null;
  error: string | null;
  why: string | null;
  started: boolean;
}

export interface CallState {
  callId: string;
  /** `null` for a call.end whose call.start was never seen. */
  type: CallType | null;
  name: string;
  title: string;
  phase: string | null;
  /** Which entry into its phase this call belongs to, from 1; 0 outside a phase. */
  round: number;
  /** Index into run.visits of the phase visit that was open when the call began; null outside one. */
  visit: number | null;
  /** Position in the stream when this call was first seen, to order it against phase visits. */
  order: number;
  startedAt: string | null;
  ask: AskInfo | null;
  gate: GateInfo | null;
  end: CallEnd | null;
  /** From call.agent while the call runs, or from call.end. */
  agentId: string | null;
  /** From call.archive: what became of the archive the flow asked for once the call had handed in (ok: done; else the CLI's code, which the plugin that started the run takes over). */
  archive: { ok: boolean; code: string | null; message: string | null } | null;
  caveats: string[];
  /** The rounds of sending problems back to the agent, in order. */
  fixes: Fix[];
  /** `$.again` asked the same agent again, carrying on its conversation. */
  continues: CallRef | null;
  /** `$.again` asked a new agent to redo the answer of this call. */
  revises: CallRef | null;
  /** The result was taken from an earlier run, nothing was done this time. */
  reused: CallRef | null;
  /** `step` only: it cannot be taken back, so it is not done again on a guess. */
  once: boolean;
}

export interface PhaseState {
  id: string;
  title: string;
  /** False for a phase that events name but run.start did not declare. */
  declared: boolean;
  starts: number;
  ends: number;
  failedEnds: number;
  firstStartAt: string | null;
  lastStartAt: string | null;
  lastEndAt: string | null;
  callIds: string[];
}

/** One phase.start…phase.end: a phase entered n times has n visits. */
export interface PhaseVisit {
  phase: string;
  /** Which entry into the phase this is, from 1. */
  round: number;
  startedAt: string;
  endedAt: string | null;
  ok: boolean | null;
  callIds: string[];
  order: number;
}

export interface LogEntry {
  at: string;
  level: "info" | "warn" | "error";
  message: string;
}

export interface Caveat {
  callId: string | null;
  text: string;
}

export interface RunState {
  resume: ResumeHint | null;
  runId: string | null;
  start: RunStart | null;
  startedAt: string | null;
  lastEventAt: string | null;
  lastSeq: number | null;
  eventCount: number;
  phaseOrder: string[];
  phases: Map<string, PhaseState>;
  visits: PhaseVisit[];
  /** Per phase, the visits entered and not yet left, innermost last. */
  openVisits: Map<string, number[]>;
  callOrder: string[];
  calls: Map<string, CallState>;
  caveats: Caveat[];
  logs: LogEntry[];
  /** Workspaces the run works in, one per directory, in the order they were named. */
  workspaces: RunWorkspace[];
  /** Who was told the run is over, and whether it got there; written just before run.end. */
  wake: Wake | null;
  end: RunEnd | null;
  /** Lines that broke the contract. Shown to the reader, never fatal. */
  problems: string[];
  /** Kinds this reader does not know, with counts. Ignored by contract; counted for honesty. */
  unknownKinds: Record<string, number>;
}

const MAX_PROBLEMS = 50;

export function createRun(): RunState {
  return {
    resume: null,
    runId: null,
    start: null,
    startedAt: null,
    lastEventAt: null,
    lastSeq: null,
    eventCount: 0,
    phaseOrder: [],
    phases: new Map(),
    visits: [],
    openVisits: new Map(),
    callOrder: [],
    calls: new Map(),
    caveats: [],
    logs: [],
    workspaces: [],
    wake: null,
    end: null,
    problems: [],
    unknownKinds: {},
  };
}

// ---- tolerant field readers -------------------------------------------------------------

type Obj = Record<string, unknown>;

function isObj(value: unknown): value is Obj {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}
function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
function errorOf(value: unknown): ErrorInfo | null {
  if (!isObj(value)) return null;
  return { name: str(value.name) ?? "Error", message: str(value.message) ?? "" };
}
function stopKindOf(value: unknown): StopKind | null {
  return value === "flow" || value === "check" || value === "unknown" ? value : null;
}
function refOf(value: unknown): CallRef | null {
  if (!isObj(value) || str(value.runId) === null) return null;
  return { runId: value.runId as string, callId: str(value.callId) };
}
function costOf(value: unknown): Cost | null {
  if (!isObj(value)) return null;
  return { usd: num(value.usd), inputTokens: num(value.inputTokens), outputTokens: num(value.outputTokens),
    ...(typeof value.source === "string" ? { source: value.source } : {}),
    ...(typeof value.scope === "string" ? { scope: value.scope } : {}),
    ...(typeof value.incomplete === "boolean" ? { incomplete: value.incomplete } : {}),
    ...(isObj(value.agentTotal) ? { agentTotal: costOf(value.agentTotal)! } : {}),
  };
}
function fenceOf(value: unknown): Fence | null {
  if (!isObj(value)) return null;
  return { mode: str(value.mode), enforced: value.enforced === true, note: str(value.note) ?? "" };
}
function flowOf(value: unknown): Flow {
  const flow = isObj(value) ? value : {};
  const phases = Array.isArray(flow.phases)
    ? flow.phases.flatMap((phase): PhaseDecl[] => {
        if (!isObj(phase) || str(phase.id) === null) return [];
        return [{ id: phase.id as string, title: str(phase.title) ?? (phase.id as string) }];
      })
    : [];
  return {
    name: str(flow.name) ?? "(未命名 flow)",
    description: str(flow.description) ?? "",
    phases,
    inputs: flow.inputs ?? null,
    grants: Array.isArray(flow.grants) ? flow.grants.filter((grant): grant is string => typeof grant === "string") : [],
  };
}

// ---- folding ----------------------------------------------------------------------------

function problem(run: RunState, text: string): void {
  if (run.problems.length < MAX_PROBLEMS) run.problems.push(text);
  else if (run.problems.length === MAX_PROBLEMS) run.problems.push("……更多问题不再列出");
}

function phaseFor(run: RunState, id: string, at: string | null): PhaseState {
  let phase = run.phases.get(id);
  if (!phase) {
    phase = {
      id,
      title: id,
      declared: false,
      starts: 0,
      ends: 0,
      failedEnds: 0,
      firstStartAt: null,
      lastStartAt: null,
      lastEndAt: null,
      callIds: [],
    };
    run.phases.set(id, phase);
    run.phaseOrder.push(id);
    if (run.start) problem(run, `${at ?? "?"}：阶段「${id}」没有在 run.start.flow.phases 里声明`);
  }
  return phase;
}

function callFor(run: RunState, callId: string): CallState {
  let call = run.calls.get(callId);
  if (!call) {
    call = {
      callId,
      type: null,
      name: callId,
      title: callId,
      phase: null,
      round: 0,
      visit: null,
      order: run.eventCount,
      startedAt: null,
      ask: null,
      gate: null,
      end: null,
      agentId: null,
      archive: null,
      caveats: [],
      fixes: [],
      continues: null,
      revises: null,
      reused: null,
      once: false,
    };
    run.calls.set(callId, call);
    run.callOrder.push(callId);
  }
  return call;
}

const modelSources = new Map([
  ["list", "本次清单"],
  ["last", "上次解析"],
  ["lineage", "续跑记录"],
  ["legacy", "旧调用记录"],
]);

/** The event table can show the choice without folding it into run state. */
export function modelResolutionLine(raw: Record<string, unknown>): string | null {
  const tier = str(raw.tier);
  const provider = str(raw.provider);
  const source = modelSources.get(str(raw.source) ?? "");
  if (!tier || !provider || !source) return null;
  const thinking = str(raw.thinking);
  const host = str(raw.host);
  const previous = str(raw.previous);
  const heldBack = str(raw.heldBack);
  const origin = previous ? `（原 ${previous}）` : "";
  const skipped = heldBack ? ` · ${heldBack} 缺少 ${thinking}` : "";
  return `${tier}${thinking ? `（${thinking}）` : ""} → ${provider}${origin} · ${source}${host ? ` · ${host}` : ""}${skipped}`;
}

/** Fold one parsed line into the run. Anything not an object is a problem, not a crash. */
export function applyEvent(run: RunState, raw: unknown): void {
  if (!isObj(raw)) {
    problem(run, "有一行不是 JSON 对象");
    return;
  }
  const kind = str(raw.kind);
  const ts = str(raw.ts);
  const seq = num(raw.seq);
  if (kind === null || ts === null) {
    problem(run, `第 ${seq ?? "?"} 条事件缺少 kind 或 ts`);
    return;
  }
  if (raw.v !== 1) {
    // A newer version changed meanings; show it rather than silently mis-read it.
    problem(run, `第 ${seq ?? "?"} 条事件的契约版本是 ${JSON.stringify(raw.v)}，这里只认识 v1`);
  }
  if (seq !== null && run.lastSeq !== null && seq !== run.lastSeq + 1) {
    problem(run, `事件序号从 ${run.lastSeq} 跳到 ${seq}`);
  }
  if (seq !== null) run.lastSeq = seq;
  run.eventCount += 1;
  run.lastEventAt = ts;
  if (run.runId === null) run.runId = str(raw.runId);

  switch (kind) {
    case "run.start": {
      if (run.start) {
        problem(run, `第 ${seq ?? "?"} 条事件是第二个 run.start，已忽略`);
        return;
      }
      if (run.eventCount !== 1) problem(run, "run.start 不是第一条事件");
      const flow = flowOf(raw.flow);
      run.start = {
        flow,
        source: str(raw.source),
        input: raw.input ?? null,
        caller: str(raw.caller),
        cwd: str(raw.cwd),
        host: str(raw.host),
        pid: num(raw.pid),
        hostname: str(raw.hostname),
        affair: affairOf(raw.affair),
        affairKey: isObj(raw.affair) ? cleanLabel(raw.affair.key) : null,
        resumeOf: str(raw.resumeOf),
      };
      run.startedAt = ts;
      // Declared phases come first, in declared order, even the ones never entered.
      const seen = run.phaseOrder;
      run.phaseOrder = [];
      for (const decl of flow.phases) {
        const existing = run.phases.get(decl.id);
        if (existing) {
          existing.title = decl.title;
          existing.declared = true;
        } else {
          run.phases.set(decl.id, {
            id: decl.id,
            title: decl.title,
            declared: true,
            starts: 0,
            ends: 0,
            failedEnds: 0,
            firstStartAt: null,
            lastStartAt: null,
            lastEndAt: null,
            callIds: [],
          });
        }
        run.phaseOrder.push(decl.id);
      }
      for (const id of seen) if (!run.phaseOrder.includes(id)) run.phaseOrder.push(id);
      return;
    }
    case "phase.start":
    case "phase.end": {
      const id = str(raw.phase);
      if (id === null) {
        problem(run, `第 ${seq ?? "?"} 条 ${kind} 没有 phase`);
        return;
      }
      const phase = phaseFor(run, id, ts);
      const open = run.openVisits.get(id) ?? [];
      run.openVisits.set(id, open);
      if (kind === "phase.start") {
        phase.starts += 1;
        phase.firstStartAt ??= ts;
        phase.lastStartAt = ts;
        open.push(run.visits.length);
        run.visits.push({ phase: id, round: phase.starts, startedAt: ts, endedAt: null, ok: null, callIds: [], order: run.eventCount });
      } else {
        phase.ends += 1;
        phase.lastEndAt = ts;
        if (raw.ok === false) phase.failedEnds += 1;
        const visit = open.pop();
        if (visit === undefined) problem(run, `${ts}：阶段「${id}」没有开着就结束了`);
        else Object.assign(run.visits[visit]!, { endedAt: ts, ok: raw.ok === true });
      }
      return;
    }
    case "call.start": {
      const callId = str(raw.callId);
      if (callId === null) {
        problem(run, `第 ${seq ?? "?"} 条 call.start 没有 callId`);
        return;
      }
      if (run.calls.get(callId)?.startedAt) problem(run, `调用 ${callId} 开始了两次`);
      const call = callFor(run, callId);
      const type = str(raw.type);
      call.type = type === "ask" || type === "do" || type === "gate" || type === "step" ? type : null;
      if (call.type === null) problem(run, `调用 ${callId} 的类型「${type ?? ""}」不认识`);
      call.name = str(raw.name) ?? callId;
      call.title = str(raw.title) ?? call.name;
      call.startedAt = ts;
      call.continues = refOf(raw.continues);
      call.revises = refOf(raw.revises);
      call.reused = refOf(raw.reused);
      call.once = raw.once === true;
      const phaseId = str(raw.phase);
      call.phase = phaseId;
      if (phaseId !== null) {
        const phase = phaseFor(run, phaseId, ts);
        phase.callIds.push(callId);
        call.round = Math.max(phase.starts, 1);
        // The innermost visit of that phase still open; none when the phase was not entered.
        const visit = run.openVisits.get(phaseId)?.at(-1);
        if (visit !== undefined) {
          call.visit = visit;
          call.round = run.visits[visit]!.round;
          run.visits[visit]!.callIds.push(callId);
        }
      }
      if (call.type === "ask") {
        call.ask = {
          role: str(raw.role),
          provider: str(raw.provider) ?? "?",
          thinking: str(raw.thinking),
          effects: str(raw.effects),
          fence: fenceOf(raw.fence),
          prompt: str(raw.prompt),
          schema: raw.schema ?? null,
          schemaFingerprint: str(raw.schemaFingerprint),
          timeout: str(raw.timeout),
          headline: str(raw.headline),
        };
      } else if (call.type === "gate") {
        call.gate = {
          brief: str(raw.brief),
          content: str(raw.content),
          sha256: str(raw.sha256),
          timeout: str(raw.timeout),
          holdPath: str(raw.holdPath),
          provider: str(raw.provider),
          fence: fenceOf(raw.fence),
        };
      }
      return;
    }
    case "call.agent": {
      const callId = str(raw.callId);
      const agentId = str(raw.agentId);
      if (callId === null || agentId === null) {
        problem(run, `第 ${seq ?? "?"} 条 call.agent 缺少 callId 或 agentId`);
        return;
      }
      if (!run.calls.has(callId)) problem(run, `调用 ${callId} 没有 call.start 就有了 call.agent`);
      const call = callFor(run, callId);
      if (call.agentId !== null) problem(run, `调用 ${callId} 有不止一条 call.agent`);
      if (call.end) problem(run, `调用 ${callId} 的 call.agent 在 call.end 之后`);
      call.agentId = agentId;
      return;
    }
    case "call.end": {
      const callId = str(raw.callId);
      if (callId === null) {
        problem(run, `第 ${seq ?? "?"} 条 call.end 没有 callId`);
        return;
      }
      if (!run.calls.has(callId)) problem(run, `调用 ${callId} 没有 call.start 就结束了`);
      const call = callFor(run, callId);
      if (call.end) problem(run, `调用 ${callId} 结束了两次`);
      call.end = {
        at: ts,
        ok: raw.ok === true,
        durationMs: num(raw.durationMs),
        output: raw.output ?? null,
        error: errorOf(raw.error),
        agentId: str(raw.agentId),
        cost: costOf(raw.cost),
        rounds: Math.max(1, num(raw.rounds) ?? 1),
      };
      call.agentId ??= call.end.agentId;
      return;
    }
    case "call.fix": {
      const callId = str(raw.callId);
      const round = num(raw.round);
      if (callId === null || round === null || !run.calls.has(callId)) {
        problem(run, `第 ${seq ?? "?"} 条 call.fix 没有对得上的调用或轮次`);
        return;
      }
      const problems = Array.isArray(raw.problems)
        ? raw.problems.flatMap((item): FixProblem[] => (isObj(item) ? [{ at: str(item.at) ?? "", say: str(item.say) ?? "" }] : []))
        : [];
      callFor(run, callId).fixes.push({ round, at: ts, problems, prompt: str(raw.prompt), schema: raw.schema ?? null, fixed: null });
      return;
    }
    case "call.fixed": {
      const callId = str(raw.callId);
      const round = num(raw.round);
      const fix = callId === null ? undefined : run.calls.get(callId)?.fixes.find((item) => item.round === round);
      if (!fix) {
        problem(run, `第 ${seq ?? "?"} 条 call.fixed 没有对得上的 call.fix`);
        return;
      }
      fix.fixed = { at: ts, answer: raw.answer ?? null, ok: raw.ok === true, cost: costOf(raw.cost), durationMs: num(raw.durationMs) };
      return;
    }
    case "call.archive": {
      const callId = str(raw.callId);
      if (callId === null || !run.calls.has(callId)) {
        problem(run, `第 ${seq ?? "?"} 条 call.archive 没有对得上的调用`);
        return;
      }
      callFor(run, callId).archive = { ok: raw.ok === true, code: str(raw.code), message: str(raw.message) };
      return;
    }
    case "caveat": {
      const text = str(raw.text);
      if (text === null) return;
      const callId = str(raw.callId);
      run.caveats.push({ callId, text });
      if (callId !== null) callFor(run, callId).caveats.push(text);
      return;
    }
    case "log": {
      const level = str(raw.level);
      run.logs.push({
        at: ts,
        level: level === "warn" || level === "error" ? level : "info",
        message: str(raw.message) ?? "",
      });
      return;
    }
    case "model.resolved":
      if (modelResolutionLine(raw) === null) problem(run, `第 ${seq ?? "?"} 条 model.resolved 缺少档位、模型或有效来源`);
      return;
    case "workspace": {
      const workspaceId = str(raw.workspaceId);
      if (workspaceId === null) {
        problem(run, `第 ${seq ?? "?"} 条 workspace 没有 workspaceId`);
        return;
      }
      if (!run.workspaces.some((known) => known.workspaceId === workspaceId)) run.workspaces.push({ workspaceId, cwd: str(raw.cwd) });
      return;
    }
    case "wake": {
      const via = str(raw.via);
      run.wake = {
        to: str(raw.to),
        via: via === "explicit" || via === "caller" || via === "steward" ? via : null,
        ok: typeof raw.ok === "boolean" ? raw.ok : null,
        error: str(raw.error),
        why: str(raw.why),
        started: raw.started === true,
      };
      return;
    }
    case "resume":
      run.resume = raw.cleared === true ? null : { from: str(raw.from), spends: str(raw.spends) };
      return;
    case "run.end": {
      if (run.end) problem(run, "run.end 出现了两次，以后一次为准");
      const outcome = str(raw.outcome);
      const known: Outcome[] = ["done", "stopped", "failed", "timeout"];
      if (!known.includes(outcome as Outcome)) {
        problem(run, `run.end 的结局「${outcome ?? ""}」不认识，按失败显示`);
      }
      const stop = isObj(raw.stop)
        ? { reason: str(raw.stop.reason) ?? "", phase: str(raw.stop.phase), kind: stopKindOf(raw.stop.kind), step: str(raw.stop.step), title: str(raw.stop.title) }
        : null;
      const cost = isObj(raw.cost)
        ? { totalUsd: num(raw.cost.totalUsd), agentCount: num(raw.cost.agentCount), partial: str(raw.cost.partial), unknown: raw.cost.unknown === true, estimated: raw.cost.estimated === true }
        : null;
      run.end = {
        at: ts,
        outcome: known.includes(outcome as Outcome) ? (outcome as Outcome) : "failed",
        value: raw.value ?? null,
        stop,
        error: errorOf(raw.error),
        durationMs: num(raw.durationMs),
        cost,
        caveats: Array.isArray(raw.caveats) ? raw.caveats.filter((c): c is string => typeof c === "string") : [],
        summary: str(raw.summary),
        resume: isObj(raw.resume) ? { from: str(raw.resume.from), spends: str(raw.resume.spends) } : null,
        resumeRecorded: Object.hasOwn(raw, "resume"),
      };
      return;
    }
    default:
      run.unknownKinds[kind] = (run.unknownKinds[kind] ?? 0) + 1;
  }
}

export function foldEvents(events: readonly unknown[], run: RunState = createRun()): RunState {
  for (const event of events) applyEvent(run, event);
  return run;
}

// ---- derived views ----------------------------------------------------------------------

export function ms(iso: string | null): number | null {
  if (iso === null) return null;
  const value = Date.parse(iso);
  return Number.isNaN(value) ? null : value;
}

// The duration format, the grace on a call's timeout and the formula for how long a run that is alive may be quiet
// are the runtime's (liveness.mjs, copied here by `npm run sync:liveness` in orchestration/): one rule for every
// reader of the run files.
export { parseDuration, STALE_GRACE_MS } from "./liveness.mjs";

export function openCalls(run: RunState): CallState[] {
  return run.callOrder.map((id) => run.calls.get(id)!).filter((call) => call.startedAt !== null && call.end === null);
}

export function pendingGateCalls(run: RunState, status: RunStatus, now: number) {
  if (status !== "running" && status !== "starting") return [];
  return openCalls(run).filter((call) => {
    if (call.type !== "gate" || call.reused) return false;
    const started = ms(call.startedAt);
    const timeout = parseDuration(call.gate?.timeout ?? null);
    return started === null || timeout === null || now < started + timeout;
  });
}

/**
 * How long a run without run.end may stay quiet before it reads as lost (or, alive, as quiet for long). A run that is
 * waiting on a call is quiet for as long as that call may legitimately take, so an open call with a readable timeout
 * raises the bar to that timeout; otherwise the configured base applies.
 */
export function staleAfterMs(run: RunState, baseMs: number): number {
  return sharedStaleAfterMs({
    baseMs,
    lastEventAtMs: ms(run.lastEventAt),
    openCalls: openCalls(run).map((call) => ({ startedAtMs: ms(call.startedAt), timeoutMs: parseDuration(call.ask?.timeout ?? call.gate?.timeout ?? null) })),
  });
}

/**
 * Whether the run is alive, as the daemon found it. Only the daemon on the run's own machine can
 * look; `null` means nobody could, and the quiet-time threshold decides.
 *
 * `alive` is the claim's word (shared/liveness.mjs): the runtime touches `<runId>.claim` every 30
 * seconds, and a claim touched in the last two minutes is a run that is alive. The process id only
 * ever shows death: `gone` is whether the pid is missing on this machine (true: dead whatever the
 * claim says; false: it exists, which proves nothing, pids are reused; null: not asked). A file
 * written before claims existed has none, and `gone` is then all there is.
 */
export interface ProcessCheck {
  pid: number | null;
  alive: boolean;
  gone?: boolean | null;
}

/** The runtime's process is known to be gone (not merely a claim gone quiet). */
export function processGone(proc: ProcessCheck | null): boolean {
  return proc !== null && !proc.alive && proc.gone !== false;
}

export function runStatus(run: RunState, now: number, baseMs: number, proc: ProcessCheck | null = null): RunStatus {
  if (run.end) return run.end.outcome;
  if (!run.start) return "starting";
  // A claim gone quiet or a process that is gone will never write run.end; a claim kept up means running, however quiet.
  if (proc) return proc.alive ? "running" : "lost";
  const last = ms(run.lastEventAt);
  if (last === null) return "lost";
  return now - last > staleAfterMs(run, baseMs) ? "lost" : "running";
}

export type PhaseStatus =
  | "pending" // run still going, phase not entered yet
  | "skipped" // run over, phase never entered
  | "running"
  | "done"
  | "failed" // a phase.end with ok:false
  | "stopped" // run.end.stop.phase names it
  | "interrupted"; // entered, never left, and the run is over or lost

export function phaseStatus(run: RunState, phase: PhaseState, status: RunStatus): PhaseStatus {
  const over = status !== "running" && status !== "starting";
  if (run.end?.outcome === "stopped" && run.end.stop?.phase === phase.id) return "stopped";
  const entered = phase.starts > 0 || phase.callIds.length > 0;
  if (!entered) return over ? "skipped" : "pending";
  if (phase.failedEnds > 0) return "failed";
  const open = phase.starts > phase.ends || phase.callIds.some((id) => run.calls.get(id)?.end === null);
  if (open) return over ? "interrupted" : "running";
  return "done";
}

export type CallStatus = "running" | "ok" | "error" | "interrupted";

export function callStatus(call: CallState, status: RunStatus): CallStatus {
  if (call.end) return call.end.ok ? "ok" : "error";
  return status === "running" || status === "starting" ? "running" : "interrupted";
}

/** Gate verdict fields, read as loosely as the rest. */
export interface GateVerdict {
  outcome: string | null;
  approved: boolean | null;
  by: string | null;
  waitedMs: number | null;
  reason: string | null;
  askedAt: string | null;
  decidedAt: string | null;
  agentReport: unknown;
  agentStatusAtDecision: string | null;
  sha256: string | null;
}

export function gateVerdict(call: CallState): GateVerdict | null {
  const output = call.end?.output;
  if (!isObj(output)) return null;
  return {
    outcome: str(output.outcome),
    approved: typeof output.approved === "boolean" ? output.approved : null,
    by: str(output.by),
    waitedMs: num(output.waitedMs),
    reason: str(output.reason),
    askedAt: str(output.askedAt),
    decidedAt: str(output.decidedAt),
    agentReport: output.agentReport ?? null,
    agentStatusAtDecision: str(output.agentStatusAtDecision),
    sha256: str(output.sha256),
  };
}

export function providerFamily(provider: string | null | undefined): string | null {
  if (!provider) return null;
  return provider.split("/")[0] ?? null;
}

/** Historical Codex events with no price metadata used zero for uncounted cost. */
export function costUncounted(call: CallState): boolean {
  const cost = call.end?.cost?.agentTotal ?? call.end?.cost;
  return call.end !== null && call.reused === null && providerFamily(call.ask?.provider) === "codex" && (cost?.usd ?? 0) === 0 && !cost?.source && !cost?.scope;
}

/** What the calls ended so far cost; the only figure there is before run.end. */
export function costSoFar(run: RunState): { usd: number; uncounted: number; estimated?: boolean } {
  const agents = new Map<string, { usd: number; unknown: boolean; estimated: boolean }>();
  for (const call of run.calls.values()) {
    // An answer taken from an earlier run cost nothing this time, and is no missing figure either.
    if (!call.end || call.reused || (call.type !== "ask" && !call.agentId)) continue;
    const cost = call.end.cost;
    const key = call.agentId ?? call.callId;
    const previous = agents.get(key);
    const total = cost?.agentTotal;
    const current = total ?? cost;
    const unknown = current?.usd == null || current.incomplete === true || costUncounted(call);
    agents.set(key, {
      usd: (total ? 0 : previous?.usd ?? 0) + (current?.usd ?? 0),
      unknown: unknown || (!total && previous?.unknown === true),
      estimated: current?.source === "local-estimate" || (!total && previous?.estimated === true),
    });
  }
  const values = [...agents.values()];
  return {
    usd: values.reduce((n, c) => n + c.usd, 0), uncounted: values.filter((c) => c.unknown).length,
    ...(values.some((c) => c.estimated) ? { estimated: true } : {}),
  };
}

/** The same flags feed the list, timeline card and detail view. */
export function runCost(run: RunState): { usd: number | null; unknown: boolean; estimated: boolean; note: string | null } {
  if (run.end) {
    const cost = run.end.cost;
    return { usd: cost?.totalUsd ?? null, unknown: cost?.totalUsd == null || cost.unknown === true, estimated: cost?.estimated === true, note: cost?.partial || null };
  }
  const cost = costSoFar(run);
  return { usd: cost.usd, unknown: cost.uncounted > 0, estimated: cost.estimated === true,
    note: cost.uncounted > 0 ? `已结束调用的合计；${cost.uncounted} 个会话费用未知` : "已结束调用的合计" };
}

/** Some finished Codex call reported the 0 that means "not counted". */
export function hasUncountedCodex(run: RunState): boolean {
  for (const call of run.calls.values()) if (costUncounted(call)) return true;
  return false;
}

/** Deduplicated caveats: run.end's list once it exists, otherwise what has been reported. */
export function caveatsOf(run: RunState): string[] {
  if (run.end && run.end.caveats.length > 0) return run.end.caveats;
  return [...new Set(run.caveats.map((caveat) => caveat.text))];
}

export function phaseTitle(run: RunState, id: string | null): string | null {
  if (id === null) return null;
  return run.phases.get(id)?.title ?? id;
}
