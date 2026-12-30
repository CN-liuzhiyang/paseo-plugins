import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { modelKey } from "./models.mjs";

const HOUR = 3_600_000;
const ROLE_LABELS = new Map([
  ["worker", "执行角色"], ["planner", "规划角色"], ["reviewer", "审查角色"],
  ["reviewer-alt", "交叉审查角色"], ["fast", "快速角色"], ["glance", "看一眼角色"], ["steward", "流程负责人"],
]);
const titleCase = (word) => word[0].toUpperCase() + word.slice(1);

function modelName(provider) {
  const id = provider.split("/").at(-1);
  const gpt = /^gpt-([\d.]+)-([a-z]+)$/.exec(id);
  if (gpt) return `GPT ${titleCase(gpt[2])} ${gpt[1]}`;
  const claude = /^claude-([a-z]+)-(\d+(?:-\d+)*)$/.exec(id);
  return claude ? `${titleCase(claude[1])} ${claude[2].replaceAll("-", ".")}` : id;
}

function linesFor(row, before) {
  const names = [...new Set(row.names.map((name) => ROLE_LABELS.get(name) ?? name))];
  const roles = names.length ? `（${names.join("、")}）` : "";
  const lines = [];
  if (row.provider !== before.provider) lines.push(`${modelName(before.provider)} → ${modelName(row.provider)}${roles}`);
  if (row.heldBack && (row.heldBack !== before.heldBack || row.provider !== before.provider)) {
    lines.push(`${modelName(row.heldBack)} 没有 ${row.thinking} 档，先留在 ${modelName(row.provider)}${roles}`);
  }
  return lines;
}

function load(file) {
  let saved;
  try {
    saved = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return { version: 1, seen: {}, pending: null };
    throw error;
  }
  if (saved?.version !== 1 || !saved.seen || !Object.hasOwn(saved, "pending")) throw new Error("读不懂模型换代通知的记录");
  return saved;
}

function save(file, state) {
  mkdirSync(path.dirname(file), { recursive: true });
  const next = `${file}.${randomUUID()}.tmp`;
  try {
    writeFileSync(next, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
    renameSync(next, file);
  } finally {
    rmSync(next, { force: true });
  }
}

function advance(file, rows, { now, deliver, to, quiet }) {
  const state = load(file);
  const changes = {};
  const lines = new Set();
  let changed = false;
  for (const row of rows) {
    if (!row.provider) continue;
    const key = modelKey(row);
    const value = { provider: row.provider, heldBack: row.heldBack };
    const before = state.seen[key];
    if (row.source !== "list" && (row.source !== "last" || before)) continue;
    if (before?.provider === value.provider && before?.heldBack === value.heldBack) continue;
    const notes = before ? linesFor(row, before) : [];
    if (notes.length) {
      changes[key] = value;
      for (const note of notes) lines.add(note);
    } else {
      state.seen[key] = value;
      changed = true;
    }
  }
  if (changed) save(file, state);
  if (!deliver || !to || quiet()) return;
  if (state.pending && now - state.pending.triedAt < HOUR) return;
  if (!state.pending && !lines.size) return;
  // Keep the exact delivery key across failures, even if another model changes before the retry.
  state.pending ??= { key: `affair-models:${randomUUID()}`, text: [...lines].join("\n"), changes, triedAt: now };
  state.pending.triedAt = now;
  save(file, state);
  return deliver("popo", { to, idempotencyKey: state.pending.key, title: "模型换代", text: state.pending.text, status: "succeeded" }).then(() => {
    Object.assign(state.seen, state.pending.changes);
    state.pending = null;
    save(file, state);
  });
}

/**
 * One hourly task, separate from the per-affair work.
 * @param {any} ctx
 * @param {{ deliver: null | ((channel: string, message: { to: string, idempotencyKey: string, title: string, text: string, status: "succeeded" }) => Promise<void>), quiet: () => boolean, log: (message: string) => void, refreshed?: () => Promise<void> }} options
 */
export function followModels(ctx, { deliver, quiet, log, refreshed = undefined }) {
  const file = path.join(ctx.root, "model-notices.json");
  let timer;
  let work;
  let stopped = false;
  function refresh() {
    if (!ctx.models.enabled || stopped) return Promise.resolve();
    work ??= (async () => {
      await ctx.models.refresh();
      if (stopped) return;
      for (const warning of ctx.models.warnings()) log(`模型清单：${warning}`);
      try {
        await advance(file, ctx.models.snapshot(), { now: ctx.now(), deliver, to: ctx.policy.push.to, quiet });
      } catch (error) {
        log(`模型换代提醒没发成：${error.message}`);
      }
      if (!stopped) await refreshed?.();
    })().catch((error) => log(`模型跟代检查失败：${error.message}`)).finally(() => { work = undefined; });
    return work;
  }
  return {
    start() {
      if (!ctx.models.enabled) return;
      ctx.models.background();
      void refresh();
      timer = setInterval(refresh, HOUR);
      timer.unref?.();
    },
    async stop() {
      stopped = true;
      clearInterval(timer);
      await work;
    },
    refresh,
  };
}
