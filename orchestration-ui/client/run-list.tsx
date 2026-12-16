import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { Fragment, useRef, type ReactNode } from "react";
import { Pressable, Text, View, type ScrollView as NativeScrollView } from "react-native";
import { markOf, stateWord } from "../shared/bar";
import { formatDuration } from "../shared/format";
import { whenOf } from "../shared/page";
import type { RunChain, RunFilters, RunMember } from "../shared/rpc";
import { useNow } from "./data";
import { useRecords, type Records, type RecordsCache } from "./records-data";
import { FilterTags, RunFiltersBar } from "./run-filters";
import { recordDuration, RunSummaryPanel, type OpenRecord } from "./run-summary";
import { Banner, Button, useUi } from "./ui";

const RAIL_WIDTH = 195;
const RAIL_GAP = 34;
const COLS = { flow: 128, date: 106, duration: 102 };

export function startMinute(iso: string | null) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return "—";
  const pad = (value: number) => String(value).padStart(2, "0");
  return pad(date.getMonth() + 1) + "/" + pad(date.getDate()) + "  " + pad(date.getHours()) + ":" + pad(date.getMinutes());
}

function monthOf(iso: string | null) {
  const date = iso ? new Date(iso) : null;
  if (!date || !Number.isFinite(date.valueOf())) return "时间未知";
  return date.getFullYear() + " 年 " + (date.getMonth() + 1) + " 月";
}

function Highlight({ value, search }: { value: string; search: string }) {
  const ui = useUi();
  const terms = search.trim().toLowerCase().split(/\s+/).map((term) => term.replace(/^#(?=\d)/, "")).filter(Boolean);
  if (!terms.length) return value;
  const pattern = new RegExp("(" + terms.map((term) => term.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&")).join("|") + ")", "gi");
  return value.split(pattern).map((part, index) => index % 2
    ? <Text key={index} style={{ backgroundColor: ui.tint("accent"), color: ui.theme.colors.accent, fontWeight: "600" }}>{part}</Text>
    : part);
}

function RecordRow({ member, chain, expanded, nested, mobile, now, search, onOpen, onToggle }: {
  member: RunMember; chain?: RunChain; expanded?: boolean; nested?: boolean; mobile: boolean; now: number; search: string;
  onOpen: OpenRecord; onToggle?(): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const { run } = member;
  const mark = markOf(run);
  const word = stateWord(run);
  const showWord = run.status === "lost" || run.status === "timeout" || run.status === "unreadable";
  const number = /^#?\d+$/.test(run.inputLabel ?? "") ? "#" + run.inputLabel?.replace(/^#/, "") : null;
  const base = [number && !run.result.includes(number.slice(1)) ? number : null, run.result].filter(Boolean).join("  ");
  const result = [showWord && !base.startsWith(word) ? word : null, member.snippet, base, run.host].filter(Boolean).join(" · ");
  const flow = run.flowName ?? "—";
  const ordinal = nested || chain?.headIsLatest === false ? "第 " + member.ordinal + " 次" : null;
  const count = chain && !chain.complete ? "只找到 " + chain.count + " 次" : chain && chain.count > 1 ? chain.count + " 次" : null;
  const when = startMinute(run.startedAt);
  const duration = mobile || run.durationMs === null
    ? recordDuration(run, now)
    : run.durationMs < 1000 ? "<1 秒" : formatDuration(run.durationMs);
  const countWidth = chain?.complete ? 66 : 116;
  const inset = mobile ? 4 : 16;
  const gap = 12;

  return (
    <View style={{ opacity: member.matched ? 1 : 0.65, backgroundColor: nested || expanded ? c.surface1 : c.surface0,
      borderTopWidth: nested ? 0 : 1, borderTopColor: c.border }}>
      <Pressable accessibilityRole="button" accessibilityLabel={[word, flow, ordinal, result, when].filter(Boolean).join(" · ")}
        onPress={() => onOpen(run.runId)}
        style={({ pressed }) => ({ minHeight: mobile ? 66 : nested ? 46 : 58, justifyContent: "center", gap: 2,
          paddingHorizontal: inset, backgroundColor: pressed ? c.surface2 : "transparent" })}>
        <View style={{ flexDirection: "row", alignItems: "center", gap }}>
          <View style={{ flex: 1, flexDirection: "row", alignItems: "center", minWidth: 0, gap: mobile ? 7 : 9,
            paddingLeft: nested ? (mobile ? 13 : 20) : 0, paddingRight: count ? countWidth : 0 }}>
            {nested ? <View style={{ height: 14, width: 8, borderLeftWidth: 1, borderBottomWidth: 1, borderColor: c.border }} /> : null}
            <Icon name={mark.icon} color={ui.tone(mark.tone)} size={mobile || nested ? 15 : 17} />
            {ordinal ? <Text style={ui.styles.small}>{ordinal}</Text> : null}
            <Text numberOfLines={1} style={[ui.styles.text, { flex: 1, minWidth: 0, fontSize: nested ? 13 : 14, fontWeight: nested ? "400" : "500" }]}>
              <Highlight value={result} search={search} />
            </Text>
          </View>
          {mobile ? null : (
            <>
              <Text numberOfLines={1} style={[ui.styles.muted, { width: COLS.flow }]}><Highlight value={flow} search={search} /></Text>
              <Text style={[ui.styles.small, { width: COLS.date, fontVariant: ["tabular-nums"] }]}>{when}</Text>
              <Text numberOfLines={1} style={[ui.styles.small, { width: COLS.duration, textAlign: "right" }]}>{duration}</Text>
            </>
          )}
        </View>
        {mobile ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingLeft: nested ? 36 : 22 }}>
            <Text numberOfLines={1} style={[ui.styles.small, { flex: 1 }]}><Highlight value={flow + " · " + duration} search={search} /></Text>
            <Text style={ui.styles.small}>{when}</Text>
          </View>
        ) : null}
      </Pressable>
      {count && onToggle ? (
        <Pressable accessibilityRole="button" accessibilityLabel={count}
          accessibilityState={{ expanded }} onPress={onToggle}
          style={({ pressed }) => ({
            position: "absolute", right: mobile ? inset : inset + COLS.flow + COLS.date + COLS.duration + gap * 3,
            top: mobile ? 3 : 7, height: 44, minWidth: chain?.complete ? 55 : 100, justifyContent: "center",
            opacity: pressed ? 0.75 : 1,
          })}>
          <View style={{ flexDirection: "row", gap: 4, alignItems: "center", justifyContent: "center", alignSelf: "flex-end",
            minHeight: 26, borderRadius: 6, paddingHorizontal: 6, backgroundColor: expanded ? ui.tint("accent") : c.surface2 }}>
            <Text style={[ui.styles.small, expanded ? { color: c.accent } : null]}>{count}</Text>
            <Icon name={expanded ? "ChevronDown" : "ChevronRight"} size={13} color={expanded ? c.accent : c.foregroundMuted} />
          </View>
        </Pressable>
      ) : null}
    </View>
  );
}

function RailButton({ label, count, all, selected, onPress }: {
  label: string; count?: number; all?: boolean; selected: boolean; onPress(): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress}
      style={({ pressed }) => ({ minHeight: all ? 36 : 35, width: all ? RAIL_WIDTH : undefined, paddingHorizontal: 10,
        flexDirection: "row", gap: 6, alignItems: "center", borderRadius: 7,
        backgroundColor: selected ? ui.tint("accent") : pressed ? c.surface2 : "transparent" })}>
      {all ? <Icon name="List" size={15} color={selected ? c.accent : c.foregroundMuted} /> : null}
      <Text style={[ui.styles.text, { flex: 1, minWidth: 0, color: selected ? c.accent : c.foreground,
        fontWeight: selected ? "600" : "400", fontSize: 13 }]} numberOfLines={1}>{label}</Text>
      <Text style={ui.styles.small}>{count}</Text>
    </Pressable>
  );
}

export function RunList({ cache, width, header, onOpen, onSettings }: {
  cache: RecordsCache; width: number; header(total: number | undefined, onLeave: () => void): ReactNode; onOpen: OpenRecord; onSettings(): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const mobile = width <= 690;
  const rail = width > 1080;
  const records = useRecords(cache);
  const { data, filters, latest, error, pageError } = records;
  const globals = latest?.state === "ok" ? latest : data?.state === "ok" ? data : null;
  const facets = data?.state === "ok" ? data : globals;
  const now = useNow(Boolean(globals?.active.length), 10_000);
  const scroll = useRef<NativeScrollView>(null);
  const restore = useRef(cache.scroll);
  const position = useRef(cache.scroll);
  const horizontal = mobile ? 16 : 0;
  const scrollRange = useRef(0);
  const viewport = useRef(0);
  const restoreScroll = () => {
    if (restore.current <= 0 || viewport.current <= 0 || scrollRange.current <= viewport.current) return;
    scroll.current?.scrollTo({ y: Math.min(restore.current, scrollRange.current - viewport.current), animated: false });
    restore.current = 0;
  };
  const rememberPosition = () => {
    const webNode = ui.routes ? scroll.current?.getScrollableNode() : null;
    cache.scroll = typeof webNode?.scrollTop === "number" ? webNode.scrollTop : position.current;
  };
  const open: OpenRecord = (runId, node) => {
    rememberPosition();
    onOpen(runId, node);
  };
  const change = (next: RunFilters) => {
    records.setFilters(next);
    restore.current = 0;
    position.current = 0;
    scroll.current?.scrollTo({ y: 0, animated: false });
  };
  let month = "";
  const fresh = data?.state === "ok" && globals && globals.snapshot !== data.snapshot;
  const filtered = Boolean(filters.flow || filters.status || filters.affair || filters.text.trim() || filters.from !== undefined || filters.until !== undefined);
  return (
    <ScrollView ref={scroll} style={ui.styles.screen} contentContainerStyle={{ paddingBottom: 44 }}
      stickyHeaderIndices={[2]} keyboardShouldPersistTaps="handled" scrollEventThrottle={32}
      onLayout={(event) => { viewport.current = event.nativeEvent.layout.height; restoreScroll(); }}
      onContentSizeChange={(_width, height) => { scrollRange.current = height; restoreScroll(); }}
      onScroll={({ nativeEvent }) => {
        const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
        position.current = contentOffset.y;
        if (!pageError && contentSize.height - contentOffset.y - layoutMeasurement.height < 240) void records.more();
      }}>
      <View style={{ paddingHorizontal: horizontal }}>{header(globals?.total, rememberPosition)}</View>
      <View style={{ paddingHorizontal: horizontal, paddingTop: mobile ? 14 : 22, paddingBottom: mobile ? 8 : 16, gap: 10 }}>
        {error ? (
          <Banner tone="warning" icon="TriangleAlert" title={data?.state === "ok" ? "刷新失败，下面是上次读取的运行记录" : "读不到运行记录"}>
            {data?.state === "ok" ? <Text style={ui.styles.small}>{whenOf(new Date(data.asOf).toISOString(), now)} · {data.total} 次</Text> : null}
            <Text style={ui.styles.small} selectable>{error}</Text>
            <Button small label="重试" onPress={records.refresh} />
          </Banner>
        ) : null}
        {fresh ? <View style={[ui.styles.row, { justifyContent: "space-between" }]}>
          <Text style={ui.styles.small}>运行记录有更新</Text>
          <Button small label="刷新列表" onPress={records.refresh} />
        </View> : null}
        {globals ? <RunSummaryPanel data={globals} mobile={mobile} stacked={width <= 880} now={now} onOpen={open} /> : null}
      </View>
      <View style={{ backgroundColor: c.surface0, paddingTop: 4, paddingBottom: mobile ? 8 : 12,
        paddingHorizontal: horizontal, flexDirection: "row", gap: RAIL_GAP }}>
        {rail ? <RailButton label="全部运行" count={facets?.total} all selected={!filters.flow}
          onPress={() => change({ ...filters, flow: undefined })} /> : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          <RunFiltersBar data={facets} filters={filters} rail={rail} mobile={mobile} onChange={change} />
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: RAIL_GAP, paddingHorizontal: horizontal }}>
        {rail ? <View style={{ width: RAIL_WIDTH, gap: 2 }}>
          {facets?.flowTotals.length ? <Text style={[ui.styles.small, { marginTop: 4, marginBottom: 3, marginLeft: 10 }]}>按流程</Text> : null}
          {facets?.flowTotals.map(({ value, label, count }) => (
            <RailButton key={value} label={label} count={count} selected={filters.flow === value}
              onPress={() => change({ ...filters, flow: value })} />
          ))}
        </View> : null}
        <View style={{ flex: 1, minWidth: 0 }}>
          {!data && !error ? <Text style={ui.styles.muted}>正在读取运行记录……</Text> : null}
          {data && data.state !== "ok" ? (
            <Banner tone={data.state === "missing" ? "neutral" : "warning"} icon="FolderX"
              title={data.state === "missing" ? "还没有运行记录" : "读不到运行记录"}>
              <Text style={ui.styles.small} selectable>{data.detail}</Text>
              <Button small label="设置" onPress={onSettings} />
            </Banner>
          ) : null}
          {data?.state === "ok" ? (
            <>
              <FilterTags data={data} filters={filters} onChange={change} />
              {data.chains.length ? (
                <View style={{ borderWidth: mobile ? 0 : 1, borderColor: c.border, borderRadius: mobile ? 0 : 12, overflow: "hidden" }}>
                  {mobile ? null : <View style={{ height: 37, paddingHorizontal: 16, gap: 12, alignItems: "center",
                    backgroundColor: c.surface1, flexDirection: "row" }}>
                    <Text style={[ui.styles.small, { flex: 1 }]}>
                      结果{filtered ? "" : " · " + data.matchedChains + " 件 · " + data.matchedRuns + " 次"}
                    </Text>
                    <Text style={[ui.styles.small, { width: COLS.flow }]}>流程</Text>
                    <Text style={[ui.styles.small, { width: COLS.date }]}>开始时间 ↓</Text>
                    <Text style={[ui.styles.small, { width: COLS.duration, textAlign: "right" }]}>用时</Text>
                  </View>}
                  {data.chains.map((chain) => {
                    const thisMonth = monthOf(chain.head.run.startedAt);
                    const boundary = month && month !== thisMonth;
                    month = thisMonth;
                    const expanded = cache.expanded.get(chain.key) ?? Boolean(chain.members);
                    const members = cache.members.get(chain.key) ?? chain.members;
                    const memberError = records.memberErrors[chain.key];
                    return <Fragment key={chain.key}>
                      {boundary ? <Text style={[ui.styles.small, { backgroundColor: c.surface1, paddingHorizontal: 16, paddingVertical: 7 }]}>{thisMonth}</Text> : null}
                      <RecordRow member={chain.head} chain={chain} expanded={expanded} mobile={mobile} now={now}
                        search={filters.text} onOpen={open} onToggle={() => records.toggle(chain)} />
                      {expanded ? (
                        members ? members.filter(({ run }) => run.runId !== chain.head.run.runId).map((member) =>
                          <RecordRow key={member.run.runId} member={member} nested mobile={mobile} now={now} search={filters.text} onOpen={open} />)
                          : <View style={{ padding: 12, gap: 5 }}>
                            <Text style={ui.styles.small}>{memberError || "正在读取运行……"}</Text>
                            {memberError ? <Button small label="重试" onPress={() => void records.loadMembers(chain)} /> : null}
                          </View>
                      ) : null}
                    </Fragment>;
                  })}
                </View>
              ) : <Text style={[ui.styles.muted, { paddingTop: 32, textAlign: "center" }]}>
                {data.total ? "没有符合条件的运行" : "还没有运行记录"}
              </Text>}
              {data.next !== null && <View style={{ alignItems: "center", gap: 6, paddingTop: 15 }}>
                {pageError ? <Text style={ui.styles.small}>{pageError}</Text> : null}
                <Button label={pageError ? "重试加载" : "加载更多"} onPress={() => void records.more()} />
              </View>}
            </>
          ) : null}
        </View>
      </View>
    </ScrollView>
  );
}
