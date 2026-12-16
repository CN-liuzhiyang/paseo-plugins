import { callTitle, runClock, type Hero } from "./graph";
import { costUncounted, gateVerdict, ms, runCost, type RunState, type RunStatus } from "./run";

export function approvalsOf(run: RunState) {
  return run.callOrder.flatMap((id) => {
    const call = run.calls.get(id);
    if (!call || call.type !== "gate" || call.reused || !call.startedAt) return [];
    return [{ call, title: callTitle(run, call), verdict: gateVerdict(call) }];
  });
}

export function elapsedOf(run: RunState, status: RunStatus, now: number) {
  const start = ms(run.startedAt);
  const end = run.end ? ms(run.end.at) : runClock(run, status, now);
  const elapsed = run.end ? run.end.durationMs : (start !== null && end !== null ? end - start : null);
  const total = elapsed !== null && elapsed >= 0 ? elapsed : null;
  const approvals = approvalsOf(run);
  const intervals: Array<[number, number]> = [];
  let complete = start !== null && end !== null && end >= start;
  if (complete && start !== null && end !== null) {
    for (const { verdict } of approvals) {
      const asked = ms(verdict?.askedAt ?? null);
      const decided = ms(verdict?.decidedAt ?? null);
      if (asked === null || decided === null || decided < asked ||
          (verdict?.waitedMs != null && verdict.waitedMs !== decided - asked)) {
        complete = false;
        break;
      }
      if (asked < end && decided > start) intervals.push([Math.max(start, asked), Math.min(end, decided)]);
    }
  }
  intervals.sort(([a], [b]) => a - b);
  let merged = 0;
  let right = -Infinity;
  for (const [from, to] of intervals) {
    merged += Math.max(0, to - Math.max(right, from));
    right = Math.max(right, to);
  }
  const waiting = complete && total !== null && merged <= total ? merged : null;
  return {
    total,
    waiting,
    rest: waiting !== null && total !== null ? total - waiting : null,
    percent: waiting !== null && total !== null && total > 0 ? 100 * waiting / total : null,
  };
}

export function overviewDuration(value: number | null): string {
  if (value === null || !Number.isFinite(value) || value < 0) return "未知";
  if (value >= 3_600_000) {
    const hours = Math.floor(value / 3_600_000);
    const minutes = Math.floor(value / 60_000) % 60;
    return minutes ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
  }
  const seconds = Math.round(value / 1_000);
  const minutes = Math.floor(seconds / 60);
  const tail = seconds % 60;
  return minutes ? `${minutes} 分${tail ? ` ${tail} 秒` : ""}` : `${seconds} 秒`;
}

export function overviewCost(run: RunState) {
  const cost = runCost(run);
  const sum = cost.usd != null && cost.usd >= 0 ? cost.usd : null;
  const partial = !run.end || cost.unknown || Boolean(cost.note);
  const calls = [...run.calls.values()].filter((call) =>
    !call.reused && (call.type === "ask" || call.type === "gate") && call.end !== null);
  const priced = calls.flatMap((call) => {
    const price = call.end?.cost;
    if (price?.usd == null || price.usd < 0 || price.incomplete || costUncounted(call)) return [];
    return [{ id: call.callId, usd: price.usd, session: price.scope === "session", agentId: call.agentId }];
  });
  const recorded = priced.reduce((total, call) => total + call.usd, 0);
  const distinctScopes = priced.every((call) => !call.session || (call.agentId &&
    priced.filter((other) => other.agentId === call.agentId).length === 1));
  const callIds = run.end && sum !== null && priced.length > 0 && distinctScopes && Math.abs(sum - recorded) < 1e-8
    ? priced.map((call) => call.id) : [];
  return { usd: partial && sum === 0 && callIds.length === 0 ? null : sum, partial, estimated: cost.estimated, callIds };
}

/** Original outcome text stays available when the flow has no richer summary. */
export function fallbackResult(run: RunState, top: Hero | null, status: RunStatus) {
  const reason = run.end?.stop?.reason || run.end?.error?.message || null;
  const conclusion = run.end?.summary || reason || top?.title || "未知";
  return {
    conclusion,
    detail: reason && reason !== conclusion ? reason : top?.subtitle,
    resume: run.end ? run.end.resume : status === "lost" ? run.resume : null,
  };
}
