import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";
import { runCardSchema } from "./card";
import { summaryResponse } from "./result-summary";
import { RUN_ID } from "./run";

// What the surface asks the daemon side. The daemon only reads files; the app folds events
// with shared/run.ts, the same code that summarizes a run for the list.

const logDir = z.object({
  /** The directory runs are read from: <logDir>/runs. */
  runsDir: z.string(),
  logDir: z.string(),
  /** Which rule chose it, in resolution order. */
  source: z.enum(["settings", "env", "config", "default"]),
  /** The config file consulted, when one was. */
  configFile: z.string().nullable(),
});
export type LogDirInfo = z.output<typeof logDir>;

const error = z.object({ name: z.string(), message: z.string() }).nullable();

/** The daemon's look at an unfinished run's process; null when it could not look (see server/alive.ts). */
const processCheck = z.object({ pid: z.number().nullable(), alive: z.boolean(), gone: z.boolean().nullable().optional() }).nullable();

export const runSummary = z.object({
  runId: z.string(),
  flowName: z.string().nullable(),
  description: z.string().nullable(),
  startedAt: z.string().nullable(),
  lastEventAt: z.string().nullable(),
  status: z.enum(["done", "stopped", "failed", "timeout", "running", "lost", "starting", "unreadable"]),
  /** run.end.durationMs; for a run without one the app counts from startedAt. */
  durationMs: z.number().nullable(),
  costUsd: z.number().nullable(),
  costEstimated: z.boolean().optional(),
  costUnknown: z.boolean().optional(),
  /** run.end.cost.partial, or why the figure is a lower bound. */
  costNote: z.string().nullable(),
  caller: z.string().nullable(),
  host: z.string().nullable(),
  /** run.start.affair's label: what the run is for, as its caller said. The detail view has the rest. */
  affairLabel: z.string().nullable(),
  /** Where the affair's own page is, when it names one inside Paseo; the outside address stays in the file. */
  affairLink: z.object({ plugin: z.string(), screen: z.string(), params: z.record(z.string(), z.string()) }).nullable(),
  /** The Paseo workspaces the runtime put the run's agents and gate cards in (the `workspace` events). */
  workspaceIds: z.array(z.string()),
  /** The run this one carries on, when it was started with `orch.mjs resume`. */
  resumeOf: z.string().nullable(),
  /** The one-line card, worked out the same way as the one in the conversation; the flow bar draws its rows from it. */
  card: runCardSchema.nullable(),
  /** For a run without run.end: what it is doing, or was doing when it went quiet. */
  activity: z.string().nullable(),
  stop: z.object({ reason: z.string(), phase: z.string().nullable(), phaseTitle: z.string().nullable() }).nullable(),
  error,
  /** Why the file could not be summarized. */
  problem: z.string().nullable(),
  process: processCheck,
  sizeBytes: z.number(),
  /** The input value that tells this run from the others (shared/graph.ts inputLabel). */
  inputLabel: z.string().nullable(),
  /** The detail view's one sentence (shared/graph.ts hero), for the row. */
  hero: z.object({ tone: z.enum(["neutral", "accent", "success", "warning", "danger"]), title: z.string() }).nullable(),
  /** A person has to act: a gate is waiting, or the run is lost. */
  needsYou: z.boolean(),
  /** One segment per declared phase; null when the file was too big to fold for a row. */
  strip: z
    .array(
      z.object({
        title: z.string(),
        state: z.enum(["done", "running", "waiting", "failed", "stopped", "interrupted", "pending", "skipped"]),
      }),
    )
    .nullable(),
});
export type RunSummary = z.output<typeof runSummary>;

export const listRunsRpc = defineRpc({
  name: "orchestration-ui.runs.list",
  input: z.object({ limit: z.number().int().min(1).max(1000).default(200) }),
  output: z.object({
    /** ok; missing: runs/ does not exist; unreadable: it exists and cannot be listed; config: logDir cannot be resolved. */
    state: z.enum(["ok", "missing", "unreadable", "config"]),
    detail: z.string(),
    logDir: logDir.nullable(),
    runs: z.array(runSummary),
    /** How many run files there are, of which `runs` are the newest `limit`. */
    total: z.number(),
    staleMs: z.number(),
  }),
});

/** Number of recent runs requested by the workspace panels. */
export const RUN_LIST_LIMIT = 200;

export const runFilters = z.object({
  text: z.string().max(300).default(""),
  flow: z.string().max(300).optional(),
  affair: z.string().max(300).optional(),
  status: runSummary.shape.status.or(z.literal("waiting")).optional(),
  from: z.number().optional(),
  until: z.number().optional(),
  // The offset depends on the event date as well as the viewer's time zone.
  timeZone: z.string().max(100).default("UTC"),
});
export type RunFilters = z.output<typeof runFilters>;

const runRecord = runSummary.pick({
  runId: true, flowName: true, startedAt: true, lastEventAt: true, status: true, durationMs: true,
  host: true, affairLabel: true, inputLabel: true, problem: true,
}).extend({
  gate: runCardSchema.shape.gate,
  remote: z.boolean(),
  affairKey: z.string().nullable(),
  inputIds: z.array(z.string()),
  result: z.string(),
});
export type RunRecord = z.output<typeof runRecord>;

const member = z.object({ run: runRecord, ordinal: z.number(), matched: z.boolean(), snippet: z.string().nullable() });
const runChain = z.object({
  key: z.string(), head: member, count: z.number(), matched: z.number(), complete: z.boolean(), headIsLatest: z.boolean(), members: z.array(member).optional(),
});
export type RunMember = z.output<typeof member>;
export type RunChain = z.output<typeof runChain>;
const frequency = z.array(z.object({ value: z.string(), label: z.string(), count: z.number() }));

export const queryRunsRpc = defineRpc({
  name: "orchestration-ui.runs.query",
  input: runFilters.extend({
    snapshot: z.string().max(100).optional(),
    cursor: z.number().int().nonnegative().optional(),
    chain: z.string().max(300).optional(),
  }),
  output: z.object({
    state: z.enum(["ok", "missing", "unreadable", "config", "expired"]),
    detail: z.string(),
    logDir: logDir.nullable(),
    asOf: z.number(),
    snapshot: z.string().nullable(),
    next: z.number().nullable(),
    total: z.number(),
    flowTotals: frequency,
    matchedRuns: z.number(),
    matchedChains: z.number(),
    chains: z.array(runChain),
    members: z.array(member),
    todo: z.array(runRecord),
    active: z.array(runRecord),
    recent: z.array(runRecord),
    facets: z.object({ flows: frequency, affairs: frequency, statuses: frequency, days: frequency }),
  }),
});

const flowInput = z.object({
  name: z.string(),
  /** The command-line flag the runtime takes it as (`--item-no`). */
  flag: z.string(),
  kind: z.enum(["text", "choice", "count", "flag", "list", "group"]),
  description: z.string(),
  choices: z.array(z.string()).optional(),
});
export type FlowInput = z.output<typeof flowInput>;

/** One flow: what it is (from the runtime's `list`) and how its runs have gone (from the run files). */
export const flowRow = z.object({
  name: z.string(),
  description: z.string(),
  /** shipped: in the runtime's own flows/; config: in a flowsDirs directory; seen: not in the list, but a run file says it ran. */
  origin: z.enum(["shipped", "config", "seen"]),
  file: z.string().nullable(),
  phases: z.array(z.object({ id: z.string(), title: z.string() })),
  inputs: z.array(flowInput),
  grants: z.array(z.string()),
  /** What `orch check` would refuse or warn about in the source. */
  problems: z.array(z.string()),
  /** The file is in a flows directory but cannot be used as a flow; this is why. */
  error: z.string().nullable(),
  /** All recorded runs of this flow. */
  runCount: z.number(),
  /** Its newest run, by start time. */
  latest: runSummary.nullable(),
});
export type FlowRow = z.output<typeof flowRow>;

export const listFlowsRpc = defineRpc({
  name: "orchestration-ui.flows.list",
  input: z.object({}),
  output: z.object({
    /**
     * ok: the runtime listed the flows. fallback: it could not be asked (`detail` says why), so these are the flows
     * a run file says ran -- a flow nobody has run yet is not among them.
     */
    state: z.enum(["ok", "fallback"]),
    detail: z.string(),
    /** The orch.mjs the list came from (the setting), for the command that starts a flow; null when there is none. */
    orchPath: z.string().nullable(),
    flows: z.array(flowRow),
    runStatsIssue: z.string().optional(),
  }),
});

export { RUN_ID } from "./run";

export const resultSummaryRpc = defineRpc({
  name: "orchestration-ui.runs.summary",
  input: z.object({ runId: z.string().regex(RUN_ID) }),
  output: summaryResponse,
});

const attemptSchema = z.object({
  runId: z.string(),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  status: runSummary.shape.status,
  reason: z.string().nullable(),
  usd: z.number().nullable(),
  partial: z.boolean(),
  estimated: z.boolean(),
});

export type RunAttempt = z.output<typeof attemptSchema>;

export const runHistoryRpc = defineRpc({
  name: "orchestration-ui.runs.history",
  input: z.object({ runId: z.string().regex(RUN_ID) }),
  output: z.object({ prior: z.array(attemptSchema), complete: z.boolean() }),
});

export const approvalConversationRpc = defineRpc({
  name: "orchestration-ui.runs.approval",
  input: z.object({ runId: z.string().regex(RUN_ID), callId: z.string().min(1) }),
  output: z.object({ agentId: z.string().nullable() }),
});

export const readRunRpc = defineRpc({
  name: "orchestration-ui.runs.read",
  input: z.object({
    runId: z.string().regex(RUN_ID),
    offset: z.number().int().min(0),
    /** Also check whether the run's process is still there; the reader asks until it has run.end. */
    probe: z.boolean().default(false),
  }),
  output: z.object({
    state: z.enum(["ok", "missing", "unreadable", "config"]),
    detail: z.string(),
    /** Parsed complete lines from `offset` on, in order. A final line without "\n" is left for later. */
    events: z.array(z.unknown()),
    /** Complete lines that are not JSON, by byte offset. */
    badLines: z.array(z.object({ offset: z.number(), error: z.string() })),
    /** Where the next read starts. */
    nextOffset: z.number(),
    size: z.number(),
    /** The file is shorter than `offset`: it was replaced, so the reader starts over from 0. */
    reset: z.boolean(),
    /** More complete lines are waiting; read again at once. */
    more: z.boolean(),
    staleMs: z.number(),
    process: processCheck,
  }),
});

/** Whether cards go into the conversations that start runs, and if not, why. */
const cardsState = z.object({
  /** on: the feed runs; off: turned off in settings; unavailable: this Paseo cannot append to timelines. */
  state: z.enum(["on", "off", "unavailable"]),
  detail: z.string(),
});
export type CardsState = z.output<typeof cardsState>;

export const statusRpc = defineRpc({
  name: "orchestration-ui.status",
  input: z.object({}),
  output: z.object({ logDir: logDir.nullable(), detail: z.string(), cards: cardsState }),
});

export const readCardRpc = defineRpc({
  name: "orchestration-ui.runs.card",
  input: z.object({ runId: z.string().regex(RUN_ID) }),
  output: z.object({
    state: z.enum(["ok", "missing", "unreadable", "config"]),
    detail: z.string(),
    card: runCardSchema.nullable(),
  }),
});
