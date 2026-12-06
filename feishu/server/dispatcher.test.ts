import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { afterEach, test } from "node:test";
import type {
  AgentPermissionRequest,
  AgentPermissionResponse,
  AgentTimelineItem,
} from "@getpaseo/protocol/agent-types";
import { decisionLine, questionCard, truncateBytes } from "./cards";
import { createDispatcher, heartbeatMs, lastResetAt, type Lark, type Stranger } from "./dispatcher";
import { stripMentions, type Incoming } from "./inbound";
import { memoryPeople, type People } from "./people";
import { parseButtonName, requestDetail } from "./permissions";
import { questionButtonName, questionResponse, questionsOf } from "./questions";
import { settingsDefinition, type Settings } from "../shared/settings";
import { describePermission, finalAnswer, type TimelineEntry } from "./timeline";

const SENDER = "ou_allowed";
const CHAT = "oc_routed";

const settings: Settings = {
  larkCli: "lark-cli",
  profile: "test",
  senders: [SENDER],
  routes: [
    {
      chatId: CHAT,
      name: "",
      cwd: "/work",
      provider: "claude/claude-sonnet-5",
      modeId: "default",
      instructions: "",
      claudeMd: false,
      replyWithoutMention: false,
      dailyReset: "",
    },
  ],
  auditDir: "",
};

function message(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    message_id: "om_1",
    chat_id: CHAT,
    sender_id: SENDER,
    sender_type: "user",
    content: "查一下今天的构建",
    ...overrides,
  };
}

const dispatchers: Array<{ stop(): void }> = [];
afterEach(() => {
  for (const dispatcher of dispatchers.splice(0)) dispatcher.stop();
});

interface FakeAgent {
  id: string;
  workspaceId: string;
  provider: string;
  labels: Record<string, string>;
  status: "idle" | "running";
  archivedAt: string | null;
  createdAt: string;
  order: number;
  pendingPermissions: AgentPermissionRequest[];
  cwd?: string;
  title?: string | null;
}

/** Stands in for Paseo's agent registry; share one between harnesses to model a restart. */
function registry() {
  const agents = new Map<string, FakeAgent>();
  const workspaces = new Map<string, string>();
  const created: Array<Record<string, unknown>> = [];
  const sends: Array<{ agentId: string; text: string; images?: unknown }> = [];
  const responses: Array<{ agentId: string; requestId: string; response: AgentPermissionResponse }> = [];
  // Live timeline listeners, one per followed agent.
  const streams = new Map<string, (event: unknown) => void>();
  // Called while a prompt is on its way to the agent, before the send returns.
  const onSend = null as ((agentId: string) => void) | null;
  // Each agent's history, as timeline.refetch returns it.
  const timelines = new Map<string, AgentTimelineItem[]>();
  // The same with each entry's turn, for an agent whose history spans several turns.
  const entries = new Map<string, TimelineEntry[]>();
  return { agents, workspaces, created, sends, responses, streams, timelines, entries, respondFails: false, onSend };
}

interface Sent {
  op: "reply" | "send" | "patch";
  id: string;
  title: string;
  subtitle?: string;
  /** The key a new message was sent with. */
  uuid?: string;
  /** The card's first element, which is always markdown. */
  body: string;
  card: object;
}

function harness(
  options: {
    settings?: Settings | null;
    createFails?: boolean;
    paseo?: ReturnType<typeof registry>;
    readIncoming?: (event: Record<string, unknown>, options?: { command?: RegExp }) => Promise<Incoming>;
    botId?: () => Promise<string | null>;
    people?: People;
    clock?: number;
    unattendedMs?: number;
  } = {},
) {
  const paseo = options.paseo ?? registry();
  const sent: Sent[] = [];
  const logs: string[] = [];
  const audits: Array<{ kind: string } & Record<string, unknown>> = [];
  const strangers: Stranger[] = [];
  let cards = 0;
  let clock = options.clock ?? 0;
  const record = (op: "reply" | "send" | "patch", id: string, card: object, uuid?: string) => {
    const view = card as {
      header: { title: { content: string }; subtitle?: { content: string } };
      body: { elements: Array<{ content: string }> };
    };
    sent.push({
      op,
      id,
      title: view.header.title.content,
      ...(view.header.subtitle ? { subtitle: view.header.subtitle.content } : {}),
      ...(uuid ? { uuid } : {}),
      body: view.body.elements[0].content ?? "",
      card,
    });
  };
  // Calls held back until `release`, to line an event up against a call still on its way.
  const hold = { refresh: false, send: false };
  const waiters: Array<() => void> = [];
  const gate = async (kind: "refresh" | "send") => {
    if (hold[kind]) await new Promise<void>((resolve) => waiters.push(resolve));
  };
  const faults = { sendFails: false };
  const told: Array<{ openId: string; title: string; body: string; uuid?: string }> = [];
  const lark: Lark = {
    async reply(messageId, card) {
      record("reply", messageId, card);
      cards += 1;
      return `om_card${cards}`;
    },
    async send(chatId, card, uuid) {
      await gate("send");
      if (faults.sendFails) throw new Error("bot is not in the chat");
      record("send", chatId, card, uuid);
      cards += 1;
      return `om_card${cards}`;
    },
    async sendToUser(openId, card, uuid) {
      const view = card as { header: { title: { content: string } }; body: { elements: Array<{ content: string }> } };
      told.push({ openId, title: view.header.title.content, body: view.body.elements[0].content ?? "", ...(uuid ? { uuid } : {}) });
      return "om_told";
    },
    async patch(cardId, card) {
      record("patch", cardId, card);
    },
  };
  const createAgent = async (input: Record<string, unknown>, workspaceId: string) => {
    paseo.created.push(input);
    if (options.createFails) throw new Error("provider is not installed");
    const id = String(input.agentId);
    paseo.agents.set(id, {
      id,
      workspaceId,
      provider: "claude",
      labels: input.labels as Record<string, string>,
      status: "idle",
      archivedAt: null,
      createdAt: new Date(clock).toISOString(),
      order: paseo.agents.size,
      pendingPermissions: [],
    });
    return { id };
  };
  const agents = {
    create: async (input: Record<string, unknown>) => createAgent(input, "wks_legacy"),
    list: async (input: { filter: { labels: Record<string, string> }; page: { limit: number } }) => {
      const matches = [...paseo.agents.values()]
        .filter((agent) => agent.archivedAt === null)
        .filter((agent) =>
          Object.entries(input.filter.labels).every(([key, value]) => agent.labels[key] === value),
        )
        .sort((left, right) => right.order - left.order)
        .slice(0, input.page.limit);
      return { entries: matches.map((agent) => ({ agent })) };
    },
    ref: (id: string) => ({
      refresh: async () => {
        await gate("refresh");
        const agent = paseo.agents.get(id);
        return agent ? { agent } : null;
      },
      send: async (text: string, sendOptions?: { images?: unknown }) => {
        paseo.sends.push({ agentId: id, text, ...(sendOptions?.images ? { images: sendOptions.images } : {}) });
        paseo.onSend?.(id);
        const agent = paseo.agents.get(id);
        if (agent) agent.status = "running";
      },
      archive: async () => {
        const agent = paseo.agents.get(id);
        if (!agent) throw new Error(`no agent ${id}`);
        agent.archivedAt = new Date(clock).toISOString();
        return { archivedAt: agent.archivedAt };
      },
      respondToPermission: async (input: { requestId: string; response: AgentPermissionResponse }) => {
        if (paseo.respondFails) throw new Error("daemon went away");
        paseo.responses.push({ agentId: id, ...input });
      },
      timeline: {
        refetch: async () => ({
          entries: paseo.entries.get(id) ?? (paseo.timelines.get(id) ?? []).map((item) => ({ item })),
        }),
        subscribe: (handler: (event: unknown) => void) => {
          paseo.streams.set(id, handler);
          return Object.assign(() => paseo.streams.delete(id), { ready: Promise.resolve() });
        },
      },
    }),
  };
  const workspaces = {
    forChat: async (chatId: string) => {
      let workspaceId = paseo.workspaces.get(chatId);
      if (!workspaceId) {
        workspaceId = `wks_${chatId}`;
        paseo.workspaces.set(chatId, workspaceId);
      }
      return { id: workspaceId, agents: { create: (input: Record<string, unknown>) => createAgent(input, workspaceId) } };
    },
  };
  const dispatcher = createDispatcher({
    paseo: { agents } as never,
    workspaces: workspaces as never,
    lark,
    readSettings: async () => (options.settings === undefined ? settings : options.settings),
    log: (line) => logs.push(line),
    audit: (kind, fields) => audits.push({ kind, ...fields }),
    now: () => clock,
    paintIntervalMs: 0,
    ...(options.unattendedMs !== undefined ? { unattendedMs: options.unattendedMs } : {}),
    ...(options.readIncoming ? { readIncoming: options.readIncoming } : {}),
    ...(options.botId ? { botId: options.botId } : {}),
    ...(options.people ? { people: options.people } : {}),
    onStranger: (stranger) => strangers.push(stranger),
  });
  dispatchers.push(dispatcher);
  // Card patches are chained on promises; let them drain before asserting.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  /** Ends the agent's current turn with `answer`, as Paseo's turn_ended hook would. */
  const end = async (agentId: string, answer: string) => {
    const fake = paseo.agents.get(agentId);
    if (fake) fake.status = "idle";
    paseo.timelines.set(agentId, [
      { type: "user_message", text: "q" },
      { type: "assistant_message", text: answer },
    ]);
    dispatcher.onTurnEnded({ agent: agent(agentId), turnId: null, outcome: { kind: "completed" }, timeline: [] });
    await settle();
  };
  /** A turn starts that no Feishu message sent, as Paseo's turn_started hook reports it. */
  const begin = (agentId: string, turnId: string | null = "autonomous-1", parentAgentId: string | null = null) => {
    const fake = paseo.agents.get(agentId);
    if (fake) fake.status = "running";
    return dispatcher.onTurnStarted({ agent: { ...agent(agentId), parentAgentId }, turnId });
  };
  /** Lets every held call go on, and what follows from them land. */
  const release = async () => {
    hold.refresh = false;
    hold.send = false;
    for (const waiter of waiters.splice(0)) waiter();
    await settle();
    await settle();
  };
  /** The agent asks for permission: Paseo holds the request open and the hook fires. */
  const ask = async (agentId: string, request: AgentPermissionRequest) => {
    paseo.agents.get(agentId)?.pendingPermissions.push(request);
    await dispatcher.onPermissionRequested({ agent: agent(agentId), request });
    await settle();
  };
  /** Paseo settles a request, whoever answered it. */
  const resolve = async (agentId: string, requestId: string, resolution: AgentPermissionResponse) => {
    const fake = paseo.agents.get(agentId);
    if (fake) fake.pendingPermissions = fake.pendingPermissions.filter((open) => open.id !== requestId);
    dispatcher.onPermissionResolved({ agent: agent(agentId), requestId, resolution });
    await settle();
  };
  /** Someone presses a button, as lark-cli's card.action.trigger line describes it. */
  let events = 0;
  const click = async (
    name: string,
    input: { operator?: string; chatId?: string; cardId?: string; reason?: string; form?: Record<string, unknown> } = {},
  ) => {
    events += 1;
    const form = parseButtonName(name)?.form ?? 0;
    await dispatcher.onCardAction({
      event_id: `ev_${events}`,
      operator_id: input.operator ?? SENDER,
      message_id: input.cardId ?? "om_card1",
      chat_id: input.chatId ?? CHAT,
      action_tag: "button",
      action_name: name,
      form_value: JSON.stringify(input.form ?? { [`reason${form}`]: input.reason ?? "" }),
    });
    await settle();
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  /** The agent's live timeline shows `item`, as Paseo streams it. */
  const stream = async (agentId: string, item: AgentTimelineItem) => {
    paseo.streams.get(agentId)?.({ agentId, event: { type: "timeline", item, provider: "claude" } });
    await settle();
  };
  return {
    dispatcher,
    paseo,
    created: paseo.created,
    sent,
    told,
    logs,
    audits,
    settle,
    end,
    begin,
    hold,
    release,
    faults,
    ask,
    resolve,
    click,
    advance,
    stream,
    strangers,
  };
}

/** Every button on a card, in order, with the name it sends back. */
function buttons(card: object): Array<{ name: string; label: string; type: string }> {
  const found: Array<{ name: string; label: string; type: string }> = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node === null || typeof node !== "object") return;
    const element = node as Record<string, unknown>;
    if (element.tag === "button") {
      found.push({
        name: String(element.name),
        label: String((element.text as { content: string }).content),
        type: String(element.type),
      });
    }
    Object.values(element).forEach(walk);
  };
  walk(card);
  return found;
}

const push: AgentPermissionRequest = {
  id: "toolu_push",
  provider: "claude",
  name: "Bash",
  kind: "tool",
  input: { command: "git push origin next" },
  detail: { type: "shell", command: "git push origin next" },
};

/** Starts a run and has its agent ask for `request`; returns the agent's ID. */
async function waiting(h: ReturnType<typeof harness>, request = push): Promise<string> {
  await h.dispatcher.onMessage(message());
  const agentId = String(h.created[0].agentId);
  await h.ask(agentId, request);
  return agentId;
}

function agent(id: string) {
  return { id, workspaceId: null, parentAgentId: null, provider: "claude", cwd: "/work", title: null };
}

test("a sender outside the allowlist is told so once, and starts nothing", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ sender_id: "ou_stranger" }));
  assert.equal(h.created.length, 0);
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].title, "还不能用");
  // A single chat has no admin in it to press a button.
  assert.equal(buttons(h.sent[0].card).length, 0);
  // Not again on every message.
  await h.dispatcher.onMessage(message({ message_id: "om_2", sender_id: "ou_stranger" }));
  assert.equal(h.sent.length, 1);
  // The operator reads both IDs off this line to allow the sender and route the chat.
  assert.match(h.logs.join("\n"), /from ou_stranger in oc_routed: not in senders/);
});

test("invalid settings admit nobody", async () => {
  const h = harness({ settings: null });
  await h.dispatcher.onMessage(message());
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.created, []);
});

test("messages from bots are ignored", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ sender_type: "bot" }));
  assert.deepEqual(h.sent, []);
});

test("an allowed sender in an unrouted chat is told the chat_id and starts nothing", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ chat_id: "oc_elsewhere" }));
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].op, "reply");
  assert.match(h.sent[0].body, /oc_elsewhere/);
  assert.deepEqual(h.created, []);
});

test("a routed message walks one card from received to done", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  await h.settle();
  assert.equal(h.created.length, 1);
  const input = h.created[0];
  assert.equal(input.cwd, undefined);
  assert.equal(h.paseo.agents.get(String(input.agentId))?.workspaceId, `wks_${CHAT}`);
  assert.equal(input.idempotencyKey, "feishu:om_1");
  const config = input.config as Record<string, unknown>;
  assert.equal(config.provider, "claude/claude-sonnet-5");
  assert.equal(config.modeId, "default");
  assert.match(String(config.systemPrompt), /飞书单聊/);
  // Created first and then sent the message, so the card can follow the turn from its start.
  assert.equal(input.prompt, undefined);
  assert.deepEqual(h.paseo.sends, [{ agentId: String(input.agentId), text: "查一下今天的构建" }]);

  const timeline: AgentTimelineItem[] = [
    { type: "user_message", text: "查一下今天的构建" },
    { type: "assistant_message", text: "我先看看。" },
    {
      type: "tool_call",
      callId: "1",
      name: "Bash",
      status: "completed",
      detail: { type: "unknown", input: null, output: null },
      error: null,
    },
    { type: "assistant_message", text: "构建全部", messageId: "m2" },
    { type: "assistant_message", text: "通过。", messageId: "m2" },
  ];
  h.paseo.timelines.set(String(input.agentId), timeline);
  h.dispatcher.onTurnEnded({
    agent: agent(String(input.agentId)),
    turnId: null,
    outcome: { kind: "completed" },
    timeline: [],
  });
  await h.settle();

  assert.deepEqual(
    h.sent.map((entry) => [entry.op, entry.id, entry.title.split(" ")[0]]),
    [
      ["reply", "om_1", "已接收"],
      ["patch", "om_card1", "进行中"],
      ["patch", "om_card1", "完成"],
    ],
  );
  assert.match(h.sent[2].body, /^构建全部通过。/);
});

test("a permission request turns the card orange until it is resolved", async () => {
  const h = harness();
  const agentId = await waiting(h);
  await h.resolve(agentId, push.id, { behavior: "allow" });
  const titles = h.sent.map((entry) => entry.title.split(" ")[0]);
  assert.deepEqual(titles, ["已接收", "进行中", "等待审批", "进行中"]);
  assert.match(JSON.stringify(h.sent[2].card), /git push origin next/);
});

test("the waiting card offers Paseo's choices, with a reason for denying", async () => {
  const h = harness();
  const agentId = await waiting(h);
  const card = h.sent.at(-1)!.card;
  assert.deepEqual(
    buttons(card).map(({ label, type }) => [label, type]),
    [
      ["拒绝", "danger"],
      ["允许", "primary_filled"],
    ],
  );
  assert.deepEqual(parseButtonName(buttons(card)[1].name), {
    form: 0,
    action: 1,
    agentId,
    requestId: push.id,
  });
  assert.match(JSON.stringify(card), /"tag":"input","name":"reason0"/);
});

test("an allowed sender approves from the card and the card says who did", async () => {
  const h = harness();
  const agentId = await waiting(h);
  h.advance(12_000);
  await h.click(buttons(h.sent.at(-1)!.card)[1].name);
  assert.deepEqual(h.paseo.responses, [
    { agentId, requestId: push.id, response: { behavior: "allow", selectedActionId: "accept" } },
  ]);
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /正在提交/);
  assert.deepEqual(buttons(h.sent.at(-1)!.card), []);

  await h.resolve(agentId, push.id, { behavior: "allow", selectedActionId: "accept" });
  const done = h.sent.at(-1)!;
  assert.equal(done.title.split(" ")[0], "进行中");
  assert.match(JSON.stringify(done.card), /<person id='ou_allowed'/);
  assert.match(JSON.stringify(done.card), /12 秒/);
  const decision = h.audits.find((entry) => entry.kind === "feishu.approval.decision")!;
  assert.equal(decision.by, "feishu:ou_allowed");
  assert.equal(decision.outcome, "allowed");
  assert.equal(decision.waitedMs, 12_000);
  assert.deepEqual(
    h.audits.map((entry) => entry.kind),
    ["feishu.approval.ask", "feishu.approval.answer", "feishu.approval.decision"],
  );
});

test("a denial carries the reason typed on the card to the agent", async () => {
  const h = harness();
  await waiting(h);
  await h.click(buttons(h.sent.at(-1)!.card)[0].name, { reason: "  先别推，等评审  " });
  assert.deepEqual(h.paseo.responses[0].response, {
    behavior: "deny",
    selectedActionId: "reject",
    message: "Denied by user: 先别推，等评审",
  });
});

test("nobody outside senders can answer, and the card does not change", async () => {
  const h = harness();
  await waiting(h);
  const before = h.sent.length;
  await h.click(buttons(h.sent.at(-1)!.card)[1].name, { operator: "ou_stranger" });
  assert.equal(h.paseo.responses.length, 0);
  assert.equal(h.sent.length, before);
  assert.deepEqual(h.audits.at(-1), {
    kind: "feishu.approval.refused",
    agentId: String(h.created[0].agentId),
    requestId: push.id,
    chatId: CHAT,
    cardId: "om_card1",
    operator: "ou_stranger",
    why: "not in senders",
  });
});

test("a card in another chat cannot answer the agent", async () => {
  const h = harness();
  await waiting(h);
  await h.click(buttons(h.sent.at(-1)!.card)[1].name, { chatId: "oc_elsewhere" });
  assert.deepEqual(h.paseo.responses, []);
  assert.equal(h.audits.at(-1)?.why, "the card is not in the agent's chat");
});

test("a second click while the first answer is on its way sends nothing", async () => {
  const h = harness();
  await waiting(h);
  const allow = buttons(h.sent.at(-1)!.card)[1].name;
  await h.click(allow);
  await h.click(allow);
  assert.equal(h.paseo.responses.length, 1);
  assert.equal(h.audits.at(-1)?.why, "an answer is already on its way");
});

test("a request answered in Paseo is recorded as such and cannot be answered again", async () => {
  const h = harness();
  const agentId = await waiting(h);
  const allow = buttons(h.sent.at(-1)!.card)[1].name;
  await h.resolve(agentId, push.id, { behavior: "deny", selectedActionId: "reject", message: "Denied by user" });
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /在 Paseo 里/);
  const decision = h.audits.find((entry) => entry.kind === "feishu.approval.decision")!;
  assert.equal(decision.outcome, "denied");
  assert.match(String(decision.by), /^paseo/);

  await h.click(allow);
  assert.deepEqual(h.paseo.responses, []);
  assert.equal(h.audits.at(-1)?.why, "the request is no longer open");
});

test("after a restart a card still answers its request, checked against Paseo", async () => {
  const shared = registry();
  const before = harness({ paseo: shared });
  const agentId = await waiting(before);
  const allow = buttons(before.sent.at(-1)!.card)[1].name;
  before.dispatcher.stop();

  const after = harness({ paseo: shared });
  await after.click(allow);
  assert.deepEqual(shared.responses.map((entry) => entry.requestId), [push.id]);
  await after.resolve(agentId, push.id, { behavior: "allow", selectedActionId: "accept" });
  const card = after.sent.at(-1)!;
  assert.equal(card.op, "patch");
  assert.equal(card.id, "om_card1");
  assert.equal(card.title, "已处理审批");
  assert.match(card.body, /<person id='ou_allowed'/);
});

test("an answer Paseo does not take is reported and can be tried again", async () => {
  const h = harness();
  await waiting(h);
  h.paseo.respondFails = true;
  await h.click(buttons(h.sent.at(-1)!.card)[1].name);
  const card = JSON.stringify(h.sent.at(-1)!.card);
  assert.match(card, /没能提交给 Paseo：daemon went away/);
  assert.equal(buttons(h.sent.at(-1)!.card).length, 2);
  assert.equal(h.audits.at(-1)?.kind, "feishu.approval.error");

  h.paseo.respondFails = false;
  await h.click(buttons(h.sent.at(-1)!.card)[1].name);
  assert.equal(h.paseo.responses.length, 1);
});

test("a request still open when the turn ends is recorded as never answered", async () => {
  const h = harness();
  const agentId = await waiting(h);
  h.dispatcher.onTurnEnded({
    agent: agent(agentId),
    turnId: null,
    outcome: { kind: "canceled", reason: "stopped in Paseo" },
    timeline: [],
  });
  await h.settle();
  assert.equal(h.sent.at(-1)?.title, "已取消");
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /没有处理/);
  assert.equal(h.audits.at(-1)?.outcome, "abandoned");
});

test("Claude questions get a separate card with choices and custom input", async () => {
  const h = harness();
  const agentId = await waiting(h, {
    id: "q1",
    provider: "claude",
    name: "AskUserQuestion",
    kind: "question",
    input: { questions: [{ header: "分支", question: "用哪个分支？", options: [
      { label: "main", description: "主分支" }, { label: "dev", description: "开发分支" },
    ] }] },
  });
  const sent = h.sent.at(-1)!;
  assert.equal(sent.op, "send");
  assert.equal(sent.title, "等待回答");
  assert.match(JSON.stringify(sent.card), /"tag":"checker","name":"choice0_0"/);
  assert.match(JSON.stringify(sent.card), /"tag":"checker","name":"choice0_1"/);
  assert.doesNotMatch(JSON.stringify(sent.card), /"tag":"select_static"/);
  assert.match(JSON.stringify(sent.card), /"tag":"input","name":"custom0"/);
  const name = questionButtonName(agentId, "q1");
  await h.click(name, { cardId: "om_card2", form: { choice0_0: false, choice0_1: true, custom0: "" } });
  assert.deepEqual(h.paseo.responses.at(-1)?.response, {
    behavior: "allow", updatedInput: { answers: { "分支": "dev" } },
  });
  await h.resolve(agentId, "q1", h.paseo.responses.at(-1)!.response);
  assert.equal(h.sent.at(-1)?.id, "om_card2");
  assert.equal(h.sent.at(-1)?.title, "已回答提问");
  assert.equal(h.audits.at(-1)?.by, `feishu:${SENDER}`);
});

test("Codex sync and async use their different answer keys; async survives turn end", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  const agentId = String(h.created[0].agentId);
  const sync: AgentPermissionRequest = {
    id: "qs", provider: "codex", name: "request_user_input", kind: "question",
    input: { questions: [{ header: "Target", question: "Deploy where?", options: [{ label: "stage" }] }] },
  };
  await h.ask(agentId, sync);
  await h.click(questionButtonName(agentId, "qs"), { cardId: "om_card2", form: { choice0_0: true } });
  assert.deepEqual(h.paseo.responses.at(-1)?.response, {
    behavior: "allow", updatedInput: { answers: { Target: "stage" } },
  });
  await h.resolve(agentId, "qs", h.paseo.responses.at(-1)!.response);
  await h.end(agentId, "done");
  const asyncQuestion: AgentPermissionRequest = {
    ...sync, id: "qa", name: "request_user_input_async",
    input: { questions: [{ header: "Target", question: "Deploy where?", options: [{ label: "prod" }] }] },
  };
  await h.ask(agentId, asyncQuestion);
  assert.equal(h.sent.at(-1)?.title, "等待回答");
  await h.click(questionButtonName(agentId, "qa"), { cardId: "om_card3", form: { choice0_0: true } });
  assert.deepEqual(h.paseo.responses.at(-1)?.response, {
    behavior: "allow", updatedInput: { answers: { "Question 1": "prod" } },
  });
});

test("a question card can still answer after plugin reload and a turn ending", async () => {
  const shared = registry();
  const before = harness({ paseo: shared });
  await before.dispatcher.onMessage(message());
  const agentId = String(before.created[0].agentId);
  const request: AgentPermissionRequest = {
    id: "async-reload", provider: "codex", name: "request_user_input_async", kind: "question",
    input: { questions: [{ question: "Choose?", options: [{ label: "yes" }] }] },
  };
  await before.ask(agentId, request);
  await before.end(agentId, "Turn finished");
  assert.equal(before.sent.at(-1)?.title.split(" ")[0], "完成");
  before.dispatcher.stop();

  const after = harness({ paseo: shared });
  await after.click(questionButtonName(agentId, request.id), {
    cardId: "om_card2", form: { choice0_0: true },
  });
  assert.deepEqual(shared.responses.at(-1)?.response, {
    behavior: "allow", updatedInput: { answers: { "Question 1": "yes" } },
  });
  await after.resolve(agentId, request.id, shared.responses.at(-1)!.response);
  assert.equal(after.sent.at(-1)?.id, "om_card2");
  assert.equal(after.sent.at(-1)?.title, "已回答提问");
});

test("invalid answers leave the original question form and its entered values untouched", async () => {
  const h = harness();
  const agentId = await waiting(h, {
    id: "q-invalid", provider: "claude", name: "AskUserQuestion", kind: "question",
    input: { questions: [{ header: "Pick", question: "Pick?", options: [{ label: "A" }] }] },
  });
  const cardId = "om_card2";
  await h.click(questionButtonName(agentId, "q-invalid"), {
    cardId, form: { choice0: "9", custom0: "typed" },
  });
  assert.equal(h.paseo.responses.length, 0);
  assert.equal(h.sent.filter((entry) => entry.op === "patch" && entry.id === cardId).length, 0);
  assert.equal(h.sent.at(-1)?.title, "回答未提交");
  await h.click(questionButtonName(agentId, "q-invalid"), {
    cardId, form: { custom0: "typed" },
  });
  assert.deepEqual(h.paseo.responses.at(-1)?.response, {
    behavior: "allow", updatedInput: { answers: { Pick: "typed" } },
  });
});

test("question answers require an admin, the right chat, and a live Paseo request", async () => {
  const h = harness();
  const agentId = await waiting(h, {
    id: "q-guard", provider: "claude", name: "AskUserQuestion", kind: "question",
    input: { questions: [{ header: "Choice", question: "Choose?", options: [{ label: "yes" }] }] },
  });
  const name = questionButtonName(agentId, "q-guard");
  await h.click(name, { cardId: "om_card2", operator: "ou_other", form: { choice0: "0" } });
  await h.click(name, { cardId: "om_card2", chatId: "oc_other", form: { choice0: "0" } });
  assert.equal(h.paseo.responses.length, 0);
  assert.equal(h.audits.at(-1)?.why, "the card is not in the agent's chat");
  await h.resolve(agentId, "q-guard", { behavior: "allow", updatedInput: { answers: { Choice: "no" } } });
  await h.click(name, { cardId: "om_card2", form: { choice0: "0" } });
  assert.equal(h.paseo.responses.length, 0);
  assert.equal(h.audits.at(-1)?.why, "the question is no longer open");
});

test("multiple questions support multi select and free text, with strict validation", () => {
  const request: AgentPermissionRequest = {
    id: "q", provider: "claude", name: "AskUserQuestion", kind: "question",
    input: { questions: [
      { header: "Features", question: "Which?", multiSelect: true,
        options: [{ label: "A" }, { label: "B" }] },
      { header: "Reason", question: "Why?" },
    ] },
  };
  assert.deepEqual(questionResponse(request, JSON.stringify({
    choice0_0: true, choice0_1: "true", custom0: "C", custom1: "  because  ",
  })), {
    response: { behavior: "allow", updatedInput: { answers: { Features: "A, B, C", Reason: "because" } } },
    summary: "1. A、B、C；2. because",
  });
  assert.deepEqual(questionResponse(request, JSON.stringify({ choice0: ["9"], custom1: "because" })), {
    error: "第 1 题的选项已失效，请重新选择",
  });
  assert.deepEqual(questionResponse(request, JSON.stringify({ choice0: ["0", "1"], custom1: "because" })), {
    response: { behavior: "allow", updatedInput: { answers: { Features: "A, B", Reason: "because" } } },
    summary: "1. A、B；2. because",
  });
  assert.deepEqual(questionResponse(request, JSON.stringify({ choice0: ["0"] })), {
    error: "请回答第 2 题",
  });
  const single = { ...request, input: { questions: [{
    header: "Choice", question: "Choose?", options: [{ label: "A" }],
  }] } };
  assert.deepEqual(questionResponse(single, JSON.stringify({ choice0: "0", custom0: "原因" })), {
    response: { behavior: "allow", updatedInput: { answers: { Choice: "A（补充：原因）" } } },
    summary: "1. A（补充：原因）",
  });
  assert.deepEqual(questionResponse(single, JSON.stringify({ choice0_0: true, custom0: "原因" })), {
    response: { behavior: "allow", updatedInput: { answers: { Choice: "A（补充：原因）" } } },
    summary: "1. A（补充：原因）",
  });
  const twoChoices = { ...single, input: { questions: [{
    header: "Choice", question: "Choose?", options: [{ label: "A" }, { label: "B" }],
  }] } };
  assert.deepEqual(questionResponse(twoChoices, JSON.stringify({ choice0_0: true, choice0_1: true })), {
    error: "第 1 题为单选，请只勾选一项",
  });
  assert.deepEqual(questionsOf({ ...request, provider: "opencode" as never }), []);
});

test("question cards stay under Feishu's patch size cap", () => {
  const request: AgentPermissionRequest = {
    id: "q", provider: "claude", name: "AskUserQuestion", kind: "question",
    input: { questions: Array.from({ length: 4 }, (_, index) => ({
      header: `Q${index}`, question: "问题".repeat(1000),
      options: Array.from({ length: 6 }, (_, option) => ({
        label: `${option}${"标签".repeat(100)}`, description: "描述".repeat(1000),
      })),
    })) },
  };
  assert.equal(questionsOf(request).length, 4);
  assert.ok(Buffer.byteLength(JSON.stringify(questionCard("agent", request)), "utf8") < 30_000);
  assert.deepEqual(questionsOf({ ...request, input: { questions: [{
    question: "Too many choices", options: Array.from({ length: 7 }, (_, index) => ({ label: String(index) })),
  }] } }), []);
});

test("several open requests each get their own form", async () => {
  const h = harness();
  const agentId = await waiting(h);
  await h.ask(agentId, { ...push, id: "toolu_second", input: { command: "rm -rf dist" }, detail: undefined });
  const names = buttons(h.sent.at(-1)!.card).map(({ name }) => parseButtonName(name));
  assert.deepEqual(
    names.map((target) => [target?.form, target?.requestId]),
    [
      [0, push.id],
      [0, push.id],
      [1, "toolu_second"],
      [1, "toolu_second"],
    ],
  );
  await h.click(buttons(h.sent.at(-1)!.card)[2].name, { reason: "别删" });
  assert.deepEqual(h.paseo.responses[0], {
    agentId,
    requestId: "toolu_second",
    response: { behavior: "deny", selectedActionId: "reject", message: "Denied by user: 别删" },
  });
});

test("agent text on a card can neither mention anyone nor link anywhere", async () => {
  const line = decisionLine({
    outcome: "allowed",
    label: "允许",
    what: "Bash: echo <at id=all></at> [点我](https://evil.example)",
    operator: null,
    waitedMs: null,
  });
  assert.ok(!line.includes("<at"));
  assert.ok(!line.includes("](https://"));

  const h = harness();
  await waiting(h, { ...push, detail: { type: "shell", command: "echo <at id=all></at>" } });
  // Command text sits in plain_text, which Feishu never parses.
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /"tag":"plain_text","content":"echo <at id=all><\/at>"/);
});

test("the detail shows what a tool would change", () => {
  assert.equal(
    requestDetail({
      id: "e",
      provider: "claude",
      name: "Edit",
      kind: "tool",
      detail: { type: "edit", filePath: "src/a.ts", unifiedDiff: "-old\n+new" },
    }),
    "src/a.ts\n\n-old\n+new",
  );
  assert.equal(
    requestDetail({
      id: "p",
      provider: "claude",
      name: "ExitPlanMode",
      kind: "plan",
      input: { plan: "1. 改配置\n2. 跑测试" },
    }),
    "1. 改配置\n2. 跑测试",
  );
});

test("a failed turn and a failed start both end on a red card", async () => {
  const turn = harness();
  await turn.dispatcher.onMessage(message());
  turn.dispatcher.onTurnEnded({
    agent: agent(String(turn.created[0].agentId)),
    turnId: null,
    outcome: { kind: "failed", error: { message: "rate limited" } },
    timeline: [],
  });
  await turn.settle();
  assert.equal(turn.sent.at(-1)?.title, "失败");
  assert.match(turn.sent.at(-1)?.body ?? "", /rate limited/);

  const start = harness({ createFails: true });
  await start.dispatcher.onMessage(message());
  await start.settle();
  assert.equal(start.sent.at(-1)?.title, "失败");
  assert.match(start.sent.at(-1)?.body ?? "", /provider is not installed/);
});

test("a redelivered message starts no second agent", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  await h.dispatcher.onMessage(message());
  assert.equal(h.created.length, 1);
});

test("later messages in a chat go to the same agent", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ message_id: "om_1", content: "记住：暗号是蓝鲸" }));
  const agentId = String(h.created[0].agentId);
  assert.deepEqual(h.created[0].labels, { source: "feishu", "feishu-chat": CHAT, "feishu-claude-md": "off" });
  await h.end(agentId, "记住了。");

  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "暗号是什么？" }));
  await h.settle();
  assert.equal(h.created.length, 1);
  assert.deepEqual(h.paseo.sends, [
    { agentId, text: "记住：暗号是蓝鲸" },
    { agentId, text: "暗号是什么？" },
  ]);
  await h.end(agentId, "蓝鲸。");
  assert.equal(h.sent.at(-1)?.title.split(" ")[0], "完成");
  assert.match(h.sent.at(-1)?.body ?? "", /^蓝鲸。/);
});

test("a message sent while the agent is busy waits for the turn to end", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const agentId = String(h.created[0].agentId);
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "顺便看看测试" }));
  await h.settle();
  assert.equal(h.paseo.sends.length, 1);
  assert.equal(h.sent.at(-1)?.title, "排队中");

  await h.end(agentId, "构建通过。");
  await h.settle();
  assert.deepEqual(h.paseo.sends.at(-1), { agentId, text: "顺便看看测试" });
});

test("a turn started in Paseo also makes the next Feishu message wait", async () => {
  const shared = registry();
  const first = harness({ paseo: shared });
  await first.dispatcher.onMessage(message({ message_id: "om_1" }));
  const agentId = String(shared.created[0].agentId);
  await first.end(agentId, "好了。");
  // Someone types into the same agent from the Paseo app.
  shared.agents.get(agentId)!.status = "running";
  await first.dispatcher.onMessage(message({ message_id: "om_2", content: "还在吗" }));
  await first.settle();
  assert.equal(shared.sends.length, 1);
  await first.end(agentId, "（Paseo 里那一轮的回答）");
  assert.deepEqual(shared.sends.at(-1), { agentId, text: "还在吗" });
});

test("/new starts a fresh agent that later messages go to", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const oldId = String(h.created[0].agentId);
  await h.end(oldId, "好了。");

  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "/new" }));
  assert.equal(h.created.length, 2);
  assert.equal(h.created[1].prompt, undefined);
  const newId = String(h.created[1].agentId);
  assert.equal(h.paseo.agents.get(newId)?.workspaceId, h.paseo.agents.get(oldId)?.workspaceId);
  assert.equal(h.sent.at(-1)?.title, "已开新会话");
  assert.match(h.sent.at(-1)?.body ?? "", /之前的会话已在 Paseo 里归档/);
  assert.notEqual(h.paseo.agents.get(oldId)?.archivedAt, null);

  await h.dispatcher.onMessage(message({ message_id: "om_3", content: "从头来" }));
  assert.deepEqual(h.paseo.sends.at(-1), { agentId: newId, text: "从头来" });
});

test("/new with text starts the fresh agent on that text", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ message_id: "om_1", content: "/new 换个话题" }));
  assert.equal(h.created.length, 1);
  assert.deepEqual(h.paseo.sends, [{ agentId: String(h.created[0].agentId), text: "换个话题" }]);
});

test("after a restart the chat finds its agent again through the label", async () => {
  const shared = registry();
  const before = harness({ paseo: shared });
  await before.dispatcher.onMessage(message({ message_id: "om_1" }));
  const agentId = String(shared.created[0].agentId);
  await before.end(agentId, "好了。");
  before.dispatcher.stop();

  const after = harness({ paseo: shared });
  await after.dispatcher.onMessage(message({ message_id: "om_2", content: "接着说" }));
  assert.equal(shared.created.length, 1);
  assert.deepEqual(shared.sends.at(-1), { agentId, text: "接着说" });
});

test("an archived conversation is not resumed", async () => {
  const shared = registry();
  const h = harness({ paseo: shared });
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const agentId = String(shared.created[0].agentId);
  await h.end(agentId, "好了。");
  shared.agents.get(agentId)!.archivedAt = "2026-09-23T00:00:00Z";

  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "新问题" }));
  assert.equal(shared.created.length, 2);
  assert.equal(shared.agents.get(String(shared.created[1].agentId))?.workspaceId, shared.agents.get(agentId)?.workspaceId);
  assert.deepEqual(shared.sends.at(-1), { agentId: String(shared.created[1].agentId), text: "新问题" });
  assert.equal(shared.sends.filter((sent) => sent.agentId === agentId).length, 1);
});

test("two quick first messages start one agent, not two", async () => {
  const h = harness();
  await Promise.all([
    h.dispatcher.onMessage(message({ message_id: "om_1", content: "第一句" })),
    h.dispatcher.onMessage(message({ message_id: "om_2", content: "第二句" })),
  ]);
  await h.settle();
  assert.equal(h.created.length, 1);
  assert.equal(h.sent.at(-1)?.title, "排队中");
});

test("events for agents this plugin did not start are ignored", async () => {
  const h = harness();
  h.dispatcher.onTurnEnded({
    agent: agent("someone-else"),
    turnId: null,
    outcome: { kind: "completed" },
    timeline: [],
  });
  await h.settle();
  assert.deepEqual(h.sent, []);
});

test("mention placeholders are removed from the request", () => {
  assert.equal(stripMentions("@_user_1 帮我看看", [{ key: "@_user_1" }]), "帮我看看");
  assert.equal(stripMentions("  没有提及  ", undefined), "没有提及");
});

test("the final answer falls back to all turn text when a tool call ends the turn", () => {
  assert.equal(
    finalAnswer([
      { item: { type: "user_message", text: "q" } },
      { item: { type: "assistant_message", text: "先看看" } },
      { item: { type: "todo", items: [] } },
    ]),
    "先看看",
  );
});

const toolCall = (callId: string): AgentTimelineItem => ({
  type: "tool_call",
  callId,
  name: "Agent",
  status: "completed",
  detail: { type: "unknown", input: null, output: null },
  error: null,
});

// As the history read on 2026-11-08: a Feishu message's turn starts a background subagent and
// ends with an answer; the subagent's tool call is updated in place, far back, when it is done,
// and the turn that follows (no message started it) adds only its reasoning and its answer.
const twoTurns: TimelineEntry[] = [
  { turnId: "foreground-turn-2", item: { type: "user_message", text: "对一下数据" } },
  { turnId: "foreground-turn-2", item: toolCall("agent-1") },
  { turnId: "foreground-turn-2", item: { type: "assistant_message", text: "网上那部分还在查，先说咱们的。\n\n- 一周 **6–7 个满窗口**", messageId: "m1" } },
  { turnId: "autonomous-turn-3", item: { type: "reasoning", text: "pulling it together" } },
  { turnId: "autonomous-turn-3", item: { type: "assistant_message", text: "**网上资料也查完了**，合起来看：", messageId: "m2" } },
];

test("the final answer of a turn no message started is that turn's text alone", () => {
  assert.equal(finalAnswer(twoTurns, "autonomous-turn-3"), "**网上资料也查完了**，合起来看：");
  assert.equal(
    finalAnswer(twoTurns, "foreground-turn-2"),
    "网上那部分还在查，先说咱们的。\n\n- 一周 **6–7 个满窗口**",
  );
});

test("without a turn ID, or one the history does not have, a user message is the boundary", () => {
  // Then the two turns cannot be told apart, but their answers are at least two paragraphs.
  const both = "网上那部分还在查，先说咱们的。\n\n- 一周 **6–7 个满窗口**\n\n**网上资料也查完了**，合起来看：";
  assert.equal(finalAnswer(twoTurns), both);
  assert.equal(finalAnswer(twoTurns, "autonomous-turn-9"), both);
});

test("separate assistant messages are separate paragraphs; one message's pieces stay joined", () => {
  assert.equal(
    finalAnswer([
      { item: { type: "user_message", text: "q" } },
      { item: { type: "assistant_message", text: "第一段结尾**加粗**", messageId: "a" } },
      { item: { type: "reasoning", text: "…" } },
      { item: { type: "assistant_message", text: "**第二段**开头", messageId: "b" } },
      { item: { type: "assistant_message", text: "接着写", messageId: "b" } },
      { item: { type: "assistant_message", text: "没有 ID 的一段" } },
    ]),
    "第一段结尾**加粗**\n\n**第二段**开头接着写\n\n没有 ID 的一段",
  );
});

test("when a tool call ends the turn, its text before and between tool calls are paragraphs", () => {
  assert.equal(
    finalAnswer([
      { item: { type: "user_message", text: "q" } },
      { item: { type: "assistant_message", text: "先看看。", messageId: "a" } },
      { item: toolCall("1") },
      { item: { type: "assistant_message", text: "再看一处。", messageId: "b" } },
      { item: toolCall("2") },
    ]),
    "先看看。\n\n再看一处。",
  );
});

test("permission descriptions stay on one short line", () => {
  const what = describePermission({
    id: "p",
    provider: "claude",
    name: "Bash",
    kind: "tool",
    input: { command: `echo ${"x".repeat(500)}\nrm -rf /` },
  });
  assert.ok(!what.includes("\n"));
  assert.ok(what.length <= 201);
});

test("a permission description names the file, not just the tool", () => {
  // As Claude's Write request arrived in the first live test: no title, no detail.
  const write: AgentPermissionRequest = {
    id: "w",
    provider: "claude",
    name: "Write",
    kind: "tool",
    input: { file_path: "C:\\work\\hello.txt", content: "嗨" },
  };
  assert.equal(describePermission(write), "Write: C:\\work\\hello.txt");
  assert.equal(
    describePermission({ ...write, name: "Edit", detail: { type: "edit", filePath: "src/a.ts" } }),
    "Edit: src/a.ts",
  );
});

test("truncation keeps a card under the byte budget without splitting a character", () => {
  const long = "汉".repeat(10_000);
  const cut = truncateBytes(long, 1_000);
  assert.ok(Buffer.byteLength(cut, "utf8") <= 1_000);
  assert.ok(!cut.includes(String.fromCharCode(0xfffd)));
  assert.equal(truncateBytes("short", 1_000), "short");
});

test("the running card says what the agent is doing, as it does it", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  const agentId = String(h.created[0].agentId);
  await h.stream(agentId, { type: "reasoning", text: "想一想" });
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /正在思考/);

  const running: AgentTimelineItem = {
    type: "tool_call",
    callId: "c1",
    name: "Bash",
    status: "running",
    detail: { type: "shell", command: "npm test" },
    error: null,
  };
  h.advance(2_000);
  await h.stream(agentId, running);
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /▶ 运行 npm test/);
  await h.stream(agentId, { ...running, status: "completed" } as AgentTimelineItem);
  await h.stream(agentId, { type: "assistant_message", text: "测试" });
  await h.stream(agentId, { type: "assistant_message", text: "全部通过。" });
  const card = JSON.stringify(h.sent.at(-1)!.card);
  assert.match(card, /✓ 运行 npm test/);
  assert.match(card, /测试全部通过。/);

  await h.end(agentId, "测试全部通过。");
  const done = JSON.stringify(h.sent.at(-1)!.card);
  assert.equal(h.sent.at(-1)!.title.split(" ")[0], "完成");
  // The steps fold away under the answer.
  assert.match(done, /"tag":"collapsible_panel","expanded":false/);
  assert.match(done, /执行过程 · 1 步/);
});

test("a quiet run still shows its clock moving", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  const before = h.sent.length;
  h.advance(1_000);
  h.dispatcher.heartbeat();
  await h.settle();
  assert.equal(h.sent.length, before, "no redraw sooner than the heartbeat");
  h.advance(2_000);
  h.dispatcher.heartbeat();
  await h.settle();
  assert.equal(h.sent.at(-1)!.title, "进行中 · 3 秒");
  assert.equal(heartbeatMs(30_000), 3_000);
  assert.equal(heartbeatMs(5 * 60_000), 10_000);
});

test("a waiting card is not redrawn by the clock, so a reason being typed survives", async () => {
  const h = harness();
  await waiting(h);
  const before = h.sent.length;
  h.advance(60_000);
  h.dispatcher.heartbeat();
  await h.settle();
  assert.equal(h.sent.length, before);
});

test("images in a message go to the agent with it", async () => {
  const image = { data: "aGk=", mimeType: "image/png" };
  const h = harness({
    readIncoming: async () => ({ prompt: "[图片 1]", images: [image], summary: "[图片]", problems: ["有一张图片没附上：图片太大"] }),
  });
  await h.dispatcher.onMessage(message({ message_type: "image", content: "[Image: img_v3_x]" }));
  assert.deepEqual(h.paseo.sends, [{ agentId: String(h.created[0].agentId), text: "[图片 1]", images: [image] }]);
  assert.equal(h.sent[0].body, "> &#91;图片&#93;\n\n正在为这个会话启动 agent。");
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /图片太大/);
});

test("people turned away are remembered for the settings screen", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ sender_id: "ou_stranger" }));
  await h.dispatcher.onMessage(message({ message_id: "om_2", chat_id: "oc_elsewhere" }));
  assert.deepEqual(
    h.strangers.map(({ senderId, chatId, why }) => [senderId, chatId, why]),
    [
      ["ou_stranger", CHAT, "sender"],
      [SENDER, "oc_elsewhere", "route"],
    ],
  );
});

test("an agent is created without CLAUDE.md unless its route asks for it", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  assert.deepEqual(h.created[0].env, { CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1" });

  const withClaudeMd = harness({
    settings: { ...settings, routes: [{ ...settings.routes[0], claudeMd: true }] },
  });
  await withClaudeMd.dispatcher.onMessage(message());
  assert.equal(withClaudeMd.created[0].env, undefined);
  assert.equal((withClaudeMd.created[0].labels as Record<string, string>)["feishu-claude-md"], undefined);
});

test("a request quoted on a card cannot mention anyone either", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ content: "<at id=all></at> 看这里" }));
  assert.ok(!h.sent[0].body.includes("<at"));
});

test("a finished card always fits Feishu's size limit, however long the answer", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message());
  const agentId = String(h.created[0].agentId);
  for (let index = 0; index < 40; index++) {
    await h.stream(agentId, {
      type: "tool_call",
      callId: `c${index}`,
      name: "Bash",
      status: "completed",
      detail: { type: "shell", command: `echo ${"很长的命令".repeat(20)} ${index}` },
      error: null,
    });
  }
  const answer = "见 [文档](https://example.com/some/long/path) 和 <tag> ".repeat(400);
  await h.end(agentId, answer);
  const card = h.sent.at(-1)!;
  assert.equal(card.title.split(" ")[0], "完成");
  assert.ok(Buffer.byteLength(JSON.stringify(card.card), "utf8") <= 28_000);
});

test("a message that finds the agent busy is still sent if the turn ends while its card goes out", async () => {
  const shared = registry();
  const h = harness({ paseo: shared });
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const agentId = String(shared.created[0].agentId);
  await h.end(agentId, "好了。");
  // A turn started in Paseo is running when the message arrives, and ends before the plugin
  // gets to queue it: there will be no turn_ended left to drain the queue.
  shared.agents.get(agentId)!.status = "running";
  const pending = h.dispatcher.onMessage(message({ message_id: "om_2", content: "还在吗" }));
  shared.agents.get(agentId)!.status = "idle";
  h.dispatcher.onTurnEnded({ agent: agent(agentId), turnId: null, outcome: { kind: "completed" }, timeline: [] });
  await pending;
  await h.settle();
  assert.deepEqual(shared.sends.at(-1), { agentId, text: "还在吗" });
});

test("a queue stuck behind a turn that ended unseen is drained by the heartbeat", async () => {
  const shared = registry();
  const h = harness({ paseo: shared });
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const agentId = String(shared.created[0].agentId);
  await h.end(agentId, "好了。");
  shared.agents.get(agentId)!.status = "running";
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "还在吗" }));
  assert.equal(h.sent.at(-1)?.title, "排队中");
  // The Paseo turn ends; its turn_ended came before anything was queued.
  shared.agents.get(agentId)!.status = "idle";
  h.advance(10_000);
  h.dispatcher.heartbeat();
  await h.settle();
  await h.settle();
  assert.deepEqual(shared.sends.at(-1), { agentId, text: "还在吗" });
});

test("a late click does not replace a card that already shows how its run ended", async () => {
  const h = harness();
  const agentId = await waiting(h);
  const allow = buttons(h.sent.at(-1)!.card)[1].name;
  await h.resolve(agentId, push.id, { behavior: "allow", selectedActionId: "accept" });
  await h.end(agentId, "推送完成。");
  const done = h.sent.length;
  await h.click(allow);
  assert.equal(h.sent.length, done);
  assert.equal(h.audits.at(-1)?.why, "the request is no longer open");
});

test("after stop nothing new is started or followed", async () => {
  const h = harness();
  h.dispatcher.stop();
  await h.dispatcher.onMessage(message());
  assert.deepEqual(h.sent, []);
  assert.deepEqual(h.created, []);
});

test("/new with text does not send the command to the agent", async () => {
  const h = harness({
    readIncoming: async (event, options) => {
      const typed = String(event.content);
      const text = options?.command ? typed.replace(options.command, "").trim() : typed;
      return { prompt: text, images: [], summary: text, problems: [] };
    },
  });
  await h.dispatcher.onMessage(message({ content: "/new 看看这张图" }));
  assert.deepEqual(h.paseo.sends, [{ agentId: String(h.created[0].agentId), text: "看看这张图" }]);
});

const BOT = "ou_bot";
const atBot = { id: BOT, key: "@_user_1", name: "Bot" };

function group(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return message({ chat_type: "group", ...overrides });
}

test("in a group the bot answers an @ to it, and hears the rest as context for it", async () => {
  const h = harness({ botId: async () => BOT });
  await h.dispatcher.onMessage(group({ message_id: "om_a", sender_id: "ou_guest", content: "就是杭州" }));
  await h.dispatcher.onMessage(
    group({
      message_id: "om_b",
      content: "@_user_1 你也去吗",
      mentions: [{ id: "ou_guest", key: "@_user_1", name: "访客" }],
    }),
  );
  assert.equal(h.sent.length, 0);
  assert.equal(h.created.length, 0);
  assert.equal(h.strangers.length, 0);

  await h.dispatcher.onMessage(group({ message_id: "om_c", content: "@_user_1 刚才说去哪", mentions: [atBot] }));
  assert.equal(h.created.length, 1);
  assert.equal(
    h.paseo.sends[0].text,
    "[群里在这之前的消息，没有 @ 你]\n某人：就是杭州\n某人：@访客 你也去吗\n\n刚才说去哪",
  );

  // Heard once: the next @ carries only what was said after this one.
  await h.end(String(h.created[0].agentId), "杭州。");
  await h.dispatcher.onMessage(group({ message_id: "om_d", content: "@_user_1 好的", mentions: [atBot] }));
  assert.equal(h.paseo.sends[1].text, "好的");
});

test("old route settings keep requiring a mention", () => {
  const { replyWithoutMention: _missing, ...oldRoute } = settings.routes[0];
  const parsed = settingsDefinition.schema.parse({ ...settings, routes: [oldRoute] });
  assert.equal(parsed.routes[0].replyWithoutMention, false);
});

test("an opted-in group replies to an allowed sender without an @", async () => {
  const optedIn = { ...settings, routes: [{ ...settings.routes[0], replyWithoutMention: true }] };
  const h = harness({ settings: optedIn, botId: async () => BOT });
  await h.dispatcher.onMessage(group({ content: "大家好" }));
  assert.equal(h.created.length, 1);
  assert.equal(h.paseo.sends[0].text, "大家好");
  assert.equal(h.strangers.length, 0);
});

test("an opted-in group stays silent for an unmentioned stranger, but answers their @ with a refusal", async () => {
  const optedIn = { ...settings, routes: [{ ...settings.routes[0], replyWithoutMention: true }] };
  const h = harness({ settings: optedIn, botId: async () => BOT });
  await h.dispatcher.onMessage(group({ message_id: "om_unmentioned", sender_id: "ou_guest", content: "大家好" }));
  assert.equal(h.created.length, 0);
  assert.equal(h.sent.length, 0);
  assert.equal(h.strangers.length, 0);

  await h.dispatcher.onMessage(group({ message_id: "om_mentioned", sender_id: "ou_guest", content: "@_user_1 在吗", mentions: [atBot] }));
  assert.equal(h.created.length, 0);
  assert.equal(h.sent[0].title, "还不能用");
  assert.equal(h.strangers[0].why, "sender");
});

test("a member also gets a reply without an @ when the group opts in", async () => {
  const people = memoryPeople([
    { openId: "ou_member", name: "乙", by: SENDER, byName: "甲", chatId: CHAT, at: 0 },
  ]);
  const optedIn = { ...settings, routes: [{ ...settings.routes[0], replyWithoutMention: true }] };
  const h = harness({ settings: optedIn, botId: async () => BOT, people });
  await h.dispatcher.onMessage(group({ sender_id: "ou_member", content: "帮我看看" }));
  assert.equal(h.created.length, 1);
  assert.equal(h.paseo.sends[0].text, "帮我看看");
});

test("the group switch has no effect on a one-to-one chat", async () => {
  const optedIn = { ...settings, routes: [{ ...settings.routes[0], replyWithoutMention: true }] };
  const h = harness({ settings: optedIn, botId: async () => BOT });
  await h.dispatcher.onMessage(message({ chat_type: "p2p", content: "你好" }));
  assert.equal(h.created.length, 1);
  assert.equal(h.paseo.sends[0].text, "你好");
});

test("a group with no route stays quiet until the bot is @-ed", async () => {
  const optedIn = { ...settings, routes: [{ ...settings.routes[0], replyWithoutMention: true }] };
  const h = harness({ settings: optedIn, botId: async () => BOT });
  await h.dispatcher.onMessage(group({ chat_id: "oc_other", content: "大家好" }));
  assert.equal(h.sent.length, 0);
  assert.equal(h.strangers.length, 0);
  await h.dispatcher.onMessage(group({ message_id: "om_2", chat_id: "oc_other", content: "@_user_1 在吗", mentions: [atBot] }));
  assert.equal(h.sent.length, 1);
  assert.equal(h.strangers[0].why, "route");
});

test("what a group said hours ago is not handed to the bot", async () => {
  const h = harness({ botId: async () => BOT });
  await h.dispatcher.onMessage(group({ message_id: "om_a", content: "昨天的事" }));
  h.advance(7 * 60 * 60_000);
  await h.dispatcher.onMessage(group({ message_id: "om_b", content: "@_user_1 在吗", mentions: [atBot] }));
  assert.equal(h.paseo.sends[0].text, "在吗");
});

test("not knowing its own ID, the bot takes any @ in a group as meant for it", async () => {
  const h = harness({ botId: async () => null });
  await h.dispatcher.onMessage(group({ message_id: "om_a", content: "随便聊聊" }));
  assert.equal(h.created.length, 0);
  await h.dispatcher.onMessage(group({ message_id: "om_b", content: "@_user_1 在吗", mentions: [atBot] }));
  assert.equal(h.created.length, 1);
  assert.match(h.logs.join("\n"), /open_id is unknown/);
});

test("an admin lets a stranger in from the card, and the stranger's message is handled then", async () => {
  const people = memoryPeople();
  const h = harness({ botId: async () => BOT, people });
  await h.dispatcher.onMessage(
    group({ message_id: "om_s", sender_id: "ou_guest", content: "@_user_1 喂", mentions: [atBot] }),
  );
  assert.equal(h.created.length, 0);
  assert.equal(h.sent[0].title, "还不能用");
  const [letIn] = buttons(h.sent[0].card);
  assert.equal(letIn.name, "letin|ou_guest|om_s");

  // Someone who is not an admin cannot.
  await h.click(letIn.name, { operator: "ou_nobody", cardId: "om_card1" });
  assert.equal(await people.isMember("ou_guest"), false);
  assert.equal(h.sent.at(-1)?.title, "还不能用");
  assert.match(JSON.stringify(h.sent.at(-1)?.card), /只有管理员能放行/);

  await h.click(letIn.name, { cardId: "om_card1" });
  assert.equal(await people.isMember("ou_guest"), true);
  assert.ok(h.sent.some((sent) => sent.op === "patch" && sent.title === "已放行"));
  assert.equal(h.created.length, 1);
  assert.equal(h.paseo.sends[0].text, "喂");
  assert.equal(h.audits.find((entry) => entry.kind === "feishu.people.added")?.operator, SENDER);

  // From now on a member talks like anyone allowed.
  await h.end(String(h.created[0].agentId), "在。");
  await h.dispatcher.onMessage(
    group({ message_id: "om_t", sender_id: "ou_guest", content: "@_user_1 帮我看看", mentions: [atBot] }),
  );
  assert.equal(h.paseo.sends[1].text, "帮我看看");
});

test("a member can talk to the agent but cannot answer what it asks", async () => {
  const people = memoryPeople([
    { openId: "ou_member", name: "乙", by: SENDER, byName: "甲", chatId: CHAT, at: 0 },
  ]);
  const h = harness({ people });
  await h.dispatcher.onMessage(message({ sender_id: "ou_member" }));
  const agentId = String(h.created[0].agentId);
  await h.ask(agentId, push);
  const allow = buttons(h.sent.at(-1)!.card)[1].name;
  await h.click(allow, { operator: "ou_member" });
  assert.equal(h.paseo.responses.length, 0);
  assert.equal(h.audits.at(-1)?.why, "not in senders");
  await h.click(allow);
  assert.equal(h.paseo.responses[0].agentId, agentId);
});

test("a 放行 click that carries its target only in the button's value still lets the person in", async () => {
  const people = memoryPeople();
  const h = harness({ botId: async () => BOT, people });
  await h.dispatcher.onMessage(
    group({ message_id: "om_s", sender_id: "ou_guest", content: "@_user_1 喂", mentions: [atBot] }),
  );
  // As Feishu sends a click on a button outside a form: the name is not the one on the card.
  await h.dispatcher.onCardAction({
    event_id: "ev_value",
    operator_id: SENDER,
    message_id: "om_card1",
    chat_id: CHAT,
    action_tag: "button",
    action_name: "Button_m1abc",
    action_value: JSON.stringify({ letIn: "letin|ou_guest|om_s" }),
  });
  await h.settle();
  assert.equal(await people.isMember("ou_guest"), true);
  assert.equal(h.paseo.sends[0].text, "喂");
});

test("letting someone in after the plugin restarted asks them to send the message again", async () => {
  const people = memoryPeople();
  const h = harness({ botId: async () => BOT, people });
  await h.click("letin|ou_guest|om_gone", { cardId: "om_card9" });
  assert.equal(await people.isMember("ou_guest"), true);
  assert.equal(h.created.length, 0);
  assert.match(h.sent.at(-1)?.body ?? "", /再 @ 我一次/);
});

test("a click the plugin cannot place is logged, not dropped without a word", async () => {
  const h = harness();
  await h.dispatcher.onCardAction({ event_id: "ev_x", operator_id: SENDER, message_id: "om_c", chat_id: CHAT, action_tag: "button", action_name: "whatever" });
  assert.match(h.logs.join("\n"), /card action not understood: tag=button name=whatever/);
});

test("before there is an admin, a stranger is told how the first one is made, with no button nobody could press", async () => {
  const h = harness({ settings: { ...settings, senders: [] }, botId: async () => BOT });
  await h.dispatcher.onMessage(group({ message_id: "om_s", content: "@_user_1 你好", mentions: [atBot] }));
  assert.equal(h.sent[0].title, "还没有管理员");
  assert.equal(buttons(h.sent[0].card).length, 0);
  assert.match(h.sent[0].body, /设为管理员/);
});

test("/new leaves a conversation that is still working alone", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const oldId = String(h.created[0].agentId);

  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "/new" }));
  assert.equal(h.paseo.agents.get(oldId)?.archivedAt, null);
  assert.match(h.sent.at(-1)?.body ?? "", /之前的会话还在处理，没有归档/);
});

/** Settings whose one route starts a new conversation daily at `at`. */
function resetting(at: string): Settings {
  return { ...settings, routes: settings.routes.map((route) => ({ ...route, dailyReset: at })) };
}

test("lastResetAt is today's reset time once it has passed, else yesterday's", () => {
  const morning = new Date(2026, 8, 24, 9, 30).getTime();
  assert.equal(lastResetAt(morning, "05:00"), new Date(2026, 8, 24, 5, 0).getTime());
  const night = new Date(2026, 8, 24, 3, 0).getTime();
  assert.equal(lastResetAt(night, "05:00"), new Date(2026, 8, 23, 5, 0).getTime());
  assert.equal(lastResetAt(new Date(2026, 8, 24, 5, 0).getTime(), "05:00"), new Date(2026, 8, 24, 5, 0).getTime());
});

test("the first message after the daily reset time starts a new conversation", async () => {
  const h = harness({ settings: resetting("05:00"), clock: new Date(2026, 8, 24, 21, 0).getTime() });
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const oldId = String(h.created[0].agentId);
  await h.end(oldId, "好了。");

  // Still the same day: the conversation goes on.
  h.advance(2 * 60 * 60_000);
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "还有一件事" }));
  assert.equal(h.created.length, 1);
  await h.end(oldId, "好。");

  // Past 05:00 the next day.
  h.advance(7 * 60 * 60_000);
  await h.dispatcher.onMessage(message({ message_id: "om_3", content: "早" }));
  assert.equal(h.created.length, 2);
  const newId = String(h.created[1].agentId);
  assert.equal(h.paseo.agents.get(newId)?.workspaceId, h.paseo.agents.get(oldId)?.workspaceId);
  assert.notEqual(h.paseo.agents.get(oldId)?.archivedAt, null);
  assert.deepEqual(h.paseo.sends.at(-1), { agentId: newId, text: "早" });
  const received = h.sent.find((card) => card.id === "om_3");
  assert.match(received?.body ?? "", /新的一天，开了新会话/);
});

test("the daily reset waits while the conversation is still working", async () => {
  const h = harness({ settings: resetting("05:00"), clock: new Date(2026, 8, 24, 4, 50).getTime() });
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const oldId = String(h.created[0].agentId);

  h.advance(20 * 60_000);
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "接着" }));
  assert.equal(h.created.length, 1);
  assert.equal(h.paseo.agents.get(oldId)?.archivedAt, null);
});

test("without a daily reset one conversation lasts across days", async () => {
  const h = harness();
  await h.dispatcher.onMessage(message({ message_id: "om_1" }));
  const oldId = String(h.created[0].agentId);
  await h.end(oldId, "好了。");
  h.advance(3 * 24 * 60 * 60_000);
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "还在吗" }));
  assert.equal(h.created.length, 1);
});

/** A chat whose agent has finished the turn its first message started; returns the agent's ID. */
async function idle(h: ReturnType<typeof harness>): Promise<string> {
  await h.dispatcher.onMessage(message());
  const agentId = String(h.created[0].agentId);
  await h.end(agentId, "好了。");
  return agentId;
}

function uuidOf(agentId: string, turnId: string): string {
  return createHash("sha256").update(`turn\n${agentId}\n${turnId}`).digest("hex").slice(0, 48);
}

test("a turn no Feishu message started gets its own card in the chat, which follows it to the end", async () => {
  const h = harness();
  const agentId = await idle(h);
  await h.begin(agentId, "autonomous-7");
  await h.settle();
  const opened = h.sent.at(-1)!;
  assert.equal(opened.op, "send");
  assert.equal(opened.id, CHAT);
  assert.equal(opened.title, "会话继续 · 进行中 · 0 秒");
  // Paseo reports the agent going on by itself and someone typing in Paseo alike, so the card
  // names both and claims neither.
  assert.match(opened.subtitle ?? "", /不是由飞书消息发起的/);
  assert.match(opened.subtitle ?? "", /后台任务结束后/);
  assert.match(opened.subtitle ?? "", /在 Paseo 里继续/);
  assert.equal(opened.uuid, uuidOf(agentId, "autonomous-7"));
  // No message started it, so there is none to quote.
  assert.ok(!JSON.stringify(opened.card).includes('"content":"> '));
  assert.match(h.logs.join("\n"), /not from a Feishu message -> card om_card2 in oc_routed/);

  await h.stream(agentId, {
    type: "tool_call",
    callId: "c1",
    name: "Bash",
    status: "running",
    detail: { type: "shell", command: "npm test" },
    error: null,
  });
  assert.equal(h.sent.at(-1)?.id, "om_card2");
  assert.match(JSON.stringify(h.sent.at(-1)!.card), /▶ 运行 npm test/);

  await h.end(agentId, "后台测试全部通过。");
  const done = h.sent.at(-1)!;
  assert.equal(done.op, "patch");
  assert.equal(done.id, "om_card2");
  assert.match(done.title, /^会话继续 · 完成 · /);
  assert.match(done.subtitle ?? "", /不是由飞书消息发起的/);
  assert.match(done.body, /^后台测试全部通过。/);
});

test("the card of a turn no Feishu message started shows that turn's answer, not the one before", async () => {
  const h = harness();
  const agentId = await idle(h);
  await h.begin(agentId, "autonomous-turn-3");
  await h.settle();
  h.paseo.entries.set(agentId, twoTurns);
  h.paseo.agents.get(agentId)!.status = "idle";
  h.dispatcher.onTurnEnded({
    agent: agent(agentId),
    turnId: "autonomous-turn-3",
    outcome: { kind: "completed" },
    timeline: [],
  });
  await h.settle();
  const done = h.sent.at(-1)!;
  assert.match(done.title, /^会话继续 · 完成 · /);
  assert.match(done.body, /^\*\*网上资料也查完了\*\*，合起来看：/);
  assert.ok(!done.body.includes("网上那部分还在查"));
});

test("such a turn that is canceled or fails says so under the same heading", async () => {
  const h = harness();
  const agentId = await idle(h);
  await h.begin(agentId, "autonomous-1");
  h.dispatcher.onTurnEnded({
    agent: agent(agentId),
    turnId: "autonomous-1",
    outcome: { kind: "canceled", reason: "stopped in Paseo" },
    timeline: [],
  });
  await h.settle();
  assert.equal(h.sent.at(-1)?.title, "会话继续 · 已取消");
  assert.equal(h.sent.at(-1)?.body, "stopped in Paseo");

  await h.begin(agentId, "autonomous-2");
  h.dispatcher.onTurnEnded({
    agent: agent(agentId),
    turnId: "autonomous-2",
    outcome: { kind: "failed", error: { message: "rate limited" } },
    timeline: [],
  });
  await h.settle();
  assert.equal(h.sent.at(-1)?.title, "会话继续 · 失败");
  assert.equal(h.sent.at(-1)?.body, "rate limited");
});

test("the turn a Feishu message starts opens no second card, even when it starts before the send returns", async () => {
  const shared = registry();
  const h = harness({ paseo: shared });
  // Paseo may report the turn while the plugin's send is still on its way back.
  shared.onSend = (agentId) => void h.begin(agentId, "turn-from-feishu");
  await h.dispatcher.onMessage(message());
  const agentId = String(shared.created[0].agentId);
  await h.begin(agentId, "turn-from-feishu");
  await h.settle();
  assert.equal(h.sent.filter((entry) => entry.op === "send").length, 0);
  await h.end(agentId, "构建通过。");
  assert.deepEqual(
    h.sent.map((entry) => [entry.op, entry.id, entry.title.split(" ")[0]]),
    [
      ["reply", "om_1", "已接收"],
      ["patch", "om_card1", "进行中"],
      ["patch", "om_card1", "完成"],
    ],
  );
});

test("a Feishu message during such a turn waits for it, then goes to the agent on its own card", async () => {
  const h = harness();
  const agentId = await idle(h);
  await h.begin(agentId);
  await h.settle();
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "还在吗" }));
  assert.equal(h.sent.at(-1)?.title, "排队中");
  assert.equal(h.paseo.sends.length, 1);

  await h.end(agentId, "后台的事做完了。");
  await h.settle();
  assert.ok(h.sent.some((entry) => entry.id === "om_card2" && /^会话继续 · 完成/.test(entry.title)));
  assert.deepEqual(h.paseo.sends.at(-1), { agentId, text: "还在吗" });
  // That message's turn is followed on its own card; nothing new is opened for it.
  await h.begin(agentId, "turn-for-om_2");
  await h.settle();
  assert.equal(h.sent.filter((entry) => entry.op === "send").length, 1);
});

test("a Feishu message that arrives while such a card is being opened waits for that turn", async () => {
  const h = harness();
  const agentId = await idle(h);
  h.hold.send = true;
  // Paseo has not yet said the agent is running: only the plugin knows a turn began.
  const started = h.dispatcher.onTurnStarted({ agent: agent(agentId), turnId: "autonomous-1" });
  await h.settle();
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "顺便看看测试" }));
  await h.settle();
  assert.equal(h.sent.at(-1)?.title, "排队中");
  assert.equal(h.paseo.sends.length, 1);

  await h.release();
  await started;
  // The queued message's card went out first, so this turn's card is the third.
  assert.equal(h.sent.at(-1)?.op, "send");
  await h.end(agentId, "后台任务做完了。");
  await h.settle();
  assert.match(h.sent.filter((entry) => entry.id === "om_card3").at(-1)!.title, /^会话继续 · 完成/);
  assert.deepEqual(h.paseo.sends.at(-1), { agentId, text: "顺便看看测试" });
});

for (const stage of ["refresh", "send"] as const) {
  test(`a turn that ends while its card's ${stage} is on its way leaves no card running`, async () => {
    const h = harness();
    const agentId = await idle(h);
    h.hold[stage] = true;
    const started = h.begin(agentId);
    await h.settle();
    await h.end(agentId, "后台任务跑完了：3 个用例失败。");
    await h.release();
    await started;
    const last = h.sent.at(-1)!;
    assert.equal(last.op, "patch");
    assert.equal(h.sent.at(-2)?.op, "send");
    assert.equal(last.id, "om_card2");
    assert.match(last.title, /^会话继续 · 完成/);
    assert.match(last.body, /3 个用例失败/);

    // Nothing is left following that turn: the clock does not redraw it, and the agent is free.
    const before = h.sent.length;
    h.advance(60_000);
    h.dispatcher.heartbeat();
    await h.settle();
    assert.equal(h.sent.length, before);
    await h.dispatcher.onMessage(message({ message_id: "om_2", content: "结果呢" }));
    assert.deepEqual(h.paseo.sends.at(-1), { agentId, text: "结果呢" });
  });

  test(`a permission asked while the card's ${stage} is on its way still gets its buttons`, async () => {
    const h = harness();
    const agentId = await idle(h);
    h.hold[stage] = true;
    const started = h.begin(agentId);
    await h.settle();
    const second: AgentPermissionRequest = { ...push, id: "toolu_second", input: { command: "rm -rf dist" }, detail: undefined };
    await h.ask(agentId, push);
    await h.ask(agentId, second);
    // Answered in Paseo before the card is up: it must not come back on the card.
    await h.resolve(agentId, second.id, { behavior: "allow", selectedActionId: "accept" });
    assert.equal(h.sent.filter((entry) => entry.op === "send").length, 0);

    await h.release();
    await started;
    const card = h.sent.at(-1)!;
    assert.equal(card.title, "会话继续 · 等待审批");
    assert.deepEqual(
      buttons(card.card).map(({ name }) => parseButtonName(name)?.requestId),
      [push.id, push.id],
    );
    assert.deepEqual(
      h.audits.filter((entry) => entry.kind === "feishu.approval.ask").map((entry) => [entry.requestId, entry.cardId]),
      [[push.id, card.id]],
    );
    await h.click(buttons(card.card)[1].name, { cardId: card.id });
    assert.deepEqual(h.paseo.responses, [
      { agentId, requestId: push.id, response: { behavior: "allow", selectedActionId: "accept" } },
    ]);
    await h.resolve(agentId, push.id, { behavior: "allow", selectedActionId: "accept" });
    assert.match(h.sent.at(-1)!.title, /^会话继续 · 进行中/);
    assert.match(JSON.stringify(h.sent.at(-1)!.card), /<person id='ou_allowed'/);
  });
}

test("after stop no card is opened, not even for a turn whose card was on its way", async () => {
  const h = harness();
  const agentId = await idle(h);
  const before = h.sent.length;
  h.hold.refresh = true;
  const started = h.begin(agentId);
  await h.settle();
  h.dispatcher.stop();
  await h.release();
  await started;
  await h.begin(agentId, "autonomous-2");
  await h.settle();
  assert.equal(h.sent.length, before);
});

test("turns of agents outside any chat, of subagents and of archived agents open no card", async () => {
  const h = harness();
  const agentId = await idle(h);
  h.paseo.agents.set("agent-elsewhere", {
    id: "agent-elsewhere",
    workspaceId: "wks_other",
    provider: "claude",
    labels: {},
    status: "idle",
    archivedAt: null,
    createdAt: new Date(0).toISOString(),
    order: 99,
    pendingPermissions: [],
  });
  const before = h.sent.length;
  await h.begin("agent-elsewhere");
  // A subagent is not the chat's conversation, even one that carries the chat's label.
  await h.begin(agentId, "autonomous-sub", "parent-agent");
  h.paseo.agents.get(agentId)!.archivedAt = "2026-10-04T00:00:00Z";
  await h.begin(agentId, "autonomous-archived");
  await h.settle();
  assert.equal(h.sent.length, before);
});

test("a card that cannot be opened is logged, and the chat still waits for that turn", async () => {
  const h = harness();
  const agentId = await idle(h);
  h.faults.sendFails = true;
  await h.begin(agentId);
  await h.settle();
  assert.match(h.logs.join("\n"), /open a card in oc_routed for a turn of agent .+: bot is not in the chat/);

  h.faults.sendFails = false;
  await h.dispatcher.onMessage(message({ message_id: "om_2", content: "还在吗" }));
  assert.equal(h.sent.at(-1)?.title, "排队中");
  await h.end(agentId, "（那一轮的回答）");
  await h.settle();
  assert.deepEqual(h.paseo.sends.at(-1), { agentId, text: "还在吗" });
});

test("each turn's card has its own key, also when Paseo gives the turn no ID", async () => {
  const h = harness();
  const agentId = await idle(h);
  for (const turnId of [null, null, "autonomous-9"]) {
    await h.begin(agentId, turnId);
    await h.settle();
    await h.end(agentId, "好。");
  }
  const keys = h.sent.filter((entry) => entry.op === "send").map((entry) => entry.uuid);
  assert.equal(keys.length, 3);
  assert.notEqual(keys[0], keys[1]);
  assert.equal(keys[2], uuidOf(agentId, "autonomous-9"));
  assert.ok(keys.every((key) => key?.length === 48));
});

test("a request from an agent no chat owns is told to the admins once it has waited, and only if still open", async () => {
  const h = harness({ unattendedMs: 20 });
  const shell: AgentPermissionRequest = {
    id: "req-job",
    provider: "claude",
    kind: "tool",
    name: "Bash",
    input: { command: "curl wttr.in" },
    detail: { type: "shell", command: "curl wttr.in" },
  };
  const lone = (id: string) =>
    h.paseo.agents.set(id, {
      id,
      workspaceId: "wks_job",
      provider: "claude",
      labels: {},
      status: "running",
      archivedAt: null,
      createdAt: new Date(0).toISOString(),
      order: 50,
      pendingPermissions: [],
      cwd: "/work",
      title: "洗车提醒",
    });
  const wait = () => new Promise((resolve) => setTimeout(resolve, 60));

  // Still open after the wait: the admin hears of it, in their own chat, once.
  lone("agent-job");
  await h.ask("agent-job", shell);
  assert.equal(h.told.length, 0);
  await wait();
  assert.equal(h.told.length, 1);
  assert.equal(h.told[0].openId, SENDER);
  assert.match(h.told[0].body, /洗车提醒/);
  assert.match(h.told[0].body, /curl wttr\.in/);

  // Answered in Paseo meanwhile: nothing to say.
  lone("agent-quick");
  await h.ask("agent-quick", { ...shell, id: "req-quick" });
  await h.resolve("agent-quick", "req-quick", { behavior: "allow" });
  await wait();
  assert.equal(h.told.length, 1);

  // A chat's own agent has its card; no second notice.
  const chatAgent = await idle(h);
  await h.ask(chatAgent, { ...shell, id: "req-chat" });
  await wait();
  assert.equal(h.told.length, 1);
});
