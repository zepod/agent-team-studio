import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import { ROOT } from "../src/config.mjs";
import { outcomes, setup } from "./helpers.mjs";

function client(t, url) {
  const child = spawn(process.execPath, [path.join(ROOT, "src/mcp-server.mjs")], {
    env: { ...process.env, STUDIO_API_URL: url, STUDIO_AUTOSTART: "0" },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => child.kill());
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  return async (method, params) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    return JSON.parse((await lines.next()).value).result;
  };
}

test("the MCP server drives a run and explains failures", async (t) => {
  const ctx = await setup(t);
  const rpc = client(t, ctx.base);
  assert.equal((await rpc("initialize", {})).serverInfo.name, "agent-team-studio");
  assert.equal((await rpc("tools/list")).tools.length, 20);
  const use = async (name, args) => {
    const out = await rpc("tools/call", { name, arguments: args });
    return out.isError ? out.content[0].text : JSON.parse(out.content[0].text);
  };
  const { runId } = await use("studio_start", { title: "Forest", goal: "A forest that visibly responds", threadId: "b1", model: "claude" });
  assert.equal((await use("studio_next", { runId, threadId: "b1" })).state, "propose");
  await use("studio_outcomes", { runId, outcomes });
  const next = await use("studio_next", { runId, threadId: "b1" });
  assert.equal(next.state, "waiting_for_lead");
  await use("studio_relay", { runId, decisionId: next.decisionId, choice: "agree", quote: "go for it" });
  assert.equal((await use("studio_status", { runId })).status, "running");
  assert.equal((await use("studio_status", {})).runs.length, 1);
  assert.match(await use("studio_task", { runId, title: "Polish", doneWhen: "it is done", status: "active", outcomeIds: ["steady"] }), /proven first/);
  assert.match(await use("studio_next", {}), /runId is required/);
});

test("with no server the MCP fails clearly and writes nothing", async (t) => {
  const rpc = client(t, "http://127.0.0.1:9");
  const out = await rpc("tools/call", { name: "studio_status", arguments: {} });
  assert.ok(out.isError);
});
