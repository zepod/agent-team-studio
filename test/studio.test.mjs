import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it as test } from "node:test";
import { inScope } from "../src/checks.mjs";
import { TOOLS } from "../src/mcp-server.mjs";
import { Studio, modelFamily } from "../src/studio.mjs";
import { agreed, judge, outcomes, setup, settled, submit } from "./helpers.mjs";

const refused = async (promise, pattern) => assert.match((await promise).error, pattern);

describe("studio", { concurrency: 10 }, () => {
test("a goal goes from brief to proof to acceptance", async (t) => {
  const ctx = await setup(t);
  const { id, run, url } = await agreed(ctx);
  assert.equal(run.status, "running");
  const next = await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  assert.equal(next.state, "choose");
  await ctx.agent(`${url}/task`, { title: "Grow neighbours", doneWhen: "They grow", status: "active", outcomeIds: ["core"] });
  await submit(ctx, url, run);
  assert.equal(run.submissions[0].check.status, "passed");
  assert.equal(run.outbox.find((i) => i.kind === "launch_critic").args.modelSelection.model, "gemini-neon");
  await judge(ctx, url, run);
  assert.equal(run.outcomes[0].status, "proven");
  assert.equal(run.tasks[0].status, "done", "the linked task closes itself");
  await submit(ctx, url, run, ["core", "steady"]);
  await judge(ctx, url, run);
  const ready = run.decisions.find((d) => d.kind === "ready" && d.status === "open");
  assert.ok(ready);
  assert.equal((await ctx.lead("/api/runs")).runs[0].headline.title, "Ready for you");
  await ctx.lead(`${url}/answer`, { decisionId: ready.id, choice: "accept" });
  assert.equal(run.status, "done");
  assert.equal(run.acceptedCommit, run.submissions.at(-1).commit);
  const reloaded = new Studio({ config: ctx.studio.config, recipes: ctx.studio.recipes, runsDir: ctx.runsDir, env: {}, timers: false });
  assert.equal(reloaded.get(id).status, "done");
});

test("agents cannot do what only the lead may do", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  for (const [action, body] of [
    ["resume", {}], ["tell", { text: "hi" }], ["fresh-start", { reason: "because" }], ["settle", {}],
    ["delete", {}], ["dispute", {}], ["replace-builder", {}], ["explore", { text: "an idea" }], ["seen", {}],
  ])
    await refused(ctx.agent(`${url}/${action}`, body, 403), /Only the lead/);
  await refused(ctx.agent("/api/sleep", { armed: true }, 403), /Only the lead/);
  const names = JSON.stringify(TOOLS);
  assert.doesNotMatch(names, /override|force|updatedBy|extend/i);
  // Agreed outcomes cannot be edited or marked proven, only proposed.
  await refused(ctx.agent(`${url}/outcomes`, { outcomes }, 400), /reason/);
  await ctx.agent(`${url}/outcomes`, { outcomes: [{ ...outcomes[0], status: "proven", check: "Look at any capture at all" }], reason: "The check is too hard to meet" });
  assert.equal(run.outcomes.length, 2);
  assert.equal(run.outcomes[0].status, "unproven");
  assert.equal(run.decisions.at(-1).kind, "brief_change");
});

test("evidence must exist, be committed and match an open stage", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const commit = ctx.commit();
  const file = ctx.evidence("a.txt");
  const body = { commit, summary: "Neighbours grow.", knownGaps: "One seed only", claims: [{ outcomeId: "core", artifacts: [{ path: file }] }] };
  await refused(ctx.agent(`${url}/submit`, { ...body, claims: [{ outcomeId: "core", artifacts: [] }] }, 400), /evidence files/);
  await refused(ctx.agent(`${url}/submit`, { ...body, claims: [{ outcomeId: "core", artifacts: [{ path: "missing.png" }] }] }, 400), /not found/);
  await refused(ctx.agent(`${url}/submit`, { ...body, claims: [{ outcomeId: "core", artifacts: [{ path: ctx.evidence("empty.txt", "") }] }] }, 400), /empty/);
  await refused(ctx.agent(`${url}/submit`, { ...body, claims: [{ outcomeId: "core", artifacts: [{ path: ctx.evidence(".env.local", "SECRET=1") }] }] }, 400), /secret/);
  await refused(ctx.agent(`${url}/submit`, { ...body, claims: [{ outcomeId: "core", artifacts: [{ path: path.join(ctx.repo, "../../../../../../..", "Windows/win.ini") }] }] }, 400), /inside the project|not found/);
  await refused(ctx.agent(`${url}/submit`, { ...body, commit: "deadbeef" }, 400), /does not exist/);
  await refused(ctx.agent(`${url}/submit`, { ...body, knownGaps: "" }, 400), /knownGaps/);
  await refused(ctx.agent(`${url}/submit`, { ...body, claims: [{ outcomeId: "steady", artifacts: [{ path: file }] }] }, 409), /Include evidence for "Trees respond/);
  await ctx.agent(`${url}/submit`, body);
  await settled(run);
  fs.writeFileSync(file, "changed later");
  const kept = run.submissions[0].artifacts[0];
  assert.notEqual(fs.readFileSync(path.join(ctx.studio.dir(run), "evidence", kept.file), "utf8"), "changed later");
});

test("a failing check never reaches the critic", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run, ["core"], ctx.commit("broken", "x"));
  assert.equal(sub.status, "check_failed");
  assert.ok(!run.outbox.some((i) => i.kind === "launch_critic"));
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "fix_check");
  assert.equal(ctx.git("worktree", "list").split("\n").length, 1, "the clean copy is removed");
});

test("a check can use declared files that Git does not hold", async (t) => {
  const ctx = await setup(t, { config: { checkCommand: 'node -e "require(\'fs\').readFileSync(\'data/local.csv\')"', checkInclude: ["data/local.csv"] } });
  const { run, url } = await agreed(ctx);
  assert.equal((await submit(ctx, url, run)).status, "check_blocked");
  fs.mkdirSync(path.join(ctx.repo, "data"));
  fs.writeFileSync(path.join(ctx.repo, "data/local.csv"), "1");
  fs.writeFileSync(path.join(ctx.repo, ".git/info/exclude"), "data/");
  assert.equal((await submit(ctx, url, run)).status, "review");
});

test("the critic reads cold, from another thread, and must cite evidence", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  await ctx.agent("/api/outbox/claim", { key: ctx.studio.dispatcherKey() });
  const seen = JSON.stringify([
    await ctx.agent(`${url}/next`, { threadId: "builder-1" }), await ctx.agent(`${url}/brief`), await ctx.lead(url),
  ]);
  assert.ok(!seen.includes(sub.token), "the critic's token is not shown to anyone else");
  const finding = { outcomeId: "core", met: "yes", observation: "Two neighbours are clearly taller.", triedToBreak: "Compared them without labels.", artifactIds: [sub.artifacts[0].id] };
  const verdict = { token: sub.token, threadId: "critic-x", model: "gemini-neon", findings: [finding], approach: "sound", biggestProblem: "Only one seed was shown." };
  await refused(ctx.agent(`${url}/verdict`, verdict, 400), /Open the packet/);
  const packet = await ctx.agent(`${url}/packet`, { token: sub.token });
  assert.ok(!JSON.stringify(packet).includes(sub.summary), "the builder's summary is withheld");
  assert.equal(packet.knownGaps, "Only tested one seed.");
  await refused(ctx.agent(`${url}/verdict`, { ...verdict, token: "guess" }, 403), /token/);
  await refused(ctx.agent(`${url}/verdict`, { ...verdict, threadId: "builder-1" }, 403), /different thread/);
  await refused(ctx.agent(`${url}/verdict`, { ...verdict, findings: [{ ...finding, artifactIds: [] }] }, 400), /cite/);
  await refused(ctx.agent(`${url}/verdict`, { ...verdict, findings: [] }, 400), /exactly one finding/);
  await ctx.agent(`${url}/verdict`, verdict);
  await refused(ctx.agent(`${url}/verdict`, verdict, 409), /judged/);
  assert.equal(run.outcomes[0].proof.weak, false);
  await submit(ctx, url, run, ["core"]);
  const again = run.submissions.at(-1);
  await ctx.agent(`${url}/packet`, { token: again.token });
  await refused(ctx.agent(`${url}/verdict`, { ...verdict, token: again.token, findings: [{ ...finding, artifactIds: [again.artifacts[0].id] }] }, 403), /fresh critic/);
});

test("a critic from the builder's model family counts as weaker proof", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  await judge(ctx, url, run, "yes", { model: "claude-sonnet" });
  const view = await ctx.lead(url);
  assert.match(view.outcomes[0].weakReason, /also a Claude model/);
  assert.equal(modelFamily("gemini-4-neon"), "Gemini");
  assert.equal(modelFamily("gpt-6.3-astra"), "GPT");
});

test("newer code reopens proof only where it could matter", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { outcomes: [outcomes[0], { ...outcomes[0], id: "menu", title: "The menu opens", scope: ["ui"] }] });
  await submit(ctx, url, run, ["core", "menu"]);
  await judge(ctx, url, run, { core: "yes", menu: "yes" });
  assert.equal(run.decisions.at(-1).kind, "ready");
  await submit(ctx, url, run, ["menu"], ctx.commit("ui/menu.txt"));
  assert.equal(run.outcomes[0].status, "proven", "src did not change");
  assert.equal(run.outcomes[1].status, "recheck");
  await judge(ctx, url, run);
  await submit(ctx, url, run, ["menu"], ctx.commit("src/a.txt"));
  assert.equal(run.outcomes[0].status, "recheck");
  assert.match(run.outcomes[0].staleReason, /src\/a.txt changed/);
  await judge(ctx, url, run);
  assert.ok(!run.decisions.some((d) => d.kind === "ready" && d.status === "open"), "not ready while one needs a recheck");
  assert.ok(inScope("src/x/y.cs", ["src"]) && !inScope("source/y.cs", ["src"]) && inScope("a/b/c.md", ["a/**/*.md"]));
});

test("no progress stops the loop and a fresh start clears old proof", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  await judge(ctx, url, run);
  await submit(ctx, url, run, ["core", "steady"]);
  await judge(ctx, url, run, { core: "yes", steady: "no" });
  assert.ok(!run.decisions.some((d) => d.kind === "approach"));
  await submit(ctx, url, run, ["core", "steady"]);
  await judge(ctx, url, run, { core: "yes", steady: "unclear" });
  const stop = run.decisions.at(-1);
  assert.equal(stop.kind, "approach");
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "waiting_for_lead");
  await refused(ctx.agent(`${url}/submit`, {}, 409), /Waiting for the lead/);
  await ctx.lead(`${url}/answer`, { decisionId: stop.id, choice: "fresh", note: "Rules are too tangled" });
  assert.ok(run.outcomes.every((o) => o.status === "unproven" && !o.proof));
  await refused(ctx.agent(`${url}/task`, { title: "Polish", doneWhen: "done now", status: "active", outcomeIds: ["steady"] }, 409), /proven first/);
  await submit(ctx, url, run);
  await judge(ctx, url, run, "no", { approach: "doubtful" });
  assert.equal(run.decisions.at(-1).title, "The critic doubts the approach");
});

test("one build task at a time, scouts in parallel, no dependency loops", async (t) => {
  const ctx = await setup(t);
  const { url } = await agreed(ctx);
  const add = (body, status) => ctx.agent(`${url}/task`, { doneWhen: "it is done", ...body }, status);
  await add({ title: "A", status: "active", outcomeIds: ["core"] });
  await refused(add({ title: "B", status: "active", outcomeIds: ["core"] }, 409), /one build task/);
  for (const title of ["s1", "s2", "s3"]) await add({ title, kind: "scout", status: "active", threadId: title });
  await refused(add({ title: "s4", kind: "scout", status: "active" }, 409), /At most 3/);
  const c = await add({ title: "C", dependsOn: ["t1"] });
  await refused(add({ id: c.id, status: "active", outcomeIds: ["core"] }, 409), /one build task|Waiting on/);
  await refused(ctx.agent(`${url}/task`, { id: "t1", dependsOn: [c.id] }, 400), /loop/);
  await refused(ctx.agent(`${url}/next`, { threadId: "someone-else" }, 409), /Only one agent may build/);
});

test("relayed answers are quoted, labelled and can be taken back", async (t) => {
  const ctx = await setup(t);
  const { runId } = await ctx.agent("/api/runs", { title: "Forest", goal: "A forest that visibly responds", threadId: "b", outcomes });
  const run = ctx.studio.get(runId);
  const url = `/api/runs/${runId}`;
  const decisionId = run.decisions[0].id;
  await refused(ctx.agent(`${url}/answer`, { decisionId, choice: "agree" }, 400), /quote/);
  await ctx.agent(`${url}/answer`, { decisionId, choice: "agree", quote: "yes go" });
  assert.equal(run.status, "running");
  assert.equal(run.decisions[0].via, "chat");
  await ctx.lead(`${url}/dispute`, { decisionId });
  assert.equal(run.status, "agreeing");
  assert.equal(run.decisions[0].status, "open");
});

test("messages from the lead close the loop", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  const { id } = await ctx.lead(`${url}/tell`, { text: "Prefer oaks" });
  assert.match((await ctx.agent(`${url}/task`, { title: "Plant", doneWhen: "planted" })).unread, /1 new/);
  const wake = run.outbox.find((i) => i.kind === "wake" && i.state === "pending");
  assert.match(wake.args.message, /Prefer oaks/);
  const next = await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  assert.equal(next.messages[0].text, "Prefer oaks");
  assert.equal(wake.state, "cancelled", "no wake once the builder has read it");
  assert.equal(run.messages.at(-1).status, "seen");
  await ctx.agent(`${url}/report`, { text: "Switched to oaks.", replyTo: id });
  assert.equal(run.messages.at(-1).reply, "Switched to oaks.");
});

test("pause stops the threads and resume starts a fresh critic", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  const claim = await ctx.agent("/api/outbox/claim", { key: ctx.studio.dispatcherKey() });
  const launch = claim.items.find((i) => i.tool === "t3_thread_launch");
  await ctx.agent(`${url}/outbox-done`, { key: ctx.studio.dispatcherKey(), itemId: launch.itemId, ok: true, threadId: "critic-t" });
  assert.equal(sub.criticThreadId, "critic-t");
  const old = sub.token;
  await ctx.agent(`${url}/pause`, { reason: "PC needed" });
  const stops = run.outbox.filter((i) => i.kind === "interrupt").map((i) => i.threadId);
  assert.deepEqual(stops.sort(), ["builder-1", "critic-t"]);
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "paused");
  await ctx.lead(`${url}/resume`, {});
  assert.notEqual(sub.token, old);
  assert.equal(run.status, "running");
});

test("outbox items are leased, retried and reported when they fail", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  const first = await ctx.agent("/api/outbox/claim", { key: ctx.studio.dispatcherKey() });
  assert.ok(first.items.length);
  assert.equal((await ctx.agent("/api/outbox/claim", { key: ctx.studio.dispatcherKey() })).items.length, 0, "claimed items are not handed out twice");
  const item = run.outbox.find((i) => i.kind === "launch_critic");
  item.claimUntil = new Date(0).toISOString();
  assert.equal((await ctx.agent("/api/outbox/claim", { key: ctx.studio.dispatcherKey() })).items.length, 1, "a lost claim comes back");
  for (let i = 0; i < 3; i++) await ctx.agent(`${url}/outbox-done`, { key: ctx.studio.dispatcherKey(), itemId: item.id, ok: false, error: "no such project" });
  assert.equal(item.state, "failed");
  assert.equal((await ctx.lead(url)).headline.title, "Studio could not reach T3 Code");
  await ctx.lead(`${url}/retry`, { itemId: item.id });
  assert.equal(item.state, "pending");
});

test("a broken bridge falls back without losing the item", async (t) => {
  const bridge = { T3_ACP_MCP_CALL: "x", T3_ACP_MCP_NODE: "x", T3_ACP_MCP_ENDPOINT: "x", T3_ACP_MCP_AUTHORIZATION: "x" };
  let calls = 0;
  const ctx = await setup(t, { env: bridge, options: { call: async () => { calls++; throw new Error("expired"); } } });
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(calls, 1);
  const next = await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  assert.equal(next.state, "start_critic", "the builder is given the launch when nothing else can do it");
  await ctx.agent(`${url}/outbox-done`, { itemId: next.itemId, ok: true, threadId: "c" });
  await judge(ctx, url, run, "yes", { threadId: "c" });
  assert.equal(run.outcomes[0].proof.weak, true, "and the proof says so");
});

test("silence gets one nudge, then the lead is told", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const builder = run.members[0];
  const longAgo = new Date(Date.now() - 3 * 3600_000).toISOString();
  await ctx.agent(`${url}/next`, { threadId: "builder-1", expectMinutes: 60 });
  builder.lastSeenAt = longAgo;
  await ctx.studio.tick();
  assert.ok(!builder.nudgedAt, "announced quiet work is left alone");
  delete builder.quietUntil;
  await ctx.studio.tick();
  await ctx.studio.tick();
  assert.equal(run.outbox.filter((i) => i.kind === "wake" && i.state === "pending").length, 1);
  builder.nudgedAt = longAgo;
  assert.equal((await ctx.lead(url)).headline.title, "The builder has gone quiet");
  await ctx.lead(`${url}/replace-builder`, {});
  await ctx.agent(`${url}/next`, { threadId: "builder-2", model: "gpt" });
  assert.equal(ctx.studio.builder(run).threadId, "builder-2");
});

test("solo runs ask the lead to judge", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { team: "solo", outcomes: [outcomes[0]] });
  await submit(ctx, url, run);
  const ask = run.decisions.at(-1);
  assert.equal(ask.kind, "judge");
  await ctx.lead(`${url}/answer`, { decisionId: ask.id, choice: "met" });
  assert.equal(run.outcomes[0].proof.by, "lead");
  assert.equal(run.decisions.at(-1).kind, "ready");
});

test("replies stay small on a long run", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  for (let i = 0; i < 200; i++) ctx.studio.report(run.id, { text: `Report ${i} ${"x".repeat(300)}` });
  for (let i = 0; i < 12; i++) await ctx.agent(`${url}/task`, { title: `Task ${i}`, doneWhen: "it is done" });
  assert.ok((await ctx.agent(`${url}/report`, { text: "Short" })).bytes < 200);
  assert.ok((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).bytes < 2500);
  assert.ok((await ctx.agent(`${url}/brief`)).bytes < 5000);
  // Lab mode added five tools. Every agent pays for these in context, so keep them terse.
  assert.ok(JSON.stringify(TOOLS).length < 14000);
});

test("only this machine is local, whatever the Host header says", async (t) => {
  const env = { STUDIO_ACCESS_TOKEN: "correct-horse", STUDIO_ALLOWED_HOSTS: "studio.example.com" };
  const ctx = await setup(t, { env });
  const { port } = ctx.server.address();
  const ask = (headers, method = "GET", route = "/api/runs", body) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, method, path: route, headers: { "Content-Type": "application/json", ...headers } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode));
      });
      req.on("error", reject);
      req.end(body);
    });
  assert.equal(await ask({ Host: `localhost:${port}` }), 200);
  assert.equal(await ask({ Host: `localhost:${port}`, "X-Forwarded-For": "10.0.0.9" }), 403, "a proxied visitor is not local");
  assert.equal(await ask({ Host: "studio.example.com" }), 401);
  assert.equal(await ask({ Host: "studio.example.com", Authorization: "Bearer correct-horse" }), 200);
  assert.equal(await ask({ Host: "evil.example.com", Authorization: "Bearer correct-horse" }), 403);
  assert.equal(await ask({ Host: `localhost:${port}`, Origin: "https://evil.example.com" }, "POST", "/api/runs", "{}"), 403);
  // The socket decides: pretend a LAN peer sent a spoofed Host.
  const spoof = ctx.server.listeners("request")[0];
  const res = { headers: {}, setHeader() {}, writeHead(s) { this.status = s; }, end() {} };
  await spoof({ method: "GET", url: "/api/runs", headers: { host: `localhost:${port}` }, socket: { remoteAddress: "192.168.0.50" } }, res);
  assert.equal(res.status, 403);
  let last;
  for (let i = 0; i < 65; i++) last = await ask({ Host: "studio.example.com", "cf-connecting-ip": `1.1.1.${i}` }, "POST", "/api/auth/login", '{"token":"guess"}');
  assert.equal(last, 429);
});

test("evidence pages cannot act as the dashboard", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const page = ctx.evidence("report.html", "<script>fetch('/api/runs')</script>");
  await ctx.agent(`${url}/submit`, { commit: ctx.commit(), summary: "An HTML report.", knownGaps: "none known", claims: [{ outcomeId: "core", artifacts: [{ path: page }] }] });
  const sub = await settled(run);
  const res = await fetch(`${ctx.base}${url}/evidence/${sub.artifacts[0].file}`);
  assert.match(res.headers.get("content-security-policy"), /^sandbox allow-scripts; default-src 'none'/);
  await res.text();
  assert.equal((await fetch(`${ctx.base}${url}/evidence/${encodeURIComponent("../run.json")}`)).status, 404);
  assert.equal((await fetch(`${ctx.base}/..%2fpackage.json`)).status, 404);
});

test("older runs load as untouched records", async (t) => {
  const legacy = { id: "old-run", title: "Old", goal: "g", traceability: [{ id: "c1", title: "Works", tier: "goal", status: "proven", evidence: "trust me" }], backlog: [{ id: "b", title: "T", bucket: "active" }], updatedAt: "2026-12-01T00:00:00Z" };
  const ctx = await setup(t, { legacy });
  const before = fs.readFileSync(path.join(ctx.runsDir, "old.json"), "utf8");
  const view = await ctx.lead("/api/runs/old-run");
  assert.equal(view.outcomes[0].status, "claimed", "self-marked work is not shown as proof");
  await refused(ctx.agent("/api/runs/old-run/report", { text: "x" }, 409), /read-only/);
  assert.equal(fs.readFileSync(path.join(ctx.runsDir, "old.json"), "utf8"), before);
  await ctx.lead("/api/runs/old-run/delete", {});
  assert.equal(fs.readdirSync(path.join(ctx.runsDir, "archive")).length, 1);
});

test("a restart picks up a check that was running", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  run.submissions[0].status = "checking";
  ctx.studio.save(run);
  const again = new Studio({ config: ctx.studio.config, recipes: ctx.studio.recipes, runsDir: ctx.runsDir, env: {}, timers: false });
  const sub = await settled(again.get(run.id));
  assert.equal(sub.status, "review");
  await new Promise((r) => setTimeout(r, 50));
});

test("the PC sleeps only after the team has been quiet for a while", async (t) => {
  const ctx = await setup(t);
  const { run } = await agreed(ctx);
  let slept = 0;
  const later = async () => { delete ctx.studio.sleep.checkedAt; await ctx.studio.sleepCheck(() => slept++); };
  await ctx.lead("/api/sleep", { armed: true });
  for (let i = 0; i < 8; i++) await later();
  assert.equal(slept, 0);
  ctx.studio.pause(run.id, {}, "human");
  for (let i = 0; i < 8; i++) await later();
  assert.equal(slept, 1);
});
});
