import { Icon } from "@getpaseo/plugin/client/react-native";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { markOf, stateWord } from "../shared/bar";
import { STOP_REASON } from "../shared/card";
import { formatBrief } from "../shared/format";
import { whenOf } from "../shared/page";
import type { RunRecord } from "../shared/rpc";
import { ApprovalButton } from "./approval";
import type { Records } from "./records-data";
import { Button, useUi } from "./ui";

export type OpenRecord = (runId: string, node?: string) => void;

export function recordDuration(run: RunRecord, now: number) {
  if (run.durationMs !== null) return formatBrief(run.durationMs);
  const from = Date.parse(run.startedAt ?? "");
  const to = run.status === "starting" || run.status === "running" ? now : Date.parse(run.lastEventAt ?? "");
  return formatBrief(to - from);
}

function TodoRow({ run, now, onOpen }: { run: RunRecord; now: number; onOpen: OpenRecord }) {
  const ui = useUi();
  const mark = markOf(run);
  const gate = run.gate;
  const when = whenOf(run.lastEventAt, now);
  const label = gate ? "等你确认" : run.status === "lost" ? "失联" : "要核对步骤";
  const source = () => onOpen(run.runId, gate?.callId ?? STOP_REASON);
  return (
    <View style={{ flexDirection: "row", gap: 9, alignItems: "center" }}>
      <Icon name={mark.icon} color={ui.tone(mark.tone)} size={19} />
      <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
        <Text style={ui.styles.strong} numberOfLines={1}>
          <Text style={{ color: ui.tone(mark.tone) }}>{label}</Text>{" · "}{run.flowName ?? "流程"}
        </Text>
        <Text style={ui.styles.small} numberOfLines={2}>
          {gate ? gate.title : run.status === "lost" && when ? when + " 后没有新进展" : run.result}
          {run.host ? " · " + run.host : null}
        </Text>
      </View>
      {gate && !run.remote && gate.carrierAgentId
        ? <ApprovalButton runId={run.runId} callId={gate.callId} onUnavailable={source} />
        : <Button label={gate ? "看审批出处" : "看原因"} onPress={source} />}
    </View>
  );
}

function Recent({ runs, mobile, besideTodo, now, onOpen }: {
  runs: RunRecord[]; mobile: boolean; besideTodo: boolean; now: number; onOpen: OpenRecord;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const categories = new Map<RunRecord["status"], { run: RunRecord; count: number }>();
  for (const run of runs) {
    const found = categories.get(run.status);
    if (found) found.count++;
    else categories.set(run.status, { run, count: 1 });
  }
  const ordered = ["done", "failed", "stopped", "timeout", "lost", "unreadable"] as const;
  return (
    <View style={{ flexGrow: besideTodo ? 1 : undefined, flexBasis: besideTodo ? "47%" : undefined,
      minWidth: 0, gap: mobile ? 1 : 10, padding: mobile ? 0 : 16,
      borderWidth: mobile ? 0 : 1, borderColor: c.border, borderRadius: 12 }}>
      <View style={[ui.styles.row, { justifyContent: "space-between", gap: 6 }]}>
        <Text style={[ui.styles.strong, { fontSize: mobile ? 12 : 14 }]}>最近 {runs.length} 件</Text>
        <View style={[ui.styles.row, { gap: mobile ? 7 : 12, flexShrink: 1 }]}>
          {ordered.flatMap((status) => {
            const item = categories.get(status);
            if (!item) return [];
            const mark = markOf(item.run);
            return [<View key={status} style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
              <Icon name={mark.icon} size={12} color={ui.tone(mark.tone)} />
              <Text style={ui.styles.small}>{stateWord(item.run)} {item.count}</Text>
            </View>];
          })}
        </View>
      </View>
      {runs.length ? <View style={{ flexDirection: "row", gap: mobile ? 3 : 4 }}>
        {runs.map((run) => {
          const mark = markOf(run);
          return <Pressable key={run.runId} accessibilityRole="button"
            accessibilityLabel={[run.flowName, stateWord(run), whenOf(run.startedAt, now)].filter(Boolean).join(" · ")}
            onPress={() => onOpen(run.runId)}
            style={({ pressed }) => ({ flex: 1, height: mobile ? 29 : 24, justifyContent: "center", opacity: pressed ? 0.65 : 1 })}>
            <View style={{ height: mobile ? 11 : 17, borderRadius: 3, backgroundColor: ui.tone(mark.tone), opacity: 0.8 }} />
          </Pressable>;
        })}
      </View> : null}
    </View>
  );
}

export function RunSummaryPanel({ data, mobile, stacked, now, onOpen }: {
  data: Records; mobile: boolean; stacked: boolean; now: number; onOpen: OpenRecord;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const [expanded, setExpanded] = useState(false);
  const hasTodo = data.todo.length > 0;
  const sideBySide = hasTodo && !stacked;
  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: sideBySide ? "row" : "column", gap: sideBySide ? 16 : stacked && hasTodo ? 9 : 7 }}>
        {hasTodo ? (
          <View style={{ flex: sideBySide ? 1 : undefined, minWidth: 0, gap: 12, padding: mobile ? 11 : 16,
            borderWidth: 1, borderRadius: 12, borderColor: c.border, backgroundColor: ui.tint("warning", 0.07) }}>
            {(expanded ? data.todo : data.todo.slice(0, 2)).map((run) => <TodoRow key={run.runId} run={run} now={now} onOpen={onOpen} />)}
            {data.todo.length > 2 ? <Button small label={expanded ? "收起待办" : "查看全部 " + data.todo.length + " 项"} onPress={() => setExpanded(!expanded)} /> : null}
          </View>
        ) : <Text style={ui.styles.small}>暂时不用你处理</Text>}
        <Recent runs={data.recent} mobile={mobile} besideTodo={sideBySide} now={now} onOpen={onOpen} />
      </View>
      {data.active.length ? (
        <View style={{ gap: 4 }}>
          <Text style={ui.styles.strong}>在跑 {data.active.length}</Text>
          {data.active.map((run) => (
            <Pressable key={run.runId} accessibilityRole="button" onPress={() => onOpen(run.runId)}
              style={{ minHeight: mobile ? 44 : 36, flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={markOf(run).icon} size={16} color={c.accent} />
              <Text style={ui.styles.strong}>{run.flowName ?? "流程"}</Text>
              <Text style={[ui.styles.muted, { flex: 1 }]} numberOfLines={1}>{run.result}</Text>
              <Text style={ui.styles.small}>{recordDuration(run, now)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}
