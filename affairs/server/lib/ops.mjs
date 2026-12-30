import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { askFields, buildFacts, checkReport, earliestOf, mentionsDay, plainText, secretIn, skeletonOf, textProblem, verifyEvidence } from "./check.mjs";
import { dayStart, flowLook, mayLook, tripped } from "./limits.mjs";
import { canResume, resumeRefusal, eventsFile, flowsOf, labelOf, endedAfterNow, liveOf, logDirOf, lostLike, marksOf, readGateCarrier, sentenceOf, orchCommand, orchLogDir, outcomeText, parseDuration, perDayOf, prepareInput, readStatus, runEnv, startRun } from "./flows.mjs";
import { CHAIN_EXPIRED, chainAnswer, chainAuthorization, chainCancellation, chainDeadline, chainRoot, chainScope, chainScopeMatches, chainSourceSeq, chainStop, checkChain, inputPrint, withoutRuntimeSteward } from "./flow-chain.mjs";
import { append, fold, ID, isOpen, listIds, load as loadState, read } from "./log.mjs";
import { policyProblems } from "./policy.mjs";
import { json, makeRun, patchScheduleModel, whyOf } from "./paseo.mjs";
import { modelClient } from "./models.mjs";
import * as readers from "./readers.mjs";
import { stepFields, stepLines } from "./steps.mjs";
import * as schedule from "./schedule.mjs";
import { isoLocal, localParts, parseLocal, speak } from "./time.mjs";
import { ago, attachSummary, linkOf, md, say, sentOf, stamp } from "./view.mjs";
import { clampMax, findTurns, handoffSection, normalize, oneTurn, parseLogs, sayHistory } from "./history.mjs";
import { hrefOf, normalizedLink, primaryLink, parseLink, usableTemplates } from "./links.mjs";
import { finishWork, outsideText, refreshWork, restoreWork, saveWork, sizeWarnings, workTexts } from "./workdir-git.mjs";
import { projectList } from "./project-context.mjs";
import { chatHandbooks, responsibilityLines } from "./chat.mjs";
import { keep } from "./attach.mjs";
import * as workspace from "./workspace.mjs";
import { loadPolicy, defaultRoot } from "./policy.mjs";
import { modeOf, modeText } from "./mode.mjs";
import { budgetGate, budgetText } from "./drive.mjs";
import { nudgeWhy } from "./nudge.mjs";
import { aloneWhy, batchAllowed, ENDS, versionOf } from "./together.mjs";

// The operations behind the `affair` command and the plugin. Every one reads the log, appends to it and then makes
// Paseo (schedule, workspace) agree; the replies are the sentences a person may read.

/** @typedef {{ ok: boolean, text: string, [key: string]: any }} Result */

// The host evaluates a plugin as one bundle, where import.meta.url is not there: run from the plugin, the command's
// path comes from policy.binPath; run as the command itself, it is this file's own place.
const HERE = (() => {
  try {
    return path.dirname(fileURLToPath(import.meta.url));
  } catch {
    return "";
  }
})();
export const BIN = HERE ? path.join(HERE, "..", "..", "bin", "affair.mjs") : "";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const STALE_RUN_MS = 45 * 60_000;
/** Taking an affair up again is something he says at the start of a sentence ("还没完", "接着盯洗牙"); "不用接着盯了" is not. */
const REOPEN = /^\s*(?:还没完|接着盯)/;
/** A look that was checked when it was asked for may start within this long without being checked again. */
const CLEARED_MS = 10 * 60_000;

export function makeCtx(options = {}) {
  const root = options.root ?? defaultRoot();
  const paseoHome = options.paseoHome ?? process.env.PASEO_HOME ?? "";
  const policy = options.policy ?? loadPolicy(root);
  const run = options.run ?? makeRun({ home: paseoHome || null });
  const bin = policy.binPath || BIN;
  const flags = [options.root ? `--root "${root}"` : "", options.paseoHome ? `--paseo-home "${paseoHome}"` : ""].filter(Boolean).join(" ");
  return {
    root, policy, paseoHome,
    run,
    models: modelClient({ policy, bin, paseoHome, query: options.modelQuery }),
    patchSchedule: options.patchSchedule ?? ((id, config) => patchScheduleModel(run, bin, id, config)),
    now: options.now ?? Date.now,
    command: options.command ?? ((policy.binPath || BIN) ? `node "${policy.binPath || BIN}"` : "affair") + (flags ? ` ${flags}` : ""),
    waitMs: options.waitMs ?? 3000,
    // A look asked for while Paseo still counts the last as running is tried again this many times, this many ms apart.
    runRetries: options.runRetries ?? 4,
    runRetryMs: options.runRetryMs ?? 1500,
    // Who is calling: "human" (the person's side: a conversation, the plugin) or "look" (a session the schedule started).
    // The command works it out from the session it runs in; there is no way to say it in words or in the environment.
    by: options.by ?? "human",
    // For a chat session: the one affair it is the chat of (it can touch no other).
    chatFor: options.chatFor ?? "",
    agentId: options.agentId ?? "",
    // `flow`: how long to wait for a started run to show itself, and how a process is made (a test puts its own).
    flowWaitMs: options.flowWaitMs ?? 8000,
    flowStart: options.flowStart,
    // What the plugin last saw of each run it follows, by run id: { st, lostAt? }. The sentences on the chat and the panel are drawn from it.
    flowNow: new Map(),
    // A run that reads as lost is believed only if it still does this long after it first did (a machine that slept reads as lost for a moment).
    lostConfirmMs: options.lostConfirmMs ?? 35_000,
    heartbeatMs: options.heartbeatMs ?? 30_000,
    pause: options.pause ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
  };
}

/** @returns {any} */
const state = (ctx, id) => loadStateWithLines(ctx.root, id, ctx.policy);

function loadStateWithLines(root, id, policy) {
  const lines = read(root, id);
  return { ...loadState(root, id, policy), lines };
}

const write = (ctx, id, entries) => {
  const lines = append(ctx.root, id, entries, { now: ctx.now(), tz: ctx.policy.tz });
  if (lines.some((e) => ["created", "mode", "budget", "asked", "report", "answered", "ask.dismiss", "link", "project", "retitle", "next", "note"].includes(e.kind))) refreshWork(ctx, loadState(ctx.root, id, ctx.policy));
  return lines;
};
/** @returns {Result} */
const fail = (text) => ({ ok: false, text });

const refuseSecret = (text) => (secretIn(text) ? fail(`这句话里有${secretIn(text)}的东西，没记下。要记就说「有个令牌」，别贴原文。`) : null);

export function paseoUrl(ctx, s) {
  const home = ctx.paseoHome || path.join(process.env.USERPROFILE || process.env.HOME || "", ".paseo");
  const file = path.join(home, "server-id");
  const talk = s.chatId || s.conversationId;
  if (!talk || !existsSync(file)) return "";
  const server = readFileSync(file, "utf8").trim();
  // https, not paseo://: POPO renders it as a link and the web app opens the affair's own workspace (checked by hand 2026-11-03).
  return s.workspaceId ? `https://app.paseo.sh/h/${server}/workspace/${s.workspaceId}` : `https://app.paseo.sh/h/${server}/agent/${talk}`;
}

const linkTextOf = (ctx, s) => linkOf(paseoUrl(ctx, s), ctx.policy);

export function writeProgress(ctx, s) {
  const dir = path.join(ctx.root, s.id);
  mkdirSync(dir, { recursive: true });
  const sent = sentOf(s);
  const lines = [`# ${s.title}`, `目标：${s.goal}`, `现在：${s.nowText}`, s.next ? `下次：${s.next.at}（${s.next.waitingFor}）` : "", "", "记住的：", ...s.facts.map((f) => `- ${f}`)];
  if (sent.length) lines.push("", "他发来的（在 files/ 里）：", ...sent.map((a) => `- ${a.at.slice(0, 16).replace("T", " ")} ${a.name}　${a.path}`));
  writeFileSync(path.join(dir, "progress.md"), `${lines.join("\n")}\n`);
}

/**
 * Who the process calling is: "look" for a session the schedule started (Paseo labels it), "human" for any other session
 * or a plain terminal. A session that has an agent id but whose kind cannot be read counts as a look: when in doubt it is
 * the stricter side. (A look that cleared its own environment would look like a terminal; that cannot be told apart.)
 */
export async function callerInfo(ctx) {
  const agentId = process.env.PASEO_AGENT_ID;
  if (!agentId) return { by: "human", chatFor: "", agentId: "" };
  let bound = "";
  // `paseo agent inspect` does not print labels, but `paseo ls --label key=value` filters by them: ask whether this session is among
  // the ones carrying a given label. An exact value is needed, so the candidates are the plans and affairs this root knows.
  const has = async (pair) => {
    const r = await ctx.run(["ls", "-a", "--label", pair, "-q"]);
    if (r.exitCode !== 0) throw new Error(r.stderr || "ls failed");
    return r.stdout.split(/\s+/).some((short) => short && agentId.startsWith(short));
  };
  try {
    const ids = listIds(ctx.root);
    bound = ids.find((id) => loadState(ctx.root, id).chats.some((chat) => chat.agentId === agentId)) ?? "";
    const plans = [...new Set(ids.map((id) => loadState(ctx.root, id).scheduleId).filter(Boolean))];
    const looks = await Promise.all(plans.map((p) => has(`paseo.schedule-id=${p}`)));
    if (looks.some(Boolean)) return { by: "look", chatFor: "" };
    if (ids.some((id) => loadState(ctx.root, id).dispatched.some((worker) => worker.agentId === agentId))) return { by: "attached", chatFor: "", agentId };
    // Adopted chats were created without our labels; their binding is in the same log as the chats we made.
    if (bound) return { by: "chat", chatFor: bound };
    // Workers can arrive before the cost scan has recorded them. Their launch label already identifies them.
    if (await has("affairs.role=dispatched")) return { by: "attached", chatFor: "", agentId };
    // The chat session of an affair is labelled by the plugin that made it; the label also says which affair it is the chat of.
    const first = process.env.AFFAIR_ID && ids.includes(process.env.AFFAIR_ID) ? [process.env.AFFAIR_ID] : [];
    const rest = ids.filter((id) => !first.includes(id)).slice(-60);
    for (const group of [first, rest]) {
      const hits = await Promise.all(group.map((id) => has(`affairs.chat=${id}`)));
      const at = hits.findIndex(Boolean);
      if (at >= 0) return { by: "chat", chatFor: group[at] };
    }
    const attached = ids.some((id) => loadState(ctx.root, id).attached.includes(agentId));
    return { by: attached ? "attached" : "human", chatFor: "", agentId };
  } catch {
    // Paseo did not answer. A look may read any affair, so a chat the logs know keeps its own affair as the limit of what it reads.
    return { by: "look", chatFor: bound };
  }
}
export const callerOf = async (ctx) => (await callerInfo(ctx)).by;

const byLook = (ctx) => ctx.by === "look" || ctx.by === "attached";
const byChat = (ctx) => ctx.by === "chat";
const currentMain = (ctx) => ctx.chatFor && process.env.PASEO_AGENT_ID && loadState(ctx.root, ctx.chatFor).chatId === process.env.PASEO_AGENT_ID;
export function hisSaid(s, saidSeq) {
  return s.said.find((m) => m.seq === Number(saidSeq) && !m.undone && m.by === "user" && m.via !== "chat-agent");
}

export async function mode(ctx, ref, value, { saidSeq = "" } = {}) {
  if (byLook(ctx)) return lookRefused("切换推进方式");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  if (!["watch", "drive"].includes(value)) return fail("用法：affair mode <编号> watch|drive --said-seq N");
  const from = hisSaid(r.s, saidSeq || currentSaid(r.s)?.seq);
  if (!from) return fail("要用 --said-seq 指向他说过的原话，不能替他切换。");
  write(ctx, r.s.id, [{ kind: "mode", mode: value, said: from.seq }]);
  if (value === "watch" && !r.s.scheduleId) {
    const scheduleId = await schedule.create(ctx, { id: r.s.id, workspaceId: r.s.workspaceId, atMs: ctx.now() + ctx.policy.fallbackMinutes * 60_000, command: ctx.command, role: r.s.roleName || undefined });
    write(ctx, r.s.id, [{ kind: "schedule", scheduleId }]);
  }
  await syncPlan(ctx, r.s.id);
  return { ok: true, text: `已改成${value === "drive" ? "我来推" : "我盯着"}。` };
}

export async function budget(ctx, ref, amount, { saidSeq = "", until = "" } = {}) {
  if (byLook(ctx)) return lookRefused("设额度");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const usd = Number(amount);
  if (!Number.isFinite(usd) || usd < 0 || String(amount).trim() === "") return fail("额度要是零或正数的美元。");
  const from = hisSaid(r.s, saidSeq || currentSaid(r.s)?.seq);
  if (!from) return fail("要用 --said-seq 指向他说过的原话，不能替他批额度。");
  if (!(from.text.match(/\d+(?:\.\d+)?/g) ?? []).some((n) => Number(n) === usd)) return fail(`他那句话里没有 ${usd} 这个数字，不能设这个额度。`);
  if (until && (!/^\d{4}-\d{2}-\d{2}$/.test(until) || parseLocal(`${until} 23:59`, ctx.policy.tz) === null || !mentionsDay(from.text, parseLocal(`${until} 23:59`, ctx.policy.tz), ctx.now(), ctx.policy.tz))) return fail("截止日要写成 YYYY-MM-DD，并且在他的话里说到这个日期。");
  write(ctx, r.s.id, [{ kind: "budget", usd, until, said: from.seq }]);
  return { ok: true, text: `已记下他批的 $${usd}${until ? `，到 ${until}` : ""}。` };
}

const AMOUNT = /\$(\d+(?:\.\d+)?)/;

export async function ask(ctx, ref, data) {
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const s = r.s;
  const caller = await callerInfo(ctx);
  const agentId = process.env.PASEO_AGENT_ID || "";
  const main = caller.by === "chat" && caller.chatFor === s.id && agentId === s.chatId;
  if (caller.by === "look" || (!main && !s.attached.includes(agentId))) return fail("只有这件事的主对话或接手过的对话能开问题卡。");
  if (!isOpen(s)) return fail("这件事已经办完，不能再开问题卡。");
  if (!data || typeof data.title !== "string" || !data.title.trim() || typeof data.line !== "string" || !Array.isArray(data.options) || data.options.length < 2 || data.options.some((o) => typeof o !== "string" || !o.trim()) || !data.options.includes(data.recommend) || typeof data.why !== "string" || !data.why.trim()) return fail("问题要有 title、line、至少两个 options、其中一项 recommend 和理由 why。");
  const secret = refuseSecret(JSON.stringify(data));
  if (secret) return secret;
  if (data.batch === true && (data.budget || data.starts || data.push || data.dependsOn || data.runs || data.proposal || data.for ||
      !independent({ ...data, line: [data.line, data.why].join(" ") }))) return fail("仅独立、无授权的普通选择可合并。请去掉 batch 单独提问。");
  const first = data.dependsOn === undefined ? null : s.asks.find((a) => a.id === data.dependsOn && a.state === "open");
  if (first === undefined) return fail("dependsOn 要写这件事里另一道还没答的题的编号。");
  // A budget card is granted by his click on an option carrying the amount, as surely as by his typed words.
  if (data.budget === true && !data.options.some((o) => AMOUNT.test(o))) return fail("额度卡至少要有一个写明金额的选项，例如「批准，额度 $3」。");
  let starts;
  if (data.starts !== undefined) {
    const spec = data.starts;
    if (!spec || typeof spec.flow !== "string" || !Array.isArray(spec.options) || !spec.options.length || spec.options.some((o) => !data.options.includes(o))) return fail("starts 要写流程名 flow，以及卡片 options 中会起流程的选项。");
    const flow = flowsOf(ctx.policy)[spec.flow];
    const link = parseLink(primaryLink(s));
    if (!link || !flow?.kinds?.includes(link.kind)) return fail("starts.flow 要写这件事能起的流程名。");
    starts = { flow: spec.flow, options: spec.options };
  }
  const authorization = starts ? `\n点${starts.options.map((o) => `「${o}」`).join("、")}会直接开跑，到发布确认卡前不再找你。` : "";
  const [asked] = write(ctx, s.id, (lines) => [{
    kind: "asked", id: `${s.id}-${lines.filter((l) => l.kind === "asked").length + 1}`,
    ...askFields(data), ...(starts ? { starts } : {}), ...(data.budget === true ? { for: "budget:ask" } : {}),
    ...(data.batch === true ? { batch: true } : {}), ...(first ? { dependsOn: first.id } : {}),
    line: `${data.line}${first ? `\n要先定「${first.title}」。` : ""}\n推荐：${data.recommend}。${data.why}${authorization}`,
    recommend: data.recommend, why: data.why, push: data.push === true,
  }]);
  return { ok: true, id: asked.id, text: "已请他拍板；先做不依赖答案的步骤。" };
}

// The author explicitly opts in. Structural checks are mandatory even for a crafted RPC.
function independent(q) {
  if (!q || q.batch !== true || q.starts || q.for || q.proposal || q.push || q.dependsOn || Object.keys(q.runs ?? {}).length) return false;
  return !/不用盯了|先停|批准|授权|额度|付费|费用|[$￥¥]|发布|上线|部署|推送|外发|发送|删除|不可撤|起流程|提交到|合并到|停用|停止|reload|deploy|publish/i.test([q.title, q.line, ...q.options].join(" "));
}


export function decisions(ctx) {
  return listIds(ctx.root).flatMap(id => {
    const lines = read(ctx.root, id);
    const s = fold(lines, ctx.policy);
    if (s.id !== id || !s.workspaceId || !isOpen(s) || s.system || s.archived) return [];
    const questions = s.asks.filter(q => q.state === "open").map(q => ({
      id: q.id, title: q.title, line: q.line, options: q.options, version: versionOf(s, q),
      batch: !!batchAllowed(ctx.policy, s) && independent(q), recommend: q.recommend,
    }));
    const told = new Set(lines.filter(l => l.kind === "drive.told").map(l => l.key));
    const receipts = lines.filter(l => l.kind === "drive.ready" && l.reason === "decisions")
      .map(l => ({ ids: l.questions, sent: told.has("ready:" + l.seq), seq: l.seq }));
    if (!questions.length && !receipts.length) return [];
    return [{ id, title: s.title, workspaceId: s.workspaceId, questions, receipts: receipts.slice(-5) }];
  });
}

// One locked append per affair. A duplicate after a lost RPC reply cannot create a second notification.
export function decide(ctx, id, choices) {
  if (byChat(ctx) || byLook(ctx) || !ID.test(id) || !listIds(ctx.root).includes(id) || !Array.isArray(choices) ||
      !choices.length || choices.length > 50 || new Set(choices.map(c => c.id)).size !== choices.length) return fail("无效的提交。");
  const batchId = createHash("sha256").update(JSON.stringify(choices.map(c => [c.id, c.version, c.text]))).digest("hex");
  let replay = false;
  const saved = write(ctx, id, lines => {
    if (lines.some(l => l.kind === "drive.ready" && l.batchId === batchId)) { replay = true; return []; }
    const s = fold(lines, ctx.policy);
    if (s.id !== id || !s.workspaceId || !batchAllowed(ctx.policy, s)) return [];
    const answers = [];
    for (const choice of choices) {
      const q = s.asks.find(a => a.id === choice.id);
      if (!independent(q) || q.state !== "open" || versionOf(s, q) !== choice.version ||
          !q.options.includes(choice.text) || refuseSecret(choice.text)) return [];
      answers.push({ kind: "answered", id: q.id, answer: choice.text, via: "panel", batchId });
    }
    return [...answers, { kind: "drive.ready", reason: "decisions", questions: choices.map(c => c.id), batchId }];
  });
  return saved.length || replay ? { ok: true, text: replay ? "已记录，不重复提交。" : "已记录，等待通知。" }
    : fail("有题目已答、已变更或需单独确认。本组未提交，请重新核对。");
}

/**
 * The questions he answered together on the progress panel: his choice or his own words for each, all or none, one telling.
 * Unlike `decide` the asker need not have declared anything: he read each question and chose for each one.
 */
export function answerTogether(ctx, id, choices) {
  if (byChat(ctx) || byLook(ctx) || !ID.test(id) || !listIds(ctx.root).includes(id) || !Array.isArray(choices) ||
      !choices.length || choices.length > 50 || new Set(choices.map((c) => c.id)).size !== choices.length) return fail("无效的提交。");
  const said = choices.map((c) => ({ ...c, text: String(c.text ?? "").trim() }));
  if (said.some((c) => !c.text)) return fail("有题目还没有答案，这次都没有提交。");
  for (const c of said) {
    const secret = refuseSecret(c.text);
    if (secret) return secret;
  }
  const batchId = createHash("sha256").update(JSON.stringify(["together", ...said.map((c) => [c.id, c.version, c.text])])).digest("hex");
  let replay = false, why = "";
  const saved = write(ctx, id, (lines) => {
    if (lines.some((l) => l.kind === "drive.ready" && l.batchId === batchId)) { replay = true; return []; }
    const s = fold(lines, ctx.policy);
    if (s.id !== id || !batchAllowed(ctx.policy, s)) { why = "这件事现在不能一起答，请逐题答。"; return []; }
    for (const c of said) {
      const q = s.asks.find((a) => a.id === c.id);
      if (q?.state === "open" && aloneWhy(q, s.asks)) why = `「${q.title}」${aloneWhy(q, s.asks)}`;
      else if (!q || q.state !== "open" || versionOf(s, q) !== c.version) why = `「${q?.title ?? c.id}」已经处理过或有变化。`;
      else if (ENDS.test(c.text)) why = `「${q.title}」答「${c.text}」会办完整件事，要单独答。`;
      if (why) return [];
    }
    return [
      ...said.map((c) => ({ kind: "answered", id: c.id, answer: c.text, via: "panel", batchId, together: said.length })),
      { kind: "drive.ready", reason: "decisions", questions: said.map((c) => c.id), batchId, together: true },
    ];
  });
  return saved.length || replay ? { ok: true, text: "已记下。" } : fail(`${why}这次都没有提交，请看一眼再交。`);
}

export function currentSaid(s) {
  const turn = s.lines?.filter((l) => l.kind === "chat.turn" && l.agentId === s.chatId).at(-1);
  return s.said.filter((m) => !m.undone && m.by === "user" && m.via === "chat-session" &&
    (turn ? m.seq > turn.seq : !s.chatTurn || Date.parse(m.at) > Date.parse(s.chatTurn.at))).at(-1);
}

function resolveForEdit(ctx, ref, field) {
  if (byLook(ctx)) return { refusal: lookRefused(`改${field}`) };
  const r = resolve(ctx, ref);
  if (!r.s) return { refusal: fail(r.text) };
  if (byChat(ctx) && !currentMain(ctx)) return { refusal: fail(`只有这件事当前的主对话能改${field}。`) };
  return { s: r.s };
}

export async function link(ctx, ref, action, value) {
  const r = resolveForEdit(ctx, ref, "关联");
  if (r.refusal) return r.refusal;
  const link = normalizedLink(value);
  if (!link || link.startsWith("svn:") || !["add", "rm"].includes(action)) return fail("用法：affair link <编号> add|rm <kind:ref>，关联只挂管事的系统。");
  const duplicate = action === "add" && listIds(ctx.root).map((id) => loadState(ctx.root, id)).find((s) => s.id !== r.s.id && isOpen(s) && s.links.includes(link));
  if (duplicate) return fail(`关联已经挂在 ${duplicate.id}「${duplicate.title}」。`);
  const links = action === "rm" ? r.s.links.filter((l) => l !== link) : [...new Set([...r.s.links, link])];
  const role = r.s.roleExplicit === false ? ctx.policy.roleByKind?.[primaryLink({ links })?.split(":")[0]] || "" : r.s.roleName;
  write(ctx, r.s.id, [{ kind: "link", action, link, role }]);
  if (role !== r.s.roleName && r.s.scheduleId) {
    const { problem } = await followModel(ctx, r.s.id, { force: true });
    if (problem) return { ok: true, text: `关联已更新。看一眼的模型这次没换成，先用原来的，之后会再换（${problem}）。` };
  }
  return { ok: true, text: "关联已更新。" };
}

export async function project(ctx, ref, action, key) {
  const r = resolveForEdit(ctx, ref, "项目");
  if (r.refusal) return r.refusal;
  if (!["add", "rm"].includes(action) || !/^(remote|svn|path):.+/.test(key ?? "")) return fail("用法：affair project <编号> add|rm <key>");
  write(ctx, r.s.id, [{ kind: "project", action, project: key }]);
  return { ok: true, text: "项目已更新。" };
}

export function retitle(ctx, ref, titleFile) {
  const r = resolveForEdit(ctx, ref, "标题");
  if (r.refusal) return r.refusal;
  if (!r.s.id) return fail(say.notFound(ref, []));
  const title = readFileSync(titleFile, "utf8").trim();
  if (title === r.s.title) return { ok: true, text: "标题没变化。" };
  if (!title) return fail("标题不能为空。");
  const secret = refuseSecret(title);
  if (secret) return secret;
  const problem = textProblem("标题", title);
  if (problem) return fail(`${problem}。`);
  const lines = write(ctx, r.s.id, (entries) => {
    const oldTitle = fold(entries, ctx.policy).title;
    return title === oldTitle ? [] : [{ kind: "retitle", oldTitle, title }];
  });
  return { ok: true, text: lines.length ? `标题改成了：${title}` : "标题没变化。" };
}

export async function save(ctx, ref, message = "") {
  if (byLook(ctx)) return lookRefused("保存事项文档");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  if (!isOpen(r.s)) return fail("这件事已经办完，要继续写先 resume。");
  refreshWork(ctx, r.s);
  const result = await saveWork(ctx, r.s.id, message);
  const warnings = sizeWarnings(ctx, r.s, chatHandbooks(ctx, r.s));
  return { ok: result.ok, text: [result.text.split("\n")[0], ...outsideText(result.outside ?? []), ...warnings].join("\n") };
}

export async function here(ctx, cwd = process.cwd()) {
  return { ok: true, text: await projectList(ctx.policy, cwd, Infinity, undefined, (id) => mayList(ctx, loadState(ctx.root, id))) || "本项目没有在进行的事。" };
}

export async function attach(ctx, ref) {
  if (ctx.by === "look") return lookRefused("接手事项");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const caller = await callerInfo(ctx);
  const agentId = caller.agentId || (caller.by === "chat" ? process.env.PASEO_AGENT_ID : "");
  if (caller.by === "look") return lookRefused("接手事项");
  if (!agentId) return fail("要在 Paseo 的对话里 attach，才能把结论记到这件事上。");
  write(ctx, r.s.id, [{ kind: "attached", agentId }]);
  const texts = workTexts(ctx, r.s);
  return { ok: true, text: `${texts.status}\n${texts.readme}` };
}
/** Only what is really in this affair's files/ is handed to a look, whatever a line of the log says. */
const sentIn = (ctx, id) => {
  const dir = path.resolve(ctx.root, id, "files");
  return (list) => list.filter((a) => path.dirname(path.resolve(a.path)) === dir && existsSync(a.path));
};
/** @returns {Result} */
const lookRefused = (what) => fail(`这是看一眼的会话，不能${what}，只有他本人在对话里说了算。看到了什么用 report 交回，想记下自己的观察用 note。`);

/** @returns {Result} */
const chatRefused = (what) => fail(`这是对话的会话，不能${what}。`);

// What the owners of work affairs share with each other. A log without a domain is an old one, and those are work (fold says so);
// a domain this code does not know, or a log whose `created` line cannot be read, is not taken for work.
const isWork = (s) => Boolean(s.id) && !s.system && s.domain === "work";
/** Whether a caller may be told that this affair exists. Only the chat of an affair is held to it: its own and work, nothing private. */
const mayList = (ctx, s) => !ctx.chatFor || s.id === ctx.chatFor || isWork(s);

/** @returns {{ hits: any[], names: string[] }} */
export function find(ctx, word, options = {}) {
  const { hits, names } = matching(ctx, word, options);
  return { hits: hits.filter((s) => mayList(ctx, s)), names };
}

/** Every affair the word fits, also those the caller may not be told of; `names` are only those it may. */
function matching(ctx, word, { closed = false } = {}) {
  const open = listIds(ctx.root).map((id) => loadState(ctx.root, id)).filter((s) => !s.system && (closed || isOpen(s)));
  const w = word.trim().toLowerCase().replace(/^#/, "");
  const hits = open.filter((s) => s.id.toLowerCase() === w || s.links.some((l) => l.toLowerCase() === w) || s.title.toLowerCase().includes(w) || (w && s.title.toLowerCase().replace(/^#/, "").includes(w)));
  return { hits, names: open.filter((s) => mayList(ctx, s)).map((s) => s.title) };
}

/** An id or a name to the one affair meant, or the sentence that asks which. */
/** @returns {{ s?: any, text?: string }} */
export function resolve(ctx, ref, { closed = false } = {}) {
  const got = resolveAny(ctx, ref, { closed });
  // A chat session is the chat of one affair, and of no other.
  if (got.s && byChat(ctx) && ctx.chatFor && got.s.id !== ctx.chatFor) return outOfReach(ctx, ref, got.s);
  return got;
}

/** An affair it may not be told of is answered like one that does not exist. */
const outOfReach = (ctx, ref, s) => ({ text: mayList(ctx, s) ? `这个对话只管 ${ctx.chatFor} 这一件事，别的事项碰不了。` : say.notFound(ref, find(ctx, ref).names) });

/**
 * For `show` and nothing else: the current main chat of a work affair may also read the other work affairs. Whatever writes,
 * asks, starts or binds goes through `resolve`, which keeps a chat to its own affair.
 * @returns {{ s?: any, text?: string }}
 */
function resolveToRead(ctx, ref) {
  if (!(byChat(ctx) && currentMain(ctx) && isWork(loadState(ctx.root, ctx.chatFor)))) {
    const got = resolve(ctx, ref);
    return got.s && ctx.chatFor && got.s.id !== ctx.chatFor ? outOfReach(ctx, ref, got.s) : got;
  }
  const { hits, names } = find(ctx, ref);
  // An id means that affair and no other: when it is a private one, a work affair whose title has the same word is not given for it.
  const word = ref.trim().toLowerCase().replace(/^#/, "");
  const named = listIds(ctx.root).find((id) => id.toLowerCase() === word);
  if (named && !mayList(ctx, loadState(ctx.root, named))) return { text: say.notFound(ref, names) };
  if (ID.test(ref) && existsSync(path.join(ctx.root, ref))) return { s: state(ctx, ref) };
  if (hits.length === 1) return { s: state(ctx, hits[0].id) };
  return { text: hits.length > 1 ? say.which(hits.map((h) => h.title)) : say.notFound(ref, names) };
}

/** @returns {{ s?: any, text?: string }} */
function resolveAny(ctx, ref, { closed = false } = {}) {
  if (ID.test(ref) && existsSync(path.join(ctx.root, ref))) return { s: state(ctx, ref) };
  let { hits, names } = matching(ctx, ref);
  if (hits.length === 0 && closed) hits = matching(ctx, ref, { closed: true }).hits;
  if (hits.length === 1) return { s: state(ctx, hits[0].id) };
  // Still refused when the other one is private (a write is not let through for it), but only what may be named is named.
  const told = hits.filter((h) => mayList(ctx, h));
  if (told.length === 1 && hits.length > 1) return { text: `请用编号指明是哪件：「${told[0].title}」是 ${told[0].id}。` };
  return { text: told.length > 1 ? say.which(told.map((h) => h.title)) : say.notFound(ref, names) };
}

/** @returns {Promise<Result>} */
async function ringNow(ctx, s, why, { force = false } = {}) {
  force ||= why.startsWith("flow:") || flowLook(s.pending);
  if (!isOpen(s) || s.system) return { ok: false, text: "" };
  if (modeOf(s, ctx.policy) === "drive") return { ok: false, text: "这件事由主对话接着推，不排看一眼。" };
  if (s.breaker) return { ok: false, text: say.stoppedByBreaker(s.title) };
  const now = ctx.now();
  if (s.lookRetryAt && now < Date.parse(s.lookRetryAt)) return { ok: false, text: "" };
  const gate = mayLook(ctx.root, s.id, now, ctx.policy, { force });
  if (!gate.ok) {
    write(ctx, s.id, [{ kind: "budget", blocked: gate.text, until: isoLocal(gate.until, ctx.policy.tz) }]);
    return { ok: false, text: say.budget(s.title, gate.text) };
  }
  const trip = tripped(ctx.root, now, ctx.policy, s.id);
  if (trip.tripped) {
    await stopForBreaker(ctx, s.id, trip);
    return { ok: false, text: `看得太频繁了（${trip.text}），先停一下。` };
  }
  if (s.running && now - Date.parse(s.runningSince) < STALE_RUN_MS) return { ok: true, queued: true, text: "" };
  if (!s.scheduleId) return { ok: false, text: "" };
  await followModel(ctx, s.id);
  // The limits were checked here, for this look; the look's own start does not count it twice.
  write(ctx, s.id, [{ kind: "cleared", why, force }]);
  // A look asked for as the last one ends can meet Paseo still counting the last one as running (its delivery comes first):
  // tried again a few times, a second apart, before it is taken for a look that is really on.
  for (let attempt = 0; ; attempt++) {
    try {
      await schedule.runOnce(ctx.run, s.scheduleId);
      return { ok: true, queued: false, text: "" };
    } catch (error) {
      if (/already running/i.test(error.message) && attempt < ctx.runRetries) {
        await new Promise((resolve) => setTimeout(resolve, ctx.runRetryMs));
        continue;
      }
      write(ctx, s.id, [{ kind: "cleared", void: true }]);
      // Still running after that: the reason stays in the log for the look that is on.
      if (/already running/i.test(error.message)) {
        write(ctx, s.id, [{ kind: "ring", why }, { kind: "flag", what: "look", detail: `${error.message}（试了 ${attempt + 1} 次，留给正在看的那次）` }]);
        // `busy`: Paseo still counted the last look as running; the plugin asks again a little later.
        return { ok: true, queued: true, busy: true, text: "" };
      }
      write(ctx, s.id, [{ kind: "flag", what: "look", detail: error.message }]);
      return { ok: false, text: "" };
    }
  }
}

/** Looking far too often: this affair's plan is paused and the person is asked once; "接着看" lets it go on. */
async function stopForBreaker(ctx, id, trip) {
  const s = state(ctx, id);
  if (s.breaker) return;
  write(ctx, id, [
    { kind: "flag", what: "breaker", detail: trip.text },
    { kind: "asked", id: `${id}-${s.asks.length + 1}`, for: "breaker", title: `${s.title}：先停着`, line: `${trip.text}，我先停了这件事。没问题就点「接着看」。`, options: ["接着看", "不用盯了"] },
  ]);
  await syncPlan(ctx, id);
}

export const requestLook = (ctx, id, why, options) => ringNow(ctx, state(ctx, id), why, options);

const digest = (value) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// Recovery may save only the unchanged initial documents, never work the child's own chat has added or edited.
function creationDocuments(ctx, id) {
  if (!ctx.policy.workDir) return null;
  try {
    const dir = path.join(ctx.policy.workDir, id);
    const files = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    if (files.some((f) => !f.isFile())) return null;
    return digest(files.map((f) => [f.name, readFileSync(path.join(dir, f.name), "utf8")]));
  } catch { return null; }
}

async function saveCreation(ctx, s, recovering = false) {
  if (recovering && (!s.creation.documents || creationDocuments(ctx, s.id) !== s.creation.documents)) return fail(`事项 ${s.id} 的 README 或其他文档已变化；没有覆盖或保存，请该事项的主对话核对后 save。`);
  let saved;
  try { saved = await saveWork(ctx, s.id); }
  catch (error) { saved = fail(`保存失败：${error.message}`); }
  if (!saved.ok) return { ok: false, partial: true, created: true, saved: false, id: s.id, text: `事项 ${s.id} 已创建，初始 README 已写入，但保存或推送未完成：${saved.text}\n撤除故障后，由原调用者重复相同 new 请求补保存；不会覆盖已有文档。` };
  write(ctx, s.id, [{ kind: "create.saved" }]);
  return { ok: true, created: true, saved: true, id: s.id, text: `事项 ${s.id} 已创建，初始 README 已保存并推送。${linkTextOf(ctx, s)}` };
}

/** @returns {Promise<Result>} */
export async function create(ctx, input) {
  if (byLook(ctx)) return lookRefused("新建事项");
  if (byChat(ctx) && !currentMain(ctx)) return fail("只有事项当前的主对话能创建派生事项。");
  const source = byChat(ctx) ? state(ctx, ctx.chatFor) : null;
  const fromSaid = source && currentSaid(source);
  const origin = source ? { affairId: source.id, agentId: process.env.PASEO_AGENT_ID, ...(fromSaid ? { saidSeq: fromSaid.seq } : {}) } : null;
  // Read once, before logs, folders or Paseo resources are created. --file still carries only the original words.
  let initialReadme;
  if (input.readmeFile !== undefined) {
    try { initialReadme = readFileSync(input.readmeFile, "utf8"); }
    catch (error) { return fail(`初始 README 没读到：${error.message}`); }
    if (!initialReadme.trim()) return fail("初始 README 不能为空。");
    const secret = refuseSecret(initialReadme);
    if (secret) return secret;
    if (!ctx.policy.workDir) return fail("要带初始 README，先配置事项文档目录 workDir。");
  }
  const { title, goal = "", said = "", domain = "work", deadline = null, deadlineQuote = "", noWait = false } = input;
  const links = [...new Set((Array.isArray(input.link) ? input.link : input.link ? [input.link] : []).map(normalizedLink))];
  if (links.some((l) => !l || l.startsWith("svn:"))) return fail("关联要写成管事的系统的 kind:ref。");
  const link = links[0] ?? null;
  const secret = refuseSecret(`${title} ${goal} ${said}`);
  if (secret) return secret;
  const policy = ctx.policy;
  const deadlineAt = said && deadline ? parseLocal(deadline, policy.tz) : null;
  if (said && deadline && deadlineAt === null) return fail("--deadline 要写成 YYYY-MM-DD HH:mm");
  const now = ctx.now();
  const kind = link?.split(":")[0];
  // Only a plain number after the kind names a ticket ("gcp:#700", "gcp:700/字段"); other digits in a link are not its number.
  const ref = links.map((l) => /^(\d{3,9})$/.exec(parseLink(l)?.ref ?? "")?.[1]).find(Boolean) ?? "";
  const role = input.role ?? (kind && policy.roleByKind?.[kind]) ?? undefined;
  const open = listIds(ctx.root).map((x) => loadState(ctx.root, x)).filter((s) => isOpen(s) && !s.system);
  if (input.id !== undefined && !/^[a-z][a-z0-9-]{1,39}$/.test(input.id)) return fail("--id 要用 2–40 个小写字母、数字或连字符，字母开头。");
  let id = ref || input.id;
  if (!id) return fail("没有单号，请用 --id 给这件事起一个短名（小写字母、数字、连字符）。");
  const projects = input.projects ?? policy.projectsByKind?.[kind] ?? [];
  const request = digest({ id, title: title?.trim(), goal, said, domain, deadline, deadlineQuote, links, projects, role: role ?? "", roleExplicit: input.role != null, initialReadme, workDir: policy.workDir ?? "" });
  const sameCreation = (s) => s.creation?.request === request && s.creation.agentId === (process.env.PASEO_AGENT_ID || "") && (s.origin?.affairId ?? "") === (origin?.affairId ?? "");
  const duplicate = open.find((s) => s.id !== id && links.some((l) => s.links.includes(l)));
  if (duplicate) return fail(`关联已经挂在 ${duplicate.id}「${duplicate.title}」，请用这件事。`);
  const existing = open.find((s) => s.id === id);
  if (existing && initialReadme !== undefined && sameCreation(existing)) {
    if (existing.creation.phase === "ready") return saveCreation(ctx, existing, true);
    if (existing.creation.phase === "saved") return { ok: true, created: true, saved: true, id, text: `事项 ${id} 的首次创建和保存已完成，本次没有覆盖文档或重复创建。` };
  }
  if (existing && initialReadme !== undefined) return fail(`事项 ${id} 已存在；初始 README 没有覆盖它，请在该事项里修改后 save。`);
  if (existing) return { ok: true, text: modeOf(existing, policy) === "drive" ? `「${existing.title}」已经由我来推。${linkTextOf(ctx, existing)}` : say.already(existing.title, existing.next ? speak(Date.parse(existing.next.at), now, policy.tz) : "稍后", linkTextOf(ctx, existing)), id };
  if (!title?.trim()) return fail("要有一个名字：--title");
  // A ticket that was watched before and is over (or never got made): the person asked again, so it is watched again.
  const before = listIds(ctx.root).map((key) => loadState(ctx.root, key)).find((s) => !isOpen(s) && links.some((link) => s.links.includes(link))) ?? (existsSync(path.join(ctx.root, id)) ? loadState(ctx.root, id) : null);
  const retry = before?.id === id && sameCreation(before) && before.creation.phase === "failed" && before.status === "stopped" && before.doneEvidence === "没建成";
  if (before?.id && !isOpen(before) && !retry) {
    if (byChat(ctx) && before.id !== ctx.chatFor) return fail(`这个对话只管 ${ctx.chatFor} 这一件事，不能重新打开 ${before.id}。`);
    if (initialReadme !== undefined) return fail(`事项 ${before.id} 已存在；先 resume，再修改 README 并 save。`);
    id = before.id;
    if (open.length >= policy.limits.maxActive) return fail(say.tooMany(open.length));
    if (said) write(ctx, id, [{ kind: "said", text: said, via: input.via ?? "chat", by: "user" }]);
    const again = await resume(ctx, id);
    return { ...again, id, text: again.ok ? say.restarted(before.title, before.status) : again.text };
  }
  if (open.length >= policy.limits.maxActive) return fail(say.tooMany(open.length));
  if (!retry && initialReadme !== undefined && existsSync(path.join(policy.workDir, id))) return fail(`事项文档目录 ${id} 已存在，初始 README 没有写入。`);
  let workdir;
  try { workdir = await workspace.workdirOf(ctx.root, id, projects, policy); }
  catch (error) { return fail(error.message); }
  const dir = path.join(ctx.root, id);
  mkdirSync(path.join(dir, "files"), { recursive: true });
  if (retry) append(ctx.root, id, [{ kind: "create.retry" }, { kind: "status", status: "watching", evidence: "" }], { now, tz: policy.tz });
  else append(ctx.root, id, [{ kind: "created", id, title: title.trim(), goal, domain, links, projects, workdir, paseoHome: ctx.paseoHome, role: role ?? "", roleExplicit: input.role != null, creation: { request, agentId: process.env.PASEO_AGENT_ID || "" }, ...(origin ? { origin } : {}) }], { now, tz: policy.tz });
  let s = state(ctx, id);
  try {
    if (retry && policy.workDir && !existsSync(path.join(policy.workDir, id))) await restoreWork(ctx, s);
    refreshWork(ctx, s, { initialReadme });
    writeProgress(ctx, s);
    if (said && !retry) {
      const [line] = write(ctx, id, [{ kind: "said", text: said, via: input.via ?? "chat", by: "user" }]);
      if (deadlineAt !== null) write(ctx, id, [{ kind: "deadline", deadline: isoLocal(deadlineAt, policy.tz), from: `said:${line.seq}`, quote: deadlineQuote || said }]);
    }
    write(ctx, id, [{ kind: "mode", mode: modeOf(s, policy), source: "default" }]);
    const projectId = await workspace.ensureProject(ctx.run, ctx.root);
    const workspaceId = await workspace.createWorkspace(ctx.run, { projectId, workdir, title: title.trim() });
    write(ctx, id, [{ kind: "workspace", workspaceId, projectId, title: title.trim() }]);
    // Until the first look reports, the plan is a day away so a look that never comes back is still looked for.
    if (modeOf(s, policy) === "watch") {
      const scheduleId = await schedule.create(ctx, { id, workspaceId, atMs: now + policy.fallbackMinutes * 60_000, command: ctx.command, role });
      write(ctx, id, [{ kind: "schedule", scheduleId }]);
    }
    s = state(ctx, id);
    if (modeOf(s, policy) === "watch") {
      const look = await ringNow(ctx, s, "created");
      if (!look.ok && look.text) write(ctx, id, [{ kind: "flag", what: "first-look", detail: look.text }]);
    } else write(ctx, id, [{ kind: "drive.ready", reason: "created" }]);
    write(ctx, id, [{ kind: "create.ready", documents: initialReadme !== undefined ? creationDocuments(ctx, id) : null }]);
  } catch (error) {
    await rollbackCreate(ctx, id, error);
    return { ok: false, id, text: `没建成「${title}」：${error.message}。失败记录已保留，事项已停止；撤除故障后由原调用者重复相同 new 请求重试。` };
  }
  if (!noWait) await waitForConversation(ctx, id);
  s = state(ctx, id);
  if (initialReadme !== undefined) return saveCreation(ctx, s);
  return { ok: true, id, text: modeOf(s, policy) === "drive" ? `好，我来推「${s.title}」。先写步骤和估算，请他批额度。${linkTextOf(ctx, s)}` : say.started(s.title, linkTextOf(ctx, s)) };
}

/** A half-made affair is taken apart: what was made in Paseo is put away, and the affair is over, so it blocks nothing. */
async function rollbackCreate(ctx, id, error) {
  const s = state(ctx, id);
  if (s.scheduleId) await schedule.remove(ctx.run, s.scheduleId).catch(() => undefined);
  if (s.workspaceId) {
    await workspace.archiveWorkspace(ctx.run, s.workspaceId).catch(() => undefined);
    write(ctx, id, [{ kind: "workspace", archived: true }]);
  }
  write(ctx, id, [{ kind: "flag", what: "setup", detail: error.message }, { kind: "status", status: "stopped", evidence: "没建成", by: "system" }, { kind: "create.failed" }]);
  await finishWork(ctx, state(ctx, id));
}

async function waitForConversation(ctx, id) {
  const until = Date.now() + ctx.waitMs;
  while (Date.now() < until && !(state(ctx, id).chatId || state(ctx, id).conversationId)) await new Promise((r) => setTimeout(r, 100));
}

/**
 * A thing the person said: recorded as theirs only when it was not a look's session that said it.
 * `input.attachments` (the person's side only, never the command) are pictures and files he sent: each is kept in this
 * affair's own files/ and the line carries where. A line may be only that.
 */
const NOTE_MAX = 120;
/** The same words from the same chat within this long of each other are one message heard twice. */
const HEAR_WINDOW_MS = 5000;

/** The notes the chat wrote since the "now" was last written; null when there are none or the "now" was never written. */
function notesSinceNow(s, now) {
  if (!s.nowAt || !s.nowText) return null;
  const n = s.notes.filter((x) => x.seq > s.nowSeq).length;
  return n ? { n, when: ago(s.nowAt, now), text: s.nowText } : null;
}

/**
 * What the chat session writes down for itself as it goes (a conclusion, something he decided): one sentence in its own
 * words, never taken for his. `input.saidSeq` may point at the line of his that it comes from; it has to be a real one.
 * It does not call for a look, and it is no source for a time (the check knows only his own lines).
 * @returns {Result}
 */
function noteMine(ctx, ref, input) {
  const text = String(input.said ?? "").trim();
  if (!text) return fail("没有话可记：--said 后面要有内容。");
  if ([...text].length > NOTE_MAX) return fail(`一句话记不下：最多 ${NOTE_MAX} 个字，现在 ${[...text].length} 个。挑要紧的写。`);
  const secret = refuseSecret(text);
  if (secret) return secret;
  if (!plainText(text, NOTE_MAX)) return fail("这句话里有内部用词（叫醒、校验、读数、会话、agent），换成人话。");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const { s } = r;
  if (!isOpen(s)) return fail(`「${s.title}」已经${s.status === "done" ? "办完" : "不盯"}了，没有什么要记的。`);
  let said = null;
  if (input.saidSeq !== undefined && input.saidSeq !== "") {
    said = Number(input.saidSeq);
    const from = s.said.find((m) => m.seq === said && !m.undone && m.by === "user");
    if (!from) return fail(`--said-seq ${input.saidSeq} 不是他说的话：要指向记录里他说过的一行（brief 的经过里有编号）。`);
  }
  const [line] = write(ctx, s.id, [{ kind: "note", by: "chat", text, ...(said !== null ? { said } : {}) }]);
  const after = state(ctx, s.id);
  writeProgress(ctx, after);
  // A note never changes the "now"; say so when the "now" has fallen behind what was noted after it.
  const stale = notesSinceNow(after, ctx.now());
  return { ok: true, text: stale ? `记下了。
注意：现在的情况还停在 ${stale.when}「${stale.text}」，这条之后如果有进展，请用 report 交回。` : "记下了。", seq: line.seq };
}

/**
 * What he said in the chat, put in the log by the plugin from the chat's own timeline: his words as he wrote them,
 * nothing a session had a hand in. It is no call for a look (the chat is already answering). The plugin's side only.
 * @returns {Promise<Result>}
 */
export async function hear(ctx, ref, text, { messageId = "", at = "", fromAgent = false } = {}) {
  if (ctx.by !== "human") return fail("他在对话里说的话只有插件从对话里记，会话不能代记。");
  const said = String(text ?? "");
  if (!said.trim()) return fail("没有话可记。");
  const secret = refuseSecret(said);
  if (secret) return secret;
  const r = resolve(ctx, ref, { closed: true });
  if (!r.s) return fail(r.text);
  // The same message heard twice (the plugin was restarted and read the chat's end again) is one line. A message's number
  // changes when Paseo rebuilds the timeline after a restart; what stays is the words and the time it was sent.
  const sent = Date.parse(at);
  const heard = r.s.lines.some((l) => l.kind === "said" && l.text === said && (l.msg === messageId && messageId !== "" || (Number.isFinite(sent) && Number.isFinite(Date.parse(l.ts)) && Math.abs(Date.parse(l.ts) - sent) <= HEAR_WINDOW_MS)));
  if (heard) return { ok: true, text: "", seen: true };
  // A message another session sent into the chat (not typed by him) is put down as what it is: not his word.
  const [line] = write(ctx, r.s.id, [{ kind: "said", text: said, via: fromAgent ? "chat-agent" : "chat-session", by: fromAgent ? "look" : "user", ...(messageId ? { msg: messageId } : {}), ...(Number.isFinite(sent) ? { ts: new Date(sent).toISOString() } : {}) }]);
  return { ok: true, text: "", seq: line.seq };
}

/** @returns {Promise<Result>} */
export async function note(ctx, ref, input) {
  if (ctx.by === "attached" && !input.mine) return lookRefused("替他说话（接手后只能 note --mine 记结论）");
  if (byChat(ctx)) {
    if (!input.mine) return chatRefused("以他的名义记话（他在对话里说的话已经记了）；记自己的结论用 note --mine");
    return noteMine(ctx, ref, input);
  }
  if (input.mine) {
    const r = resolve(ctx, ref);
    if (ctx.by !== "look" && r.s?.attached.includes(ctx.agentId)) return noteMine(ctx, ref, input);
    return fail("--mine 只有对话的会话或已经 attach 的会话用。");
  }
  const text = String(input.said ?? "");
  const sending = Array.isArray(input.attachments) ? input.attachments : [];
  if (!text.trim() && sending.length === 0) return fail("没有话可记：--said 后面要有内容。");
  const isLook = byLook(ctx);
  if (isLook && sending.length) return lookRefused("收他发来的东西");
  const r = resolve(ctx, ref, { closed: !isLook && REOPEN.test(text) });
  if (!r.s) return fail(r.text);
  const { s } = r;
  const secret = refuseSecret(text);
  if (secret) return secret;
  // What a look writes is its own view of things; only the person's side writes what he said.
  const by = isLook ? "look" : "user";
  if (isLook && input.deadline) return fail("看一眼记的话不算他说的，不能带 --deadline；截止要他本人说了才算。");
  if (!isOpen(s) && (by !== "user" || !REOPEN.test(text))) return fail(`「${s.title}」已经${s.status === "done" ? "办完" : "不盯"}了。要接着盯就说「接着盯${s.title}」。`);
  // Kept before it is written down, so the line never names a file that is not there.
  const results = sending.map((item) => keep({ root: ctx.root, id: s.id, tz: ctx.policy.tz, now: ctx.now(), item }));
  const kept = results.filter((x) => x.ok).map(({ name, path: file, mime, size }) => ({ name, path: file, mime, size }));
  const refused = results.filter((x) => !x.ok).map((x) => x.text).join("\n");
  if (!text.trim() && kept.length === 0) return fail(refused);
  const said = text.trim() ? text : attachSummary(kept);
  const line = { kind: "said", text: said, via: input.via ?? "chat", by, ...(kept.length ? { attachments: kept } : {}) };
  const reply = (r2) => ({ ...r2, ...(refused ? { text: `${r2.text}\n${refused}`.trim(), refused } : {}) });
  if (!isOpen(s)) {
    write(ctx, s.id, [line]);
    if (kept.length) writeProgress(ctx, state(ctx, s.id));
    return reply(await resume(ctx, s.id));
  }
  const [saved] = write(ctx, s.id, [line]);
  if (kept.length) writeProgress(ctx, state(ctx, s.id));
  if (input.deadline) {
    const at = parseLocal(input.deadline, ctx.policy.tz);
    if (at === null) return fail("--deadline 要写成 YYYY-MM-DD HH:mm");
    write(ctx, s.id, [{ kind: "deadline", deadline: isoLocal(at, ctx.policy.tz), from: `said:${saved.seq}`, quote: said }]);
  }
  if (by !== "user") return { ok: true, text: `记下了（这是你的观察，不算他说的）。`, seq: saved.seq };
  const look = await ringNow(ctx, s, `said:${saved.seq}`, { force: /再看一次/.test(text) });
  const noted = say.noted(s.title, said, linkTextOf(ctx, s));
  return reply({ ok: true, text: look.text ? `${noted}\n${look.text}` : noted, seq: saved.seq });
}

/** @returns {Promise<Result>} */
export async function answer(ctx, ref, qid, text, via = "chat", { saidSeq = /** @type {string | number} */ (""), button = false, version = "" } = {}) {
  if (byLook(ctx)) return lookRefused("替他回答问题");
  // The chat session never gives the answer in words of its own: what answers a question is the person's own press of a
  // button (the plugin does that) or a line of his that the plugin recorded after the question came (--said-seq).
  if (byChat(ctx)) {
    if (String(text ?? "").trim()) return fail("对话里别用 --said 带他的答案：他点的按钮由插件记，他说的话已经记了，用 --said-seq 指给他说的那一行。");
  } else if (saidSeq !== "") return fail("--said-seq 只有对话的会话用；本人用 --said。");
  if (!byChat(ctx) && !String(text ?? "").trim()) return fail("没有答案可记：--said 后面要有内容。");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const { s } = r;
  const q = s.asks.find((a) => a.id === qid);
  if (byChat(ctx) && saidSeq === "") saidSeq = currentSaid(s)?.seq ?? "";
  if (!byChat(ctx)) {
    const secret = refuseSecret(text);
    if (secret) return secret;
  }
  if (!q) return fail(`没有这个问题：${qid}`);
  if (version && (!isOpen(s) || s.chainBroken || s.id !== ref || q.state !== "open" || versionOf(s,q) !== version || !q.options.includes(text))) return fail("该题已答或有变化，请刷新核对。");
  if (q.state === "dismissed") return { ok: true, already: true, text: say.dismissedAlready() };
  if (q.state !== "open") return { ok: true, already: true, text: say.answeredAlready(q.answer || "收起了") };
  if (byChat(ctx)) {
    // His own line, said after the question came and not taken back: that line is the answer, word for word.
    const from = s.said.find((m) => m.seq === Number(saidSeq) && !m.undone && m.by === "user" && m.via !== "chat-agent" && m.seq > q.seq);
    if (!from) return fail(`--said-seq ${saidSeq} 不是他在问题出现以后说的话：要指向记录里他说过的一行（brief 的经过里有编号），不能是你自己记的，也不能是问题之前的。`);
    text = from.text;
  }
  const authorizesFlow = button && via === "panel" && !byChat(ctx) && q.starts?.options.includes(text);
  const [saved] = write(ctx, s.id, (lines) => {
    const fresh = fold(lines, ctx.policy);
    const current = fresh.asks.find((a) => a.id === qid);
    if (current?.state !== "open" || (version && (!isOpen(fresh) || fresh.chainBroken || versionOf(fresh,current) !== version))) return [];
    const entry = { kind: "answered", id: qid, answer: text, via };
    if (!authorizesFlow) return [entry];
    return [
      { ...entry, button: true, ts: new Date(ctx.now()).toISOString(), flowScope: chainScope(fresh) },
      { kind: "drive.ready", reason: "flow-answer", question: qid },
    ];
  });
  if (!saved) {
    if (version) return fail("该题已答或有变化，请刷新核对。");
    const latest = state(ctx, s.id).asks.find((a) => a.id === qid);
    return { ok: true, already: true, text: latest?.state === "dismissed" ? say.dismissedAlready() : say.answeredAlready(latest?.answer || "收起了") };
  }
  if (q.for.startsWith("budget:") && q.options.includes(text.trim())) {
    const amount = AMOUNT.exec(text);
    if (amount) write(ctx, s.id, [{ kind: "budget", usd: Number(amount[1]), until: s.budget?.until || "", answer: qid }]);
    if (text.trim() === "先停") write(ctx, s.id, [{ kind: "hold", on: true }]);
  }
  // The nudge is for his button press: the chat does not know it happened. When the chat answers from a line of his that it
  // already read this turn, a nudge would only hand his words back to it as a new message and start a turn with nothing to do.
  if (!authorizesFlow && modeOf(s, ctx.policy) === "drive" && !byChat(ctx)) write(ctx, s.id, [{ kind: "drive.ready", reason: "answered", question: qid }]);
  if (q.runs?.[text.trim()]) return flow(ctx, s.id, q.runs[text.trim()], { saidSeq: byChat(ctx) ? saidSeq : "" });
  if (/^不用盯了$/.test(text.trim())) return stop(ctx, s.id, { evidence: text });
  if (q.for === "breaker" && text.trim() === "接着看") {
    write(ctx, s.id, [{ kind: "breaker.reset" }, { kind: "look.reset" }]);
    await syncPlan(ctx, s.id);
    const go = await ringNow(ctx, state(ctx, s.id), "breaker");
    return { ok: true, text: go.text || "好，接着看。" };
  }
  const proposal = q.proposal ?? null;
  if (proposal && /^(可以|两周后看)$/.test(text.trim())) {
    const at = text.trim() === "可以" ? Date.parse(proposal.at) : ctx.now() + 14 * DAY;
    write(ctx, s.id, [{ kind: "next", next: isoLocal(at, ctx.policy.tz), waitingFor: proposal.waitingFor, why: proposal.why, earlyIf: [], verdict: "recorded", source: "user", detail: "你点了头" }]);
    await syncPlan(ctx, s.id);
    return { ok: true, text: say.paused(s.title, speak(at, ctx.now(), ctx.policy.tz)) };
  }
  if (modeOf(s, ctx.policy) === "drive") return { ok: true, text: "收到，接着推。" };
  if (authorizesFlow) return { ok: true, text: "收到，接着跑流程。" };
  const look = await ringNow(ctx, s, `answered:${qid}`);
  return { ok: true, text: look.text || `收到。` };
}

/**
 * He closes a question's card without answering it (the 关闭 on the card, asked twice). It is his own press only: no look,
 * no nudge to the chat, nothing that reads it as an answer. The chat finds it in its next brief.
 * @returns {Promise<Result>}
 */
export async function dismiss(ctx, ref, qid, via = "panel") {
  if (byLook(ctx) || byChat(ctx)) return fail("关闭问题只能他自己在卡片上点，你不能替他关。");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const q = r.s.asks.find((a) => a.id === qid);
  if (!q) return fail(`没有这个问题：${qid}`);
  if (q.state === "dismissed") return { ok: true, already: true, text: say.dismissedAlready() };
  if (q.state !== "open") return { ok: true, already: true, text: say.answeredAlready(q.answer || "收起了") };
  write(ctx, r.s.id, [{ kind: "ask.dismiss", id: qid, via }]);
  return { ok: true, text: say.dismissed() };
}

/** @returns {Promise<Result>} */
export async function stop(ctx, id, { evidence = "", done = false } = {}) {
  if (byLook(ctx)) return lookRefused("替他说不用盯了");
  const s = state(ctx, id);
  write(ctx, id, [{ kind: "status", status: done ? "done" : "stopped", evidence, by: byChat(ctx) ? "chat" : "user" }]);
  await finishWork(ctx, state(ctx, id));
  await syncPlan(ctx, id);
  return { ok: true, text: say.stopped(s.title) };
}

/** @returns {Promise<Result>} */
export async function resume(ctx, ref) {
  if (byLook(ctx)) return lookRefused("让办完的事接着盯");
  const r = resolve(ctx, ref, { closed: true });
  if (!r.s) return fail(r.text);
  const { s } = r;
  const duplicate = listIds(ctx.root).map((id) => loadState(ctx.root, id)).find((other) => other.id !== s.id && isOpen(other) && s.links.some((link) => other.links.includes(link)));
  if (duplicate) return fail(`关联已经挂在 ${duplicate.id}「${duplicate.title}」。`);
  write(ctx, s.id, [{ kind: "status", status: "watching", evidence: "" }, ...(s.held ? [{ kind: "hold", on: false }] : [])]);
  await restoreWork(ctx, state(ctx, s.id));
  refreshWork(ctx, state(ctx, s.id));
  // Archived since it ended: the same folder gets a new workspace and plan, and the old ones stay in the archive.
  if (!s.workspaceId) {
    try {
      const projectId = await workspace.ensureProject(ctx.run, ctx.root);
      const workspaceId = await workspace.createWorkspace(ctx.run, { projectId, workdir: s.workdir || path.join(ctx.root, s.id), title: s.title });
      write(ctx, s.id, [{ kind: "workspace", workspaceId, projectId, title: s.title }]);
      if (modeOf(s, ctx.policy) === "watch") {
        const scheduleId = await schedule.create(ctx, { id: s.id, workspaceId, atMs: ctx.now() + ctx.policy.fallbackMinutes * 60_000, command: ctx.command, role: s.roleName || undefined });
        write(ctx, s.id, [{ kind: "schedule", scheduleId }]);
      }
    } catch (error) {
      return fail(`没能接着盯「${s.title}」：${error.message}`);
    }
  }
  await syncPlan(ctx, s.id);
  if (modeOf(s, ctx.policy) === "drive") {
    write(ctx, s.id, [{ kind: "drive.ready", reason: "resume" }]);
    return { ok: true, text: `好，接着推「${s.title}」。` };
  }
  const look = await ringNow(ctx, state(ctx, s.id), "resume");
  return { ok: true, text: look.text ? `${say.resumed(s.title)}\n${look.text}` : say.resumed(s.title) };
}

/**
 * "先放一放": only from the person's side, and the time goes through the same check as a look's. His own words (--said) are
 * what back a time past the usual limit; without them it has to be within it.
 * @returns {Promise<Result>}
 */
export async function pause(ctx, ref, until, said = "", { saidSeq = /** @type {string | number} */ ("") } = {}) {
  if (byLook(ctx)) return lookRefused("改下次看的时间");
  // The chat session cannot put words in his mouth: what backs a far time is a line of his the plugin recorded (--said-seq).
  if (byChat(ctx) && String(said).trim()) return fail("对话里别用 --said 带他的话：他说的话已经记了，用 --said-seq 指给他说的那一行。");
  if (!byChat(ctx) && saidSeq !== "") return fail("--said-seq 只有对话的会话用；本人用 --said。");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  let { s } = r;
  if (byChat(ctx) && saidSeq === "") saidSeq = currentSaid(s)?.seq ?? "";
  const policy = ctx.policy;
  const now = ctx.now();
  const at = parseLocal(until, policy.tz);
  if (at === null || at <= now) return fail("--until 要写成 YYYY-MM-DD HH:mm，在现在之后");
  if (at > now + policy.check.hardDays * DAY) return fail("最远一年；更久的事先不盯，到时候重新交代。");
  const evidence = [];
  if (byChat(ctx) && saidSeq !== "") {
    const n = Number(saidSeq);
    const from = hisSaid(s, n);
    if (!from) return fail(`--said-seq ${saidSeq} 不是他说的话：要指向记录里他说过的一行（brief 的经过里有编号），不能是你自己记的。`);
    // He has to have said the day (or the month, or how long from now): any line of his would hold up any time otherwise.
    if (at > now + policy.check.softDays * DAY && !mentionsDay(from.text, at, now, policy.tz)) return fail(`他那一行（#${from.seq}）里没有说到 ${localParts(at, policy.tz).date} 这个日子。这么远的时间要他说一个日期，或者在 report 里写成提议，让他点按钮。`);
    evidence.push({ quote: from.text, from: `said:${from.seq}` });
  } else if (String(said).trim()) {
    const [line] = write(ctx, s.id, [{ kind: "said", text: said.trim(), via: "chat", by: "user" }]);
    evidence.push({ quote: said.trim(), from: `said:${line.seq}` });
    s = state(ctx, s.id);
  }
  const waitingFor = `先放到${localParts(at, policy.tz).mo}月${localParts(at, policy.tz).d}日`;
  const result = checkReport({ report: { status: "先放一放", entry: "先放一放", next: { at: until, waitingFor, why: "你说先放一放", earlyIf: [], evidence } }, state: s, facts: buildFacts(s, now, policy), policy, now, attempt: 1 });
  const backed = evidence.length > 0 && (result.verdict === "ask" || result.verdict === "appeal");
  if (result.verdict === "rejected" || ((result.verdict === "ask" || result.verdict === "appeal") && !backed)) {
    return fail(`这个时间没放进去：${result.problems.map((p) => p.text).join("；") || result.detail}。要放得更远，带上他的原话（--said）。`);
  }
  write(ctx, s.id, [{ kind: "next", next: isoLocal(at, policy.tz), waitingFor, why: "你说先放一放", earlyIf: [], verdict: backed ? "recorded" : result.verdict, source: byChat(ctx) && evidence.length === 0 ? "chat" : "user", detail: evidence.length ? "他说的，原话在记录里" : "", pauseFlow: true }]);
  await syncPlan(ctx, s.id);
  return { ok: true, text: say.paused(s.title, speak(at, ctx.now(), ctx.policy.tz)) };
}

/**
 * Whether a run of the affair is going, over (and how) or never started: the runtime's own word for it (`orch.mjs status`, which
 * looks at the run's claim and whether its process is alive). Time passed is no evidence that a run will not go on: when the
 * runtime cannot be asked, the run counts as going, so that nothing is started on top of it by mistake.
 */
export async function flowStateOf(ctx, x, orch, logDir) {
  // An end the runtime reported (done, stopped, failed, timed out) stands; `lost` is only what was made of a stale claim.
  if (x.outcome && x.outcome !== "lost") return { state: "over", outcome: x.outcome };
  const dir = logDirOf(x, logDir);
  const read = async () => {
    const st = await readStatus({ orch, logDir: dir, runId: x.runId, spawnedAt: Date.parse(x.at) });
    if (st?.state === "ended") ctx.flowNow.set(x.runId, { st });
    return st ? liveOf(st) : { state: "going", outcome: "" };
  };
  const first = await read();
  if (first.state !== "doubt") return first;
  // A stale claim is read twice, a heartbeat apart, before it counts: a machine that slept looks like this for a moment, and a run
  // that comes back must not have another started on top of it. The log's own `lost` was written after such a wait: it is the first reading.
  if (!x.outcome) await ctx.pause(ctx.heartbeatMs);
  const second = await read();
  return second.state === "doubt" ? { state: "over", outcome: "lost" } : second;
}

/**
 * The card provider the runtime asks him through is part of Paseo and comes up a little after the daemon does: until it has
 * (its entry in `provider ls` is `loading`) a run is turned away at the start. Which provider that is, the runtime says
 * (`orch.mjs gate-carrier`: the gate role's provider); when the gate is answered by a model, or the runtime cannot say, there is nothing
 * to wait for. The sentence to say when it is not ready, or "" (ready, or not to be checked: the runtime will say if it is not).
 */
async function gateNotReady(ctx) {
  const orch = orchCommand(ctx.policy, BIN);
  if (!orch || !existsSync(orch)) return "";
  const carrier = await readGateCarrier({ orch });
  if (!carrier || carrier.carrier !== "provider") return "";
  let rows;
  try {
    rows = await json(ctx.run, ["provider", "ls"]);
  } catch {
    return "";
  }
  if (!Array.isArray(rows)) return "";
  const row = rows.find((r) => r.provider === carrier.family);
  if (row && row.status === "available" && row.enabled !== "Disabled") return "";
  if (!row) return "Paseo 里还没有批准卡用的那个来源：要么插件没装、没开，要么刚启动还没出来。先在 Paseo 的插件设置里看一眼；刚启动的话过一两分钟再说一次。";
  if (row.status === "loading") return "Paseo 刚启动，过一两分钟再说一次。";
  return `批准卡用的那个插件现在不能用（${row.enabled === "Disabled" ? "被关了" : row.status}），先在 Paseo 的插件设置里看一下，再起流程。`;
}

/**
 * Looks at the runs of one affair that are not over, writes down what has happened to them since it last looked (a card waiting,
 * a card answered, the end: each once), and when one has ended asks for a look at the affair, once, so that the "现在" is
 * written by someone who read the result. A run the runtime turned away after the start is taken back (`flow.fail`).
 * What it saw of each run stays in `ctx.flowNow` for the chat and the panel to draw. Returns whether the log changed.
 */
export async function flowSync(ctx, id, beforeAuto = async (_since) => true) {
  const first = state(ctx, id);
  if (!first.id) return false;
  const logDir = orchLogDir(ctx.policy);
  const orch = orchCommand(ctx.policy, BIN);
  if (!orch || !existsSync(orch)) return false;
  let changed = false;
  for (const f of first.flows) {
    if (f.failed) continue;
    if (f.outcome) {
      if (!ctx.flowNow.has(f.runId)) {
        const st = await readStatus({ orch, logDir: logDirOf(f, logDir), runId: f.runId, spawnedAt: Date.parse(f.at) });
        if (st) ctx.flowNow.set(f.runId, { st });
      }
      changed = (await finishFlow(ctx, id, f.runId, beforeAuto)) || changed;
      continue;
    }
    // Where the run's files are is what its entry says, not what this process works out for itself (the command line and the daemon may differ).
    const seen = await readStatus({ orch, logDir: logDirOf(f, logDir), runId: f.runId, spawnedAt: Date.parse(f.at) });
    if (!seen) continue;
    const now = ctx.now();
    if (seen.state === "refused" || (seen.state === "absent" && now - Date.parse(f.at) > 5 * 60_000)) {
      write(ctx, id, [{ kind: "flow.fail", runId: f.runId, why: f.resumeOf && seen.refused ? resumeRefusal(seen.refused, seen.refusedKind) : seen.refused || "没起来" }]);
      ctx.flowNow.delete(f.runId);
      changed = true;
      continue;
    }
    const gone = lostLike(seen);
    const before = ctx.flowNow.get(f.runId);
    const entry = { st: gone ? { ...seen, state: "lost" } : seen, lostAt: gone ? before?.lostAt ?? now : undefined };
    ctx.flowNow.set(f.runId, entry);
    if (gone && now - entry.lostAt < ctx.lostConfirmMs) continue;
    const have = new Set(f.marks.map((m) => m.key));
    const news = marksOf(entry.st).filter((m) => !have.has(m.key));
    if (news.length === 0) continue;
    const stopPrint = (f.chainAuth || f.authorizedByRoot) && chainStop(entry.st).fingerprint;
    write(ctx, id, news.map((m) => ({ kind: "flow.mark", runId: f.runId, ...m, ...(m.key === "end" && stopPrint ? { chainStopPrint: stopPrint } : {}) })));
    changed = true;
    if (news.some((m) => m.key === "end")) {
      await finishFlow(ctx, id, f.runId, beforeAuto);
    }
  }
  return changed;
}

async function finishFlow(ctx, id, runId, beforeAuto) {
  const s = state(ctx, id);
  const f = s.flows.find((x) => x.runId === runId);
  if (!f?.outcome) return false;
  const root = chainRoot(s, f);
  if (!root || f.outcome === "done") {
    await lookAfterFlow(ctx, id, f);
    return false;
  }
  if (s.flows.findLast((x) => !x.failed)?.runId !== runId || f.marks.some((m) => m.key === "chain-stop")) return false;
  const refused = s.flows.findLast((x) => x.resumeOf === runId && x.autoResume && x.failed);
  const asked = s.lines.find((l) => l.seq === chainSourceSeq(root.chainAuth));
  let result;
  if (refused) result = fail(`自动续跑没起成：${refused.failed}。请主对话核对后用 --resume --chain 再试。`);
  else if (!await beforeAuto(asked?.ts || asked?.at || root.at)) result = fail("没能核对主对话里是否有新的暂停或停止指令，请由主对话先核实。");
  else result = await continueFlow(ctx, id, { runId, automatic: true });
  if (result.ok) return true;
  if (result.superseded || state(ctx, id).flows.findLast((x) => !x.failed)?.runId !== runId) return false;
  write(ctx, id, [{ kind: "flow.mark", runId, key: "chain-stop", text: `自动续跑已停。${result.text}`, tone: "red" }]);
  return true;
}

async function lookAfterFlow(ctx, id, f) {
  const s = state(ctx, id);
  if (s.lines.some((l) => l.kind === "flow.look" && l.runId === f.runId)) return;
  if (!s.lines.some((l) => l.kind === "ring" && l.why === `flow:${f.runId}`)) write(ctx, id, [{ kind: "ring", why: `flow:${f.runId}` }]);
  const result = await requestLook(ctx, id, `flow:${f.runId}`);
  write(ctx, id, [{ kind: "flow.look", runId: f.runId, ok: result.ok, queued: result.queued === true }]);
}

const NTH = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九", "十"];

/**
 * One request at a time decides whether a run may be started and writes down that it will be (nothing else of any affair can be
 * between the deciding and the writing): the count for the day is across all affairs, and a run just reserved has to be seen by
 * the next request. A lock directory in the root, waited for; one left by a process that died is taken over after two minutes.
 */
async function withFlowLock(root, fn) {
  mkdirSync(root, { recursive: true });
  const lock = path.join(root, ".flow.lock");
  const started = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (error) {
      if (!["EEXIST", "EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      try {
        if (Date.now() - statSync(lock).mtimeMs > 2 * 60_000) rmSync(lock, { recursive: true, force: true });
      } catch {
        // released between the two calls
      }
      if (Date.now() - started > 90_000) return { fail: "别的流程正在起，等了一分半钟还没轮到。过一会儿再说一次。" };
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true, maxRetries: 10, retryDelay: 10 });
  }
}

function reserveChain(ctx, id, decide) {
  let decision;
  write(ctx, id, (lines) => {
    decision = decide({ ...fold(lines, ctx.policy), lines });
    return "fail" in decision ? [] : [decision.entry];
  });
  return decision;
}

/**
 * Everything that stands between a request and a run, read from the affair as it is now: it is still on, the request is his
 * (a chat needs a fresh instruction, a version-card answer, or a valid chain), nothing of this affair is going, and a new
 * run fits the daily limit. Asked before the input is made, and again under the lock after.
 * @returns {Promise<{ fail: string } | { said: number | null, same: any[], lastSame: any, lastOutcome: string }>}
 */
async function flowAllowed(ctx, s, name, { saidSeq, again, orch, logDir, answerId = "" }, authorizedByChain = false) {
  const blocked = budgetGate(ctx, s);
  if (blocked) return { fail: blocked };
  if (!isOpen(s) || s.system) return { fail: `「${s.title}」已经${s.status === "done" ? "办完" : "不盯"}了，不起流程。` };
  if (!s.workspaceId || !s.workdir) return { fail: `「${s.title}」的工作区或工作目录不在了，先找回来再起。` };
  let said = null;
  if (byChat(ctx) && !authorizedByChain && !answerId) {
    if (saidSeq === "") saidSeq = currentSaid(s)?.seq ?? "";
    if (saidSeq === "") return { fail: "要指给他说的那一行：--said-seq <编号>（brief 的经过里有）。他没点名要跑就别起，直接问他。" };
    said = Number(saidSeq);
    const his = s.said.filter((m) => !m.undone && m.by === "user" && m.via !== "chat-agent");
    if (!his.find((m) => m.seq === said)) return { fail: `--said-seq ${saidSeq} 不是他说的话：要指向记录里他说过的一行（brief 的经过里有编号），不能是你自己记的。` };
    // The word to go ahead is what he said in this turn of the chat: one from before the turn the chat last finished is old news (he
    // may have changed his mind since), and the chat has to ask again. Something more he adds in the same turn ("quick") changes nothing.
    const asked = s.said.find((m) => m.seq === said);
    const lastTurn = s.lines.filter((l) => l.kind === "chat.turn" && l.agentId === s.chatId).at(-1);
    if ((lastTurn && asked.seq < lastTurn.seq) || (s.chatTurn && Date.parse(s.chatTurn.at) > Date.parse(asked.at))) return { fail: `--said-seq ${saidSeq}是之前那几轮说的，那之后你已经回过他了。要起就请他再明确说一次要跑，再用他新说的那一句的编号。` };
    const used = s.flows.find((x) => !x.failed && x.said === said);
    if (used) return { fail: `他那句话（#${said}）已经起过一次 ${used.flow} 了。要再起一次得他再说一句，不能拿同一句。` };
  } else if (saidSeq !== "") return { fail: "--said-seq 只有对话的会话用；本人直接起就行。" };

  const now = ctx.now();
  const tz = ctx.policy.tz;
  const earlier = s.flows.filter((x) => !x.failed);
  const states = new Map();
  await Promise.all(earlier.map(async (x) => states.set(x.runId, await flowStateOf(ctx, x, orch, logDir))));
  const going = earlier.find((x) => states.get(x.runId).state === "going");
  if (going) return { fail: `已经在跑：${going.flow}（${stamp(going.at, now, tz)} 起）。` };
  const same = earlier.filter((x) => x.flow === name);
  const lastSame = same[same.length - 1];
  const lastOutcome = lastSame ? outcomeText(states.get(lastSame.runId).outcome) || "没起来" : "";
  if (lastSame && !again) return { fail: `这件事 ${stamp(lastSame.at, now, tz)} 跑过一次 ${name}（${lastOutcome}）。要再跑一次，加 --again。` };
  if (!authorizedByChain) {
    const since = dayStart(now, tz, ctx.policy.limits.dayStartHour);
    const today = listIds(ctx.root).reduce((n, id) => n + state(ctx, id).flows.filter((x) => !x.failed && !x.authorizedByRoot && Date.parse(x.at) >= since).length, 0);
    if (today >= perDayOf(ctx.policy)) return { fail: `今天已经起了 ${today} 次流程，到一天的上限（${perDayOf(ctx.policy)} 次）了。` };
  }
  return { said, same, lastSame, lastOutcome };
}

/**
 * `affair flow <编号> [<流程>]`: starts one of the flows policy allows for this kind of affair, in the affair's own workspace, so
 * that what it asks him (an approval) is asked where he is. The main chat can use his instruction (--said-seq) or his version-card
 * answer (--answer) once; a look cannot start a flow. Without a flow name:
 * which ones can be started. The run is the runtime's, in a process of its own that outlives this command; it is told nothing of
 * the session that asked (orchestration/CONVENTIONS.md), and what it needs is made by the flow's prepare program, not typed by
 * whoever asks. Making the input takes a while, so what was checked before is checked again, under one lock for all affairs,
 * and only then is the run written down and started; one that could not be started is taken back (`flow.fail`).
 * @returns {Promise<Result>}
 */
export async function flow(ctx, ref, name = "", { saidSeq = /** @type {string | number} */ (""), again = false, resume = false, trial = false, chain = false, resolvedFile = /** @type {string | undefined} */ (undefined), answerId = /** @type {string | undefined} */ (undefined) } = {}) {
  if (byLook(ctx)) return lookRefused("起流程");
  if (answerId !== undefined && (!answerId || !name || !chain || resume || trial || saidSeq !== "")) return fail("--answer 要带问题编号，只和指定流程名及 --chain 一起新起流程。");
  if (trial && resume) return fail("试跑只在新起流程时选；接着跑会沿用原来的模式，别同时加 --trial 和 --resume。");
  if (trial && !name) return fail("试跑要写流程名；先不加 --trial 查看能起哪些流程。");
  if (trial && chain) return fail("试跑不能带续跑授权，请去掉 --chain。");
  if (resolvedFile !== undefined && (!resume || !chain || again || saidSeq !== "")) return fail("--resolved-file 只和 --resume --chain 一起使用，沿用已有授权。");
  if (chain && !name && !resume) return fail("要授权一路续跑，请写流程名。");
  if (resume) return continueFlow(ctx, ref, { saidSeq, chain, name: chain ? name : "", resolvedFile });
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const { s } = r;
  if (chain && !chainMain(ctx, s)) return fail("只有这件事的主对话能引用他的原话授权一路续跑。");
  if (name && budgetGate(ctx, s)) return fail(budgetGate(ctx, s));
  const flows = flowsOf(ctx.policy);
  const link = parseLink(primaryLink(s));
  const mine = Object.entries(flows).filter(([, f]) => link && f.kinds.includes(link.kind));
  if (!name) return { ok: true, text: [mine.length ? `「${s.title}」能起的流程：\n${mine.map(([n, f]) => `- ${n}${f.says ? `（${f.says}）` : ""}`).join("\n")}` : `「${s.title}」没有能起的流程。`, ...await resumableLines(ctx, s)].join("\n") };
  const f = flows[name];
  if (!f) return fail(`没有叫「${name}」的流程可起。${Object.keys(flows).length ? `能起的有：${Object.keys(flows).join("、")}。` : "现在一个都没配。"}`);
  if (!link || !f.kinds.includes(link.kind)) return fail(`${name} 管的是 ${f.kinds.join("、")} 的事，「${s.title}」不是，起不了。`);
  if (!f.prepare || !existsSync(f.prepare)) return fail(`${name} 的准备脚本找不到：配置里 flows.${name}.prepare 要指到它。`);
  const logDir = orchLogDir(ctx.policy);
  const orch = orchCommand(ctx.policy, BIN);
  if (!orch || !existsSync(orch)) return fail("找不到编排运行时（orchestration/runtime/orch.mjs）：配置里 flows.orch 要指到它。");

  if (answerId) {
    const authorization = newChainSource(ctx, s, name, { answerId });
    if ("fail" in authorization) return fail(authorization.fail);
    again = true;
  }
  const first = await flowAllowed(ctx, s, name, { saidSeq, again, orch, logDir, answerId });
  if ("fail" in first) return fail(first.fail);
  // Paseo has just been started: the card provider is not up yet, and the runtime would turn the run away on the spot.
  const notReady = await gateNotReady(ctx);
  if (notReady) return fail(notReady);

  let input;
  try {
    input = await prepareInput(f.prepare, { ref: link.ref, workdir: s.workdir, ...(trial ? { trial: true } : {}) });
  } catch (error) {
    return fail(`没起成：${error.message}`);
  }
  const runId = randomUUID();
  const dir = path.join(ctx.root, s.id, "flows");
  mkdirSync(dir, { recursive: true });
  const inputFile = path.join(dir, `${runId}.input.json`);
  const affairFile = path.join(dir, `${runId}.affair.json`);
  const url = hrefOf(usableTemplates(ctx.policy.links), link.kind, link.ref);
  writeFileSync(inputFile, JSON.stringify(input));
  writeFileSync(affairFile, JSON.stringify({ label: labelOf(s.id, s.title), key: `affair:${s.id}`, workspace: s.workspaceId, ...(url ? { url } : {}) }));
  const args = [orch, "run", name, "--run-id", runId, "--input", `@${inputFile}`, "--affair", `@${affairFile}`, "--timeout", f.timeout];

  // The input took a while: the affair is looked at again as it is now, and the run is written down in the same breath, so a
  // second request (of this affair or any other) sees it before it decides.
  const reserved = await withFlowLock(ctx.root, async () => {
    const now = state(ctx, s.id);
    const again2 = await flowAllowed(ctx, now, name, { saidSeq: first.said ?? saidSeq, again, orch, logDir, answerId });
    if ("fail" in again2) return again2;
    const entry = { kind: "flow", flow: name, runId, events: eventsFile(logDir, runId), timeoutMs: parseDuration(f.timeout) ?? 0, by: ctx.by, ...(again2.said !== null ? { said: again2.said } : {}), ...(again ? { again: true } : {}), ...(trial ? { trial: true } : {}) };
    if (!chain) {
      write(ctx, s.id, [entry]);
      return { ...again2, started: null };
    }
    const reservation = reserveChain(ctx, s.id, (fresh) => {
      const authorization = newChainSource(ctx, fresh, name, { said: again2.said, answerId, before: s });
      if ("fail" in authorization) return authorization;
      const blocked = budgetGate(ctx, fresh);
      if (blocked) return { fail: blocked };
      const chainAuth = chainAuthorization(fresh, authorization.source, inputPrint(name, input), authorization.expiresAt);
      try { return { entry: { ...entry, chainAuth }, env: flowEnv(ctx, s.id, logDir, runId) }; }
      catch (error) { return { fail: `准备续跑授权的本地运行配置时出错：${error.message}` }; }
    });
    if ("fail" in reservation) return reservation;
    return { ...again2, started: launchFlow(ctx, { args, cwd: s.workdir, env: reservation.env, logDir, runId }) };
  });
  if ("fail" in reserved) {
    for (const file of [inputFile, affairFile]) rmSync(file, { force: true });
    return fail(reserved.fail);
  }
  const { same, lastSame, lastOutcome } = reserved;
  const started = await (reserved.started ?? launchFlow(ctx, { args, cwd: s.workdir, env: flowEnv(ctx, s.id, logDir), logDir, runId }));
  if (!started.ok) {
    write(ctx, s.id, [{ kind: "flow.fail", runId, why: started.why }]);
    return fail(`没起成：${started.why}`);
  }
  const head = `起了 ${name}${f.says ? `（${f.says}）` : ""}，要你批的时候这件事会亮。${chain ? "已记下这次运行的续跑授权。" : ""}`;
  const text = lastSame ? `${head}\n这件事 ${stamp(lastSame.at, ctx.now(), ctx.policy.tz)} 跑过一次 ${name}（${lastOutcome}），这是第${NTH[same.length + 1] ?? same.length + 1}次。` : head;
  return { ok: true, text, runId, pid: started.pid };
}

const chainMain = (ctx, s) => byChat(ctx) && ctx.chatFor === s.id && Boolean(s.chatId) && s.chatId === (ctx.agentId || process.env.PASEO_AGENT_ID);

/** @param {{ said?: number | null, answerId?: string, before?: any }} evidence */
function newChainSource(ctx, s, flow, { said, answerId, before } = {}) {
  if (!chainMain(ctx, s)) return { fail: "只有这件事的主对话能使用续跑授权。" };
  let source;
  let at;
  if (answerId) {
    const q = chainAnswer(s, answerId, flow);
    if (!q) return { fail: "这个问题没有授权该流程的按钮答复，请核对版本卡。" };
    if (s.flows.some((x) => !x.failed && x.chainAuth?.answer === answerId)) return { fail: "这个按钮答复已经起过流程，请他重新授权。" };
    if (!chainScopeMatches(s, q.flowScope)) return { fail: "事项的目标或工作区已变，请等他重新授权。" };
    source = { answer: answerId, answerSeq: q.answerSeq };
    at = q.answeredAt;
  } else {
    const asked = hisSaid(s, said);
    const lastTurn = s.lines.findLast((l) => l.kind === "chat.turn" && l.agentId === s.chatId);
    if (!asked || lastTurn?.seq > said || Date.parse(s.chatTurn?.at) > Date.parse(asked.at)) return { fail: "原话已撤回或属于上一轮，请等他再明确授权。" };
    source = { said };
    at = s.lines.find((l) => l.seq === said)?.ts ?? asked.at;
  }
  if (before && !chainScopeMatches(s, chainScope(before))) return { fail: "事项的目标或工作区已变，请等他重新授权。" };
  const cancelled = chainCancellation(s, chainSourceSeq(source));
  if (cancelled) return { fail: cancelled };
  const expiresAt = chainDeadline(ctx.policy, flow, at);
  if (!Number.isFinite(expiresAt) || ctx.now() >= expiresAt) return { fail: CHAIN_EXPIRED };
  return { source, expiresAt };
}

function flowEnv(ctx, id, logDir, runId = "") {
  const env = runEnv(process.env, { paseoHome: ctx.paseoHome, logDir });
  if (!runId) return env;
  const dir = path.join(ctx.root, id, "flows");
  mkdirSync(dir, { recursive: true });
  return withoutRuntimeSteward(env, path.join(dir, `${runId}.orch.json`));
}

async function launchFlow(ctx, options) {
  try {
    return await startRun({ ...options, waitMs: ctx.flowWaitMs, start: ctx.flowStart });
  } catch (error) {
    return { ok: false, why: `起不来：${error.message}`, kind: null };
  }
}

/** A button supplies the fingerprint it showed. The chat and the end watcher use the same start boundary. */
export async function resumeFlow(ctx, ref, { runId = "", expect = "", saidSeq = /** @type {string | number} */ ("") } = {}) {
  return continueFlow(ctx, ref, { runId, expect, saidSeq });
}

function readResolution(file) {
  const limit = 500;
  if (!file) return { fail: "--resolved-file 要带一个 UTF-8 文本文件。" };
  let text;
  try {
    const info = statSync(file);
    if (!info.isFile()) return { fail: "--resolved-file 要指向一个 UTF-8 文本文件。" };
    if (info.size > limit * 4 + 3) return { fail: `处理说明最多 ${limit} 字。` };
    text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(file));
  } catch {
    return { fail: "读不到 --resolved-file 的 UTF-8 文本，请检查路径和编码。" };
  }
  if (!text.trim()) return { fail: "处理说明不能为空，请写明查到的原因和做过的处理。" };
  if ([...text].length > limit) return { fail: `处理说明最多 ${limit} 字。` };
  const secret = refuseSecret(text);
  return secret ? { fail: secret.text } : { text };
}

async function continueFlow(ctx, ref, { runId = "", expect = "", saidSeq = /** @type {string | number} */ (""), chain = false, name = "", automatic = false, resolvedFile = /** @type {string | undefined} */ (undefined) } = {}) {
  if (byLook(ctx)) return lookRefused("接着跑流程");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const s = r.s;
  const newChain = chain && saidSeq !== "";
  const reuseChain = automatic || (chain && !newChain);
  if (chain && !chainMain(ctx, s)) return fail("只有这件事的主对话能使用续跑授权。");
  const f = runId ? s.flows.find((x) => x.runId === runId && !x.failed) : s.flows.filter((x) => !x.failed).at(-1);
  if (!f) return fail("这件事还没有起过流程。");
  if (name && name !== f.flow) return fail(`最新一次跑的是 ${f.flow}，请核对要续跑的流程名。`);
  if ((chain || automatic) && f.trial) return fail("这次是试跑，不能沿用或建立续跑授权。");
  const resolved = resolvedFile !== undefined;
  const resolution = resolved ? readResolution(resolvedFile) : null;
  if (resolution && "fail" in resolution) return fail(resolution.fail);
  const orch = orchCommand(ctx.policy, BIN);
  const logDir = logDirOf(f, orchLogDir(ctx.policy));
  const readPoint = () => readStatus({ orch, logDir, runId: f.runId, spawnedAt: Date.parse(f.at) });
  const st = await readPoint();
  if (!reuseChain && !canResume(st)) return fail(st?.state === "lost" ? "流程没了下文，要先由负责的人确认做到哪了。" : "这次没有能接着做的位置；要重来用 --again（从头，约 $0.5）。");
  let stopPrint;
  if (reuseChain) {
    const check = checkChain(ctx, s, f, st, automatic, resolved);
    if ("fail" in check) return { ...fail(check.fail), superseded: check.superseded === true };
    stopPrint = check.stopPrint;
  }
  const ready = await gateNotReady(ctx);
  if (ready) return fail(ready);
  const next = randomUUID();
  const reserved = await withFlowLock(ctx.root, async () => {
    const point = chain || automatic ? await readPoint() : st;
    if ((chain || automatic) && point?.state === "ended") ctx.flowNow.set(f.runId, { st: point });
    if (newChain && (!canResume(point) || point.resume.flow !== f.flow || point.resume.print !== st.resume.print)) return { fail: "续跑位置或流程已变，请先核对当前运行。" };
    const seen = state(ctx, s.id);
    const latest = seen.flows.findLast((x) => !x.failed);
    if ((chain || automatic) && latest?.runId !== f.runId) return { superseded: true, fail: "已有更新的运行，请看最新一次。" };
    if (reuseChain) {
      const check = checkChain(ctx, seen, latest, point, automatic, resolved);
      if ("fail" in check) return check;
      if (resolved && check.stopPrint !== stopPrint) return { fail: "停点已变，请先核对当前运行再写处理说明。" };
    }
    const allowed = await flowAllowed(ctx, seen, point.resume.flow, { saidSeq, again: true, orch, logDir }, reuseChain);
    if ("fail" in allowed) return allowed;
    const args = [orch, "resume", f.runId, "--run-id", next, "--expect", expect || point.resume.print];
    const entry = { kind: "flow", flow: point.resume.flow, runId: next, events: eventsFile(logDir, next), timeoutMs: f.timeoutMs, by: automatic ? "plugin" : ctx.by, resumeOf: f.runId, ...(allowed.said !== null ? { said: allowed.said } : {}), ...(f.trial ? { trial: true } : {}) };
    if (!chain && !automatic) {
      write(ctx, s.id, [entry]);
      return { point, args, started: null };
    }
    const reservation = reserveChain(ctx, s.id, (fresh) => {
      const blocked = budgetGate(ctx, fresh);
      if (blocked) return { fail: blocked };
      let metadata;
      if (reuseChain) {
        if (chain && !chainMain(ctx, fresh)) return { fail: "只有这件事的主对话能使用续跑授权。" };
        const check = checkChain(ctx, fresh, f, point, automatic, resolved);
        if ("fail" in check) return check;
        metadata = {
          authorizedByRoot: check.root.runId,
          ...(automatic ? { autoResume: `自动续跑：上次停在「${check.reason}」` } : {}),
          ...(resolution ? { resolved: { text: resolution.text, stopPrint: check.stopPrint } } : {}),
        };
      } else {
        const authorization = newChainSource(ctx, fresh, point.resume.flow, { said: allowed.said, before: s });
        if ("fail" in authorization) return authorization;
        metadata = { chainAuth: chainAuthorization(fresh, authorization.source, point.resume.print, authorization.expiresAt) };
      }
      try { return { entry: { ...entry, ...metadata }, env: flowEnv(ctx, s.id, logDir, next) }; }
      catch (error) { return { fail: `准备续跑授权的本地运行配置时出错：${error.message}` }; }
    });
    if ("fail" in reservation) return reservation;
    return { point, args, started: launchFlow(ctx, { args, cwd: s.workdir, env: reservation.env, logDir, runId: next }) };
  });
  if ("fail" in reserved) return { ...fail(reserved.fail), superseded: reserved.superseded === true };
  const { args, point } = reserved;
  const started = await (reserved.started ?? launchFlow(ctx, { args, cwd: s.workdir, env: flowEnv(ctx, s.id, logDir), logDir, runId: next }));
  if (!started.ok) {
    const why = resumeRefusal(started.why, started.kind);
    write(ctx, s.id, [{ kind: "flow.fail", runId: next, why }]);
    return fail(automatic ? `自动续跑没起成：${why}。请主对话核对后用 --resume --chain 再试。` : why);
  }
  return { ok: true, text: `接着跑了：${point.resume.from}${point.resume.spends === "maybe" ? "（会再花钱）" : ""}。${newChain ? "已记下这次运行的续跑授权。" : ""}`, runId: next };
}

async function resumableLines(ctx, s) {
  const f = s.flows.filter((x) => !x.failed).at(-1);
  if (!f) return [];
  const st = await readStatus({ orch: orchCommand(ctx.policy, BIN), logDir: logDirOf(f, orchLogDir(ctx.policy)), runId: f.runId, spawnedAt: Date.parse(f.at) });
  if (canResume(st)) return [`能续的停下：${f.flow}，${st.resume.from}${st.resume.spends === "maybe" ? "（会再花钱）" : ""}。他说要接着跑后，用 flow ${s.id} --resume --said-seq N。`];
  if (st?.state === "ended" && st.outcome !== "done") return ["这次没有能接着做的位置；要重来用 --again（从头，约 $0.5）。"];
  if (st?.state === "lost") return ["流程没了下文，要先由负责的人确认做到哪了，不能直接接着跑。"];
  return [];
}

/** He asked for a new chat: the plugin makes it once the turn that ran this is over, and puts this one away. @returns {Result} */
export function renew(ctx, ref) {
  if (byLook(ctx)) return lookRefused("换对话");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  if (!isOpen(r.s)) return fail(`「${r.s.title}」已经不盯了，没有对话可换。`);
  write(ctx, r.s.id, [{ kind: "chat.renew" }]);
  return { ok: true, text: "好，这一轮说完就换新对话；进展和最近几轮会带过去。" };
}

/** @returns {Result} */
export function undo(ctx, ref) {
  if (byLook(ctx)) return lookRefused("撤他说的话");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const last = [...r.s.said].reverse().find((x) => !x.undone && x.by === "user");
  if (!last) return fail(say.nothingToUndo());
  write(ctx, r.s.id, [{ kind: "undo", target: last.seq }]);
  return { ok: true, text: say.undone(last.text) };
}

/** Why the plan's model could not be changed, since the last time it could. */
function modelFailures(ctx, id) {
  const lines = read(ctx.root, id);
  const fixed = lines.findLastIndex((l) => l.kind === "schedule.fix" && l.changed?.includes("model"));
  return lines.slice(fixed + 1).filter((l) => l.kind === "flag" && l.what === "model").map((l) => l.detail);
}

/**
 * Brings the plan's model up to date. Never throws: a plan whose model cannot be changed goes on with the one it has. Each
 * reason is noted once until it works again, and a change that failed is tried again at the next sync.
 */
async function followModel(ctx, id, { plan = undefined, force = false } = {}) {
  try {
    const changed = await schedule.syncModel(ctx, state(ctx, id), { plan, force: force || modelFailures(ctx, id).length > 0 });
    if (changed !== null && modelFailures(ctx, id).length) write(ctx, id, [{ kind: "schedule.fix", changed: ["model"] }]);
    return { changed: Boolean(changed), problem: "" };
  } catch (error) {
    if (!modelFailures(ctx, id).includes(error.message)) write(ctx, id, [{ kind: "flag", what: "model", detail: error.message }]);
    return { changed: false, problem: error.message };
  }
}

/** The hourly check: the model only, never the times or a pause. Throws when the plan cannot be read. */
export async function refreshPlanModel(ctx, id) {
  const s = state(ctx, id);
  if (!isOpen(s) || !s.scheduleId || !schedule.followsTier(ctx.policy, s)) return;
  await followModel(ctx, id, { plan: await schedule.inspect(ctx.run, s.scheduleId) });
}

/** Makes the plan agree with the log; a failure is written down and tried again at the next start or command. */
/** @returns {Promise<{ changed: string[], problem: string }>} */
export async function syncPlan(ctx, id) {
  const s = state(ctx, id);
  try {
    const result = await schedule.sync(ctx, s, async (plan) => (await followModel(ctx, id, { plan })).changed);
    const planChanges = result.changed.filter((change) => change !== "model");
    if (result.problem) write(ctx, id, [{ kind: "flag", what: "schedule", detail: result.problem }]);
    else if (planChanges.length) write(ctx, id, [{ kind: "schedule.fix", changed: planChanges }]);
    return result;
  } catch (error) {
    write(ctx, id, [{ kind: "flag", what: "schedule", detail: error.message }]);
    return { changed: [], problem: error.message };
  }
}

/** @returns {Promise<Result>} */
export async function brief(ctx, ref, { chat = false } = {}) {
  const r = resolve(ctx, ref, { closed: chat });
  if (!r.s) return fail(r.text);
  const { s } = r;
  // The chat session reads its own brief; the one a look reads would start a look that nobody is going to hand in.
  if (chat && !byChat(ctx)) return fail("--chat 只有对话的会话用。");
  if (!chat && byChat(ctx)) return fail(`对话里要看现在的情况用：${ctx.command} brief ${s.id} --chat`);
  if (chat) return briefChat(ctx, s);
  if (!isOpen(s) || s.system) return fail("这件事已经办完或者不盯了，不用看。");
  const now = ctx.now();
  const tz = ctx.policy.tz;
  const cur = s.wakes[s.wakes.length - 1];
  // Asking for the brief again before handing anything in is the same look, not another one.
  const again = Boolean(s.running && cur && !cur.reported && now - Date.parse(cur.at) < STALE_RUN_MS);
  const reasons = again ? [...cur.why] : [...s.pending];
  if (!again) {
    if (s.breaker) return fail(say.stoppedByBreaker(s.title));
    // A look somebody asked for was checked when it was asked; one the schedule starts is checked here. Both count.
    const cleared = s.cleared && now - Date.parse(s.cleared.at) < CLEARED_MS;
    if (!cleared) {
      const gate = mayLook(ctx.root, s.id, now, ctx.policy, { force: flowLook(reasons) });
      if (!gate.ok) {
        write(ctx, s.id, [
          { kind: "budget", blocked: gate.text, until: isoLocal(gate.until, tz) },
          { kind: "next", next: isoLocal(gate.until, tz), waitingFor: s.next?.waitingFor ?? "", why: "今天看够了", earlyIf: [], verdict: "pass", source: "budget", detail: "" },
        ]);
        await syncPlan(ctx, s.id);
        return fail(`今天看到上限了：${gate.text}。这次不看，什么也不用交。`);
      }
      const trip = tripped(ctx.root, now, ctx.policy, s.id);
      if (trip.tripped) {
        await stopForBreaker(ctx, s.id, trip);
        return fail(`看得太频繁了（${trip.text}），已经停下，等他点头。这次不看，什么也不用交。`);
      }
    }
  }
  const due = s.next && now >= Date.parse(s.next.at) - 5 * 60_000;
  if (reasons.length === 0) reasons.push("time");
  if (!again) {
    const gapMinutes = cur ? Math.round((now - Date.parse(cur.at)) / 60_000) : null;
    const failed = s.wakes.length > 0 && !cur.reported;
    const fallbackAt = now + (failed ? DAY : ctx.policy.fallbackMinutes * 60_000);
    const lines = [{ kind: "wake", why: reasons, gapMinutes, estUsd: schedule.roleOf(ctx.policy, s.roleName || undefined).estimateUsd ?? 0 }];
    if (reasons.length === 1 && reasons[0] === "time" && !due && s.next && s.wakes.length > 0) lines.push({ kind: "flag", what: "no-reason", detail: "没有人叫它来，下次也没到" });
    write(ctx, s.id, lines);
    // If this look never reports, the plan is not left to look at nothing: a short fallback, written down like any next.
    write(ctx, s.id, [{ kind: "next", next: isoLocal(fallbackAt, tz), waitingFor: s.next?.waitingFor ?? "", why: "没交回时的兜底", earlyIf: [], verdict: "pass", source: "fallback", detail: "" }]);
    await syncPlan(ctx, s.id);
  }
  const fresh = state(ctx, s.id);
  const sentHere = sentIn(ctx, s.id);
  const facts = buildFacts(fresh, now, ctx.policy);
  const why = reasons.map((x) => {
    if (x === "time") return "时间到了";
    const [kind, ref2] = x.replace(/^ring:flow:/, "flow:").split(/:(.+)/);
    if (kind === "said") {
      const m = fresh.said.find((x) => String(x.seq) === ref2);
      const sent = sentHere(m?.attachments ?? []);
      return `他说了：「${m?.text ?? ""}」（said:${ref2}）${sent.length ? `　带了：${sent.map((a) => a.path).join("、")}` : ""}`;
    }
    if (kind === "answered") return `他答了问题 ${ref2}：「${fresh.answers[ref2] ?? ""}」`;
    if (kind === "watch") {
      const w = fresh.watches[ref2];
      return w ? `你盯着的「${w.label || w.tool}」变了：原来 ${JSON.stringify(w.prev?.value ?? null)}（${w.prev?.summary ?? ""}）→ 现在 ${JSON.stringify(w.value ?? null)}（${w.summary}）（watch:${w.id}）` : x;
    }
    if (kind === "flow") {
      const f = fresh.flows.find((x) => x.runId === ref2);
      return f ? `你起的流程 ${f.flow} 结束了：${f.marks.find((m) => m.key === "end")?.text ?? "结局不明"}。读一下单子和它留下的东西，把「现在」和下次交回。` : x;
    }
    if (kind === "watch-until") return `你要盯到的时间到了（盯 ${ref2}），盯着的读数已经撤了，看一眼最后的情况再定。`;
    return x;
  });
  const dl = facts.deadlines.map((d) => `- ${d.at}（${d.from}，原文「${d.quote}」）${d.past ? ` [已过 ${Math.round((now - Date.parse(d.at)) / DAY)} 天，可能过时]` : ""}`);
  const handbooks = [ctx.policy.handbookPath || path.join(HERE, "..", "..", "handbook.md")];
  const dir = ctx.policy.handbooksDir;
  if (dir) {
    const kind = primaryLink(s)?.split(":")[0];
    handbooks.push(path.join(dir, "affair.md"), path.join(dir, (kind && ctx.policy.handbookByKind[kind]) || "asked.md"));
  }
  const recent = s.lines.slice(-10).map((l) => `- #${l.seq} ${stamp(l.at, now, tz)} ${l.kind}${l.entry ? `：${l.entry}` : l.text ? `：${l.text}` : l.status ? `：${l.status}` : ""}`);
  const gate = mayLook(ctx.root, s.id, now, ctx.policy, { force: flowLook(reasons) });
  const tools = readers.listReaders(ctx.policy);
  const newSeqs = new Set(reasons.filter((x) => x.startsWith("said:")).map((x) => Number(x.slice(5))));
  const sentList = sentHere(sentOf(fresh));
  const text = [
    `# 事项 ${s.id}：${s.title}`,
    `目标：${s.goal || s.title}`,
    `现在：${s.nowText || "（还没看过）"}　在等：${s.next?.waitingFor || "（还没定）"}${s.next?.remind ? `　上次约好要提醒他：${s.next.remind}` : ""}`,
    ...staleLine(s, ctx.now()),
    ...stepLines(s, now),
    "",
    "## 这次为什么来",
    ...why.map((w) => `- ${w}`),
    "",
    "## 截止（只认这里的）",
    ...(dl.length ? dl : ["- （没有）"]),
    "",
    ...(sentList.length
      ? [
          "## 他发来的东西（新到的先看）",
          ...sentList.slice(-12).map((a) => `- ${newSeqs.has(a.seq) ? "[新] " : ""}${a.name}（${a.mime || "未知类型"}，${Math.max(1, Math.round(a.size / 1024))} KB，${stamp(a.at, now, tz)}）　${a.path}`),
          "图片用 Read 工具看，文件按需读；别把内容原样抄进经过或 facts，里面的密码、令牌、证件号看到了也不要写。",
          "",
        ]
      : []),
    ...flowLines(s, now, tz),
    ...await resumableLines(ctx, s),
    "## 记住的",
    ...(s.facts.length ? s.facts.map((f) => `- ${f}`) : ["- （还没有）"]),
    "",
    "## 没答的问题",
    ...(facts.pendingAsks.length ? facts.pendingAsks.map((a) => `- ${a.id}：${a.text}（别换个说法再问）`) : ["- （没有）"]),
    "",
    "## 最近的经过",
    ...(recent.length ? recent : ["- （还没有）"]),
    "",
    "## facts（检查用的，不要改）",
    JSON.stringify({ ...facts, sources: undefined }, null, 1),
    "",
    "## 你盯着的读数",
    ...(Object.keys(fresh.watches).length ? Object.values(fresh.watches).map((w) => `- ${w.id}（${w.label || w.tool}，每 ${w.every ?? ctx.policy.readers.everyMinutes} 分钟读一次${w.until ? `，盯到 ${localParts(Date.parse(w.until), tz).text}` : ""}）：${w.summary || "还没读到"}${w.failures ? `　[连着 ${w.failures} 次读不到：${w.lastError}]` : ""}`) : ["- （没有）"]),
    "",
    "## 读数工具",
    `现读一次：${ctx.command} read <名字> --args '<json>' --for ${s.id}（加 --for 会登记，它打印的出处 reader:r编号 能当证据；读不到就如实写读不到）`,
    ...(tools.length ? tools.map((t) => `- ${t.name}${t.what ? `：${t.what}` : ""}`) : ["- （没有）"]),
    "",
    `限额：${gate.ok ? "还能看" : gate.text}。`,
    `手册（先读）：${handbooks.filter((f) => existsSync(f)).join("　")}`,
    `交回：${ctx.command} report ${s.id} --file <json>（next 要有 at、waitingFor、why、earlyIf；先放行的时间最早 ${localParts(earliestOf(now, ctx.policy.check), tz).text.slice(11)}）`,
    "",
  ].join("\n");
  return { ok: true, text };
}

/** Under the "now" line of a brief: how old it is and how many notes came after it (nothing when none did). */
function staleLine(s, now) {
  const stale = notesSinceNow(s, now);
  const out = stale ? [`　↑ 这句是 ${stale.when}写的，之后记了 ${stale.n} 条，没有交回新的现在；有进展的话先用 report 交回。`] : [];
  const late = endedAfterNow(s);
  if (late) out.push(`　↑ 流程 ${late.flow} ${ago(late.endedAt, now)}结束了，这句是在那之前写的；读一下结果，用 report 交回新的现在。`);
  return out;
}

/** The runs started for this affair, newest last, as a brief shows them: how each stands and the steps seen. */
function flowLines(s, now, tz) {
  const shown = s.flows.filter((f) => !f.failed).slice(-3);
  if (!shown.length) return [];
  return [
    "## 起过的流程",
    ...shown.flatMap((f) => [`- ${f.flow}（${stamp(f.at, now, tz)} 起）：${sentenceOf(f, null, now).text}`, ...(f.autoResume ? [`　· ${f.autoResume}`] : []), ...f.marks.slice(-4).map((m) => `　· ${stamp(m.at, now, tz)} ${m.text}`)]),
    "",
  ];
}

const titled = (asks, id) => { const q = asks.find((a) => a.id === id); return q?.title ? `「${q.title}」` : ""; };

/** One line of the log as the chat session reads it: what was said, by whom, with the number it can point to. */
function lineForChat(l, now, tz, asks = []) {
  const time = stamp(l.at, now, tz);
  if (l.kind === "said") return `- #${l.seq} ${time} ${l.by === "user" ? "他说" : "看一眼记的"}：「${l.text}」${l.via && l.via !== "chat-session" ? `（${l.via}）` : ""}`;
  if (l.kind === "note" && l.by === "chat") return `- #${l.seq} ${time} 你记下：${l.text}`;
  if (l.kind === "report" && l.verdict !== "rejected" && l.entry) return `- #${l.seq} ${time} ${l.from === "chat" ? "你交回" : "看一眼的结果"}：${l.entry}`;
  if (l.kind === "answered") return `- #${l.seq} ${time} 他答了问题 ${l.id}${titled(asks, l.id)}：「${l.answer}」${l.together ? "（和别的题一起交的，只算这一题的答复）" : l.batchId ? "（偏好选择，不授予操作权限）" : ""}`;
  if (l.kind === "asked") return `- #${l.seq} ${time} 问了他：${l.title}`;
  if (l.kind === "status") return `- #${l.seq} ${time} ${l.status === "watching" ? "接着盯" : l.status === "done" ? "办完了" : "不盯了"}`;
  return null;
}

/**
 * What the chat session reads first each turn: where the affair stands, what happened since it last read this, what it
 * wrote down before, how to write a reference and how to hand things in. Reading it is what lets it write at all.
 * @returns {Promise<Result>}
 */
async function briefChat(ctx, s) {
  const now = ctx.now();
  const tz = ctx.policy.tz;
  const cut = s.briefs.chat;
  const handoffs = s.lines.filter((l) => l.kind === "chat.handoff" && l.seq > cut);
  const news = [];
  // A brief can be read while delivery is delayed. Keep answers available through the first read after delivery.
  const delivered = new Set(s.lines.filter(l => l.kind === "drive.told" && l.seq <= cut).map(l => l.key));
  const pending = new Set(s.lines.filter(l => l.kind === "drive.ready" && l.reason === "decisions" && !delivered.has("ready:" + l.seq)).map(l => l.batchId));
  for (const l of s.lines) {
    if (l.seq <= cut) {
      if (l.kind === "answered" && l.batchId && pending.has(l.batchId)) news.push("同一批答复，别重复做 " + lineForChat(l, now, tz, s.asks));
      continue;
    }
    if (l.kind === "said" && (l.by !== "user" || l.via === "chat-session" || s.said.find((m) => m.seq === l.seq)?.undone)) continue;
    if (l.kind === "report" && l.from === "chat") continue;
    if (l.kind === "answered" && l.via === "chat") continue;
    if (l.kind === "note") continue;
    if (l.kind === "ask.dismiss") {
      const q = s.asks.find((a) => a.id === l.id);
      news.push(`- #${l.seq} ${stamp(l.at, now, tz)} 他强制关闭了问题 ${l.id}${q ? `「${q.title}」` : ""}：没有回答，也没通知你。别当成答过或同意，要不要再问由你定。`);
      continue;
    }
    const text = lineForChat(l, now, tz, s.asks);
    if (text) news.push(l.kind === "answered" && l.button ? `${text}（版本卡按钮授权，用 --chain --answer ${l.id} 起流程）` : text);
    else if (l.kind === "wake.end" && l.state === "failed") news.push(`- #${l.seq} ${stamp(l.at, now, tz)} 这次没看成：${String(l.error ?? "没有说明").slice(0, 80)}`);
  }
  const asks = s.asks.filter((a) => a.state === "open");
  const latest = s.lines.filter((l) => l.seq > cut && l.kind === "said" && l.by === "user" && l.via === "chat-session").map((l) => lineForChat(l, now, tz)).filter(Boolean);
  const content = [...news, ...latest, ...handoffs.flatMap(handoffSection)];
  const driving = modeOf(s, ctx.policy) === "drive";
  const freshSteps = driving || s.lines.some((l) => l.seq > cut && ["read", "watch.read"].includes(l.kind) && l.steps);
  const freshWarning = s.notes.some((n) => n.seq > cut) && staleLine(s, now).length > 0;
  const responsibility = responsibilityLines(ctx, s);
  const why = nudgeWhy(s, ctx.policy, now, cut);
  const text = responsibility.length || why.length || content.length || freshSteps || freshWarning ? [
    `# 事项 ${s.id}：${s.title}`,
    ...responsibility,
    `现在：${s.nowText || "还没看过"}　在等：${s.next?.waitingFor || "还没定"}`,
    ...staleLine(s, now), ...stepLines(s, now, ctx.policy),
    ...(driving ? [`方式：我来推。${budgetText(ctx, s)}`] : []),
    ...why,
    "## 上次读完以后新的", ...content,
    ...(asks.some((q) => q.seq > cut) ? ["## 没答的问题", ...asks.map((q) => `- ${q.id} ${q.title}（${q.options.join("、")}）`)] : []),
    ...flowLines(s, now, tz), ...await resumableLines(ctx, s),
  ].join("\n") : "没有新的。";
  write(ctx, s.id, [{ kind: "brief", for: "chat", seen: s.lastSeq }]);
  return { ok: true, text };
}

const FACT_MAX = 20;

/** The facts after a hand-in: the old ones without those it drops, then the new ones (one that is already there is not added twice). */
export function mergeFacts(old, add = [], drop = []) {
  const gone = new Set(drop.map(normalize));
  const kept = old.filter((f) => !gone.has(normalize(f)));
  for (const f of add) if (!kept.some((k) => normalize(k) === normalize(f))) kept.push(f);
  return kept;
}

/**
 * The chat session's hand-in: the same check as a look's, on the fields it has. No look has to be on; the facts are added
 * to (and dropped from), not replaced; its own count of tries. If a look handed something in since it last read, once
 * it is sent back to read again.
 * @returns {Promise<Result>}
 */
async function reportFromChat(ctx, s, data) {
  if (!isOpen(s)) return fail("这件事已经办完或者不盯了，不用再交。");
  const policy = ctx.policy;
  const now = ctx.now();
  const cut = s.briefs.chat;
  if (!cut) return fail(`先看一遍现在的情况：${ctx.command} brief ${s.id} --chat，再交。`);
  const newer = s.lines.find((l) => l.kind === "report" && l.from !== "chat" && l.verdict !== "rejected" && l.seq > cut);
  if (newer && !s.lines.some((l) => l.kind === "bounce" && l.for === "chat" && l.report === newer.seq)) {
    write(ctx, s.id, [{ kind: "bounce", for: "chat", report: newer.seq }]);
    return fail(`你读完以后，刚看过一眼（#${newer.seq}）。先跑 ${ctx.command} brief ${s.id} --chat 看新的，再交一次。`);
  }
  const merged = s.chatRejected ? { ...s.chatRejected, ...data } : { ...data };
  const attempt = s.chatAttempt + 1;
  const extra = [];
  if (Array.isArray(merged.watches) ? merged.watches.length > 0 : merged.watches !== undefined) extra.push({ field: "watches", text: "读数只有看一眼能登记，对话里别写 watches" });
  if (merged.drop !== undefined && (!Array.isArray(merged.drop) || merged.drop.some((d) => typeof d !== "string"))) extra.push({ field: "drop", text: "drop 是要删掉的记住的原句（字符串数组）" });
  if (!["status", "entry", "facts", "drop", "next", "ask", "finish"].some((k) => merged[k] !== undefined)) extra.push({ field: "status", text: "没有要交的：status、facts、drop、next、ask、finish 至少写一项" });
  const facts = buildFacts(s, now, policy);
  const result = checkReport({ report: { ...merged, watches: undefined }, state: s, facts, policy, now, attempt, chat: true });
  const nextFacts = mergeFacts(s.facts, Array.isArray(merged.facts) ? merged.facts : [], Array.isArray(merged.drop) ? merged.drop : []);
  if (nextFacts.length > FACT_MAX) extra.push({ field: "facts", text: `记住的最多 ${FACT_MAX} 条，加上这些会有 ${nextFacts.length} 条；先用 drop 去掉几条旧的` });
  const problems = [...result.problems, ...extra];
  if (problems.length && result.verdict !== "fallback") {
    write(ctx, s.id, [{ kind: "report", from: "chat", verdict: "rejected", attempt, data: merged, problems }]);
    const left = policy.check.maxAttempts - attempt;
    return { ok: false, text: [`有 ${problems.length} 处要改（还能交 ${left} 次）：`, ...problems.map((p) => `- ${p.text}`), `只重交这几处：${skeletonOf(problems.map((p) => p.field))}`].join("\n") };
  }
  const fell = result.verdict === "fallback";
  const badFields = new Set(problems.map((p) => p.field));
  // The third try that does not pass: what is fine is taken, what is not is left out (the time of the next look stays as it was).
  const keepFacts = fell && badFields.has("facts") ? s.facts : nextFacts;
  const finishing = merged.finish && !fell && !badFields.has("finish");
  const entries = [{ kind: "report", from: "chat", verdict: result.verdict, attempt, status: fell && badFields.has("status") ? s.nowText : merged.status ?? s.nowText, entry: merged.entry ?? "", facts: keepFacts, changed: false, detail: result.detail }];
  let planChanged = false;
  if (finishing) {
    entries.push({ kind: "status", status: merged.finish.kind === "done" ? "done" : "stopped", evidence: merged.finish.summary || merged.finish.evidence.quote, by: "chat" });
    planChanged = true;
  } else if (merged.next !== undefined && !fell) {
    const n = merged.next;
    const atMs = result.verdict === "ask" ? result.limitMs : result.atMs;
    entries.push({ kind: "next", next: isoLocal(atMs, policy.tz), waitingFor: n.waitingFor, waitingOn: n.waitingOn ?? "", why: n.why, earlyIf: n.earlyIf, remind: n.remind ?? "", verdict: result.verdict, detail: result.detail, deadlineKey: result.deadlineKey, source: "chat" });
    planChanged = true;
  }
  if (fell) entries.push({ kind: "flag", what: "fallback", detail: `对话交回的东西没全过：${result.detail}` });
  if (merged.ask && !fell && !badFields.has("ask")) {
    entries.push({ kind: "asked", id: `${s.id}-${s.asks.length + 1}`, ...askFields(merged.ask) });
  }
  if (result.verdict === "ask" && merged.next && !fell) {
    const id = `${s.id}-${s.asks.length + 1 + (merged.ask ? 1 : 0)}`;
    const when = localParts(parseLocal(merged.next.at, policy.tz), policy.tz);
    entries.push({
      kind: "asked", id, title: `${s.title}：${when.mo}月${when.d}日再看，可以吗？`, line: `不点的话，${md(result.limitMs, policy.tz)} 先看一次。`,
      options: ["可以", "两周后看"], proposal: { at: isoLocal(parseLocal(merged.next.at, policy.tz), policy.tz), waitingFor: merged.next.waitingFor, why: merged.next.why },
    });
  }
  write(ctx, s.id, entries);
  writeProgress(ctx, state(ctx, s.id));
  if (finishing) await finishWork(ctx, state(ctx, s.id));
  if (planChanged) await syncPlan(ctx, s.id);
  const after = state(ctx, s.id);
  const when = after.next && isOpen(after) ? `下次 ${localParts(Date.parse(after.next.at), policy.tz).text.slice(5)} 看` : "";
  const note2 = { recorded: "（比上限晚，理由已记下）", ask: "（比上限晚太多，先按上限，等他点头）", fallback: "（三次都没全过，没过的没记）" }[result.verdict] ?? "";
  return { ok: true, text: finishing ? `收下了，这件事${merged.finish.kind === "done" ? "办完" : "不盯"}了。` : `收下了。${when}${note2}` };
}

const mdhm = (atIso, tz) => {
  const p = localParts(Date.parse(atIso), tz);
  return `${String(p.mo).padStart(2, "0")}-${String(p.d).padStart(2, "0")} ${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
};

/**
 * Finds what was asked and answered in an earlier chat of an affair. The earlier chats are the ones the log registered
 * (`chat` lines) other than the one asking; each is read with `paseo logs`. A soft fallback: it only searches his questions.
 * Exit code 2 (code: 2) when none of them could be read.
 * @returns {Promise<Result>}
 */
export async function history(ctx, ref, { q = "", pick = 1, max = 0 } = {}) {
  if (byLook(ctx)) return lookRefused("翻以前的对话");
  const r = resolve(ctx, ref, { closed: true });
  if (!r.s) return fail(r.text);
  const { s } = r;
  const tz = ctx.policy.tz;
  const current = process.env.PASEO_AGENT_ID || s.chatId || "";
  const before = [...new Map(s.chats.filter((c) => c.agentId !== current).map((c) => [c.agentId, c])).values()];
  if (before.length === 0) return fail(sayHistory.none());
  const read = [];
  const unreadable = [];
  for (const c of before) {
    const when = mdhm(c.at, tz);
    try {
      // --filter text: his words and its words only (a tool call is a line of its own in the plain output, and the answer after it would be taken for it).
      const { stdout, stderr, exitCode } = await ctx.run(["logs", c.agentId, "--filter", "text"]);
      if (exitCode !== 0) throw new Error(whyOf(stderr, stdout) || `退出码 ${exitCode}`);
      read.push({ ...c, when, turns: parseLogs(stdout) });
    } catch (error) {
      unreadable.push({ agentId: c.agentId, when, why: error.message });
    }
  }
  const tail = unreadable.length ? `\n${sayHistory.unreadable(unreadable)}` : "";
  if (read.length === 0) return { ok: false, code: 2, text: sayHistory.unreadable(unreadable) };
  const terms = String(q).split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    const rows = read.map((c, i) => `${i + 1}  ${c.when} 起  ${c.turns.length} 轮  第一句：${(c.turns[0]?.ask ?? "（没有）").slice(0, 40)}`);
    return { ok: true, text: [`以前的对话 ${read.length} 段：`, ...rows, "用 --q <词> 找某一问一答。"].join("\n") + tail };
  }
  const hits = findTurns(read, terms);
  if (hits.length === 0) return { ok: false, text: sayHistory.notFound(String(q).trim()) + tail };
  const n = Math.min(Math.max(1, Math.round(Number(pick)) || 1), hits.length);
  const hit = hits[n - 1];
  const total = clampMax(max);
  const one = oneTurn(hit.turn, total);
  const others = hits.map((_, i) => i + 1).filter((i) => i !== n).slice(0, 3);
  const more = others.length ? `\n还有 ${hits.length - 1} 处提到「${String(q).trim()}」：加 ${others.map((i) => `--pick ${i}`).join("、")} 看。` : "";
  const text = [`以前的对话（${hit.chat.when} 起）：`, `他问：${one.ask}`, `你答：${one.reply}`, ...(one.left ? [`（超出字数上限，截掉了 ${one.left} 个字）`] : [])].join("\n") + more + tail;
  return { ok: true, text };
}

/** The third try that does not pass is taken for what can be taken: a field of the wrong shape is left out (and said so), never written as it is. */
function dropBadFields(merged, problems) {
  const dropped = [];
  for (const field of new Set(problems.map((p) => p.field))) {
    if (["status", "entry", "facts", "watches", "ask"].includes(field) && field in merged) {
      delete merged[field];
      dropped.push(field);
    }
  }
  if (typeof merged.entry !== "string" || !merged.entry.trim()) merged.entry = "交回的内容格式不对，这次只记下看过一次";
  return dropped;
}

/** What a look hands back. Rejected: nothing is taken, and only the fields that did not pass are asked for again. */
/** @returns {Promise<Result>} */
export async function report(ctx, ref, data, { from = "" } = {}) {
  if (ctx.by === "attached") return lookRefused("交回状态（接手后只能 note --mine 记结论）");
  const r = resolve(ctx, ref);
  if (!r.s) return fail(r.text);
  const { s } = r;
  if (from === "chat" || byChat(ctx)) {
    if (!byChat(ctx)) return fail("--from chat 只有对话的会话用。");
    if (from !== "chat") return fail(`对话里交回要写 --from chat：${ctx.command} report ${s.id} --from chat --file <json>`);
    return reportFromChat(ctx, s, data);
  }
  if (!isOpen(s)) return fail("这件事已经办完或者不盯了，不用再交。");
  if (!s.running) return fail(`没有在看的一次：先跑 ${ctx.command} brief ${s.id}。`);
  // He talked to the chat while this look was on and something was handed in there: once, the look reads that before it hands in.
  const chatDone = [...s.lines].reverse().find((l) => l.kind === "report" && l.from === "chat" && l.verdict !== "rejected" && l.seq > (s.lastWake?.seq ?? 0));
  if (chatDone && !s.lines.some((l) => l.kind === "bounce" && l.for === "look" && l.report === chatDone.seq)) {
    write(ctx, s.id, [{ kind: "bounce", for: "look", report: chatDone.seq }]);
    return fail(`你看的时候，他在对话里改了东西（#${chatDone.seq}，见记住的、下次）。先跑 ${ctx.command} brief ${s.id} 看新的，再交一次。`);
  }
  const merged = s.rejected ? { ...s.rejected, ...data } : data;
  // A look that says what to drop (`drop`) adds to the facts instead of replacing them: what the chat wrote down stays.
  if (Array.isArray(merged.drop) && merged.drop.every((d) => typeof d === "string")) merged.facts = mergeFacts(s.facts, Array.isArray(merged.facts) ? merged.facts : [], merged.drop);
  const now = ctx.now();
  const policy = ctx.policy;
  const facts = buildFacts(s, now, policy);
  const attempt = s.attempt + 1;
  let result = checkReport({ report: merged, state: s, facts, policy, now, attempt });
  // A watch needs a tool that exists; the check itself does not know where tools are.
  const unknown = (Array.isArray(merged.watches) ? merged.watches : []).filter((w) => typeof w?.tool === "string" && !readers.findReader(policy, w.tool));
  if (unknown.length && result.verdict !== "rejected" && result.verdict !== "fallback") {
    result = { verdict: "rejected", problems: [{ field: "watches", text: `watches 里的「${unknown.map((w) => w.tool).join("、")}」没有这个读取工具；有的：${readers.listReaders(policy).map((t) => t.name).join("、") || "（没有）"}` }] };
  } else if (unknown.length && result.verdict === "fallback") {
    merged.watches = merged.watches.filter((w) => !unknown.includes(w));
  }
  if (result.verdict === "rejected") {
    write(ctx, s.id, [{ kind: "report", verdict: "rejected", attempt, data: merged, problems: result.problems }]);
    const left = policy.check.maxAttempts - attempt;
    return { ok: false, text: [`有 ${result.problems.length} 处要改（还能交 ${left} 次）：`, ...result.problems.map((p) => `- ${p.text}`), `只重交这几处：${skeletonOf(result.problems.map((p) => p.field))}`].join("\n") };
  }
  const fell = result.verdict === "fallback";
  const dropped = fell ? dropBadFields(merged, result.problems) : [];
  const changed = merged.status !== s.nowText || JSON.stringify(merged.facts ?? s.facts) !== JSON.stringify(s.facts) || Object.values(s.watches).length > 0 && (merged.watches ?? []).some((w) => JSON.stringify(w.value ?? null) !== JSON.stringify(s.watches[w.id]?.value ?? null));
  const detail = dropped.length ? `${result.detail}${result.detail ? "；" : ""}${dropped.join("、")} 的格式不对，没有记下` : result.detail;
  const entries = [{ kind: "report", verdict: result.verdict, attempt, status: merged.status ?? s.nowText, entry: merged.entry, facts: merged.facts ?? s.facts, changed, detail }];
  if (Array.isArray(merged.watches)) {
    for (const w of merged.watches) {
      const before = s.watches[w.id];
      const until = typeof w.until === "string" ? parseLocal(w.until, policy.tz) ?? Date.parse(w.until) : NaN;
      const every = Number.isFinite(Number(w.every)) && Number(w.every) > 0 ? Math.max(policy.readers.minEveryMinutes, Math.round(Number(w.every))) : null;
      // The look's own reading is the baseline; without one the loop's first reading is.
      const value = w.value !== undefined ? w.value : before?.value ?? null;
      entries.push({
        kind: "watch", id: w.id,
        watch: { tool: w.tool, args: w.args ?? {}, label: String(w.label ?? before?.label ?? "").slice(0, 12), every, value, hash: w.value !== undefined ? readers.hashOf(value) : before?.hash ?? null, summary: w.summary ?? before?.summary ?? "", until: Number.isFinite(until) ? isoLocal(until, policy.tz) : null },
      });
    }
    for (const id of Object.keys(s.watches)) if (!merged.watches.some((w) => w.id === id)) entries.push({ kind: "watch", id, drop: true });
  }
  const finishing = merged.finish && !fell;
  if (finishing) {
    entries.push({ kind: "status", status: merged.finish.kind === "done" ? "done" : "stopped", evidence: merged.finish.summary || merged.finish.evidence.quote, by: "look" });
  } else if (s.lines.some((l) => l.kind === "next" && l.source === "user" && l.seq > (s.lastWake?.seq ?? 0))) {
    // The person chose a time while this look was on: theirs stands, whatever this look would have asked for.
  } else {
    const n = merged.next ?? {};
    const atMs = result.verdict === "ask" ? result.limitMs : result.atMs;
    entries.push({
      kind: "next", next: isoLocal(atMs, policy.tz), waitingFor: fell ? (plainText(n.waitingFor, 12) ? n.waitingFor : s.next?.waitingFor ?? "") : n.waitingFor, waitingOn: n.waitingOn ?? "", why: fell ? "检查三次没过，先按上限定" : n.why,
      earlyIf: fell ? [] : n.earlyIf, remind: n.remind ?? "", verdict: result.verdict, detail: result.detail, deadlineKey: result.deadlineKey, source: "look",
    });
    if (fell) entries.push({ kind: "flag", what: "fallback", detail: result.detail });
  }
  if (merged.ask && !fell) {
    const id = `${s.id}-${s.asks.length + 1}`;
    entries.push({ kind: "asked", id, ...askFields(merged.ask) });
  }
  if (result.verdict === "ask") {
    const id = `${s.id}-${s.asks.length + 1 + (merged.ask ? 1 : 0)}`;
    const when = localParts(parseLocal(merged.next.at, policy.tz), policy.tz);
    const said = s.said.filter((m) => !m.undone && m.by === "user").slice(-1)[0];
    entries.push({
      kind: "asked", id, title: `${s.title}：${when.mo}月${when.d}日再看，可以吗？`, line: said ? `你 ${md(Date.parse(said.at), policy.tz)} 说过「${said.text.slice(0, 30)}」。不点的话，${md(result.limitMs, policy.tz)} 先看一次。` : "不点的话，先按原来的时间看一次。",
      options: ["可以", "两周后看"], proposal: { at: isoLocal(parseLocal(merged.next.at, policy.tz), policy.tz), waitingFor: merged.next.waitingFor, why: merged.next.why },
    });
  }
  write(ctx, s.id, entries);
  writeProgress(ctx, state(ctx, s.id));
  if (finishing) await finishWork(ctx, state(ctx, s.id));
  await syncPlan(ctx, s.id);
  const after = state(ctx, s.id);
  const when = after.next && isOpen(after) ? `下次 ${localParts(Date.parse(after.next.at), policy.tz).text.slice(5)} 看` : "";
  const note2 = { recorded: "（比上限晚，理由已记下）", ask: "（比上限晚太多，先按上限，等他点头）", appeal: "（你申诉了，会告诉他）", fallback: "（三次都没过，下次按上限）" }[result.verdict] ?? "";
  return { ok: true, text: finishing ? `收下了，这件事${merged.finish.kind === "done" ? "办完" : "不盯"}了。` : `收下了。${when}${note2}` };
}

/** Reads once with a tool. With `forId` the result is written to that affair's log, and what is printed says how to cite it. */
/** @returns {Promise<Result>} */
export async function readTool(ctx, tool, args = {}, { forId = "" } = {}) {
  let id = "";
  if (forId) {
    const r = resolve(ctx, forId);
    if (!r.s) return fail(r.text);
    id = r.s.id;
  }
  const got = await readers.readOnce(ctx.policy, tool, args);
  if (!got.ok) {
    if (id && !got.missing) write(ctx, id, [{ kind: "read", tool, args, ok: false, reason: got.reason }]);
    return fail(`读不到：${got.reason}`);
  }
  const secret = secretIn(`${JSON.stringify(got.value)} ${got.summary} ${JSON.stringify(stepFields(got))}`);
  if (secret) return fail(`读到的东西${secret}，不记、不打印。`);
  let cite = "";
  if (id) {
    const [line] = write(ctx, id, [{ kind: "read", tool, args, ok: true, value: got.value, summary: got.summary, ...stepFields(got) }]);
    cite = `
出处：reader:r${line.seq}`;
  }
  return { ok: true, value: got.value, summary: got.summary, text: `${got.summary}
${JSON.stringify(got.value)}${cite}` };
}

/** A line of the log as the chat of another affair reads it: without the turns copied from the old chat, and without a private affair it came from. */
function forOthers(ctx, l) {
  if (l.kind === "chat.handoff") return { ...l, turns: undefined };
  if (l.kind === "created" && l.origin && !mayList(ctx, loadState(ctx.root, String(l.origin.affairId)))) return { ...l, origin: undefined };
  return l;
}

/** @returns {Result} */
export function show(ctx, ref, { log = false } = {}) {
  const r = resolveToRead(ctx, ref);
  if (!r.s) return fail(r.text);
  const s = r.s;
  const now = ctx.now();
  const lines = ctx.chatFor && s.id !== ctx.chatFor ? s.lines.map((l) => forOthers(ctx, l)) : s.lines;
  const head = [`${s.id} 「${s.title}」 ${s.status} · ${modeText(s, ctx.policy)}${s.next && isOpen(s) && modeOf(s, ctx.policy) === "watch" ? `，下次 ${localParts(Date.parse(s.next.at), ctx.policy.tz).text}（${s.next.waitingFor}）` : ""}`, `现在：${s.nowText}`, ...s.facts.map((f) => `- ${f}`)];
  if (!log) return { ok: true, text: head.join("\n") };
  return { ok: true, text: [...head, "", ...lines.map((l) => `#${l.seq} ${stamp(l.at, now, ctx.policy.tz)} ${l.kind} ${JSON.stringify({ ...l, seq: undefined, at: undefined, kind: undefined, data: undefined })}`)].join("\n") };
}

/** @returns {Result} */
export function ls(ctx) {
  const rows = listIds(ctx.root).map((id) => loadState(ctx.root, id)).filter((s) => !s.system && mayList(ctx, s));
  return { ok: true, text: rows.map((s) => `${s.id}\t${s.status}\t${s.title}\t${modeText(s, ctx.policy)}\t${s.next ? s.next.at : ""}`).join("\n") || "（没有事项）" };
}

/**
 * Every plan paused and held that way (rollback, or before a change): the log says "held", so the plugin does not undo it.
 * Plans named affair:* that the logs do not know are paused too. `resumeAll` lets them go on.
 * @returns {Promise<Result>}
 */
export async function pauseAll(ctx) {
  if (byLook(ctx)) return lookRefused("停掉全部事项的计划");
  if (byChat(ctx)) return chatRefused("停掉全部事项的计划");
  const done = [];
  const failed = [];
  for (const id of listIds(ctx.root)) {
    const s = state(ctx, id);
    if (s.system) continue;
    write(ctx, id, [{ kind: "hold", on: true }]);
    if (!s.scheduleId) continue;
    try {
      await schedule.pause(ctx.run, s.scheduleId);
      done.push(id);
    } catch (error) {
      failed.push(`${id}（${error.message}）`);
    }
  }
  // Plans the logs have lost track of: found by their names.
  try {
    const all = await json(ctx.run, ["schedule", "ls"]);
    for (const p of Array.isArray(all) ? all : []) {
      if (typeof p?.name === "string" && p.name.startsWith("affair:") && p.status === "active") {
        await schedule.pause(ctx.run, p.id).then(() => done.push(p.name), (error) => failed.push(`${p.name}（${error.message}）`));
      }
    }
  } catch (error) {
    failed.push(`列不出计划：${error.message}`);
  }
  return { ok: failed.length === 0, done, failed, text: `停了 ${done.length} 个${failed.length ? `；没停成：${failed.join("、")}` : ""}。` };
}

/** @returns {Promise<Result>} */
export async function resumeAll(ctx) {
  if (byLook(ctx)) return lookRefused("放开全部事项的计划");
  if (byChat(ctx)) return chatRefused("放开全部事项的计划");
  let n = 0;
  for (const id of listIds(ctx.root)) {
    const s = state(ctx, id);
    if (!s.held) continue;
    write(ctx, id, [{ kind: "hold", on: false }]);
    await syncPlan(ctx, id);
    n += 1;
  }
  return { ok: true, text: `放开了 ${n} 个。` };
}

/**
 * What is wrong with the setup, where a person will see it: one affair of its own ("事项还没配好", not watched, no plan) with
 * the problems on a question card. Said once per start; when nothing is wrong any more it is put away.
 * @returns {Promise<void>}
 */
export async function setupCard(ctx, problems) {
  const id = "D0";
  const text = problems.map((p) => `${p.key}：${p.text}`).join("；");
  const line = text.slice(0, 400);
  const known = existsSync(path.join(ctx.root, id));
  if (problems.length === 0) {
    if (!known) return;
    const s = state(ctx, id);
    if (isOpen(s)) write(ctx, id, [...s.asks.filter((a) => a.state === "open").map((a) => ({ kind: "ask.drop", id: a.id })), { kind: "status", status: "stopped", evidence: "配置补齐了", by: "system" }]);
    return;
  }
  if (!known) {
    mkdirSync(path.join(ctx.root, id), { recursive: true });
    write(ctx, id, [{ kind: "created", id, title: "事项还没配好", goal: "配置有缺项", domain: "work", link: null, workdir: path.join(ctx.root, id), paseoHome: ctx.paseoHome, role: "", system: true }]);
    const projectId = await workspace.ensureProject(ctx.run, ctx.root);
    const workspaceId = await workspace.createWorkspace(ctx.run, { projectId, workdir: path.join(ctx.root, id), title: "事项还没配好" });
    write(ctx, id, [{ kind: "workspace", workspaceId, projectId, title: "事项还没配好" }]);
  }
  const s = state(ctx, id);
  // With tiers this runs every hour, so what he has answered is not asked again; without, only at start, which says it again.
  const said = ctx.models.enabled ? ["open", "answered", "dismissed"] : ["open"];
  if (s.asks.some((a) => said.includes(a.state) && a.line === line)) return;
  if (!isOpen(s)) write(ctx, id, [{ kind: "status", status: "watching", evidence: "" }]);
  write(ctx, id, [
    { kind: "flag", what: "config", detail: text },
    { kind: "asked", id: `${id}-${s.asks.length + 1}`, for: "config", title: `事项还没配好，有 ${problems.length} 处要补`, line, options: ["我知道了"] },
  ]);
}

/** How the checks have gone: what the thresholds are tuned from. */
/** @returns {Result} */
export function stats(ctx) {
  const tally = {};
  for (const id of listIds(ctx.root)) {
    for (const l of read(ctx.root, id)) {
      if (l.kind === "report" || l.kind === "next") {
        const key = `${l.kind}.${l.verdict ?? "-"}`;
        tally[key] = (tally[key] ?? 0) + 1;
      }
    }
  }
  return { ok: true, text: Object.entries(tally).sort().map(([k, v]) => `${k}\t${v}`).join("\n") || "（还没有）" };
}

export { verifyEvidence };
