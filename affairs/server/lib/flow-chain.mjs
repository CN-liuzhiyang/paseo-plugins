import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { isOpen } from "./log.mjs";
import { primaryLink } from "./links.mjs";
import { canResume } from "./flows.mjs";

const DAY = 24 * 60 * 60_000;
export const DEFAULT_CHAIN_RESUMES = 10;
export const chainResumesOf = (policy) => policy.flows?.chainMaxResumes === undefined ? DEFAULT_CHAIN_RESUMES : policy.flows.chainMaxResumes;
export const DEFAULT_CHAIN_RESOLVED_RESUMES = 3;
export const chainResolvedResumesOf = (policy) => policy.flows?.chainMaxResolvedResumes === undefined ? DEFAULT_CHAIN_RESOLVED_RESUMES : policy.flows.chainMaxResolvedResumes;

// Same wire fingerprint as orchestration/runtime/resume-point.mjs. The installed plugin need not sit beside that runtime.
function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
const hash = (value) => createHash("sha256").update(value).digest("hex");
export const inputPrint = (flow, input) => hash(canonical({ flow, input })).slice(0, 16);

export function chainAuthorization(s, said, print) {
  return { said, inputPrint: print, link: primaryLink(s), workspaceId: s.workspaceId, workdir: s.workdir };
}

// Common standalone stop instructions. The pause/stop commands also record a durable stop for other phrasings.
const STOP_WORDS = /(?:^|[。！!；;\n])\s*(?:好[，,]\s*)?(?:(?:请|这次|这条|这件事|这个|目前|同步|流程|把|让|我们|我|你|就|可以|先|暂时|现在)\s*)*(?:暂停|停止|停一下|停了吧|停下来|停(?:[。！!，,\s]|$)|到此为止|到这(?:里|儿)(?:为止)?|先放一放|(?:别|不用|不要)(?:再|继续|接着|往下|自动)?(?:续跑|跑)|结束(?:这次|这条|同步|流程|事项|了|吧|[。！!]|$))/u;

export function chainCancellation(s, after) {
  if (!isOpen(s) || s.system) return "事项已关闭，请由他重新决定是否继续。";
  if (s.held || s.lines.some((l) => l.seq > after && (
    (l.kind === "status" && l.status !== "watching") || (l.kind === "hold" && l.on !== false)
    || (l.kind === "next" && l.pauseFlow === true)
  ))) return "事项已暂停、停止或关闭，请等他重新授权。";
  const authorizedAt = Date.parse(s.lines.find((l) => l.seq === after)?.ts);
  if (s.lines.some((m) => m.kind === "said" && m.seq > after && m.by === "user" && m.via !== "chat-agent" && !(Date.parse(m.ts) < authorizedAt)
    && (STOP_WORDS.test(m.text) || /^\s*(?:pause|stop|end)[.!]?\s*$/i.test(m.text)))) {
    return "他说过暂停、停止或结束，请等他重新授权。";
  }
  return "";
}

const WAIT = /^FlowWait:(CI|release)\b/;
const RETRYABLE = /^FlowRetryable:([\w-]+):([\w.-]+)$/;
const REVIEW = /^FlowNeedsHuman:review /;
const HUMAN = new Map([
  ["FlowNeedsHuman", "流程需要人工判断，请先查结束记录。"],
  ["ResolutionNeedsHuman", "冲突需要人工判断，请先看冲突记录。"],
  ["ResolutionScopeViolation", "改动超出了允许范围，请由负责人检查工作区。"],
  ["ResolutionAgentUnsettled", "上一步的代理可能还在运行，请先确认它已停下。"],
  ["RepairBlocked", "修复需要人工判断，请先看修复记录。"],
  ["RepairInterrupted", "修复中断时还没检查改动范围，请先检查工作区。"],
  ["RepairBudgetExceeded", "流程的修复额度已用尽，请先核对花费。"],
  ["RepairRoundsExceeded", "流程的修复次数已用尽，请先看修复记录。"],
  ["RepairProtectedFile", "受保护的文件被改动，请由负责人检查工作区。"],
]);
const steps = { prepare: "准备同步", "resolve-verify": "解决冲突和验证", "push-pr": "推送同步 PR", ci: "CI 检查", review: "独立复核", merge: "合并", "notes-next": "发布说明", tag: "发布", "release-check": "核对发布" };

function stableMessage(message) {
  return String(message ?? "")
    .replace(/\\/g, "/")
    .replace(/\b\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d)?\b/gi, "<time>")
    .replace(/\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b/gi, "<run>")
    .replace(/([\\/]runs[\\/])[\w.-]+(?=[\\/])/gi, "$1<run>")
    .replace(/(\bgh run view\s+)\d+\b/gi, "$1<run>")
    .replace(/(\brun(?:[-_ ]?id)?(?:\s*[:=#]\s*|\s+))\d+\b/gi, "$1<run>")
    .replace(/\b\d+(?:\.\d+)?ms\b/g, "<duration>")
    .replace(/\s+/g, " ").trim();
}

/** A human stop needs a resolution from the main chat. Automatic runs only use explicit retry signals. */
export function chainStop(st, resolved = false) {
  const gate = st?.gates?.find((g) => g.state !== "allowed");
  if (gate) return { refusal: ({ waiting: "正在等他点确认卡。", denied: "确认卡被拒绝，请等他决定下一步。", expired: "确认卡已超时，请等他决定下一步。" })[gate.state] ?? "确认卡没有完成，请先检查卡片。" };
  const review = st?.outcome === "stopped" && REVIEW.test(st.stop?.reason ?? "");
  const human = HUMAN.get(st?.error?.name) ?? (review ? "独立复核要求修改，请先查看复核报告。" : "");
  const tag = st?.phase?.id === "tag" || RETRYABLE.exec(st?.error?.name ?? "")?.[1] === "tag";
  if (!resolved && human) return { refusal: `${human}${canResume(st) && st.outcome !== "timeout" && !tag ? "查明并处理后用 --resume --chain --resolved-file F 续跑，或请他说一句。" : ""}` };
  if (st?.outcome === "done") return { refusal: "流程已完成，这次授权已经结束。" };
  if (st?.outcome === "timeout") return { refusal: "流程超时，之前的步骤可能还在运行，请先确认已停下。" };
  if (!canResume(st)) return { refusal: "没有明确的续跑位置，请由负责人先核实流程状态。" };
  if (resolved) {
    if (tag) return { refusal: "打 tag 阶段停了，请等他决定下一步。" };
    if (!human) return { refusal: "--resolved-file 只用于需要人工处理的停点。" };
    const kind = review ? "FlowNeedsHuman:review" : st.error.name;
    const message = review ? st.stop.reason : st.error.message;
    return { fingerprint: hash(JSON.stringify([st.phase?.id, kind, stableMessage(message)])), reason: human };
  }
  const wait = st.outcome === "stopped" && WAIT.exec(st.stop?.reason ?? "");
  const retry = st.outcome === "failed" && RETRYABLE.exec(st.error?.name ?? "");
  if (!wait && !retry) return { refusal: "流程没有标明这个停点可以自动续跑，请由负责人先核实。" };
  const step = retry?.[1] ?? (wait[1] === "CI" ? "ci" : "release-check");
  const message = wait ? st.stop.reason : st.error?.message;
  const reason = wait ? `${wait[1] === "CI" ? "CI" : "发布"}仍在等待` : `${steps[step] ?? st.phase?.title ?? step}出错`;
  return { fingerprint: hash(JSON.stringify([step, stableMessage(message)])), reason };
}

export function chainRoot(s, run) {
  const id = run.chainAuth ? run.runId : run.authorizedByRoot;
  return id ? s.flows.find((f) => f.runId === id && !f.failed && f.chainAuth) : null;
}

function publishingRefusal(f, st) {
  if (st.flow !== "paseo-sync" || st.phase?.id !== "release") return "";
  // status calls the whole phase "release". The run records the narrower timed actions as `do` calls.
  try {
    const actions = readFileSync(f.events, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const step = actions.findLast((event) => event.kind === "call.start" && event.type === "do" && event.phase === "release")?.name;
    if (step === "tag") return "打 tag 阶段停了，请等他决定下一步。";
    if (["review", "merge", "notes-next", "release-check"].includes(step)) return "";
  } catch {
    // Refuse below when the release step cannot be identified from the run log.
  }
  return "无法确认发布阶段停在哪一步，请先核实运行记录。";
}

export function checkChain(ctx, s, f, st, automatic, resolved = false) {
  const root = chainRoot(s, f);
  if (!root || f.trial) return { fail: "这次运行没有续跑授权，请用他说的新一句话授权。" };
  const { chainAuth } = root;
  if (s.flows.findLast((x) => !x.failed)?.runId !== f.runId) return { superseded: true, fail: "已有更新的运行，请看最新一次。" };
  if (f.outcome === "done" || st?.outcome === "done") return { fail: "流程已完成，这次授权已经结束。" };
  if (ctx.now() - Date.parse(f.at) >= DAY) return { fail: "这条流程已超过 24 小时没有续跑，请等他重新授权。" };
  if (resolved && ctx.now() - Date.parse(root.at) >= DAY) return { fail: "这次续跑授权已超过 24 小时，请等他重新授权。" };
  if (!s.said.some((m) => m.seq === chainAuth.said && m.by === "user" && m.via !== "chat-agent" && !m.undone)) return { fail: "授权原话已撤回，请等他说一句新的。" };
  const cancelled = chainCancellation(s, chainAuth.said);
  if (cancelled) return { fail: cancelled };
  if (chainAuth.link !== primaryLink(s) || chainAuth.workspaceId !== s.workspaceId || chainAuth.workdir !== s.workdir) return { fail: "事项的目标或工作区已变，请等他重新授权。" };
  const stop = chainStop(st, resolved);
  if (stop.refusal) return { fail: stop.refusal };
  if (st.flow !== root.flow || st.resume.flow !== root.flow || st.resume.print !== chainAuth.inputPrint) return { fail: "流程、目标、模式或输入已变，请等他重新授权。" };
  const max = chainResumesOf(ctx.policy);
  const resumed = s.flows.filter((x) => !x.failed && x.authorizedByRoot === root.runId);
  const count = resumed.length;
  if (!Number.isInteger(max) || max < 0 || count >= max) return { fail: `这条流程已到续跑上限（${Number.isInteger(max) && max >= 0 ? max : 0} 次），请等他决定下一步。` };
  if (resolved) {
    const refusal = publishingRefusal(f, st);
    if (refusal) return { fail: refusal };
    const prior = resumed.find((x) => x.runId === f.resumeOf);
    if (f.resolved?.stopPrint === stop.fingerprint && prior?.resolved?.stopPrint === stop.fingerprint) {
      return { fail: "同一处重复停，主对话的处理没解决问题，请他看。" };
    }
    const cap = chainResolvedResumesOf(ctx.policy);
    const used = resumed.filter((x) => x.resolved).length;
    if (!Number.isInteger(cap) || cap < 0 || used >= cap) return { fail: `这条流程已到主对话查明后续跑的上限（${Number.isInteger(cap) && cap >= 0 ? cap : 0} 次），请等他决定下一步。` };
  }
  if (automatic && f.resumeOf && s.flows.find((x) => x.runId === f.resumeOf)?.chainStopPrint === stop.fingerprint) {
    return { fail: `同一处连续停了两次（${stop.reason}）。请主对话先查原因，修好后用 --resume --chain 接着跑。` };
  }
  return { root, count: count + 1, reason: stop.reason, stopPrint: stop.fingerprint };
}

/** Affairs starts runs on the local daemon. Give the child a config with no steward so only affairs handles its end. */
export function withoutRuntimeSteward(env, file) {
  const named = env.ORCH_CONFIG;
  let config = {};
  try {
    config = JSON.parse(readFileSync(named || path.join(os.homedir(), ".paseo-orchestration", "config.json"), "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    if (named || error.code !== "ENOENT") throw error;
  }
  // The child only uses the local daemon. Do not copy remote host pairing URLs into affair data.
  const { stewards, hosts, ...local } = config;
  writeFileSync(file, JSON.stringify(local));
  return { ...env, ORCH_CONFIG: file };
}
