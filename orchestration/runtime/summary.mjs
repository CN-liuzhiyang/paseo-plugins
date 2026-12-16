import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runIdProblem } from "./claim.mjs";
import { logDir as configuredLogDir } from "./config.mjs";
import { eventsFile, readEvents } from "./events.mjs";
import { isFlow } from "./flow.mjs";
import { resolveFlowFile } from "./resolve.mjs";

/** Read a completed run without executing it. Only load code found by the configured flow lookup. */
export async function readResultSummary(runId, { logDir = configuredLogDir() } = {}) {
  if (runIdProblem(runId)) return null;
  try {
    const events = readEvents(eventsFile(logDir, runId));
    const start = events[0];
    if (start?.kind !== "run.start" || events.at(-1)?.kind !== "run.end" ||
        events.some((event) => event?.runId !== runId)) return null;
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
