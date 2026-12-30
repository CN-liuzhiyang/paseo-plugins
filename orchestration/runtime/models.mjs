// A provider that follows its tier: `claude/sonnet@latest` is the newest Sonnet Paseo lists, `pi/relay/sol@latest` the
// newest Sol behind that relay. A provider without `@` is a model by its full id and stays what it says.
//
// The suffix is required because a list can hold an alias that is spelled like a tier (`fable`, taken from the
// harness's own settings): `claude/fable` is that alias, `claude/fable@latest` is not.
//
// Everything here is a pure function of the list it is given. Reading the list, remembering the last result and
// keeping one run on one model are the caller's.

const TIER = /^([a-z][a-z0-9-]*)\/((?:[^\s"'/@]+\/)*)([a-z]+)@latest$/;

// A minor version has at most two digits, so that a dated snapshot (claude-opus-4-20250514) is not read as version 4.20250514.
const MODELS = [
  { shape: /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?$/, read: ([, tier, major, minor]) => ({ tier, major, minor }) },
  { shape: /^gpt-(\d+)(?:\.(\d+))?-([a-z]+)$/, read: ([, major, minor, tier]) => ({ tier, major, minor }) },
];

/**
 * What a provider follows, or null when it names one model. Throws on an `@` that is not a tier: a misspelled
 * suffix would otherwise be sent to Paseo as part of a model id.
 *
 * @param {string} provider
 * @returns {{ family: string, prefix: string, tier: string } | null}
 */
export function parseTier(provider) {
  if (!provider.includes("@")) return null;
  const match = TIER.exec(provider);
  if (!match) throw new Error(`"${provider}" is not a tier; write <family>/<tier>@latest, e.g. claude/sonnet@latest`);
  const [, family, prefix, tier] = match;
  return { family, prefix, tier };
}

/** The tier and version in a model id, or null for an alias, a `[1m]` variant, or an id without a tier. */
export function parseModel(id) {
  const cut = id.lastIndexOf("/") + 1;
  for (const { shape, read } of MODELS) {
    const match = shape.exec(id.slice(cut));
    if (!match) continue;
    const { tier, major, minor } = read(match);
    return { prefix: id.slice(0, cut), tier, version: [Number(major), Number(minor ?? 0)] };
  }
  return null;
}

const newestFirst = (a, b) => b.version[0] - a.version[0] || b.version[1] - a.version[1];

/**
 * The model a provider runs on now.
 *
 * - The newest version of the tier that has the thinking level asked for. When that is not the newest there is,
 *   `heldBack` names the one passed over: dropping the level instead would lower the depth silently.
 * - `models` null or empty means the list could not be read; `last`, the full provider this resolved to before,
 *   is used then. Without one it throws.
 *
 * @param {string} provider a tier, or a full id, which comes back unchanged
 * @param {{ thinking?: string | null, models?: { id: string, thinkingOptionIds?: string[] }[] | null, last?: string | null }} [options]
 *   `models` are the rows of `paseo provider models <family> --json`
 * @returns {{ provider: string, source: "fixed" | "list" | "last", heldBack: string | null }}
 */
export function resolveProvider(provider, { thinking = null, models = null, last = null } = {}) {
  const wanted = parseTier(provider);
  if (!wanted) return { provider, source: "fixed", heldBack: null };
  const { family, prefix, tier } = wanted;

  if (!models?.length) {
    if (last && follows(last, wanted)) return { provider: last, source: "last", heldBack: null };
    throw new Error(`${provider}: cannot read the models of "${family}", and it has not been resolved before`);
  }

  const versions = models
    .map((model) => ({ model, ...parseModel(model.id) }))
    .filter((v) => v.tier === tier && v.prefix === prefix)
    .sort(newestFirst);
  if (versions.length === 0) throw new Error(`${provider}: "${family}" lists no ${prefix}${tier} model with a version`);

  const fit = versions.find((v) => !thinking || (v.model.thinkingOptionIds ?? []).includes(thinking));
  if (!fit) throw new Error(`${provider}: no version has thinking "${thinking}"`);
  return {
    provider: `${family}/${fit.model.id}`,
    source: "list",
    heldBack: fit === versions[0] ? null : `${family}/${versions[0].model.id}`,
  };
}

/** Whether a full provider is a version of this tier: a remembered result is only good for the tier it was made for. */
function follows(provider, { family, prefix, tier }) {
  if (!provider.startsWith(`${family}/`)) return false;
  const model = parseModel(provider.slice(family.length + 1));
  return model !== null && model.prefix === prefix && model.tier === tier;
}

export function matchesTier(provider, tier) {
  if (typeof provider !== "string" || typeof tier !== "string") return false;
  const match = TIER.exec(tier);
  if (!match) return false;
  const [, family, prefix, name] = match;
  return follows(provider, { family, prefix, tier: name });
}

export function modelResolutionEventFits(event) {
  return (event.host === null || typeof event.host === "string") &&
    (event.thinking === null || typeof event.thinking === "string") &&
    matchesTier(event.provider, event.tier) && ["list", "last", "lineage", "legacy"].includes(event.source) &&
    (event.previous === null || (event.source === "list" && matchesTier(event.previous, event.tier) && event.previous !== event.provider)) &&
    (event.heldBack === null || (event.source === "list" && matchesTier(event.heldBack, event.tier) && event.heldBack !== event.provider));
}
