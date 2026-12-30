import { writeFileSync } from "node:fs";
import type { PaseoAgentListOptions } from "@getpaseo/client";
import path from "node:path";
import { resolvedChatCreateOptions, chatPrompt, noticeFor, renewAsked, renewHint, rotationReason } from "./lib/chat.mjs";
import { affairDir, isOpen } from "./lib/log.mjs";
import * as ops from "./lib/ops.mjs";
import { handoffTurns } from "./lib/history.mjs";
import { flowFinishedMessage, flowMessageId, orchCommand, orchLogDir } from "./lib/flows.mjs";
import { ASK_KIND, ASK_VERSION, LINE_KIND, LINE_VERSION, type Segment } from "../shared/card";
import { modeOf } from "./lib/mode.mjs";
import { localParts } from "./lib/time.mjs";
import { costIncrement } from "./lib/drive.mjs";

// The chat of an affair is a real session of the model (made in the affair's workspace, here). This file keeps it:
// makes it when there is none (or replaces one that has failed, or is too long and cold), listens to it so that what he
// types is put in the log as his, and draws into it what the model cannot see -- what the looks found, the question
// waiting for him. What is drawn into a session is lost when the daemon restarts; the next scan draws it again.

type Ctx = ReturnType<typeof ops.makeCtx>;

export interface Row {
  key: string;
  text: string;
  /** Said by the person. */
  own: boolean;
  tone: string;
  detail: string;
  parts?: Segment[];
  /** The question this line is the answer to. */
  ask?: string;
}
export interface OpenAsk {
  id: string;
  title: string;
  line: string;
  options: string[];
}
export interface View {
  rows: Row[];
  asks: OpenAsk[];
}

type Unsubscribe = (() => void) & { ready?: Promise<unknown> };
export interface ChatAgent {
  id: string;
  workspaceId?: string;
  createdAt?: string;
  status: string;
  archivedAt?: string | null;
  labels?: Record<string, string>;
  parentAgentId?: string | null;
  internal?: boolean;
  providerUnavailable?: boolean;
  lastUsage?: { contextWindowUsedTokens?: number; totalCostUsd?: number; hasUnknownModelCost?: boolean };
}
interface ChatDirectory {
  entries: Array<{ agent: ChatAgent }>;
  pageInfo?: { nextCursor?: string | null };
  subscription?: {
    subscribe(observer: { snapshot(value: ChatDirectory): void; update(message: any): void; error(error: unknown): void }): () => void;
    release(): Promise<void>;
  };
}
export interface ChatHandle {
  send(text: string, options: { messageId: string; activeTurnBehavior: "steer" }): Promise<void>;
  refresh(): Promise<{ agent: { status: string; lastUsage?: { contextWindowUsedTokens?: number; totalCostUsd?: number; hasUnknownModelCost?: boolean }; pendingPermissions?: unknown[]; createdAt?: string; archivedAt?: string | null; updatedAt?: string | null; lastUserMessageAt?: string | null } } | null>;
  archive(): Promise<unknown>;
  timeline: {
    append(item: Record<string, unknown>): Promise<unknown>;
    subscribe(handler: (event: any) => void): Unsubscribe;
    refetch(options?: Record<string, unknown>): Promise<{ entries?: Array<{ item: any; timestamp?: string }>; hasOlder?: boolean; startCursor?: unknown }>;
  };
}
export interface ChatPaseo {
  agents: {
    ref(id: string): ChatHandle;
    list(options: PaseoAgentListOptions): Promise<ChatDirectory>;
  };
  workspaces: { ref(id: string): { agents: { create(options: Record<string, unknown>): Promise<{ id: string }> } } };
}

export interface ChatDeps {
  ctx: Ctx;
  paseo: ChatPaseo;
  state(id: string): any;
  write(id: string, entries: Array<Record<string, unknown>>): void;
  view(id: string): View | null;
  log(message: string): void;
  changed(id: string): void;
}

interface Drawn {
  chatId: string;
  rows: Map<string, string>;
  /** Questions drawn and not yet closed. */
  asks: Set<string>;
  started: boolean;
}

const askId = (qid: string) => `ask-${qid}`;
const sessionBusy = (seen: { status: string; pendingPermissions?: unknown[] } | undefined) =>
  ["running", "initializing"].includes(seen?.status ?? "") || Boolean(seen?.pendingPermissions?.length);

/** An older chat is looked at for coming back to life this often (per affair), and only while it is this recent. */
const REVIVED_EVERY_MS = 5 * 60_000;
const REVIVED_WITHIN_MS = 3 * 86_400_000;
const REVIVED_AT_MOST = 3;

export function createChats(deps: ChatDeps) {
  const { ctx, paseo, log } = deps;
  const checked = new Set<string>();
  const drawn = new Map<string, Drawn>();
  const watching = new Map<string, { chatId: string; stop: () => void; ready: Promise<boolean> }>();
  const notices = new Map<string, string>();
  /** The "this chat is long and cold" line waiting to be drawn (affair -> text). */
  const hints = new Map<string, string>();
  /** Chats that were replaced and could not be put away yet (old chat id -> its affair): tried again on the next scan. */
  const toPutAway = new Map<string, string>();
  const revivedAt = new Map<string, number>();
  const directory = new Map<string, ChatAgent>();
  const owners = new Map<string, string>();
  const heard = new Set<string>();
  const snapshotUsage = new Set<string>();
  let listing: Promise<ChatDirectory> | null = null;
  let stopped = false;

  function changed(workspaceId?: string) {
    for (const [id, ws] of owners) if (!workspaceId || ws === workspaceId) deps.changed(id);
  }

  async function observe(id: string, s: any) {
    if (!isOpen(s)) {
      owners.delete(id);
      if (!owners.size && listing) {
        await (await listing).subscription?.release();
        listing = null;
        directory.clear();
      }
      return;
    }
    owners.set(id, s.workspaceId);
    if (!listing) {
      // The SDK streams the agent directory globally; workspaceId is checked locally before anything is read or adopted.
      listing = paseo.agents.list({ subscribe: {}, sort: [{ key: "created_at", direction: "desc" }], page: { limit: 200 } });
      try {
        const result = await listing;
        if (!result.subscription) throw new Error("Paseo did not subscribe to the agent directory");
        let first = true;
        result.subscription.subscribe({
          snapshot: (value) => {
            directory.clear();
            for (const { agent } of value.entries) directory.set(agent.id, agent);
            if (!first) changed();
            first = false;
          },
          update: (message) => {
            if (message.type !== "agent_update") return;
            const update = message.payload;
            if (update.kind === "upsert") {
              directory.set(update.agent.id, update.agent);
              // Pi finishes before its final stats request resolves. The existing directory subscription delivers
              // that later lastUsage snapshot, so the final increment is not left until another turn.
              if (snapshotUsage.has(update.agent.id) && update.agent.lastUsage) {
                for (const [id, w] of watching) if (w.chatId === update.agent.id) recordUsage(id, w.chatId, update.agent.lastUsage, true);
              }
              changed(update.agent.workspaceId);
            } else directory.delete(update.agentId);
          },
          error: (error) => log(`following new chats failed: ${(error as Error).message}`),
        });
      } catch (error) {
        listing = null;
        throw error;
      }
    }
    await listing;
  }

  async function adopt(id: string): Promise<boolean> {
    const s = deps.state(id);
    if (!isOpen(s) || !s.chatId) return false;
    const current = directory.get(s.chatId) ?? (await paseo.agents.ref(s.chatId).refresh())?.agent;
    if (current && !current.archivedAt && current.status !== "error") return false;
    const created = Date.parse(current?.createdAt ?? s.chats.at(-1).at);
    if (!Number.isFinite(created)) return false;
    // A return to an older chat must not make an unchosen tab from before that return look new again.
    const since = Math.max(created, Date.parse(s.chats.at(-1).at));
    const candidate = [...directory.values()].filter((a) =>
      a.workspaceId === s.workspaceId && !s.chats.some((c: any) => c.agentId === a.id) &&
      ["initializing", "idle", "running", "closed"].includes(a.status) && !a.archivedAt && !a.internal && !a.providerUnavailable &&
      !a.parentAgentId && !Object.keys(a.labels ?? {}).some((key) => key.startsWith("affairs.") || key.startsWith("orch-") || key === "paseo.parent-agent-id" || key === "paseo.schedule-id") &&
      Date.parse(a.createdAt ?? "") > since
    ).sort((a, b) => Date.parse(b.createdAt!) - Date.parse(a.createdAt!))[0];
    if (!candidate) return false;
    deps.write(id, [{ kind: "chat", agentId: candidate.id, why: "adopted" }]);
    checked.add(candidate.id);
    await instruct(id);
    return true;
  }

  async function instruct(id: string) {
    const s = deps.state(id);
    if (!isOpen(s) || s.chats.at(-1)?.why !== "adopted" || s.lines.some((l: any) => l.kind === "chat.prompt" && l.agentId === s.chatId)) return;
    // Hear the words already there before the injected instruction can ask the chat to read its brief.
    await listen(id);
    const handle = paseo.agents.ref(s.chatId);
    // Creation announces an idle session before its initial prompt starts. Wait for his first words so our send cannot replace them.
    if (!heard.has(s.chatId)) return;
    const promptFile = path.resolve(affairDir(ctx.root, id), "chat-prompt.md");
    writeFileSync(promptFile, chatPrompt(ctx, s), "utf8");
    await handle.send(`这是事项 ${s.id}「${s.title}」的对话。先读 ${promptFile.replaceAll("\\", "/")}，照里面做（它说每次先跑 brief --chat），再回答我刚才说的。`, { messageId: `affair-chat:adopted:${s.chatId}`, activeTurnBehavior: "steer" });
    deps.write(id, [{ kind: "chat.prompt", agentId: s.chatId }]);
    await putAway(id, s.chats.at(-2).agentId);
  }

  /** Archiving a session that is in the middle of a turn cuts the turn short, so a busy one is left alone and tried again later. */
  const busy = async (chatId: string): Promise<boolean> => {
    try {
      const seen = (await paseo.agents.ref(chatId).refresh())?.agent;
      return sessionBusy(seen);
    } catch {
      return false; // not there to ask: nothing is running in it
    }
  };

  /** Puts a replaced chat away; whatever stops it (busy, or Paseo refusing) leaves it on the list for the next scan. */
  async function putAway(id: string, old: string): Promise<void> {
    try {
      const seen = (await paseo.agents.ref(old).refresh())?.agent;
      if (seen?.archivedAt) { toPutAway.delete(old);return; }
      if (sessionBusy(seen)) {
        toPutAway.set(old, id);
        return;
      }
      await paseo.agents.ref(old).archive();
      toPutAway.delete(old);
    } catch (error) {
      toPutAway.set(old, id);
      log(`${id}: putting the old chat away failed, will try again: ${(error as Error).message}`);
    }
  }

  /** Makes a chat for the affair and puts the old one (if any) away. */
  async function replace(id: string, why: string, old: string | null): Promise<void> {
    const s = deps.state(id);
    let handoff: Record<string, unknown> | null = null;
    if (old && why.startsWith("rotate")) {
      try {
        const timeline = paseo.agents.ref(old).timeline;
        let page = await timeline.refetch({ direction: "tail", limit: 100 });
        let entries = page.entries ?? [];
        while (handoffTurns(entries).length < 3 && page.hasOlder && page.startCursor) {
          page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 100 });
          entries = [...(page.entries ?? []), ...entries];
        }
        handoff = { kind: "chat.handoff", agentId: old, turns: handoffTurns(entries) };
      } catch (error) {
        handoff = { kind: "chat.handoff", agentId: old, error: (error as Error).message };
      }
    }
    const ws = paseo.workspaces.ref(s.workspaceId);
    const made = await ws.agents.create(await resolvedChatCreateOptions(ctx, s));
    deps.write(id, [...(handoff ? [handoff] : []), { kind: "chat", agentId: made.id, why }]);
    checked.add(made.id);
    const text = noticeFor(why, s.title);
    if (text) notices.set(id, text);
    if (old) await putAway(id, old);
  }

  /**
   * An older chat of the affair that is no longer put away and has been spoken to since it was replaced is the one he is using
   * (he went back to its tab, or a session it started called it): it becomes the chat again, and the empty one made in its place
   * is put away by the usual rule. Any message to an archived session takes it out of the archive, so that and a time after the
   * replacement is all there is to go by. Looked at every few minutes, not every scan.
   */
  async function recognizeRevived(id: string): Promise<boolean> {
    const s = deps.state(id);
    const now = ctx.now();
    if (!isOpen(s) || !s.chatId || now - (revivedAt.get(id) ?? 0) < REVIVED_EVERY_MS) return false;
    revivedAt.set(id, now);
    // Each older chat with the moment it was left: the line of the chat that came after its last turn as the chat.
    const left = new Map<string, string>();
    s.chats.forEach((c: { agentId: string }, i: number) => {
      const next = s.chats[i + 1];
      if (next && next.agentId !== c.agentId) left.set(c.agentId, next.at);
      else if (next) left.delete(c.agentId);
    });
    left.delete(s.chatId);
    const candidates = [...left].filter(([agent, at]) => !toPutAway.has(agent) && now - Date.parse(at) < REVIVED_WITHIN_MS).reverse().slice(0, REVIVED_AT_MOST);
    for (const [agent, at] of candidates) {
      let seen;
      try {
        seen = (await paseo.agents.ref(agent).refresh())?.agent;
      } catch {
        continue;
      }
      if (!seen || seen.archivedAt || seen.status === "error") continue;
      const touched = Math.max(Date.parse(seen.updatedAt ?? "") || 0, Date.parse(seen.lastUserMessageAt ?? "") || 0);
      if (touched <= Date.parse(at)) continue;
      const empty = s.chatId;
      deps.write(id, [{ kind: "chat", agentId: agent, why: "revived" }]);
      checked.add(agent);
      // The one made in its place stays if anything was said in it.
      if (!deps.state(id).lines.some((l: { kind: string; agentId?: string }) => l.kind === "chat.turn" && l.agentId === empty)) await putAway(id, empty);
      return true;
    }
    return false;
  }

  /** The chat exists, and is the right one: made, remade after a restart left it closed, replaced when long and cold. */
  async function ensure(id: string): Promise<void> {
    let s = deps.state(id);
    if (!s.id || !s.workspaceId) return;
    await observe(id, s);
    await instruct(id);
    if (!s.chatId) {
      await replace(id, s.conversationId ? "migrate" : "first", s.conversationId);
      return;
    }
    for (const [old, owner] of [...toPutAway]) if (owner === id) await putAway(id, old);
    if (await adopt(id)) return;
    if (!checked.has(s.chatId)) {
      checked.add(s.chatId);
      const seen = (await paseo.agents.ref(s.chatId).refresh())?.agent;
      const status = seen?.status;
      // A chat is a real session: after a restart it is only "closed", and the next thing he types wakes it where it was (checked
      // by hand). Only one that has failed is replaced.
      if (!seen || seen.archivedAt || status === "error") {
        await replace(id, "failed", s.chatId);
        return;
      }
    }
    if (await recognizeRevived(id)) return;
    s = deps.state(id);
    // He asked for a new one: made once the turn that asked is over.
    if (renewAsked(s)) {
      if (!(await busy(s.chatId))) await replace(id, "rotate:asked", s.chatId);
      return;
    }
    let flowRunning = false;
    for (const f of s.flows.filter((f: { failed: string }) => !f.failed)) {
      if ((await ops.flowStateOf(ctx, f, orchCommand(ctx.policy, ops.BIN), orchLogDir(ctx.policy))).state === "going") { flowRunning = true; break; }
    }
    const reason = isOpen(s) ? rotationReason({ ...s, flowRunning }, ctx.now(), ctx.policy) : "";
    // Not while the chat is in the middle of a turn: it may be working on what he just asked, and the new one would not know. The next scan asks again.
    if (reason && !(await busy(s.chatId))) {
      await replace(id, reason, s.chatId);
      return;
    }
    const hint = isOpen(s) ? renewHint({ ...s, flowRunning }, ctx.now(), ctx.policy) : "";
    if (hint && !s.lines.some((l: any) => l.kind === "chat.hint" && l.agentId === s.chatId)) {
      deps.write(id, [{ kind: "chat.hint", agentId: s.chatId, tokens: s.chatTurn.tokens }]);
      hints.set(id, hint);
    }
  }

  const asText = (value: unknown) => (typeof value === "string" ? value : "");

  function recordUsage(id: string, chatId: string, usage: any, onlyChanged = false) {
    // Totals survive a plugin restart in the log; a total that went down counts whole as before.
    const before = deps.state(id).lines.findLast((l: any) => l.kind === "chat.turn" && l.agentId === chatId && Number.isFinite(l.usdTotal));
    const entry = { kind: "chat.turn", agentId: chatId, tokens: Number(usage?.contextWindowUsedTokens) || 0, ...costIncrement(usage, before?.usdTotal) };
    const last = deps.state(id).lines.findLast((l: any) => l.kind === "chat.turn" && l.agentId === chatId);
    if (onlyChanged && last && last.tokens === entry.tokens && last.usdTotal === entry.usdTotal && last.unknown === entry.unknown) return;
    deps.write(id, [entry]);
    deps.changed(id);
  }

  async function refreshUsage(id: string, chatId: string) {
    const last = deps.state(id).lines.findLast((l: any) => l.kind === "chat.turn" && l.agentId === chatId);
    let usage;
    try {
      usage = (await paseo.agents.ref(chatId).refresh())?.agent.lastUsage;
    } catch (error) {
      log(`${id}: reading chat usage failed: ${(error as Error).message}`);
    }
    // A newer directory snapshot may have arrived while this request was in flight.
    if (deps.state(id).lines.findLast((l: any) => l.kind === "chat.turn" && l.agentId === chatId)?.seq === last?.seq) recordUsage(id, chatId, usage);
  }

  /** What he typed (or what another session sent into the chat) is put in the log; a turn that ended says how long the chat has become. */
  function onEvent(id: string, chatId: string, event: any) {
    const e = event?.event;
    if (!e) return;
    try {
      if (e.type === "timeline") void hearItem(id, chatId, e.item, asText(event.timestamp ?? e.timestamp)).then(() => {
        if (e.item?.type === "user_message") deps.changed(id);
      });
      else if (e.type === "turn_started") snapshotUsage.delete(chatId);
      else if (e.type === "turn_completed") {
        if (e.usage) {
          snapshotUsage.delete(chatId);
          recordUsage(id, chatId, e.usage);
        }
        // Pi keeps usage in the agent snapshot; usage_updated is not part of the wire stream schema.
        else {
          snapshotUsage.add(chatId);
          void refreshUsage(id, chatId).catch((error) => log(`${id}: chat event failed: ${(error as Error).message}`));
        }
      }
    } catch (error) {
      log(`${id}: chat event failed: ${(error as Error).message}`);
    }
  }

  async function hearItem(id: string, chatId: string, item: any, at = "", strict = false) {
    if (!item) return;
    if (item.type === "user_message") {
      if (["affair-flow:", "affair-chat:"].some((prefix) => asText(item.messageId ?? item.clientMessageId).startsWith(prefix))) return;
      const text = asText(item.text).trim();
      if (text) heard.add(chatId);
      if (text) {
        const result = await ops.hear(ctx, id, text, { messageId: asText(item.messageId) || asText(item.clientMessageId), at }).catch((error: unknown) => {
          if (strict) throw error;
          log(`${id}: could not note what he typed: ${(error as Error).message}`);
        });
        if (strict && !result?.ok) throw new Error("could not record a user message");
      }
    } else if (item.type === "tool_call" && (item.name === "agent_message" || item.agentMessage)) {
      // Sent into the chat by another session: put down, but not as his word.
      const text = asText(item.agentMessage?.text ?? item.detail?.text).trim();
      const key = asText(item.callId);
      if (text) void ops.hear(ctx, id, text, { messageId: key ? `call:${key}` : "", at, fromAgent: true }).catch((error: unknown) => log(`${id}: could not note a message sent in: ${(error as Error).message}`));
    }
  }

  /** Listens to the affair's chat; what was typed while nobody listened (the plugin was restarted) is read from the end of it. */
  async function listen(id: string): Promise<boolean> {
    const s = deps.state(id);
    const chatId: string | null = s.chatId;
    const now = watching.get(id);
    if (now && now.chatId === chatId) return now.ready;
    now?.stop();
    watching.delete(id);
    if (!chatId || stopped) return false;
    const handle = paseo.agents.ref(chatId);
    const sub = handle.timeline.subscribe((event) => onEvent(id, chatId, event));
    const ready = (async () => {
      await sub.ready;
      const tail = await handle.timeline.refetch({ limit: 40 });
      for (const entry of tail.entries ?? []) await hearItem(id, chatId, entry.item, asText((entry as { timestamp?: unknown }).timestamp));
      return true;
    })().catch((error) => {
      if (watching.get(id)?.ready === ready) {
        sub();
        watching.delete(id);
      }
      log(`${id}: listening to the chat failed: ${(error as Error).message}`);
      return false;
    });
    watching.set(id, { chatId, stop: () => sub(), ready });
    return ready;
  }

  /** Catch up on his words after a restart before the plugin spends a saved authorization. */
  async function recordRecentWords(id: string, since: string): Promise<boolean> {
    const chatId: string | null = deps.state(id).chatId;
    if (!chatId || !await listen(id)) return false;
    const timeline = paseo.agents.ref(chatId).timeline;
    try {
      let page = await timeline.refetch({ direction: "tail", limit: 100 });
      const cutoff = Date.parse(since);
      for (;;) {
        let reached = false;
        for (const entry of page.entries ?? []) {
          const timestamp = asText((entry as { timestamp?: unknown }).timestamp);
          if (Date.parse(timestamp) < cutoff) reached = true;
          else if (entry.item?.type === "user_message") await hearItem(id, chatId, entry.item, timestamp, true);
        }
        if (reached || !page.hasOlder) return deps.state(id).chatId === chatId;
        if (!page.startCursor) return false;
        const cursor = page.startCursor;
        page = await timeline.refetch({ direction: "before", cursor, limit: 100 });
        if (page.startCursor === cursor) return false;
      }
    } catch (error) {
      log(`${id}: checking for new instructions before resuming: ${(error as Error).message}`);
      return false;
    }
  }

  async function put(chatId: string, id: string, kind: string, version: number, data: Record<string, unknown>) {
    await paseo.agents.ref(chatId).timeline.append({ type: "plugin", id, kind, version, data });
  }

  /** The chat shows what the log says: new lines, the question waiting, an answered question turned into the line of its answer. */
  async function draw(id: string): Promise<void> {
    const s = deps.state(id);
    const chatId: string | null = s.chatId;
    const view = deps.view(id);
    if (!chatId || !view) return;
    let d = drawn.get(id);
    if (!d || d.chatId !== chatId) {
      d = { chatId, rows: new Map(), asks: new Set(), started: false };
      drawn.set(id, d);
    }
    try {
      const keep = ctx.policy.chat.redraw;
      const notice = notices.get(id);
      if (notice) {
        await put(chatId, "notice", LINE_KIND, LINE_VERSION, { text: notice, tone: "normal", detail: "" });
        notices.delete(id);
      }
      const hint = hints.get(id);
      if (hint) {
        await put(chatId, `hint-${chatId}`, LINE_KIND, LINE_VERSION, { text: hint, tone: "normal", detail: "" });
        hints.delete(id);
      }
      // First time in this run: the older lines are not drawn again (the chat has them or does not need them); the latest few and the open questions are.
      const first = !d.started;
      const fresh = first ? view.rows.slice(-keep) : view.rows;
      if (first) for (const r of view.rows.slice(0, Math.max(0, view.rows.length - keep))) d.rows.set(r.key, r.text);
      const open = new Set(view.asks.map((a) => a.id));
      for (const r of fresh) {
        if (d.rows.get(r.key) === r.text) continue;
        d.rows.set(r.key, r.text);
        // The answer to a question takes the question's place, drawn before or not (a card from before a reload is replaced too).
        const itemId = r.ask ? askId(r.ask) : `row-${r.key}`;
        if (r.ask) d.asks.delete(r.ask);
        await put(chatId, itemId, LINE_KIND, LINE_VERSION, { text: r.text, tone: r.tone === "red" || r.tone === "warn" ? r.tone : "normal", detail: r.detail, ...(r.parts ? { parts: r.parts } : {}) });
      }
      for (const a of view.asks) {
        if (d.asks.has(a.id)) continue;
        d.asks.add(a.id);
        await put(chatId, askId(a.id), ASK_KIND, ASK_VERSION, { affair: id, id: a.id, title: a.title, line: a.line, options: a.options });
      }
      // A question that is no longer open and has no answer to show (taken back): its card says so.
      for (const qid of [...d.asks]) {
        if (open.has(qid)) continue;
        d.asks.delete(qid);
        await put(chatId, askId(qid), LINE_KIND, LINE_VERSION, { text: "这个问题不用答了。", tone: "normal", detail: "" });
      }
      d.started = true;
    } catch (error) {
      // Not drawn (the chat is gone or Paseo is down): tried again from the start on the next scan.
      drawn.delete(id);
      log(`${id}: drawing into the chat failed: ${(error as Error).message}`);
    }
  }

  async function sync(id: string, sessions: Array<{ agent: ChatAgent }> = []): Promise<void> {
    const s = deps.state(id);
    if (!isOpen(s)) {
      await observe(id, s);
      const related = sessions.filter(({ agent }) => agent.labels?.["affairs.affair"] === id).map(({ agent }) => agent.id);
      for (const agentId of new Set([s.chatId, ...related, ...[...toPutAway].filter(([, owner]) => owner === id).map(([agentId]) => agentId)].filter(Boolean))) await putAway(id, agentId);
      return;
    }
    await ensure(id);
    await listen(id);
    await draw(id);
  }

  /** Workspace archive also archives its unlabelled tabs: check every page, then refresh the known chats and workers. */
  async function canArchive(id: string, sessions: Array<{ agent: ChatAgent }> = []): Promise<boolean> {
    const s = deps.state(id);
    if (isOpen(s) || !s.workspaceId) return false;
    const ids = new Set<string>([
      s.chatId, s.conversationId, ...s.chats.map((c: any) => c.agentId), ...s.dispatched.map((d: any) => d.agentId),
      ...sessions.filter(({ agent }) => agent.labels?.["affairs.affair"] === id).map(({ agent }) => agent.id),
      ...[...toPutAway].filter(([, owner]) => owner === id).map(([agentId]) => agentId),
    ].filter(Boolean));
    let cursor: string | undefined;
    do {
      const page = await paseo.agents.list({ filter: { includeArchived: true, includeInternal: true, includeBackground: true }, page: { limit: 200, ...(cursor ? { cursor } : {}) } });
      for (const { agent } of page.entries) if (agent.workspaceId === s.workspaceId) ids.add(agent.id);
      cursor = page.pageInfo?.nextCursor ?? undefined;
    } while (cursor);
    for (const agentId of ids) {
      try {
        const seen = (await paseo.agents.ref(agentId).refresh())?.agent;
        if (!seen?.archivedAt && sessionBusy(seen)) return false;
      } catch (error) {
        // Missing chats cannot be interrupted; a connection failure does not prove that a chat is quiet.
        if (!/not found|does not exist/i.test((error as Error).message)) throw error;
      }
    }
    return true;
  }

  /** Wait for the result's look first. A blocked or failed look must not hide the run's end from the person. */
  async function tellFinished(id: string): Promise<void> {
    const s = deps.state(id);
    for (const f of s.flows) {
      if (!f.outcome || s.lines.some((l: any) => l.kind === "flow.told" && l.runId === f.runId)) continue;
      const end = f.marks.find((m: any) => m.key === "end");
      const look = s.lines.find((l: any) => l.kind === "flow.look" && l.runId === f.runId);
      if (!end) continue;
      if (!f.marks.some((m: any) => m.key === "chain-stop")) {
        if (!look) continue;
        const wake = s.wakes.find((w: any) => w.seq > end.seq && w.why.includes(`ring:flow:${f.runId}`));
        const failed = s.lines.some((l: any) => l.kind === "wake.end" && l.seq > look.seq && l.state === "failed");
        if (look.ok && !failed && !(wake && (wake.reported || s.lines.some((l: any) => l.kind === "wake.end" && l.seq > wake.seq)))) continue;
      }
      const record = (ok: boolean, why = "") => deps.write(id, [{ kind: "flow.told", runId: f.runId, agentId: s.chatId, ok, ...(why ? { why } : {}) }]);
      if (!s.chatId) { record(false, "聊天不存在，没发"); continue; }
      const handle = paseo.agents.ref(s.chatId);
      let seen;
      try { seen = (await handle.refresh())?.agent; }
      catch (error) {
        if (!/not found|does not exist/i.test((error as Error).message)) throw error;
      }
      if (!seen || seen.archivedAt) { record(false, "聊天不存在或已归档，没发"); continue; }
      if (["running", "initializing"].includes(seen.status)) continue;
      await handle.send(flowFinishedMessage(ctx, s, f, ctx.flowNow.get(f.runId)?.st), { messageId: flowMessageId(f.runId), activeTurnBehavior: "steer" });
      record(true);
    }
  }

  /** Log lines the nudges and the chat's own turns leave behind; they say nothing about whether the affair moved. */
  const QUIET_KINDS = new Set(["drive.told", "brief", "chat.turn", "dispatch.cost", "workspace"]);

  async function tellDrive(id: string): Promise<void> {
    const s = deps.state(id);
    if (!isOpen(s) || s.held || s.system || !s.chatId) return;
    const driving = modeOf(s, ctx.policy) === "drive";
    const latestReady = s.lines.findLast((l: any) => l.kind === "drive.ready" && (driving || l.reason === "flow-answer"));
    const ready = latestReady && !s.lines.some((t: any) => t.kind === "drive.told" && t.key === `ready:${latestReady.seq}`) ? latestReady : null;
    if (!driving && !ready) return;
    const waiting = s.asks.some((q: any) => q.state === "open");
    const day = localParts(ctx.now(), ctx.policy.tz).date;
    if (waiting && !ready && ctx.now() - Date.parse(s.asks.findLast((q: any) => q.state === "open").at) < 24 * 3_600_000) return;
    let key = ready ? `ready:${ready.seq}` : waiting ? `remind:${day}` : "";
    // A registered next time is the schedule: before it nothing nudges; at it, one nudge says why. Once that nudge has been sent, a chat that registered nothing new falls back to the idle rule below.
    const next = s.next && Number.isFinite(Date.parse(s.next.at)) ? s.next : null;
    const dueKey = next ? `due:${next.seq}` : "";
    const dueNow = !!next && ctx.now() >= Date.parse(next.at) && !s.lines.some((l: any) => l.kind === "drive.told" && l.key === dueKey);
    if (!key && next && ctx.now() < Date.parse(next.at)) return;
    if (!key && dueNow) key = dueKey;
    if (!key) {
      // Only what the person or the chat's own work wrote counts as activity; the nudges and their bookkeeping must not restart the clock.
      const last = s.lines.findLast((l: any) => !QUIET_KINDS.has(l.kind));
      if (!last || ctx.now() - Math.max(Date.parse(last.at), next ? Date.parse(next.at) : 0) < (ctx.policy.drive?.idleHours ?? 72) * 3_600_000) return;
      // This is an idle fallback after three quiet days; daemon finish subscriptions own prompt hand-in notifications.
      for (const d of s.dispatched) {
        const worker = (await paseo.agents.ref(d.agentId).refresh())?.agent;
        if (!worker || ["running", "initializing"].includes(worker.status) || worker.pendingPermissions?.length) return;
      }
      for (const f of s.flows.filter((f: any) => !f.failed)) if ((await ops.flowStateOf(ctx, f, orchCommand(ctx.policy, ops.BIN), orchLogDir(ctx.policy))).state === "going") return;
      key = `idle:${last.seq}`;
    }
    if (!ready && s.lines.some((l: any) => l.kind === "drive.told" && l.key === key)) return;
    const handle = paseo.agents.ref(s.chatId);
    const seen = (await handle.refresh())?.agent;
    if (!seen || seen.archivedAt || ["running", "initializing"].includes(seen.status)) return;
    let text;
    if (ready?.reason === "flow-answer") text = answeredText(s, ready.question);
    else if (!ready && key === dueKey) text = `到点了：${next?.waitingFor || "登记的下次时间"}。先 brief --chat，按进展里写的做，做完 report 登记下一次。`;
    else if (!ready && waiting) text = `提醒他：${s.title}还有问题待答。用一两句话提醒，不重复整张卡；先做不依赖答案的步骤。`;
    else {
      text = `接着推「${s.title}」：先看 README 的步骤，做下一步；做不了就用 affair ask 请他拍板。`;
      if (ready?.reason === "created") text += "先写步骤和估算，请他批额度。";
      if (ready?.reason === "answered") text += answeredText(s, ready.question);
    }
    await handle.send(text, { messageId: `affair-chat:${id}:${key}`, activeTurnBehavior: "steer" });
    deps.write(id, [{ kind: "drive.told", key, agentId: s.chatId }]);
  }

  /** His answer goes into the nudge word for word (he sees what the chat sees); the chat still reads brief for the rest. */
  function answeredText(s: any, qid?: string) {
    const a = s.lines.findLast((l: any) => l.kind === "answered" && (!qid || l.id === qid));
    const q = a && s.asks.find((x: any) => x.id === a.id);
    if (!a?.answer) return "他刚答了问题，先读新的答案。";
    const said = String(a.answer).replace(/\s+/g, " ").trim().slice(0, 300);
    const start = q?.button && q.starts ? `按选中的版本准备好流程输入后，用 affair flow ${s.id} ${q.starts.flow} --chain --answer ${q.id} 起流程。` : "";
    return `他刚答了${q?.title ? `「${q.title}」` : "问题"}：${said}。先 brief --chat 看全貌再做。${start}`;
  }

  async function stop() {
    stopped = true;
    for (const w of watching.values()) w.stop();
    watching.clear();
    if (listing) await (await listing).subscription?.release();
  }

  return { sync, ensure, draw, listen, recordRecentWords, tellFinished, tellDrive, canArchive, stop };
}
