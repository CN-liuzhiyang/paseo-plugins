import "./hermetic.mjs";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { modelCatalog } from "../runtime/model-catalog.mjs";
import { tempDir } from "./temp.mjs";

test("model catalog checks the roster and requested tiers, saves results and isolates individual failures", async () => {
  const dir = await tempDir("orch-model-catalog-");
  const roster = { roles: {
    worker: { provider: "claude/sonnet@latest", thinking: "high" },
    steward: { provider: "claude/sonnet@latest", thinking: "high" },
    gate: { provider: "orch-gate/card" },
  } };
  const lists = [];
  const executor = { listModels: async (family) => {
    lists.push(family);
    if (family === "pi") throw new Error("relay offline");
    if (family === "codex") return [{ id: "gpt-6.2-sol", thinkingOptionIds: ["high"] }];
    return [{ id: "claude-sonnet-5-6", thinkingOptionIds: ["high"] }, { id: "claude-sonnet-5-7", thinkingOptionIds: ["medium"] }];
  } };
  const result = await modelCatalog([
    "claude/sonnet@latest#high", "claude/sonnet@latest", "codex/sol@latest#high",
    "pi/relay/sol@latest#high", "codex/sol@latset#high", "codex/sol@latest#",
  ], { dir, executor, roster });
  assert.deepEqual(lists.sort(), ["claude", "codex", "pi"]);
  const [held, latest, codex, relay, typo, empty] = result.models;
  assert.deepEqual(held, {
    tier: "claude/sonnet@latest", thinking: "high", roles: ["worker", "steward"],
    provider: "claude/claude-sonnet-5-6", heldBack: "claude/claude-sonnet-5-7", source: "list", error: null,
  });
  assert.equal(latest.provider, "claude/claude-sonnet-5-7");
  assert.equal(codex.provider, "codex/gpt-6.2-sol");
  assert.match(relay.error, /relay offline/);
  assert.match(typo.error, /not a tier/);
  assert.match(empty.error, /thinking id/);
  const cache = JSON.parse(await readFile(path.join(dir, "model-resolutions.json"), "utf8"));
  assert.equal(cache.models.length, 3);
  const later = await modelCatalog(["codex/sol@latest#high"], { dir, roster, executor: { listModels: async () => { throw new Error("offline"); } } });
  assert.ok(later.models.every((entry) => entry.source === "last"));
  assert.ok(later.warnings.every((warning) => warning.includes("offline")));
});
