import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

// The paseo CLI, called with an argument array. paseo.cmd goes through cmd.exe, which splits "30 9 3 11 *" and mangles
// Chinese; the Windows install is started the way paseo.cmd itself starts it. PASEO_BIN names a script to run with
// node instead (the tests' fake paseo).

const installDirOf = () => {
  const named = process.env.PASEO_INSTALL_DIR;
  if (named) return named;
  if (/^paseo(fork)?\.exe$/i.test(path.basename(process.execPath))) return path.dirname(process.execPath);
  try {
    const dir = JSON.parse(readFileSync(path.join(os.homedir(), ".paseo-orchestration", "config.json"), "utf8")).paseoInstallDir;
    if (typeof dir === "string" && dir) return dir;
  } catch {
    // no machine config
  }
  return null;
};

function launch() {
  if (process.env.PASEO_BIN) return { exe: process.execPath, head: [process.env.PASEO_BIN], env: {} };
  if (process.platform === "win32") {
    const dir = installDirOf();
    if (!dir) throw new Error("找不到 Paseo 的安装目录：设 PASEO_INSTALL_DIR，或在 ~/.paseo-orchestration/config.json 里写 paseoInstallDir");
    const resources = path.join(dir, "resources");
    const runner = path.join(resources, "app.asar.unpacked", "dist", "daemon", "node-entrypoint-runner.js");
    const cli = path.join(resources, "app.asar", "node_modules", "@getpaseo", "cli", "dist", "index.js");
    if (!existsSync(path.join(dir, "Paseo.exe")) || !existsSync(runner)) throw new Error(`Paseo 安装目录不对：${dir}`);
    return { exe: path.join(dir, "Paseo.exe"), head: ["--disable-warning=DEP0040", runner, "node-script", cli], env: { ELECTRON_RUN_AS_NODE: "1", PASEO_NODE_ENV: "production", PASEO_DESKTOP_MANAGED: "1" } };
  }
  return { exe: "paseo", head: [], env: {} };
}

/** @returns {(args: string[]) => Promise<{stdout: string, stderr: string, exitCode: number}>} a runner bound to one daemon home (null: the default). */
export function makeRun({ home = process.env.PASEO_HOME || null, timeoutMs = 60_000, scheduleScript = "" } = {}) {
  // detachAfterMs: a command that stays running past that long (run-once waits for the whole look) is let go of, not waited for.
  return (args, { detachAfterMs = 0 } = {}) =>
    new Promise((resolve, reject) => {
      const { exe, head, env } = launch();
      if (scheduleScript) {
        if (head.at(-2) !== "node-script") throw new Error("更新计划的推理档位需要带 Node runner 的 Paseo 桌面版。");
        const cli = head.pop();
        const sdk = path.resolve(path.dirname(cli), "..", "..", "client", "dist", "node", "lean.js");
        head.push(scheduleScript, sdk);
      }
      const argv = [...args, ...(home ? ["--home", home] : [])];
      const child = spawn(exe, [...head, ...argv], { windowsHide: true, env: { ...process.env, ...env } });
      let stdout = "";
      let stderr = "";
      const timer = detachAfterMs
        ? setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            resolve({ stdout, stderr, exitCode: 0, detached: true });
          }, detachAfterMs)
        : setTimeout(() => child.kill(), timeoutMs);
      child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
      child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
      child.on("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.on("close", (exitCode) => {
        clearTimeout(timer);
        resolve({ stdout, stderr, exitCode: exitCode ?? -1 });
      });
    });
}

/** The CLI can inspect the full target, but only its SDK can patch thinking in place. */
export async function patchScheduleModel(run, bin, scheduleId, config) {
  if (!bin) throw new Error("请在 policy.json 里配置 binPath，再更新计划的模型。");
  const { ownerEndpoint } = await json(run, ["status"]);
  if (typeof ownerEndpoint !== "string" || !/^(?:\\\\\.\\pipe\\|(?:pipe|unix):\/\/|\/)/.test(ownerEndpoint)) {
    throw new Error("Paseo 没有可用的本机管理端点。请启动新版 Paseo 后再同步计划。");
  }
  const scheduleScript = path.resolve(path.dirname(bin), "..", "server", "lib", "schedule-model.mjs");
  const result = await json(makeRun({ home: null, timeoutMs: 15_000, scheduleScript }), [ownerEndpoint, scheduleId, JSON.stringify(config)]);
  if (Object.entries(config).some(([key, value]) => (result[key] ?? null) !== value)) throw new Error("Paseo 返回的计划模型和要求的值不一致，请检查计划。");
}

/** What a failed CLI said, in one line: the message of a JSON error, else all its lines joined (the first of a pretty-printed JSON is only "{"). */
export function whyOf(stderr, stdout) {
  const text = String(stderr || stdout || "").trim();
  try {
    const parsed = JSON.parse(text);
    const message = parsed?.error?.message ?? (typeof parsed?.error === "string" ? parsed.error : parsed?.message);
    if (message) return String(message).replace(/\s+/g, " ").slice(0, 200);
  } catch {
    // not JSON
  }
  return text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).join(" ").slice(0, 200);
}

/** Runs a command that prints JSON; a failure carries what the CLI said. */
export async function json(run, args, options) {
  const { stdout, stderr, exitCode, detached } = await run([...args, "--json"], options);
  if (detached) return {};
  if (exitCode !== 0) throw new Error(`paseo ${args.slice(0, 2).join(" ")} 失败：${whyOf(stderr, stdout)}`);
  try {
    return JSON.parse(stdout);
  } catch {
    throw new Error(`paseo ${args.slice(0, 2).join(" ")} 的输出读不懂：${stdout.slice(0, 120)}`);
  }
}
