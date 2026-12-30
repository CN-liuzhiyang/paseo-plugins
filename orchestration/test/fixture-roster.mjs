import { loadRoster, ROLES_DIR } from "../runtime/roster.mjs";

// These tests pin their models so a change to a shipped role cannot affect
// their fingerprints, call counts or fake executors.
const MODELS = {
  fast: "claude/claude-haiku-5-5",
  glance: "claude/claude-haiku-5-5",
  planner: "claude/claude-opus-5-6",
  "reviewer-alt": "codex/gpt-6-luna",
  reviewer: "codex/gpt-6.1-sol",
  steward: "claude/claude-sonnet-5-6",
  worker: "claude/claude-sonnet-5-6",
};

export async function fixtureRoster() {
  const roster = await loadRoster([ROLES_DIR]);
  for (const [role, provider] of Object.entries(MODELS)) roster.roles[role].provider = provider;
  return roster;
}
