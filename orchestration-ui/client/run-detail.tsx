import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { reusedLead } from "../shared/detail";
import { cardSentence, markOf } from "../shared/bar";
import { cardOf, STOP_REASON } from "../shared/card";
import { buildGraph, END, hero, inputLabel, START } from "../shared/graph";
import { runStatus } from "../shared/run";
import { useNow, useResultSummary, useRun, useRunHistory, type RunSnapshot } from "./data";
import { Drawer } from "./drawer";
import { eventRecord, EventsView } from "./events-view";
import { GraphView } from "./graph-view";
import { ResizableDrawer } from "./resize";
import { RunHistory, RunOverview } from "./run-overview";
import { TimelineView } from "./timeline-view";
import { Banner, LinkButton, ProvideUi, useUi } from "./ui";

type Tab = "graph" | "timeline" | "events";

function endTime(at: string) {
  const date = new Date(at);
  if (!Number.isFinite(date.valueOf())) return "时间未知";
  const formatted = new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).format(date);
  return formatted;
}

export function RunDetail({
  runId, initialSelect = null, onBack, onPick, onOpenRun, action,
}: {
  runId: string;
  initialSelect?: string | null;
  onBack(): void;
  /** Told whenever the person selects a node, so the place can be kept. */
  onPick?(key: string): void;
  onOpenRun?(runId: string): void;
  /** Shown beside the back link: another place to open this run. */
  action?: ReactNode;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const snap = useRun(runId);
  const run = snap.run;
  const summary = useResultSummary(runId, !snap.polling && run.end !== null);
  const history = useRunHistory(runId, Boolean(run.start?.resumeOf));
  const now = useNow(snap.polling);
  const status = runStatus(run, now, snap.staleMs, snap.process);
  const [tab, setTab] = useState<Tab | null>(null);
  const [picked, setPicked] = useState(initialSelect === STOP_REASON ? null : initialSelect);
  const [drawerOpen, setDrawerOpen] = useState(initialSelect !== null && initialSelect !== STOP_REASON);
  const [eventIndex, setEventIndex] = useState<number | null>(null);
  const [legend, setLegend] = useState(false);
  const [containerWidth, setContainerWidth] = useState(1200);
  const scroll = useRef<NativeScrollView>(null);
  const evidenceTop = useRef(0);
  const scrollToEvidence = useRef(false);
  const focusReason = useRef(initialSelect === STOP_REASON);
  const compact = ui.compact || containerWidth < 860;
  const top = run.start ? hero(run, status, now, { proc: snap.process, staleMs: snap.staleMs }) : null;
  const card = cardOf(runId, run, status, now, { proc: snap.process });
  const mark = card ? markOf(card) : null;
  const selected = picked ?? top?.select ?? START;
  const needGraph = drawerOpen || tab === "graph" || tab === "timeline";
  // The run is folded in place; version is what says it changed.
  const graph = useMemo(() => needGraph ? buildGraph(run, status, now) : null, [needGraph, run, snap.version, status, now]);
  const lead = useMemo(() => graph ? reusedLead(graph) : null, [graph]);
  const select = useCallback((key: string) => {
    setEventIndex(null);
    setPicked(key);
    setDrawerOpen(true);
    onPick?.(key);
  }, [onPick]);
  const selectEvent = (index: number) => {
    setEventIndex(index);
    setDrawerOpen(true);
  };
  const selectSource = (seq: number) => {
    const index = snap.events.findIndex((event) => eventRecord(event)?.seq === seq);
    if (index >= 0) selectEvent(index);
  };
  const choose = (next: Tab) => {
    if (!tab) scrollToEvidence.current = true;
    if (tab === next) setTab(null);
    else {
      setTab(next);
      if (tab) scroll.current?.scrollTo({ y: evidenceTop.current, animated: true });
    }
  };
  const ready = snap.loaded && (run.start !== null || run.eventCount > 0);
  const drawer = ready && drawerOpen && graph ? (
    <Drawer selected={selected} run={run} events={snap.events} eventIndex={eventIndex} graph={graph}
      status={status} now={now} proc={snap.process} staleMs={snap.staleMs} runId={runId} onSelect={select} />
  ) : null;

  const contextLabel = summary?.contextLabel ?? (run.start?.affair ? null : run.start?.flow.name ?? runId);
  const contextTitle = summary?.contextTitle ?? run.start?.affair?.label ?? inputLabel(run.start);
  const timestamp = run.end ? endTime(run.end.at) : null;
  const entries: Array<{ tab: Tab; label: string; icon: string; count: string }> = [
    { tab: "graph", label: "流程图", icon: "GitBranch", count: `${run.start?.flow.phases.length ?? 0} 个预设阶段` },
    { tab: "timeline", label: "时间线", icon: "List", count: `${[...run.calls.values()].filter((call) => call.startedAt).length} 次调用` },
    { tab: "events", label: "事件原文", icon: "FileText", count: `${snap.events.length} 条` },
  ];
  const inputCount = run.start?.input && typeof run.start.input === "object" ? Object.keys(run.start.input).length : null;

  return (
    <View style={ui.styles.screen} onLayout={(event) => setContainerWidth(event.nativeEvent.layout.width)}>
      <View style={{ flex: 1, flexDirection: "row", minWidth: 0 }}>
        <ScrollView ref={scroll} style={[ui.styles.screen, { minWidth: 0 }]} contentContainerStyle={{ paddingBottom: 28 }}>
          <View style={{ width: "100%", maxWidth: compact ? 680 : 1136, alignSelf: "center", paddingHorizontal: compact ? 16 : 36, gap: compact ? 13 : 16 }}>
            <View style={{ flexDirection: "row", alignItems: "center", alignContent: "center", gap: compact ? 8 : 12, flexWrap: "wrap", minHeight: compact ? 44 : 56 }}>
              <Pressable accessibilityRole="button" accessibilityLabel="返回流程" onPress={onBack}
                style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                <Icon name="ArrowLeft" size={16} color={c.foregroundMuted} />
                <Text style={ui.styles.muted}>流程</Text>
              </Pressable>
              {ready && contextLabel ? (
                <>
                  <Text style={ui.styles.muted}>/</Text>
                  <Text style={[ui.styles.strong, { flexShrink: 1 }]} numberOfLines={1}>{contextLabel}</Text>
                </>
              ) : null}
              {ready && timestamp ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginLeft: "auto" }}>
                  <Icon name="History" size={15} color={c.foregroundMuted} />
                  <Text style={compact ? ui.styles.small : ui.styles.muted}>{timestamp}</Text>
                </View>
              ) : null}
              {action}
            </View>
            <Notices snap={snap} />
            {!snap.loaded ? <Text style={ui.styles.muted}>正在读取……</Text> : null}
            {ready ? (
              <>
                {contextTitle ? <Text style={[ui.styles.text, { fontSize: compact ? 16 : 17, lineHeight: 23 }]} selectable>{contextTitle}</Text> : null}
                {card && mark ? (
                  <View style={[ui.styles.row, { gap: 6 }]}>
                    <Icon name={mark.icon} size={14} color={ui.tone(mark.tone)} />
                    <Text style={[ui.styles.small, { color: ui.tone(mark.tone) }]}>{cardSentence(card, now)}</Text>
                  </View>
                ) : null}
                <View style={{ gap: compact ? 13 : 16 }} onLayout={(event) => {
                  if (!focusReason.current) return;
                  focusReason.current = false;
                  scroll.current?.scrollTo({ y: Math.max(0, event.nativeEvent.layout.y - 35), animated: false });
                }}>
                  <RunOverview run={run} status={status} now={now} top={top} card={card} summary={summary} compact={compact} onSource={selectSource} onSelect={select} />
                </View>
                {history ? <RunHistory history={history} runId={runId} run={run} status={status} now={now} onOpenRun={onOpenRun} /> : null}
                <View
                  style={{ borderTopWidth: 1, borderTopColor: c.border, paddingTop: 13, marginTop: compact ? 2 : 14, gap: 12 }}
                  onLayout={(event) => {
                    evidenceTop.current = event.nativeEvent.layout.y;
                    if (scrollToEvidence.current) {
                      scrollToEvidence.current = false;
                      scroll.current?.scrollTo({ y: evidenceTop.current, animated: true });
                    }
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 17 : 28, flexWrap: "wrap", paddingHorizontal: compact ? 3 : 12 }}>
                    {entries.map((entry, index) => (
                      <View key={entry.tab} style={{ flexDirection: "row", alignItems: "center", gap: compact ? 17 : 28, marginLeft: !compact && index === 2 ? "auto" : undefined }}>
                        {index === 2 ? (
                          <EvidenceButton icon="SlidersHorizontal" label="输入" count={inputCount === null ? "未知" : `${inputCount} 项`} onPress={() => select(START)} />
                        ) : null}
                        <EvidenceButton icon={entry.icon} label={entry.label} count={entry.count} open={tab === entry.tab} onPress={() => choose(entry.tab)} />
                      </View>
                    ))}
                  </View>
                  {tab && tab !== "events" ? (
                    <View style={{ alignItems: "flex-end" }}>
                      <LinkButton icon="CircleHelp" label={legend ? "收起图例" : "图例"} onPress={() => setLegend(!legend)} />
                    </View>
                  ) : null}
                  {tab === "graph" && graph ? (
                    <GraphView graph={graph} run={run} status={status} selected={selected} follow={picked !== null || selected !== END} lead={lead} legend={legend} onSelect={select} />
                  ) : null}
                  {tab === "timeline" && graph ? (
                    <TimelineView graph={graph} run={run} status={status} selected={selected} lead={lead} legend={legend} onSelect={select} />
                  ) : null}
                  {tab === "events" ? <EventsView events={snap.events} run={run} now={now} onOpenEvent={selectEvent} /> : null}
                </View>
              </>
            ) : snap.loaded && snap.state === "ok" ? (
              <Banner tone="neutral" icon="Hourglass" title="刚开始">
                <Text style={ui.styles.text}>第一条记录还没写完，这里会自动刷新。</Text>
              </Banner>
            ) : null}
          </View>
        </ScrollView>
        {!compact && drawer ? (
          <ResizableDrawer containerWidth={containerWidth}>
            <View style={{ gap: 12 }}>
              <View style={{ alignItems: "flex-end" }}><LinkButton icon="X" label="关闭详情" onPress={() => setDrawerOpen(false)} /></View>
              {drawer}
            </View>
          </ResizableDrawer>
        ) : null}
      </View>
      {compact ? (
        <Modal title="详情" open={drawer !== null} onOpenChange={setDrawerOpen}>
          <Modal.Content><ProvideUi ui={ui}>{drawer}</ProvideUi></Modal.Content>
        </Modal>
      ) : null}
    </View>
  );
}

function EvidenceButton({ icon, label, count, open, onPress }: {
  icon: string; label: string; count: string; open?: boolean; onPress(): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label}
      accessibilityState={open === undefined ? undefined : { expanded: open }} onPress={onPress}
      style={{ flexDirection: "row", gap: 6, alignItems: "center", minHeight: 32 }}>
      <Icon name={icon} size={16} color={open ? c.accent : c.foregroundMuted} />
      <Text style={[ui.styles.text, open ? { color: c.accent } : null]}>{label}</Text>
      <Text style={ui.styles.small}>{count}</Text>
    </Pressable>
  );
}

function Notices({ snap }: { snap: RunSnapshot }) {
  const ui = useUi();
  return (
    <>
      {snap.error ? (
        <Banner tone="danger" icon="TriangleAlert" title="刷新失败，下面是上一次读到的内容">
          <Text style={ui.styles.muted} selectable>{snap.error}</Text>
        </Banner>
      ) : null}
      {snap.loaded && snap.state !== null && snap.state !== "ok" ? (
        <Banner tone="danger" icon="TriangleAlert" title={snap.state === "missing" ? "找不到这次流程的文件" : "读不了这次流程"}>
          <Text style={ui.styles.text} selectable>{snap.detail}</Text>
        </Banner>
      ) : null}
    </>
  );
}
