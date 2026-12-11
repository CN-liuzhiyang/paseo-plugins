// Per-machine settings. They live outside every repository, in
// ~/.paseo-orchestration/config.json, because they are facts about one machine
// -- where Paseo is installed, which private role directories to add, where
// audit logs go -- and this code is public.
//
//   {
//     "paseoInstallDir": "C:\\Users\\me\\AppData\\Local\\Programs\\Paseo",
//     "rolesDirs": ["D:\\private\\roles"],
//     "flowsDirs": ["D:\\private\\flows"],
//     "logDir": "D:\\private\\logs",
//     "hosts": { "build-box": "ssh://me@build-box", "home": "https://app.paseo.sh/#offer=..." },
//     "fences": { "acme": { "none": { "mode": "read-only", "enforced": false, "note": "Read-only mode listed by the provider; enforcement untested." } } },
//     "stewards": { "*": { "cwd": "D:\\private\\ops", "guide": ["D:\\private\\GUIDE.md"] }, "build-and-ship": { "agent": "<agent id>" } }
//   }
//
// `flowsDirs` is where `orch.mjs run <name>` looks for a flow by its name (the
// file name without .mjs), after the shipped flows/. A name found twice is an error.
//
// `hosts` names the daemons `orch.mjs run --host <name>` can reach. A pairing
// URL is a credential -- whoever holds it can drive that daemon -- so it lives
// here and runs record only the name.
// `fences` adds families outside the built-in fence table. Each declared level
// takes a mode id (or null for a provider without selectable modes), an
// `enforced` boolean and a non-blank `note` recording the mode's basis.
//
// `stewards` says who is told when a run ends that nobody is waiting for (wake.mjs, CONVENTIONS.md "跑完叫醒"): by flow name, `*` for
// the flows not named. Each is exactly one of `agent` (a session that is already there), `workspace` (a Paseo workspace id) or `cwd` (a
// directory: its workspace is found or made), where a session with the label orch-steward is looked for and, if there is none, started;
// `role` (a role of the roster, default "steward") is what that session runs as, and `guide` the files it is told to read first.
//
// Every key is optional; a missing file means all defaults. Parsing is strict
// for the same reason roles are: a misspelled key that is silently ignored is a
// machine that silently runs on defaults. ORCH_CONFIG points at another file.
// The older environment variables (PASEO_INSTALL_DIR, ORCH_LOG_DIR) still win
// over the file, so a single run can be redirected without editing it.

import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { FENCES, LEVELS } from "./builtin-fences.mjs";

export const CONFIG_HOME = path.join(os.homedir(), ".paseo-orchestration");

const STEWARD_FLOW = /^(\*|[a-z][a-z0-9-]*)$/;
const PROVIDER_FAMILY = /^[a-z][a-z0-9-]*$/;
const filled = (v) => typeof v === "string" && v.length > 0;

/** Why `stewards` does not fit, or true. */
function stewardsProblem(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "it is an object of flow name (or *) to { agent | workspace | cwd }";
  for (const [flow, spec] of Object.entries(value)) {
    if (!STEWARD_FLOW.test(flow)) return `"${flow}" is not a flow name or *`;
    if (spec === null || typeof spec !== "object" || Array.isArray(spec)) return `"${flow}" is not an object`;
    const unknown = Object.keys(spec).filter((k) => !["agent", "workspace", "cwd", "role", "guide"].includes(k));
    if (unknown.length > 0) return `"${flow}" has unknown key ${unknown.join(", ")}; keys: agent | workspace | cwd, role, guide`;
    const where = ["agent", "workspace", "cwd"].filter((k) => k in spec);
    if (where.length !== 1) return `"${flow}" says where in exactly one of agent, workspace, cwd`;
    if (!filled(spec[where[0]])) return `"${flow}": ${where[0]} is a non-empty string`;
    if ("role" in spec && !filled(spec.role)) return `"${flow}": role is a non-empty string`;
    if ("guide" in spec && !(Array.isArray(spec.guide) && spec.guide.every(filled))) return `"${flow}": guide is a list of file paths`;
  }
  return true;
}

/** Why `fences` does not fit, or true. */
function fencesProblem(value) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return "expected an object keyed by provider family";
  for (const [family, levels] of Object.entries(value)) {
    if (!PROVIDER_FAMILY.test(family)) return `"${family}" is not a provider family name (expected ${PROVIDER_FAMILY})`;
    if (Object.hasOwn(FENCES, family)) return `built-in provider family "${family}" cannot be overridden`;
    if (levels === null || typeof levels !== "object" || Array.isArray(levels)) return `"${family}" must be an object keyed by fence level`;
    for (const [level, fence] of Object.entries(levels)) {
      const at = `"${family}.${level}"`;
      if (!LEVELS.includes(level)) return `${at} is an unknown fence level (expected ${LEVELS.join(", ")})`;
      if (fence === null || typeof fence !== "object" || Array.isArray(fence)) return `${at} must be an object`;
      const fields = Object.keys(fence);
      if (fields.length !== 3 || !["mode", "enforced", "note"].every((key) => Object.hasOwn(fence, key))) {
        return `${at} must contain exactly mode, enforced, and note`;
      }
      if (!(fence.mode === null || typeof fence.mode === "string" && fence.mode.trim())) return `${at}.mode must be a non-blank mode id or null`;
      if (typeof fence.enforced !== "boolean") return `${at}.enforced must be a boolean`;
      if (typeof fence.note !== "string" || !fence.note.trim()) return `${at}.note must be a non-blank string`;
    }
  }
  return true;
}

const KEYS = {
  paseoInstallDir: (v) => typeof v === "string" && v.length > 0,
  rolesDirs: (v) => Array.isArray(v) && v.every((d) => typeof d === "string" && d.length > 0),
  flowsDirs: (v) => Array.isArray(v) && v.every((d) => typeof d === "string" && d.length > 0),
  logDir: (v) => typeof v === "string" && v.length > 0,
  hosts: (v) =>
    v !== null && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((e) => typeof e === "string" && e.length > 0),
  fences: fencesProblem,
  stewards: stewardsProblem,
};

/** Parse one config document. Throws naming the file on anything unexpected. */
export function parseConfig(source, where) {
  const unmarked = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  let value;
  try {
    value = JSON.parse(unmarked);
  } catch (error) {
    throw new Error(`${where}: not valid JSON (${error.message})`);
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${where}: must be a JSON object`);
  }
  for (const [key, entry] of Object.entries(value)) {
    if (!Object.hasOwn(KEYS, key)) {
      throw new Error(`${where}: unknown key "${key}"; known keys: ${Object.keys(KEYS).join(", ")}`);
    }
    const verdict = KEYS[key](entry);
    if (verdict !== true) throw new Error(`${where}: "${key}" has the wrong shape${typeof verdict === "string" ? `: ${verdict}` : ""}`);
  }
  return value;
}

let cached;

/** @returns {{ paseoInstallDir?: string, rolesDirs?: string[], flowsDirs?: string[], logDir?: string, hosts?: Record<string, string>,
 *   fences?: Record<string, Record<string, { mode: string | null, enforced: boolean, note: string }>>,
 *   stewards?: Record<string, { agent?: string, workspace?: string, cwd?: string, role?: string, guide?: string[] }> }} */
export function loadConfig() {
  if (cached) return cached;
  const file = process.env.ORCH_CONFIG ?? path.join(CONFIG_HOME, "config.json");
  let source;
  try {
    source = readFileSync(file, "utf8");
  } catch (error) {
    // Only an absent default file means "no settings". A file named through
    // ORCH_CONFIG that cannot be read is a mistake worth stopping on.
    if (error.code === "ENOENT" && !process.env.ORCH_CONFIG) return (cached = {});
    throw new Error(`${file}: cannot read (${error.code ?? error.message})`);
  }
  return (cached = parseConfig(source, file));
}

/**
 * Where run events go: ORCH_LOG_DIR, then `logDir` in config.json, then
 * ~/.paseo-orchestration/logs. Outside every checkout by default: the events
 * hold full prompts and agent output, and this code is public.
 */
export function logDir() {
  return process.env.ORCH_LOG_DIR ?? loadConfig().logDir ?? path.join(CONFIG_HOME, "logs");
}

/**
 * A run's --host: a name from `hosts` in config.json, or an endpoint given
 * as is. Returns what Paseo connects to and what the run records. A pairing
 * URL given directly is refused, so that it never lands in an events file.
 *
 * @returns {{ endpoint: string, label: string }}
 */
export function resolveHost(host) {
  const hosts = loadConfig().hosts ?? {};
  if (Object.hasOwn(hosts, host)) return { endpoint: hosts[host], label: host };
  if (host.includes("#offer=")) {
    throw new Error(`--host: a pairing URL is a credential; name it under "hosts" in ${path.join(CONFIG_HOME, "config.json")} and pass the name`);
  }
  return { endpoint: host, label: host };
}
