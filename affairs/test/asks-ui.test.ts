import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import ts from "typescript";
import * as logic from "../shared/asks";
import { askOf } from "../server/lib/panel.mjs";
import { answer, create, dismiss } from "../server/lib/ops.mjs";
import { append } from "../server/lib/log.mjs";
import { answerRpc, dismissRpc } from "../shared/rpc";
import { world } from "./kit";

const { reconcile, openRow, moved, KEEP_MS, STALE_MS, ELSEWHERE } = logic;
const q = (id: string, more = {}): any => ({ id, title: `题 ${id}`, line: `说明 ${id}`, options: ["甲", "乙"], recommend: "乙", asked: "昨天 9:00 问", ...more });
const ids = (rows: any[]) => rows.map((r) => `${r.ask.id}:${r.state}`);

test("newest first; an answered or vanished question keeps its place; a new one goes on top", () => {
  let rows = reconcile([], [q("1"), q("2"), q("3")], 0);
  assert.deepEqual(ids(rows), ["3:open", "2:open", "1:open"]);
  rows = reconcile(rows, [q("1"), q("3"), q("4")], 1000);
  assert.deepEqual(ids(rows), ["4:open", "3:open", "2:done", "1:open"]);
  assert.equal(rows[2].said, ELSEWHERE);
});

test("a late poll does not reopen an answered question, but one that stays open does come back", () => {
  const done: any = [{ ask: q("1"), state: "done", said: "已记下：甲", at: 0 }, { ask: q("2"), state: "open", said: "", at: 0 }];
  assert.deepEqual(ids(reconcile(done, [q("1"), q("2")], STALE_MS)), ["1:done", "2:open"]);
  assert.deepEqual(ids(reconcile(done, [q("1"), q("2")], STALE_MS + 1)), ["1:open", "2:open"]);
});

test("receipts go away a while after nothing is left, and a new question starts a clean list", () => {
  const done: any = [{ ask: q("1"), state: "done", said: "x", at: 0 }];
  assert.equal(reconcile(done, [], KEEP_MS).length, 1);
  assert.equal(reconcile(done, [], KEEP_MS + 1).length, 0);
  assert.deepEqual(ids(reconcile(done, [q("2")], 1)), ["2:open"]);
});

test("the newest is open until he touches the list; then nothing opens or closes by itself", () => {
  const rows = reconcile([], [q("1"), q("2")], 0);
  assert.equal(openRow(rows, "", false), "2");
  assert.equal(openRow(rows, "1", true), "1");
  assert.equal(openRow(rows, "", true), "");
  assert.equal(moved(rows, reconcile(rows, [q("1"), q("2")], 1)), false);
  assert.equal(moved(rows, reconcile(rows, [q("1"), q("2"), q("3")], 1)), true);
});

const T = Date.parse("2026-12-16T14:20:00+08:00");
const stored = (more = {}): any => ({ id: "a-1", title: "先做哪期", line: "三期。\n推荐：第一期。改动小。", options: ["第二期", "第一期"], recommend: "第一期", at: "2026-12-14T14:29:52+08:00", runs: {}, for: "", ...more });

test("the split loses no word of the line, and is made only where the recommendation was joined on", () => {
  const a = askOf(stored(), T, "Asia/Shanghai");
  assert.equal(`${a.body}\n推荐：${a.recommend}。${a.advice}`, a.line);
  assert.equal(a.asked, "12-14 14:29 问 · 2 天前");
  const plain = askOf(stored({ line: "已花 $5。推荐先停：先核对。", recommend: "先停" }), T, "Asia/Shanghai");
  assert.ok(!("body" in plain) && !("advice" in plain));
  assert.equal(askOf(stored({ at: "2026-12-15T16:34:00+08:00" }), T, "Asia/Shanghai").asked, "昨天 16:34 问");
  assert.equal(askOf(stored({ at: "2026-12-16T14:00:00+08:00" }), T, "Asia/Shanghai").asked, "20 分钟前 问");
});

test("the recommended choice is the one the asker named, wherever it stands; none named, none marked", () => {
  const of = (more: any) => askOf(stored(more), T, "Asia/Shanghai");
  assert.equal(of({}).recommend, "第一期", "second in the list");
  assert.equal(of({ for: "budget:9", line: "已花 $33。推荐先停：先核对。", options: ["加到 $80", "先停"], recommend: "先停" }).recommend, "先停");
  for (const recommend of ["", undefined, "没有这一项"]) assert.ok(!("recommend" in of({ line: "三期。", recommend })));
});
function mount(asks: any[], answerWith: (...a: any[]) => Promise<any>, dismissWith = async () => ({ ok: true, text: "" }) as any, togetherWith: (c: any) => Promise<any> = async () => ({ ok: true, text: "" })) {
  const require = createRequire(import.meta.url);
  const exports: any = {};
  const cells: any[] = [];
  let i = 0, effects: any[] = [];
  const react = {
    useState: (init: any) => { const k = i++; if (!(k in cells)) cells[k] = typeof init === "function" ? init() : init; return [cells[k], (v: any) => { cells[k] = typeof v === "function" ? v(cells[k]) : v; }]; },
    useRef: (init: any) => { const k = i++; return cells[k] ??= { current: init }; },
    useEffect: (fn: any, deps: any[]) => { const k = i++; if (!cells[k] || deps.some((d, n) => d !== cells[k][n])) { cells[k] = deps; effects.push(fn); } },
  };
  let hold: any;
  runInNewContext(ts.transpileModule(readFileSync(new URL("../client/asks.tsx", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } }).outputText, {
    exports, Date, Set, setTimeout: (fn: any) => { hold = fn; return 1; }, clearTimeout() {},
    require: (n: string) => n === "react" ? react : n === "react/jsx-runtime" ? require(n) : n === "react-native" ? { View: "View", Pressable: "Pressable" } : n === "../shared/asks" ? logic : n === "../shared/look" ? { tint: () => "" } : n === "./look" ? { ChoiceButton: "Choice", OtherAnswer: "Other", DismissAsk: "Dismiss", AskText: ({ ask }: any) => ({ props: { children: ask.body ?? ask.line } }) } : { Words: "Words" },
  });
  const c = {};
  let now = asks;
  const draw = () => { i = 0; const tree = exports.Asks({ asks: now, c, answer: answerWith, together: togetherWith, dismiss: dismissWith, reload: async () => {} }); const run = effects; effects = []; run.forEach((f) => f()); return tree; };
  const all = (node: any, out: any[] = []): any[] => { if (Array.isArray(node)) node.forEach((n) => all(n, out)); else if (node && typeof node === "object") { out.push(node); all(typeof node.type === "function" ? node.type(node.props) : node.props?.children, out); } return out; };
  return {
    poll: (next: any[]) => { now = next; draw(); }, release: () => hold?.(),
    get: (id: string) => { draw(); return all(draw()).find((n) => n.props?.testID === id); },
    text: () => { draw(); return all(draw()).flatMap((n) => [n.props?.children].flat(9)).filter((x) => typeof x === "string").join("|"); },
  };
}
const tick = () => new Promise((r) => setImmediate(r));

test("one question is a card with its choices; several show one set of choices only", () => {
  const one = mount([q("1")], async () => ({ ok: true, text: "" }));
  assert.ok(one.get("panel-asks-one") && one.get("panel-ask-1-0"));
  const two = mount([q("1"), q("2")], async () => ({ ok: true, text: "" }));
  assert.ok(two.get("panel-asks-list") && two.get("panel-ask-2-0"));
  assert.equal(two.get("panel-ask-1-0"), undefined);
  assert.match(two.text(), /说明 2/);
  two.get("panel-ask-row-1").props.onPress();
  assert.ok(two.get("panel-ask-1-0"));
  assert.equal(two.get("panel-ask-2-0"), undefined);
});

test("the recommended choice is the filled one and its words are left alone; without one nothing is filled", () => {
  const seen = (more = {}) => { const ui = mount([q("1", more)], async () => ({ ok: true, text: "" })); return [0, 1].map((n) => { const p = ui.get(`panel-ask-1-${n}`).props; return [p.text, p.primary]; }); };
  assert.deepEqual(seen(), [["甲", false], ["乙", true]]);
  assert.deepEqual(seen({ recommend: undefined }), [["甲", false], ["乙", false]]);
});

test("answering together never fills or ticks the recommended choice before he picks it", () => {
  const { ui, choose } = several([v("1"), v("2")]);
  ui.get("panel-asks-together").props.onPress();
  const seen = () => [0, 1].map((n) => { const p = ui.get(`panel-ask-2-${n}`).props; return [p.text, p.primary, p.picked]; });
  assert.deepEqual(seen(), [["甲", false, false], ["乙", false, false]]);
  choose("2", 0);
  assert.deepEqual(seen(), [["✓ 甲", false, true], ["乙", false, false]]);
});

test("two presses send once; after the answer nothing opens and the choices stay held for a moment", async () => {
  const sent: any[] = [];
  const ui = mount([q("1"), q("2")], async (...a) => { sent.push(a); return { ok: true, text: "" }; });
  const press = ui.get("panel-ask-2-0").props.onPress;
  press(); press();
  await tick();
  assert.deepEqual(sent, [["2", "甲", true]]);
  assert.match(ui.text(), /已记下：甲/);
  assert.equal(ui.get("panel-ask-1-0"), undefined);
  ui.get("panel-ask-row-1").props.onPress();
  assert.equal(ui.get("panel-ask-1-0").props.disabled, true);
  ui.release();
  assert.equal(ui.get("panel-ask-1-0").props.disabled, false);
});

test("no connection keeps the question and his words; a question settled before never claims his choice", async () => {
  const off = mount([q("1")], async () => { throw new Error("net"); });
  off.get("panel-ask-other-1").props.onChange("我的话");
  off.get("panel-ask-other-1").props.onSend("我的话");
  await tick();
  assert.match(off.text(), /没连上/);
  assert.equal(off.get("panel-ask-other-1").props.value, "我的话");
  const late = mount([q("1")], async () => ({ ok: true, already: true, text: "" }));
  late.get("panel-ask-1-0").props.onPress();
  await tick();
  assert.match(late.text(), /没有记录/);
  assert.doesNotMatch(late.text(), /已记下/);
});

test("a question that arrives while he types leaves his words and his place alone", () => {
  const ui = mount([q("1")], async () => ({ ok: true, text: "" }));
  ui.get("panel-ask-other-1").props.onChange("写到一半");
  ui.poll([q("1"), q("2")]);
  assert.equal(ui.get("panel-ask-other-1").props.value, "写到一半");
  assert.equal(ui.get("panel-ask-2-0"), undefined);
  assert.equal(ui.get("panel-ask-1-0").props.disabled, true, "the rows moved: held");
});

test("opening another question while one is being saved keeps it open", async () => {
  let finish: any;
  const ui = mount([q("1"), q("2")], () => new Promise((r) => { finish = r; }));
  ui.get("panel-ask-2-0").props.onPress();
  ui.get("panel-ask-row-1").props.onPress();
  finish({ ok: true, text: "" });
  await tick();
  assert.ok(ui.get("panel-ask-1-0"));
});

test("the second answer or closing of a settled question is marked, and the mark reaches the client", async () => {
  const w = world();
  assert.ok((await create(w.ctx, { id: "sample", title: "示例" })).ok);
  append(w.root, "sample", [{ kind: "asked", id: "sample-1", title: "先做哪个", line: "两个都行", options: ["甲", "乙"], recommend: "甲" }], { now: w.now() });
  const first: any = await answer(w.ctx, "sample", "sample-1", "甲", "panel", { button: true });
  assert.ok(first.ok && !first.already, first.text);
  const again: any = await answer(w.ctx, "sample", "sample-1", "乙", "panel", { button: true });
  assert.equal(again.already, true);
  assert.equal((await dismiss(w.ctx, "sample", "sample-1") as any).already, true);
  assert.equal(answerRpc.output.parse({ ok: true, text: "", already: true }).already, true);
  assert.equal(dismissRpc.output.parse({ ok: true, text: "", already: true }).already, true);
});
const v = (id: string, more = {}) => q(id, { version: "v" + id, ...more });
function several(asks: any[], reply: (n: number) => any = () => ({ ok: true, text: "" })) {
  const single: any[] = [], sent: any[] = [];
  const ui = mount(asks, async (...a) => { single.push(a); return { ok: true, text: "" }; }, undefined, async (c) => { sent.push(JSON.parse(JSON.stringify(c))); return reply(sent.length); });
  const choose = (id: string, n: number) => { if (!ui.get(`panel-ask-${id}-0`)) ui.get(`panel-ask-row-${id}`).props.onPress(); ui.get(`panel-ask-${id}-${n}`).props.onPress(); };
  return { ui, single, sent, choose };
}

test("together: three questions, one changed mind, one submit; choosing sends nothing", async () => {
  const { ui, single, sent, choose } = several([v("1"), v("2"), v("3")]);
  ui.get("panel-asks-together").props.onPress();
  assert.equal(ui.get("panel-asks-submit").props.disabled, true);
  choose("3", 0); choose("2", 1); choose("3", 1);
  ui.get("panel-ask-row-1").props.onPress();
  ui.get("panel-ask-other-1").props.onChange("都不要");
  assert.match(ui.get("panel-asks-submit").props.text, /2 题/, "words he only typed are not a choice");
  ui.get("panel-ask-other-1").props.onSend("都不要");
  await tick();
  assert.deepEqual([single, sent], [[], []]);
  const press = ui.get("panel-asks-submit").props.onPress;
  press(); press();
  await tick();
  assert.deepEqual(sent, [[{ id: "3", text: "乙", version: "v3" }, { id: "2", text: "乙", version: "v2" }, { id: "1", text: "都不要", version: "v1" }]]);
  assert.match(ui.text(), /都处理完了/);
});

test("together is his to start: a single press still goes at once, and leaving drops the choices", async () => {
  const { ui, single, sent, choose } = several([v("1"), v("2")]);
  choose("2", 0);
  await tick();
  assert.deepEqual([single, sent], [[["2", "甲", true]], []]);
  const other = several([v("1"), v("2")]);
  other.ui.get("panel-asks-together").props.onPress();
  other.choose("2", 0);
  other.ui.get("panel-asks-leave").props.onPress();
  other.ui.get("panel-asks-together").props.onPress();
  assert.equal(other.ui.get("panel-asks-submit").props.disabled, true);
  await tick();
  assert.deepEqual([other.single, other.sent], [[], []]);
});

test("a question that acts by itself has no choices among the others; two such leave nothing to answer together", () => {
  const { ui } = several([v("1"), v("2"), q("3", { alone: "这题定额度，点了就生效，要单独答。" })]);
  ui.get("panel-asks-together").props.onPress();
  assert.equal(ui.get("panel-ask-3-0"), undefined);
  assert.equal(ui.get("panel-ask-other-3"), undefined);
  assert.match(ui.text(), /这题定额度/);
  assert.equal(several([v("1"), q("3", { alone: "x" })]).ui.get("panel-asks-together"), undefined);
});

test("together: a changed question loses its choice, a refusal and a lost connection keep the rest for another press", async () => {
  const { ui, sent, choose } = several([v("1"), v("2")], (n) => { if (n === 1) throw new Error("net"); return n === 2 ? { ok: false, text: "这次都没有提交" } : { ok: true, text: "" }; });
  ui.get("panel-asks-together").props.onPress();
  choose("2", 0); choose("1", 0);
  ui.get("panel-asks-submit").props.onPress(); await tick(); ui.release();
  assert.match(ui.text(), /不能确定有没有记下/);
  ui.get("panel-asks-submit").props.onPress(); await tick(); ui.release();
  assert.match(ui.text(), /这次都没有提交/);
  assert.deepEqual(sent[0], sent[1], "the same choices again, so a repeat is recognised");
  ui.poll([v("1"), v("2", { version: "changed" })]);
  assert.match(ui.get("panel-asks-submit").props.text, /1 题/);
  ui.get("panel-asks-submit").props.onPress(); await tick();
  assert.deepEqual(sent[2].map((x: any) => x.id), ["1"]);
});
