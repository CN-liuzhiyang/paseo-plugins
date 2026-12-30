import { useState, type ReactNode } from "react";
import { Pressable, TextInput, View, type ViewStyle } from "react-native";
import type { PanelData } from "../shared/panel";
import { MOODS, tint, type Colors } from "../shared/look";
import { Words } from "./text";

// How the panel and the question cards look: the pieces they share, so one thing looks the same wherever it is. Only the
// theme's own colors are used (no color of ours), so light and dark both read; every Text still goes through ./text.

export const GAP = 18;

export const Dot = ({ color, size = 8, ring, fill }: { color: string; size?: number; ring?: boolean; fill?: string }) => (
  <View style={{ width: size, height: size, borderRadius: size / 2, flexShrink: 0, ...(ring ? { backgroundColor: fill, borderWidth: 2, borderColor: color } : { backgroundColor: color }) }} />
);

/** The state of the affair: a colored dot and its word. "等你" is the loud one: a filled pill. */
export function StateBadge({ mood, c }: { mood: PanelData["mood"]; c: Colors }) {
  const m = MOODS[mood];
  const color = m.color(c);
  const loud = mood === "ask";
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, alignSelf: "flex-start", paddingHorizontal: 10, paddingVertical: 4, borderRadius: 999, backgroundColor: loud ? color : tint(color, "1f", c.surface2) }}>
      <Dot color={loud ? c.surface0 : color} />
      <Words style={{ color: loud ? c.surface0 : color, fontSize: 13, fontWeight: "700" }}>{m.label}</Words>
    </View>
  );
}

/** Remember a block per affair; unavailable device storage only loses this convenience. */
export function Section({ affairId, name, title, count, c, defaultOpen, summary, summaryAlways, disabled, children }: { affairId: string; name: string; title: string; count?: string | number; c: Colors; defaultOpen: boolean; summary?: ReactNode; summaryAlways?: boolean; disabled?: boolean; children?: ReactNode }) {
  const key = `affairs.section.${affairId}.${name}`;
  const [open, setOpen] = useState(() => {
    try { const saved = localStorage.getItem(key); return saved === null ? defaultOpen : saved === "1"; } catch { return defaultOpen; }
  });
  const toggle = () => {
    setOpen(!open);
    try { localStorage.setItem(key, open ? "0" : "1"); } catch { /* no storage: not remembered */ }
  };
  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: c.border }}>
      <Pressable testID={`section-${name}`} accessibilityRole={disabled ? undefined : "button"} accessibilityLabel={title} accessibilityState={disabled ? { disabled: true } : { expanded: open }} disabled={disabled} onPress={disabled ? undefined : toggle} style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 12, paddingHorizontal: 16 }}>
        <Words style={{ color: c.foregroundMuted, fontSize: 12, lineHeight: 18, textAlign: "center", width: 12, flexShrink: 0 }}>{disabled ? "" : open ? "▼" : "▶"}</Words>
        <Words style={{ color: c.foreground, fontSize: 13, fontWeight: "700", flexShrink: 0 }}>{title}</Words>
        {count !== undefined ? <Words style={{ color: c.foregroundMuted, fontSize: 12, flexShrink: 0 }}>{count}</Words> : null}
        {(!open || summaryAlways || disabled) && summary ? <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: 5 }}>{summary}</View> : null}
      </Pressable>
      {open && !disabled ? <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>{children}</View> : null}
    </View>
  );
}

/** A block's small heading: grey, small, spaced, never louder than what is under it. */
export const Heading = ({ text, c, right }: { text: string; c: Colors; right?: ReactNode }) => (
  <View style={{ flexDirection: "row", alignItems: "baseline", justifyContent: "space-between", gap: 8, marginTop: GAP, marginBottom: 8 }}>
    <Words style={{ color: c.foregroundMuted, fontSize: 11, fontWeight: "700", letterSpacing: 1 }}>{text}</Words>
    {right}
  </View>
);

/** A small label on a grey ground. */
export const Tag = ({ text, c, color }: { text: string; c: Colors; color?: string }) => (
  <View style={{ backgroundColor: c.surface2, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 1, flexShrink: 0, maxWidth: "50%" }}>
    <Words style={{ color: color ?? c.foregroundMuted, fontSize: 11, lineHeight: 16 }}>{text}</Words>
  </View>
);

/** A thin line between rows. */
export const Rule = ({ c }: { c: Colors }) => <View style={{ height: 1, backgroundColor: c.border, opacity: 0.6, marginVertical: 8 }} />;

/** A choice: filled when it is the recommended one (or the one thing to press), else outlined. */
export function ChoiceButton({ text, primary, c, onPress, disabled, picked, dim, testID }: { text: string; primary: boolean; c: Colors; onPress: () => void; disabled?: boolean; picked?: boolean; dim?: boolean; testID: string }) {
  const style: ViewStyle = {
    borderWidth: 1,
    borderColor: primary ? c.accent : picked ? c.accent : c.border,
    backgroundColor: primary ? c.accent : "transparent",
    borderRadius: 8,
    paddingHorizontal: 14,
    paddingVertical: 8,
    maxWidth: "100%",
    opacity: dim ? 0.5 : 1,
  };
  return (
    <Pressable testID={testID} accessibilityRole="button" disabled={disabled} onPress={onPress} style={style}>
      <Words style={{ color: primary ? c.accentForeground : c.foreground, fontSize: 14, fontWeight: primary ? "600" : "400" }}>{text}</Words>
    </Pressable>
  );
}

/** The answer in his own words, for when none of the choices fits; it goes the same way a choice does. */
export function OtherAnswer({ c, onSend, disabled, testID, value, onChange, label = "发送" }: { label?: string; c: Colors; onSend: (text: string) => void; disabled?: boolean; testID: string; value?: string; onChange?: (text: string) => void }) {
  const [own, setOwn] = useState("");
  // With `onChange` the owner keeps the words (and clears them once they are saved).
  const text = onChange ? value ?? "" : own;
  const setText = onChange ?? setOwn;
  const send = () => {
    const t = text.trim();
    if (!t || disabled) return;
    if (!onChange) setText("");
    onSend(t);
  };
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, width: "100%" }}>
      <TextInput
        testID={testID}
        accessibilityLabel="其他答案"
        placeholder="其他，直接写"
        placeholderTextColor={c.foregroundMuted}
        value={text}
        editable={!disabled}
        onChangeText={setText}
        onSubmitEditing={send}
        returnKeyType="send"
        style={{ flex: 1, minWidth: 0, color: c.foreground, borderColor: c.border, borderWidth: 1, backgroundColor: c.surface1, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 8, fontSize: 14 }}
      />
      <ChoiceButton testID={`${testID}-send`} text={label} primary={false} c={c} disabled={disabled || !text.trim()} dim={!text.trim()} onPress={send} />
    </View>
  );
}

/** Closing a question without answering it: a quiet link, and the press only asks "sure?"; the second press closes it. It is not an answer and the AI is not told now. */
export function DismissAsk({ c, onClose, disabled, testID }: { c: Colors; onClose: () => void; disabled?: boolean; testID: string }) {
  const [sure, setSure] = useState(false);
  if (!sure)
    return (
      <Pressable testID={testID} accessibilityRole="button" accessibilityLabel="关闭这个问题" disabled={disabled} onPress={() => setSure(true)} style={{ alignSelf: "flex-start", paddingVertical: 2 }}>
        <Words style={{ color: c.foregroundMuted, fontSize: 12 }}>不答了，关闭这个问题</Words>
      </Pressable>
    );
  return (
    <View style={{ gap: 8 }}>
      <Words style={{ color: c.foreground, fontSize: 13, lineHeight: 19 }}>确定关闭？不会通知 AI，它之后会知道你关了。</Words>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <ChoiceButton testID={`${testID}-yes`} text="确定关闭" primary={false} c={c} disabled={disabled} onPress={() => { setSure(false); onClose(); }} />
        <ChoiceButton testID={`${testID}-no`} text="再想想" primary={false} c={c} onPress={() => setSure(false)} />
      </View>
    </View>
  );
}

/** What a question says, the same on the progress panel and in the chat. `named`: the choices do not show which one is recommended, so the words do. */
export function AskText({ ask, c, named }: { ask: { line: string; body?: string; advice?: string; recommend?: string }; c: Colors; named?: boolean }) {
  const name = named && ask.recommend && (ask.advice !== undefined || !ask.line.includes(ask.recommend)) ? `${ask.recommend}。` : "";
  return <>
    {ask.body ?? ask.line ? <Words style={{ color: c.foregroundMuted, fontSize: 13, lineHeight: 19 }}>{ask.body ?? ask.line}</Words> : null}
    {name || ask.advice ? <Words style={{ color: c.foreground, fontSize: 13, lineHeight: 19 }}><Words style={{ fontWeight: "700" }}>{name ? "建议：" : "推荐理由："}</Words>{name}{ask.advice}</Words> : null}
  </>;
}

/** A question for him as a card: a warm wash, rounded, the question first and large, the choices under it. */
export function QuestionCard({ c, title, ask, children, size = 15, footer }: { c: Colors; title: string; ask: Parameters<typeof AskText>[0]["ask"]; children: ReactNode; size?: number; footer?: ReactNode }) {
  return (
    <View style={{ backgroundColor: tint(c.statusWarning, "1f", c.surface1), borderColor: tint(c.statusWarning, "66", c.border), borderWidth: 1, borderRadius: 12, padding: 14, gap: 10, marginBottom: 10 }}>
      <Words style={{ color: c.statusWarning, fontSize: 11, fontWeight: "700", letterSpacing: 1 }}>要你定</Words>
      <Words style={{ color: c.foreground, fontSize: size, lineHeight: size + 6, fontWeight: "700" }}>{title}</Words>
      <AskText ask={ask} c={c} />
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{children}</View>
      {footer}
    </View>
  );
}
