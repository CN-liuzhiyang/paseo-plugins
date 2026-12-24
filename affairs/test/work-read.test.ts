import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { append, load } from "../server/lib/log.mjs";
import { keyOfDir } from "../server/lib/projects.mjs";
import { statusText } from "../server/lib/workdir-git.mjs";
import { world } from "./kit";

// The current main chat of a work affair reads the other work affairs with `show`; nothing private is shown or named, nothing
// is written, and no other command or caller gains by it. Through the real command, which works out itself who is calling.

const bin = path.resolve(import.meta.dirname, "../bin/affair.mjs");
type W = ReturnType<typeof world>;
const MAIN = { PASEO_AGENT_ID: "main-alpha" };
const PRIVATE = /体检|搬家|事项还没配好|实验|坏记录|secret-/;

function cli(w: W, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(process.execPath, [bin, "--root", w.root, "--json", ...args], { encoding: "utf8", input: "", env: { ...process.env, PASEO_AGENT_ID: "", FAKE_PASEO_LABELS: "{}", ...env } });
  assert.equal(r.stderr, "", args.join(" "));
  return { status: r.status, out: r.stdout, ...(JSON.parse(r.stdout) as { ok: boolean; text: string }) };
}

function files(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).map((e) => {
    const file = path.join(e.parentPath, e.name);
    return [file, e.isFile() ? `${statSync(file).mtimeMs} ${readFileSync(file, "utf8")}` : "dir"];
  }));
}

function setup() {
  const w = world();
  const put = (id: string, title: string, created: Record<string, unknown> = {}, more: any[] = []) =>
    append(w.root, id, [{ kind: "created", id, title, ...created }, { kind: "chat", agentId: `main-${id}` }, { kind: "report", verdict: "pass", status: `${id} 的现在`, facts: [`secret-${id}`] }, ...more], { now: w.now() });
  put("alpha", "报表改版", { domain: "work" }, [{ kind: "schedule", scheduleId: "plan-alpha" }, { kind: "attached", agentId: "attached" }, { kind: "dispatched", agentId: "worker" }]);
  put("beta", "登录改造", {}, [ // an old log: no domain
    { kind: "note", by: "chat", text: "接口已经定了" },
    { kind: "said", by: "user", via: "chat-session", text: "先改登录页" },
    { kind: "chat.handoff", agentId: "old-beta", turns: [{ ask: "原问句", reply: "原答句" }] },
  ]);
  put("gamma", "登录日志", { domain: "work", origin: { affairId: "checkup", agentId: "main-checkup" } });
  put("finished", "旧接口下线", { domain: "work" }, [{ kind: "status", status: "done", evidence: "下线了" }]);
  put("checkup", "体检报表", { domain: "personal", links: ["task:checkup"] });
  put("moving", "搬家登录", { domain: "family" });
  put("odd", "实验", { domain: "something-new" });
  put("D0", "事项还没配好", { domain: "work", system: true });
  append(w.root, "broken", [{ kind: "retitle", title: "坏记录" }]); // no `created` line: what it is cannot be told
  return w;
}

test("the current main chat of a work affair reads other work affairs by id or name, with their course, and leaves no trace", () => {
  const w = setup();
  const before = files(w.root);
  for (const ref of ["beta", "登录改造"]) {
    const r = cli(w, ["show", ref], MAIN);
    assert.equal(r.status, 0, r.out);
    assert.match(r.text, /^beta 「登录改造」/);
    assert.match(r.text, /现在：beta 的现在\n- secret-beta/);
    const log = cli(w, ["show", ref, "--log"], MAIN);
    assert.match(log.text, /接口已经定了/);
    assert.match(log.text, /先改登录页/, "his words the work affair recorded are part of its course");
    assert.match(log.text, /chat\.handoff/);
    assert.doesNotMatch(log.out, /原问句|原答句/, "the turns copied when its chat was replaced are not");
    assert.deepEqual(Object.keys(JSON.parse(log.out)).sort(), ["ok", "text"], "--json carries nothing beside the text");
  }
  assert.match(cli(w, ["show", "finished"], MAIN).text, /旧接口下线.*done/, "a finished one by its id");
  assert.match(cli(w, ["show", "alpha", "--log"], MAIN).text, /plan-alpha/, "its own as before");
  assert.doesNotMatch(cli(w, ["show", "gamma", "--log"], MAIN).out, /checkup/, "nor is the private affair it came from told");
  assert.deepEqual(files(w.root), before, "no file is made, changed or touched");
  assert.ok(w.calls().every((c) => c[0] === "ls"), "Paseo is only asked who is calling");
});

test("private, system and unknown affairs are answered like ones that do not exist, in every query", () => {
  const w = setup();
  const missing = cli(w, ["show", "nothing-here", "--log"], MAIN);
  assert.equal(missing.status, 1);
  assert.doesNotMatch(missing.out, PRIVATE);
  for (const ref of ["checkup", "moving", "odd", "D0", "broken", "体检报表", "搬家登录", "实验", "task:checkup"]) {
    for (const args of [["show", ref], ["show", ref, "--log"], ["history", ref], ["note", ref, "--mine", "--said", "x"], ["brief", ref, "--chat"]]) {
      const r = cli(w, args, MAIN);
      assert.equal(r.status, 1, r.out);
      assert.equal(r.text, missing.text.replace("nothing-here", ref), args.join(" "));
    }
    assert.doesNotMatch(cli(w, ["find", ref], MAIN).text.replace(`「${ref}」`, ""), PRIVATE);
  }
  // A name that also fits a private affair: reading goes by what may be seen, and the question which one names only that.
  assert.match(cli(w, ["show", "报表"], MAIN).text, /^alpha /);
  assert.equal(cli(w, ["show", "登录"], MAIN).text, "是「登录改造」还是「登录日志」？");
  // A write by such a name is refused as it was, without saying what else it fits.
  const write = cli(w, ["note", "报表", "--mine", "--said", "x"], MAIN);
  assert.equal(write.status, 1);
  assert.equal(write.text, "请用编号指明是哪件：「报表改版」是 alpha。");
  for (const args of [["ls"], ["find", "登录"], ["find", "没有这个词"]]) {
    const r = cli(w, args, MAIN);
    assert.match(r.text, /登录改造/);
    assert.doesNotMatch(r.out, PRIVATE);
  }
});

test("the id of a private affair is never answered with a work affair whose title has the same word", () => {
  const w = setup();
  append(w.root, "lookalike", [{ kind: "created", id: "lookalike", title: "checkup" }]);
  append(w.root, "alpha", [{ kind: "retitle", title: "moving" }]);
  for (const ref of ["checkup", "#checkup", "CHECKUP", "moving"]) {
    const r = cli(w, ["show", ref, "--log"], MAIN);
    assert.equal(r.status, 1, r.out);
    assert.match(r.text, /^没找到/);
    assert.equal(cli(w, ["note", ref, "--mine", "--said", "x"], MAIN).status, 1);
  }
  assert.equal(cli(w, ["show", "lookalike"], MAIN).status, 0);
});

test("here lists only what the chat of an affair may see; the person sees all", async () => {
  const w = setup();
  const workDir = path.join(w.dir, "work");
  const cwd = path.join(w.dir, "code");
  const projects = { registry: path.join(w.dir, "no-projects.json") };
  mkdirSync(cwd);
  writeFileSync(path.join(w.root, "policy.json"), JSON.stringify({ workDir, projects }));
  const project = cli(w, ["here", "--cwd", cwd]);
  assert.equal(project.text, "本项目没有在进行的事。");
  const key = await keyOfDir(cwd, { projects });
  for (const id of ["beta", "checkup"]) {
    append(w.root, id, [{ kind: "project", action: "add", project: key }]);
    mkdirSync(path.join(workDir, id), { recursive: true });
    writeFileSync(path.join(workDir, id, "status.md"), statusText(load(w.root, id)));
  }
  assert.match(cli(w, ["here", "--cwd", cwd]).text, /体检报表/);
  const seen = cli(w, ["here", "--cwd", cwd], MAIN);
  assert.match(seen.text, /登录改造/);
  assert.doesNotMatch(seen.out, PRIVATE);
});

test("reading opens nothing else: every other command stays with the chat's own affair", () => {
  const w = setup();
  w.file("words.txt", "新标题");
  w.file("data.json", JSON.stringify({ status: "x", title: "x", line: "x", options: ["a", "b"], recommend: "a", why: "x" }));
  const words = path.join(w.dir, "words.txt");
  const data = path.join(w.dir, "data.json");
  const before = files(w.root);
  for (const args of [
    ["history", "beta"], ["brief", "beta", "--chat"], ["brief", "beta"], ["note", "beta", "--mine", "--said", "x"],
    ["report", "beta", "--from", "chat", "--file", data], ["ask", "beta", "--file", data], ["answer", "beta-1"],
    ["mode", "beta", "drive", "--said-seq", "1"], ["budget", "beta", "3", "--said-seq", "1"], ["link", "beta", "add", "task:x"],
    ["project", "beta", "add", "remote:example.com/a/b"], ["retitle", "beta", "--title-file", words], ["save", "beta"], ["attach", "beta"],
    ["dispatch", "beta", "--contract", words], ["env", "beta"], ["flow", "beta"], ["pause", "beta", "--until", "2026-12-02 09:00"],
    ["resume", "beta"], ["renew", "beta"], ["undo", "beta"], ["read", "any", "--for", "beta"],
  ]) {
    const r = cli(w, args, MAIN);
    assert.equal(r.status, 1, `${args.join(" ")}: ${r.out}`);
    assert.match(r.text, /这个对话只管 alpha/, args.join(" "));
  }
  assert.deepEqual(files(w.root), before);
});

test("an earlier chat, a chat of a private affair and a chat Paseo cannot vouch for read only their own", () => {
  const w = setup();
  append(w.root, "alpha", [{ kind: "chat", agentId: "next-alpha" }]);
  assert.match(cli(w, ["show", "beta"], MAIN).text, /只管 alpha/, "it has been replaced");
  assert.equal(cli(w, ["show", "alpha"], MAIN).status, 0);
  assert.doesNotMatch(cli(w, ["ls"], MAIN).out, PRIVATE);
  assert.equal(cli(w, ["show", "beta"], { PASEO_AGENT_ID: "next-alpha" }).status, 0, "the one that replaced it reads");
  // Only labelled as the chat, not the one the log holds as current.
  assert.match(cli(w, ["show", "beta"], { PASEO_AGENT_ID: "labelled", FAKE_PASEO_LABELS: JSON.stringify({ "affairs.chat": "alpha" }) }).text, /只管 alpha/);
  for (const id of ["checkup", "moving", "odd"]) {
    const env = { PASEO_AGENT_ID: `main-${id}` };
    assert.equal(cli(w, ["show", id, "--log"], env).status, 0, "its own");
    assert.match(cli(w, ["show", "beta", "--log"], env).text, new RegExp(`只管 ${id}`));
  }
  assert.match(cli(w, ["show", "moving"], { PASEO_AGENT_ID: "main-checkup" }).text, /^没找到「moving」/);
  // `paseo ls` fails: who is calling is known from the log alone, and that never opens more than its own.
  const down = { PASEO_AGENT_ID: "next-alpha", FAKE_PASEO_FAIL: "ls" };
  assert.equal(cli(w, ["show", "alpha"], down).status, 0);
  for (const ref of ["beta", "checkup"]) assert.equal(cli(w, ["show", ref, "--log"], down).status, 1);
  assert.doesNotMatch(cli(w, ["ls"], down).out, PRIVATE);
});

test("the person, a look, an attached session and a worker read and are refused as before", () => {
  const w = setup();
  const callers: Record<string, string>[] = [
    {}, { PASEO_AGENT_ID: "plain-session" }, { PASEO_AGENT_ID: "attached" }, { PASEO_AGENT_ID: "worker" },
    { PASEO_AGENT_ID: "look", FAKE_PASEO_LABELS: JSON.stringify({ "paseo.schedule-id": "plan-alpha" }) },
  ];
  for (const env of callers) {
    assert.match(cli(w, ["show", "checkup", "--log"], env).text, /secret-checkup/);
    assert.match(cli(w, ["show", "beta", "--log"], env).text, /原问句/, "the log as it stands");
    assert.match(cli(w, ["ls"], env).text, /体检报表/);
    assert.equal(cli(w, ["show", "登录"], env).text.match(/「/g)?.length, 3, "all that fit are named");
  }
  for (const env of callers.slice(2)) assert.equal(cli(w, ["link", "beta", "add", "task:x"], env).status, 1);
});
