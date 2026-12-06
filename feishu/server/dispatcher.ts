import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginLifecycleEvents } from "@getpaseo/plugin/server";
import type { AgentPermissionAction, AgentPermissionRequest, AgentPermissionResponse } from "@getpaseo/protocol/agent-types";
import type { Route, Settings } from "../shared/settings";
import type { Audit } from "./audit";
import {
  answerFailedCard,
  answeredCard,
  canceledCard,
  decisionLine,
  doneCard,
  doneTitle,
  failedCard,
  lastResortCard,
  newSessionCard,
  noRouteCard,
  queuedCard,
  receivedCard,
  runningCard,
  staleApprovalCard,
  unattendedApprovalCard,
  strangerCard,
  letInCard,
  waitingCard,
  questionCard,
  questionInputErrorCard,
  type ApprovalView,
  type RunView,
} from "./cards";
import { contextOf, systemPrompt } from "./context";
import { overheardBlock, stripMentions, type Incoming, type Overheard } from "./inbound";
import { patchCard, replyCard, sendCard, type LarkCli } from "./lark";
import { createPainter, type Painter } from "./painter";
import type { Directory } from "./directory";
import type { People } from "./people";
import {
  letInName,
  parseButtonName,
  parseLetInName,
  permissionActions,
  permissionResponse,
  reasonFrom,
  requestDetail,
} from "./permissions";
import { parseQuestionButtonName, questionResponse } from "./questions";
import { applyItem, createProgress } from "./progress";
import { describePermission, finalAnswer } from "./timeline";
import { CHAT_LABEL, type ChatWorkspaces } from "./workspaces";

// A running card is redrawn on the agent's own events, at most this often (Feishu rate-limits
// edits to a message), and otherwise on a heartbeat so its clock never looks stuck.
const PAINT_INTERVAL_MS = 1_500;
const TICK_MS = 1_000;
// How soon a card whose last patch failed is tried again.
const RETRY_BEHIND_MS = 3_000;
// How often a queue waiting on a turn started outside this plugin is looked at.
const QUEUE_CHECK_MS = 5_000;
const REMEMBERED_MESSAGES = 1_000;
// How long a turn waits for the live timeline before it is sent anyway.
const FOLLOW_WAIT_MS = 3_000;
// How long an answer sent from a card may go without Paseo confirming it.
const CONFIRM_MS = 15_000;
// How long a request nobody in Feishu owns may wait before the admins are told about it.
const UNATTENDED_MS = 5 * 60_000;
const REMEMBERED_ORPHANS = 100;
// Worded like the orchestration runtime's gate, which has the same blind spot.
// How much of the history's tail to read for the answer a turn ended with.
const ANSWER_TAIL = 50;
const UNATTRIBUTED = "paseo (unattributed: Paseo does not record who answered)";
// Marks the agent that holds a chat's conversation. It lives on the agent in Paseo's own
// registry, so the conversation survives plugin reloads and daemon restarts.
export { CHAT_LABEL } from "./workspaces";
// What a group said without triggering a reply, kept for its next turn: the last this many
// messages, none older than this.
const OVERHEARD_LIMIT = 20;
const OVERHEARD_MAX_AGE_MS = 6 * 60 * 60_000;
// Someone the bot does not know is told so once in this long per chat, not on every message.
const STRANGER_NOTICE_MS = 10 * 60_000;
// A message from someone not yet let in waits this long for an admin to let them in.
const HELD_MAX_AGE_MS = 60 * 60_000;
const HELD_LIMIT = 50;
const NEW_SESSION = /^\/new(?:\s+([\s\S]*))?$/;
const NEW_COMMAND = /^\/new\b\s*/;

/** How long a running card may go without a redraw: often at first, less as the run goes on. */
export function heartbeatMs(elapsedMs: number): number {
  if (elapsedMs < 60_000) return 3_000;
  if (elapsedMs < 600_000) return 10_000;
  return 30_000;
}

interface Pending {
  request: AgentPermissionRequest;
  askedAt: number;
  /** Why the last answer from the card did not go through, shown until the next one. */
  notice: string | null;
}

interface Run extends RunView {
  chatId: string;
  cardId: string;
  cwd: string;
  pending: Map<string, Pending>;
  decisions: string[];
  painter: Painter;
  /** Stops following the agent's live timeline. */
  unfollow: (() => void) | null;
}

/**
 * A turn no Feishu message started, from its turn_started until its run is tracked. While it is
 * held the agent counts as busy, and what the turn does meanwhile is kept for the run.
 */
interface Claim {
  turnId: string | null;
  /** Requests opened before the run exists, by request ID. */
  pending: Map<string, Pending>;
  /** Requests already resolved, so a stale snapshot does not bring them back. */
  resolved: Set<string>;
  /** The turn's end, if it came before the run was tracked. */
  ended: Event<"agent.turn_ended"> | null;
}

/** A choice made on a card and sent to Paseo, until Paseo confirms it. */
interface Answer {
  agentId: string;
  requestId: string;
  cardId: string;
  chatId: string;
  operator: string;
  action: AgentPermissionAction;
  reason: string | null;
  what: string;
  askedAt: number | null;
  timer: NodeJS.Timeout;
}

interface QuestionPending {
  request: AgentPermissionRequest;
  cardId: string;
  chatId: string;
  askedAt: number;
}

interface QuestionAnswer {
  pending: QuestionPending;
  operator: string;
  summary: string;
  response: AgentPermissionResponse;
  timer: NodeJS.Timeout;
}

interface Turn {
  chatId: string;
  messageId: string;
  incoming: Incoming;
  provider: string;
  cwd: string;
  cardId: string;
  painter: Painter;
}

/** Someone the plugin turned away: not in senders, or writing from a chat with no route. */
export interface Stranger {
  senderId: string;
  /** As Feishu shows them, when it could be found. */
  name: string | null;
  chatId: string;
  chatType: "p2p" | "group";
  why: "sender" | "route";
  at: number;
}

interface ChatAgent {
  agentId: string;
  provider: string;
  cwd: string;
  /** When the conversation started, in ms; a daily reset compares it with the reset time. */
  createdAt: number;
}

/** The latest time of day `hhmm` ("HH:MM", host local time) at or before `now`. */
export function lastResetAt(now: number, hhmm: string): number {
  const [hours, minutes] = hhmm.split(":").map(Number);
  const at = new Date(now);
  at.setHours(hours ?? 0, minutes ?? 0, 0, 0);
  if (at.getTime() > now) at.setDate(at.getDate() - 1);
  return at.getTime();
}

export interface Lark {
  reply(messageId: string, card: object): Promise<string>;
  send(chatId: string, card: object, uuid?: string): Promise<string>;
  /** A card in the person's own chat with the bot, for what no chat is the place for. */
  sendToUser(openId: string, card: object, uuid?: string): Promise<string>;
  patch(cardId: string, card: object): Promise<void>;
}

export function larkOf(cli: LarkCli): Lark {
  return {
    reply: (messageId, card) => replyCard(cli, messageId, card),
    send: (chatId, card, uuid) => sendCard(cli, chatId, card, uuid),
    sendToUser: (openId, card, uuid) => sendCard(cli, openId, card, uuid, "open_id"),
    patch: (cardId, card) => patchCard(cli, cardId, card),
  };
}

type Event<Name extends keyof PluginLifecycleEvents> = PluginLifecycleEvents[Name];

/** A message as typed, for tests and for hosts that cannot fetch attachments. */
export async function textOnly(
  event: Record<string, unknown>,
  options: { command?: RegExp; overheard?: Overheard[] } = {},
): Promise<Incoming> {
  const typed = stripMentions(typeof event.content === "string" ? event.content : "", event.mentions);
  const text = options.command ? typed.replace(options.command, "").trim() : typed;
  const heard = await overheardBlock(options.overheard ?? []);
  return { prompt: heard === "" ? text : `${heard}\n\n${text}`, images: [], summary: text, problems: [] };
}

/**
 * One Feishu chat is one conversation with one agent. The first message in a routed chat starts
 * the agent; later messages go to the same agent in order, queued while it is busy. `/new`
 * starts a fresh agent for the chat. Every message gets its own card, redrawn from the agent's
 * live timeline and lifecycle events until that message's turn ends.
 */
export function createDispatcher(deps: {
  paseo: Pick<PaseoApi, "agents">;
  workspaces: ChatWorkspaces;
  lark: Lark;
  readSettings: () => Promise<Settings | null>;
  log: (line: string) => void;
  audit: Audit;
  /** What the agent is sent for a message: text, images, the message replied to. */
  readIncoming?: (
    event: Record<string, unknown>,
    options?: { command?: RegExp; overheard?: Overheard[] },
  ) => Promise<Incoming>;
  /** This bot's open_id, which a group message @-mentions when it is meant for the bot. */
  botId?: () => Promise<string | null>;
  /** Told about an agent before it is created without CLAUDE.md; see context.ts. */
  isolate?: (agentId: string) => void;
  /** Told about everyone turned away, so the settings screen can offer to let them in. */
  onStranger?: (stranger: Stranger) => void;
  /** Members let in from Feishu; see people.ts. Without it only senders get in. */
  people?: People;
  /** Names for open_ids; see directory.ts. */
  directory?: Directory;
  now?: () => number;
  paintIntervalMs?: number;
  /** How long an unclaimed permission request waits before the admins are told; for tests. */
  unattendedMs?: number;
}) {
  const { paseo, lark, readSettings, log, audit } = deps;
  const readIncoming = deps.readIncoming ?? textOnly;
  const now = deps.now ?? Date.now;
  const paintIntervalMs = deps.paintIntervalMs ?? PAINT_INTERVAL_MS;
  const unattendedMs = deps.unattendedMs ?? UNATTENDED_MS;
  // Requests from agents no Feishu chat owns, each with the timer that will tell the admins.
  const unattended = new Map<string, NodeJS.Timeout>();
  const seen = new Set<string>();
  const seenActions = new Set<string>();
  const runs = new Map<string, Run>();
  // Turns no Feishu message started whose card is still being opened, by agent.
  const claims = new Map<string, Claim>();
  const answers = new Map<string, Answer>();
  const questionCards = new Map<string, QuestionPending>();
  const questionAnswers = new Map<string, QuestionAnswer>();
  // Cards whose run is no longer followed, as after a restart.
  const orphans = new Map<string, Painter>();
  // Cards already showing how their run ended; a late click must not replace that.
  const settled = new Set<string>();
  const queues = new Map<string, Turn[]>();
  // When each queue whose agent is busy outside this plugin was last checked.
  const queueChecks = new Map<string, number>();
  const chats = new Map<string, ChatAgent>();
  const chatWork = new Map<string, Promise<void>>();
  const overheard = new Map<string, Overheard[]>();
  let botIdMissingLogged = false;
  // When each stranger was last told, by chat and sender.
  const toldStrangers = new Map<string, number>();
  // Messages from strangers, by message ID, until an admin lets the sender in.
  const held = new Map<string, { event: Record<string, unknown>; at: number }>();
  let ticker: NodeJS.Timeout | null = null;
  let stopped = false;

  const painterFor = (cardId: string): Painter =>
    createPainter({ cardId, patch: lark.patch, log, intervalMs: paintIntervalMs, now });

  const approvalsOf = (run: Run): ApprovalView[] =>
    [...run.pending.values()].map(({ request, notice }) => {
      const detail = requestDetail(request);
      const title = request.title ?? request.name;
      const described = request.description && request.description !== detail;
      return {
        agentId: run.agentId,
        requestId: request.id,
        title: described ? `${title}\n${request.description}` : title,
        detail,
        actions: permissionActions(request),
        submitting: answers.get(answerKey(run.agentId, request.id))?.action.label ?? null,
        notice,
      };
    });

  /** The card for a run that has not ended: waiting while anything is open, else running. */
  const render = (run: Run): object =>
    run.pending.size > 0 ? waitingCard(run, approvalsOf(run)) : runningCard(run, now());

  const redraw = (run: Run) => run.painter.draw(() => render(run));

  const orphan = (cardId: string): Painter => {
    let painter = orphans.get(cardId);
    if (!painter) {
      painter = painterFor(cardId);
      orphans.set(cardId, painter);
      const oldest = orphans.keys().next().value;
      if (orphans.size > REMEMBERED_ORPHANS && oldest !== undefined) orphans.delete(oldest);
    }
    return painter;
  };

  const settle = (cardId: string) => {
    settled.add(cardId);
    const oldest = settled.values().next().value;
    if (settled.size > REMEMBERED_MESSAGES && oldest !== undefined) settled.delete(oldest);
  };

  const heartbeat = () => {
    const at = now();
    for (const run of runs.values()) {
      // A waiting card is left alone, since a redraw would wipe a reason someone is typing,
      // unless its last patch failed: then it shows no buttons at all.
      const due = run.pending.size === 0 ? heartbeatMs(at - run.startedAt) : Infinity;
      if (run.painter.idleFor() >= due || (run.painter.behind() && run.painter.idleFor() >= RETRY_BEHIND_MS)) {
        redraw(run);
      }
    }
    // A message queued behind a turn this plugin did not start has no turn_ended of its own
    // to wait for if that turn ended before it was queued; look, now and then.
    for (const agentId of queues.keys()) {
      if (runs.has(agentId) || at - (queueChecks.get(agentId) ?? 0) < QUEUE_CHECK_MS) continue;
      queueChecks.set(agentId, at);
      void paseo.agents
        .ref(agentId)
        .refresh()
        .then((live) => {
          if (!runs.has(agentId) && live?.agent.status !== "running") return drain(agentId);
        })
        .catch((error: unknown) => log(`check queue of agent ${agentId}: ${describe(error)}`));
    }
    if (runs.size === 0 && queues.size === 0 && ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  };

  // Refreshing a card is no reason to keep a process alive.
  const tick = () => {
    if (!stopped) ticker ??= setInterval(heartbeat, TICK_MS).unref();
  };

  /** Follows the agent's live timeline so the card can say what it is doing. */
  const follow = async (run: Run) => {
    try {
      const subscription = paseo.agents.ref(run.agentId).timeline.subscribe((event) => {
        if (runs.get(run.agentId) !== run) return;
        const inner = event.event;
        if (inner.type === "timeline") {
          if (applyItem(run.progress, inner.item, now(), run.cwd) && run.pending.size === 0) redraw(run);
        } else if (inner.type === "error") {
          log(`timeline of agent ${run.agentId}: ${inner.error}`);
        }
      });
      // The run may have ended, or the plugin stopped, while this was being set up.
      if (runs.get(run.agentId) !== run) {
        subscription();
        return;
      }
      run.unfollow = subscription;
      await Promise.race([subscription.ready, new Promise((resolve) => setTimeout(resolve, FOLLOW_WAIT_MS).unref())]);
    } catch (error) {
      // The card still shows its clock; it just cannot say what the agent is doing.
      log(`follow agent ${run.agentId}: ${describe(error)}`);
    }
  };

  const track = (agentId: string, run: Run): boolean => {
    if (stopped) return false;
    runs.set(agentId, run);
    tick();
    return true;
  };

  /** Stops following `run`; returns it if it was still the agent's current run. */
  const finish = (agentId: string, run?: Run): Run | undefined => {
    const current = runs.get(agentId);
    if (!current || (run && current !== run)) return undefined;
    runs.delete(agentId);
    current.unfollow?.();
    current.unfollow = null;
    settle(current.cardId);
    return current;
  };

  const reply = async (messageId: string, card: object): Promise<string | null> => {
    try {
      return await lark.reply(messageId, card);
    } catch (error) {
      log(`reply to ${messageId}: ${describe(error)}`);
      return null;
    }
  };

  // Messages in one chat are handled one at a time, so two quick messages cannot both find no
  // agent and start two.
  const inChat = (chatId: string, work: () => Promise<void>): Promise<void> => {
    const next = (chatWork.get(chatId) ?? Promise.resolve()).then(work);
    const settled = next.catch(() => undefined);
    chatWork.set(chatId, settled);
    void settled.then(() => {
      if (chatWork.get(chatId) === settled) chatWork.delete(chatId);
    });
    return next;
  };

  /** The chat's current agent: the newest live agent labelled with it. */
  async function currentAgent(chatId: string): Promise<ChatAgent | null> {
    const cached = chats.get(chatId);
    if (cached) return cached;
    const { entries } = await paseo.agents.list({
      filter: { labels: { [CHAT_LABEL]: chatId } },
      sort: [{ key: "created_at", direction: "desc" }],
      page: { limit: 1 },
    });
    const agent = entries[0]?.agent;
    if (!agent) return null;
    const created = Date.parse(agent.createdAt);
    const found = { agentId: agent.id, provider: agent.provider, cwd: agent.cwd, createdAt: Number.isNaN(created) ? now() : created };
    chats.set(chatId, found);
    return found;
  }

  async function createAgent(chatId: string, chatType: "p2p" | "group", route: Route, messageId: string, title: string) {
    // The ID is chosen here so the agent is known to be isolated before its first session opens.
    const agentId = randomUUID();
    const context = contextOf(route);
    if (context.labels["feishu-claude-md"]) deps.isolate?.(agentId);
    const workspace = await deps.workspaces.forChat(chatId, route);
    await workspace.agents.create({
      agentId,
      idempotencyKey: `feishu:${messageId}`,
      title,
      config: {
        provider: route.provider,
        modeId: route.modeId,
        thinkingOptionId: route.thinkingOptionId,
        systemPrompt: systemPrompt(route, chatType),
      },
      ...(Object.keys(context.env).length > 0 ? { env: context.env } : {}),
      labels: { source: "feishu", [CHAT_LABEL]: chatId, ...context.labels },
    });
    const chat = { agentId, provider: route.provider, cwd: route.cwd, createdAt: now() };
    chats.set(chatId, chat);
    return chat;
  }

  /** A turn of the agent's that started elsewhere and has not ended, while its card is opened. */
  function claimed(agentId: string): boolean {
    const claim = claims.get(agentId);
    return claim !== undefined && claim.ended === null;
  }

  /** Whether anything is under way on an agent, from this plugin or from anyone else. */
  function busy(agentId: string, live: { agent: { status: string } } | null): boolean {
    return (
      runs.has(agentId) ||
      claimed(agentId) ||
      (queues.get(agentId)?.length ?? 0) > 0 ||
      live?.agent.status === "running"
    );
  }

  /**
   * Archives a conversation the chat has moved on from. One that is still working is left
   * alone: archiving it would cut its turn short. Returns whether it was archived.
   */
  async function retire(agentId: string, why: string): Promise<boolean> {
    const handle = paseo.agents.ref(agentId);
    const live = await handle.refresh().catch(() => null);
    if (!live || live.agent.archivedAt) return false;
    if (busy(agentId, live)) {
      log(`kept agent ${agentId} after ${why}: it is still working`);
      return false;
    }
    try {
      await handle.archive();
      log(`archived agent ${agentId} after ${why}`);
      return true;
    } catch (error) {
      log(`archive agent ${agentId} after ${why}: ${describe(error)}`);
      return false;
    }
  }

  async function startAgent(
    chatId: string,
    chatType: "p2p" | "group",
    route: Route,
    messageId: string,
    incoming: Incoming,
    note?: string,
  ) {
    const cardId = await reply(messageId, receivedCard(incoming.summary, true, note));
    if (!cardId) return;
    const painter = painterFor(cardId);
    let chat: ChatAgent;
    try {
      chat = await createAgent(chatId, chatType, route, messageId, `飞书：${oneLine(incoming.summary).slice(0, 40)}`);
    } catch (error) {
      log(`create agent for ${messageId}: ${describe(error)}`);
      settle(cardId);
      painter.finish(failedCard(incoming.summary, `没能启动 agent：${describe(error)}`));
      return;
    }
    log(`${messageId} -> new agent ${chat.agentId}`);
    // Created without a prompt and then sent one, so the card follows the turn from its start.
    await sendTurn(chat.agentId, {
      chatId,
      messageId,
      incoming,
      provider: chat.provider,
      cwd: chat.cwd,
      cardId,
      painter,
    });
  }

  async function newSession(
    chatId: string,
    chatType: "p2p" | "group",
    route: Route,
    messageId: string,
    previous: ChatAgent | null,
  ) {
    let chat: ChatAgent;
    try {
      chat = await createAgent(chatId, chatType, route, messageId, "飞书会话");
    } catch (error) {
      log(`create agent for ${messageId}: ${describe(error)}`);
      await reply(messageId, failedCard("/new", `没能开新会话：${describe(error)}`));
      return;
    }
    log(`${messageId} -> new session ${chat.agentId}`);
    const archived = previous ? await retire(previous.agentId, "/new") : false;
    await reply(messageId, newSessionCard(route.provider, chat.agentId, previous === null ? "none" : archived ? "archived" : "kept"));
  }

  async function continueAgent(chat: ChatAgent, chatId: string, messageId: string, incoming: Incoming) {
    const cardId = await reply(messageId, receivedCard(incoming.summary, false));
    if (!cardId) return;
    // Asked after the reply, not before: the turn may have ended while the card went out, and
    // a message queued behind a turn that already ended would wait for nothing.
    const live = await paseo.agents
      .ref(chat.agentId)
      .refresh()
      .catch(() => null);
    const running = live?.agent.status === "running";
    const turn: Turn = {
      chatId,
      messageId,
      incoming,
      provider: chat.provider,
      cwd: chat.cwd,
      cardId,
      painter: painterFor(cardId),
    };
    const queue = queues.get(chat.agentId) ?? [];
    // A turn this plugin did not start (someone typing in Paseo, or the agent going on by
    // itself) also makes the agent busy, even before Paseo's status says so.
    if (running || runs.has(chat.agentId) || claimed(chat.agentId) || queue.length > 0) {
      queue.push(turn);
      queues.set(chat.agentId, queue);
      log(`${messageId} queued for agent ${chat.agentId} (${queue.length})`);
      turn.painter.draw(() => queuedCard(incoming.summary, queue.length));
      tick();
      return;
    }
    await sendTurn(chat.agentId, turn);
  }

  async function sendTurn(agentId: string, turn: Turn) {
    const run: Run = {
      request: turn.incoming.summary,
      notes: turn.incoming.problems,
      agentId,
      chatId: turn.chatId,
      cardId: turn.cardId,
      cwd: turn.cwd,
      provider: turn.provider,
      startedAt: now(),
      pending: new Map(),
      decisions: [],
      progress: createProgress(),
      painter: turn.painter,
      unfollow: null,
    };
    if (!track(agentId, run)) return;
    await follow(run);
    try {
      const { prompt, images } = turn.incoming;
      await paseo.agents.ref(agentId).send(prompt, {
        messageId: `feishu:${turn.messageId}`,
        ...(images.length > 0 ? { images } : {}),
      });
    } catch (error) {
      // Only this run: while the send was out, its turn may have ended and the next one begun.
      finish(agentId, run);
      run.unfollow?.();
      settle(run.cardId);
      log(`send ${turn.messageId} to agent ${agentId}: ${describe(error)}`);
      run.painter.finish(
        failedCard(run.request, `发不进这个会话的 agent：${describe(error)}`, {
          run,
          now: now(),
          hint: "发 `/new` 开新会话。",
        }),
      );
      void drain(agentId);
      return;
    }
    log(`${turn.messageId} -> agent ${agentId}`);
    if (runs.get(agentId) === run && run.pending.size === 0) redraw(run);
  }

  async function drain(agentId: string) {
    // The agent's current turn drains the queue when it ends.
    if (stopped || runs.has(agentId) || claimed(agentId)) return;
    const queue = queues.get(agentId);
    const next = queue?.shift();
    if (queue?.length === 0) queues.delete(agentId);
    if (next) await sendTurn(agentId, next);
  }

  /** Admins (senders) and members let in from Feishu may give the agent work. */
  async function mayTalk(settings: Settings, openId: string): Promise<boolean> {
    if (settings.senders.includes(openId)) return true;
    return (await deps.people?.isMember(openId).catch((error: unknown) => {
      log(`members cannot be read: ${describe(error)}`);
      return false;
    })) ?? false;
  }

  async function nameOf(openId: string, chatId: string, messageId: string): Promise<string | null> {
    return (await deps.directory?.resolve(openId, { chatId, messageId }).catch(() => null)) ?? null;
  }

  /**
   * Tells a stranger why nothing happens, at most once in a while per chat. In a group the
   * card carries a button for an admin, and the message waits to be handled once they press it.
   */
  async function turnAway(
    event: Record<string, unknown>,
    who: { senderId: string; name: string | null; chatId: string; chatType: "p2p" | "group"; messageId: string },
    hasAdmin: boolean,
  ) {
    if (who.chatType === "group" && hasAdmin) {
      for (const [id, entry] of held) if (now() - entry.at >= HELD_MAX_AGE_MS) held.delete(id);
      held.set(who.messageId, { event, at: now() });
      while (held.size > HELD_LIMIT) held.delete(held.keys().next().value!);
    }
    const key = `${who.chatId}|${who.senderId}`;
    const told = toldStrangers.get(key);
    if (told !== undefined && now() - told < STRANGER_NOTICE_MS) return;
    toldStrangers.set(key, now());
    if (!hasAdmin) {
      await reply(who.messageId, strangerCard({ name: who.name, letIn: null, noAdmin: true }));
      return;
    }
    const letIn = who.chatType === "group" ? letInName({ openId: who.senderId, messageId: who.messageId }) : null;
    await reply(who.messageId, strangerCard({ name: who.name, letIn }));
  }

  /**
   * The person a 放行 click is for. A button in a form sends its name; one outside a form, like
   * this one, sends only the value it carries (measured: action_name did not match, 2026-09-24).
   */
  function letInOf(event: Record<string, unknown>): { openId: string; messageId: string } | null {
    const named = parseLetInName(text(event.action_name) ?? "");
    if (named) return named;
    const raw = text(event.action_value);
    if (!raw) return null;
    try {
      const value = (JSON.parse(raw) as { letIn?: unknown }).letIn;
      return typeof value === "string" ? parseLetInName(value) : null;
    } catch {
      return null;
    }
  }

  /** An admin pressed 放行 on a stranger card. */
  async function onLetIn(event: Record<string, unknown>, target: { openId: string; messageId: string }) {
    const operator = text(event.operator_id);
    const cardId = text(event.message_id);
    const chatId = text(event.chat_id);
    if (stopped || !operator || !cardId || !chatId) return;
    const eventId = text(event.event_id);
    if (eventId) {
      if (seenActions.has(eventId)) return;
      remember(seenActions, eventId);
    }
    const name = await nameOf(target.openId, chatId, target.messageId);
    const byName = await nameOf(operator, chatId, target.messageId);
    const letIn = letInName(target);
    const refuse = async (why: string, notice: string) => {
      log(`refused ${operator}'s letting ${target.openId} in: ${why}`);
      audit("feishu.people.refused", { openId: target.openId, chatId, cardId, operator, why });
      await lark.patch(cardId, strangerCard({ name, letIn, notice })).catch((error: unknown) => {
        log(`patch ${cardId}: ${describe(error)}`);
      });
    };

    const settings = await readSettings();
    if (!settings || !deps.people) return refuse("members cannot be kept", "现在放行不了，到 Paseo 设置 → 飞书 里看看");
    if (!settings.senders.includes(operator)) {
      return refuse("only admins let people in", `${byName ?? "刚才点的人"}不是管理员，只有管理员能放行。`);
    }
    if (!(await mayTalk(settings, target.openId))) {
      try {
        await deps.people.add({ openId: target.openId, name: name ?? "", by: operator, byName: byName ?? "", chatId, at: now() });
      } catch (error) {
        return refuse(`members cannot be saved: ${describe(error)}`, "放行没存上，到 Paseo 设置 → 飞书 里看看");
      }
      audit("feishu.people.added", { openId: target.openId, name, chatId, cardId, operator, operatorName: byName });
    }
    toldStrangers.delete(`${chatId}|${target.openId}`);
    // The message that raised the card is handled now, as if it had just arrived. It is only
    // kept in memory, so after a restart the card says to send it again instead.
    const waiting = held.get(target.messageId);
    held.delete(target.messageId);
    const replay = waiting !== undefined && now() - waiting.at < HELD_MAX_AGE_MS;
    await lark.patch(cardId, letInCard(name, byName, replay)).catch((error: unknown) => {
      log(`patch ${cardId}: ${describe(error)}`);
    });
    if (replay) {
      seen.delete(target.messageId);
      await onMessage(waiting.event);
    }
  }

  /** Whether a group message @-mentions this bot. */
  async function meantForBot(event: Record<string, unknown>): Promise<boolean> {
    const mentioned = Array.isArray(event.mentions)
      ? event.mentions.map((mention) => (mention as { id?: unknown } | null)?.id)
      : [];
    const botId = deps.botId ? await deps.botId().catch(() => null) : null;
    if (botId) return mentioned.includes(botId);
    // Not knowing its own ID, the bot takes any @ as possibly meant for it: answering an @ that
    // was for someone else beats staying silent when it was for the bot.
    if (!botIdMissingLogged) {
      botIdMissingLogged = true;
      log("this bot's open_id is unknown: any @ in a group is taken as meant for it");
    }
    return mentioned.length > 0;
  }

  function overhear(chatId: string, messageId: string, event: Record<string, unknown>) {
    const kept = (overheard.get(chatId) ?? []).filter((entry) => now() - entry.at < OVERHEARD_MAX_AGE_MS);
    kept.push({ messageId, content: text(event.content) ?? "", mentions: event.mentions, at: now() });
    overheard.set(chatId, kept.slice(-OVERHEARD_LIMIT));
  }

  function takeOverheard(chatId: string): Overheard[] {
    const kept = overheard.get(chatId) ?? [];
    overheard.delete(chatId);
    return kept.filter((entry) => now() - entry.at < OVERHEARD_MAX_AGE_MS);
  }

  async function onMessage(event: Record<string, unknown>): Promise<void> {
    const messageId = text(event.message_id);
    const chatId = text(event.chat_id);
    const senderId = text(event.sender_id);
    if (stopped || event.sender_type !== "user" || !messageId || !chatId || !senderId) return;
    if (seen.has(messageId)) return;
    remember(seen, messageId);

    const settings = await readSettings();
    if (!settings) {
      log(`dropped ${messageId}: settings are invalid`);
      return;
    }
    const chatType = event.chat_type === "group" ? "group" : "p2p";
    const route = settings.routes.find((candidate) => candidate.chatId === chatId);
    let allowed: boolean | null = null;
    if (chatType === "group" && !(await meantForBot(event))) {
      // Feishu may send every group message. Without a mention, only an opted-in route and an
      // allowed sender can start a turn. Everyone else stays quiet, as before.
      if (route?.replyWithoutMention) allowed = await mayTalk(settings, senderId);
      if (!allowed) {
        if (route) overhear(chatId, messageId, event);
        return;
      }
    }
    if (allowed !== true && !(await mayTalk(settings, senderId))) {
      // Both IDs are per app, so this line is how an operator finds the values to allow.
      log(`dropped ${messageId} from ${senderId} in ${chatId}: not in senders`);
      const name = await nameOf(senderId, chatId, messageId);
      deps.onStranger?.({ senderId, name, chatId, chatType, why: "sender", at: now() });
      await turnAway(event, { senderId, name, chatId, chatType, messageId }, settings.senders.length > 0);
      return;
    }
    if (deps.directory && !deps.directory.name(senderId)) void nameOf(senderId, chatId, messageId);
    const typed = stripMentions(text(event.content) ?? "", event.mentions);
    if (!route) {
      log(`no route for ${chatId}`);
      deps.onStranger?.({ senderId, name: deps.directory?.name(senderId) ?? null, chatId, chatType, why: "route", at: now() });
      await reply(messageId, noRouteCard(chatId));
      return;
    }
    // Taken now, not when the chat's turn comes: what is said after this @ belongs to the next.
    const heard = takeOverheard(chatId);

    await inChat(chatId, async () => {
      const kind = text(event.message_type) ?? "text";
      const reset = kind === "text" || kind === "post" ? NEW_SESSION.exec(typed) : null;
      if (reset) {
        const previous = await currentAgent(chatId).catch(() => null);
        chats.delete(chatId);
        const rest = reset[1]?.trim() ?? "";
        if (rest === "") await newSession(chatId, chatType, route, messageId, previous);
        else {
          const incoming = await readIncoming(event, { command: NEW_COMMAND, overheard: heard });
          if (previous) await retire(previous.agentId, "/new");
          await startAgent(chatId, chatType, route, messageId, incoming);
        }
        return;
      }
      const incoming = await readIncoming(event, { overheard: heard });
      if (incoming.prompt.trim() === "" && incoming.images.length === 0) return;
      const current = await currentAgent(chatId);
      if (current) {
        const live = await paseo.agents.ref(current.agentId).refresh();
        if (live && !live.agent.archivedAt) {
          // Past the reset time the conversation starts over, unless the old one is still working.
          const stale = Boolean(route.dailyReset) && current.createdAt < lastResetAt(now(), route.dailyReset);
          if (!stale || busy(current.agentId, live)) {
            await continueAgent(current, chatId, messageId, incoming);
            return;
          }
          chats.delete(chatId);
          const archived = await retire(current.agentId, `daily reset at ${route.dailyReset}`);
          const note = archived ? "新的一天，开了新会话；之前的会话已在 Paseo 里归档。" : "新的一天，开了新会话。";
          await startAgent(chatId, chatType, route, messageId, incoming, note);
          return;
        }
        // Archived or gone: the conversation is over, so this message starts the next one.
        chats.delete(chatId);
      }
      await startAgent(chatId, chatType, route, messageId, incoming);
    });
  }

  /**
   * A turn no Feishu message started: the agent going on after a background task ended, or
   * someone continuing the conversation in the Paseo app. Paseo reports both the same way, so
   * both get a card of their own, sent to the agent's chat as a new message, and from then on a
   * run like any other: live progress, approvals, and how the turn ended.
   */
  async function onTurnStarted(event: Event<"agent.turn_started">): Promise<void> {
    const agentId = event.agent.id;
    // A turn this plugin sends has its run tracked before the prompt goes out, so a run here is
    // that turn's own. A subagent's turns are its parent's business, not the chat's.
    if (stopped || event.agent.parentAgentId !== null || runs.has(agentId) || claimed(agentId)) return;
    const claim: Claim = { turnId: event.turnId, pending: new Map(), resolved: new Set(), ended: null };
    claims.set(agentId, claim);
    try {
      await openRun(event, claim);
    } finally {
      if (claims.get(agentId) === claim) claims.delete(agentId);
    }
  }

  async function openRun(event: Event<"agent.turn_started">, claim: Claim): Promise<void> {
    const agentId = event.agent.id;
    // The hook's agent carries no labels; Paseo's registry says which chat, if any, it is in.
    const live = await paseo.agents
      .ref(agentId)
      .refresh()
      .catch((error: unknown) => {
        log(`no card for a turn of agent ${agentId}: ${describe(error)}`);
        return null;
      });
    const chatId = live?.agent.labels[CHAT_LABEL];
    if (!live || live.agent.archivedAt || !chatId || stopped) return;
    // Requests are kept from the events as they come; the snapshot only fills in any the events
    // missed. Once the turn has ended, what is open belongs to whatever runs next.
    for (const request of claim.ended ? [] : live.agent.pendingPermissions) {
      if (request.kind === "question" || claim.pending.has(request.id) || claim.resolved.has(request.id)) continue;
      claim.pending.set(request.id, { request, askedAt: now(), notice: null });
    }
    const base: Omit<Run, "cardId" | "painter"> = {
      request: "",
      notes: [],
      elsewhere: true,
      agentId,
      chatId,
      cwd: event.agent.cwd,
      provider: event.agent.provider,
      startedAt: now(),
      pending: claim.pending,
      decisions: [],
      progress: createProgress(),
      unfollow: null,
    };
    // Feishu sends one message per uuid within an hour. A turn ID makes a second card for the
    // same turn that message again; without one nothing about the turn is both stable and
    // unique, and a key shared with another turn would hand back that turn's card.
    const uuid = createHash("sha256")
      .update(`turn\n${agentId}\n${claim.turnId ?? randomUUID()}`)
      .digest("hex")
      .slice(0, 48);
    let cardId: string;
    try {
      cardId = await lark.send(chatId, runningCard(base, now()), uuid);
    } catch (error) {
      log(`open a card in ${chatId} for a turn of agent ${agentId}: ${describe(error)}`);
      return;
    }
    const run: Run = { ...base, cardId, painter: painterFor(cardId) };
    log(`turn ${claim.turnId ?? "-"} of agent ${agentId}, not from a Feishu message -> card ${cardId} in ${chatId}`);
    for (const { request, askedAt } of run.pending.values()) auditAsk(run, request, askedAt);
    if (claim.ended) {
      // The turn ended while its card went out: the card shows how, and nothing follows it.
      settle(cardId);
      close(run, claim.ended);
      return;
    }
    // The claim kept every other way of starting a run on this agent shut; only a stop is left.
    if (!track(agentId, run)) return;
    claims.delete(agentId);
    if (run.pending.size > 0) redraw(run);
    await follow(run);
  }

  /** Draws how `run`'s turn ended; a request still open then was never answered. */
  function close(run: Run, event: Event<"agent.turn_ended">): void {
    for (const [requestId, pending] of run.pending) {
      const answer = answers.get(answerKey(run.agentId, requestId));
      if (answer) {
        clearTimeout(answer.timer);
        answers.delete(answerKey(run.agentId, requestId));
      }
      const decidedAt = now();
      const waitedMs = decidedAt - pending.askedAt;
      const what = describePermission(pending.request);
      run.decisions.push(
        decisionLine({ outcome: "abandoned", label: "", what, operator: null, waitedMs }),
      );
      audit("feishu.approval.decision", {
        agentId: run.agentId,
        requestId,
        chatId: run.chatId,
        outcome: "abandoned",
        approved: false,
        actionId: null,
        askedAt: iso(pending.askedAt),
        decidedAt: iso(decidedAt),
        waitedMs,
        reason: null,
        by: "turn ended",
      });
    }
    run.pending.clear();
    const { outcome } = event;
    const at = now();
    if (outcome.kind === "completed") {
      void answerOf(run.agentId, event.turnId).then((answer) =>
        run.painter.finish(doneCard(run, answer, at), lastResortCard(doneTitle(run, at), "green", run)),
      );
    } else if (outcome.kind === "failed") {
      run.painter.finish(
        failedCard(run.request, outcome.error.message, { run, now: at }),
        lastResortCard("失败", "red", run),
      );
    } else {
      run.painter.finish(canceledCard(run, outcome.reason, at), lastResortCard("已取消", "grey", run));
    }
  }

  /**
   * The answer the agent's turn ended with. turn_ended carries no timeline since Paseo 0.13
   * (it is always empty), so the tail of the history is fetched instead, and only the entries
   * of the turn that ended are read from it.
   */
  async function answerOf(agentId: string, turnId: string | null): Promise<string> {
    try {
      const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: ANSWER_TAIL });
      return finalAnswer(page.entries, turnId);
    } catch (error) {
      log(`answer of agent ${agentId}: ${describe(error)}`);
      return "";
    }
  }

  function onTurnEnded(event: Event<"agent.turn_ended">): void {
    const run = finish(event.agent.id);
    if (run) close(run, event);
    else {
      // A turn whose card is still going out: the card shows how it ended once it is up.
      const claim = claims.get(event.agent.id);
      if (claim && claim.ended === null && sameTurn(claim.turnId, event.turnId)) claim.ended = event;
    }
    // Whoever started the turn that just ended, the next queued message can go now.
    void drain(event.agent.id).catch((error: unknown) => log(`drain ${event.agent.id}: ${describe(error)}`));
  }

  function auditAsk(run: Run, request: AgentPermissionRequest, askedAt: number): void {
    audit("feishu.approval.ask", {
      agentId: run.agentId,
      requestId: request.id,
      chatId: run.chatId,
      cardId: run.cardId,
      tool: request.name,
      requestKind: request.kind,
      title: request.title ?? null,
      what: describePermission(request),
      input: request.input ?? null,
      askedAt: iso(askedAt),
    });
  }

  /**
   * A request from an agent no Feishu chat owns, such as a scheduled run's, has no card to answer
   * on, and nobody may be looking at Paseo. If it is still open after a while, the admins get
   * told where to answer it. Paseo, not this plugin's memory, says whether it still is.
   */
  function watchUnattended(agentId: string, request: AgentPermissionRequest): void {
    const key = answerKey(agentId, request.id);
    if (unattended.has(key)) return;
    const timer = setTimeout(() => {
      void tellAdmins(agentId, request).finally(() => unattended.delete(key));
    }, unattendedMs);
    timer.unref();
    unattended.set(key, timer);
  }

  async function tellAdmins(agentId: string, request: AgentPermissionRequest): Promise<void> {
    if (stopped) return;
    try {
      const live = await paseo.agents.ref(agentId).refresh().catch(() => null);
      const agent = live?.agent;
      if (!agent || agent.archivedAt || agent.labels[CHAT_LABEL]) return;
      if (!agent.pendingPermissions.some((open) => open.id === request.id)) return;
      const settings = await readSettings();
      if (!settings) return;
      const card = unattendedApprovalCard({
        what: describePermission(request),
        agent: (agent.title ?? "").trim() || `agent ${agentId.slice(0, 8)}`,
        cwd: agent.cwd,
        minutes: Math.max(1, Math.round(unattendedMs / 60_000)),
      });
      const uuid = createHash("sha256").update(answerKey(agentId, request.id)).digest("hex").slice(0, 48);
      for (const openId of settings.senders) {
        await lark.sendToUser(openId, card, uuid).catch((error: unknown) =>
          log(`tell ${openId} about unanswered ${request.id}: ${describe(error)}`));
      }
      audit("feishu.approval.unattended", {
        agentId, requestId: request.id, tool: request.name, what: describePermission(request),
      });
    } catch (error) {
      log(`unattended request ${request.id}: ${describe(error)}`);
    }
  }

  async function onPermissionRequested(event: Event<"agent.permission_requested">): Promise<void> {
    const run = runs.get(event.agent.id);
    const { request } = event;
    const askedAt = now();
    if (request.kind === "question") {
      const agentId = event.agent.id;
      const key = answerKey(agentId, request.id);
      if (questionCards.has(key)) return;
      // A request_user_input_async can arrive after its turn has ended. The agent label is the
      // durable route; the current run is deliberately not involved in this card.
      const live = await paseo.agents.ref(agentId).refresh().catch(() => null);
      const chatId = live?.agent.labels[CHAT_LABEL];
      if (!live || live.agent.archivedAt || !chatId ||
          !live.agent.pendingPermissions.some((open) => open.id === request.id)) return;
      try {
        const uuid = createHash("sha256").update(key).digest("hex").slice(0, 48);
        const cardId = await lark.send(chatId, questionCard(agentId, request), uuid);
        const pending = { request, cardId, chatId, askedAt };
        questionCards.set(key, pending);
        audit("feishu.approval.ask", {
          agentId, requestId: request.id, chatId, cardId, tool: request.name,
          requestKind: request.kind, title: request.title ?? null,
          what: describePermission(request), input: request.input ?? null, askedAt: iso(askedAt),
        });
        // The request may have closed while the card was being sent.
        const after = await paseo.agents.ref(agentId).refresh().catch(() => null);
        if (!after?.agent.pendingPermissions.some((open) => open.id === request.id)) {
          questionCards.delete(key);
          orphan(cardId).draw(() => staleApprovalCard());
        }
      } catch (error) {
        log(`send question ${request.id} to ${chatId}: ${describe(error)}`);
      }
      return;
    }
    if (!run) {
      // A turn whose card is still going out keeps the request for its run.
      const claim = claims.get(event.agent.id);
      if (claim && claim.ended === null) claim.pending.set(request.id, { request, askedAt, notice: null });
      else if (!claim) watchUnattended(event.agent.id, request);
      return;
    }
    run.pending.set(request.id, { request, askedAt, notice: null });
    auditAsk(run, request, askedAt);
    redraw(run);
  }

  /** A button on a waiting card: someone allowed or denied a request from Feishu. */
  async function onCardAction(event: Record<string, unknown>): Promise<void> {
    const letIn = letInOf(event);
    if (letIn) return onLetIn(event, letIn);
    const questionTarget = parseQuestionButtonName(text(event.action_name) ?? "");
    if (questionTarget) return onQuestionAction(event, questionTarget);
    const target = parseButtonName(text(event.action_name) ?? "");
    if (!target) {
      // A click this plugin cannot place was once dropped without a word, and a button that
      // did nothing looked broken with nothing in the log to say why.
      log(
        `card action not understood: tag=${text(event.action_tag) ?? "-"} name=${text(event.action_name) ?? "-"} value=${(text(event.action_value) ?? "-").slice(0, 200)}`,
      );
      return;
    }
    const operator = text(event.operator_id);
    const cardId = text(event.message_id);
    const chatId = text(event.chat_id);
    if (stopped || !target || !operator || !cardId || !chatId) return;
    const eventId = text(event.event_id);
    if (eventId) {
      if (seenActions.has(eventId)) return;
      remember(seenActions, eventId);
    }
    const { agentId, requestId } = target;
    const key = answerKey(agentId, requestId);
    const refuse = (why: string) => {
      log(`refused ${operator}'s answer to ${requestId} on agent ${agentId}: ${why}`);
      audit("feishu.approval.refused", { agentId, requestId, chatId, cardId, operator, why });
    };

    const settings = await readSettings();
    if (!settings) return refuse("settings are invalid");
    // Whoever may give the agent work may answer it; nobody else.
    if (!settings.senders.includes(operator)) return refuse("not in senders");
    if (answers.has(key)) return refuse("an answer is already on its way");

    // Paseo, not this plugin's memory, says whether the request is still open: the card may be
    // older than a plugin restart, or the request may have been answered in Paseo meanwhile.
    const live = await paseo.agents
      .ref(agentId)
      .refresh()
      .catch(() => null);
    const agent = live?.agent;
    if (!agent || agent.archivedAt) return refuse("the agent is gone");
    if (agent.labels[CHAT_LABEL] !== chatId) return refuse("the card is not in the agent's chat");
    const request = agent.pendingPermissions.find((open) => open.id === requestId);
    const run = runs.get(agentId);
    if (!request) {
      refuse("the request is no longer open");
      // Whatever the card still shows is out of date.
      if (run) redraw(run);
      else if (!settled.has(cardId)) orphan(cardId).draw(() => staleApprovalCard());
      return;
    }
    const action = permissionActions(request)[target.action];
    if (!action) return refuse(`there is no choice ${target.action}`);
    const reason = action.behavior === "deny" ? reasonFrom(event.form_value, target.form) : null;
    const pending = run?.pending.get(requestId);
    const answer: Answer = {
      agentId,
      requestId,
      cardId,
      chatId,
      operator,
      action,
      reason,
      what: describePermission(request),
      askedAt: pending?.askedAt ?? null,
      timer: setTimeout(
        () => fail(key, "Paseo 没有确认这个回答"),
        CONFIRM_MS,
      ).unref(),
    };
    answers.set(key, answer);
    audit("feishu.approval.answer", {
      agentId,
      requestId,
      chatId,
      cardId,
      operator,
      actionId: action.id,
      behavior: action.behavior,
      reason,
    });
    if (run && pending) {
      pending.notice = null;
      redraw(run);
    }
    try {
      await paseo.agents.ref(agentId).respondToPermission({
        requestId,
        response: permissionResponse(action, reason),
      });
    } catch (error) {
      fail(key, `没能提交给 Paseo：${describe(error)}`);
    }
  }

  async function onQuestionAction(
    event: Record<string, unknown>,
    target: { agentId: string; requestId: string },
  ): Promise<void> {
    const operator = text(event.operator_id);
    const cardId = text(event.message_id);
    const chatId = text(event.chat_id);
    if (stopped || !operator || !cardId || !chatId) return;
    const eventId = text(event.event_id);
    if (eventId) {
      if (seenActions.has(eventId)) return;
      remember(seenActions, eventId);
    }
    const { agentId, requestId } = target;
    const key = answerKey(agentId, requestId);
    const refuse = (why: string) => {
      log(`refused ${operator}'s answer to question ${requestId} on agent ${agentId}: ${why}`);
      audit("feishu.approval.refused", { agentId, requestId, chatId, cardId, operator, why });
    };
    const settings = await readSettings();
    if (!settings) return refuse("settings are invalid");
    if (!settings.senders.includes(operator)) return refuse("not in senders");
    if (questionAnswers.has(key)) return refuse("an answer is already on its way");
    const live = await paseo.agents.ref(agentId).refresh().catch(() => null);
    const agent = live?.agent;
    if (!agent || agent.archivedAt) return refuse("the agent is gone");
    if (agent.labels[CHAT_LABEL] !== chatId) return refuse("the card is not in the agent's chat");
    const request = agent.pendingPermissions.find((open) => open.id === requestId);
    if (!request || request.kind !== "question") {
      refuse("the question is no longer open");
      orphan(cardId).draw(() => staleApprovalCard());
      return;
    }
    const parsed = questionResponse(request, event.form_value);
    if ("error" in parsed) {
      refuse(parsed.error);
      // Leave the form untouched so Feishu keeps the values the person just entered.
      await lark.reply(cardId, questionInputErrorCard(parsed.error)).catch((error: unknown) =>
        log(`reply to invalid question answer ${requestId}: ${describe(error)}`));
      return;
    }
    const pending = questionCards.get(key) ?? { request, cardId, chatId, askedAt: now() };
    questionCards.set(key, pending);
    const answer: QuestionAnswer = {
      pending, operator, summary: parsed.summary, response: parsed.response,
      timer: setTimeout(() => failQuestion(key, "Paseo 没有确认这个回答"), CONFIRM_MS).unref(),
    };
    questionAnswers.set(key, answer);
    audit("feishu.approval.answer", {
      agentId, requestId, chatId, cardId, operator,
      actionId: null, behavior: "allow", answer: parsed.summary,
    });
    orphan(cardId).draw(() => questionCard(agentId, request, { submitting: true }));
    try {
      await paseo.agents.ref(agentId).respondToPermission({ requestId, response: parsed.response });
    } catch (error) {
      failQuestion(key, `没能提交给 Paseo：${describe(error)}`);
    }
  }

  function failQuestion(key: string, why: string): void {
    const answer = questionAnswers.get(key);
    if (!answer) return;
    clearTimeout(answer.timer);
    questionAnswers.delete(key);
    const { pending, operator } = answer;
    const [agentId, requestId] = key.split("\n");
    audit("feishu.approval.error", {
      agentId, requestId, chatId: pending.chatId, cardId: pending.cardId,
      operator, actionId: null, why,
    });
    log(`answer to question ${requestId} on agent ${agentId}: ${why}`);
    orphan(pending.cardId).draw(() => questionCard(agentId!, pending.request, { notice: why }));
  }

  /** An answer from a card that Paseo did not take: say so on the card and let it be tried again. */
  function fail(key: string, why: string): void {
    const answer = answers.get(key);
    if (!answer) return;
    clearTimeout(answer.timer);
    answers.delete(key);
    log(`answer to ${answer.requestId} on agent ${answer.agentId}: ${why}`);
    audit("feishu.approval.error", {
      agentId: answer.agentId,
      requestId: answer.requestId,
      chatId: answer.chatId,
      cardId: answer.cardId,
      operator: answer.operator,
      actionId: answer.action.id,
      why,
    });
    const run = runs.get(answer.agentId);
    const pending = run?.pending.get(answer.requestId);
    if (run && pending) {
      pending.notice = why;
      redraw(run);
    } else if (!settled.has(answer.cardId)) {
      orphan(answer.cardId).draw(() => answerFailedCard(why));
    }
  }

  function onPermissionResolved(event: Event<"agent.permission_resolved">): void {
    const agentId = event.agent.id;
    const { requestId, resolution } = event;
    const key = answerKey(agentId, requestId);
    const question = questionCards.get(key);
    const questionAnswer = questionAnswers.get(key);
    if (question || questionAnswer) {
      if (questionAnswer) {
        clearTimeout(questionAnswer.timer);
        questionAnswers.delete(key);
      }
      questionCards.delete(key);
      const pending = question ?? questionAnswer!.pending;
      const byCard = questionAnswer && resolution.behavior === "allow" &&
        JSON.stringify(resolution.updatedInput?.answers) ===
          JSON.stringify(questionAnswer.response.behavior === "allow" ? questionAnswer.response.updatedInput?.answers : null);
      const decidedAt = now();
      audit("feishu.approval.decision", {
        agentId, requestId, chatId: pending.chatId,
        outcome: resolution.behavior === "allow" ? "allowed" : "denied",
        approved: resolution.behavior === "allow", actionId: null,
        askedAt: iso(pending.askedAt), decidedAt: iso(decidedAt),
        waitedMs: decidedAt - pending.askedAt,
        reason: resolution.behavior === "deny" ? (resolution.message ?? null) : null,
        by: byCard ? `feishu:${questionAnswer.operator}` : UNATTRIBUTED,
      });
      const answerText = resolution.behavior === "deny" ? "这个提问已取消" :
        byCard ? questionAnswer.summary : "已在 Paseo 里处理";
      orphan(pending.cardId).draw(() => questionCard(agentId, pending.request, {
        answered: answerText, denied: resolution.behavior === "deny",
      }));
      return;
    }
    const claim = claims.get(agentId);
    if (claim) {
      claim.pending.delete(requestId);
      claim.resolved.add(requestId);
    }
    const answer = answers.get(key);
    if (answer) {
      clearTimeout(answer.timer);
      answers.delete(key);
    }
    const run = runs.get(agentId);
    const pending = run?.pending.get(requestId);
    if (!pending && !answer) return;

    // Paseo does not say who answered. It was the card's answer if it made the same choice.
    const byCard = answer && resolution.selectedActionId === answer.action.id ? answer : null;
    const askedAt = pending?.askedAt ?? answer?.askedAt ?? null;
    const decidedAt = now();
    const waitedMs = askedAt === null ? null : decidedAt - askedAt;
    const outcome = resolution.behavior === "allow" ? "allowed" : "denied";
    const chosen = pending
      ? permissionActions(pending.request).find((action) => action.id === resolution.selectedActionId)
      : undefined;
    const label = byCard?.action.label ?? chosen?.label ?? (outcome === "allowed" ? "允许" : "拒绝");
    const what = pending ? describePermission(pending.request) : answer!.what;
    const line = decisionLine({ outcome, label, what, operator: byCard?.operator ?? null, waitedMs });
    audit("feishu.approval.decision", {
      agentId,
      requestId,
      chatId: run?.chatId ?? answer?.chatId ?? null,
      outcome,
      approved: outcome === "allowed",
      actionId: resolution.selectedActionId ?? null,
      askedAt: iso(askedAt),
      decidedAt: iso(decidedAt),
      waitedMs,
      reason: resolution.behavior === "deny" ? (resolution.message ?? null) : null,
      by: byCard ? `feishu:${byCard.operator}` : UNATTRIBUTED,
    });

    if (run && pending) {
      run.pending.delete(requestId);
      run.decisions.push(line);
      redraw(run);
    } else if (answer && !settled.has(answer.cardId)) {
      orphan(answer.cardId).draw(() => answeredCard(line));
    }
  }

  // Cards whose last state is already on its way are left to land.
  function stop(): void {
    stopped = true;
    if (ticker) clearInterval(ticker);
    ticker = null;
    for (const answer of answers.values()) clearTimeout(answer.timer);
    answers.clear();
    for (const answer of questionAnswers.values()) clearTimeout(answer.timer);
    questionAnswers.clear();
    questionCards.clear();
    for (const timer of unattended.values()) clearTimeout(timer);
    unattended.clear();
    for (const run of runs.values()) {
      run.unfollow?.();
      run.painter.stop();
    }
    runs.clear();
    claims.clear();
    for (const queue of queues.values()) for (const turn of queue) turn.painter.stop();
    queues.clear();
    for (const painter of orphans.values()) painter.stop();
    orphans.clear();
  }

  return {
    onMessage,
    onCardAction,
    onTurnStarted,
    onTurnEnded,
    onPermissionRequested,
    onPermissionResolved,
    /** Redraws running cards whose clock is due; runs on a timer, exposed for tests. */
    heartbeat,
    stop,
  };
}

function answerKey(agentId: string, requestId: string): string {
  return `${agentId}\n${requestId}`;
}

/** Whether two turn IDs can name the same turn; a missing one matches any. */
function sameTurn(left: string | null, right: string | null): boolean {
  return left === null || right === null || left === right;
}

function iso(ms: number | null): string | null {
  return ms === null ? null : new Date(ms).toISOString();
}

export type Dispatcher = ReturnType<typeof createDispatcher>;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

function remember(seen: Set<string>, id: string): void {
  seen.add(id);
  if (seen.size > REMEMBERED_MESSAGES) {
    const oldest = seen.values().next().value;
    if (oldest !== undefined) seen.delete(oldest);
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
