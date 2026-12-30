import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runIdProblem } from "./claim.mjs";
import { logDir as configuredLogDir } from "./config.mjs";
import { eventsFile, readEvents } from "./events.mjs";
import { isFlow } from "./flow.mjs";
import { resolveFlowFile } from "./resolve.mjs";

async function flowSummary(events) {
  const start = events[0];
  try {
    const file = resolveFlowFile(start.flow?.name);
    if (typeof start.source === "string" && realpathSync.native(start.source) !== realpathSync.native(file)) return null;
    const flow = await import(pathToFileURL(file).href);
    if (!isFlow(flow.default) || flow.default.name !== start.flow.name || typeof flow.summarizeRun !== "function") return null;
    const summary = await flow.summarizeRun(events);
    if (!summary || typeof summary !== "object" || Array.isArray(summary)) return null;
    return JSON.parse(JSON.stringify(summary));
  } catch {
    return null;
  }
}

/** Read a completed run without executing it. Only load code found by the configured flow lookup. */
export async function readRunSummary(runId, { logDir = configuredLogDir() } = {}) {
  if (runIdProblem(runId)) return { summary: null };
  let events;
  try {
    events = readEvents(eventsFile(logDir, runId));
  } catch {
    return { summary: null };
  }
  const end = events.at(-1);
  if (events[0]?.kind !== "run.start" || end?.kind !== "run.end" ||
      events.some((event) => event?.runId !== runId)) return { summary: null };
  const summary = await flowSummary(events);
  const changes = end.modelChanges;
  return { summary, ...(Array.isArray(changes) && changes.length > 0 ? { modelChanges: changes } : {}) };
}

export async function readResultSummary(runId, options) {
  return (await readRunSummary(runId, options)).summary;
}
