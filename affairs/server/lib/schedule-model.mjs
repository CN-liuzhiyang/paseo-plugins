// Run under the installed desktop's node-script runner so its SDK can use
// the same authenticated local owner endpoint as the CLI.
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

const [sdk, endpoint, id, config] = process.argv.slice(2);
const { createLeanHostClient } = await import(pathToFileURL(sdk).href);
const client = createLeanHostClient(endpoint, {
  clientId: randomUUID(),
  clientType: "cli",
  connectTimeoutMs: 5000,
  reconnect: { enabled: false },
});
try {
  await client.connect();
  const { schedule, error } = await client.scheduleUpdate({ id, newAgentConfig: JSON.parse(config) });
  if (error || !schedule) throw new Error(error || "没有返回更新后的计划");
  console.log(JSON.stringify(schedule.target.config));
} finally {
  await client.close();
}
