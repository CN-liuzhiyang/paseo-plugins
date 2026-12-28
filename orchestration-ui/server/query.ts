import { createHash } from "node:crypto";
import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import { stageOf, stateWord, STOPPED_WINDOW_MS } from "../shared/bar";
import { fixingText } from "../shared/fixes";
import type { queryRunsRpc, RunFilters, RunMember, RunRecord } from "../shared/rpc";
import { problemLines } from "../shared/run-overview";
import type { IndexedRun, RunScan } from "./runs";

type Request = RpcInput<typeof queryRunsRpc>;
type Result = Omit<RpcOutput<typeof queryRunsRpc>, "logDir">;
type Status = NonNullable<RunFilters["status"]>;

const PAGE_SIZE = 30;
const RECENT = 20;
const SNAPSHOTS = 12;
const STATUSES: Status[] = ["waiting", "running", "done", "stopped", "failed", "timeout", "lost", "unreadable"];

export const emptyQuery = (state: Result["state"], detail: string, asOf: number): Result => ({
  state, detail, asOf, snapshot: null, next: null, total: 0, matchedRuns: 0, matchedChains: 0,
  chains: [], members: [], todo: [], active: [], recent: [], flowTotals: [], facets: { flows: [], affairs: [], statuses: [], days: [] },
});

export function searchWords(text: string): string[] {
  return [...new Set(text.toLowerCase().trim().split(/\s+/).map((word) => word.replace(/^#(?=\d)/, "")).filter(Boolean))];
}

const timestamp = (run: Pick<IndexedRun, "startedAt">) => Date.parse(run.startedAt ?? "") || 0;
const byStart = (a: IndexedRun, b: IndexedRun) => timestamp(b) - timestamp(a) || a.runId.localeCompare(b.runId);
const live = (run: IndexedRun) => run.status === "running" || run.status === "starting";
const filterStatus = (run: IndexedRun) => run.card?.gate ? "waiting" : run.status === "starting" ? "running" : run.status;
const affairValue = (run: IndexedRun) => run.affairKey ? `key:${run.affairKey}` : run.affairLabel ? `label:${run.affairLabel}` : "none";

function resultOf(run: IndexedRun): string {
  if (run.status === "unreadable") return run.problem ?? "读不了";
  if (run.card?.gate) return run.card.gate.title;
  if (live(run) || run.status === "lost") return run.activity ?? run.hero?.title ?? stateWord(run);
  const problem = run.stop?.reason || run.error?.message;
  if (problem) return problemLines(problem).lines.join("；");
  return run.summary || run.affairLabel || run.inputLabel || run.flowName || stateWord(run);
}

function listResult(run: IndexedRun): string {
  const text = resultOf(run);
  const short = text.replace(/(?:\s*·\s*)?https?:\/\/[^\s<>"'；，。！？、]+/gi, "").trim();
  return (short || text).replace(/\s+/g, " ").slice(0, 360);
}

function record(run: IndexedRun): RunRecord {
  const { runId, flowName, startedAt, lastEventAt, status, durationMs, host, affairLabel, inputLabel, problem } = run;
  return {
    runId, flowName, startedAt, lastEventAt, status, durationMs, host, affairLabel, inputLabel, problem,
    affairKey: run.affairKey ?? null, inputIds: run.inputIds ?? [], gate: run.card?.gate ?? null, remote: run.card?.remote ?? Boolean(host),
    result: listResult(run),
  };
}

function searchFields(run: IndexedRun) {
  return [run.flowName, run.runId, run.affairKey, run.affairLabel, run.inputLabel, run.inputTitle, run.summary,
    run.stop?.reason, run.error?.message, run.card?.gate?.title, ...(run.inputIds ?? [])]
    .filter((field): field is string => Boolean(field));
}

function excerpt(field: string, at: number, length: number) {
  const start = Math.max(0, at - 20);
  const end = Math.min(field.length, Math.max(start + 75, at + Math.min(100, length)));
  return `${start ? "…" : ""}${field.slice(start, end).replace(/\s+/g, " ")}${end < field.length ? "…" : ""}`;
}

function snippetFor(run: IndexedRun, words: string[]): string | null {
  const visible = [run.flowName, run.inputLabel, listResult(run).slice(0, 48)].join(" ").toLowerCase();
  const fields = searchFields(run);
  const portions = new Set<string>();
  for (const word of words) {
    if (visible.includes(word)) continue;
    const field = fields.find((value) => value.toLowerCase().includes(word));
    if (field) portions.add(excerpt(field, field.toLowerCase().indexOf(word), word.length));
  }
  return portions.size ? [...portions].join(" · ").slice(0, 360) : null;
}

interface Chain {
  key: string;
  complete: boolean;
  runs: Array<{ run: IndexedRun; ordinal: number }>;
}

// Follow each leaf's explicit predecessor links. The newest branch gets the shared predecessors.
// A second pass covers cycles, which have no leaf. Each file belongs to one chain at most.
function collectChains(runs: IndexedRun[]): Chain[] {
  const byId = new Map(runs.map((run) => [run.runId, run]));
  const parents = new Set(runs.flatMap((run) => run.resumeOf ? [run.resumeOf] : []));
  const assigned = new Map<string, { complete: boolean; ordinal: number }>();
  const chains: Chain[] = [];
  for (const start of [...runs.filter((run) => !parents.has(run.runId)), ...runs]) {
    if (assigned.has(start.runId)) continue;
    const path = new Map<string, IndexedRun>();
    let id: string | null = start.runId;
    while (id !== null && byId.has(id) && !assigned.has(id) && !path.has(id)) {
      const run: IndexedRun = byId.get(id)!;
      path.set(id, run);
      id = run.resumeOf;
    }
    const inherited = id === null ? undefined : assigned.get(id);
    const complete = id === null || inherited?.complete === true;
    const members = [...path.values()].reverse().map((run, index) => {
      const ordinal = (inherited?.ordinal ?? 0) + index + 1;
      assigned.set(run.runId, { complete, ordinal });
      return { run, ordinal };
    });
    members.sort((a, b) => byStart(a.run, b.run));
    chains.push({ key: start.runId, complete, runs: members });
  }
  return chains;
}

function dayFormatter(timeZone: string) {
  try {
    return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone });
  } catch {
    return new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", day: "2-digit", timeZone: "UTC" });
  }
}

function querySnapshot(scan: RunScan, chains: Chain[], request: Request, asOf: number, snapshot: string): Result {
  const words = searchWords(request.text ?? "");
  const { from, until, flow, affair, status } = request;
  const date = dayFormatter(request.timeZone ?? "UTC");
  const counts = {
    flows: new Map<string, { value: string; label: string; count: number }>(),
    affairs: new Map<string, { value: string; label: string; count: number }>(),
    statuses: new Map<string, { value: string; label: string; count: number }>(),
    days: new Map<string, { value: string; label: string; count: number }>(),
  };
  const increment = (facet: keyof typeof counts, value: string, hit: boolean, label = value) => {
    const options = counts[facet];
    const entry = options.get(value);
    if (entry) entry.count += Number(hit);
    else options.set(value, { value, label, count: Number(hit) });
  };
  for (const value of STATUSES) increment("statuses", value, false, value === "waiting" ? "等你批准" : stateWord({ status: value }));
  const matches = new Set<string>();
  const frequency = new Map<string, number>();
  const todo: RunRecord[] = [];
  const active: RunRecord[] = [];
  const modified = new Map(scan.files.map(({ runId, mtimeMs }) => [runId, mtimeMs]));
  const ordered = [...scan.runs].sort(byStart);
  for (const run of ordered) {
    if (run.card?.gate) todo.push(record(run));
    else if (live(run)) {
      const row = record(run);
      const fixing = run.card?.fixing;
      row.result = fixing ? `${fixing.title} · ${fixingText(fixing)}` : (run.card && stageOf(run.card)) || row.result;
      active.push(row);
    } else if (run.needsYou || run.status === "lost") {
      const last = Date.parse(run.lastEventAt ?? run.startedAt ?? "") || modified.get(run.runId) || 0;
      if (run.status !== "lost" || asOf - last <= STOPPED_WINDOW_MS) todo.push(record(run));
    }
    const start = timestamp(run);
    const flowHit = !flow || run.flowName === flow;
    const affairHit = !affair || affairValue(run) === affair;
    const runStatus = filterStatus(run);
    const statusHit = !status || runStatus === status;
    const dateHit = (from === undefined || (start && start >= from)) && (until === undefined || (start && start < until));
    const haystack = words.length ? searchFields(run).map((field) => field.toLowerCase()) : [];
    const textHit = words.every((word) => haystack.some((field) => field.includes(word)));
    if (run.flowName) {
      frequency.set(run.flowName, (frequency.get(run.flowName) ?? 0) + 1);
      increment("flows", run.flowName, Boolean(affairHit && statusHit && dateHit && textHit));
    }
    increment("affairs", affairValue(run), Boolean(flowHit && statusHit && dateHit && textHit), run.affairLabel ?? run.affairKey ?? "未关联事项");
    increment("statuses", runStatus, Boolean(flowHit && affairHit && dateHit && textHit));
    if (start) increment("days", date.format(start), flowHit && affairHit && statusHit && textHit);
    if (flowHit && affairHit && statusHit && dateHit && textHit) matches.add(run.runId);
  }
  todo.sort((a, b) => Number(Boolean(b.gate)) - Number(Boolean(a.gate)));

  const heads = chains.flatMap((chain) => {
    const matching = chain.runs.filter(({ run }) => matches.has(run.runId));
    return matching.length ? [{ chain, head: matching[0]!, matched: matching.length }] : [];
  }).sort((a, b) => byStart(a.head.run, b.head.run));
  const member = ({ run, ordinal }: Chain["runs"][number]): RunMember => ({
    run: record(run), ordinal, matched: matches.has(run.runId), snippet: matches.has(run.runId) ? snippetFor(run, words) : null,
  });
  const cursor = request.cursor ?? 0;
  const selected = request.chain ? chains.find((entry) => entry.key === request.chain) : null;
  const recent = chains.flatMap(({ runs }) => runs[0] && !live(runs[0].run) ? [runs[0].run] : [])
    .sort(byStart).slice(0, RECENT).reverse().map(record);
  return {
    state: "ok", detail: "", asOf, snapshot,
    total: scan.total, matchedRuns: matches.size, matchedChains: heads.length,
    next: cursor + PAGE_SIZE < heads.length ? cursor + PAGE_SIZE : null,
    chains: request.chain ? [] : heads.slice(cursor, cursor + PAGE_SIZE).map(({ chain, head, matched }) => ({
      key: chain.key, head: member(head), count: chain.runs.length, matched, complete: chain.complete, headIsLatest: chain.runs[0] === head,
      members: matched > 1 && (flow || affair || from !== undefined || until !== undefined) ? chain.runs.map(member) : undefined,
    })),
    members: selected?.runs.map(member) ?? [], todo, active, recent,
    flowTotals: [...frequency].map(([value, count]) => ({ value, label: value, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
    facets: {
      flows: [...counts.flows.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label)),
      affairs: [...counts.affairs.values()], statuses: [...counts.statuses.values()],
      days: [...counts.days.values()].sort((a, b) => b.value.localeCompare(a.value)),
    },
  };
}

export function createRunQuery(load: (runsDir: string, staleMs: number) => Promise<RunScan>, now = Date.now) {
  const snapshots = new Map<string, { runsDir: string; scan: RunScan; chains: Chain[]; asOf: number }>();
  return async (runsDir: string, staleMs: number, request: Request): Promise<Result> => {
    if (request.snapshot) {
      const saved = snapshots.get(request.snapshot);
      if (!saved || saved.runsDir !== runsDir) return emptyQuery("expired", "这份运行记录已过期，请刷新列表。", now());
      return querySnapshot(saved.scan, saved.chains, request, saved.asOf, request.snapshot);
    }
    const scan = await load(runsDir, staleMs);
    const asOf = now();
    if (scan.state !== "ok") return emptyQuery(scan.state, scan.detail, asOf);
    const signature = scan.runs.map((run) => [run.runId, run.status, run.card?.gate?.callId ?? null, run.problem]);
    const files = [...scan.files].sort((a, b) => a.runId.localeCompare(b.runId));
    const snapshot = createHash("sha256").update(JSON.stringify([runsDir, files, signature])).digest("hex");
    const chains = snapshots.get(snapshot)?.chains ?? collectChains([...scan.runs].sort(byStart));
    snapshots.delete(snapshot);
    snapshots.set(snapshot, { runsDir, scan, chains, asOf });
    if (snapshots.size > SNAPSHOTS) snapshots.delete(snapshots.keys().next().value!);
    return querySnapshot(scan, chains, request, asOf, snapshot);
  };
}
