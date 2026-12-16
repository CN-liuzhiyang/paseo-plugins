import type { PaseoAgent } from "@getpaseo/client";
import { pendingGateCalls } from "../shared/run";
import { readCardRun } from "./cards";

export async function approvalConversation(
  runsDir: string,
  runId: string,
  callId: string,
  staleMs: number,
  getAgent: (id: string) => Promise<PaseoAgent | null>,
  now = Date.now,
): Promise<string | null> {
  try {
    const current = await readCardRun(runsDir, runId, staleMs, { now, strict: true });
    if (!current || current.run.runId !== runId || !current.run.start || current.run.start.host) return null;
    const call = pendingGateCalls(current.run, current.status, current.at).find((item) => item.callId === callId);
    if (!call?.agentId) return null;

    const carrier = await getAgent(call.agentId);
    if (!carrier || carrier.id !== call.agentId || carrier.archivedAt ||
        carrier.labels?.["orch-run"] !== runId || carrier.labels?.["orch-call"] !== callId) return null;
    if (!pendingGateCalls(current.run, current.status, now()).includes(call)) return null;

    const pending = carrier.pendingPermissions.some(({ metadata, detail }) => {
      if (metadata?.runId !== undefined || metadata?.callId !== undefined) {
        return metadata.runId === runId && metadata.callId === callId &&
          (!call.gate?.sha256 || metadata.sha256 === call.gate.sha256);
      }
      // Older carriers asked for permission to write the exact receipt path.
      return Boolean(call.gate?.holdPath && detail?.type === "write" && detail.filePath === call.gate.holdPath);
    });
    return pending ? call.agentId : null;
  } catch {
    return null;
  }
}
