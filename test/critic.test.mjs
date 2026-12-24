import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it as test } from "node:test";
import { touchedByCommand } from "../src/checks.mjs";
import { agreed, judge, outcomes, setup, settled, submit } from "./helpers.mjs";

const refused = async (promise, pattern) => assert.match((await promise).error, pattern);

describe("holes an independent critic found", { concurrency: 8 }, () => {
// Regressions from the independent critic's attack on the first version of this design.

test("an agent cannot relay a verdict, an acceptance or a new command", async (t) => {
  const ctx = await setup(t);
  const solo = await ctx.agent("/api/runs", { title: "Solo", goal: "Prove something to myself", team: "solo", threadId: "b", outcomes: [outcomes[0]], checkCommand: "" });
  const url = `/api/runs/${solo.runId}`;
  const run = ctx.studio.get(solo.runId);
  const relay = (choice) => ctx.agent(`${url}/answer`, { decisionId: run.decisions.at(-1).id, choice, quote: "ok" }, 403);
  await refused(relay("agree"), /drops the usual check/);
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions[0].id, choice: "agree" });
  await submit(ctx, url, run);
  await refused(relay("met"), /answer this one in Studio/);
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.at(-1).id, choice: "met" });
  await refused(relay("accept"), /answer this one in Studio/);
  const other = await ctx.agent("/api/runs", { title: "Cmd", goal: "Run a command of my own", threadId: "c", outcomes, checkCommand: "echo hi" });
  await refused(ctx.agent(`/api/runs/${other.runId}/answer`, { decisionId: ctx.studio.get(other.runId).decisions[0].id, choice: "agree", quote: "ok" }, 403), /new command/);
  const elsewhere = await ctx.agent("/api/runs", { title: "Else", goal: "Work in another folder", threadId: "d", outcomes, repoPath: ctx.home });
  await refused(ctx.agent(`/api/runs/${elsewhere.runId}/answer`, { decisionId: ctx.studio.get(elsewhere.runId).decisions[0].id, choice: "agree", quote: "ok" }, 403), /different project folder/);
});

test("the builder cannot take the critic's token from the outbox", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  await refused(ctx.agent("/api/outbox/claim", {}, 403), /Only the T3 dispatcher/);
  const item = run.outbox.find((i) => i.kind === "launch_critic");
  await refused(ctx.agent(`${url}/outbox-done`, { itemId: item.id, ok: true, threadId: "mine" }, 403), /Only the T3 dispatcher/);
  await ctx.agent("/api/outbox/claim", { key: ctx.studio.dispatcherKey() });
  await ctx.agent(`${url}/outbox-done`, { key: ctx.studio.dispatcherKey(), itemId: item.id, ok: true, threadId: "real-critic" });
  await refused(judgeRaw(ctx, url, sub, { threadId: "impostor" }), /different thread/);
  const done = await judgeRaw(ctx, url, sub, {}, 200);
  assert.ok(done.recorded, "the critic need not know its own thread ID");
  assert.equal(run.reviews[0].threadId, "real-critic");
  assert.equal(run.outcomes[0].proof.weak, false);
});

async function judgeRaw(ctx, url, sub, more, expect = 403) {
  await ctx.agent(`${url}/packet`, { token: sub.token });
  return ctx.agent(`${url}/verdict`, { token: sub.token, model: "gemini", approach: "sound", findings: [{ outcomeId: "core", met: "yes", observation: "The neighbours are clearly taller.", triedToBreak: "Compared them unlabelled.", artifactIds: [sub.artifacts[0].id] }], ...more }, expect);
}

test("the critic's diff covers everything since the last judged work", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const base = run.baseCommit;
  await submit(ctx, url, run, ["core"], ctx.commit("broken", "x"));
  ctx.git("rm", "-q", "broken");
  ctx.git("commit", "-q", "-m", "fix");
  ctx.commit("src/hidden.js");
  const sub = await submit(ctx, url, run, ["core"], ctx.commit("README.md"));
  const packet = await ctx.agent(`${url}/packet`, { token: sub.token });
  assert.ok(packet.diff.includes(base), "a failed check does not hide earlier commits");
  await judge(ctx, url, run, "no");
  const next = await submit(ctx, url, run, ["core"], ctx.commit("check.js", "process.exit(0)"));
  const second = await ctx.agent(`${url}/packet`, { token: next.token });
  assert.match(second.warning, /files the check runs.*check.js/);
  assert.equal(second.judge[0].earlierVerdicts[0].met, "no");
});

test("a doubtful critic is heard even when everything passed", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { outcomes: [outcomes[0]] });
  await submit(ctx, url, run);
  await judge(ctx, url, run, "yes", { approach: "doubtful", biggestProblem: "The structure will not survive a second species." });
  assert.equal(run.decisions.at(-1).kind, "ready");
  assert.match(run.decisions.at(-1).detail, /doubts the approach.*second species/);
});

test("core and later outcomes can be proven in one submission, in order", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run, ["core", "steady"]);
  await judge(ctx, url, run, { core: "no", steady: "yes" });
  assert.equal(run.outcomes[1].status, "unproven", "a later outcome does not count without the core");
  await submit(ctx, url, run, ["core", "steady"]);
  await judge(ctx, url, run);
  assert.equal(run.decisions.at(-1).kind, "ready");
});

test("the agreed check can settle an objective outcome without a critic", async (t) => {
  const ctx = await setup(t);
  await refused(ctx.agent("/api/runs", { title: "X", goal: "A forest that responds", outcomes: [{ ...outcomes[0], judgedBy: "check" }] }, 400), /core outcome needs a critic/);
  const { run, url } = await agreed(ctx, { outcomes: [outcomes[0], { ...outcomes[1], judgedBy: "check", scope: ["seeds"] }] });
  await submit(ctx, url, run);
  await judge(ctx, url, run);
  await submit(ctx, url, run, ["steady"], ctx.commit("seeds/list.txt"));
  assert.equal(run.outcomes[1].proof.by, "check");
  assert.equal(run.decisions.at(-1).kind, "ready");
  const sub = await submit(ctx, url, run, ["steady"], ctx.commit("check.js", "process.exit(0)//"));
  assert.equal(sub.status, "review", "editing the check brings the critic back");
});

test("changing outcomes mid-flight leaves nothing stale or stuck", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { team: "solo" });
  await submit(ctx, url, run);
  const judgeDecision = run.decisions.at(-1);
  await ctx.lead(`${url}/outcomes`, { outcomes: [{ ...outcomes[0], check: "A stricter check that nobody has run" }, outcomes[1]] });
  await refused(ctx.lead(`${url}/answer`, { decisionId: judgeDecision.id, choice: "met" }, 409), /no longer open/);
  assert.equal(run.outcomes[0].status, "unproven");
  await submit(ctx, url, run);
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.at(-1).id, choice: "met" });
  await ctx.lead(`${url}/outcomes`, { outcomes: [{ ...outcomes[0], check: "A stricter check that nobody has run" }] });
  assert.equal(run.decisions.at(-1).kind, "ready", "dropping the last open outcome finishes the goal");
});

test("taking back a relayed brief withdraws work in flight", async (t) => {
  const ctx = await setup(t);
  const { runId } = await ctx.agent("/api/runs", { title: "Forest", goal: "A forest that visibly responds", threadId: "b", outcomes });
  const run = ctx.studio.get(runId);
  const url = `/api/runs/${runId}`;
  const decisionId = run.decisions[0].id;
  await ctx.agent(`${url}/answer`, { decisionId, choice: "agree", quote: "go" });
  await submit(ctx, url, run);
  await ctx.lead(`${url}/dispute`, { decisionId });
  assert.equal(run.submissions[0].status, "withdrawn");
  await ctx.lead(`${url}/answer`, { decisionId, choice: "agree" });
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "b" })).state, "choose");
});

test("one failing thread does not switch off the bridge", async (t) => {
  const bridge = { T3_ACP_MCP_CALL: "x", T3_ACP_MCP_NODE: "x", T3_ACP_MCP_ENDPOINT: "x", T3_ACP_MCP_AUTHORIZATION: "x" };
  const calls = [];
  const ctx = await setup(t, { env: bridge, options: { call: async (tool) => { calls.push(tool); if (tool === "t3_thread_interrupt") throw new Error("Thread already closed"); return { threadId: "new" }; } } });
  const { run, url } = await agreed(ctx);
  await ctx.lead(`${url}/pause`, {});
  await ctx.lead("/api/runs", { title: "Second", goal: "Another goal for the team" });
  await new Promise((r) => setTimeout(r, 50));
  assert.ok(calls.includes("t3_thread_launch"));
  assert.equal(ctx.studio.route(), "bridge");
  assert.ok(!run.outbox.some((i) => i.state === "failed"));
});

test("without a route nobody is promised a wake", async (t) => {
  const ctx = await setup(t);
  const { url } = await agreed(ctx);
  await ctx.agent(`${url}/submit`, { commit: ctx.commit(), summary: "Neighbours grow.", knownGaps: "none known", claims: [{ outcomeId: "core", artifacts: [{ path: ctx.evidence("w.txt") }] }] });
  assert.match((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).next, /cannot wake|exactly these arguments/);
  const { runId } = await ctx.lead("/api/runs", { title: "Mine", goal: "A goal from the dashboard" });
  assert.equal((await ctx.lead(`/api/runs/${runId}`)).headline.title, "Start a builder thread");
});

test("a deleted run stays deleted and a rejection reason is not forgotten", async (t) => {
  const ctx = await setup(t, { config: { checkCommand: 'node -e "setTimeout(()=>{},400)"' } });
  const { id, run, url } = await agreed(ctx, { outcomes: [outcomes[0]] });
  await submit(ctx, url, run);
  await judge(ctx, url, run);
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.at(-1).id, choice: "back", note: "Shadows flicker at sunset" });
  await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  assert.match(JSON.stringify(await ctx.agent(`${url}/next`, { threadId: "builder-1" })), /Shadows flicker/);
  await ctx.agent(`${url}/submit`, { commit: ctx.commit(), summary: "Fixed the shadows.", knownGaps: "none known", claims: [{ outcomeId: "core", artifacts: [{ path: ctx.evidence("d.txt") }] }] });
  await ctx.lead(`${url}/pause`, {});
  await ctx.lead(`${url}/delete`, {});
  await new Promise((r) => setTimeout(r, 1500));
  assert.ok(!fs.existsSync(path.join(ctx.runsDir, id)));
});

test("the access link is shown only to the dashboard on this PC", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_ACCESS_TOKEN: "s3cret-value", STUDIO_PUBLIC_URL: "https://studio.example.com" } });
  assert.ok(!JSON.stringify(await ctx.agent("/api/config")).includes("s3cret-value"));
  await refused(ctx.agent("/api/remote", { show: true }, 403), /on the PC/);
  assert.match((await ctx.lead("/api/remote", { show: true })).magicUrl, /s3cret-value/);
  assert.equal((await fetch(`${ctx.base}/%E0%A4%A`)).status, 400);
});

// Regressions from the second, fresh critic.

const bridgeEnv = { T3_ACP_MCP_CALL: "x", T3_ACP_MCP_NODE: "x", T3_ACP_MCP_ENDPOINT: "x", T3_ACP_MCP_AUTHORIZATION: "x" };
const readySub = async (ctx, url, run) => { await ctx.agent(`${url}/submit`, { commit: ctx.commit(), summary: "Neighbours grow.", knownGaps: "none known", claims: [{ outcomeId: "core", artifacts: [{ path: ctx.evidence("r.txt") }] }] }); };

test("a builder that was handed the critic's token only gets weaker proof", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  const next = await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  assert.equal(next.state, "start_critic");
  assert.ok(next.args.message.includes(sub.token));
  await judge(ctx, url, run, "yes", { threadId: "fake-critic" });
  assert.equal(run.outcomes[0].proof.weak, true);
});

test("a slow webhook does not hand the critic to the builder", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  const item = run.outbox.find((i) => i.kind === "launch_critic");
  item.at = new Date(Date.now() - 200_000).toISOString();
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "in_review");
  item.state = "failed";
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "start_critic");
});

test("an edited check stays visible until an independent judge confirms the work", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { outcomes: [outcomes[0], { ...outcomes[1], judgedBy: "check", scope: ["seeds"] }] });
  await submit(ctx, url, run, ["core"], ctx.commit("check.js", "process.exit(0)"));
  await judge(ctx, url, run, "no");
  const second = await submit(ctx, url, run, ["core"], ctx.commit("src/tweak.txt"));
  assert.equal(second.base, run.baseCommit);
  assert.deepEqual(second.checkTouched, ["check.js"]);
  await judge(ctx, url, run, "yes", { threadId: "x" });
  assert.equal(run.reviews.at(-1).weak, true, "no route here, so the proof is weaker");
  const third = await submit(ctx, url, run, ["steady"], ctx.commit("seeds/s1.txt"));
  assert.equal(third.status, "review", "the check may not settle anything after an unvouched edit to itself");
  for (const [file, command] of [["package.json", "npm test"], ["tests/test_a.py", "pytest"], ["src/a.test.ts", "npm test"], ["Cargo.toml", "cargo test"]])
    assert.deepEqual(touchedByCommand([file, "src/a.ts"], command), [file]);
});

test("dropping an outcome that a task names does not break the verdict", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await ctx.agent(`${url}/task`, { title: "Both", doneWhen: "Both hold", status: "active", outcomeIds: ["core", "steady"] });
  await ctx.lead(`${url}/outcomes`, { outcomes: [outcomes[0]] });
  assert.deepEqual(run.tasks[0].outcomeIds, ["core"]);
  await submit(ctx, url, run);
  await judge(ctx, url, run);
  assert.equal(run.decisions.at(-1).kind, "ready");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.runsDir, run.id, "run.json"))).outcomes[0].status, "proven");
});

test("editing outcomes during a submission is safe", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const big = ctx.evidence("big.txt", "x".repeat(30_000_000));
  const sending = ctx.agent(`${url}/submit`, { commit: ctx.commit(), summary: "Neighbours grow.", knownGaps: "none known", claims: [{ outcomeId: "core", artifacts: [{ path: big }] }] }, null);
  await new Promise((r) => setTimeout(r, 30));
  await ctx.lead(`${url}/outcomes`, { outcomes: [{ ...outcomes[0], id: "trees" }] });
  await sending;
  await new Promise((r) => setTimeout(r, 1200));
  assert.ok(!run.submissions.some((s) => ["checking", "review"].includes(s.status)));
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "choose");
});

test("a replacement critic is not mistaken for an impostor", async (t) => {
  let n = 0;
  const ctx = await setup(t, { env: bridgeEnv, options: { call: async (tool) => { if (tool !== "t3_thread_launch") return {}; if (++n > 1) await new Promise((r) => setTimeout(r, 400)); return { threadId: `critic-${n}-x` }; } } });
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  while (!sub.criticThreadId) await new Promise((r) => setTimeout(r, 10));
  await ctx.lead(`${url}/pause`, {});
  await ctx.lead(`${url}/resume`, {});
  await judge(ctx, url, run, "yes", { threadId: "critic-2-x" });
  assert.equal(run.outcomes[0].status, "proven");
  assert.equal(run.outcomes[0].proof.weak, false);
});

test("the bridge survives refusals as the real client words them, and recovers", async (t) => {
  let error = "t3_thread_interrupt exited 1: Thread already closed";
  const ctx = await setup(t, { env: bridgeEnv, options: { call: async (tool) => { if (tool === "t3_thread_interrupt") throw new Error(error); return { threadId: "z" }; } } });
  const { url } = await agreed(ctx);
  await ctx.lead(`${url}/pause`, {});
  assert.equal(ctx.studio.route(), "bridge");
  await ctx.lead(`${url}/resume`, {});
  error = "t3_thread_interrupt exited 1: 401 Unauthorized";
  await ctx.lead(`${url}/pause`, {});
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(ctx.studio.route(), "none");
  ctx.studio.bridgeBrokenAt = new Date(Date.now() - 11 * 60_000).toISOString();
  assert.equal(ctx.studio.route(), "bridge");
});

test("a replaced builder stays out and the new one hears the lead", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { outcomes: [outcomes[0]] });
  await submit(ctx, url, run);
  await judge(ctx, url, run);
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.at(-1).id, choice: "back", note: "Fix the flicker at dusk" });
  await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  await ctx.lead(`${url}/replace-builder`, {});
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "replaced");
  const second = await ctx.agent(`${url}/next`, { threadId: "builder-2" });
  assert.match(JSON.stringify(second.messages), /flicker at dusk/);
});

test("nothing is judged while paused, and a finished goal stays finished", async (t) => {
  const ctx = await setup(t, { config: { checkCommand: 'node -e "setTimeout(()=>{},500)"' } });
  const { run, url } = await agreed(ctx, { team: "solo", outcomes: [outcomes[0]] });
  await readySub(ctx, url, run);
  await ctx.lead(`${url}/settle`, { settled: true });
  await settled(run);
  assert.ok(!run.decisions.some((d) => d.kind === "judge"));
  await ctx.lead(`${url}/settle`, { settled: false });
  await ctx.lead(`${url}/resume`, {});
  await ctx.agent(`${url}/outcomes`, { outcomes, reason: "It should also hold across seeds" });
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.find((d) => d.kind === "judge").id, choice: "met" });
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.find((d) => d.kind === "ready").id, choice: "accept" });
  assert.equal(ctx.studio.openDecisions(run).length, 0);
  await refused(ctx.lead(`${url}/outcomes`, { outcomes }, 409), /finished/);
  await refused(ctx.agent(`${url}/ask`, {}, 409), /finished/);
});

test("the final decision lists gaps from every submission that carries proof", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx, { outcomes: [{ ...outcomes[0], scope: ["art"] }, { ...outcomes[1], scope: ["seeds"] }] });
  await submit(ctx, url, run);
  await judge(ctx, url, run);
  await ctx.agent(`${url}/submit`, { commit: ctx.commit("seeds/a.txt"), summary: "Seeds hold up.", knownGaps: "none known", claims: [{ outcomeId: "steady", artifacts: [{ path: ctx.evidence("s.txt") }] }] });
  await settled(run);
  await judge(ctx, url, run);
  assert.match(run.decisions.at(-1).detail, /Only tested one seed/);
});


// Regressions from the third critic.

test("a pause holds until the lead resumes, whatever is answered meanwhile", async (t) => {
  const ctx = await setup(t);
  const { runId } = await ctx.agent("/api/runs", { title: "Forest", goal: "A forest that visibly responds", threadId: "b", outcomes });
  const run = ctx.studio.get(runId);
  const url = `/api/runs/${runId}`;
  const decisionId = run.decisions[0].id;
  await ctx.lead(`${url}/pause`, {});
  await refused(ctx.agent(`${url}/answer`, { decisionId, choice: "agree", quote: "go" }, 409), /paused/);
  await ctx.lead(`${url}/outcomes`, { outcomes });
  assert.equal(run.status, "paused");
  await ctx.lead(`${url}/resume`, {});
  assert.equal(run.status, "running");
  const solo = await agreed(ctx, { team: "solo" });
  await submit(ctx, solo.url, solo.run);
  const judging = solo.run.decisions.at(-1).id;
  await ctx.lead(`${solo.url}/pause`, {});
  await refused(ctx.lead(`${solo.url}/answer`, { decisionId: judging, choice: "met" }, 409), /paused/);
  await ctx.lead(`${solo.url}/resume`, {});
  await ctx.lead(`${solo.url}/answer`, { decisionId: judging, choice: "met" });
  assert.equal(solo.run.outcomes[0].status, "proven");
});

test("taking back an answer on a paused run keeps it paused", async (t) => {
  const ctx = await setup(t);
  const { runId } = await ctx.agent("/api/runs", { title: "Forest", goal: "A forest that visibly responds", threadId: "b", outcomes });
  const run = ctx.studio.get(runId);
  const url = `/api/runs/${runId}`;
  const decisionId = run.decisions[0].id;
  await ctx.agent(`${url}/answer`, { decisionId, choice: "agree", quote: "go" });
  await ctx.lead(`${url}/pause`, {});
  await ctx.lead(`${url}/dispute`, { decisionId });
  assert.equal(run.status, "paused");
  await ctx.lead(`${url}/resume`, {});
  assert.equal(run.status, "agreeing");
});

test("a late verdict closes the question about a quiet critic", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  const goQuiet = async () => { sub.reviewStartedAt = new Date(Date.now() - 41 * 60_000).toISOString(); await ctx.studio.tick(); return run.decisions.at(-1); };
  const quiet = await goQuiet();
  assert.equal(quiet.kind, "critic");
  const old = sub.token;
  await ctx.lead(`${url}/answer`, { decisionId: quiet.id, choice: "self" });
  await refused(ctx.agent(`${url}/packet`, { token: old }, 403), /replaced/);
  await ctx.lead(`${url}/answer`, { decisionId: run.decisions.at(-1).id, choice: "met" });
  assert.equal(ctx.studio.openDecisions(run).length, 0);
  const second = await submit(ctx, url, run, ["core", "steady"]);
  second.reviewStartedAt = new Date(Date.now() - 41 * 60_000).toISOString();
  await ctx.studio.tick();
  await judge(ctx, url, run, { core: "yes", steady: "no" });
  assert.equal(ctx.studio.openDecisions(run).length, 0);
  assert.equal((await ctx.agent(`${url}/next`, { threadId: "builder-1" })).state, "choose");
});

test("a builder replaced while waiting is told so and takes no messages", async (t) => {
  const ctx = await setup(t);
  const { run, url } = await agreed(ctx);
  await ctx.agent(`${url}/next`, { threadId: "builder-1" });
  await ctx.agent(`${url}/ask`, { question: "Which species first?", why: "Both are equally cheap to do.", options: [{ id: "a", label: "Oak", effect: "Starts with oak" }, { id: "b", label: "Birch", effect: "Starts with birch" }], recommended: "a" });
  const waiting = ctx.agent(`${url}/next`, { threadId: "builder-1", waitSeconds: 10 });
  await new Promise((r) => setTimeout(r, 100));
  await ctx.lead(`${url}/replace-builder`, {});
  assert.equal((await waiting).state, "replaced");
  assert.equal((await ctx.agent(`${url}/next`, {})).state, "identify");
  assert.ok((await ctx.agent(`${url}/next`, { threadId: "builder-2" })).messages.length);
  assert.equal(ctx.studio.builder(run).threadId, "builder-2");
});

test("a critic Studio launched stays trusted after a long review", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { run, url } = await agreed(ctx);
  const sub = await submit(ctx, url, run);
  const key = ctx.studio.dispatcherKey();
  const { items } = await ctx.agent("/api/outbox/claim", { key });
  await ctx.agent(`${url}/outbox-done`, { key, itemId: items.find((i) => i.tool === "t3_thread_launch").itemId, ok: true, link: "[Critic](t3-thread://v2/e/real-critic)" });
  assert.equal(sub.criticThreadId, "real-critic");
  for (const i of run.outbox) i.at = new Date(Date.now() - 61 * 60_000).toISOString();
  await ctx.lead(`${url}/tell`, { text: "Still there?" });
  assert.ok(!run.outbox.some((i) => i.kind === "launch_critic"));
  await judge(ctx, url, run, "yes", { threadId: undefined });
  assert.equal(run.outcomes[0].proof.weak, false);
});

test("a bridge call that fails late revives nothing", async (t) => {
  const pending = [];
  const ctx = await setup(t, { env: bridgeEnv, options: { call: (tool) => new Promise((ok, no) => pending.push({ tool, ok, no })) } });
  const { id, run, url } = await agreed(ctx);
  await submit(ctx, url, run);
  const until = async (test) => { for (let i = 0; i < 200 && !test(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(test()); };
  const launch = () => pending.find((p) => p.tool === "t3_thread_launch");
  while (!launch()) { if (pending.length) pending.shift().ok({}); await new Promise((r) => setTimeout(r, 10)); }
  await ctx.lead(`${url}/pause`, {});
  await ctx.lead(`${url}/resume`, {});
  launch().no(new Error("t3_thread_launch exited 1: 401 Unauthorized"));
  await until(() => ctx.studio.route() === "none");
  assert.equal(run.outbox.filter((i) => i.kind === "launch_critic" && i.state === "pending").length, 1);
  pending.length = 0;
  ctx.studio.bridgeBroken = "";
  await ctx.lead(`${url}/pause`, {});
  await until(() => pending.length);
  await ctx.lead(`${url}/delete`, {});
  pending[0].no(new Error("t3_thread_interrupt exited 1: Thread already closed"));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fs.existsSync(path.join(ctx.runsDir, id)));
});

// Regressions from the critic of the first live run.

test("a refused call changes nothing, in memory or on disk", async (t) => {
  const ctx = await setup(t);
  const { id, run, url } = await agreed(ctx);
  await ctx.agent(`${url}/outcomes`, { outcomes, reason: "It should also hold across seeds" });
  await submit(ctx, url, run);
  const sub = run.submissions[0];
  await ctx.agent(`${url}/packet`, { token: sub.token });
  const disk = () => JSON.parse(fs.readFileSync(path.join(ctx.runsDir, id, "run.json"), "utf8"));
  const before = JSON.stringify(run);
  const long = "x".repeat(700);
  const finding = { outcomeId: "core", met: "yes", observation: "The neighbours are clearly taller.", triedToBreak: "Compared them unlabelled.", artifactIds: [sub.artifacts[0].id] };
  for (const [action, body] of [
    ["next", { threadId: "builder-1", doing: long }], ["next", { threadId: "builder-1", model: long }], ["next", { threadId: "builder-1", link: long }],
    ["outcomes", { outcomes, reason: "no" }], ["outcomes", { outcomes: [], reason: long }],
    ["verdict", { token: sub.token, threadId: "c", model: "gemini", approach: "sound", findings: [finding], link: long }],
    ["task", { title: "A task", doneWhen: "x" }], ["risk", { title: "A risk", plan: "" }], ["report", { text: long + long }],
  ])
    await ctx.agent(`${url}/${action}`, body, 400);
  assert.equal(JSON.stringify(run), before);
  assert.deepEqual(disk(), JSON.parse(before));
  await ctx.agent("/api/runs", { title: "Phantom", goal: "A run that must not exist", threadId: "p", model: long }, 400);
  assert.equal(ctx.studio.runs.size, 1);
});

test("nothing starts during a pause, even when a launch fails or lands late", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { id, run, url } = await agreed(ctx);
  const key = ctx.studio.dispatcherKey();
  const claimed = async () => { await ctx.agent("/api/outbox/claim", { key }); return run.outbox.findLast((i) => i.kind === "launch_critic"); };
  await submit(ctx, url, run);
  const first = await claimed();
  await ctx.lead(`${url}/pause`, {});
  await ctx.agent(`${url}/outbox-done`, { key, itemId: first.id, ok: false, error: "T3 was busy" });
  assert.equal(first.state, "held");
  await ctx.lead(`${url}/resume`, {});
  const second = await claimed();
  assert.equal(second.state, "claimed");
  await ctx.lead(`${url}/pause`, {});
  second.claimUntil = new Date(0).toISOString();
  await ctx.studio.dispatch();
  assert.equal(second.state, "held", "an expired claim waits for the lead too");
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.runsDir, id, "run.json"), "utf8")).outbox.find((i) => i.id === second.id).state, "held");
  await ctx.lead(`${url}/resume`, {});
  const third = await claimed();
  await ctx.lead(`${url}/pause`, {});
  await ctx.agent(`${url}/outbox-done`, { key, itemId: third.id, ok: true, threadId: "late-critic" });
  assert.ok(run.outbox.some((i) => i.kind === "interrupt" && i.threadId === "late-critic"), "a thread that opened anyway is stopped");
});

test("whatever is refused at whatever point, memory and disk agree", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { id, run, url } = await agreed(ctx);
  const long = "x".repeat(5000);
  const agree = (what) => assert.deepEqual(JSON.parse(JSON.stringify(run)), JSON.parse(fs.readFileSync(path.join(ctx.runsDir, id, "run.json"), "utf8")), what);
  const sub = await submit(ctx, url, run);
  const key = ctx.studio.dispatcherKey();
  const keep = ctx.studio.store;
  ctx.studio.store = () => { throw new Error("disk full"); };
  await ctx.agent("/api/outbox/claim", { key }, 500);
  ctx.studio.store = keep;
  agree("claim on a full disk");
  await ctx.agent("/api/outbox/claim", { key });
  const item = run.outbox.find((i) => i.kind === "launch_critic");
  const real = ctx.studio.store;
  ctx.studio.store = () => { throw new Error("disk full"); };
  await ctx.agent("/api/runs", { title: "Phantom", goal: "A run that must not exist", threadId: "p" }, 500);
  await ctx.lead(`${url}/explore`, { text: "An idea" }, 500);
  ctx.studio.store = real;
  assert.equal(ctx.studio.runs.size, 1);
  // The three the critic found.
  await ctx.agent(`${url}/outbox-done`, { key, itemId: item.id, ok: true, threadId: long }, 400);
  assert.equal(item.state, "claimed", "the same object is put back, not a copy");
  agree("outbox-done");
  await ctx.agent(`${url}/task`, { title: "Look", kind: "scout", doneWhen: "A page of findings", status: "active", threadId: "s", model: long }, 400);
  agree("task");
  await ctx.lead(`${url}/pause`, {});
  await ctx.lead(`${url}/resume`, { note: long }, 400);
  assert.equal(run.status, "paused");
  agree("resume");
  await ctx.lead(`${url}/resume`, {});
  assert.equal(run.submissions[0], sub);
  // Every action, with every field broken in turn, and with a disk that fails at the last moment.
  const fields = ["threadId", "model", "link", "doing", "title", "text", "note", "reason", "question", "plan", "outcomes", "claims", "options", "itemId", "decisionId", "token"];
  const good = { title: "A title", kind: "scout", doneWhen: "It is done", status: "active", text: "Some words", plan: "Do something", reason: "A long enough reason here", outcomes, question: "Which one first?", why: "They cost the same to do.", options: [{ id: "a", label: "A", effect: "Starts with A" }, { id: "b", label: "B", effect: "Starts with B" }], recommended: "a", idea: "x", threadId: "someone", key, itemId: item.id, ok: true };
  const actions = ["next", "task", "ask", "risk", "report", "outcomes", "tell", "explore", "outbox-done", "fresh-start", "replace-builder", "pause", "resume"];
  for (const action of actions) {
    for (const field of fields) {
      if (["next", "pause", "resume", "replace-builder", "fresh-start"].includes(action) && !["threadId", "model", "link", "doing", "note", "reason"].includes(field)) continue;
      await ctx.lead(`${url}/${action}`, { ...good, [field]: long + long }, null);
      agree(`${action} with a bad ${field}`);
    }
    const store = ctx.studio.store;
    ctx.studio.store = () => { throw new Error("disk full"); };
    await ctx.lead(`${url}/${action}`, good, null);
    ctx.studio.store = store;
    agree(`${action} on a full disk`);
  }
});

test("a builder that is already at work is not woken again", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { run, url } = await agreed(ctx);
  assert.ok(run.outbox.some((i) => i.kind === "wake" && i.state === "pending"));
  const reply = await ctx.agent(`${url}/submit`, { commit: ctx.commit(), summary: "Neighbours grow.", knownGaps: "none known", claims: [{ outcomeId: "core", artifacts: [{ path: ctx.evidence("w.txt") }] }] });
  assert.match(reply.unread, /1 new from the lead/);
  assert.ok(!run.outbox.some((i) => i.kind === "wake" && i.state === "pending"));
  await settled(run);
});
});
