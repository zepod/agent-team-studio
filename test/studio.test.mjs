import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StudioEngine } from "../src/engine.mjs";
import { loadTemplates } from "../src/templates.mjs";
import { createServer, loadWorkspaceConfig } from "../src/server.mjs";
import { runDeterministicGate } from "../src/harness.mjs";

function setup(t) {
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-"));
  t.after(() => fs.rmSync(runsDir, { recursive: true, force: true }));
  const options = {
    runsDir,
    templates: loadTemplates("templates"),
    config: loadWorkspaceConfig("config/workspace.json"),
    env: { STUDIO_AUTO_SUMMARY: "0" },
  };
  return { engine: new StudioEngine(options), options };
}

for (const templateId of [
  "focused-team",
  "game-dev",
  "research-simulation",
  "software-engineering",
])
  test(templateId + " demo and complete preview", async (t) => {
    const { engine: e } = setup(t);
    const demo = e.createDemoRun(templateId);
    assert.equal(demo.templateId, templateId);
    assert.ok(demo.backlog.length >= 3);
    const r = e.createRun({ templateId, options: { fastDryRun: true } });
    await e.advance(r.id);
    assert.equal(r.currentNode, "gate_design");
    assert.ok(r.traceability.length);
    await e.resolveHumanGate(r.id, { action: "approve" });
    assert.equal(r.currentNode, "gate_review", r.nodes[r.currentNode]?.error);
    assert.ok(r.backlog[0].acceptanceCriteria.length);
    assert.equal(r.healthAudits.length, 0);
    await e.resolveHumanGate(r.id, { action: "accept" });
    assert.equal(r.status, "completed");
  });

test("director short reports persist, deduplicate, and replace summary/history", async (t) => {
  const { engine: e, options } = setup(t),
    r = e.createDemoRun();
  assert.ok(r.directorReports.length >= 1);

  const first = e.addDirectorReport(r.id, {
    author: "director",
    model: "gpt-6.3-astra",
    text: "Verified outbreak containment on seed 22. Next: shelter and grazing pass.",
  });
  assert.equal(first.report.headline, "Verified outbreak containment on seed 22.");

  const dup = e.addDirectorReport(r.id, {
    author: "director",
    model: "gpt-6.3-astra",
    text: "Verified outbreak containment on seed 22. Next: shelter and grazing pass.",
  });
  assert.equal(dup.deduplicated, true);

  const saved = new StudioEngine(options).getRun(r.id);
  assert.equal(saved.directorReports[0].headline, "Verified outbreak containment on seed 22.");
  assert.equal(e.summarizeRun(saved).latestReport.text, first.report.text);
  assert.equal(saved.teamSummary, undefined);
  assert.equal(saved.statusHistory, undefined);
});

test("syncDirectorReports pulls main thread conversation without duplicates", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-director-sync",
    title: "Director thread sync",
    goal: "Keep rightbar synced with main thread",
    context: { controlThreadId: "thread-main-1" },
  });

  const fetchMessages = async (threadId) => {
    assert.equal(threadId, "thread-main-1");
    return {
      threadId,
      link: "[Main](t3-thread://v2/env/thread-main-1)",
      model: "gpt-6.3-astra",
      messages: [
        {
          position: 5,
          author: "director",
          model: "gpt-6.3-astra",
          text: "Packaged build ready. Two checks passed; one risk remains open.",
          at: "2026-12-23T02:10:00.000Z",
        },
        {
          position: 3,
          author: "user",
          model: "You",
          text: "Keep the meadow open without quotas.",
          at: "2026-12-23T02:05:00.000Z",
        },
      ],
    };
  };

  const first = await e.syncDirectorReports(r.id, { fetchMessages });
  assert.equal(first.synced, 2);
  assert.equal(r.directorReports.length, 2);
  assert.equal(r.directorReports[0].position, 5);
  assert.equal(r.directorReports[1].author, "user");
  assert.equal(r.context.controlThreadLink, "[Main](t3-thread://v2/env/thread-main-1)");

  const second = await e.syncDirectorReports(r.id, { fetchMessages });
  assert.equal(second.synced, 0);
  assert.equal(r.directorReports.length, 2);
});

test("pause retains checks, risk progress and checkpoint", async (t) => {
  const { engine: e } = setup(t),
    r = e.createDemoRun();
  const b = r.backlog[0],
    x = r.risks[0];
  e.updateTaskCriterion(r.id, {
    taskId: b.id,
    criterionId: b.acceptanceCriteria[1].id,
    status: "passed",
  });
  e.upsertRisk(r.id, { ...x, status: "resolved", resolutionNote: "Tested" });
  await e.pauseTeam(r.id);
  assert.ok(r.paused && r.history.length >= 2);
  await e.resumeTeam(r.id);
  assert.equal(b.acceptanceCriteria[1].status, "passed");
  assert.equal(r.risks[0].history.at(-1).status, "resolved");
});

test("reject unsafe import names and unverified live candidates", async (t) => {
  const { engine: e } = setup(t);
  assert.throws(() => e.importLiveRun({ id: "../bad" }));
  assert.throws(() => e.createRun({ mode: "live" }), /verifyCommand/);
  await assert.rejects(
    runDeterministicGate({
      run: { id: "live", mode: "live" },
      generatorResults: [{ output: {} }],
      workspaceLock: e.workspaceLock,
      config: {},
    }),
    /verifyCommand/,
  );
  assert.equal(e.workspaceLock.status().locked, false);
});

test("HTTP accepts local JSON and rejects cross-origin changes", async (t) => {
  const { options } = setup(t);
  const { server, engine } = createServer({
    runsDir: options.runsDir,
    configPath: "config/workspace.json",
  });
  engine.env = { STUDIO_AUTO_SUMMARY: "0" };
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

  const url = "http://127.0.0.1:" + server.address().port + "/api/runs/demo";
  const req = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  };
  assert.equal(
    (
      await fetch(url, {
        ...req,
        headers: { ...req.headers, origin: "https://example.org" },
      })
    ).status,
    403,
  );
  assert.equal((await fetch(url, req)).status, 201);
  const created = await (await fetch(url, req)).json();
  const delUrl =
    "http://127.0.0.1:" +
    server.address().port +
    "/api/runs/" +
    created.run.id;
  assert.equal(
    (
      await fetch(delUrl, {
        method: "DELETE",
        headers: { origin: "https://example.org" },
      })
    ).status,
    403,
  );
  assert.equal((await fetch(delUrl, { method: "DELETE" })).status, 200);
  assert.equal(engine.getRun(created.run.id), null);
  await new Promise((resolve) => server.close(resolve));
});

test("running or resuming a live team reconciles paused members and dispatches full roster", async (t) => {
  const { engine: e } = setup(t);
  const posted = [];
  e.env = { STUDIO_AUTO_SUMMARY: "0", STUDIO_WEBHOOK_URL: "http://127.0.0.1:9/hook" };
  e.postToStudioWebhook = async (payload) => {
    posted.push(payload);
    return true;
  };

  const r = e.importLiveRun({
    id: "live-team-sync",
    title: "Integrated milestone",
    goal: "Deliver verified milestone with active reviewer and criteria",
    status: "running",
    paused: false,
    boundScheduleIds: ["sched-reviewer"],
    context: { controlThreadId: "thread-director" },
    teamMembers: [
      {
        id: "reviewer",
        role: "reviewer",
        label: "Strategic Reviewer",
        threadId: "thread-reviewer",
        scheduleIds: ["sched-reviewer"],
        status: "paused",
      },
      {
        id: "worker",
        role: "worker",
        label: "Implementer",
        threadId: "thread-worker",
        status: "active",
      },
      {
        id: "old-worker",
        role: "worker",
        label: "Retired Worker",
        threadId: "thread-retired",
        status: "retired",
      },
    ],
    backlog: [
      { id: "t1", title: "Sharp task", bucket: "active", acceptanceCriteria: ["Pass check"] },
      { id: "t2", title: "Missing criteria task", bucket: "next", acceptanceCriteria: [] },
    ],
  });

  // Allow microtask webhook dispatch from importLiveRun to flush
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(
    r.teamMembers.find((m) => m.id === "reviewer").status,
    "active",
  );
  assert.equal(
    r.teamMembers.find((m) => m.id === "old-worker").status,
    "retired",
  );
  assert.equal(posted.length, 1);
  assert.equal(posted[0].action, "resume_team");
  assert.deepEqual(
    posted[0].threadIds.sort(),
    ["thread-director", "thread-reviewer", "thread-worker"],
  );
  assert.deepEqual(posted[0].scheduleIds, ["sched-reviewer"]);

  const summary = e.summarizeRun(r);
  assert.equal(summary.activeMembersCount, 3);
  assert.equal(summary.pausedMembersCount, 0);
  assert.equal(summary.tasksWithoutCriteriaCount, 1);

  await e.pauseTeam(r.id, { reason: "Pause all" });
  assert.equal(r.teamMembers.find((m) => m.id === "reviewer").status, "paused");
  assert.equal(posted.at(-1).action, "pause_team");
  assert.ok(posted.at(-1).threadIds.includes("thread-reviewer"));

  await e.resumeTeam(r.id, { resumeNote: "Resume all" });
  assert.equal(r.teamMembers.find((m) => m.id === "reviewer").status, "active");
  assert.equal(posted.at(-1).action, "resume_team");
  assert.ok(posted.at(-1).threadIds.includes("thread-reviewer"));
  assert.ok(posted.at(-1).scheduleIds.includes("sched-reviewer"));
});

test("validateTeamAlignment and reconcileTeam enforce team definition including T3 threads", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-definition-check",
    title: "Aligned team",
    goal: "Ensure team works as defined",
    status: "running",
    paused: false,
    boundScheduleIds: ["sched-legacy-poll"],
    teamDefinition: {
      coordinationMode: "event-driven",
      singleWriter: true,
      allowPollingSchedules: false,
      requireTaskCriteria: true,
      requireMemberThreads: true,
      requiredRoles: ["director", "worker", "auditor"],
    },
    teamMembers: [
      { id: "director", role: "director", label: "Director", threadId: "t-dir", status: "active" },
      { id: "worker-1", role: "worker", label: "Worker 1", threadId: "t-w1", status: "active" },
      { id: "worker-2", role: "worker", label: "Worker 2", threadId: "t-w2", status: "active" },
      { id: "auditor", role: "auditor", label: "Auditor", threadId: null, status: "active" },
    ],
    backlog: [{ id: "t1", title: "Task 1", bucket: "active", acceptanceCriteria: ["Measurable check"] }],
  });

  const before = e.validateTeamAlignment(r);
  assert.equal(before.aligned, false);
  const codes = before.issues.map((i) => i.code);
  assert.ok(codes.includes("duplicate_writer"));
  assert.ok(codes.includes("missing_member_thread"));
  assert.ok(codes.includes("unexpected_polling_schedule"));

  const reconciled = await e.reconcileTeam(r.id, {
    pruneDisallowedSchedules: true,
    teamMembers: [
      { id: "director", role: "director", label: "Director", threadId: "t-dir", status: "active" },
      { id: "worker-1", role: "worker", label: "Worker 1", threadId: "t-w1", status: "active" },
      { id: "worker-2", role: "worker", label: "Worker 2", threadId: "t-w2", status: "retired" },
      { id: "auditor", role: "auditor", label: "Auditor", threadId: "t-aud", status: "active" },
    ],
  });

  assert.deepEqual(reconciled.prunedSchedules, ["sched-legacy-poll"]);
  assert.equal(reconciled.alignment.aligned, true);
  assert.equal(reconciled.alignment.issueCount, 0);
});

test("criteria tiers, director desync, and source-doc drift are detected and cleared cleanly", async (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-repo-"));
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-runs-"));
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(runsDir, { recursive: true, force: true });
  });

  const designDir = path.join(repoDir, "Design");
  fs.mkdirSync(designDir, { recursive: true });
  const docPath = path.join(designDir, "LivingWoodland.md");
  fs.writeFileSync(docPath, "# Initial criteria\n- Broad outcome\n", "utf8");

  const config = {
    ...loadWorkspaceConfig("config/workspace.json"),
    repoPath: repoDir,
  };
  const e = new StudioEngine({
    runsDir,
    templates: loadTemplates("templates"),
    config,
    env: { STUDIO_AUTO_SUMMARY: "0" },
  });

  const r = e.importLiveRun({
    id: "live-criteria-sync",
    title: "Criteria sync test",
    goal: "Old goal",
    status: "running",
    paused: false,
    teamMembers: [
      { id: "director", role: "director", label: "Director", threadId: "t-dir", status: "active" },
      { id: "worker", role: "worker", label: "Lead Builder", threadId: "t-w", status: "active" },
      { id: "critic", role: "consolidator", label: "Independent Critic", threadId: "t-cr", status: "active" },
    ],
    traceability: [
      { title: "Task-level check only", rule: "Count constants", check: "Diff check", status: "open" },
    ],
    backlog: [
      { id: "t1", title: "Active task", bucket: "active", phase: "core", acceptanceCriteria: ["Pass"] },
    ],
  });

  // 1. Milestone-only criteria should trigger missing_goal_criteria
  const initialAlign = e.validateTeamAlignment(r);
  assert.ok(
    initialAlign.issues.some((i) => i.code === "missing_goal_criteria"),
    "Expected missing_goal_criteria when only milestone checks exist",
  );

  // 2. Updating criteria as user bumps version, syncs contract & sourceDoc hash, and flags criteria_director_desync
  const upd = await e.updateCriteria(r.id, {
    goal: "Believable living woodland with intuitive rules",
    sourceDocs: ["Design/LivingWoodland.md"],
    criteria: [
      {
        tier: "goal",
        title: "Fluctuating homeostasis below ideal",
        rule: "Untouched forest settles below ideal without breaking down.",
        check: "Verified across 10-20 standard seeds.",
        status: "open",
      },
    ],
    updatedBy: "user",
  });

  assert.equal(r.goal, "Believable living woodland with intuitive rules");
  assert.equal(r.context.contract.goal, r.goal);
  assert.equal(r.context.contract.goalCriteria.length, 1);
  assert.equal(upd.criteriaSync.goalCriteriaCount, 1);
  assert.equal(upd.criteriaSync.milestoneCriteriaCount, 1);
  assert.equal(upd.criteriaSync.pendingDirectorSync, true);
  assert.ok(
    upd.alignment.issues.some((i) => i.code === "criteria_director_desync"),
  );
  assert.ok(
    !upd.alignment.issues.some((i) => i.code === "missing_goal_criteria"),
  );

  // 3. Director acknowledges criteria -> desync clears
  const ack = e.acknowledgeCriteria(r.id, {
    version: upd.criteriaSync.version,
    actor: "director",
    note: "Aligned with updated goal criteria",
  });
  assert.equal(ack.criteriaSync.pendingDirectorSync, false);
  assert.equal(ack.alignment.aligned, true);

  // 4. Editing the linked Design doc on disk triggers criteria_source_doc_drift
  fs.writeFileSync(docPath, "# Updated criteria\n- Changed range\n", "utf8");
  const drifted = e.validateTeamAlignment(r);
  assert.ok(
    drifted.issues.some((i) => i.code === "criteria_source_doc_drift"),
    "Expected criteria_source_doc_drift after editing linked doc",
  );

  // 5. Re-syncing doc hashes clears the drift
  const resynced = e.acknowledgeCriteria(r.id, {
    actor: "director",
    refreshSourceDocs: true,
  });
  assert.equal(resynced.criteriaSync.driftedDocs.length, 0);
  assert.equal(resynced.alignment.aligned, true);
});

test("default teamDefinition is event-driven Focused Team (zero polling, WIP=1, Critic required)", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-default-focused",
    title: "Focused event-driven default",
    goal: "Zero polling, clear Lead Builder + Independent Critic checkpoints",
    status: "running",
    paused: false,
    boundScheduleIds: ["sched-legacy-5m"],
    teamMembers: [
      { id: "director", role: "director", label: "Lead", threadId: "t-dir", status: "active" },
      { id: "worker", role: "worker", label: "Lead Builder", threadId: "t-w", status: "active" },
    ],
    backlog: [
      { id: "t1", title: "Active core task", bucket: "active", phase: "core", acceptanceCriteria: ["Pass check"] },
    ],
  });

  assert.equal(r.teamDefinition.coordinationMode, "event-driven");
  assert.equal(r.teamDefinition.leadershipCheckInMinutes, 0);
  assert.equal(r.teamDefinition.requireLeadershipSchedule, false);
  assert.equal(r.teamDefinition.allowPollingSchedules, false);
  assert.equal(r.teamDefinition.maxActiveTasks, 1);
  assert.equal(r.teamDefinition.maxPatchesWithoutCoreProgress, 2);

  const before = e.validateTeamAlignment(r);
  assert.equal(before.aligned, false);
  assert.ok(before.issues.some((i) => i.code === "unexpected_polling_schedule"));
  assert.ok(before.issues.some((i) => i.code === "missing_required_role" && i.role === "consolidator"));

  const reconciled = await e.reconcileTeam(r.id, {
    pruneDisallowedSchedules: true,
    teamMembers: [
      { id: "director", role: "director", label: "Lead", threadId: "t-dir", status: "active" },
      { id: "worker", role: "worker", label: "Lead Builder", threadId: "t-w", status: "active" },
      { id: "critic", role: "consolidator", label: "Independent Critic", threadId: "t-cr", status: "active" },
    ],
  });

  assert.deepEqual(reconciled.prunedSchedules, ["sched-legacy-5m"]);
  assert.equal(reconciled.alignment.aligned, true);
});

test("settling a goal preserves it for analysis/reopening and steer reports increment interventions", async (t) => {
  const { engine: e, options } = setup(t);
  const r = e.createDemoRun();
  const beforeSteers = r.interventions.length;

  e.addDirectorReport(r.id, {
    author: "director",
    kind: "steer",
    model: "gemini-4-neon",
    text: "Caught mis-aimed cut hitting pine 5746 instead of 3085; rerun with Follow aiming.",
  });
  assert.equal(r.interventions.length, beforeSteers + 1);
  assert.equal(e.summarizeRun(r).interventionsCount, beforeSteers + 1);

  const settled = e.settleRun(r.id, { settled: true });
  assert.equal(settled.settled, true);
  assert.ok(settled.settledAt);
  assert.ok(e.getRun(r.id), "Settled goal must remain accessible on disk and in memory");
  assert.equal(e.summarizeRun(r).settled, true);

  const reloaded = new StudioEngine(options).getRun(r.id);
  assert.equal(reloaded.settled, true);

  const reopened = e.settleRun(r.id, { settled: false });
  assert.equal(reopened.settled, false);
  assert.equal(reopened.settledAt, null);
});

test("sleepWhenDone waits while team work is active and triggers once after idle confirmation", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-sleep-guard",
    title: "Active work",
    goal: "Finish before sleep",
    status: "running",
    paused: false,
  });

  let sleepCalls = 0;
  let externalBusy = "1 T3 thread still active";
  const opts = {
    checkExternalBusy: async () => externalBusy,
    triggerSleep: async () => {
      sleepCalls += 1;
    },
  };

  e.setSleepWhenDone({ armed: true, intervalMs: 60_000, ...opts });
  await e.checkSleepWhenDone(opts);
  assert.equal(sleepCalls, 0);
  assert.match(e.getSleepWhenDone().busyReason, /Studio run/);

  e.settleRun(r.id, { settled: true });
  await e.checkSleepWhenDone(opts);
  assert.equal(sleepCalls, 0);
  assert.equal(e.getSleepWhenDone().busyReason, "1 T3 thread still active");

  externalBusy = null;
  await e.checkSleepWhenDone(opts);
  assert.equal(sleepCalls, 0, "Should require 2 consecutive quiet checks before sleeping");
  await e.checkSleepWhenDone(opts);
  assert.equal(sleepCalls, 1);
  assert.equal(e.getSleepWhenDone().armed, false);
  assert.equal(e.getSleepWhenDone().status, "triggered");
});

test("criteria riskReason and linkedRiskIds persist via linkDesignThread and updateCriteria", async (t) => {
  const { engine: e, options } = setup(t);
  const r = e.createDemoRun();
  e.linkDesignThread(r.id, {
    tier: "goal",
    title: "Belt survival under ±25%",
    rule: "Planted belts should protect leeward trees.",
    check: "All ±25% perturbations pass.",
    status: "risk",
    riskReason: "Belt survival failed in 94 of 98 ±25% perturbations.",
    linkedRiskIds: [r.risks[0].id],
  });
  const saved = new StudioEngine(options).getRun(r.id);
  const c = saved.traceability.find((x) => x.title === "Belt survival under ±25%");
  assert.equal(c.status, "risk");
  assert.equal(c.riskReason, "Belt survival failed in 94 of 98 ±25% perturbations.");
  assert.deepEqual(c.linkedRiskIds, [r.risks[0].id]);
});

test("spawnRiskSession creates and persists dedicated solving session for risks and criteria", async (t) => {
  const { engine: e, options } = setup(t);
  const r = e.createDemoRun();
  const risk = r.risks[0];

  const first = await e.spawnRiskSession(r.id, { riskId: risk.id });
  assert.equal(first.existing, false);
  assert.ok(first.thread.threadId);
  assert.match(first.thread.topic, /Solve risk/);

  const saved = new StudioEngine(options).getRun(r.id);
  assert.equal(saved.risks[0].solvingThread.threadId, first.thread.threadId);

  // If a link is present, repeat call reuses the existing session without spawning a duplicate
  r.risks[0].solvingThread.link = "[Solve](t3-thread://v2/env/t-solve-1)";
  const second = await e.spawnRiskSession(r.id, { riskId: risk.id });
  assert.equal(second.existing, true);
  assert.equal(second.thread.link, "[Solve](t3-thread://v2/env/t-solve-1)");
});

test("getUserActionState surfaces clear user-expected status when team stops for human input", async (t) => {
  const { engine: e } = setup(t);
  const r = e.createDemoRun();
  assert.equal(e.getUserActionState(r).required, false);

  // 1. Waiting at human review gate
  await e.freezeForReview(r.id, { reason: "Ready for Albert playtest." });
  const gateState = e.getUserActionState(r);
  assert.equal(gateState.required, true);
  assert.equal(gateState.kind, "gate_review");
  assert.match(gateState.headline, /Team stopped/i);
  assert.equal(gateState.ctaTarget, "gate");

  // 2. Paused with an at-risk criterion needing user decision
  r.status = "paused";
  r.paused = true;
  r.stopReason = null;
  r.pausedReason = "Waiting for user decision on windbreak shade.";
  e.linkDesignThread(r.id, {
    tier: "goal",
    title: "Windbreak protection",
    rule: "Belt helps leeward trees.",
    check: "Survival improves.",
    status: "risk",
    riskReason: "Belt shade outweighs shelter; needs design decision.",
  });
  const riskState = e.getUserActionState(r);
  assert.equal(riskState.required, true);
  assert.equal(riskState.kind, "risk_decision");
  assert.match(riskState.detail, /Belt shade outweighs shelter/);
});

test("remote hosts require STUDIO_ACCESS_TOKEN and accept magic link or bearer auth", async (t) => {
  const { options } = setup(t);
  const { server } = createServer({
    runsDir: options.runsDir,
    configPath: "config/workspace.json",
    accessToken: "super-secret-phone-token",
    allowedHosts: ["*.trycloudflare.com"],
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  const remoteHost = "demo-studio.trycloudflare.com";

  const req = (reqPath, headers = {}) =>
    new Promise((resolve, reject) => {
      const r = http.request(
        { hostname: "127.0.0.1", port, path: reqPath, method: "GET", headers },
        (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (c) => (body += c));
          res.on("end", () =>
            resolve({ status: res.statusCode, headers: res.headers, body }),
          );
        },
      );
      r.on("error", reject);
      r.end();
    });

  // 1. Unauthenticated API call on allowed remote host returns 401
  const unauthApi = await req("/api/runs", { host: remoteHost });
  assert.equal(unauthApi.status, 401);

  // 2. Unauthenticated HTML request returns 401 login page
  const unauthHtml = await req("/", { host: remoteHost });
  assert.equal(unauthHtml.status, 401);
  assert.match(unauthHtml.body, /Sign in/);

  // 3. Disallowed remote host returns 403
  const badHost = await req("/api/runs", { host: "evil.example.org" });
  assert.equal(badHost.status, 403);

  // 4. Magic link sets HttpOnly session cookie and redirects to /
  const magic = await req("/?token=super-secret-phone-token", {
    host: remoteHost,
  });
  assert.equal(magic.status, 302);
  const cookie = magic.headers["set-cookie"]?.[0];
  assert.ok(cookie && cookie.includes("studio_session="));

  // 5. Session cookie unlocks API on remote host
  const authedApi = await req("/api/runs", {
    host: remoteHost,
    cookie: cookie.split(";")[0],
  });
  assert.equal(authedApi.status, 200);

  // 6. Bearer token also unlocks API on remote host
  const bearerApi = await req("/api/runs", {
    host: remoteHost,
    authorization: "Bearer super-secret-phone-token",
  });
  assert.equal(bearerApi.status, 200);

  await new Promise((resolve) => server.close(resolve));
});

test("orchestration guards enforce rubric separation, deduplication, falsifiers, and phase gating", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-orchestration-guards",
    title: "Orchestration guardrails",
    goal: "Prove autonomous genesis and canopy turnover before UI polish",
    status: "running",
    paused: false,
    boundScheduleIds: ["sched-coach-5m"],
    teamMembers: [
      { id: "director", role: "director", label: "Director", threadId: "t-dir", scheduleIds: ["sched-coach-5m"], status: "active" },
      { id: "worker", role: "worker", label: "Worker", threadId: "t-w", status: "active" },
    ],
    traceability: [
      {
        id: "g1",
        tier: "goal",
        phase: "core",
        title: "Reliable genesis across seeds",
        rule: "Forest colonizes and thickens over time",
        check: "",
        falsifier: "",
        status: "testing",
      },
      {
        id: "g1-dup",
        tier: "goal",
        phase: "core",
        title: "Reliable genesis across seeds",
        rule: "Duplicate row",
        check: "",
        status: "testing",
      },
    ],
    backlog: [
      {
        id: "t-ui",
        title: "Polish sapling move rings",
        bucket: "active",
        phase: "interface",
        acceptanceCriteria: ["Ring renders cleanly"],
      },
    ],
  });

  // 1. validateTeamAlignment catches duplicates, missing falsifier/check, and premature interface work
  const align1 = e.validateTeamAlignment(r);
  assert.ok(align1.issues.some((i) => i.code === "duplicate_criteria"));
  assert.ok(align1.issues.some((i) => i.code === "goal_criteria_missing_falsifier"));
  assert.ok(align1.issues.some((i) => i.code === "premature_interface_work"));

  // 2. Worker cannot author or modify Studio criteria when separateRubricAuthorship is enabled
  await assert.rejects(
    () =>
      e.updateCriteria(r.id, {
        criteria: [{ tier: "goal", title: "Easy proxy", check: "1 tree alive", status: "proven" }],
        updatedBy: "worker",
      }),
    /Rubric authorship separation/i,
  );

  // 3. linkDesignThread with a different threadId merges by (tier, title) instead of duplicating
  e.linkDesignThread(r.id, {
    threadId: "think-genesis-1",
    tier: "goal",
    phase: "core",
    title: "Reliable genesis across seeds",
    rule: "Sparse founders colonize and turn over canopy across 200 years",
    check: "Track Year 1->20->80->200->260 trajectory across 10 seeds",
    falsifier: "Year-1 mass dump or zero canopy turnover (newgaps=0)",
    status: "testing",
    updatedBy: "director",
    acknowledgeByDirector: true,
  });
  assert.equal(r.traceability.length, 1);
  assert.equal(
    r.traceability[0].falsifier,
    "Year-1 mass dump or zero canopy turnover (newgaps=0)",
  );

  // 4. Moving the active task to core phase clears premature_interface_work, duplicates, and missing falsifier
  e.updateBacklogItem(r.id, {
    id: "t-ui",
    title: "Fix genesis colonization and canopy turnover",
    bucket: "active",
    phase: "core",
    acceptanceCriteria: ["newgaps > 0 and multi-age canopy"],
  });
  const align2 = e.validateTeamAlignment(r);
  assert.ok(!align2.issues.some((i) => i.code === "duplicate_criteria"));
  assert.ok(!align2.issues.some((i) => i.code === "goal_criteria_missing_falsifier"));
  assert.ok(!align2.issues.some((i) => i.code === "premature_interface_work"));
});

test("hard stage gates, WIP=1 limit, and proof-evidence locks prevent premature polish and unverified stamps", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-stage-hard-gates",
    title: "Stage-gated forest prototype",
    goal: "Prove a real multi-layered forest emerges before UI polish",
    templateId: "focused-team",
    status: "running",
    paused: false,
    traceability: [
      {
        id: "g-core",
        tier: "goal",
        phase: "core",
        title: "Real multi-layered canopy emerges",
        rule: "Trees grow above 18 m with pyramid edges and living turnover",
        check: "Overhead captures at Year 80, 200, 400",
        falsifier: "90%+ trees stunted below 8 m or spiderweb dirt roads",
        status: "testing",
      },
      {
        id: "g-rel",
        tier: "goal",
        phase: "reliability",
        title: "Holds across 10 unseen seeds",
        rule: "Core structure holds across ordinary seeds and ±25% shifts",
        check: "10-seed sweep with trajectory checks",
        falsifier: "Collapses to scrub or monoculture on ≥3/10 seeds",
        status: "open",
      },
    ],
    backlog: [
      {
        id: "t-core-1",
        title: "Build minimal first-principles forest core",
        bucket: "active",
        phase: "core",
        acceptanceCriteria: ["Overhead Year 80/200/400 renders real stands"],
      },
    ],
  });

  // 1. Stage 2/3 tasks are hard-blocked from activating while Stage 1 Core is unproven
  assert.throws(
    () =>
      e.updateBacklogItem(r.id, {
        title: "Polish two-click sapling transplant UI",
        bucket: "active",
        phase: "polish",
      }),
    /Stage gate blocked/i,
  );
  assert.throws(
    () =>
      e.updateBacklogItem(r.id, {
        title: "Run 10-seed perturbation sweep",
        bucket: "active",
        phase: "reliability",
      }),
    /Stage gate blocked/i,
  );

  // 2. WIP = 1 blocks activating a second concurrent Stage 1 task
  assert.throws(
    () =>
      e.updateBacklogItem(r.id, {
        title: "Second simultaneous core experiment",
        bucket: "active",
        phase: "core",
      }),
    /WIP focus limit/i,
  );

  // 3. Builder/Worker cannot modify criteria via linkDesignThread either
  assert.throws(
    () =>
      e.linkDesignThread(r.id, {
        tier: "goal",
        phase: "core",
        title: "Real multi-layered canopy emerges",
        rule: "Weakened rule",
        check: "1 tree alive",
        status: "proven",
        updatedBy: "builder",
      }),
    /Rubric authorship separation/i,
  );

  // 4. Cannot mark a goal criterion proven without concrete observed evidence
  await assert.rejects(
    () =>
      e.updateCriteria(r.id, {
        criteria: [
          {
            id: "g-core",
            tier: "goal",
            phase: "core",
            title: "Real multi-layered canopy emerges",
            status: "proven",
          },
        ],
        updatedBy: "critic",
      }),
    /Proof gate blocked/i,
  );

  // 5. Proving Stage 1 Core with concrete evidence unlocks Stage 2 Reliability
  await e.updateCriteria(r.id, {
    criteria: [
      {
        id: "g-core",
        tier: "goal",
        phase: "core",
        title: "Real multi-layered canopy emerges",
        status: "proven",
        evidence: "Overhead Year 80->200->400 shows 38% canopy >18 m, pyramid edges, 48% open meadow.",
        artifacts: [{ path: "captures/y400.png", label: "Year 400 Overhead", kind: "image" }],
      },
    ],
    updatedBy: "critic",
    acknowledgeByDirector: true,
  });

  const prog = e.getStageProgress(r);
  assert.equal(prog.currentStage, "reliability");
  assert.equal(prog.stages.find((s) => s.id === "reliability").unlocked, true);
  assert.equal(prog.stages.find((s) => s.id === "polish").unlocked, false);

  // Move Stage 1 task to done, then activating Stage 2 succeeds!
  e.updateBacklogItem(r.id, { id: "t-core-1", title: "Build minimal first-principles forest core", bucket: "done" });
  e.updateBacklogItem(r.id, {
    title: "Run 10-seed perturbation sweep",
    bucket: "active",
    phase: "reliability",
    acceptanceCriteria: ["8/10 unseen seeds keep real canopy & open meadows"],
  });
  assert.equal(r.backlog.filter((b) => b.bucket === "active").length, 1);
  assert.equal(r.backlog.find((b) => b.bucket === "active").phase, "reliability");
});

test("Anti-Goodhart Critic gate downgrades fake PASS and Pivot Circuit Breaker stops patching", async (t) => {
  const { engine: e } = setup(t);
  const r = e.importLiveRun({
    id: "live-critic-pivot",
    title: "Critic & Pivot guardrails",
    goal: "Never pass uninspected proxy metrics or patch a rotten foundation forever",
    templateId: "focused-team",
    status: "running",
    paused: false,
    traceability: [
      {
        id: "g1",
        tier: "goal",
        phase: "core",
        title: "Believable living forest",
        rule: "Multi-layered woodland emerges",
        check: "Overhead captures + trajectory",
        falsifier: "Stunted scrub under 8 m",
        status: "testing",
      },
    ],
    backlog: [
      { id: "t1", title: "Patch old woodland constants", bucket: "active", phase: "core", acceptanceCriteria: ["Check"] },
      { id: "t2", title: "Follow-up tweak", bucket: "next", phase: "core", acceptanceCriteria: ["Check"] },
    ],
  });

  // 1. Critic tries to PASS without inspecting whole artifact -> auto-downgraded to REVISE, patch count = 1
  const v1 = await e.recordCriticVerdict(r.id, {
    verdict: "PASS",
    wholeArtifactInspected: false,
    trajectoryVerified: true,
    proxyGamingDetected: false,
    foundationViable: true,
    findings: ["Summary bench score was 10/10"],
  });
  assert.equal(v1.review.verdict, "REVISE");
  assert.equal(v1.review.downgraded, true);
  assert.equal(v1.pivotTriggered, false);
  assert.equal(v1.patchesWithoutCoreProgress, 1);

  // 2. Second non-progress cycle hits maxPatchesWithoutCoreProgress (2) -> auto-pauses with pivot_required!
  const v2 = await e.recordCriticVerdict(r.id, {
    verdict: "REVISE",
    wholeArtifactInspected: true,
    trajectoryVerified: true,
    proxyGamingDetected: false,
    foundationViable: true,
    findings: ["Overhead capture still shows 94% trees under 8 m"],
    targetedFix: "Consider rethinking grazer & wind model from scratch",
  });
  assert.equal(v2.pivotTriggered, true);
  assert.equal(r.paused, true);
  assert.equal(r.stopReason.kind, "pivot_required");
  assert.equal(e.getUserActionState(r).kind, "pivot_required");

  // 3. Human triggers clean Foundation Pivot -> archives old tasks, resets counter, opens Stage 1 Core task
  const piv = await e.pivotApproach(r.id, {
    lessonsLearned: "491-constant legacy model locked into scrub",
    freshHypothesis: "Minimal 5-rule energy/light/wind/grazer forest core",
    resetTaskTitle: "Prototype clean 5-rule forest core on 1 favorable valley",
    resume: true,
  });
  assert.equal(piv.pivot.archivedTasks.length, 2);
  assert.equal(r.counters.patchesWithoutCoreProgress, 0);
  assert.equal(r.paused, false);
  assert.equal(r.backlog.filter((b) => b.bucket === "active").length, 1);
  assert.match(r.backlog.find((b) => b.bucket === "active").title, /Prototype clean 5-rule/);

  // 4. generateTeamBrief produces stage-locked Builder & Critic briefs with falsifier & zero-polling rules
  const brief = e.generateTeamBrief(r.id);
  assert.equal(brief.currentStage, "core");
  assert.match(brief.builderBrief, /Stunted scrub under 8 m/);
  assert.match(brief.builderBrief, /ZERO polling/i);
  assert.match(brief.criticBrief, /studio_critic_verdict/);
  assert.match(brief.criticBrief, /PIVOT_RESET/);
});

test("artifact viewer endpoint serves workspace artifacts and blocks path traversal", async (t) => {
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-art-repo-"));
  const runsDir = fs.mkdtempSync(path.join(os.tmpdir(), "studio-art-runs-"));
  t.after(() => {
    fs.rmSync(repoDir, { recursive: true, force: true });
    fs.rmSync(runsDir, { recursive: true, force: true });
  });
  fs.mkdirSync(path.join(repoDir, "captures"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "captures", "y400.txt"), "Year 400 canopy 42%", "utf8");
  const cfgPath = path.join(runsDir, "cfg.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({ ...loadWorkspaceConfig("config/workspace.json"), repoPath: repoDir }),
    "utf8",
  );

  const { server, engine } = createServer({ runsDir, configPath: cfgPath });
  const r = engine.createDemoRun("focused-team");
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + server.address().port;

  const okRes = await fetch(
    `${base}/api/runs/${encodeURIComponent(r.id)}/artifact?path=${encodeURIComponent("captures/y400.txt")}`,
  );
  assert.equal(okRes.status, 200);
  assert.equal(await okRes.text(), "Year 400 canopy 42%");

  const escapeRes = await fetch(
    `${base}/api/runs/${encodeURIComponent(r.id)}/artifact?path=${encodeURIComponent("../../../../Windows/System32/drivers/etc/hosts")}`,
  );
  assert.equal(escapeRes.status, 404);

  const briefRes = await fetch(`${base}/api/runs/${encodeURIComponent(r.id)}/brief`);
  assert.equal(briefRes.status, 200);
  const briefData = await briefRes.json();
  assert.equal(briefData.templateId, "focused-team");

  await new Promise((resolve) => server.close(resolve));
});
