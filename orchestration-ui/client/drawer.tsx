import type { ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import {
  activity,
  archiveLine,
  byLabel,
  EFFECTS_LABEL,
  formatDuration,
  formatShort,
  formatTime,
  formatCost,
  GATE_OUTCOME_LABEL,
} from "../shared/format";
import { inputGroups, replayedStage } from "../shared/detail";
import { callMarks, pathLabel, returnedFor, REUSED, stopLine } from "../shared/fixes";
import { callTitle, headline, nodeState, shortModel, START, END, visitState, type Graph, type GraphVisit } from "../shared/graph";
import { wakeLine } from "../shared/wake";
import {
  caveatsOf,
  runCost,
  costUncounted,
  gateVerdict,
  hasUncountedCodex,
  ms,
  phaseTitle,
  pendingGateCalls,
  type CallState,
  type Fix,
  processGone,
  type ProcessCheck,
  type RunState,
  type RunStatus,
} from "../shared/run";
import { GATE_TONE, KIND_LOOK, NODE_LOOK, VISIT_LOOK } from "./looks";
import { AffairLink } from "./affair";
import { ApprovalButton } from "./approval";
import { eventRecord } from "./events-view";
import { Json, Value } from "./value";
import { AgentRef, Badge, Block, CopyButton, Fact, Fold, LinkButton, OpenAgent, useUi, type Tone } from "./ui";

// What the selected node says, in the order a person asks: what came of it, who did it, what it
// cost, whether its limits held, where to look further. The prompt, schema and raw JSON are folded
// evidence at the bottom.

/** Grants that let a run act for a person or destroy something; worth a second look. */
const WIDE_GRANTS = new Set(["archive", "gate:allow", "gate:deny"]);

export interface DrawerProps {
  selected: string;
  run: RunState;
  events: readonly unknown[];
  eventIndex?: number | null;
  graph: Graph;
  status: RunStatus;
  now: number;
  proc: ProcessCheck | null;
  staleMs: number;
  runId: string;
  onSelect(key: string): void;
}

export function Drawer(props: DrawerProps) {
  const { selected, run, graph, events, eventIndex } = props;
  if (eventIndex != null) return <RawEvent value={events[eventIndex]} onSelect={props.onSelect} />;
  if (selected === START) return <StartDrawer {...props} />;
  if (selected === END) return <EndDrawer {...props} />;
  const group = graph.groups.get(selected);
  if (group) return <GroupDrawer {...props} calls={group} />;
  const visit = graph.visits.find((candidate) => candidate.key === selected);
  if (visit) return <VisitDrawer {...props} visit={visit} />;
  const call = run.calls.get(selected);
  if (call) return <CallDrawer {...props} call={call} />;
  return <Empty />;
}

function RawEvent({ value, onSelect }: { value: unknown; onSelect(key: string): void }) {
  const ui = useUi();
  if (value === undefined) return <Text style={ui.styles.muted}>这条事件读不到。</Text>;
  const event = eventRecord(value);
  const seq = typeof event?.seq === "number" ? ` · ${event.seq}` : "";
  const target = typeof event?.callId === "string" ? event.callId : event?.kind === "run.start" ? START : event?.kind === "run.end" ? END : null;
  return (
    <View style={{ gap: 10 }}>
      <Head title={`事件原文${seq}`}>
        <CopyButton label="复制全文" text={JSON.stringify(value, null, 2)} />
        {target ? <LinkButton icon="PanelRight" label="查看详情" onPress={() => onSelect(target)} /> : null}
      </Head>
      <Json value={value} />
    </View>
  );
}

function Empty() {
  const ui = useUi();
  return <Text style={ui.styles.muted}>点图上的节点看详情。</Text>;
}

function Head({ title, children }: { title: string; children?: ReactNode }) {
  const ui = useUi();
  return (
    <View style={{ gap: 4 }}>
      <Text style={[ui.styles.heading, { fontSize: 17 }]} selectable>
        {title}
      </Text>
      {children ? <View style={[ui.styles.row, { gap: 6 }]}>{children}</View> : null}
    </View>
  );
}

function Sec({ label, children }: { label: string; children: ReactNode }) {
  const ui = useUi();
  return (
    <View style={{ gap: 6 }}>
      <Text style={[ui.styles.small, { fontWeight: "700" }]}>{label}</Text>
      {children}
    </View>
  );
}

function Box({ tone, children }: { tone?: Tone; children: ReactNode }) {
  const ui = useUi();
  const c = ui.theme.colors;
  return (
    <View
      style={{
        borderWidth: 1,
        borderColor: tone ? ui.tone(tone) : c.border,
        backgroundColor: tone ? ui.tint(tone, 0.1) : c.surface1,
        borderRadius: 8,
        padding: 10,
        gap: 6,
      }}
    >
      {children}
    </View>
  );
}

function Pill({ tone, label }: { tone: Tone; label: string }) {
  const ui = useUi();
  return (
    <View style={{ backgroundColor: ui.tint(tone, 0.16), borderRadius: 999, paddingHorizontal: 8, paddingVertical: 1 }}>
      <Text style={{ color: tone === "neutral" ? ui.theme.colors.foregroundMuted : ui.tone(tone), fontSize: 12, fontWeight: "700" }}>
        {label}
      </Text>
    </View>
  );
}

function Meta({ text }: { text: string }) {
  const ui = useUi();
  return <Text style={ui.styles.small}>{text}</Text>;
}

/** Label and value in two columns. */
function Kv({ rows }: { rows: Array<[string, ReactNode] | null> }) {
  const ui = useUi();
  return (
    <View style={{ gap: 4 }}>
      {rows.map((row) =>
        row ? (
          <View key={row[0]} style={{ flexDirection: "row", gap: 10, alignItems: "flex-start" }}>
            <Text style={[ui.styles.muted, { width: 64 }]}>{row[0]}</Text>
            <View style={{ flex: 1, minWidth: 0 }}>
              {typeof row[1] === "string" ? (
                <Text style={ui.styles.text} selectable>
                  {row[1]}
                </Text>
              ) : (
                row[1]
              )}
            </View>
          </View>
        ) : null,
      )}
    </View>
  );
}

// ---- the run's two ends -----------------------------------------------------------------

function StartDrawer({ run, now, proc, runId, events }: DrawerProps) {
  const ui = useUi();
  const start = run.start;
  const caveats = caveatsOf(run);
  if (!start) return <Empty />;
  const raw = events.find((event) => eventRecord(event)?.kind === "run.start");
  // As run.end counts them: calls that had an agent this time (one agent may serve several rounds).
  const agents = run.end?.cost?.agentCount ?? [...run.calls.values()].filter((call) => call.agentId !== null && !call.reused).length;
  return (
    <View style={{ gap: 16 }}>
      <Head title={start.flow.name} />
      {start.affair ? <AffairLink affair={start.affair} /> : null}
      <Sec label="输入">
        <Box>
          <Inputs value={start.input} schema={start.flow.inputs} />
        </Box>
      </Sec>
      {caveats.length > 0 ? (
        <Fold label={`没被强制的约束 · ${caveats.length}`} hint="只靠 prompt 或 agent 自觉，运行时保证不了">
          {caveats.map((text) => (
            <Box key={text} tone="warning">
              <Text style={ui.styles.text} selectable>
                {text}
              </Text>
            </Box>
          ))}
        </Fold>
      ) : null}
      <Logs run={run} now={now} />
      <Fold label="流程详情（证据）">
        <View style={[ui.styles.card, { gap: 6 }]}>
          <Fact label="开始">{formatTime(run.startedAt, now)}</Fact>
          <Fact label="agent">{`${agents} 个`}</Fact>
          <Fact label="发起方">
            {start.caller ? <AgentRef agentId={start.caller} remote={false} /> : <Text style={ui.styles.text}>终端（没有发起方 agent）</Text>}
          </Fact>
          <Fact label="主机">{start.host ?? "本机"}</Fact>
          <Fact label="运行进程">{processText(run, proc)}</Fact>
          <Fact label="权限">
            {start.flow.grants.length === 0 ? (
              <Text style={ui.styles.text}>没有声明</Text>
            ) : (
              <View style={ui.styles.row}>
                {start.flow.grants.map((grant) => (
                  <Badge key={grant} tone={WIDE_GRANTS.has(grant) ? "warning" : "neutral"} label={grant} />
                ))}
              </View>
            )}
          </Fact>
          {start.cwd ? <Fact label="工作目录">{start.cwd}</Fact> : null}
          {start.source ? <Fact label="flow 文件">{start.source}</Fact> : null}
          <Fact label="流程 id">
            <View style={ui.styles.row}>
              <Text style={ui.styles.mono} selectable>
                {run.runId ?? runId}
              </Text>
              <CopyButton text={run.runId ?? runId} />
            </View>
          </Fact>
        </View>
      </Fold>
      {raw !== undefined ? <Fold label="run.start 原文">
        <View style={ui.styles.row}><CopyButton label="复制全文" text={JSON.stringify(raw, null, 2)} /></View>
        <Json value={raw} />
      </Fold> : null}
    </View>
  );
}

function Inputs({ value, schema }: { value: unknown; schema: unknown }) {
  const ui = useUi();
  const groups = inputGroups(value, schema);
  if (!groups?.length) return <Value value={value} schema={schema} />;
  return groups.map(({ label, rows }) => (
    <View key={label} style={{ gap: 9, marginBottom: 8 }}>
      <Text style={ui.styles.heading}>{label}</Text>
      {rows.map(({ key, description, present, knownDefault, value }) => {
        const raw = typeof value === "string" ? value : JSON.stringify(value, null, 2);
        const folded = value !== null && typeof value === "object" ||
          typeof value === "string" && (value.length > 100 || value.includes("\n") || /^[\s]*[\[{]/.test(value));
        return (
          <View key={key} style={{ gap: 2 }}>
            {folded && raw !== undefined ? (
              <Fold label={key}>
                <Block text={raw} />
                <CopyButton text={raw} label="复制原值" />
              </Fold>
            ) : (
              <View style={[ui.styles.row, { flexWrap: "wrap" }]}>
                <Text style={ui.styles.strong}>{key}</Text>
                {present || knownDefault ? <Text selectable style={[ui.styles.text, { flexShrink: 1 }]}>{raw === "" ? "空字符串" : raw}</Text> : null}
              </View>
            )}
            {description ? <Text style={ui.styles.small} selectable>{description}</Text> : null}
          </View>
        );
      })}
    </View>
  ));
}

function processText(run: RunState, proc: ProcessCheck | null): string {
  const start = run.start!;
  if (start.pid === null) return "没有记录（写这个文件的运行时版本还不记 pid）";
  const where = `pid ${start.pid}${start.hostname ? ` · ${start.hostname}` : ""}`;
  if (run.end) return where;
  if (proc) return `${where} · ${proc.alive ? "占位文件有更新" : proc.gone === false ? "占位文件已过期（进程还在，可能是 pid 被复用）" : "已退出"}`;
  return `${where} · 不在这台主机上，查不了`;
}

function Logs({ run, now }: { run: RunState; now: number }) {
  const ui = useUi();
  if (run.logs.length === 0) return null;
  const warns = run.logs.filter((log) => log.level === "warn").length;
  const errors = run.logs.filter((log) => log.level === "error").length;
  const counts = [warns ? `${warns} 条警告` : null, errors ? `${errors} 条错误` : null].filter(Boolean).join("，");
  return (
    <Fold label={`flow 写的日志 ${run.logs.length} 条`} hint={counts || undefined} initiallyOpen={errors > 0}>
      <View style={[ui.styles.card, { gap: 4 }]}>
        {run.logs.map((log, index) => (
          <View key={index} style={{ flexDirection: "row", gap: 8 }}>
            <Text style={ui.styles.small}>{formatTime(log.at, now)}</Text>
            <Text
              style={{
                color: log.level === "error" ? ui.tone("danger") : log.level === "warn" ? ui.tone("warning") : ui.theme.colors.foreground,
                fontSize: 13,
                flex: 1,
              }}
              selectable
            >
              {log.message}
            </Text>
          </View>
        ))}
      </View>
    </Fold>
  );
}

const OUTCOME_WORD = { done: "完成", stopped: "停了", failed: "出错了", timeout: "出错了" } as const;

/** The ending says the reason once, in full; the sentence on top of the page is the short one. */
function EndDrawer({ run, events, status, now, proc, staleMs }: DrawerProps) {
  const ui = useUi();
  const end = run.end;
  if (!end) {
    return (
      <View style={{ gap: 12 }}>
        <Head title="还没有结果" />
        <Text style={ui.styles.text}>
          {status === "lost"
            ? processGone(proc)
              ? "进程已经没了，不会再有结果。"
              : "很久没有动静，进程可能已经退出。有新动静这里会自动恢复。"
            : "跑完这里会有结果。"}
        </Text>
        <Box>
          <Text style={ui.styles.muted}>{activity(run, status, now, { proc, staleMs })}</Text>
        </Box>
      </View>
    );
  }
  const cost = end.cost;
  const raw = [...events].reverse().find((event) => (event as { kind?: unknown } | null)?.kind === "run.end");
  const rawWake = [...events].reverse().find((event) => (event as { kind?: unknown } | null)?.kind === "wake");
  // A stop the flow did not choose (an answer that never passed, a step with no record of whether it happened).
  const line = stopLine(run);
  const unknown = end.stop?.kind === "unknown";
  const reason = end.stop?.reason;
  const error = end.error;
  const costNotes = [cost?.partial ? cost.partial : null, hasUncountedCodex(run) && !cost?.partial?.includes("Codex") ? "Codex agent 的花费读出来是 0，没有计入" : null].filter(Boolean) as string[];
  return (
    <View style={{ gap: 16 }}>
      <Head title={OUTCOME_WORD[end.outcome]}>
        {end.outcome === "stopped" && end.stop?.phase ? <Meta text={`在「${phaseTitle(run, end.stop.phase)}」`} /> : null}
      </Head>
      {end.outcome === "stopped" && line ? (
        <Text style={ui.styles.muted}>
          {unknown
            ? "这一步开始过，没有留下结果，不知道有没有做成。去外面看一下，告诉运行时做了没有，再接着跑。"
            : "答案打回去改了几轮，还是没通过核对，就停下了。"}
        </Text>
      ) : reason ? (
        // The sentence on top is the short one; this is the whole of it, for whoever has to act on it.
        <Fold label="原因全文" initiallyOpen>
          <Block text={reason} />
        </Fold>
      ) : null}
      {error ? (
        <Box tone="danger">
          <Text style={ui.styles.text} selectable>
            {error.name}：{error.message}
          </Text>
        </Box>
      ) : null}
      {end.value != null && !line ? (
        <Fold label="返回的结果">
          <Box>
            <Value value={end.value} />
          </Box>
        </Fold>
      ) : null}
      {costNotes.length > 0 ? (
        <Fold label="花费说明">
          {costNotes.map((note) => (
            <Text key={note} style={ui.styles.small}>
              {note}
            </Text>
          ))}
        </Fold>
      ) : null}
      {line && end.stop?.reason ? (
        <Fold label="原因全文">
          <Block text={end.stop.reason} />
        </Fold>
      ) : null}
      {run.wake ? <Text style={ui.styles.small}>{wakeLine(run.wake)}</Text> : null}
      {rawWake || raw ? (
        <Fold label="原始记录" hint="排查时才用">
          {rawWake ? (
            <Fold label="通知记录">
              <View style={ui.styles.row}><CopyButton label="复制全文" text={JSON.stringify(rawWake, null, 2)} /></View>
              <Json value={rawWake} />
            </Fold>
          ) : null}
          {raw ? (
            <Fold label="结束记录">
              <View style={ui.styles.row}><CopyButton label="复制全文" text={JSON.stringify(raw, null, 2)} /></View>
              <Json value={raw} />
            </Fold>
          ) : null}
        </Fold>
      ) : null}
    </View>
  );
}

// ---- boxes and groups -------------------------------------------------------------------

function CallLink({ call, run, status, onSelect }: { call: CallState; run: RunState; status: RunStatus; onSelect(key: string): void }) {
  const ui = useUi();
  const state = nodeState(call, status);
  const line = headline(call, status);
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => onSelect(call.callId)}
      style={({ pressed }) => [ui.styles.card, { padding: 10, gap: 2, opacity: pressed ? 0.75 : 1 }]}
    >
      <View style={[ui.styles.row, { gap: 6 }]}>
        <Text style={{ color: ui.tone(NODE_LOOK[state].tone), fontSize: 12, fontWeight: "700" }}>{NODE_LOOK[state].mark}</Text>
        <Text style={[ui.styles.strong, { flexShrink: 1 }]}>{callTitle(run, call)}</Text>
        {callMarks(call).map((mark) => (
          <Pill key={mark.label} tone={mark.tone} label={mark.label} />
        ))}
        {call.reused ? <Pill tone="neutral" label={REUSED} /> : null}
      </View>
      {line ? <Text style={ui.styles.muted}>{line}</Text> : null}
    </Pressable>
  );
}

function VisitDrawer({ run, status, graph, visit, onSelect }: DrawerProps & { visit: GraphVisit }) {
  const ui = useUi();
  const state = visitState(visit, run, status);
  const look = VISIT_LOOK[state];
  const cost = visit.calls.reduce((sum, call) => sum + (call.end?.cost?.usd ?? 0), 0);
  const replayed = graph.pieces.some((piece) => piece.kind === "column" && piece.stages.some((stage) => stage.visit === visit && replayedStage(stage)));
  const unknownCost = visit.calls.some((call) => call.end && (call.type === "ask" || call.agentId) && (call.end.cost?.usd == null || call.end.cost.incomplete || costUncounted(call)));
  const estimatedCost = visit.calls.some((call) => call.end?.cost?.source === "local-estimate");
  return (
    <View style={{ gap: 16 }}>
      <Head title={`${visit.title}${visit.round > 1 ? ` · 第 ${visit.round} 次` : ""}`}>
        <Pill tone={look.tone} label={look.label} />
        <Meta text={replayed ? REUSED : `阶段 · ${formatDuration((visit.t1 ?? graph.clock) - visit.t0)} · ${formatCost(cost, { unknown: unknownCost, estimated: estimatedCost })}`} />
      </Head>
      <Sec label="这一段做了">
        {visit.calls.length === 0 ? <Text style={ui.styles.muted}>没有调用（阶段里只跑了脚本自己的代码）。</Text> : null}
        {visit.calls.map((call) => (
          <CallLink key={call.callId} call={call} run={run} status={status} onSelect={onSelect} />
        ))}
      </Sec>
    </View>
  );
}

function GroupDrawer({ run, status, calls }: DrawerProps & { calls: CallState[] }) {
  const ui = useUi();
  return (
    <View style={{ gap: 16 }}>
      <Head title={`${calls.length} 个脚本步骤`}>
        <Meta text={`${phaseTitle(run, calls[0]!.phase) ?? "阶段之外"} · 脚本自己做的事（$.do），不起 agent、不花 token`} />
      </Head>
      {calls.map((call) => {
        const state = nodeState(call, status);
        return (
          <Fold
            key={call.callId}
            label={`${NODE_LOOK[state].mark} ${call.title}`}
            hint={formatShort(call.end?.durationMs ?? null)}
            initiallyOpen={state === "error"}
          >
            <Box tone={state === "error" ? "danger" : undefined}>
              {call.end?.error ? (
                <Text style={ui.styles.text} selectable>
                  {call.end.error.name}：{call.end.error.message}
                </Text>
              ) : call.end ? (
                <Value value={call.end.output} />
              ) : (
                <Text style={ui.styles.muted}>{NODE_LOOK[state].label}</Text>
              )}
            </Box>
          </Fold>
        );
      })}
    </View>
  );
}

// ---- one call ---------------------------------------------------------------------------

function CallDrawer({ run, runId, now, status, graph, call, onSelect }: DrawerProps & { call: CallState }) {
  const ui = useUi();
  const state = nodeState(call, status);
  const remote = run.start?.host != null;
  const kind = call.type ? KIND_LOOK[call.type] : null;
  const started = ms(call.startedAt);
  const took = call.end?.durationMs ?? (started === null ? null : graph.clock - started);
  const verdict = call.type === "gate" ? gateVerdict(call) : null;
  const pill: { tone: Tone; label: string } = verdict?.outcome
    ? { tone: GATE_TONE[verdict.outcome] ?? "neutral", label: GATE_OUTCOME_LABEL[verdict.outcome] ?? verdict.outcome }
    : NODE_LOOK[state];
  const visit = call.visit === null ? null : run.visits[call.visit];
  const where = visit ? `${phaseTitle(run, visit.phase)}${visit.round > 1 ? ` 第 ${visit.round} 次` : ""}` : "阶段之外";
  const line = headline(call, status);
  return (
    <View style={{ gap: 16 }}>
      <Head title={callTitle(run, call)}>
        <Pill tone={pill.tone} label={pill.label} />
        {callMarks(call).map((mark) => (
          <Pill key={mark.label} tone={mark.tone} label={mark.label} />
        ))}
        {call.reused ? <Pill tone="neutral" label={REUSED} /> : null}
        <Meta text={[kind?.name ?? "未知类型", where, call.reused ? "" : formatDuration(took)].filter(Boolean).join(" · ")} />
        {/* Up here, so opening the agent never means scrolling past its output. */}
        {call.type === "ask" && call.agentId && !remote && ui.navigation?.openAgent ? (
          <LinkButton icon="ExternalLink" label="在 Paseo 中打开" onPress={() => ui.navigation!.openAgent({ agentId: call.agentId! })} />
        ) : null}
      </Head>
      {line ? (
        <Text style={[ui.styles.strong, { fontSize: 15 }]} selectable>
          {line}
        </Text>
      ) : null}
      {call.reused ? (
        <Text style={ui.styles.muted}>这次没有重新做，用的是上一段跑出来的结果。</Text>
      ) : null}
      {call.type === "gate" ? (
        <GateBody runId={runId} call={call} state={state} remote={remote} pending={pendingGateCalls(run, status, now).includes(call)} />
      ) : call.type === "ask" ? (
        <AskBody run={run} call={call} state={state} status={status} took={took} remote={remote} onSelect={onSelect} />
      ) : (
        <DoBody call={call} state={state} status={status} />
      )}
    </View>
  );
}

/** One round of sending an answer back: what was wrong, in a person's words, and what came back for each. */
function FixRound({ fix }: { fix: Fix }) {
  const ui = useUi();
  const state: { tone: Tone; label: string } = !fix.fixed ? { tone: "accent", label: "在改" } : fix.fixed.ok ? { tone: "success", label: "改好了" } : { tone: "warning", label: "还不过" };
  const back = fix.problems.map((_, index) => returnedFor(fix, index));
  // A reply that does not say which problem it answers is shown as it came.
  const asIs = fix.fixed !== null && fix.fixed.answer != null && back.some((one) => one === undefined);
  return (
    <Box>
      <View style={[ui.styles.row, { gap: 6 }]}>
        <Text style={ui.styles.strong}>{`第 ${fix.round} 轮 · 改 ${fix.problems.length} 处`}</Text>
        <Pill tone={state.tone} label={state.label} />
      </View>
      {fix.problems.map((problem, index) => (
        <View key={index} style={{ gap: 2 }}>
          <Text style={ui.styles.text} selectable>
            <Text style={{ fontWeight: "700" }}>{pathLabel(problem.at)}</Text>
            {`：${problem.say}`}
          </Text>
          {back[index] ? (
            <View style={{ paddingLeft: 12, gap: 2 }}>
              <Text style={ui.styles.small}>交回</Text>
              <Value value={back[index]!.value} />
            </View>
          ) : null}
        </View>
      ))}
      {asIs ? (
        <View style={{ gap: 2 }}>
          <Text style={ui.styles.small}>交回的原样</Text>
          <Value value={fix.fixed!.answer} />
        </View>
      ) : null}
    </Box>
  );
}

function Interrupted({ status, agent }: { status: RunStatus; agent: boolean }) {
  const ui = useUi();
  return (
    <Box tone="warning">
      <Text style={ui.styles.text}>
        流程{status === "lost" ? "失联" : "结束"}前没写下这个调用的结束记录，不知道结果。
        {agent ? "那个 agent 没被停掉，可能还在跑。" : ""}
      </Text>
    </Box>
  );
}

function AskBody({
  run,
  call,
  state,
  status,
  took,
  remote,
  onSelect,
}: {
  run: RunState;
  call: CallState;
  state: ReturnType<typeof nodeState>;
  status: RunStatus;
  took: number | null;
  remote: boolean;
  onSelect(key: string): void;
}) {
  const ui = useUi();
  const ask = call.ask!;
  const cost = call.end?.cost;
  const enforced = ask.fence?.enforced === true;
  const effects = ask.effects === null ? "影响范围未声明" : (EFFECTS_LABEL[ask.effects] ?? ask.effects);
  const before = call.continues ?? call.revises;
  const beforeCall = before?.callId ? run.calls.get(before.callId) : undefined;
  return (
    <>
      {before ? (
        <Pressable accessibilityRole="button" disabled={!beforeCall} onPress={() => beforeCall && onSelect(beforeCall.callId)}>
          <Text style={ui.styles.muted}>
            {call.continues ? "接着上一次问的同一个 agent，它记得前面说过的话" : "换了一个 agent 重做上一版"}
            {beforeCall ? <Text style={{ color: ui.theme.colors.accent }}>{`：${callTitle(run, beforeCall)} ›`}</Text> : null}
          </Text>
        </Pressable>
      ) : null}
      {call.end?.ok ? (
        <Sec label="结论">
          <Box>
            <Value value={call.end.output} schema={ask.schema} />
          </Box>
        </Sec>
      ) : null}
      {call.fixes.length > 0 ? (
        <Sec label={`改了 ${call.fixes.length} 轮`}>
          {call.fixes.map((fix) => (
            <FixRound key={fix.round} fix={fix} />
          ))}
        </Sec>
      ) : null}
      {call.end && !call.end.ok ? (
        <Sec label="出了什么事">
          <Box tone="danger">
            <Text style={ui.styles.text} selectable>
              {call.end.error ? `${call.end.error.name}：${call.end.error.message}` : "调用失败，没有错误说明"}
            </Text>
          </Box>
        </Sec>
      ) : null}
      {state === "running" ? (
        <Sec label="现在">
          <Box tone="accent">
            <Text style={ui.styles.text}>
              已经跑了 {formatDuration(took)}
              {ask.timeout ? `，时限 ${ask.timeout}` : ""}。
            </Text>
          </Box>
        </Sec>
      ) : null}
      {state === "interrupted" ? <Interrupted status={status} agent={call.agentId !== null} /> : null}
      <Sec label="谁做的">
        <Kv
          rows={[
            ["角色", ask.role ?? "（没有角色，直接指定模型）"],
            ["模型", `${ask.provider}${ask.thinking ? ` · thinking ${ask.thinking}` : ""}`],
            [
              "花费",
              call.reused
                ? "沿用，这次没花钱"
                : cost?.usd == null
                ? call.end
                  ? "费用未知"
                  : state === "running"
                    ? "还没结束"
                    : "不知道（没有结束记录）"
                : `${formatCost(cost.usd, { ...cost, unknown: costUncounted(call) })}${
                    cost.inputTokens != null ? ` · ${cost.inputTokens} / ${cost.outputTokens ?? "?"} tokens` : ""
                  }`,
            ],
            [
              "约束",
              <View style={[ui.styles.row, { gap: 6 }]}>
                <Pill tone={enforced ? "success" : "warning"} label={enforced ? "机械强制" : "只是请求"} />
                <Text style={ui.styles.muted}>{effects}</Text>
              </View>,
            ],
            ask.timeout ? ["时限", ask.timeout] : null,
          ]}
        />
        {!enforced && ask.fence ? (
          <Pressable accessibilityRole="button" onPress={() => onSelect(START)}>
            <Text style={[ui.styles.small, { color: ui.tone("warning") }]}>⚠ 这一步的约束没有被机械强制；整次流程的说明在「输入」里 ›</Text>
          </Pressable>
        ) : null}
      </Sec>
      {call.agentId ? (
        remote || !ui.navigation?.openAgent ? <OpenAgent agentId={call.agentId} remote={remote} wide /> : null
      ) : state === "running" ? (
        <Text style={ui.styles.small}>还不知道是哪个 agent：运行时通常在调用开始后几秒到一分钟内找到它。</Text>
      ) : null}
      <Sec label="证据">
        {ask.prompt ? (
          <Fold label="Prompt" hint={`${ask.prompt.length} 字`}>
            <Block text={ask.prompt} />
          </Fold>
        ) : null}
        {ask.schema ? (
          <Fold label="输出 schema" hint={ask.schemaFingerprint ?? undefined}>
            <Json value={ask.schema} />
          </Fold>
        ) : null}
        {call.end ? (
          <Fold label="完整输出 JSON">
            <Json value={call.end.output} />
          </Fold>
        ) : null}
        {call.fixes.map((fix) => (
          <Fold key={`fix${fix.round}`} label={`第 ${fix.round} 轮发给 agent 的消息`}>
            {fix.prompt ? <Block text={fix.prompt} /> : null}
            <Json value={{ problems: fix.problems, schema: fix.schema }} />
          </Fold>
        ))}
        {ask.fence ? (
          <Fold label="栅栏说明" hint={ask.fence.mode ?? undefined}>
            <Block text={[`模式：${ask.fence.mode ?? "未知"}`, `机械强制：${enforced ? "是" : "否"}`, ask.fence.note].filter(Boolean).join("\n")} />
          </Fold>
        ) : null}
        {call.agentId ? (
          <View style={ui.styles.row}>
            <Text style={ui.styles.small}>agent id</Text>
            <Text style={ui.styles.mono} selectable>
              {call.agentId}
            </Text>
            <CopyButton text={call.agentId} />
          </View>
        ) : null}
        {call.archive ? <Text style={ui.styles.small}>{archiveLine(call.archive)}</Text> : null}
      </Sec>
    </>
  );
}

function GateBody({ runId, call, state, remote, pending }: {
  runId: string; call: CallState; state: ReturnType<typeof nodeState>; remote: boolean; pending: boolean;
}) {
  const ui = useUi();
  const gate = call.gate;
  const verdict = gateVerdict(call);
  return (
    <>
      {pending ? (
        <Box tone="warning">
          <Text style={ui.styles.text}>
            <Text style={{ fontWeight: "700" }}>要你批：</Text>到 Paseo 的批准卡片上批或拒，这里只能看。
          </Text>
          {gate?.timeout ? <Text style={ui.styles.small}>{gate.timeout} 内不批就按拒绝算。</Text> : null}
          {call.agentId && !remote ? (
            <ApprovalButton runId={runId} callId={call.callId} wide />
          ) : (
            <Text style={ui.styles.small}>批准的卡片还没起来。</Text>
          )}
        </Box>
      ) : null}
      {state === "interrupted" ? <Interrupted status="lost" agent={call.agentId !== null} /> : null}
      {call.end && !call.end.ok ? (
        <Box tone="danger">
          <Text style={ui.styles.text} selectable>
            批准这一步出错了：{call.end.error ? `${call.end.error.name}：${call.end.error.message}` : "没有错误说明"}
          </Text>
        </Box>
      ) : null}
      {verdict ? (
        <Sec label="判定">
          <Kv
            rows={[
              [verdict.approved === true ? "批准人" : "裁决人", byLabel(verdict.by)],
              verdict.waitedMs !== null ? ["等了", formatDuration(verdict.waitedMs)] : null,
              verdict.reason ? ["理由", verdict.reason] : null,
              verdict.agentStatusAtDecision ? ["载体状态", verdict.agentStatusAtDecision] : null,
            ]}
          />
          {verdict.outcome === "mismatch" ? (
            <Text style={{ color: ui.tone("danger"), fontSize: 13 }}>裁决时的原文指纹和提请时不一致：被批的不是这份原文。</Text>
          ) : null}
          {verdict.agentReport != null ? (
            <Fold label="载体 agent 的报告">
              <Value value={verdict.agentReport} />
            </Fold>
          ) : null}
        </Sec>
      ) : null}
      {gate?.brief ? (
        <Sec label="要批的是什么">
          <Box>
            <Text style={ui.styles.text} selectable>
              {gate.brief}
            </Text>
          </Box>
        </Sec>
      ) : null}
      {call.agentId && state !== "waiting" ? <OpenAgent agentId={call.agentId} remote={remote} label="看批准卡片的对话" wide /> : null}
      <Sec label="证据">
        {gate?.content != null ? (
          <Fold label="待批原文" hint={gate.sha256 ? `sha256 ${gate.sha256.slice(0, 12)}…` : undefined}>
            <Block text={gate.content} />
          </Fold>
        ) : null}
        <Fold label="载体 agent 与暂存路径">
          <Json
            value={{
              provider: gate?.provider ?? null,
              model: shortModel(gate?.provider) || null,
              agentId: call.agentId,
              holdPath: gate?.holdPath ?? null,
              fence: gate?.fence ?? null,
              timeout: gate?.timeout ?? null,
            }}
          />
        </Fold>
        {call.end ? (
          <Fold label="判定对象原文">
            <Json value={call.end.output} />
          </Fold>
        ) : null}
      </Sec>
    </>
  );
}

function DoBody({ call, state, status }: { call: CallState; state: ReturnType<typeof nodeState>; status: RunStatus }) {
  const ui = useUi();
  return (
    <>
      {call.end?.ok ? (
        <Sec label="返回值">
          <Box>
            {call.end.output == null ? <Text style={ui.styles.muted}>没有返回值</Text> : <Value value={call.end.output} />}
          </Box>
        </Sec>
      ) : null}
      {call.end && !call.end.ok ? (
        <Sec label="出了什么事">
          <Box tone="danger">
            <Text style={ui.styles.text} selectable>
              {call.end.error ? `${call.end.error.name}：${call.end.error.message}` : "动作失败，没有错误说明"}
            </Text>
          </Box>
        </Sec>
      ) : null}
      {state === "running" ? <Text style={ui.styles.muted}>正在执行。</Text> : null}
      {state === "interrupted" ? <Interrupted status={status} agent={false} /> : null}
      <Kv rows={[call.name !== call.title ? [call.type === "step" ? "步骤名" : "动作名", call.name] : null]} />
      <Text style={ui.styles.small}>
        {call.type === "step"
          ? call.once
            ? "只做一次的步骤：做过就不再做；开始过却没留下结果的，由人确认做没做。"
            : "步骤的结果记在日志里，接着跑时直接用，不重做。"
          : "脚本动作是 flow 自己的代码，不起 agent、不花 token。"}
      </Text>
    </>
  );
}

/** The spend so far, in words, for the numbers row. */
export function spendText(run: RunState): string {
  const cost = runCost(run);
  return `${formatCost(cost.usd, cost)}${run.end ? "" : "（已结束的调用）"}`;
}
