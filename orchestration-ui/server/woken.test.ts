import assert from "node:assert/strict";
import { test } from "node:test";
import { answerOf, createWokenPush, toldRuns, wokenText, type TurnEntry, type WokenDeps } from "./woken";

const AT = Date.parse("2026-12-30T08:00:00Z");
const line = (over: object = {}) => JSON.stringify({ at: "2026-12-30T08:01:00Z", runId: "run-1", flow: "sync", why: "少了路径", to: "a1", via: "steward", ok: true, ...over });
const user = (text: string, turnId?: string): TurnEntry => ({ item: { type: "user_message", text } as TurnEntry["item"], turnId });
const says = (text: string, turnId?: string, messageId?: string): TurnEntry => ({ item: { type: "assistant_message", text, messageId } as TurnEntry["item"], turnId });
const tool = (turnId?: string): TurnEntry => ({ item: { type: "tool_call" } as unknown as TurnEntry["item"], turnId });
const agent = { id: "a1", title: "负责会话", provider: "codex" };
const done = { kind: "completed" } as const;

function setup(over: Partial<WokenDeps> & { ledgerText?: string; entries?: TurnEntry[]; costs?: (number | null)[] } = {}) {
  const sent: { channel: string; to: string; title: string; text: string; idempotencyKey: string }[] = [];
  const costs = over.costs ?? [0.5, 0.62];
  let reads = 0;
  const push = createWokenPush({
    pushTo: async () => "popo:p2p:me",
    ledger: async () => over.ledgerText ?? line(),
    tail: async () => (reads += 1, over.entries ?? [user("[流程] sync 停了\n运行 run-1 · 事件 x", "t1"), says("我看看", "t1"), tool("t1"), says("要补路径", "t1")]),
    usage: async () => ({ model: "m-1", usd: costs.length > 1 ? costs.shift()! : costs[0] ?? null }),
    deliver: async (channel, message) => void sent.push({ channel, ...message }),
    log: () => {},
    now: () => AT,
    ...over,
  });
  return { push, sent, reads: () => reads };
}

test("sends what the woken session found and what the turn cost, once", async () => {
  const { push, sent } = setup();
  await push.turnStarted("a1");
  await push.turnEnded({ agent, turnId: "t1", outcome: done });
  await push.turnEnded({ agent, turnId: "t2", outcome: done });
  assert.equal(sent.length, 1);
  assert.deepEqual([sent[0]!.channel, sent[0]!.to, sent[0]!.title], ["popo", "p2p:me", "流程 sync 叫 AI 处理了"]);
  assert.equal(sent[0]!.text, "原因：少了路径\n处理的对话：负责会话（m-1）\nAI 花费：这次 $0.12，这个对话累计 $0.62\n\n要补路径");
});

test("says nothing when off, for sessions no flow woke, and for wakes before the start", async () => {
  for (const over of [{ pushTo: async () => "" }, { ledgerText: "" }, { ledgerText: line({ to: "a2" }) }, { ledgerText: line({ via: "caller" }) },
    { ledgerText: line({ ok: false }) }, { ledgerText: line({ at: "2026-12-30T07:59:00Z" }) }]) {
    const { push, sent, reads } = setup(over);
    await push.turnEnded({ agent, turnId: "t1", outcome: done });
    assert.equal(sent.length, 0);
    assert.equal(reads(), 0, "the conversation is not even read");
  }
});

test("waits for the turn that was given the message", async () => {
  const entries = [says("上一轮的话", "t0"), user("运行 run-1 · 事件 x", "t1"), says("查完了", "t1")];
  const { push, sent } = setup({ entries });
  await push.turnEnded({ agent, turnId: "t0", outcome: done });
  assert.equal(sent.length, 0);
  await push.turnEnded({ agent, turnId: "t1", outcome: done });
  assert.match(sent[0]!.text, /查完了$/);
});

test("a long turn whose message left the tail still counts", async () => {
  const { push, sent } = setup({ entries: [tool("t1"), says("查完了", "t1")] });
  await push.turnEnded({ agent, turnId: "t1", outcome: done });
  assert.equal(sent.length, 1);
});

test("a turn that broke says so", async () => {
  const { push, sent } = setup({ entries: [user("运行 run-1", "t1")] });
  await push.turnEnded({ agent, turnId: "t1", outcome: { kind: "failed", error: { message: "额度用完" } } });
  assert.match(sent[0]!.text, /AI 没处理完：额度用完\n（没有写结论）$/);
});

test("reads the ledger past a broken line, and joins the pieces of one message", () => {
  assert.deepEqual(toldRuns(`{"to":"a1\n${line()}\n`, "a1", AT).map((run) => run.runId), ["run-1"]);
  assert.equal(answerOf([says("一", "t1", "m"), says("二", "t1", "m"), says("三", "t1", "n")], "t1"), "一二\n\n三");
});

test("does not make up a cost it did not see", () => {
  const facts = { why: null, session: "s", model: "m", outcome: done, answer: "好" };
  assert.match(wokenText({ ...facts, before: null, total: 0.7 }), /这个对话累计 \$0.70，这次多少没记到/);
  assert.match(wokenText({ ...facts, before: 0.7, total: 0.1 }), /这次 \$0.10，/);
  assert.match(wokenText({ ...facts, before: null, total: null }), /AI 花费：没有记录/);
});
