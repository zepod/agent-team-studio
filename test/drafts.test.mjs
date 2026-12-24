import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { agreed, setup } from "./helpers.mjs";

const bridge = { T3_ACP_MCP_CALL: "x", T3_ACP_MCP_NODE: "x", T3_ACP_MCP_ENDPOINT: "x", T3_ACP_MCP_AUTHORIZATION: "x" };
const until = async (ok, ms = 3000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

test("a draft opens a T3 thread with the context, and the thread can only fill the field", async (t) => {
  const launched = [];
  const ctx = await setup(t, {
    env: bridge,
    options: { call: async (tool, args) => (tool === "t3_thread_launch" && launched.push(args), { threadId: `t-${launched.length}`, link: `[x](t3-thread://v2/e/t-${launched.length})` }) },
  });
  const { id, run } = await agreed(ctx);
  // Only the lead starts one.
  await ctx.agent("/api/drafts", { field: "tell", runId: id }, 403);
  const { draftId } = await ctx.lead("/api/drafts", { field: "tell", runId: id, seed: "Try the north edge first" });
  await until(() => launched.length && ctx.studio.drafts()[0].status === "open");
  const prompt = launched[0].message;
  const draft = ctx.studio.desk.drafts[0];
  assert.match(launched[0].title, /Message to the builder · Forest/);
  assert.match(prompt, /Try the north edge first/);
  assert.match(prompt, /A forest that visibly responds/);
  assert.match(prompt, new RegExp(`draftId: "${draftId}", token: "${draft.token}"`));
  assert.match(prompt, /asks what they want to say/);

  // The dashboard never sees the token.
  const shown = (await ctx.lead("/api/drafts")).drafts[0];
  assert.equal(shown.token, undefined);
  assert.equal(shown.link, "t3-thread://v2/e/t-1");

  await ctx.agent("/api/drafts/fill", { draftId, token: "wrong", text: "Hi" }, 403);
  await ctx.agent("/api/drafts/fill", { draftId, token: draft.token, text: "Start at the north edge, then widen." });
  const filled = (await ctx.lead("/api/drafts")).drafts[0];
  assert.equal(filled.status, "filled");
  assert.equal(filled.text, "Start at the north edge, then widen.");
  // Filling decides nothing: the builder has not been told anything.
  assert.ok(!run.messages.some((m) => m.text.includes("north edge")));
  assert.ok(!run.outbox.some((i) => i.kind === "wake" && i.args.message.includes("north edge")));

  // A newer draft for the same field replaces the old one.
  await ctx.lead("/api/drafts", { field: "tell", runId: id });
  await ctx.agent("/api/drafts/fill", { draftId, token: draft.token, text: "Late" }, 409);
  const [newer] = (await ctx.lead("/api/drafts")).drafts;
  await ctx.lead("/api/drafts/close", { draftId: newer.id });
  assert.equal((await ctx.lead("/api/drafts")).drafts.length, 0);

  // Drafts survive a restart and are kept out of every run.
  assert.ok(fs.existsSync(path.join(ctx.runsDir, ".drafts.json")));
  assert.equal(ctx.studio.runs.has("drafts"), false);
});

test("drafts for a decision note and a new goal carry their own context", async (t) => {
  const launched = [];
  const ctx = await setup(t, { env: bridge, options: { call: async (tool, args) => (launched.push(args), { threadId: "t" }) } });
  const started = await ctx.agent("/api/runs", { title: "Forest", goal: "A forest that visibly responds to the player", threadId: "b1", model: "claude-opus" });
  const run = ctx.studio.get(started.runId);
  await ctx.agent(`/api/runs/${run.id}/ask`, {
    question: "Which biome first?", why: "Both are half done.", recommended: "north",
    options: [{ id: "north", label: "North", effect: "Snow trees first" }, { id: "south", label: "South", effect: "Palms first" }],
  });
  const decision = run.decisions.at(-1);
  await ctx.lead("/api/drafts", { field: "note", runId: run.id, decisionId: "nope" }, 409);
  await ctx.lead("/api/drafts", { field: "note", runId: run.id, decisionId: decision.id });
  await ctx.lead("/api/drafts", { field: "goal" });
  await until(() => launched.length === 2);
  assert.match(launched[0].message, /Which biome first\?/);
  assert.match(launched[0].message, /North: Snow trees first/);
  assert.match(launched[1].message, /title: "<a short name>"/);
  assert.match(launched[1].message, new RegExp(`Project folder: ${ctx.repo.replace(/\\/g, "\\\\")}`));
  const goal = ctx.studio.desk.drafts.find((d) => d.field === "goal");
  await ctx.agent("/api/drafts/fill", { draftId: goal.id, token: goal.token, text: "Too short" }, 400);
  await ctx.agent("/api/drafts/fill", { draftId: goal.id, token: goal.token, text: "Snow forests that respond to the player", title: "Snow" });
  assert.equal(ctx.studio.drafts().find((d) => d.field === "goal").title, "Snow");
});

test("without a way to reach T3, a draft is refused before anything is saved", async (t) => {
  const ctx = await setup(t);
  const { id } = await agreed(ctx);
  const out = await ctx.lead("/api/drafts", { field: "tell", runId: id }, 409);
  assert.match(out.error, /cannot open T3 threads/);
  assert.equal(ctx.studio.desk.drafts.length, 0);
});

test("the dispatcher delivers draft threads and confirms them like any other item", async (t) => {
  const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
  const { draftId } = await ctx.lead("/api/drafts", { field: "goal" });
  const key = ctx.studio.dispatcherKey();
  const { items } = await ctx.agent("/api/outbox/claim", { key });
  const item = items.find((i) => i.runId === "drafts");
  assert.equal(item.tool, "t3_thread_launch");
  await ctx.agent(`/api/runs/drafts/outbox-done`, { key, itemId: item.itemId, ok: true, threadId: "t9", link: "t3-thread://v2/e/t9" });
  const draft = ctx.studio.drafts().find((d) => d.id === draftId);
  assert.equal(draft.status, "open");
  assert.equal(draft.threadId, "t9");
});
