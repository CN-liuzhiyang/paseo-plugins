import { useRpc, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { answerRpc, decisionsRpc, decideRpc, type DecisionGroup } from "../shared/rpc";
import { Words } from "./text";
import { ChoiceButton } from "./look";

export function DecisionsItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow icon="Inbox" active={currentScreen?.screenId === "decisions"} onPress={() => openScreen({ screenId: "decisions" })} />;
}

type Draft = { picks: Record<string, string>; filter: string; y: number };
// Keep navigation state only for this host and app lifetime. Never put answers in route params.
const drafts = new Map<string, Draft>();
export function Decisions(props: PluginScreenProps) {
  return <Inbox key={props.host.id} {...props} />;
}

function Inbox({ host, theme, navigation, layout }: PluginScreenProps) {
  const c = theme.colors;
  const load = useRpc(decisionsRpc);
  const decide = useRpc(decideRpc);
  const answer = useRpc(answerRpc);
  const [single, setSingle] = useState<{ version: string; text: string }>();
  const scroll = useRef<ScrollView>(null);
  const inflight = useRef(false);
  const generation = useRef(0);
  const [draft] = useState<Draft>(() => {
    const saved = drafts.get(host.id) ?? { picks: {}, filter: "", y: 0 };
    drafts.set(host.id, saved);
    return saved;
  });
  const [picks, setPicks] = useState(draft.picks);
  const [filter, setFilter] = useState(draft.filter);
  const [groups, setGroups] = useState<DecisionGroup[]>();
  const [review, setReview] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [offline, setOffline] = useState(false);
  const [receipts, setReceipts] = useState(false);
  const [details, setDetails] = useState<Record<string, boolean>>({});
  const target = useRef("");
  const restore = useRef(true);
  const update = (next: Draft["picks"]) => { draft.picks = next; setPicks(next); };
  function select(version: string, text: string) {
    const next = { ...picks };
    if (next[version] === text) delete next[version];
    else next[version] = text;
    update(next);
  }
  async function refresh() {
    const request = ++generation.current;
    try {
      const result = await load({});
      if (request !== generation.current) return;
      const valid = new Set(result.groups.flatMap(g => g.questions.filter(q => q.batch).map(q => q.version)));
      const kept = Object.entries(draft.picks).filter(([key]) => valid.has(key));
      if (kept.length !== Object.keys(draft.picks).length) {
        setNotice(prev => [prev, "有题目已答或变更，相关草稿已移除。请核对记录。"].filter(Boolean).join(" "));
        update(Object.fromEntries(kept));
        setReview(false);
      }
      if (!result.groups.some(g => g.id === draft.filter && g.questions.length)) setFilter(draft.filter = "");
      setGroups(result.groups);
      setOffline(false);
    } catch { if (request === generation.current) setOffline(true); }
  }
  useEffect(() => {
    void refresh();
    const timer = setInterval(() => { if (!inflight.current) void refresh(); }, 12000);
    return () => { generation.current++; clearInterval(timer); };
  }, [host.id]);

  const open = (groups ?? []).filter(g => g.questions.length);
  const selected = open.map(g => ({ ...g, questions: g.questions.filter(q => q.batch && picks[q.version]) })).filter(g => g.questions.length);
  const count = selected.reduce((n,g) => n + g.questions.length, 0);
  const hidden = filter ? selected.filter(g => g.id !== filter).reduce((n,g) => n + g.questions.length, 0) : 0;
  const history = (groups ?? []).filter(g => g.receipts.length);
  const displayed = review ? selected : open.filter(g => !filter || g.id === filter);
  const jump = (id: string, version = "") => {
    setSingle(undefined);
    target.current = version;
    setFilter(draft.filter = id);
    setReview(false);
    if (!version) scroll.current?.scrollTo({ y: 0, animated: false });
  };
  async function submitSingle(affairId: string, askId: string) {
    if (inflight.current || !single || offline) return;
    inflight.current = true;
    generation.current++;
    setBusy(true);
    try {
      const result = await answer({ affairId, askId, ...single, button: true });
      setNotice(askId + " · " + result.text);
    } catch { setNotice("暂时无法确认，请刷新核对原题。"); }
    setSingle(undefined);
    await refresh();
    scroll.current?.scrollTo({ y: 0, animated: false });
    inflight.current = false;
    setBusy(false);
  }
  async function submit() {
    if (inflight.current || !count || !review || offline) return;
    inflight.current = true;
    generation.current++;
    setBusy(true);
    const remaining = { ...picks };
    const outcomes = await Promise.all(selected.map(async g => {
      const choices = g.questions.map(q => ({ id: q.id, version: q.version, text: picks[q.version] }));
      try {
        const r = await decide({ affairId: g.id, choices });
        if (r.ok) choices.forEach(q => delete remaining[q.version]);
        return g.title + " · " + r.text;
      } catch { return g.title + " · 暂时无法确认，请刷新核对。"; }
    }));
    update(remaining);
    setNotice(outcomes.join("\n"));
    setReview(false);
    setReceipts(true);
    scroll.current?.scrollTo({ y: 0, animated: false });
    await refresh();
    inflight.current = false;
    setBusy(false);
  }

  const row = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 } as const;
  const body = { color: c.foreground, fontSize: 15, lineHeight: 22 } as const;
  const muted = { color: c.foregroundMuted, fontSize: 13, lineHeight: 19 } as const;
  const heading = { ...body, fontWeight: "600" } as const;
  const box = { borderWidth: 1, borderColor: c.border, borderRadius: 12, gap: 10, padding: layout.compact ? 12 : 16 };
  const link = (text: string, onPress: () => void) =>
    <Pressable accessibilityRole="button" disabled={busy} onPress={onPress} style={{ paddingVertical: 9 }}>
      <Words style={{ color: c.accent, fontSize: 14 }}>{text}</Words>
    </Pressable>;
  const overLimit = selected.some(g => g.questions.length > 50);
  return <View style={{ flex: 1, backgroundColor: c.surface0 }}>
    <ScrollView ref={scroll} scrollEventThrottle={100}
      onScroll={e => { if (!review) draft.y = e.nativeEvent.contentOffset.y; }}
      onContentSizeChange={() => {
        if (restore.current && groups) { restore.current = false; scroll.current?.scrollTo({ y: draft.y, animated: false }); }
      }}
      contentContainerStyle={{ width: "100%", maxWidth: 880, alignSelf: "center", gap: 12, padding: layout.compact ? 12 : 22 }}>
      <View style={row}>
        <Words style={{ ...heading, fontSize: 20, flexGrow: 1 }}>{review ? "核对全部选择" : "待你决定 · " + open.reduce((n,g) => n + g.questions.length, 0)}</Words>
        {link("刷新", () => void refresh())}
      </View>
      {offline && <Words style={{ color: c.statusDanger }}>未能刷新，已保留选择。请联网后刷新再提交。</Words>}
      {!!notice && <Words accessibilityLiveRegion="polite" style={body}>{notice}</Words>}
      {!groups && !offline && <Words style={muted}>正在读取…</Words>}
      {!review && !!history.length && <View style={box}>
        {link(receipts ? "收起提交记录" : "查看提交记录", () => setReceipts(!receipts))}
        {receipts && history.map(g => <View key={g.id} style={{ gap: 4 }}>
          <Words style={heading}>{g.title}</Words>
          {g.receipts.slice().reverse().map(r => <Words key={r.seq} style={muted}>
            {r.ids.join("、")} · {r.sent ? "已送达，尚未核实执行" : "已记录，等待送达"}
          </Words>)}
        </View>)}
      </View>}
      {!review && open.length > 1 && <View style={row}>
        {[{ id: "", title: "全部" }, ...open].map(g => <ChoiceButton key={g.id} c={c} primary={filter === g.id} testID={"filter-" + g.id}
          text={g.title} disabled={busy} onPress={() => jump(g.id)} />)}
      </View>}
      {groups && !displayed.length && <Words style={muted}>{review ? "已移除全部选择。" : "没有待决定的问题。"}</Words>}
      {displayed.flatMap(g => [
        <View key={"group-" + g.id} style={row}>
          <Words style={{ ...heading, flexGrow: 1 }}>{g.title} · {g.questions.length} 项</Words>
          {!review && navigation && link("查看事项 ›", () => navigation.openWorkspace({ workspaceId: g.workspaceId, serverId: host.id }))}
        </View>,
        ...g.questions.map(q => {
          const choice = picks[q.version];
          // Collapse only the recommendation added by ask. Keep every line of the author's impact statement.
          const suffix = q.batch && q.recommend ? q.line.lastIndexOf("\n推荐：" + q.recommend + "。") : -1;
          return <View key={(review ? "review-" : "ask-") + q.version} testID={"ask-" + q.id}
            onLayout={e => {
              if (!review && target.current === q.version) {
                target.current = "";
                scroll.current?.scrollTo({ y: Math.max(0,e.nativeEvent.layout.y - 12), animated: false });
              }
            }}
            style={{ ...box, borderColor: choice ? c.accent : c.border }}>
            <Words style={heading}>{q.title}</Words>
            {review ? <>
              <Words style={body}>{choice}</Words>
              <View style={row}>{link("回原题修改", () => jump(g.id,q.version))}{link("移除选择", () => select(q.version,choice))}</View>
            </> : <>
              <Words style={muted}>{suffix > 0 && !details[q.version] ? q.line.slice(0, suffix) : q.line}</Words>
              {!q.batch && <Words style={muted}>需单独确认，已选的其他题会保留。</Words>}
              {q.batch ? <View style={row}>{q.options.map((text,i) =>
                <ChoiceButton key={i} c={c} primary={choice === text} testID={"pick-" + q.id + "-" + i} disabled={busy}
                  text={(choice === text ? "✓ " : "") + text + (q.recommend === text ? " · 建议" : "")} onPress={() => select(q.version,text)} />)}
              </View> : single?.version === q.version ? <>
                <Words style={heading}>你选择了「{single.text}」</Words>
                <View style={row}>{link("取消", () => setSingle(undefined))}
                  <ChoiceButton c={c} testID={"confirm-" + q.id} primary text="单独确认" disabled={busy || offline} onPress={() => void submitSingle(g.id, q.id)} />
                </View>
              </> : <View style={row}>{q.options.map((text,i) =>
                <ChoiceButton key={i} c={c} primary={false} testID={"single-" + q.id + "-" + i} disabled={busy}
                  text={text} onPress={() => setSingle({ version: q.version, text })} />)}
              </View>}
              <View style={row}>
                {suffix > 0 && link(details[q.version] ? "收起推荐理由" : "查看推荐理由", () =>
                  setDetails(prev => ({ ...prev, [q.version]: !prev[q.version] })))}
                {navigation ? link("去原事项另答 ›", () =>
                  navigation.openWorkspace({ workspaceId: g.workspaceId, serverId: host.id })) :
                  <Words style={muted}>可在原事项的进展页单独回答。</Words>}
              </View>
            </>}
          </View>;
        }),
      ])}
    </ScrollView>
    {!!(count || review) && <View style={{ gap: 6, borderTopWidth: 1, borderColor: c.border, padding: 12 }}>
      <Words style={body}>已选 {count} 项 · {selected.length} 条通知{!review && hidden ? " · 含其他事项 " + hidden + " 项" : ""}</Words>
      {overLimit && <Words style={muted}>每个事项一次最多 50 项，请先移除部分选择。</Words>}
      <View style={row}>
        {review && link("返回列表", () => { restore.current = true; setReview(false); })}
        <ChoiceButton c={c} primary testID="decisions-submit" disabled={busy || !count || (review && (offline || overLimit))}
          text={busy ? "提交中…" : review ? "确认提交 " + count + " 项" : "核对全部选择"}
          onPress={() => { if (review) void submit(); else { setSingle(undefined); setReview(true); scroll.current?.scrollTo({ y: 0, animated: false }); } }} />
      </View>
    </View>}
  </View>;
}
