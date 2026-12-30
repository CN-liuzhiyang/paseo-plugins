import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { orchCommand, orchLogDir, runEnv } from "./flows.mjs";

export const isTier = (provider) => typeof provider === "string" && provider.includes("@");
export const modelKey = ({ tier, thinking }) => JSON.stringify([tier, thinking ?? null]);

function requestsOf(policy) {
  const requests = new Map();
  const roles = policy.roles ?? {};
  function add(role, name) {
    if (!isTier(role?.provider)) return;
    const key = modelKey({ tier: role.provider, thinking: role.thinking });
    if (!requests.has(key)) requests.set(key, { tier: role.provider, thinking: role.thinking ?? null, names: [] });
    const { names } = requests.get(key);
    if (!names.includes(name)) names.push(name);
  }
  for (const [name, role] of Object.entries(roles)) {
    add(role, name);
    const chat = roles[policy.chat?.role] ?? role;
    for (const base of [chat, roles[policy.drive?.role] ?? chat]) {
      if (role?.chat) add({ ...base, ...role.chat }, `${name} 对话`);
    }
  }
  return requests;
}

async function queryModels({ orch, env }, requests) {
  if (!orch) throw new Error("找不到编排命令。请在 policy.json 的 flows.orch 填 orch.mjs 的完整路径。");
  const args = requests.map(({ tier, thinking }) => thinking == null ? tier : `${tier}#${thinking}`);
  try {
    const { stdout } = await promisify(execFile)(
      process.env.AFFAIR_NODE || "node", [orch, "models", ...args],
      { env, timeout: 20_000, windowsHide: true },
    );
    const result = JSON.parse(stdout);
    if (!Array.isArray(result?.models)) throw new Error("编排命令没有返回模型清单");
    return result;
  } catch (error) {
    throw new Error(`读不到模型清单。请检查 flows.orch 和 Paseo 是否可用（${error.stderr?.trim() || error.message}）`, { cause: error });
  }
}

function remembered(dir, key) {
  try {
    const data = JSON.parse(readFileSync(path.join(dir, "model-resolutions.json"), "utf8"));
    return data?.version === 1 && Array.isArray(data.models)
      ? data.models.find((entry) => entry?.host === null && modelKey(entry) === key)?.provider
      : undefined;
  } catch (error) {
    if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

const isFull = (provider) => typeof provider === "string" && provider.includes("/") && !isTier(provider);

/** Each command reads at first use. The plugin refreshes in the background and uses its current snapshot. */
export function modelClient({ policy, bin, paseoHome, query = queryModels }) {
  const requested = requestsOf(policy);
  const rows = new Map();
  const last = new Map();
  let inBackground = false;
  let attempted = false;
  let failure;
  let pending;
  let warnings = [];

  function refresh(extra = null) {
    const requests = new Map(requested);
    if (extra && !requests.has(modelKey(extra))) requests.set(modelKey(extra), extra);
    if (requests.size === 0) return Promise.resolve();
    if (pending) return pending;
    pending = (async () => {
      attempted = true;
      try {
        const env = runEnv(process.env, { paseoHome, logDir: orchLogDir(policy) });
        if (paseoHome) delete env.PASEO_HOST;
        const result = await query({ orch: orchCommand(policy, bin), env }, [...requests.values()]);
        rows.clear();
        failure = undefined;
        warnings = result.warnings ?? [];
        for (const item of result.models) {
          const key = modelKey(item);
          rows.set(key, { ...item, names: [...(item.roles ?? []), ...(requested.get(key)?.names ?? [])] });
          if (isFull(item.provider)) last.set(key, item.provider);
        }
      } catch (error) {
        failure = error.message;
      }
    })().finally(() => { pending = undefined; });
    return pending;
  }

  function why(key, tier) {
    if (!attempted || (pending && !rows.has(key))) return `${tier} 还在读取，请稍后再试。`;
    return `暂时用不了 ${tier}。请检查 policy.json 的档位和推理档位，或运行 affair doctor。${failure ?? rows.get(key)?.error ?? ""}`;
  }

  /** The model of a tier: from the last list that could be read, else the one the orchestration remembers. */
  function known(key) {
    return [last.get(key), remembered(orchLogDir(policy), key)].find(isFull);
  }

  async function pick(role) {
    if (!isTier(role.provider)) return role;
    const request = { tier: role.provider, thinking: role.thinking ?? null };
    const key = modelKey(request);
    if (!inBackground && !rows.has(key)) {
      await pending;
      if (!rows.has(key)) await refresh(request);
    }
    const provider = known(key);
    if (provider) return { ...role, provider };
    throw new Error(why(key, request.tier));
  }

  /** Tiers that have no model at all. One that goes on with an older model is in warnings. No error text: a changed text is a new card. */
  function problems() {
    return [...requested].filter(([key]) => !known(key))
      .map(([, { tier, names }]) => ({ key: "roles", text: `${names.join("、")} 的模型档位 ${tier} 暂时用不了。请检查 policy.json 的档位和推理档位，或运行 affair doctor。` }));
  }

  return {
    enabled: requested.size > 0,
    background: () => { inBackground = true; },
    pick, refresh, problems,
    snapshot: () => failure ? [] : [...rows.values()],
    warnings: () => failure ? [failure] : [...warnings, ...[...rows.values()].filter((row) => row.error).map((row) => `${row.tier}：${row.error}`)],
  };
}
