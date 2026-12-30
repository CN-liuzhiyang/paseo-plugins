import { logDir } from "./config.mjs";
import { paseoExecutor } from "./executor.mjs";
import { modelResolver, rememberModel } from "./model-resolution.mjs";
import { parseTier } from "./models.mjs";
import { loadRoster } from "./roster.mjs";

/** A catalogue check for other processes. It has no run, but refreshes the same remembered models. */
export async function modelCatalog(args, { dir = logDir(), executor = paseoExecutor(), roster } = {}) {
  const requests = new Map();
  function add(tier, thinking, role) {
    const key = JSON.stringify([tier, thinking]);
    if (!requests.has(key)) requests.set(key, { tier, thinking, roles: [] });
    if (role) requests.get(key).roles.push(role);
  }
  for (const [role, { provider, thinking }] of Object.entries((roster ?? await loadRoster()).roles)) {
    if (provider.includes("@")) add(provider, thinking ?? null, role);
  }
  for (const arg of args) {
    const at = arg.lastIndexOf("#");
    add(at < 0 ? arg : arg.slice(0, at), at < 0 ? null : arg.slice(at + 1));
  }
  const resolved = new Map();
  const warnings = new Set();
  const resolve = modelResolver({ dir, executor, warn: (message) => warnings.add(message), record: async (entry) => {
    try {
      await rememberModel(dir, entry);
    } catch (error) {
      warnings.add(`could not remember the model for ${entry.tier}: ${error.message}`);
    }
    resolved.set(JSON.stringify([entry.tier, entry.thinking]), entry);
  } });
  const models = await Promise.all([...requests].map(async ([key, request]) => {
    const { tier, thinking } = request;
    try {
      if (!parseTier(tier)) throw new Error("write a tier such as claude/sonnet@latest");
      if (thinking === "") throw new Error("write a thinking id after #, such as #high, or omit #");
      await resolve(tier, thinking);
      const { provider, heldBack, source } = resolved.get(key);
      return { ...request, provider, heldBack, source, error: null };
    } catch (error) {
      return { ...request, provider: null, heldBack: null, source: null, error: error.message };
    }
  }));
  return { models, warnings: [...warnings] };
}
