import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/react-native";
import { useState, type ReactNode } from "react";
import { Pressable, Text, TextInput, View } from "react-native";
import type { RunFilters } from "../shared/rpc";
import { clearRunFilters, type Records } from "./records-data";
import { Button, ProvideUi, useUi } from "./ui";

type Facet = "flow" | "status" | "affair" | "date";
type Option = Records["facets"]["flows"][number];
const TITLES: Record<Facet, string> = { flow: "流程", status: "状态", affair: "事项", date: "日期" };
const ICONS: Record<Facet, string> = { flow: "Workflow", status: "ListFilter", affair: "Folder", date: "CalendarDays" };

function localDay(value: number | undefined) {
  if (value === undefined) return "";
  const date = new Date(value);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map((part) => String(part).padStart(2, "0")).join("-");
}

function parseDay(value: string) {
  if (!/^\d{4}-\d\d-\d\d$/.test(value)) return NaN;
  const date = new Date(value + "T00:00:00");
  return localDay(date.valueOf()) === value ? date.valueOf() : NaN;
}

function nextDay(value: number, offset: number) {
  const next = new Date(value);
  next.setDate(next.getDate() + offset);
  return next.valueOf();
}

export function SearchBox({ value, label, onChange, height }: {
  value: string; label: string; onChange(value: string): void; height: number;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  return (
    <View style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, height, borderRadius: 8, borderWidth: 1, borderColor: c.border,
      backgroundColor: c.surface0, flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12 }}>
      <Icon name="Search" size={16} color={c.foregroundMuted} />
      <TextInput accessibilityLabel={label} placeholder={label} placeholderTextColor={c.foregroundMuted}
        value={value} maxLength={300} onChangeText={onChange} autoCorrect={false} returnKeyType="search"
        style={{ flex: 1, minWidth: 0, color: c.foreground, padding: 0, fontSize: 14, height: "100%" }} />
      {value ? <Pressable accessibilityRole="button" accessibilityLabel="清除搜索" onPress={() => onChange("")}
        hitSlop={8} style={{ justifyContent: "center", height: "100%" }}>
        <Icon name="X" size={15} color={c.foregroundMuted} />
      </Pressable> : null}
    </View>
  );
}

function PickerRow({ label, selected, trailing, onPress }: {
  label: string; selected?: boolean; trailing?: ReactNode; onPress(): void;
}) {
  const ui = useUi();
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ selected }} onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", minHeight: 44, alignItems: "center", gap: 10, paddingHorizontal: 10,
        borderRadius: 7, backgroundColor: pressed || selected ? ui.tint("accent") : "transparent" })}>
      <Text style={[ui.styles.text, { flex: 1 }]}>{label}</Text>
      {trailing}
      {selected ? <Icon name="Check" size={16} color={ui.theme.colors.accent} /> : null}
    </Pressable>
  );
}

function Dates({ days, filters, change }: {
  days: Option[]; filters: RunFilters; change(next: Pick<RunFilters, "from" | "until">): void;
}) {
  const ui = useUi();
  const [first, setFirst] = useState(localDay(filters.from));
  const [last, setLast] = useState(localDay(filters.until === undefined ? undefined : nextDay(filters.until, -1)));
  const [error, setError] = useState(false);
  const apply = () => {
    const from = parseDay(first || last);
    const end = parseDay(last || first);
    if (!Number.isFinite(from) || !Number.isFinite(end) || end < from) {
      setError(true);
      return;
    }
    change({ from, until: nextDay(end, 1) });
  };
  const inputStyle = { ...ui.styles.text, borderColor: ui.theme.colors.border, borderWidth: 1, borderRadius: 6, minHeight: 44, paddingHorizontal: 8 };
  return (
    <View style={{ gap: 8 }}>
      <PickerRow label="全部日期" selected={filters.from === undefined && filters.until === undefined} onPress={() => change({ from: undefined, until: undefined })} />
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={ui.styles.small}>开始日期</Text>
          <TextInput style={inputStyle} accessibilityLabel="开始日期" placeholder="YYYY-MM-DD" placeholderTextColor={ui.theme.colors.foregroundMuted}
            value={first} maxLength={10} onChangeText={setFirst} />
        </View>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={ui.styles.small}>结束日期</Text>
          <TextInput style={inputStyle} accessibilityLabel="结束日期" placeholder="YYYY-MM-DD" placeholderTextColor={ui.theme.colors.foregroundMuted}
            value={last} maxLength={10} onChangeText={setLast} />
        </View>
      </View>
      <Button label="应用日期" onPress={apply} />
      {error ? <Text style={{ color: ui.tone("danger") }}>输入有效日期，结束日期应晚于或等于开始日期。</Text> : null}
      {days.map((day) => (
        <PickerRow key={day.value} label={day.label} trailing={<Text style={ui.styles.small}>{day.count} 次</Text>}
          selected={day.value === first && day.value === last}
          onPress={() => {
            const from = parseDay(day.value);
            change({ from, until: nextDay(from, 1) });
          }} />
      ))}
    </View>
  );
}

export function RunFiltersBar({ data, filters, rail, mobile, onChange }: {
  data: Records | null; filters: RunFilters; rail: boolean; mobile: boolean; onChange(value: RunFilters): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const [open, setOpen] = useState<Facet | null>(null);
  const options = { flow: data?.facets.flows ?? [], status: data?.facets.statuses ?? [], affair: data?.facets.affairs ?? [] };
  const active = { flow: Boolean(filters.flow), status: Boolean(filters.status), affair: Boolean(filters.affair), date: filters.from !== undefined || filters.until !== undefined };
  const facets: Facet[] = rail ? ["status", "affair", "date"] : ["flow", "status", "affair", "date"];
  const buttons = facets.map((facet) => (
    <Pressable key={facet} accessibilityRole="button" accessibilityLabel={TITLES[facet]}
      accessibilityState={{ expanded: open === facet }} onPress={() => setOpen(facet)}
      style={({ pressed }) => ({ flex: mobile ? 1 : undefined, height: mobile ? 44 : 36, borderWidth: 1, borderRadius: 8,
        borderColor: active[facet] ? c.accent : c.border, backgroundColor: active[facet] || pressed ? ui.tint("accent") : c.surface0,
        paddingHorizontal: mobile ? 4 : 10, minWidth: 0, flexDirection: "row", gap: 5, alignItems: "center", justifyContent: "center" })}>
      <Icon name={ICONS[facet]} size={14} color={active[facet] ? c.accent : c.foregroundMuted} />
      <Text style={{ color: active[facet] ? c.accent : c.foreground, fontSize: 13 }}>{TITLES[facet]}</Text>
      {mobile ? null : <Icon name="ChevronDown" size={13} color={c.foregroundMuted} />}
    </Pressable>
  ));
  return (
    <>
      <View style={{ flexDirection: mobile ? "column" : "row", gap: 8, alignItems: mobile ? "stretch" : "center" }}>
        <SearchBox label="搜单号、事项、流程名或摘要" value={filters.text} onChange={(text) => onChange({ ...filters, text })} height={mobile ? 44 : 36} />
        {mobile ? <View style={{ flexDirection: "row", gap: 6 }}>{buttons}</View> : buttons}
      </View>
      <Modal title={open ? TITLES[open] : ""} open={open !== null} onOpenChange={(shown) => { if (!shown) setOpen(null); }}>
        <Modal.Content>
          <ProvideUi ui={ui}>
            <ScrollView style={{ maxHeight: 490 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 4 }}>
              {open === "date" ? <Dates days={data?.facets.days ?? []} filters={filters} change={(value) => {
                onChange({ ...filters, ...value });
                setOpen(null);
              }} /> : open ? (
                <>
                  <PickerRow label={"全部" + TITLES[open]} selected={!filters[open]}
                    onPress={() => { onChange({ ...filters, [open]: undefined }); setOpen(null); }} />
                  {options[open].map(({ value, label, count }) => (
                    <PickerRow key={value} label={label} selected={filters[open] === value}
                      trailing={<Text style={ui.styles.small}>{count} 次</Text>}
                      onPress={() => { onChange({ ...filters, [open]: value }); setOpen(null); }} />
                  ))}
                </>
              ) : null}
            </ScrollView>
          </ProvideUi>
        </Modal.Content>
      </Modal>
    </>
  );
}

export function FilterTags({ filters, data, onChange }: {
  filters: RunFilters; data: Records; onChange(value: RunFilters): void;
}) {
  const ui = useUi();
  const c = ui.theme.colors;
  const range = localDay(filters.from);
  const last = localDay(filters.until === undefined ? undefined : nextDay(filters.until, -1));
  const tags = [
    { label: filters.flow, remove: () => onChange({ ...filters, flow: undefined }) },
    { label: filters.status && (data.facets.statuses.find(({ value }) => value === filters.status)?.label ?? filters.status),
      remove: () => onChange({ ...filters, status: undefined }) },
    { label: filters.affair && (data.facets.affairs.find(({ value }) => value === filters.affair)?.label ?? "事项"),
      remove: () => onChange({ ...filters, affair: undefined }) },
    { label: range === last ? range : [range, last].filter(Boolean).join(" 至 "),
      remove: () => onChange({ ...filters, from: undefined, until: undefined }) },
  ].filter((tag) => tag.label);
  if (!filters.text.trim() && !tags.length) return null;
  return (
    <View style={[ui.styles.row, { gap: 7, paddingBottom: 12 }]}>
      <Text style={ui.styles.strong}>{data.matchedChains} 件 · {data.matchedRuns} 次</Text>
      {tags.map((tag, index) => (
        <Pressable key={index} accessibilityRole="button" accessibilityLabel={"移除 " + tag.label} onPress={tag.remove}
          style={{ flexDirection: "row", alignItems: "center", gap: 5, borderRadius: 6, paddingHorizontal: 8, minHeight: ui.compact ? 44 : 28,
            maxWidth: "75%", backgroundColor: ui.tint("accent") }}>
          <Text style={{ color: c.accent, flexShrink: 1, fontSize: 12 }} numberOfLines={1}>{tag.label}</Text>
          <Icon name="X" size={13} color={c.accent} />
        </Pressable>
      ))}
      <Pressable accessibilityRole="button" onPress={() => onChange(clearRunFilters())}
        style={{ marginLeft: "auto", justifyContent: "center", minHeight: ui.compact ? 44 : 28 }}>
        <Text style={ui.styles.small}>清除条件</Text>
      </Pressable>
    </View>
  );
}
