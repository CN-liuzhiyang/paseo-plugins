import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

// A flow that ends badly wakes the session in charge of it (orchestration/runtime/wake.mjs). That session
// sits in a background workspace nobody looks at, and it costs money. So when the turn that was woken is
// over, what it found and what it cost is sent to the channel named in the settings.
//
// The runtime's ledger says who was woken for which run; the host says when the turn ended. Runs told
// before this plugin started are left alone: their turns ended with the daemon.

/** Entries of the conversation's end that are read for the answer. */
const TAIL = 200;
const ANSWER_CHARS = 3_000;

export interface TurnEntry {
  item: AgentTimelineItem;
  turnId?: string;
}

export interface TurnEnded {
  agent: { id: string; title: string | null; provider: string };
  turnId: string | null;
  outcome: { kind: "completed" } | { kind: "failed"; error: { message: string } } | { kind: "canceled"; reason: string };
}

interface Told {
  runId: string;
  flow: string;
  why: string | null;
}

export interface WokenDeps {
  /** `channel:address`; empty turns this off. */
  pushTo(): Promise<string>;
  /** The text of `<logDir>/steward/ledger.jsonl`; empty when there is none. */
  ledger(): Promise<string>;
  tail(agentId: string, limit: number): Promise<readonly TurnEntry[]>;
  usage(agentId: string): Promise<{ model: string | null; usd: number | null }>;
  deliver(channel: string, message: { to: string; idempotencyKey: string; title: string; text: string; status: "succeeded" | "failed" }): Promise<void>;
  log(message: string): void;
  now?: () => number;
}

/** Runs whose steward was reached at or after `since`, for this agent. */
export function toldRuns(ledger: string, agentId: string, since: number): Told[] {
  const told: Told[] = [];
  for (const line of ledger.split("\n")) {
    if (!line.includes(agentId)) continue;
    try {
      const entry = JSON.parse(line);
      if (entry.to !== agentId || entry.via !== "steward" || entry.ok !== true || !(Date.parse(entry.at) >= since)) continue;
      told.push({ runId: String(entry.runId), flow: String(entry.flow), why: typeof entry.why === "string" ? entry.why : null });
    } catch {
      // A line cut short by a crash says nothing.
    }
  }
  return told;
}

/** The text after the turn's last tool call, or all of the turn's text when nothing follows it. */
export function answerOf(entries: readonly TurnEntry[], turnId: string | null): string {
  const own = turnId === null ? [] : entries.filter((entry) => entry.turnId === turnId);
  let all: { id?: string; text: string }[] = [];
  let last: typeof all = [];
  for (const { item } of own.length > 0 ? own : entries) {
    if (item.type === "user_message") {
      all = [];
      last = [];
    } else if (item.type === "assistant_message") {
      const id = (item as { messageId?: string }).messageId;
      for (const list of [all, last]) {
        const before = list.at(-1);
        if (before && id !== undefined && before.id === id) before.text += item.text;
        else list.push({ id, text: item.text });
      }
    } else if (item.type !== "reasoning") {
      last = [];
    }
  }
  const joined = (list: typeof all) => list.map((piece) => piece.text.trim()).filter(Boolean).join("\n\n");
  return joined(last) || joined(all);
}

/** Whether this turn is the one that was given the run's message. A message no longer in the tail came before it: a long turn. */
function inTurn(entries: readonly TurnEntry[], turnId: string | null, runId: string): boolean {
  const message = entries.find(({ item }) => item.type === "user_message" && item.text.includes(runId));
  return !message || turnId === null || message.turnId === undefined || message.turnId === turnId;
}

const dollars = (usd: number) => (usd > 0 && usd < 0.005 ? "不到 $0.01" : `$${usd.toFixed(2)}`);

export function wokenText(facts: { why: string | null; session: string; model: string; before: number | null; total: number | null; outcome: TurnEnded["outcome"]; answer: string }): string {
  // A session's total starts over when its process does; then the total is this turn's.
  const spent = facts.total === null || facts.before === null ? null : facts.total >= facts.before ? facts.total - facts.before : facts.total;
  const cost = spent !== null ? `这次 ${dollars(spent)}，这个对话累计 ${dollars(facts.total!)}` : facts.total !== null ? `这个对话累计 ${dollars(facts.total)}，这次多少没记到` : "没有记录";
  const lines = [`原因：${facts.why ?? "没写"}`, `处理的对话：${facts.session}（${facts.model}）`, `AI 花费：${cost}`, ""];
  if (facts.outcome.kind === "failed") lines.push(`AI 没处理完：${facts.outcome.error.message}`);
  else if (facts.outcome.kind === "canceled") lines.push(`AI 被中断：${facts.outcome.reason}`);
  const answer = [...facts.answer];
  lines.push(answer.length > ANSWER_CHARS ? `${answer.slice(0, ANSWER_CHARS).join("")}…\n（太长，剩下的在对话里看）` : facts.answer || "（没有写结论）");
  return lines.join("\n");
}

export function createWokenPush(deps: WokenDeps) {
  const started = (deps.now ?? Date.now)();
  const sent = new Set<string>();
  const before = new Map<string, number | null>();

  return {
    async turnStarted(agentId: string): Promise<void> {
      if ((await deps.pushTo()).trim() === "") return;
      before.set(agentId, (await deps.usage(agentId)).usd);
    },

    async turnEnded({ agent, turnId, outcome }: TurnEnded): Promise<void> {
      const spentBefore = before.get(agent.id) ?? null;
      before.delete(agent.id);
      const target = (await deps.pushTo()).trim();
      if (target === "") return;
      const told = toldRuns(await deps.ledger(), agent.id, started).filter((run) => !sent.has(run.runId));
      if (told.length === 0) return;
      const colon = target.indexOf(":");
      if (colon <= 0) return deps.log(`pushTo is not channel:address, nothing was sent: ${target}`);

      const entries = await deps.tail(agent.id, TAIL);
      const runs = told.filter((run) => inTurn(entries, turnId, run.runId));
      if (runs.length === 0) return;
      for (const run of runs) sent.add(run.runId);
      const { model, usd } = await deps.usage(agent.id);
      await deps.deliver(target.slice(0, colon), {
        to: target.slice(colon + 1),
        idempotencyKey: `woken:${runs[0]!.runId}`,
        title: `流程 ${[...new Set(runs.map((run) => run.flow))].join("、")} 叫 AI 处理了`,
        text: wokenText({
          why: runs.map((run) => run.why).filter(Boolean).join("；") || null,
          session: agent.title?.trim() || agent.id,
          model: model ?? agent.provider,
          before: spentBefore,
          total: usd,
          outcome,
          answer: answerOf(entries, turnId),
        }),
        status: "succeeded",
      });
    },
  };
}
