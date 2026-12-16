import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { markOf, stateWord } from "../shared/bar";
import { sortFlows, standing } from "../shared/flows";
import type { FlowRow } from "../shared/rpc";
import type { FlowList as FlowData } from "./data";
import { SearchBox } from "./run-filters";
import { startMinute } from "./run-list";
import { Banner, Button, useUi } from "./ui";

export function FlowList({ data, error, mobile, search, header, onSearch, onOpen, onSettings }: {
  data: FlowData | null; error: string | null; mobile: boolean; search: string; header: ReactNode;
  onSearch(value: string): void; onOpen(name: string): void; onSettings(): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const terms = search.toLowerCase().trim().split(/\s+/);
  const flows = data ? sortFlows(data.flows).filter(({ name, description }) =>
    terms.every((term) => (name + " " + description).toLowerCase().includes(term))) : [];
  return (
    <ScrollView style={ui.styles.screen} contentContainerStyle={{ paddingHorizontal: mobile ? 16 : 0, paddingBottom: 44, gap: 15 }} keyboardShouldPersistTaps="handled">
      {header}
      <View style={{ flexDirection: "row", maxWidth: 440, marginTop: mobile ? 0 : 7 }}>
        <SearchBox value={search} label="搜流程名、说明" height={mobile ? 44 : 36} onChange={onSearch} />
      </View>
      {data?.state === "fallback" ? (
        <Banner tone="warning" icon="TriangleAlert" title="只列得出跑过的流程">
          <Text style={ui.styles.small} selectable>{data.detail}</Text>
          <Button small label="设置 orchPath" onPress={onSettings} />
        </Banner>
      ) : null}
      {error || data?.runStatsIssue ? (
        <Banner tone="warning" icon="TriangleAlert" title={error && data ? "目录刷新失败，下面是上次读取的目录" : "流程统计暂不可用"}>
          <Text style={ui.styles.small} selectable>{error ?? data?.runStatsIssue}</Text>
        </Banner>
      ) : null}
      {!data && !error ? <Text style={ui.styles.muted}>正在读取流程目录……</Text> : null}
      {data && !flows.length ? <Text style={ui.styles.muted}>{search ? "没有符合条件的流程" : "没有读取到流程"}</Text> : null}
      {flows.length ? (
        <View style={{ borderWidth: mobile ? 0 : 1, borderColor: c.border, borderRadius: mobile ? 0 : 12, overflow: "hidden" }}>
          {mobile ? null : <View style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 16, gap: 14, height: 37, backgroundColor: c.surface1 }}>
            <Text style={[ui.styles.small, { width: 166 }]}>流程</Text>
            <Text style={[ui.styles.small, { flex: 1 }]}>说明</Text>
            <Text style={[ui.styles.small, { width: 102 }]}>最近结果</Text>
            <Text style={[ui.styles.small, { width: 104 }]}>开始日期</Text>
            <Text style={[ui.styles.small, { width: 64, textAlign: "right" }]}>运行</Text>
          </View>}
          {flows.map((flow) => <FlowLine key={flow.name + ":" + (flow.file ?? "")} flow={flow} mobile={mobile}
            statsAvailable={!data?.runStatsIssue} onOpen={onOpen} />)}
        </View>
      ) : null}
    </ScrollView>
  );
}

function FlowLine({ flow, mobile, statsAvailable, onOpen }: {
  flow: FlowRow; mobile: boolean; statsAvailable: boolean; onOpen(name: string): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const look = standing(flow);
  const run = flow.latest;
  const mark = run && !flow.error ? markOf({ status: run.status, gate: run.card?.gate }) : null;
  const label = flow.error ? look.label : !statsAvailable ? "统计未知" : run ? stateWord({ status: run.status, gate: run.card?.gate }) : look.label;
  const desc = [flow.error ?? flow.description, flow.origin === "seen" ? "只见于历史" : null,
    flow.problems.length ? "源码有问题" : null].filter(Boolean).join(" · ");
  const time = startMinute(run?.startedAt ?? null);
  const count = statsAvailable ? flow.runCount : "—";
  const status = <View style={{ width: mobile ? undefined : 102, flexDirection: "row", alignItems: "center", gap: 6 }}>
    {mark || flow.error || flow.problems.length > 0 ? <Icon name={mark?.icon ?? "TriangleAlert"} size={15} color={ui.tone(mark?.tone ?? look.tone)} /> : null}
    <Text style={ui.styles.small} numberOfLines={1}>{label}</Text>
  </View>;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={"查看流程 " + flow.name} onPress={() => onOpen(flow.name)}
      style={({ pressed }) => ({ minHeight: mobile ? 68 : 58, borderTopWidth: 1, borderTopColor: c.border, paddingHorizontal: mobile ? 2 : 16,
        backgroundColor: pressed ? c.surface2 : c.surface0, justifyContent: "center", gap: 4 })}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <Text style={[ui.styles.strong, { width: mobile ? undefined : 166, flex: mobile ? 1 : undefined }]} numberOfLines={1}>{flow.name}</Text>
        {mobile ? status : (
          <>
            <Text style={[ui.styles.muted, { flex: 1, minWidth: 0 }]} numberOfLines={1}>{desc || "—"}</Text>
            {status}
            <Text style={[ui.styles.small, { width: 104 }]}>{time}</Text>
            <Text style={[ui.styles.small, { width: 64, textAlign: "right" }]}>{count}</Text>
          </>
        )}
      </View>
      {mobile ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={[ui.styles.small, { flex: 1 }]}>{desc || time}</Text>
        <Text style={ui.styles.small}>{run ? time + " · " : ""}{count} 次</Text>
      </View> : null}
    </Pressable>
  );
}
