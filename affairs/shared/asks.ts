import type { PanelData } from "./panel";

// The pure part of the questions on the progress panel: which rows there are, in what order, and which one is open.

export type PanelAsk = PanelData["asks"][number];
export type AskRow = { ask: PanelAsk; state: "open" | "sending" | "done"; said: string; at: number };

/** A poll that left before his answer was saved may still show the question; after this long it really is still open. */
export const STALE_MS = 10_000;
/** How long "已记下" stays once nothing is left to answer. */
export const KEEP_MS = 60_000;
export const ELSEWHERE = "这题已经处理了";

/**
 * The rows after a new read (`asks` comes oldest first). Newest on top. A question that was answered or went away keeps
 * its place as a receipt, so nothing moves under his finger.
 */
export function reconcile(rows: AskRow[], asks: PanelAsk[], now: number): AskRow[] {
  const fresh = new Map(asks.map((a) => [a.id, a]));
  const kept = rows.map((r): AskRow => {
    const ask = fresh.get(r.ask.id);
    if (r.state === "sending") return ask ? { ...r, ask } : r;
    if (r.state === "done") return ask && now - r.at > STALE_MS ? { ask, state: "open", said: "", at: now } : r;
    return ask ? { ...r, ask } : { ...r, state: "done", said: ELSEWHERE, at: now };
  });
  const known = new Set(rows.map((r) => r.ask.id));
  const added = asks.filter((a) => !known.has(a.id)).reverse().map((ask): AskRow => ({ ask, state: "open", said: "", at: now }));
  const all = [...added, ...kept];
  const left = all.some((r) => r.state !== "done");
  if (added.length && !kept.some((r) => r.state !== "done")) return added;
  return left ? all : all.filter((r) => now - r.at <= KEEP_MS);
}

/** What he chose for one question while answering several together; nothing is sent until he submits. */
export type Pick = { text: string; version: string };
export type Picks = Record<string, Pick>;

/** The choices that still stand: the question is open and reads as it did when he chose. */
export const standing = (rows: AskRow[], picks: Picks): Picks => Object.fromEntries(rows.flatMap(({ ask, state }) => {
  const pick = picks[ask.id];
  return pick && state !== "done" && ask.version === pick.version ? [[ask.id, pick]] : [];
}));

/** How many of the open questions can be answered together. */
export const groupable = (rows: AskRow[]) => rows.filter((r) => r.state !== "done" && r.ask.version).length;

/** True when the rows moved: the choices are held for a moment so a press meant for one place cannot land on another. */
export const moved = (before: AskRow[], after: AskRow[]) => before.length !== after.length || before.some((r, i) => r.ask.id !== after[i].ask.id || r.state !== after[i].state);

/** The open one: what he opened, while it can be answered; before he touches the list, the newest. */
export function openRow(rows: AskRow[], current: string, touched: boolean): string {
  const open = rows.filter((r) => r.state !== "done");
  if (open.some((r) => r.ask.id === current) && touched) return current;
  return touched ? "" : open[0]?.ask.id ?? "";
}