import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it as test } from "node:test";
import { agreed, setup } from "./helpers.mjs";

const refused = async (promise, pattern) => assert.match((await promise).error, pattern);

/** The lab check copies lab-report.json from the commit, so each test commits the report it wants. */
const LAB_JS = `const fs = require("fs"), path = require("path");
const r = JSON.parse(fs.readFileSync("lab-report.json", "utf8"));
fs.writeFileSync(path.join(process.env.STUDIO_LAB_OUT, "view.png"), "png " + Date.now());
r.pictures = [{ path: "view.png", caption: "Valley from above" }];
for (const p of r.promises || []) if (p.value === "HELDOUT") p.value = process.env.STUDIO_LAB_HELDOUT || "none";
fs.writeFileSync(process.env.STUDIO_LAB_REPORT, JSON.stringify(r));`;

const good = [
  { name: "real-valley", expect: "pass", result: "pass" },
  { name: "flat-forest", expect: "fail", result: "fail", failed: ["edges"], target: "edges" },
];
const report = (more = {}) => ({
  lineup: good,
  checks: [{ name: "edges", dev: { passed: 9, total: 10 }, heldOut: { passed: 4, total: 5 } }],
  promises: [],
  constants: [{ name: "slope", source: "ref1" }, { name: "glow", source: "taste" }, { name: "magic", source: "" }],
  ...more,
});

async function lab(ctx, extra = {}) {
  ctx.commit("lab.js", LAB_JS);
  ctx.commit("lab-report.json", JSON.stringify(report()));
  const started = await ctx.agent("/api/runs", {
    mode: "lab", title: "Valleys", goal: "Find rules that make believable forest valleys", threadId: "researcher-1", model: "claude-opus", ...extra,
  });
  const run = ctx.studio.get(started.runId);
  return { id: run.id, run, url: `/api/runs/${run.id}`, started };
}

/** Takes the lab from nothing to a trusted lab check, the way a researcher would. */
async function framed(ctx, extra) {
  const l = await lab(ctx, { labCommand: "node lab.js", ...extra });
  const { url, run } = l;
  await ctx.agent(`${url}/note`, { kind: "focus", now: "Valleys read as valleys from the air", doneWhen: "The lead picks ours over the flat one blind", unlocks: "Tuning the river rules" });
  const c = await ctx.agent(`${url}/note`, { kind: "criteria", criteria: [{ name: "Looks real", question: "Would a forester believe it?" }, { name: "Holds up", question: "Does it hold on unseen seeds?" }] });
  await ctx.agent(`${url}/answer`, { decisionId: c.decisionId, choice: "agree", quote: "Yes, those two." });
  await ctx.agent(`${url}/note`, { kind: "reference", title: "USGS valley profiles", source: "https://example.org/usgs", supports: "Slope ranges for glacial valleys", numbers: [{ name: "side slope", value: "25-35 deg" }] });
  const checker = run.decisions.find((d) => d.kind === "checker");
  if (checker?.status === "open") await ctx.lead(`${url}/answer`, { decisionId: checker.id, choice: "use" });
  await checkpoint(ctx, l);
  assert.equal(run.lab.checkpoints.at(-1).trusted, true, run.lab.checkpoints.at(-1).untrustedWhy || run.lab.checkpoints.at(-1).tail);
  return l;
}

async function checkpoint(ctx, { url, run }, commit = ctx.git("rev-parse", "HEAD"), note = "Changed the slope rule to match USGS") {
  await ctx.agent(`${url}/checkpoint`, { commit, note });
  const end = Date.now() + 20_000;
  while (run.lab.checkpoints.at(-1).status === "checking") {
    if (Date.now() > end) throw new Error("lab check never finished");
    await new Promise((r) => setTimeout(r, 25));
  }
  return run.lab.checkpoints.at(-1);
}

describe("lab mode", { concurrency: 8 }, () => {
  test("a lab frames itself with the lead before it runs anything", async (t) => {
    const ctx = await setup(t);
    const { url, run, started } = await lab(ctx);
    assert.equal(run.mode, "lab");
    assert.equal(run.status, "running");
    assert.match(started.next, /focus/);
    await refused(ctx.agent(`${url}/submit`, { commit: "HEAD", claims: [] }, 409), /no submissions/);
    await refused(ctx.agent(`${url}/outcomes`, { outcomes: [] }, 409), /no outcomes/);
    await refused(ctx.agent(`${url}/task`, { title: "Build it", doneWhen: "it is built", status: "active" }, 409), /no build tasks/);
    await refused(ctx.agent(`${url}/note`, { kind: "focus", now: "short" }, 400), /now/);
    await ctx.agent(`${url}/note`, { kind: "focus", now: "Valleys read as valleys from the air", doneWhen: "The lead picks ours blind", unlocks: "River rules" });
    assert.match((await ctx.agent(`${url}/next`, { threadId: "researcher-1" })).next, /criteria/);
    const c = await ctx.agent(`${url}/note`, { kind: "criteria", criteria: [{ name: "Looks real", question: "Would a forester believe it?" }, { name: "Holds up", question: "Does it hold on unseen seeds?" }] });
    // Criteria may be relayed from chat, with the lead's words, like a question.
    await ctx.agent(`${url}/answer`, { decisionId: c.decisionId, choice: "agree", quote: "Yes, those two." });
    assert.equal(run.lab.criteria.length, 2);
    assert.match((await ctx.agent(`${url}/next`, { threadId: "researcher-1" })).next, /references/i);
    await ctx.agent(`${url}/note`, { kind: "reference", title: "USGS valley profiles", source: "https://example.org", supports: "Slope ranges for glacial valleys" });
    const next = await ctx.agent(`${url}/next`, { threadId: "researcher-1" });
    assert.equal(next.state, "checker");
    await refused(ctx.agent(`${url}/checkpoint`, { commit: "HEAD", note: "Trying the slope rule" }, 409), /No lab check is agreed/);
    const proposed = await ctx.agent(`${url}/note`, { kind: "checker", command: "node lab.js" });
    // A new command runs with the lead's rights, so only their click agrees it.
    await refused(ctx.agent(`${url}/answer`, { decisionId: proposed.decisionId, choice: "use", quote: "sure" }, 403), /in Studio/);
    await ctx.lead(`${url}/answer`, { decisionId: proposed.decisionId, choice: "use" });
    assert.equal(run.lab.command, "node lab.js");
    assert.match((await ctx.agent(`${url}/next`, { threadId: "researcher-1" })).next, /lineup/);
  });

  test("a work run refuses lab tools", async (t) => {
    const ctx = await setup(t);
    const { url } = await agreed(ctx);
    await refused(ctx.agent(`${url}/note`, { kind: "focus" }, 409), /Work run/);
  });

  test("the checker is trusted only when it sorts a lineup with good and bad examples", async (t) => {
    const ctx = await setup(t, { config: { labCommand: "node lab.js" } });
    const l = await lab(ctx);
    const { url, run } = l;
    ctx.commit("lab-report.json", JSON.stringify(report({ lineup: [good[0]] })));
    let cp = await checkpoint(ctx, l);
    assert.equal(cp.trusted, false);
    assert.match(cp.untrustedWhy, /no bad example/);
    ctx.commit("lab-report.json", JSON.stringify(report({ lineup: [good[0], { ...good[1], result: "pass", failed: [] }] })));
    cp = await checkpoint(ctx, l);
    assert.match(cp.untrustedWhy, /flat-forest/);
    const next = await ctx.agent(`${url}/next`, { threadId: "researcher-1" });
    assert.equal(next.state, "fix_checker");
    ctx.commit("lab-report.json", JSON.stringify(report()));
    cp = await checkpoint(ctx, l);
    assert.equal(cp.trusted, true);
    assert.deepEqual(cp.sourcing, { total: 3, sourced: 0, taste: 1, tuned: 0, unsourced: 2, missing: ["slope (cites ref1, which is not a reference)", "magic"] });
    assert.equal(cp.pictures.length, 1);
    // The picture is frozen, so the dashboard can show it.
    assert.equal((await fetch(`${ctx.base}${url}/evidence/${cp.pictures[0].file}`)).status, 200);
    ctx.commit("lab-report.json", JSON.stringify(report({ checks: [{ name: "edges", dev: { passed: 6, total: 10 } }] })));
    cp = await checkpoint(ctx, l);
    assert.deepEqual(cp.changes, [{ name: "edges", split: "dev", from: "9/10", to: "6/10", worse: true }]);
    ctx.commit("lab-report.json", JSON.stringify({ lineup: [{ name: "x", expect: "maybe", result: "pass" }] }));
    cp = await checkpoint(ctx, l);
    assert.equal(cp.status, "blocked");
    assert.equal((await ctx.agent(`${url}/next`, { threadId: "researcher-1" })).state, "fix_check");
  });

  test("held-out seeds reach the lab check but never the researcher", async (t) => {
    const ctx = await setup(t);
    const l = await framed(ctx);
    const { url, run } = l;
    await refused(ctx.agent(`${url}/lab-heldout`, { seeds: "1,2" }, 403), /Only the lead/);
    await ctx.lead(`${url}/lab-heldout`, { seeds: "11, 22 33" });
    const p = await ctx.lead(`${url}/lab-promise`, { text: "Rivers stay in the valley floor", test: "Fraction of river cells below the valley mean" });
    ctx.commit("lab-report.json", JSON.stringify(report({ promises: [{ id: p.id, held: true, value: "HELDOUT" }] })));
    await checkpoint(ctx, l);
    assert.equal(run.lab.promises[0].value, "11,22,33", "the check got the seeds");
    const seen = await ctx.agent(url);
    assert.deepEqual(seen.lab.heldOut, ["hidden", "hidden", "hidden"]);
    assert.deepEqual((await ctx.lead(url)).lab.heldOut, ["11", "22", "33"]);
    const book = await (await fetch(`${ctx.base}${url}/notebook`)).text();
    assert.match(book, /Rivers stay in the valley floor/);
    assert.doesNotMatch(JSON.stringify(await ctx.agent(`${url}/brief`)), /"22"/);
  });

  test("a broken promise stops the lab until it is fixed or given up", async (t) => {
    const ctx = await setup(t);
    const l = await framed(ctx);
    const { url, run } = l;
    const said = await ctx.agent(`${url}/note`, { kind: "said", topic: "Rivers", decision: "Rivers never climb hills", quote: "rivers should never go uphill", promise: "Count uphill river steps across all seeds" });
    const pid = said.promiseId;
    ctx.commit("lab-report.json", JSON.stringify(report({ promises: [{ id: pid, held: true, value: "0 uphill" }] })));
    await checkpoint(ctx, l);
    ctx.commit("lab-report.json", JSON.stringify(report({ promises: [{ id: pid, held: false, value: "3 uphill" }] })));
    await checkpoint(ctx, l);
    assert.equal(run.lab.promises[0].status, "broken");
    assert.equal(run.lab.promises[0].wasHeld, true);
    const next = await ctx.agent(`${url}/next`, { threadId: "researcher-1" });
    assert.equal(next.state, "promise_broken");
    await refused(ctx.agent(`${url}/milestone`, { commit: "HEAD", title: "Valleys are ready", nextStep: "Rivers next", claims: ["Valleys read as valleys"], knownGaps: "none known" }, 409), /broken/);
    // The lead never said it, so the promise goes with the record.
    await ctx.lead(`${url}/dispute`, { recordId: said.id });
    assert.equal(run.lab.promises[0].status, "retired");
    assert.equal(run.lab.record.find((r) => r.id === said.id).status, "disputed");
  });

  test("the lead picks blind, and what they saw becomes a check", async (t) => {
    const ctx = await setup(t);
    const l = await framed(ctx);
    const { url, run } = l;
    const shot = (name) => {
      fs.writeFileSync(path.join(ctx.repo, name), `${name} ${Math.random()}`);
      return path.join(ctx.repo, name);
    };
    await refused(ctx.agent(`${url}/compare`, { question: "Which valley looks real?", same: "Seed 7, same camera", variants: [{ name: "ours", images: [shot("ours.png")] }, { name: "flat", images: [shot("flat.png"), shot("flat2.png")] }] }, 400), /same number/);
    const made = await ctx.agent(`${url}/compare`, {
      question: "Which valley looks real?", same: "Seed 7, same camera",
      variants: [{ name: "ours-v3", images: [shot("ours-v3.png")], score: "9/10" }, { name: "flat-baseline", images: [shot("flat-baseline.png")], score: "4/10" }],
      checksPrefer: "ours-v3",
    });
    const shown = (await ctx.lead(url)).decisions.find((d) => d.id === made.compareId);
    const blob = JSON.stringify(shown);
    assert.doesNotMatch(blob, /ours-v3|flat-baseline|9\/10/, "nothing gives the variants away");
    await refused(ctx.agent(`${url}/answer`, { decisionId: made.compareId, choice: "A", note: "x", quote: "A" }, 403), /in Studio/);
    const decision = run.decisions.find((d) => d.id === made.compareId);
    const flat = decision.variants.find((v) => v.name === "flat-baseline").letter;
    await ctx.lead(`${url}/answer`, { decisionId: made.compareId, choice: flat, note: "The flat one has a believable treeline" });
    assert.equal(decision.disagree, true);
    const lens = run.lab.lenses[0];
    assert.equal(lens.status, "open");
    const next = await ctx.agent(`${url}/next`, { threadId: "researcher-1" });
    assert.equal(next.state, "translate");
    assert.match(next.next, /believable treeline/);
    assert.match(run.messages.at(-1).text, /checks preferred ours-v3/);
    await ctx.agent(`${url}/note`, { kind: "lens", id: lens.id, check: "treeline", badExample: "no-treeline" });
    await checkpoint(ctx, l);
    assert.equal(lens.status, "named");
    assert.match(lens.problem, /no-treeline/);
    ctx.commit("lab-report.json", JSON.stringify(report({ lineup: [...good, { name: "no-treeline", expect: "fail", result: "fail", failed: ["treeline"], target: "treeline" }], checks: [{ name: "edges", dev: { passed: 9, total: 10 } }, { name: "treeline", dev: { passed: 8, total: 10 } }] })));
    await checkpoint(ctx, l);
    assert.equal(lens.status, "covered");
    assert.equal((await ctx.lead(url)).decisions.find((d) => d.id === made.compareId).variants.length, 2);
  });

  test("a milestone goes through fresh reviewers, the researcher's answers and a recheck to the lead", async (t) => {
    const ctx = await setup(t, {
      env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" },
      config: { reviewers: [{ instanceId: "b", model: "gemini-neon", options: {} }, { instanceId: "c", model: "gpt-6", options: {} }] },
    });
    const l = await framed(ctx);
    const { url, run } = l;
    await refused(ctx.agent(`${url}/milestone`, { commit: ctx.commit("src/x.js"), title: "Valleys are ready", nextStep: "Rivers next", claims: ["Valleys read as valleys"], knownGaps: "none known" }, 409), /studio_checkpoint/);
    await checkpoint(ctx, l);
    const head = ctx.git("rev-parse", "HEAD");
    await ctx.agent(`${url}/milestone`, { commit: head, title: "Valleys are ready", nextStep: "Rivers next", claims: ["Valleys read as valleys from the air"], knownGaps: "Only five held-out seeds" });
    const ms = run.lab.milestones[0];
    assert.deepEqual(ms.reviews.map((r) => r.lens), ["evidence", "readiness"]);
    assert.equal(run.outbox.filter((i) => i.kind === "launch_reviewer").length, 2);
    assert.doesNotMatch(JSON.stringify(await ctx.lead(url)), new RegExp(ms.reviews[0].token), "tokens never reach the dashboard");
    const key = ctx.studio.dispatcherKey();
    await ctx.agent("/api/outbox/claim", { key });
    for (const [i, item] of run.outbox.filter((x) => x.kind === "launch_reviewer").entries())
      await ctx.agent(`${url}/outbox-done`, { key, itemId: item.id, ok: true, threadId: `reviewer-${i}` });
    const [a, b] = ms.reviews;
    await refused(ctx.agent(`${url}/review`, { token: a.token, ready: "yes", approach: "sound", summary: "Looks fine to me on the whole." }, 409), /packet/);
    const packet = await ctx.agent(`${url}/packet`, { token: a.token });
    assert.equal(packet.labCheck.ranBy, "Studio, on a clean copy of this commit");
    assert.match(packet.lens, /prove what it claims/);
    assert.doesNotMatch(JSON.stringify(packet), /11,22|"heldOut":\["/);
    await ctx.agent(`${url}/review`, { token: a.token, ready: "with_fixes", approach: "sound", summary: "Sound, but the edges check is too lenient.", findings: [{ title: "Edges pass on noise", kind: "bug", severity: "high", detail: "A pure noise map passes the edges check at 9 of 10 seeds." }] });
    assert.equal(a.family, "Gemini");
    assert.equal(a.weak, false);
    assert.equal(ms.status, "reviewing");
    await ctx.agent(`${url}/packet`, { token: b.token });
    await refused(ctx.agent(`${url}/review`, { token: b.token, threadId: "researcher-1", ready: "yes", approach: "sound", summary: "All good, nothing to add here." }, 403), /different thread/);
    await ctx.agent(`${url}/review`, { token: b.token, ready: "yes", approach: "sound", summary: "Ready for rivers, nothing blocks it.", findings: [{ title: "Name the seeds", kind: "suggestion", detail: "List which seeds the pictures come from." }] });
    assert.equal(ms.status, "responding");
    const next = await ctx.agent(`${url}/next`, { threadId: "researcher-1" });
    assert.equal(next.state, "respond");
    assert.equal(next.findings.length, 2);
    const fix = ctx.commit("src/edges.js", "stricter");
    await ctx.agent(`${url}/note`, { kind: "response", findingId: a.findings[0].id, answer: "fixed", detail: "Added a noise map to the lineup; it now fails edges.", commit: fix });
    await ctx.agent(`${url}/note`, { kind: "response", findingId: b.findings[0].id, answer: "accepted", detail: "Seeds are in the report; the captions will follow." });
    assert.equal(ms.status, "recheck");
    assert.equal((await ctx.agent(`${url}/next`, { threadId: "researcher-1" })).state, "recheck");
    await checkpoint(ctx, l, fix, "Stricter edges check after review");
    assert.equal(ms.status, "with_lead");
    const decision = run.decisions.findLast((d) => d.kind === "milestone");
    await refused(ctx.agent(`${url}/answer`, { decisionId: decision.id, choice: "pass", quote: "pass it" }, 403), /in Studio/);
    await ctx.lead(`${url}/answer`, { decisionId: decision.id, choice: "pass" });
    assert.equal(ms.status, "passed");
    assert.match(run.messages.at(-1).text, /Rivers next/);
    const book = await (await fetch(`${ctx.base}${url}/notebook`)).text();
    assert.match(book, /Valleys are ready\*\* \(passed\)/);
  });

  test("a pause stops reviewers, and resuming starts fresh ones", async (t) => {
    const ctx = await setup(t, { env: { STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" } });
    const l = await framed(ctx);
    const { url, run } = l;
    await ctx.agent(`${url}/milestone`, { commit: ctx.git("rev-parse", "HEAD"), title: "Valleys are ready", nextStep: "Rivers next", claims: ["Valleys read as valleys"], knownGaps: "none known" });
    const review = run.lab.milestones[0].reviews[0];
    assert.equal(review.lens, "general");
    const first = review.token;
    const key = ctx.studio.dispatcherKey();
    const [item] = (await ctx.agent("/api/outbox/claim", { key })).items.filter((i) => i.tool === "t3_thread_launch" && i.args.title.startsWith("Review"));
    await ctx.agent(`${url}/outbox-done`, { key, itemId: item.itemId, ok: true, threadId: "reviewer-old" });
    await ctx.agent(`${url}/packet`, { token: first });
    await ctx.lead(`${url}/pause`, { reason: "Lunch" });
    assert.ok(run.outbox.some((i) => i.kind === "interrupt" && i.args.threadId === "reviewer-old"), "the reading reviewer is stopped");
    await ctx.lead(`${url}/resume`, {});
    assert.notEqual(review.token, first);
    await refused(ctx.agent(`${url}/packet`, { token: first }, 403), /token/);
    assert.equal(run.outbox.filter((i) => i.kind === "launch_reviewer" && i.state === "pending").length, 1);
  });

  test("the lead records decisions and closes the lab", async (t) => {
    const ctx = await setup(t);
    const { url, run } = await framed(ctx);
    await refused(ctx.agent(`${url}/lab-record`, { topic: "Scope", decision: "Only temperate valleys" }, 403), /Only the lead/);
    await ctx.lead(`${url}/lab-record`, { topic: "Scope", decision: "Only temperate valleys", why: "Boreal comes later" });
    assert.match(run.messages.at(-1).text, /Only temperate valleys/);
    const rule = await ctx.agent(`${url}/note`, { kind: "rule", name: "Slope follows USGS", purpose: "Side slopes stay in the glacial range" });
    await refused(ctx.agent(`${url}/note`, { kind: "rule", id: rule.id, status: "kept" }, 400), /ablation/);
    await ctx.agent(`${url}/note`, { kind: "rule", id: rule.id, status: "kept", ablation: "Without it 6 of 10 valleys go flat (cp2)." });
    await ctx.agent(`${url}/note`, { kind: "finding", title: "Slope alone does not make a valley", measured: "Edges 9/10 with slope, 4/10 without", basis: "cp1" });
    await refused(ctx.agent(`${url}/note`, { kind: "finding", title: "A finding with a bad basis", measured: "Edges 9/10 with slope", basis: "cp99" }, 400), /cp99 does not exist/);
    const book = await (await fetch(`${ctx.base}${url}/notebook`)).text();
    for (const words of ["Only temperate valleys", "Slope follows USGS", "Slope alone does not make a valley", "USGS valley profiles", "Looks real"]) assert.match(book, new RegExp(words));
    await ctx.lead(`${url}/lab-close`, { summary: "Valleys done; rivers next lab" });
    assert.equal(run.status, "done");
    assert.equal((await ctx.agent(`${url}/next`, { threadId: "researcher-1" })).state, "done");
  });
});
