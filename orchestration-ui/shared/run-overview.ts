import { callTitle, runClock, type Hero } from "./graph";
import { webUrl } from "./affair";
import type { RunAttempt } from "./rpc";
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
  const merged = mergeDuration(intervals);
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

export function historyTotals(attempts: readonly RunAttempt[], complete: boolean) {
  const intervals = attempts.flatMap(({ startedAt, endedAt }) => {
    const from = ms(startedAt);
    const to = ms(endedAt);
    return from !== null && to !== null && to >= from ? [[from, to] as [number, number]] : [];
  });
  const priced = attempts.filter(({ usd }) => usd !== null && usd >= 0);
  return {
    duration: intervals.length ? mergeDuration(intervals) : null,
    incompleteTime: !complete || intervals.length !== attempts.length,
    usd: priced.length ? priced.reduce((sum, { usd }) => sum + usd!, 0) : null,
    priced: priced.length,
    partial: !complete || priced.length !== attempts.length || attempts.some(({ partial }) => partial),
    estimated: priced.some(({ estimated }) => estimated),
  };
}

export function mergeDuration(intervals: Array<[number, number]>): number {
  let duration = 0;
  let right = -Infinity;
  for (const [from, to] of [...intervals].sort(([a], [b]) => a - b)) {
    duration += Math.max(0, to - Math.max(right, from));
    right = Math.max(right, to);
  }
  return duration;
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"'；，。！？、]+/gi;
const SHORT_LINE = 56;

export function resultText(original: string, heading: string) {
  const lines: string[] = [];
  let start = 0;
  const tokens = new RegExp(`${URL_IN_TEXT.source}|[;；\\n]+|\\s+[·•]\\s+`, "gi");
  for (const { 0: token, index } of original.matchAll(tokens)) {
    if (/^https?:/i.test(token)) continue;
    const line = original.slice(start, index).trim();
    if (line) lines.push(line);
    start = index! + token.length;
  }
  const lastLine = original.slice(start).trim();
  if (lastLine) lines.push(lastLine);
  const simple = lines.length === 1 && [...original].length <= SHORT_LINE && !/https?:\/\//i.test(original);
  if (simple) return { conclusion: lines[0]!, lines: [] };
  return {
    conclusion: heading,
    lines: (lines.length > 0 ? lines : [original]).map((line) => {
      const parts = [];
      let from = 0;
      for (const match of line.matchAll(URL_IN_TEXT)) {
        const address = match[0].replace(/[),.!?]+$/, "");
        const url = webUrl(address);
        if (!url) continue;
        const at = match.index!;
        if (from < at) parts.push({ text: line.slice(from, at), url: null });
        const parsed = new URL(url);
        const last = parsed.pathname.split("/").filter(Boolean).at(-1);
        parts.push({ text: last && last.length <= 40 ? last : parsed.hostname, url });
        from = at + address.length;
      }
      if (from < line.length) parts.push({ text: line.slice(from), url: null });
      return parts;
    }),
  };
}

/** Original outcome text stays available when the flow has no richer summary. */
export function fallbackResult(run: RunState, top: Hero | null, status: RunStatus) {
  const reason = run.end?.stop?.reason || run.end?.error?.message || null;
  const original = run.end?.summary || reason || top?.title || "未知";
  const heading = status === "done" ? "完成" : status === "stopped" ? "停了"
    : status === "running" || status === "starting" ? "在跑" : "出错了";
  return {
    ...resultText(original, heading),
    detail: reason && reason !== original ? reason : top?.subtitle,
    resume: run.end ? run.end.resume : status === "lost" ? run.resume : null,
  };
}
