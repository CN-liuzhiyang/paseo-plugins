// Model lists, remembered choices, and the choices locked to a line of runs.
// models.mjs supplies the tier rules independently of the executor and disk.
import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runIdProblem } from "./claim.mjs";
import { eventsFile, readEvents } from "./events.mjs";
import { matchesTier, modelResolutionEventFits, parseTier, resolveProvider } from "./models.mjs";
import { bindRole } from "./roster.mjs";
import { withLock } from "./workspaces.mjs";

const keyOf = ({ host, tier, thinking }) => JSON.stringify([host, tier, thinking]);
const nullableString = (value) => value === null || typeof value === "string";

export function modelChangeLines({ host, tier, thinking, provider, previous, heldBack }) {
  const label = `${tier}${thinking ? ` (${thinking})` : ""}${host ? ` · ${host}` : ""}`;
  return [
    ...(previous ? [`模型换代 ${label} · ${previous} → ${provider}`] : []),
    ...(heldBack ? [`模型保留 ${label} · ${provider}，${heldBack} 缺少 ${thinking}`] : []),
  ];
}

function readRemembered(file) {
  let value;
  try {
    value = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return new Map();
    throw error;
  }
  if (value?.version !== 1 || !Array.isArray(value.models)) return new Map();
  const models = new Map();
  for (const entry of value.models) {
    if (!entry || !nullableString(entry.host) || !nullableString(entry.thinking) || !matchesTier(entry.provider, entry.tier)) return new Map();
    models.set(keyOf(entry), entry);
  }
  return models;
}

const rememberedFile = (dir) => path.join(dir, "model-resolutions.json");

/** Merge under the lock, and publish by renaming a sibling so a reader always gets one complete file. */
export function rememberModel(dir, { host, tier, thinking, provider, source }) {
  if (source !== "list") return null;
  const entry = { host, tier, thinking, provider };
  const file = rememberedFile(dir);
  return withLock(`${file}.lock`, {}, async () => {
    const models = readRemembered(file);
    const key = keyOf(entry);
    const previous = models.get(key)?.provider ?? null;
    if (previous === entry.provider) return null;
    models.set(key, entry);
    const next = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(next, JSON.stringify({ version: 1, models: [...models.values()] }, null, 2) + "\n", { flag: "wx" });
      // Windows can refuse the replacement while another process is reading the old file.
      for (let attempt = 0; ; attempt += 1) {
        try {
          renameSync(next, file);
          break;
        } catch (error) {
          if (error.code !== "EPERM" || attempt === 5) throw error;
          await delay(10 * 2 ** attempt);
        }
      }
    } finally {
      rmSync(next, { force: true });
    }
    return previous;
  });
}

/** Read the ancestors under the line's lock. Keep an explicit resolution even if no agent call used it. */
export function readModelHistory(dir, lineage, resumeOf, roster) {
  const pins = new Map();
  const legacy = new Map();
  const seen = new Set();
  for (let id = resumeOf; id !== null;) {
    if (runIdProblem(id) || seen.has(id)) throw new Error(`invalid resume ancestry for line ${lineage}: ${id}`);
    seen.add(id);
    const events = readEvents(eventsFile(dir, id));
    const start = events[0];
    if (start?.kind !== "run.start" || start.runId !== id || (start.lineage ?? id) !== lineage) {
      throw new Error(`cannot read model choices from ${id}: its run.start is not on line ${lineage}`);
    }
    const resolved = new Set();
    for (const event of events) {
      if (event.kind !== "model.resolved") continue;
      if (!modelResolutionEventFits(event)) throw new Error(`cannot read the model resolution at seq ${event.seq} of ${id}`);
      const key = keyOf(event);
      pins.set(key, event.provider);
      resolved.add(key);
    }
    // Old call.start records cannot distinguish an explicit provider override from the role's own provider.
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index];
      if (event.kind !== "call.start" || typeof event.role !== "string" || !Object.hasOwn(roster.roles, event.role)) continue;
      const tier = roster.roles[event.role]?.provider;
      if (!matchesTier(event.provider, tier)) continue;
      const key = keyOf({ host: start.host ?? null, tier, thinking: event.thinking ?? null });
      if (resolved.has(key)) continue;
      if (!legacy.has(key)) legacy.set(key, new Set());
      legacy.get(key).add(event.provider);
    }
    id = start.resumeOf ?? null;
  }
  return { pins, legacy };
}

/**
 * One inventory request per family, and one resolution per tier/thinking pair.
 * Without a recorder the caller only reads the remembered file (for example orch check).
 */
export function modelResolver({ dir, host = null, executor, history, record, warn }) {
  const file = rememberedFile(dir);
  const lists = new Map();
  const resolutions = new Map();
  const list = (family) => {
    if (!lists.has(family)) {
      lists.set(family, Promise.resolve().then(() => executor.listModels(family)).then(
        (rows) => ({ rows }),
        (error) => ({ error }),
      ));
    }
    return lists.get(family);
  };
  async function resolve(entry, family) {
    const { tier, thinking } = entry;
    const key = keyOf(entry);
    const prior = history?.();
    const inherited = prior?.pins.get(key);
    const old = prior?.legacy.get(key);
    const provider = inherited ?? old?.values().next().value;
    if (provider) {
      if (!inherited && old.size > 1) {
        const others = [...old].slice(1).join(", ");
        warn?.(`${tier} (thinking ${thinking ?? "default"}): using ${provider} from the most recent legacy call. Other legacy calls used ${others}`);
      }
      if (record) await record({ ...entry, provider, source: inherited ? "lineage" : "legacy", heldBack: null });
      return provider;
    }

    const { rows, error: listError } = await list(family);
    const models = Array.isArray(rows) && rows.every((row) => typeof row?.id === "string" &&
      (row.thinkingOptionIds == null || Array.isArray(row.thinkingOptionIds))) ? rows : null;
    const last = models?.length ? null : (readRemembered(file).get(key)?.provider ?? null);
    let picked;
    try {
      picked = resolveProvider(tier, { thinking, models, last });
    } catch (error) {
      if (!listError) throw error;
      throw new Error(`${error.message}: ${listError.message ?? listError}`, { cause: listError });
    }
    if (picked.source === "last") {
      const why = listError?.message ?? listError ?? (models ? "empty model list" : "invalid model list");
      warn?.(`could not read the model list for "${family}"${host ? ` on ${host}` : ""}. Using remembered models: ${why}`, family);
    }
    if (record) await record({ ...entry, ...picked });
    return picked.provider;
  }
  return (tier, thinking = null) => {
    const wanted = parseTier(tier);
    if (!wanted) return tier;
    const entry = { host, tier, thinking };
    const key = keyOf(entry);
    if (!resolutions.has(key)) resolutions.set(key, resolve(entry, wanted.family));
    return resolutions.get(key);
  };
}

/** Preserve the binding's thinking and instructions when replacing the provider. Fixed calls stay synchronous. */
export function resolveBound(bound, resolve) {
  const provider = resolve(bound.provider, bound.thinking);
  return typeof provider === "string" ? bound : provider.then((full) => ({ ...bound, provider: full }));
}

/** Start all the role lookups together. A failed role only throws when its provider is read. */
export async function resolveRoster(roster, resolve) {
  const entries = await Promise.all(Object.entries(roster.roles).map(async ([name, entry]) => {
    if (!entry?.provider?.includes("@")) return [name, entry];
    try {
      return [name, await resolveBound(entry, resolve)];
    } catch (error) {
      return [name, { ...entry, get provider() { throw error; } }];
    }
  }));
  return { ...roster, roles: Object.fromEntries(entries) };
}

/** A tier override uses the effective thinking. Compare full ids when an override might name the role's own model. */
export function bindModelCall(roster, resolved, options, resolve) {
  const { role, provider, thinking } = options;
  const configured = role != null && Object.hasOwn(roster.roles, role) ? roster.roles[role] : null;
  if (!provider && thinking == null) return bindRole(resolved, options);
  if (!configured || !provider || provider === configured.provider || thinking != null) {
    return resolveBound(bindRole(roster, options), resolve);
  }
  // An explicit full id (or another tier) can inherit a pinned level only if it is the same full model.
  if (!configured.thinking) return resolveBound(bindRole(roster, options), resolve);
  const full = resolve(provider, configured.thinking);
  const bind = (id) => bindRole(resolved, { ...options, provider: id });
  return typeof full === "string" ? bind(full) : full.then(bind);
}
