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

const PROBLEM_LINES = 8;
const PROBLEM_LINE = 240;
// Machine output that says nothing to a reader: markup, attributes, stack frames, the recorded PATH.
const NOISE = [/^<[/?!a-z]/i, /^[\w:-]+="[^"]*"\s*\/?>?$/, /^at\s.+:\d+:\d+\)?$/, /^\[exec node=/];

/** The lines of a stop or error a person can read. `cut` says the original holds more than these. */
export function problemLines(original: string) {
  const kept: string[] = [];
  let cut = false;
  for (const raw of original.split(/\r?\n/)) {
    const line = raw.trim().replace(/^原文末尾[：:]\s*/, "").replace(/^FlowNeedsHuman(?::[\w-]+)?[:：]?\s+/, "");
    if (!line) continue;
    const text = line.replace(/[；;]?\s*<\/?[a-z][\w-]*$/i, "");
    if (!text || NOISE.some((pattern) => pattern.test(line)) || kept.some((earlier) => earlier.includes(text))) {
      cut = true;
      continue;
    }
    if (text !== line || text.length > PROBLEM_LINE) cut = true;
    kept.push(text.length > PROBLEM_LINE ? `${text.slice(0, PROBLEM_LINE)}…` : text);
  }
  if (kept.length === 0) {
    const text = original.trim();
    return { lines: [text.slice(0, PROBLEM_LINE)], cut: text.length > PROBLEM_LINE };
  }
  return { lines: kept.slice(0, PROBLEM_LINES), cut: cut || kept.length > PROBLEM_LINES };
}

function linkedParts(line: string) {
  const parts: Array<{ text: string; url: string | null }> = [];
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
}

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
    lines: (lines.length > 0 ? lines : [original]).map(linkedParts),
  };
}

/** Original outcome text stays available when the flow has no richer summary. */
export function fallbackResult(run: RunState, top: Hero | null, status: RunStatus) {
  const reason = run.end?.stop?.reason || run.end?.error?.message || null;
  const original = reason || run.end?.summary || (!run.end ? top?.title : null) || "没有摘要";
  const extra = reason ? run.end?.summary : top?.subtitle;
  const resume = run.end ? run.end.resume : status === "lost" ? run.resume : null;
  if (reason) {
    const { lines, cut } = problemLines(reason);
    const single = lines.length === 1 && [...lines[0]!].length <= SHORT_LINE && !/https?:\/\//i.test(lines[0]!);
    const title = run.end?.stop?.title;
    // The summary is usually the same text cut short. Show it only when it says something the reason does not.
    const news = extra?.split("\n").some((line) => !reason.includes(line.trim().replace(/…$/, "")));
    return {
      conclusion: single ? lines[0]! : title ? `停在「${title}」` : "",
      lines: single ? [] : lines.map(linkedParts),
      problem: true,
      original: cut ? reason : null,
      detail: news ? extra! : null,
      resume,
    };
  }
  return {
    ...resultText(original, ""),
    problem: false,
    original: null,
    detail: extra && extra !== original && !original.includes(extra) ? extra : null,
    resume,
  };
}
