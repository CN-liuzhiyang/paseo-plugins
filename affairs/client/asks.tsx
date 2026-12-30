import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { groupable, moved, openRow, reconcile, standing, type AskRow, type PanelAsk, type Picks } from "../shared/asks";
import { tint, type Colors } from "../shared/look";
import { AskText, ChoiceButton, DismissAsk, OtherAnswer } from "./look";
import { Words } from "./text";

const HOLD_MS = 700;
type Reply = { ok: boolean; text: string; already?: boolean };

/** The questions of one affair: one shows as a card; several as a list with one open. The choices only ever show under the whole statement. */
export function Asks({ asks, c, answer, together, dismiss, reload }: { together: (choices: { id: string; version: string; text: string }[]) => Promise<Reply>; asks: PanelAsk[]; c: Colors; answer: (askId: string, text: string, button: boolean) => Promise<Reply>; dismiss: (askId: string) => Promise<Reply>; reload: () => Promise<unknown> }) {
  const [rows, setRows] = useState<AskRow[]>(() => reconcile([], asks, Date.now()));
  const [open, setOpen] = useState(() => openRow(rows, "", false));
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [held, setHeld] = useState(false);
  const [grouping, setGrouping] = useState(false);
  const [picks, setPicks] = useState<Picks>({});
  const [groupError, setGroupError] = useState("");
  const latest = useRef(rows);
  const at = useRef(open);
  const touched = useRef(false);
  const busy = useRef(new Set<string>());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const show = (id: string) => { at.current = id; setOpen(id); };
  const put = (next: AskRow[], current = at.current) => {
    const shifted = moved(latest.current, next);
    if (!next.some((r) => r.state !== "done")) touched.current = false;
    latest.current = next;
    setRows(next);
    show(openRow(next, current, touched.current));
    if (!shifted) return;
    setHeld(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setHeld(false), HOLD_MS);
  };
  useEffect(() => put(reconcile(latest.current, asks, Date.now())), [asks]);
  useEffect(() => () => clearTimeout(timer.current), []);

  const mark = (id: string, change: Partial<AskRow>) => latest.current.map((r) => r.ask.id === id ? { ...r, ...change, at: Date.now() } : r);
  const run = (id: string, call: () => Promise<Reply>, said: string) => {
    if (held || busy.current.has(id)) return;
    busy.current.add(id);
    touched.current = true;
    setErrors((e) => ({ ...e, [id]: "" }));
    put(mark(id, { state: "sending" }), id);
    const failed = (text: string) => {
      setErrors((e) => ({ ...e, [id]: text }));
      put(mark(id, { state: "open" }), at.current || id);
    };
    void call().then((r) => {
      if (!r.ok) return failed(r.text);
      put(mark(id, { state: "done", said: r.already ? "之前已有结果，这次的选择没有记录" : said }), at.current === id ? "" : at.current);
      setDrafts((d) => ({ ...d, [id]: "" }));
    }, () => failed("没连上，还不能确定有没有记下。题目还在就再答一次。")).finally(() => {
      busy.current.delete(id);
      void reload().catch(() => {});
    });
  };

  const chosen = standing(rows, picks);
  const count = Object.keys(chosen).length;
  const saving = rows.some((r) => r.state === "sending");
  const group = grouping && (groupable(rows) > 1 || count > 0);
  const lost = group && Object.keys(picks).some((id) => !chosen[id] && rows.some((r) => r.ask.id === id && r.state === "open"));
  const pick = (ask: PanelAsk, text: string) => {
    if (held || !ask.version || busy.current.size) return;
    const version = ask.version;
    touched.current = true;
    setGroupError("");
    setPicks((p) => ({ ...p, [ask.id]: { text, version } }));
  };
  const leave = () => { setGrouping(false); setPicks({}); setGroupError(""); };
  // Only this press sends. Closing the panel or leaving the mode drops the choices.
  const submit = () => {
    const now = standing(latest.current, picks);
    const choices = latest.current.filter((r) => now[r.ask.id]).map((r) => ({ id: r.ask.id, ...now[r.ask.id] }));
    if (held || !choices.length || busy.current.size) return;
    const mine = new Map(choices.map((x) => [x.id, x.text]));
    for (const id of mine.keys()) busy.current.add(id);
    const set = (change: (id: string) => Partial<AskRow>) => put(latest.current.map((r) => mine.has(r.ask.id) ? { ...r, ...change(r.ask.id), at: Date.now() } : r));
    touched.current = true;
    setGroupError("");
    show("");
    set(() => ({ state: "sending" }));
    void together(choices).then((r) => {
      if (!r.ok) { setGroupError(r.text); return set(() => ({ state: "open" })); }
      set((id) => ({ state: "done", said: `已记下：${mine.get(id)}` }));
      setDrafts((d) => Object.fromEntries(Object.entries(d).filter(([id]) => !mine.has(id))));
      leave();
    }, () => { setGroupError("没连上，还不能确定有没有记下。选好的都还在，再点一次提交不会重复。"); set(() => ({ state: "open" })); }).finally(() => {
      for (const id of mine.keys()) busy.current.delete(id);
      void reload().catch(() => {});
    });
  };

  const muted = { color: c.foregroundMuted, fontSize: 12, lineHeight: 18 } as const;
  const small = { color: c.statusWarning, fontSize: 11, fontWeight: "700", letterSpacing: 1 } as const;
  const title = { color: c.foreground, fontSize: 15, lineHeight: 21, fontWeight: "700" } as const;
  const edge = tint(c.statusWarning, "66", c.border);
  const box = { backgroundColor: tint(c.statusWarning, "1f", c.surface1), borderColor: edge, borderWidth: 1, borderRadius: 12, overflow: "hidden" } as const;

  const body = ({ ask, state }: AskRow) => {
    const off = held || state === "sending";
    return <>
      <AskText ask={ask} c={c} named={group && !ask.alone} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {group && ask.alone ? null : ask.options.map((o, i) => group ? <ChoiceButton key={i} testID={`panel-ask-${ask.id}-${i}`} text={(chosen[ask.id]?.text === o ? "✓ " : "") + o} primary={false} picked={chosen[ask.id]?.text === o} c={c} disabled={off} onPress={() => pick(ask, o)} /> : <ChoiceButton key={i} testID={`panel-ask-${ask.id}-${i}`} text={o} primary={o === ask.recommend} c={c} disabled={off} dim={state === "sending"} onPress={() => run(ask.id, () => answer(ask.id, o, true), `已记下：${o}`)} />)}
      </View>
      {group ? ask.alone ? <Words style={muted}>{ask.alone}先提交或退出「一起答」，再答它。</Words>
        : <OtherAnswer c={c} label="选这个" testID={`panel-ask-other-${ask.id}`} disabled={off} value={drafts[ask.id] ?? ""} onChange={(t) => { touched.current = true; setDrafts((d) => ({ ...d, [ask.id]: t })); }} onSend={(t) => pick(ask, t)} />
        : null}
      {group ? null : <OtherAnswer c={c} testID={`panel-ask-other-${ask.id}`} disabled={off} value={drafts[ask.id] ?? ""} onChange={(t) => { touched.current = true; setDrafts((d) => ({ ...d, [ask.id]: t })); }} onSend={(t) => run(ask.id, () => answer(ask.id, t, false), `已记下：${t}`)} />}
      {state === "sending" ? <Words style={muted}>正在记下…</Words> : errors[ask.id] ? <Words accessibilityLiveRegion="polite" style={{ color: c.statusDanger, fontSize: 13, lineHeight: 19 }}>{errors[ask.id]}</Words> : null}
      {group ? null : <DismissAsk c={c} testID={`panel-ask-dismiss-${ask.id}`} disabled={off} onClose={() => run(ask.id, () => dismiss(ask.id), "已关闭，没有通知 AI")} />}
    </>;
  };

  if (!rows.length) return null;
  const left = rows.filter((r) => r.state !== "done").length;
  if (rows.length === 1 && left && !group) {
    const [row] = rows;
    return <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
      <View testID="panel-asks-one" style={{ ...box, padding: 14, gap: 10 }}>
        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8 }}><Words style={small}>要你定</Words>{row.ask.asked ? <Words style={muted}>{row.ask.asked}</Words> : null}</View>
        <Words style={title}>{row.ask.title}</Words>
        {body(row)}
      </View>
    </View>;
  }
  return <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
    <View testID="panel-asks-list" style={box}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", gap: 8, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 8 }}>
        <Words style={small}>{left ? `要你定 · ${left} 件` : "都处理完了"}</Words>
        {group ? <Pressable testID="panel-asks-leave" accessibilityRole="button" disabled={saving} onPress={leave} hitSlop={12}><Words style={{ ...muted, color: c.accent }}>退出一起答</Words></Pressable>
          : groupable(rows) > 1 ? <Pressable testID="panel-asks-together" accessibilityRole="button" disabled={saving} onPress={() => { touched.current = true; setGrouping(true); }} hitSlop={12}><Words style={{ ...muted, color: c.accent }}>几题一起答</Words></Pressable>
            : left > 1 ? <Words style={muted}>新的在前</Words> : null}
      </View>
      {rows.map((row) => {
        const { ask, state, said } = row;
        const shown = open === ask.id;
        if (state === "done") return <View key={ask.id} testID={`panel-ask-done-${ask.id}`} style={{ borderTopWidth: 1, borderTopColor: edge, flexDirection: "row", gap: 8, paddingHorizontal: 14, paddingVertical: 11 }}>
          <Words style={{ color: c.statusSuccess, fontSize: 12, lineHeight: 20, width: 12 }}>✓</Words>
          <View style={{ flex: 1, minWidth: 0 }}><Words style={{ color: c.foreground, fontSize: 14, lineHeight: 20 }}>{ask.title}</Words><Words style={muted}>{said}</Words></View>
        </View>;
        return <View key={ask.id} style={{ borderTopWidth: 1, borderTopColor: edge }}>
          <Pressable testID={`panel-ask-row-${ask.id}`} accessibilityRole="button" accessibilityLabel={ask.title} accessibilityState={{ expanded: shown }} onPress={() => { touched.current = true; show(shown ? "" : ask.id); }} style={{ flexDirection: "row", gap: 8, paddingHorizontal: 14, paddingVertical: 11, minHeight: 44 }}>
            <Words style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 21, width: 12 }}>{shown ? "▼" : "▶"}</Words>
            <View style={{ flex: 1, minWidth: 0 }}><Words style={title}>{ask.title}</Words>{ask.asked ? <Words style={muted}>{ask.asked}</Words> : null}{group && chosen[ask.id] ? <Words style={{ ...muted, color: c.foreground }}>{state === "sending" ? "正在记下：" : "选了："}{chosen[ask.id].text}</Words> : group && ask.alone ? <Words style={muted}>要单独答</Words> : !shown && drafts[ask.id] ? <Words style={muted}>写了一半，还没发送</Words> : null}</View>
          </Pressable>
          {shown ? <View style={{ paddingHorizontal: 14, paddingBottom: 14, gap: 10 }}>{body(row)}</View> : null}
        </View>;
      })}
      {group ? <View style={{ borderTopWidth: 1, borderTopColor: edge, paddingHorizontal: 14, paddingVertical: 12, gap: 8 }}>
        {groupError || lost ? <Words testID="panel-asks-group-error" accessibilityLiveRegion="polite" style={{ color: c.statusDanger, fontSize: 13, lineHeight: 19 }}>{groupError || "有题目变了，原来的选择没有保留，请重新选。"}</Words> : null}
        <View style={{ flexDirection: "row" }}><ChoiceButton testID="panel-asks-submit" text={saving ? "正在记下…" : count ? `提交这 ${count} 题` : "先选答案"} primary={count > 0} c={c} disabled={held || saving || !count} dim={!count || saving} onPress={submit} /></View>
        <Words style={muted}>点提交才算数，离开这页不会发出。没选的留着。</Words>
      </View> : null}
    </View>
  </View>;
}