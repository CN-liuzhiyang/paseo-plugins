import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { RpcOutput } from "@getpaseo/plugin";
import type { listRunsRpc, readRunRpc, RunAttempt, RunSummary } from "../shared/rpc";
import { cleanLabel } from "../shared/affair";
import { cardOf } from "../shared/card";
import { activity } from "../shared/format";
import { hero, inputLabel, inputTitle, phaseStrip } from "../shared/graph";
import {
  applyEvent,
  runCost,
  createRun,
  foldEvents,
  phaseTitle,
  runStatus,
  RUN_ID,
  type ProcessCheck,
  type RunState,
} from "../shared/run";
import { checkLiveness, localProbe, type Probe } from "./alive";
import { readFrom, readHeadLine, readTailLines, type Line } from "./lines";

// Reading <logDir>/runs. A run is folded in full -- the list has to know what it is doing, which
// calls are open to tell running from lost, and how far each phase got -- but incrementally: each
// listing reads only what was appended since the last one. A finished run is folded once and its
// summary cached until the file changes; a finished run too big for that is summarized from its
// first and last lines only.

type ListOutput = RpcOutput<typeof listRunsRpc>;
type ReadOutput = RpcOutput<typeof readRunRpc>;

const SUFFIX = ".jsonl";
/** Past this size an unfinished run is summarized from head and tail, like a finished one. */
const FOLD_LIMIT = 64 << 20;
/** Past this size a finished run is summarized from head and tail: no phase strip. */
const FINISHED_FOLD_LIMIT = 8 << 20;

interface Finished {
  size: number;
  mtimeMs: number;
  summary: IndexedRun;
}

export interface IndexedRun extends RunSummary {
  affairKey?: string | null;
  inputIds?: string[];
  inputTitle?: string | null;
  summary?: string | null;
}

export type RunScan = Omit<ListOutput, "logDir" | "staleMs" | "runs"> & {
  runs: IndexedRun[];
  files: Array<{ runId: string; size: number; mtimeMs: number }>;
};

interface Unfinished {
  offset: number;
  size: number;
  mtimeMs: number;
  run: RunState;
}

export interface RunIndexOptions {
  now?: () => number;
  probe?: Probe;
}

function parseLine(line: Line): { ok: true; value: unknown } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(line.text) };
  } catch (error) {
    return { ok: false, error: (error as Error).message };
  }
}

function describe(error: unknown): string {
  const code = (error as NodeJS.ErrnoException).code;
  return code ? `${code}：${(error as Error).message}` : String(error);
}

function inputIds(input: unknown): string[] {
  const scalars = input && typeof input === "object" && !Array.isArray(input) ? Object.values(input) : [input];
  const ids = new Set<string>();
  for (const value of scalars) {
    if (typeof value !== "string" && typeof value !== "number") continue;
    const text = String(value).trim();
    if (text.length > 512) continue;
    const tail = text.replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "";
    for (const part of tail.matchAll(/(?<![\p{L}\p{N}])#?(\d{1,32})(?![\p{L}\p{N}])/gu)) ids.add(part[1]!);
    if (ids.size >= 32) break;
  }
  return [...ids].slice(0, 32);
}

export function summarize(
  runId: string,
  run: RunState,
  size: number,
  now: number,
  staleMs: number,
  proc: ProcessCheck | null = null,
  { whole = true }: { whole?: boolean } = {},
): IndexedRun {
  const status = runStatus(run, now, staleMs, proc);
  const top = run.start ? hero(run, status, now, { proc, staleMs }) : null;
  const end = run.end;
  const cost = runCost(run);
  let costUsd: number | null = null;
  let costNote: string | null = null;
  if (end) {
    costUsd = cost.usd;
    costNote = cost.note;
  } else if (run.start) {
    costUsd = cost.usd;
    costNote = cost.note;
  }
  return {
    runId,
    flowName: run.start?.flow.name ?? null,
    description: run.start?.flow.description ?? null,
    startedAt: run.startedAt,
    lastEventAt: run.lastEventAt,
    status,
    durationMs: end?.durationMs ?? null,
    costUsd,
    costNote,
    costEstimated: cost.estimated,
    costUnknown: cost.unknown,
    caller: run.start?.caller ?? null,
    host: run.start?.host ?? null,
    affairLabel: run.start?.affair?.label ?? null,
    affairKey: run.start?.affairKey ?? null,
    affairLink: run.start?.affair?.link ?? null,
    workspaceIds: run.workspaces.map((workspace) => workspace.workspaceId),
    resumeOf: run.start?.resumeOf ?? null,
    card: cardOf(runId, run, status, now, { proc }),
    activity: activity(run, status, now, { proc, staleMs }),
    stop: end?.stop ? { ...end.stop, phaseTitle: phaseTitle(run, end.stop.phase) } : null,
    error: end?.error ?? null,
    problem: null,
    process: run.end ? null : proc,
    sizeBytes: size,
    inputLabel: inputLabel(run.start),
    inputIds: inputIds(run.start?.input),
    inputTitle: cleanLabel(inputTitle(run.start?.input), 512),
    summary: end?.summary ?? null,
    hero: top ? { tone: top.tone, title: top.title } : null,
    needsYou: end?.stop?.kind === "unknown" || (top?.needsYou ?? false),
    strip: whole && run.start ? phaseStrip(run, status) : null,
  };
}

function unreadable(runId: string, size: number, problem: string): RunSummary {
  return {
    runId,
    flowName: null,
    description: null,
    startedAt: null,
    lastEventAt: null,
    status: "unreadable",
    durationMs: null,
    costUsd: null,
    costNote: null,
    caller: null,
    host: null,
    affairLabel: null,
    affairLink: null,
    workspaceIds: [],
    resumeOf: null,
    card: null,
    activity: null,
    stop: null,
    error: null,
    problem,
    process: null,
    sizeBytes: size,
    inputLabel: null,
    hero: null,
    needsYou: false,
    strip: null,
  };
}

/**
 * Where run.start says the run's process lives; null when the first line is not a run.start yet.
 * Callers look before reading the events: a process found gone has already written everything it
 * ever will, so a run.end it wrote just before exiting is in the read that follows.
 */
async function processOf(file: string, probe: Probe, now: number): Promise<ProcessCheck | null> {
  const head = await readHeadLine(file);
  if (head === null) return null;
  const start = parseLine({ offset: 0, text: head });
  if (!start.ok) return null;
  return checkLiveness(file, foldEvents([start.value]).start, probe, now);
}

export function createRunIndex({ now = Date.now, probe = localProbe }: RunIndexOptions = {}) {
  const finished = new Map<string, Finished>();
  const lightFinished = new Map<string, Finished>();
  const unfinished = new Map<string, Unfinished>();
  const folding = new Map<string, Promise<RunState>>();

  /** head + tail. Null when the tail holds no run.end, i.e. the run has not finished. */
  async function fromEnds(file: string, runId: string, size: number, mtimeMs: number, light: boolean): Promise<IndexedRun | null> {
    const head = await readHeadLine(file);
    if (head === null) return null;
    const start = parseLine({ offset: 0, text: head });
    if (!start.ok) return unreadable(runId, size, `第一行不是 JSON：${start.error}`);
    const kind = (start.value as { kind?: unknown } | null)?.kind;
    if (kind !== "run.start") return unreadable(runId, size, `第一行不是 run.start（是 ${JSON.stringify(kind)}）`);
    const tail = await readTailLines(file, light ? 8 << 10 : undefined);
    let end: unknown = null;
    for (const line of tail) {
      const parsed = parseLine(line);
      if (parsed.ok && (parsed.value as { kind?: unknown } | null)?.kind === "run.end") end = parsed.value;
    }
    if (end === null) return null;
    if (light || size > FINISHED_FOLD_LIMIT) return summarize(runId, foldEvents([start.value, end]), size, now(), 0, null, { whole: false });
    return summarize(runId, await fold(file, size, mtimeMs), size, now(), 0);
  }

  async function fold(file: string, size: number, mtimeMs: number): Promise<RunState> {
    const next = (folding.get(file) ?? Promise.resolve()).catch(() => {}).then(async () => {
      let entry = unfinished.get(file);
      if (!entry || entry.size > size || (entry.size === size && entry.mtimeMs !== mtimeMs)) {
        entry = { offset: 0, size, mtimeMs, run: createRun() };
      }
      while (entry.offset < size) {
        const chunk = await readFrom(file, entry.offset, 4 << 20);
        if (chunk.reset) entry.run = createRun();
        for (const line of chunk.lines) {
          const parsed = parseLine(line);
          if (parsed.ok) applyEvent(entry.run, parsed.value);
          else entry.run.problems.push(`字节 ${line.offset} 处的一行不是 JSON`);
        }
        entry.offset = chunk.nextOffset;
        if (!chunk.more) break;
      }
      unfinished.set(file, { ...entry, size, mtimeMs });
      return entry.run;
    });
    folding.set(file, next);
    try {
      return await next;
    } finally {
      if (folding.get(file) === next) folding.delete(file);
    }
  }

  async function summaryOf(file: string, runId: string, size: number, mtimeMs: number, staleMs: number, light = false): Promise<IndexedRun> {
    const cache = light ? lightFinished : finished;
    const cached = (light ? finished.get(file) : undefined) ?? cache.get(file);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs) return cached.summary;
    if (size === 0) {
      const quiet = now() - mtimeMs > staleMs;
      return {
        ...unreadable(runId, 0, ""),
        status: quiet ? "lost" : "starting",
        problem: null,
        activity: quiet ? "文件是空的，一直没有写入第一条事件" : "文件已创建，第一条事件还没写完",
      };
    }
    const ended = await fromEnds(file, runId, size, mtimeMs, light);
    if (ended) {
      cache.set(file, { size, mtimeMs, summary: ended });
      unfinished.delete(file);
      return ended;
    }
    const proc = await processOf(file, probe, now());
    if (size > FOLD_LIMIT) {
      // Too big to fold for a list row: say what the ends say and leave the detail to the view.
      const head = await readHeadLine(file);
      const tail = await readTailLines(file);
      const events = [head, tail.at(-1)?.text].flatMap((text) => {
        if (text == null) return [];
        const parsed = parseLine({ offset: 0, text });
        return parsed.ok ? [parsed.value] : [];
      });
      const run = foldEvents(events);
      return summarize(runId, run, size, now(), staleMs, proc, { whole: false });
    }
    const run = await fold(file, size, mtimeMs);
    if (!run.start && run.eventCount > 0) return unreadable(runId, size, "第一条事件不是 run.start");
    return summarize(runId, run, size, now(), staleMs, run.end ? null : proc);
  }

  async function scan(runsDir: string, limit: number, staleMs: number, light: boolean): Promise<RunScan> {
    let names: string[];
    try {
      names = (await readdir(runsDir)).filter((name) => name.endsWith(SUFFIX));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") {
        return { state: "missing", detail: `目录不存在：${runsDir}`, runs: [], files: [], total: 0 };
      }
      return { state: "unreadable", detail: `读不了目录 ${runsDir}（${describe(error)}）`, runs: [], files: [], total: 0 };
    }
    const files = (
      await Promise.all(
        names.map(async (name) => {
          const file = path.join(runsDir, name);
          try {
            const info = await stat(file);
            return info.isFile() ? [{ name, file, size: info.size, mtimeMs: info.mtimeMs, problem: null }] : [];
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
            return [{ name, file, size: 0, mtimeMs: 0, problem: describe(error) }];
          }
        }),
      )
    ).flat();
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const shown = files.slice(0, limit);
    const runs: IndexedRun[] = [];
    for (let offset = 0; offset < shown.length; offset += 24) {
      const batch = await Promise.all(shown.slice(offset, offset + 24).map(async ({ name, file, size, mtimeMs, problem }) => {
        const runId = name.slice(0, -SUFFIX.length);
        if (problem) return unreadable(runId, size, problem);
        try {
          return await summaryOf(file, runId, size, mtimeMs, staleMs, light);
        } catch (error) {
          return unreadable(runId, size, `读不了：${describe(error)}`);
        }
      }));
      runs.push(...batch);
    }
    // Keep the full-list and directory caches independent. A bar poll must not evict the rest of the directory.
    const kept = new Set((light ? files : shown).map(({ file }) => file));
    for (const key of (light ? lightFinished : finished).keys()) if (!kept.has(key)) (light ? lightFinished : finished).delete(key);
    if (light) for (const key of unfinished.keys()) if (!kept.has(key)) unfinished.delete(key);
    // Newest start first; a run whose start is unknown sorts by when its file last changed.
    const startOf = (summary: RunSummary, index: number) =>
      Date.parse(summary.startedAt ?? "") || shown[index]!.mtimeMs;
    const order = runs.map((summary, index) => ({ summary, key: startOf(summary, index) }));
    order.sort((a, b) => b.key - a.key || a.summary.runId.localeCompare(b.summary.runId));
    return {
      state: "ok", detail: "", runs: order.map(({ summary }) => summary), total: files.length,
      files: shown.map(({ name, size, mtimeMs }) => ({ runId: name.slice(0, -SUFFIX.length), size, mtimeMs })),
    };
  }

  async function history(runsDir: string, runId: string, staleMs: number) {
    const prior: RunAttempt[] = [];
    const seen = new Set<string>();
    let next: string | null = runId;
    // Read predecessors by ID, including runs older than the recent-runs list.
    while (next && RUN_ID.test(next) && !seen.has(next) && seen.size < 100) {
      seen.add(next);
      const file = path.join(runsDir, next + SUFFIX);
      try {
        const { size, mtimeMs } = await stat(file);
        const run = await summaryOf(file, next, size, mtimeMs, staleMs);
        if (!run.card) break;
        if (next !== runId) {
          const partial = run.durationMs === null || Boolean(run.costUnknown || run.costNote);
          prior.push({
            runId: next,
            startedAt: run.startedAt,
            endedAt: run.card.endedAt,
            status: run.status,
            reason: run.stop?.reason ?? run.error?.message ?? run.hero?.title ?? null,
            usd: partial && run.costUsd === 0 ? null : run.costUsd,
            partial,
            estimated: Boolean(run.costEstimated),
          });
        }
        next = run.resumeOf;
      } catch {
        break;
      }
    }
    return { prior: prior.reverse(), complete: next === null };
  }

  return {
    async list(runsDir: string, limit: number, staleMs: number) {
      const { files: _files, ...result } = await scan(runsDir, limit, staleMs, false);
      return result;
    },
    all: (runsDir: string, staleMs: number) => scan(runsDir, Infinity, staleMs, true),
    history,
  };
}

/** One increment of one run's events, from a byte offset; with `check`, also whether its process lives. */
export async function readRun(
  runsDir: string,
  runId: string,
  offset: number,
  { check = false, probe = localProbe, now = Date.now }: { check?: boolean; probe?: Probe; now?: () => number } = {},
): Promise<Omit<ReadOutput, "staleMs">> {
  const file = path.join(runsDir, `${runId}${SUFFIX}`);
  const empty = { events: [], badLines: [], nextOffset: offset, size: 0, reset: false, more: false, process: null };
  try {
    const process = check ? await processOf(file, probe, now()) : null;
    const chunk = await readFrom(file, offset);
    const events: unknown[] = [];
    const badLines: Array<{ offset: number; error: string }> = [];
    for (const line of chunk.lines) {
      const parsed = parseLine(line);
      if (parsed.ok) events.push(parsed.value);
      else badLines.push({ offset: line.offset, error: parsed.error });
    }
    const { nextOffset, size, reset, more } = chunk;
    return { state: "ok", detail: "", events, badLines, nextOffset, size, reset, more, process };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { state: "missing", detail: `找不到 ${file}`, ...empty };
    return { state: "unreadable", detail: `读不了 ${file}（${describe(error)}）`, ...empty };
  }
}
