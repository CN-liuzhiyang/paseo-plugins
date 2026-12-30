import "./hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { parseModel, parseTier, resolveProvider } from "../runtime/models.mjs";
import { parseRole } from "../runtime/roster.mjs";

const row = (id, ...thinkingOptionIds) => ({ id, thinkingOptionIds });
const all = ["low", "medium", "high", "xhigh"];

const claude = [
  row("claude-opus-5-5", ...all),
  row("claude-opus-5-6", ...all),
  row("claude-opus-5", "off", ...all),
  row("claude-opus-4-8[1m]", "off", ...all),
  row("claude-sonnet-5-6", ...all),
  row("claude-sonnet-5[1m]", ...all),
  row("claude-haiku-4-5"),
  row("claude-haiku-5-5", "off", ...all),
  row("claude-fable-5-1[1m]", ...all),
  row("claude-fable-5-1", ...all),
  row("fable", ...all),
];
const codex = [row("gpt-5.5", ...all), row("gpt-6.1-sol", ...all), row("gpt-6.2-sol", ...all), row("gpt-6-sol", ...all), row("gpt-6.3-astra", ...all), row("gpt-6-luna", ...all)];
const relay = [row("crs-claude/claude-opus-5-5", ...all), row("crs-codex/gpt-6.1-sol", ...all), row("crs-codex/gpt-6.2-sol", ...all)];

const pick = (provider, models, thinking = "high") => resolveProvider(provider, { models, thinking }).provider;

test("a tier is its newest version, whatever the order of the list", () => {
  assert.equal(pick("claude/opus@latest", claude), "claude/claude-opus-5-6");
  assert.equal(pick("claude/opus@latest", [...claude].reverse()), "claude/claude-opus-5-6");
  assert.equal(pick("codex/sol@latest", codex), "codex/gpt-6.2-sol");
  assert.equal(pick("codex/luna@latest", codex), "codex/gpt-6-luna");
});

test("versions compare as numbers", () => {
  assert.equal(pick("claude/opus@latest", [row("claude-opus-5-9", "high"), row("claude-opus-5-10", "high")]), "claude/claude-opus-5-10");
  assert.equal(pick("codex/sol@latest", [row("gpt-9.9-sol", "high"), row("gpt-10-sol", "high")]), "codex/gpt-10-sol");
});

test("variants, aliases, dated snapshots and ids without a tier are not versions", () => {
  for (const id of ["claude-opus-4-8[1m]", "fable", "gpt-5.5", "claude-opus-4-20250514", "deepseek-v4-flash[1m]"]) assert.equal(parseModel(id), null, id);
  assert.equal(pick("claude/fable@latest", claude), "claude/claude-fable-5-1");
});

test("a relay is followed behind its own prefix, not across vendors or into the direct list", () => {
  assert.equal(pick("pi/crs-codex/sol@latest", relay), "pi/crs-codex/gpt-6.2-sol");
  assert.equal(pick("pi/crs-claude/opus@latest", relay), "pi/crs-claude/claude-opus-5-5");
  assert.throws(() => pick("pi/sol@latest", relay), /lists no sol model/);
});

test("a full id stays what it says, without a list", () => {
  for (const provider of ["claude/claude-opus-5-5", "claude/fable", "orch-gate/card"]) {
    assert.deepEqual(resolveProvider(provider), { provider, source: "fixed", heldBack: null });
  }
});

test("a newest version without the thinking level is passed over and named", () => {
  assert.deepEqual(resolveProvider("claude/opus@latest", { models: claude, thinking: "off" }), {
    provider: "claude/claude-opus-5",
    source: "list",
    heldBack: "claude/claude-opus-5-6",
  });
  assert.throws(() => pick("claude/opus@latest", claude, "ultra"), /no version has thinking "ultra"/);
  assert.equal(resolveProvider("claude/haiku@latest", { models: claude }).provider, "claude/claude-haiku-5-5");
});

test("a list that cannot be read falls back to the last result, of this tier only", () => {
  for (const models of [null, []]) {
    assert.deepEqual(resolveProvider("codex/sol@latest", { models, last: "codex/gpt-6.1-sol" }), { provider: "codex/gpt-6.1-sol", source: "last", heldBack: null });
    assert.throws(() => resolveProvider("codex/sol@latest", { models }), /cannot read the models of "codex"/);
    assert.throws(() => resolveProvider("codex/sol@latest", { models, last: "codex/gpt-6-luna" }), /cannot read/);
  }
});

test("a tier the list does not have is an error, not another tier", () => {
  assert.throws(() => pick("claude/sonet@latest", claude), /lists no sonet model/);
});

test("an @ that is not a tier is refused, in a role file too", () => {
  for (const bad of ["claude/sonnet@lastest", "claude/sonnet@", "claude/claude-opus-5-6@latest", "sonnet@latest", "claude/@latest"]) {
    assert.throws(() => parseTier(bad), /is not a tier/, bad);
  }
  const role = (provider) => parseRole("a", `---\nprovider: ${provider}\ndescription: d\n---\n`);
  assert.equal(role("claude/sonnet@latest").provider, "claude/sonnet@latest");
  assert.throws(() => role("claude/sonnet@lastest"), /roles\/a\.md:2: .*is not a tier/);
});
