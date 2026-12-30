import { createHash } from "node:crypto";
import { isOpen } from "./log.mjs";
import { modeOf } from "./mode.mjs";

// Answering several questions of one affair with one submit. Each choice is still his own answer to its own question; only the telling is shared.

export const versionOf = (s, q) => createHash("sha256").update(JSON.stringify([s.id, s.workspaceId, s.chatId, s.held, s.mode, q.id, q.seq, q.at, q.title, q.line, q.options, q.batch, q.for, q.starts, q.runs, q.proposal])).digest("hex");
export const batchAllowed = (policy, s) => isOpen(s) && !s.held && !s.system && !s.archived && !s.chainBroken && s.chatId && modeOf(s, policy) === "drive";

/** Words that end the affair the moment they are recorded as an answer. */
export const ENDS = /^不用盯了$/;

/**
 * Why this question has to be answered by itself; "" when it can go with others. Only what the plugin itself carries out on
 * the press counts (money, a flow, a changed plan, ending the affair). A permission that is only in the words is the
 * chat's to read, and reads the same whether it came alone or with others. A question that waits on another open one
 * (`dependsOn`, declared by the asker) is not answered in the same breath as that one.
 */
export function aloneWhy(q, asks = []) {
  const first = q.dependsOn && asks.find((a) => a.id === q.dependsOn && a.state === "open");
  if (first) return `这题要等「${first.title}」定了再答。`;
  if (String(q.for).startsWith("budget:")) return "这题定额度，点了就生效，要单独答。";
  if (q.starts || Object.keys(q.runs ?? {}).length) return "这题点了会直接开跑流程，要单独答。";
  if (q.for || q.proposal || q.options.some((o) => ENDS.test(o.trim()))) return "这题点了会直接改安排，要单独答。";
  return "";
}
