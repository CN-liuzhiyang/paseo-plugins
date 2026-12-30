import { modeOf } from "./mode.mjs";

// What puts the chat to work without him typing: a card he answered, a time that has come, a quiet stretch. He reads the
// chat too, so the message is only what he would recognise (his own choice, or what is due); what the chat has to do about
// it is in the brief it reads first each turn.

const isAnswer = (r) => r.reason === "answered" || r.reason === "flow-answer";
const readies = (s, policy) => {
  const driving = modeOf(s, policy) === "drive";
  return s.lines.filter((l) => l.kind === "drive.ready" && (driving || l.reason === "flow-answer"));
};
/** When a ready was told. A told one covers the ones before it; each group he submitted together is told on its own. */
function toldOf(s, r) {
  return s.lines.find((l) => {
    const seq = l.kind === "drive.told" && /^ready:(\d+)$/.exec(l.key)?.[1];
    if (!seq) return false;
    return r.reason === "decisions" ? Number(seq) === r.seq : Number(seq) >= r.seq && s.lines.find((x) => x.seq === Number(seq))?.reason !== "decisions";
  });
}

const answerOf = (s, qid, batchId) => String(s.lines.findLast((l) => l.kind === "answered" && l.id === qid && (!batchId || l.batchId === batchId))?.answer ?? "").trim();
/** What the card said each choice would do: after a compaction the chat no longer has it. */
const cardOf = (s, qid) => { const line = s.asks.find((q) => q.id === qid)?.line; return line ? `\n　${qid} 卡上写的：${String(line).replace(/\s+/g, " ").trim()}` : ""; };
const titleOf = (s, qid) => s.asks.find((q) => q.id === qid)?.title ?? "";

/** One answer is his words alone; several each stand under their question. Always whole: half can read as a yes whose condition was cut off. */
function answersText(s, items) {
  // A bare "/..." would be taken for a command by the chat's harness.
  if (items.length === 1 && items[0].answer && !items[0].answer.startsWith("/")) return items[0].answer;
  return items.map(({ qid, answer }) => `${titleOf(s, qid) || qid}：${answer}`).join("\n");
}

/** The message for a ready that is about to be told (`ready`), or for a due time, a daily reminder or a quiet stretch. */
export function nudgeText(s, policy, { ready = null, due = null, waiting = false } = {}) {
  if (ready?.reason === "decisions") return answersText(s, ready.questions.map((qid) => ({ qid, answer: answerOf(s, qid, ready.batchId) })));
  if (ready) {
    const answers = readies(s, policy).filter((r) => isAnswer(r) && r.seq <= ready.seq && !toldOf(s, r)).map((r) => ({ qid: r.question, answer: answerOf(s, r.question) }));
    if (answers.length) return answersText(s, answers);
    return `${ready.reason === "created" ? "开始推" : "接着推"}「${s.title}」`;
  }
  if (due) return `到点了：${due.waitingFor || "登记的下次时间"}`;
  if (waiting) return `还有问题没答：${s.asks.filter((q) => q.state === "open").map((q) => q.title).join("、")}`;
  return `接着推「${s.title}」`;
}

/** Why the chat was put to work, for its brief: everything that came, or was told, since it last read one (`cut`). */
export function nudgeWhy(s, policy, now, cut) {
  const out = [];
  let conflict = false;
  for (const r of readies(s, policy)) {
    const told = toldOf(s, r);
    if (r.seq <= cut && (told ? told.seq <= cut : s.held)) continue;
    const again = r.seq <= cut ? "（上次可能已经读到，做过的别重做）" : "";
    if (r.reason === "decisions") {
      out.push(`- 他在卡上一次答了 ${r.questions.length} 题（${r.questions.join("、")}），对话里只显示他选的话；每条只算那一题的答复${again}。${r.questions.map((qid) => cardOf(s, qid)).join("")}`);
      conflict ||= r.questions.length > 1;
    } else if (isAnswer(r)) {
      const q = s.asks.find((x) => x.id === r.question);
      out.push(`- 他在卡上答了 ${r.question}「${titleOf(s, r.question)}」，对话里只显示他选的话${again}。${r.reason === "flow-answer" && q?.button && q.starts ? `按选中的版本准备好流程输入后，用 affair flow ${s.id} ${q.starts.flow} --chain --answer ${q.id} 起流程。` : ""}${cardOf(s, r.question)}`);
    } else out.push(`- ${r.reason === "created" ? "新开的事：先写步骤和估算，请他批额度" : "接着推：看 README 的步骤，做下一步；做不了就用 affair ask 请他拍板"}${again}。`);
  }
  if (conflict) out.push("- 几条合不到一起、带条件或是在反问的，先跟他说清，说清前相关的都别动手。");
  const told = s.lines.filter((l) => l.kind === "drive.told" && l.seq > cut);
  const due = s.next && modeOf(s, policy) === "drive" && now >= Date.parse(s.next.at) ? s.lines.find((l) => l.kind === "drive.told" && l.key === `due:${s.next.seq}`) : null;
  if (due && due.seq > cut) out.push(`- 到点了：${s.next.waitingFor || "登记的下次时间"}。按进展里写的做，做完 report 登记下一次。`);
  if (told.some((l) => l.key.startsWith("remind:"))) out.push("- 还有问题待他答：用一两句话提醒他，不重复整张卡；先做不依赖答案的步骤。");
  if (told.some((l) => l.key.startsWith("idle:"))) out.push("- 安静太久了，接着推：看 README 的步骤，做下一步；做不了就用 affair ask 请他拍板。");
  return out.length ? ["## 这次为什么叫你", ...out] : [];
}

/** Whether a message in the chat is one the plugin sent. Its number says so, until Paseo rebuilds the timeline after a
 * restart and gives it another; then the words and the time do. What he typed keeps a number of his own app's making. */
export function sentByPlugin(s, { messageId, text, at }) {
  if (/^affair-(flow|chat):/.test(messageId)) return true;
  if (/^(msg|draft)_/.test(messageId)) return false;
  const sent = Date.parse(at);
  const flat = (v) => String(v ?? "").replace(/\s+/g, " ").trim();
  return s.lines.some((l) => l.kind === "drive.told" && l.text && flat(l.text) === flat(text) && !(Math.abs(Date.parse(l.at) - sent) > 60_000));
}
