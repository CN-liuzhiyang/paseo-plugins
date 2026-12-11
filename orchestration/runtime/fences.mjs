// Fences: which provider mode a call runs in, per blast radius, and whether
// that mode actually holds the line or only asks the model to.
//
// A step declares `effects` (step.mjs); the gate's carrier needs `ask-human`.
// The fence tables turn those into a Paseo `--mode` per provider family. It is data
// on purpose: the old rule lived in an if statement keyed on family names, and
// scripts passed provider words like "auto" themselves. Now a script names a
// blast radius and a role, and nothing else.
//
// A family missing from both the built-ins and config.json, or a level
// a family cannot provide, is an error. Running in Paseo's default mode is how a
// structured call ends up waiting on a permission nobody will answer, after
// the tokens are spent.

import { FENCES, LEVELS } from "./builtin-fences.mjs";
import { loadConfig } from "./config.mjs";

export { FENCES, LEVELS };

/** The built-in or configured fences for a family, if any. */
export function fenceTableFor(family) {
  if (Object.hasOwn(FENCES, family)) return FENCES[family];
  const { fences } = loadConfig();
  if (fences && Object.hasOwn(fences, family)) return fences[family];
}

/**
 * The fence one call runs behind.
 *
 * @param {string} provider `<family>/<model>`
 * @param {"none" | "workspace" | "ask-human" | "none-unattended"} level
 * @returns {{ mode: string | null, enforced: boolean, note: string }}
 */
export function fenceFor(provider, level) {
  if (!LEVELS.includes(level)) throw new TypeError(`unknown fence level "${level}"; levels: ${LEVELS.join(", ")}`);
  const family = String(provider).split("/")[0];
  const table = fenceTableFor(family);
  if (!table) {
    throw new Error(
      `No fence for provider family "${family}" (${provider}). Add it to runtime/builtin-fences.mjs or under "fences" in config.json, ` +
        `with a mode per level and where that mode comes from. Paseo's default mode is not used as a fallback.`,
    );
  }
  const fence = table[level];
  if (!fence) {
    const builtIn = Object.hasOwn(FENCES, family);
    const reason = builtIn && level === "ask-human" ? "its modes cannot hold every write for a person" : "not declared";
    throw new Error(`${family} has no "${level}" fence: ${reason} (${builtIn ? "runtime/builtin-fences.mjs" : "config.json"})`);
  }
  return { ...fence };
}
