import type { PaseoApi } from "@getpaseo/client";
import type { PluginOpenScreenInput, PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useFlowList } from "./data";
import { FlowDetail } from "./flow-detail";
import { FlowList } from "./flow-list";
import { changeRecordFilters, clearRunFilters, recordsCache, type RecordsCache } from "./records-data";
import { RunDetail } from "./run-detail";
import { RunList } from "./run-list";
import type { OpenRecord } from "./run-summary";
import { Button, UiProvider, useUi } from "./ui";

export const SCREEN_ID = "runs";

export interface SurfaceActions {
  openSettings(): void;
  openScreen(input: PluginOpenScreenInput): void;
  /** Opens the run in a workspace's 流程 tab. */
  openInWorkspace(workspaceId: string, runId: string, select: string | null): void;
  paseo: PaseoApi;
}

type Tab = "runs" | "flows";
export interface FlowHomeState {
  tab: Tab;
  catalogSearch: string;
  records: RecordsCache;
}

export const createFlowHomeState = (): FlowHomeState => ({ tab: "runs", catalogSearch: "", records: recordsCache() });

export function FlowHome({ state, onOpen, onOpenFlow, onSettings }: {
  state: FlowHomeState; onOpen: OpenRecord; onOpenFlow(name: string): void; onSettings(): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const [tab, setTab] = useState(state.tab);
  const [search, setSearch] = useState(state.catalogSearch);
  const [width, setWidth] = useState(ui.compact ? 390 : 1240);
  const flows = useFlowList();
  const mobile = width <= 690;
  const header = (total?: number, onLeave?: () => void) => (
    <View style={{ flexDirection: "row", gap: mobile ? 13 : 32, alignItems: "center", minHeight: mobile ? 60 : 78,
      borderBottomWidth: 1, borderColor: c.border }}>
      <Text accessibilityRole="header" style={[ui.styles.title, mobile ? { fontSize: 20 } : null]}>流程</Text>
      {(["runs", "flows"] as const).map((item) => {
        const selected = tab === item;
        const count = item === "runs" ? total : flows.data?.flows.length;
        const label = item === "runs" ? "运行记录" : "流程目录";
        return (
          <Pressable key={item} accessibilityRole="tab" accessibilityLabel={label} accessibilityState={{ selected }}
            onPress={() => { if (!selected) onLeave?.(); state.tab = item; setTab(item); }} style={{ alignSelf: "stretch", flexDirection: "row", alignItems: "center",
              marginBottom: -1, gap: mobile ? 4 : 7, borderBottomWidth: 3, borderBottomColor: selected ? c.accent : "transparent" }}>
            <Text style={{ fontSize: mobile ? 13 : 14, fontWeight: selected ? "600" : "400",
              color: selected ? c.foreground : c.foregroundMuted }}>{label}</Text>
            {count !== undefined ? <Text style={[ui.styles.small, { color: selected ? c.accent : c.foregroundMuted,
              backgroundColor: selected ? ui.tint("accent") : c.surface2, paddingHorizontal: mobile ? 4 : 7,
              borderRadius: 5, fontSize: mobile ? 11 : 12 }]}>{count}</Text> : null}
          </Pressable>
        );
      })}
      <Pressable accessibilityRole="button" accessibilityLabel="设置" onPress={onSettings}
        style={{ marginLeft: "auto", minHeight: 44, minWidth: 44, alignItems: "center", justifyContent: "center" }}>
        <Icon name="Settings" size={17} color={c.foregroundMuted} />
      </Pressable>
    </View>
  );
  return (
    <View style={ui.styles.screen} onLayout={(event) => setWidth(event.nativeEvent.layout.width)}>
      <View style={{ flex: 1, width: "100%", maxWidth: 1168, alignSelf: "center", paddingHorizontal: mobile ? 0 : 24 }}>
        {tab === "runs" ? <RunList cache={state.records} width={width} header={header} onOpen={onOpen} onSettings={onSettings} />
          : <FlowList data={flows.data} error={flows.error} mobile={mobile} search={search}
            header={header(state.records.data?.state === "ok" ? state.records.data.total : undefined)}
            onSearch={(value) => { state.catalogSearch = value; setSearch(value); }} onOpen={onOpenFlow} onSettings={onSettings} />}
      </View>
    </View>
  );
}

/**
 * The workspace of a run's agents: any agent the run asked carries orch-run=<runId>, and lives in
 * the caller's workspace. A directory query, so nothing gets loaded. Null for a run that asked no
 * agent, or one whose agents are gone.
 */
function useRunWorkspace(paseo: PaseoApi, runId: string): string | null {
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    paseo.agents
      .list({ filter: { labels: { "orch-run": runId } }, page: { limit: 1 } })
      .then((result) => {
        if (!cancelled) setWorkspaceId(result.entries[0]?.agent.workspaceId ?? null);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [paseo, runId]);
  return workspaceId;
}

function OneRun({ runId, node, actions, onBack, onOpenRun }: {
  runId: string; node: string | null; actions: SurfaceActions; onBack(): void; onOpenRun(runId: string): void;
}) {
  const workspaceId = useRunWorkspace(actions.paseo, runId);
  const [picked, setPicked] = useState<string | null>(node);
  return (
    <RunDetail
      runId={runId}
      initialSelect={node}
      onBack={onBack}
      onPick={setPicked}
      onOpenRun={onOpenRun}
      action={
        workspaceId ? (
          <Button icon="PanelsTopLeft" label="在 workspace 中打开" onPress={() => actions.openInWorkspace(workspaceId, runId, picked)} />
        ) : null
      }
    />
  );
}

/**
 * The sidebar screen: the list of runs, or one run. The run travels in the screen's params, so
 * going back, reloading or coming back from an agent lands on the same run. Read-only throughout.
 */
export function RunsSurface(props: PluginScreenProps & { actions: SurfaceActions; home: FlowHomeState }) {
  const { actions, home } = props;
  const runId = props.params.run ?? null;
  const flowName = props.params.flow ?? null;
  // A run opened from a flow's page goes back to that page, not to the list.
  const from = props.params.from ?? null;
  const go = (params: Record<string, string>) => actions.openScreen({ screenId: SCREEN_ID, params });
  return (
    <UiProvider props={props}>
      {runId !== null ? (
        <OneRun
          key={`${runId}:${props.params.node ?? ""}`}
          runId={runId}
          node={props.params.node ?? null}
          actions={actions}
          onBack={() => go(from ? { flow: from } : {})}
          onOpenRun={(run) => go(from ? { run, from } : { run })}
        />
      ) : flowName !== null ? (
        <FlowDetail name={flowName} onBack={() => go({})} onRuns={() => {
          home.tab = "runs";
          changeRecordFilters(home.records, { ...clearRunFilters(), flow: flowName });
          go({});
        }} />
      ) : (
        <FlowHome key={props.host.id} state={home} onOpen={(run, node) => go(node ? { run, node } : { run })}
          onOpenFlow={(flow) => go({ flow })} onSettings={actions.openSettings} />
      )}
    </UiProvider>
  );
}
