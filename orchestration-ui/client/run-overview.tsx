import { Icon, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { markOf, stateWord } from "../shared/bar";
import type { RunCard } from "../shared/card";
import { formatUsd, GATE_OUTCOME_LABEL } from "../shared/format";
import type { Hero } from "../shared/graph";
import type { RunAttempt } from "../shared/rpc";
import type { ResultSummary } from "../shared/result-summary";
import { approvalsOf, elapsedOf, fallbackResult, historyTotals, overviewCost, overviewDuration } from "../shared/run-overview";
import { pendingGateCalls, type RunState, type RunStatus } from "../shared/run";
import { follow } from "./affair";
import { ApprovalButton } from "./approval";
import { GATE_TONE } from "./looks";
import { CopyButton, LinkButton, useUi } from "./ui";
import { startMinute } from "./run-list";

type Source = (seq: number) => void;
type Item = NonNullable<ResultSummary["unfinished"]>[number];

function Expand({ label, icon, color, monospace, inline, trailing, children }: {
  label: string; icon: string; color: string; monospace?: boolean; inline?: boolean; trailing?: ReactNode; children: ReactNode;
}) {
  const ui = useUi();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ minWidth: 0 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)}
        style={{ flexDirection: "row", minHeight: 40, alignItems: "center", gap: 8, alignSelf: inline ? "flex-start" : undefined }}
      >
        <Icon name={icon} size={16} color={color} />
        <Text style={[monospace ? [ui.styles.mono, { fontSize: 14 }] : ui.styles.text, { flex: inline ? undefined : 1, minWidth: 0, color }]}>{label}</Text>
        {trailing}
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={15} color={ui.theme.colors.foregroundMuted} />
      </Pressable>
      {open ? <View style={{ gap: 8, paddingBottom: 8 }}>{children}</View> : null}
    </View>
  );
}

function SourceButton({ seq, onSource }: { seq?: number; onSource: Source }) {
  return seq === undefined ? null : <LinkButton icon="FileText" label="查看来源事件" onPress={() => onSource(seq)} />;
}

function FileItem({ item, onSource }: { item: Item; onSource: Source }) {
  const ui = useUi();
  return (
    <Expand label={item.label} icon="FileCode" color={ui.theme.colors.foreground} monospace trailing={
      <View style={{ flexDirection: "row", gap: 8 }}>
        {item.added !== undefined ? <Text style={[ui.styles.mono, { color: ui.tone("success") }]}>+{item.added}</Text> : null}
        {item.removed !== undefined ? <Text style={ui.styles.mono}>−{item.removed}</Text> : null}
      </View>
    }>
      {item.path ? <Text style={ui.styles.mono} selectable>{item.path}</Text> : null}
      {item.detail ? (
        <ScrollView nestedScrollEnabled style={{ maxHeight: 285, backgroundColor: ui.theme.colors.surface0, borderRadius: 8 }}
          contentContainerStyle={{ padding: 10 }}>
          {item.detail.split("\n").map((line, index) => {
            const tone = line.startsWith("+") ? "success" : line.startsWith("-") ? "warning" : null;
            return (
              <Text key={index} style={[ui.styles.mono, tone ? { color: ui.tone(tone), backgroundColor: ui.tint(tone) } : null]} selectable>
                {line || " "}
              </Text>
            );
          })}
        </ScrollView>
      ) : null}
      <View style={ui.styles.row}>
        {item.detail ? <CopyButton text={item.detail} label="复制全文" /> : null}
        <SourceButton seq={item.sourceSeq} onSource={onSource} />
      </View>
    </Expand>
  );
}

function ResultLink({ text, url }: { text: string; url: string }) {
  const ui = useUi();
  const domain = new URL(url).hostname;
  return (
    <Pressable accessibilityRole="link" accessibilityLabel={text} accessibilityHint={domain}
      onPress={() => follow({ kind: "url", url }, null)} style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 8, minHeight: 44, flexShrink: 1,
        borderColor: ui.theme.colors.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 11,
        backgroundColor: pressed ? ui.theme.colors.surface2 : ui.theme.colors.surface0,
      })}>
      <Text style={[ui.styles.strong, { color: ui.theme.colors.accent, flexShrink: 1 }]} numberOfLines={1}>{text}</Text>
      {text !== domain ? <Text style={ui.styles.small}>{domain}</Text> : null}
      <Icon name="ExternalLink" size={14} color={ui.theme.colors.accent} />
    </Pressable>
  );
}

function GenericResult({ result, compact }: { result: ReturnType<typeof fallbackResult>; compact: boolean }) {
  const ui = useUi();
  const c = ui.theme.colors;
  const revision = /\b(?:r\d+|v?\d+\.\d+\.\d+)\b/;
  const big = { color: c.foreground, fontSize: compact ? 21 : 25, fontWeight: "600" as const };
  // Large revisions suit a release that went out. In a problem they would outshine what went wrong.
  const isRevision = (parts: typeof result.lines[number]) => !result.problem && parts.length === 1 && !parts[0]!.url &&
    parts[0]!.text.length <= 64 && revision.test(parts[0]!.text);
  const hasVersion = result.lines.some(isRevision);
  const last = result.lines.at(-1);
  const link = hasVersion && last?.length === 1 && last[0]?.url ? last[0] : null;
  const lines = link ? result.lines.slice(0, -1) : result.lines;
  const sections: Array<typeof lines> = [];
  for (const parts of lines) {
    const previous = sections.at(-1);
    if (previous?.[0] && isRevision(previous[0]) && isRevision(parts)) previous.push(parts);
    else sections.push([parts]);
  }
  return (
    <View style={{ flexDirection: compact ? "column" : "row", gap: 12, alignItems: compact ? "stretch" : "center" }}>
      <View style={{ flex: compact ? undefined : 1, minWidth: 0, gap: 6 }}>
        {result.conclusion ? <Text selectable accessibilityRole="header" style={big}>{result.conclusion}</Text> : null}
        {sections.map((section, index) => (
          <View key={index} style={[ui.styles.row, { columnGap: section.length > 1 ? 18 : 6, rowGap: 5 }]}>
            {section.map((parts, line) => parts.map(({ text, url }, part) => {
              const key = line + ":" + part;
              return url ? <ResultLink key={key} text={text} url={url} />
                : <Text key={key} selectable style={[isRevision(parts) ? big : result.problem ? ui.styles.text : ui.styles.muted, { flexShrink: 1, minWidth: 0 }]}>{text}</Text>;
            }))}
          </View>
        ))}
        {result.original ? (
          <Expand label="完整原文" icon="FileText" color={c.foregroundMuted} inline>
            <ScrollView nestedScrollEnabled style={{ maxHeight: 285, backgroundColor: c.surface0, borderRadius: 8 }} contentContainerStyle={{ padding: 10 }}>
              <Text style={ui.styles.mono} selectable>{result.original}</Text>
            </ScrollView>
            <View style={ui.styles.row}><CopyButton text={result.original} label="复制全文" /></View>
          </Expand>
        ) : null}
      </View>
      {link?.url ? <ResultLink text={link.text} url={link.url} /> : null}
    </View>
  );
}

export function RunOverview({ run, status, now, top, card, summary, compact, onSource, onSelect }: {
  run: RunState; status: RunStatus; now: number; top: Hero | null; summary: ResultSummary | null;
  compact: boolean; onSource: Source; onSelect(key: string): void;
  card: RunCard | null;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const fallback = fallbackResult(run, top, status);
  const detail = summary?.statusDetail ?? fallback.detail;
  const next = summary?.next;
  const showNext = next || card?.gate || fallback.resume;
  const pad = { paddingVertical: compact ? 16 : 25, paddingHorizontal: compact ? 18 : 30 };
  const resultColumn = { flex: compact ? undefined : 1, flexBasis: !compact && showNext ? "59.7%" as const : undefined, minWidth: 0 };
  const otherColumn = { flex: compact ? undefined : 1, flexBasis: compact ? undefined : "40.3%" as const, minWidth: 0 };
  const columnBorder = compact
    ? { borderTopWidth: 1, borderTopColor: c.border }
    : { borderLeftWidth: 1, borderLeftColor: c.border };
  const tone = top?.tone ?? "neutral";

  return (
    <>
      <View style={{
        flexDirection: compact ? "column" : "row", borderWidth: 1, borderColor: c.border,
        borderRadius: compact ? 14 : 16, backgroundColor: c.surface1,
      }}>
        <View style={[resultColumn, pad, { gap: 4 }]} accessibilityRole="summary">
          {summary ? <Text selectable accessibilityRole="header" style={{ color: c.foreground, fontSize: compact ? 26 : 32, fontWeight: "700" }}>
            {summary.conclusion}
          </Text> : <GenericResult result={fallback} compact={compact} />}
          {detail ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Icon name={status === "stopped" ? "Clock" : "Info"} size={16} color={ui.tone(tone)} />
              <Text selectable style={[ui.styles.text, { flex: 1, color: ui.tone(tone) }]}>{detail}</Text>
            </View>
          ) : null}
          {summary?.unfinished?.length ? (
            <View style={{ borderTopWidth: 1, borderBottomWidth: 1, borderColor: c.border, marginTop: 9, paddingVertical: 3 }}>
              {summary.unfinished.map((item, index) => <FileItem key={index} item={item} onSource={onSource} />)}
            </View>
          ) : null}
          {summary?.delivered ? (
            <Expand label={summary.delivered.title} icon="Package" color={ui.tone("success")} trailing={
              <Text style={[ui.styles.small, { color: ui.tone("success") }]}>查看</Text>
            }>
              {summary.delivered.items.map((item, index) => (
                <View key={index} style={{ gap: 4 }}>
                  <View style={[ui.styles.row, { justifyContent: "space-between" }]}>
                    <Text style={ui.styles.text}>{item.label}</Text>
                    <Text style={[ui.styles.mono, { flexShrink: 1 }]} selectable>{item.path ?? item.detail ?? "未知"}</Text>
                  </View>
                  {item.sourceSeq !== undefined ? <View style={ui.styles.row}><SourceButton seq={item.sourceSeq} onSource={onSource} /></View> : null}
                </View>
              ))}
              {summary.delivered.sourceSeq !== undefined ? (
                <View style={ui.styles.row}><SourceButton seq={summary.delivered.sourceSeq} onSource={onSource} /></View>
              ) : null}
            </Expand>
          ) : null}
          {!summary && run.end && status !== "done" ? (
            <View style={[ui.styles.row, { marginTop: 5 }]}>
              <LinkButton icon="FileText" label="查看结局详情" onPress={() => onSelect("@end")} />
            </View>
          ) : null}
        </View>
        {showNext ? (
          <View style={[otherColumn, pad, columnBorder, { gap: compact ? 8 : 12 }]}>
            <Text accessibilityRole="header" style={[ui.styles.heading, { fontSize: compact ? 16 : 18 }]}>
              {next?.title ?? (card?.gate ? "审批" : "下一步")}
            </Text>
            {next ? (
              <>
                {next.before ? <Text style={ui.styles.text} selectable>{next.before}</Text> : null}
                {next.path?.length ? <Text style={ui.styles.text} selectable>{next.path.join("  ›  ")}</Text> : null}
                {next.after ? <Text style={ui.styles.text} selectable>{next.after}</Text> : null}
                {next.note ? <Text style={ui.styles.muted} selectable>{next.note}</Text> : null}
                {next.scope ? (
                  <Expand label={next.scope.title} icon="GitBranch" color={c.accent} inline>
                    {next.scope.lines.map((line, index) => <Text key={index} style={ui.styles.text} selectable>{line}</Text>)}
                    <View style={ui.styles.row}><SourceButton seq={next.scope.sourceSeq} onSource={onSource} /></View>
                  </Expand>
                ) : null}
              </>
            ) : fallback.resume ? (
              <>
                {fallback.resume.from ? <Text style={ui.styles.text} selectable>{fallback.resume.from}</Text> : null}
                <Text style={ui.styles.muted} selectable>{
                  run.start?.affair?.link?.plugin === "affairs" ? "事项 › 进展 › 接着跑"
                    : run.start?.caller ? "回发起流程的对话，请负责的人核对后接着跑。" : "请负责这次运行的人核对后接着跑。"
                }</Text>
              </>
            ) : card?.gate ? <Text style={ui.styles.text}>{card.gate.title}</Text> : null}
            {card?.gate ? card.gate.carrierAgentId && !card.remote
              ? <ApprovalButton runId={card.runId} callId={card.gate.callId} onUnavailable={() => onSelect(card.gate!.callId)} />
              : <LinkButton icon="FileText" label="看审批出处" onPress={() => onSelect(card.gate!.callId)} /> : null}
          </View>
        ) : null}
      </View>
      <View style={{ flexDirection: compact ? "column" : "row", marginTop: compact ? 7 : 16 }}>
        <View style={[resultColumn, !compact ? { flexBasis: "59.7%" } : null, { paddingLeft: compact ? 3 : 12, paddingRight: compact ? 3 : 30 }]}>
          <Approvals run={run} status={status} now={now} summary={summary} onSelect={onSelect} />
        </View>
        <View style={[otherColumn, columnBorder, compact
          ? { marginTop: 20, paddingTop: 18, paddingHorizontal: 3 }
          : { paddingLeft: 30, paddingRight: 12 }]}>
          <TimeAndCost run={run} status={status} now={now} summary={summary} />
        </View>
      </View>
    </>
  );
}

export function RunHistory({ history, runId, run, status, now, onOpenRun }: {
  history: { prior: RunAttempt[]; complete: boolean }; runId: string; run: RunState;
  status: RunStatus; now: number; onOpenRun?: (runId: string) => void;
}) {
  const ui = useUi();
  const cost = overviewCost(run);
  const end = run.end?.at ?? (status === "lost" ? run.lastEventAt : new Date(now).toISOString());
  const attempts = [...history.prior, {
    runId, startedAt: run.startedAt, endedAt: end, status, reason: null,
    usd: cost.usd, partial: cost.partial, estimated: cost.estimated,
  }];
  const totals = historyTotals(attempts, history.complete);
  const label = history.complete ? `此前 ${history.prior.length} 次` : `只找到 ${attempts.length} 次`;
  const price = totals.usd === null ? "费用未知" : (totals.partial ? "部分费用" : "费用") +
    (totals.estimated ? "约 " : " ") + formatUsd(totals.usd);
  const caption = `共 ${attempts.length} 次 · ${totals.incompleteTime ? "部分用时" : "合计"} ${overviewDuration(totals.duration)} · ${price}`;
  const [open, setOpen] = useState(false);
  return (
    <View style={[ui.styles.card, { paddingVertical: 3, gap: 0 }]}>
      <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }}
        onPress={() => setOpen(!open)} style={[ui.styles.row, { minHeight: 46, alignContent: "center", gap: 8 }]}>
        <Icon name={open ? "ChevronDown" : "ChevronRight"} size={15} color={ui.theme.colors.foregroundMuted} />
        <Text style={ui.styles.strong}>{label}</Text>
        {history.prior.slice(-5).map((attempt) => {
          const mark = markOf(attempt);
          return <Icon key={attempt.runId} name={mark.icon} size={13} color={ui.tone(mark.tone)} />;
        })}
        <Text style={[ui.styles.small, { marginLeft: ui.compact ? 0 : "auto", flexShrink: 1 }]}>{caption}</Text>
      </Pressable>
      {open ? <>
        {history.prior.map((attempt, index) => {
          const title = history.complete ? `第 ${index + 1} 次运行` : "更早的运行";
          const mark = markOf(attempt);
          const duration = Date.parse(attempt.endedAt ?? "") - Date.parse(attempt.startedAt ?? "");
          return (
            <Pressable key={attempt.runId} accessibilityRole={onOpenRun ? "button" : undefined} disabled={!onOpenRun}
              accessibilityLabel={title} onPress={() => onOpenRun?.(attempt.runId)} style={{ flexDirection: "row", gap: 8, alignItems: "center",
                minHeight: 46, borderTopWidth: 1, borderColor: ui.theme.colors.border }}>
              <Icon name={mark.icon} size={15} color={ui.tone(mark.tone)} />
              <Text style={ui.styles.small}>{title}</Text>
              <Text style={[ui.styles.muted, { flex: 1 }]} numberOfLines={1}>{attempt.reason ?? stateWord(attempt)}</Text>
              <Text style={ui.styles.small}>{startMinute(attempt.startedAt)}</Text>
              {!ui.compact ? <Text style={[ui.styles.small, { width: 90, textAlign: "right" }]}>{overviewDuration(duration)}</Text> : null}
            </Pressable>
          );
        })}
      </> : null}
    </View>
  );
}

function Approvals({ run, status, now, summary, onSelect }: {
  run: RunState; status: RunStatus; now: number; summary: ResultSummary | null; onSelect(key: string): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const approvals = approvalsOf(run);
  const pending = new Set(pendingGateCalls(run, status, now));
  const notes = new Map(summary?.approvalNotes?.map((note) => [note.callId, note]));
  return (
    <View style={{ gap: 12 }}>
      <View style={[ui.styles.row, { justifyContent: "space-between" }]}>
        <Text style={[ui.styles.heading, { fontSize: 18 }]} accessibilityRole="header">{notes.size ? "审批与返工" : "审批经过"}</Text>
      </View>
      {approvals.length === 0 ? <Text style={ui.styles.muted}>没有审批记录</Text> : null}
      {approvals.map(({ call, title, verdict }, index) => {
        const outcome = verdict?.outcome;
        const tone = outcome && outcome !== "denied" ? GATE_TONE[outcome] ?? "neutral" : "neutral";
        const icon = outcome === "allowed" ? "Check" : outcome === "denied" ? "Undo2" : "Clock";
        const note = notes.get(call.callId);
        const reason = note?.note ?? (note && outcome === "expired" ? null : verdict?.reason);
        const asked = verdict?.askedAt ?? call.startedAt;
        const decided = verdict?.decidedAt;
        const word = outcome ? GATE_OUTCOME_LABEL[outcome] ?? "结果未知" : pending.has(call) ? "等待答复" : "结果未知";
        const timing = [asked ? startMinute(asked) + " 提出" : null,
          decided ? startMinute(decided) + " 答复" : null, verdict?.waitedMs != null ? overviewDuration(verdict.waitedMs) : null]
          .filter(Boolean).join(" · ");
        return (
          <View key={call.callId} style={{ position: "relative" }}>
            {index < approvals.length - 1 ? (
              <View style={{ position: "absolute", width: 2, left: 12, top: 24, bottom: -12, backgroundColor: c.border }} />
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => onSelect(call.callId)}
              style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, minHeight: 44 }}
            >
              <View style={{ width: 25, height: 25, borderRadius: 13, backgroundColor: ui.tint(tone, 0.16), alignItems: "center", justifyContent: "center" }}>
                <Icon name={icon} size={15} color={ui.tone(tone)} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 3, paddingTop: 2 }}>
                <Text style={ui.styles.strong}>{note?.label ?? title}</Text>
                {timing ? <Text style={ui.styles.small}>{timing}</Text> : null}
                {reason ? <Text style={ui.styles.muted} selectable>{reason}</Text> : null}
              </View>
              {!note ? <Text style={[ui.styles.small, { color: ui.tone(tone), paddingTop: 3 }]}>{word}</Text> : null}
            </Pressable>
          </View>
        );
      })}
    </View>
  );
}

function TimeAndCost({ run, status, now, summary }: { run: RunState; status: RunStatus; now: number; summary: ResultSummary | null }) {
  const ui = useUi();
  const c = ui.theme.colors;
  const { total, waiting, percent } = elapsedOf(run, status, now);
  const cost = overviewCost(run);
  const ids = summary?.costLabel?.callIds ?? [];
  const matches = ids.length > 0 && ids.length === cost.callIds.length && cost.callIds.every((id) => ids.includes(id));
  const warning = ui.tone("warning");
  const row = [ui.styles.row, { justifyContent: "space-between" as const }];
  return (
    <View style={{ gap: 7 }}>
      <View style={[row, { marginBottom: 6 }]}>
        <Text style={[ui.styles.heading, { fontSize: 18 }]} accessibilityRole="header">本次用时</Text>
        <Text style={ui.styles.strong}>{overviewDuration(total)}</Text>
      </View>
      {percent !== null ? (
        <View style={{ height: 9, borderRadius: 4, backgroundColor: c.surface2, overflow: "hidden", marginBottom: 5 }}>
          <View style={{ width: `${percent}%`, height: "100%", backgroundColor: warning }} />
        </View>
      ) : null}
      <View style={row}>
        <View style={ui.styles.row}>
          <View style={{ width: 9, height: 9, backgroundColor: warning, borderRadius: 2 }} />
          <Text style={ui.styles.text}>等审批</Text>
          <Text style={{ color: warning, fontWeight: "700" }}>{percent === null ? "未知" : `${percent.toFixed(1)}%`}</Text>
        </View>
        <Text style={ui.styles.text}>{overviewDuration(waiting)}</Text>
      </View>
      <View style={{ borderTopWidth: 1, borderTopColor: c.border, marginTop: 12, paddingTop: 14, gap: 3 }}>
        <View style={row}>
          <Text style={ui.styles.text}>{matches ? summary?.costLabel?.label : cost.usd !== null && cost.partial ? "部分费用" : "费用"}</Text>
          <Text style={ui.styles.strong}>{cost.usd === null ? "未知" : `${cost.estimated ? "约 " : ""}${formatUsd(cost.usd)}`}</Text>
        </View>
        {cost.usd !== null && cost.partial ? (
          <Text style={ui.styles.muted}>
            {matches ? `仅计这 ${cost.callIds.length} 次，总费用未知。`
              : cost.callIds.length ? `仅计有金额的 ${cost.callIds.length} 次调用，总费用未知。` : "总费用未知。"}
          </Text>
        ) : null}
      </View>
    </View>
  );
}
