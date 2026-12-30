import { Pressable, Text, View } from "react-native";
import { formatTime } from "../shared/format";
import { modelResolutionLine, type RunState } from "../shared/run";
import { Fold, MONO, useUi } from "./ui";

// The evidence layer: the events as the runtime wrote them, and whatever did not fit the contract.

/** Past this many rows the table shows the newest ones; the file itself has them all. */
const MAX_ROWS = 2_000;
/** Fields too long for a table cell; the drawer shows them in full. */
const LONG = new Set(["v", "seq", "ts", "runId", "kind", "prompt", "schema", "content", "brief", "fence", "flow", "schemaFingerprint"]);

export function eventRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function rest(event: Record<string, unknown>): string {
  const shown = Object.fromEntries(Object.entries(event).filter(([key]) => !LONG.has(key)));
  const text = JSON.stringify(shown);
  return text.length > 220 ? `${text.slice(0, 219)}…` : text;
}

export function EventsView({
  events,
  run,
  now,
  onOpenEvent,
}: {
  events: readonly unknown[];
  run: RunState;
  now: number;
  onOpenEvent(index: number): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const first = Math.max(0, events.length - MAX_ROWS);
  const rows = events.slice(first);
  const unknown = Object.entries(run.unknownKinds);
  const cell = { fontFamily: MONO, fontSize: 11.5, lineHeight: 16, color: c.foregroundMuted, flexShrink: 0 } as const;
  return (
    <View style={{ gap: 8 }}>
      <Text style={ui.styles.small}>
        点一行查看或复制事件全文。
      </Text>
      {run.problems.length > 0 || unknown.length > 0 ? (
        <Fold
          label="读取时的问题"
          hint={[
            run.problems.length ? `${run.problems.length} 处不合契约` : null,
            unknown.length ? `${unknown.length} 种不认识的事件（按契约忽略）` : null,
          ]
            .filter(Boolean)
            .join("，")}
          initiallyOpen
        >
          <View style={[ui.styles.card, { gap: 4 }]}>
            {run.problems.map((text, index) => (
              <Text key={index} style={{ color: ui.tone("warning"), fontSize: 13 }} selectable>
                {text}
              </Text>
            ))}
            {unknown.map(([kind, count]) => (
              <Text key={kind} style={ui.styles.muted}>
                不认识的事件 {kind} × {count}：按契约忽略
              </Text>
            ))}
          </View>
        </Fold>
      ) : null}
      {events.length > MAX_ROWS ? <Text style={ui.styles.small}>只列最近 {MAX_ROWS} 条，共 {events.length} 条。</Text> : null}
      <View style={{ borderTopWidth: 1, borderTopColor: c.border }}>
        {rows.map((value, index) => {
          const event = eventRecord(value) ?? {};
          const kind = String(event.kind ?? "?");
          const level = event.kind === "log" ? event.level : null;
          const model = kind === "model.resolved" ? modelResolutionLine(event) : null;
          return (
            <Pressable
              key={index}
              accessibilityRole="button"
              accessibilityLabel={`事件 ${String(event.seq ?? first + index)} ${kind}`}
              onPress={() => onOpenEvent(first + index)}
              style={({ pressed }) => ({
                flexDirection: "row",
                gap: 8,
                paddingVertical: 3,
                borderBottomWidth: 1,
                borderBottomColor: c.border,
                backgroundColor: pressed ? c.surface1 : "transparent",
              })}
            >
              <Text style={[cell, { width: 30, textAlign: "right" }]}>{String(event.seq ?? "")}</Text>
              <Text style={[cell, { width: ui.compact ? 58 : 72 }]}>{formatTime(typeof event.ts === "string" ? event.ts : null, now)}</Text>
              <Text style={[cell, { width: 82, color: c.foreground }]}>{kind}</Text>
              <Text
                style={[
                  cell,
                  { flex: 1, flexShrink: 1, minWidth: 0 },
                  level === "error" ? { color: ui.tone("danger") } : level === "warn" ? { color: ui.tone("warning") } : null,
                ]}
                numberOfLines={model ? 1 : 3}
                selectable
              >
                {model ?? rest(event)}
              </Text>
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}
