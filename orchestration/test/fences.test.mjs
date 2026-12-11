import "./hermetic.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { parseConfig } from "../runtime/config.mjs";
import { fenceFor } from "../runtime/fences.mjs";
import { checkFlow } from "../runtime/flow.mjs";

const file = "machine/config.json";
const none = { mode: "read-only", enforced: true, note: "The provider's read-only mode blocks writes (source)." };
const workspace = { mode: null, enforced: false, note: "The provider has no selectable workspace mode (source)." };

test("fenceFor and checkFlow use locally configured fences", async () => {
  await writeFile(process.env.ORCH_CONFIG, JSON.stringify({ fences: { "acme-dev": { none, workspace } } }));

  assert.deepEqual(fenceFor("acme-dev/group/model", "none"), none);
  assert.deepEqual(fenceFor("acme-dev/model", "workspace"), workspace);
  assert.throws(() => fenceFor("acme-dev/model", "ask-human"), /acme-dev has no "ask-human" fence.*config\.json/);
  assert.throws(() => fenceFor("constructor/model", "none"), /No fence for provider family "constructor".*"fences" in config\.json/);

  const flow = fileURLToPath(new URL("../flows/advisor.mjs", import.meta.url));
  const { ok, warnings } = await checkFlow(flow, {
    roster: { roles: { acme: { provider: "acme-dev/model" }, other: { provider: "other/model" } } },
  });
  assert.equal(ok, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /role "other".*has no built-in or configured fence/);
});

test("config cannot override any built-in family", () => {
  for (const family of ["claude", "codex", "pi", "orch-gate"]) {
    const source = JSON.stringify({ fences: { [family]: { none } } });
    assert.throws(
      () => parseConfig(source, file),
      (error) => error.message.startsWith(`${file}: "fences"`) &&
        error.message.includes(`built-in provider family "${family}" cannot be overridden`),
    );
  }
});

test("config names the file and rejects malformed fences", () => {
  const cases = [
    [[], /expected an object keyed by provider family/],
    [{ "acme/model": { none } }, /not a provider family name/],
    [{ acme: null }, /must be an object keyed by fence level/],
    [{ acme: { readonly: none } }, /unknown fence level/],
    [{ acme: { none: [] } }, /must be an object/],
    [{ acme: { none: { enforced: true, note: none.note } } }, /exactly mode, enforced, and note/],
    [{ acme: { none: { mode: none.mode, note: none.note } } }, /exactly mode, enforced, and note/],
    [{ acme: { none: { mode: none.mode, enforced: true } } }, /exactly mode, enforced, and note/],
    [{ acme: { none: { ...none, typo: true } } }, /exactly mode, enforced, and note/],
    [{ acme: { none: { ...none, mode: "" } } }, /mode must be a non-blank mode id or null/],
    [{ acme: { none: { ...none, enforced: "true" } } }, /enforced must be a boolean/],
    [{ acme: { none: { ...none, note: "" } } }, /note must be a non-blank string/],
    [{ acme: { none: { ...none, note: "   " } } }, /note must be a non-blank string/],
  ];
  for (const [fences, problem] of cases) {
    assert.throws(
      () => parseConfig(JSON.stringify({ fences }), file),
      (error) => error.message.startsWith(`${file}: "fences"`) && problem.test(error.message),
      JSON.stringify(fences),
    );
  }
});
