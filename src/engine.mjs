import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import {
  DESIGN_MEMO_SCHEMA,
  MILESTONE_CONTRACT_SCHEMA,
  ARCHITECT_PLAN_SCHEMA,
  GENERATOR_SLICE_SCHEMA,
  EVALUATOR_VERDICT_SCHEMA,
  DELIVERY_RESULT_SCHEMA,
  TEAM_HEALTH_SCHEMA,
} from "./schemas.mjs";
import {
  buildDesignMemoPrompt,
  buildContractPrompt,
  buildArchitectPrompt,
  buildGeneratorPrompt,
  buildEvaluatorPrompt,
  buildDeliveryPrompt,
  buildHealthAuditorPrompt,
} from "./prompts.mjs";
import {
  runLiveNode,
  runDryNode,
  openHumanGateThread,
  fetchThreadInterventions,
  fetchDirectorThreadMessages,
  launchThinkingThread,
  notifyConsolidatorThread,
  notifyDirectorCriteriaSync,
  callOrchestratorMcp,
  getOrchestratorStatus,
} from "./orchestrator-adapter.mjs";
import {
  WorkspaceLock,
  runDeterministicGate,
  recordBranchRevert,
} from "./harness.mjs";
import { resolveTemplate } from "./templates.mjs";

export function resolveStopConditions(config, profileId) {
  const id =
    profileId && config.stopConditions?.[profileId]
      ? profileId
      : config.defaultProfile || "lean";
  const sc = config.stopConditions?.[id] || {};
  return {
    maxInterventions: Number(sc.maxInterventions || 25),
    maxRunMinutes: Number(sc.maxRunMinutes || 120),
    stopOnRedHealth: sc.stopOnRedHealth !== false,
    requireReviewBeforeNextCycle: sc.requireReviewBeforeNextCycle !== false,
  };
}

export function resolveProfile(config, profileId) {
  const id =
    profileId && config.profiles?.[profileId]
      ? profileId
      : config.defaultProfile || "lean";
  const prof = config.profiles?.[id] || {
    label: "Lean",
    maxSlices: 1,
    budgets: config.budgets,
    modelOverrides: {},
  };
  const models = {
    ...(config.orchestrator?.models || {}),
    ...(prof.modelOverrides || {}),
  };
  return {
    id,
    label: prof.label,
    description: prof.description || "",
    maxSlices: prof.maxSlices || 1,
    budgets: { ...(config.budgets || {}), ...(prof.budgets || {}) },
    stopConditions: resolveStopConditions(config, id),
    models,
  };
}

export const NODE_IDS = [
  "design",
  "contract",
  "gate_design",
  "architect",
  "loops",
  "det_gate",
  "evaluator",
  "delivery",
  "gate_review",
];

export const STAGE_ORDER = ["core", "reliability", "polish"];
export const STAGE_LABELS = {
  core: "1 · Prove the Core",
  reliability: "2 · Reliability & Edge Cases",
  polish: "3 · Interface & Delivery",
};

export function normalizeStage(phase) {
  const raw = String(phase || "")
    .trim()
    .toLowerCase();
  if (!raw) return undefined;
  if (raw === "core") return "core";
  if (raw === "reliability") return "reliability";
  if (raw === "polish" || raw === "interface" || raw === "delivery")
    return "polish";
  return undefined;
}

export function normalizeArtifacts(list, existing = []) {
  if (!Array.isArray(list)) return Array.isArray(existing) ? existing : [];
  const seen = new Set();
  const out = [];
  for (const item of list) {
    const rawPath =
      typeof item === "string"
        ? item.trim()
        : String(item?.path || "").trim();
    if (!rawPath) continue;
    const key = rawPath.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const ext = path.extname(rawPath).toLowerCase();
    const inferredKind = [
      ".png",
      ".jpg",
      ".jpeg",
      ".webp",
      ".gif",
      ".svg",
    ].includes(ext)
      ? "image"
      : [".csv", ".json", ".tsv", ".txt", ".md"].includes(ext)
        ? "data"
        : [".diff", ".patch"].includes(ext)
          ? "diff"
          : "file";
    const kind =
      typeof item === "object" &&
      ["image", "data", "trajectory", "diff", "file"].includes(item?.kind)
        ? item.kind
        : inferredKind;
    out.push({
      path: rawPath,
      label:
        (typeof item === "object" && String(item?.label || "").trim()) ||
        path.basename(rawPath),
      kind,
    });
  }
  return out;
}

function clone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function defaultNodeState() {
  return {
    status: "pending", // pending | running | waiting_human | passed | failed | revising | reverted
    startedAt: null,
    finishedAt: null,
    threads: [],
    output: null,
    error: null,
    attempts: 0,
  };
}

export class StudioEngine extends EventEmitter {
  constructor({ config, templates, runsDir, env = process.env }) {
    super();
    this.config = config;
    this.templates = templates || {};
    this.runsDir = runsDir;
    this.env = env;
    this.workspaceLock = new WorkspaceLock(runsDir);
    this.runs = new Map();
    this.activeExecutions = new Set();
    this.attachedMonitors = new Map();
    this.sleepWhenDone = {
      armed: false,
      armedAt: null,
      triggeredAt: null,
      lastCheckAt: null,
      quietStreak: 0,
      busyReason: null,
      status: "idle",
      error: null,
    };
    this.sleepTimer = null;
    this.webhookQueuePath = path.join(runsDir, ".webhook-queue.json");
    fs.mkdirSync(runsDir, { recursive: true });
    this.loadExistingRuns();
  }

  getTemplateForRun(run) {
    return resolveTemplate(
      this.templates,
      run?.templateId,
      this.config.defaultTemplate || "focused-team",
    );
  }

  // ================= WEBHOOK FIFO DISPATCH QUEUE =================
  enqueueWebhookAction(payload) {
    let queue = [];
    try {
      if (fs.existsSync(this.webhookQueuePath)) {
        queue = JSON.parse(fs.readFileSync(this.webhookQueuePath, "utf8"));
        if (!Array.isArray(queue)) queue = [];
      }
    } catch {
      queue = [];
    }
    const item = {
      id: `wh-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 5)}`,
      at: new Date().toISOString(),
      ...payload,
    };
    queue.push(item);
    if (queue.length > 20) queue = queue.slice(-20);
    fs.writeFileSync(
      this.webhookQueuePath,
      JSON.stringify(queue, null, 2),
      "utf8",
    );
    return item;
  }

  popWebhookAction() {
    let queue = [];
    try {
      if (fs.existsSync(this.webhookQueuePath)) {
        queue = JSON.parse(fs.readFileSync(this.webhookQueuePath, "utf8"));
        if (!Array.isArray(queue)) queue = [];
      }
    } catch {
      queue = [];
    }
    if (!queue.length) return null;
    const item = queue.shift();
    fs.writeFileSync(
      this.webhookQueuePath,
      JSON.stringify(queue, null, 2),
      "utf8",
    );
    return item;
  }

  async postToStudioWebhook(payload) {
    const webhookUrl =
      this.env.STUDIO_WEBHOOK_URL || process.env.STUDIO_WEBHOOK_URL;
    if (!webhookUrl) return false;
    const queued = this.enqueueWebhookAction(payload);
    const resp = await fetch(webhookUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(queued),
    });
    if (!resp.ok)
      throw new Error(
        `Studio webhook HTTP ${resp.status}: ${await resp.text()}`,
      );
    return true;
  }

  // ================= DEMO & LIVE IMPORT =================
  createDemoRun(templateId = null) {
    const tpl = resolveTemplate(
      this.templates,
      templateId,
      this.config.defaultTemplate || "focused-team",
    );
    const seed = tpl.demoSeed || {};
    const now = new Date().toISOString();
    const id = `demo-${tpl.id}-${crypto.randomUUID().slice(0, 5)}`;
    const nodes = {};
    for (const nid of NODE_IDS) nodes[nid] = defaultNodeState();
    nodes.design.status = "passed";
    nodes.contract.status = "passed";
    nodes.gate_design.status = "passed";
    nodes.architect.status = "passed";
    nodes.loops.status = "running";
    nodes.loops.startedAt = new Date(Date.now() - 18 * 60_000).toISOString();
    nodes.loops.output = [
      {
        sliceId: "slice-a",
        status: "running",
        commitSha: "HEAD",
        branch: "feature/demo",
        summary:
          seed.backlog?.[0]?.notes ||
          "Working on active roadmap slice in isolated worktree.",
        metrics: {},
        caveats: [],
      },
    ];

    const run = {
      id,
      templateId: tpl.id,
      title: seed.title || `${tpl.name} · Interactive Demo`,
      goal:
        seed.goal ||
        tpl.presets?.[0]?.goal ||
        "Explore Agent Team Studio interactively.",
      designQuestions: tpl.presets?.[0]?.designQuestions || [],
      mode: "dry-run",
      profile: this.config.defaultProfile || "lean",
      options: { dryScenario: "revise-then-pass", isDemo: true },
      status: "running",
      paused: false,
      pausedAt: null,
      pausedFromStatus: null,
      pausedReason: null,
      pausedAccumulatedMs: 0,
      stopReason: null,
      stopBudget: {
        ...resolveStopConditions(
          this.config,
          this.config.defaultProfile || "lean",
        ),
        baselineInterventions: 0,
        baselineStartedAt: new Date(Date.now() - 18 * 60_000).toISOString(),
        extendedCount: 0,
      },
      currentNode: "loops",
      activeEdge: "consolidator<->worker",
      lastTransition:
        "Interactive demo loaded — try dragging tasks, toggling checks, advancing risks, or pausing the team",
      createdAt: now,
      updatedAt: now,
      counters: {
        loopRetries: 0,
        evaluatorRuns: 0,
        evaluatorRevisions: 0,
        architectReplans: 0,
        detGateRuns: 0,
        patchesWithoutCoreProgress: 0,
      },
      context: {
        designMemos: null,
        contract: {
          milestoneTitle: seed.title || tpl.name,
          goal: seed.goal || "",
          invariants: tpl.invariants || [],
          outOfScope: [],
          preRegisteredChecks: [],
          undecidedDesignQuestions: [],
        },
        humanDesignFeedback: null,
        architectPlan: null,
        generatorResults: null,
        hardFail: null,
        evaluatorCritique: null,
        previousRejection: null,
        gateManifest: null,
        evaluatorVerdict: null,
        deliveryResult: null,
        reviewFeedback: null,
        revertedBranches: [],
        controlThreadId: null,
        controlThreadLink: null,
      },
      nodes,
      interventions: (seed.interventions || []).map((iv, idx) => ({
        ...iv,
        at: new Date(Date.now() - (20 - idx * 7) * 60_000).toISOString(),
        response: iv.response
          ? {
              ...iv.response,
              at: new Date(Date.now() - (19 - idx * 7) * 60_000).toISOString(),
            }
          : null,
      })),
      traceability: (seed.traceability || []).map((t, idx) => ({
        tier: t.tier || (idx === 0 ? "goal" : "milestone"),
        ...t,
        updatedAt: now,
      })),
      backlog: (seed.backlog || []).map((b) => ({
        ...b,
        acceptanceCriteria: this.normalizeAcceptanceCriteria(
          b.acceptanceCriteria || [],
        ),
        updatedAt: now,
      })),
      risks: (seed.risks || []).map((r) => ({
        ...r,
        history: [
          {
            at: now,
            status: r.status || "open",
            note: r.resolutionNote || `Raised (${r.source || "Demo"})`,
          },
        ],
        createdAt: now,
        updatedAt: now,
      })),
      thinkingThreads: [],
      criticReviews: [],
      pivots: [],
      unlockedStages: ["core"],
      teamDefinition: this.normalizeTeamDefinition(tpl.defaultTeamDefinition),
      healthStatus: seed.healthStatus || "unknown",
      healthAudits: (seed.healthAudits || []).map((a) => ({
        ...a,
        at: now,
        model: "Team Health Auditor",
      })),
      auditorRunning: false,
      auditorError: null,
      directorReports: [
        {
          id: "rep-demo-2",
          at: new Date(Date.now() - 4 * 60_000).toISOString(),
          author: "director",
          model: "Director",
          headline:
            seed.backlog?.[0]?.title
              ? `Working on "${seed.backlog[0].title}" — verifying acceptance checks.`
              : "Active slice underway — verifying acceptance checks.",
          text:
            seed.backlog?.[0]?.notes ||
            "Active roadmap slice is underway in an isolated worktree. Next checkpoint will report verified pass/fail checks before your review.",
          threadId: null,
          link: null,
          position: null,
        },
        {
          id: "rep-demo-1",
          at: new Date(Date.now() - 18 * 60_000).toISOString(),
          author: "director",
          model: "Director",
          headline: `Started "${seed.title || tpl.name}" with active roadmap checks.`,
          text:
            seed.goal ||
            "Milestone brief approved and assigned to the sole worker. All acceptance criteria and open risks are live on the board.",
          threadId: null,
          link: null,
          position: null,
        },
      ],
      events: [],
      history: [],
    };

    this.recordEvent(
      run,
      "demo_created",
      `Loaded interactive ${tpl.name} demo`,
    );
    this.recordCheckpoint(run, "Initial Demo State");
    this.runs.set(id, run);
    this.saveRun(run);
    return run;
  }

  importLiveRun(spec) {
    const id =
      spec.id ||
      `live-${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 6)}`;
    if (
      typeof id !== "string" ||
      !/^[a-zA-Z0-9_-]{1,100}$/.test(id) ||
      this.runs.has(id)
    )
      throw Error("Invalid or duplicate run ID");
    const templateId =
      spec.templateId || this.config.defaultTemplate || "focused-team";
    const nodes = {};
    for (const nid of NODE_IDS) {
      nodes[nid] = { ...defaultNodeState(), ...(spec.nodes?.[nid] || {}) };
    }
    const run = {
      id,
      templateId,
      title: spec.title,
      goal: spec.goal,
      designQuestions: spec.designQuestions || [],
      mode: "live",
      profile: spec.profile || this.config.defaultProfile || "lean",
      options: {
        attachedThreadId: spec.attachedThreadId || null,
        attachedNodeId: spec.attachedNodeId || null,
        boundScheduleIds: Array.isArray(spec.boundScheduleIds)
          ? spec.boundScheduleIds
          : [],
        observer: true,
        autoAdvanceOnComplete: false,
      },
      status: spec.status || "running",
      paused: Boolean(spec.paused),
      pausedAt: spec.pausedAt || null,
      pausedFromStatus: spec.pausedFromStatus || null,
      pausedReason: spec.pausedReason || null,
      pausedAccumulatedMs: Number(spec.pausedAccumulatedMs || 0),
      stopReason: spec.stopReason || null,
      stopBudget: {
        ...resolveStopConditions(
          this.config,
          spec.profile || this.config.defaultProfile || "lean",
        ),
        baselineInterventions: (spec.interventions || []).length,
        baselineStartedAt: new Date().toISOString(),
        extendedCount: 0,
        ...(spec.stopBudget || {}),
      },
      currentNode: spec.currentNode || "loops",
      activeEdge: spec.activeEdge || null,
      lastTransition:
        spec.lastTransition || "Attached to live orchestrator thread",
      createdAt: spec.createdAt || new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      counters: {
        loopRetries: 0,
        evaluatorRuns: 0,
        evaluatorRevisions: 0,
        architectReplans: 0,
        detGateRuns: 0,
        patchesWithoutCoreProgress: 0,
        ...(spec.counters || {}),
      },
      context: {
        designMemos: null,
        contract: null,
        humanDesignFeedback: null,
        architectPlan: null,
        generatorResults: null,
        hardFail: null,
        evaluatorCritique: null,
        previousRejection: null,
        gateManifest: null,
        evaluatorVerdict: null,
        deliveryResult: null,
        reviewFeedback: null,
        revertedBranches: [],
        controlThreadId: null,
        controlThreadLink: null,
        ...(spec.context || {}),
      },
      nodes,
      interventions: (spec.interventions || []).map(
        ({ position, actor, state }) => ({ position, actor, state }),
      ),
      traceability: spec.traceability || [],
      backlog: (spec.backlog || []).map((b) => ({
        ...b,
        acceptanceCriteria: this.normalizeAcceptanceCriteria(
          b.acceptanceCriteria || [],
        ),
      })),
      risks: spec.risks || [],
      teamDefinition: this.normalizeTeamDefinition(spec.teamDefinition),
      teamMembers: [],
      thinkingThreads: spec.thinkingThreads || [],
      criticReviews: Array.isArray(spec.criticReviews) ? spec.criticReviews : [],
      pivots: Array.isArray(spec.pivots) ? spec.pivots : [],
      unlockedStages: Array.isArray(spec.unlockedStages)
        ? spec.unlockedStages
        : ["core"],
      healthStatus: spec.healthStatus || "unknown",
      healthAudits: spec.healthAudits || [],
      auditorRunning: false,
      auditorError: null,
      directorReports: Array.isArray(spec.directorReports)
        ? spec.directorReports.map((rep) => this.normalizeDirectorReport(rep)).filter(Boolean)
        : [],
      events: spec.events || [],
      history: spec.history || [],
    };

    this.syncTeamMembers(run, spec.teamMembers);
    const reactivated =
      !run.paused && run.status === "running"
        ? this.reconcileTeamMembers(run, { targetStatus: "active" })
        : [];
    if (reactivated.length) {
      this.recordEvent(
        run,
        "team_members_reconciled",
        `Activated ${reactivated.length} paused team member(s) on launch: ${reactivated.map((m) => m.label || m.role).join(", ")}`,
      );
    }

    this.recordEvent(run, "live_attached", `Attached live run "${run.title}"`);
    this.recordCheckpoint(run, "Attached Live State");
    this.runs.set(id, run);
    this.saveRun(run);

    if (reactivated.length && run.mode === "live") {
      this.dispatchLiveTeamControl(run, "resume_team", {
        resumeNote: "Team launched — ensuring all team members are active.",
      }).catch((err) => {
        this.recordEvent(
          run,
          "live_resume_warn",
          `Live member reconciliation webhook warning: ${err.message}`,
        );
      });
    }

    if (
      run.options.attachedThreadId &&
      run.options.attachedNodeId &&
      !run.paused
    ) {
      this.startAttachedMonitor(
        id,
        run.options.attachedNodeId,
        run.options.attachedThreadId,
      );
    }
    return run;
  }

  normalizeTeamDefinition(def = null) {
    const raw = def && typeof def === "object" ? def : {};
    const coordinationMode =
      raw.coordinationMode === "continuous-coaching"
        ? "continuous-coaching"
        : "event-driven";
    const leadershipCheckInMinutes =
      raw.leadershipCheckInMinutes !== undefined &&
      raw.leadershipCheckInMinutes !== null
        ? Math.max(0, Number(raw.leadershipCheckInMinutes) || 0)
        : coordinationMode === "continuous-coaching"
          ? 5
          : 0;
    const requireLeadershipSchedule =
      typeof raw.requireLeadershipSchedule === "boolean"
        ? raw.requireLeadershipSchedule
        : coordinationMode === "continuous-coaching" &&
          leadershipCheckInMinutes > 0;
    const allowPollingSchedules =
      typeof raw.allowPollingSchedules === "boolean"
        ? raw.allowPollingSchedules
        : coordinationMode === "continuous-coaching" ||
          requireLeadershipSchedule;
    const requiredRoles = Array.isArray(raw.requiredRoles)
      ? [
          ...new Set(
            raw.requiredRoles.map((r) => String(r).trim()).filter(Boolean),
          ),
        ]
      : ["director", "worker", "consolidator"];
    return {
      coordinationMode,
      leadershipCheckInMinutes,
      requireLeadershipSchedule,
      singleWriter: raw.singleWriter !== false,
      allowPollingSchedules,
      maxActiveTasks:
        raw.maxActiveTasks !== undefined && raw.maxActiveTasks !== null
          ? Math.max(0, Number(raw.maxActiveTasks) || 0)
          : 1,
      maxPatchesWithoutCoreProgress:
        raw.maxPatchesWithoutCoreProgress !== undefined &&
        raw.maxPatchesWithoutCoreProgress !== null
          ? Math.max(1, Number(raw.maxPatchesWithoutCoreProgress) || 2)
          : 2,
      requireTaskCriteria: raw.requireTaskCriteria !== false,
      requireGoalCriteria: raw.requireGoalCriteria !== false,
      requireCriteriaSync: raw.requireCriteriaSync !== false,
      requireMemberThreads: raw.requireMemberThreads !== false,
      separateRubricAuthorship: raw.separateRubricAuthorship !== false,
      enforcePhaseGate: raw.enforcePhaseGate !== false,
      requireProofEvidence: raw.requireProofEvidence !== false,
      requiredRoles,
    };
  }

  getStageProgress(run) {
    const trace = run?.traceability || [];
    const backlog = run?.backlog || [];
    const unlocked = new Set(
      Array.isArray(run?.unlockedStages) && run.unlockedStages.length
        ? run.unlockedStages.map((s) => normalizeStage(s)).filter(Boolean)
        : ["core"],
    );
    unlocked.add("core");

    const goalByStage = { core: [], reliability: [], polish: [] };
    for (const item of trace) {
      if (item?.tier !== "goal") continue;
      const st = normalizeStage(item.phase);
      if (st) goalByStage[st].push(item);
    }

    const unprovenCoreGoals = goalByStage.core.filter(
      (g) => g.status !== "proven",
    );
    const coreCompleted =
      goalByStage.core.length > 0 && unprovenCoreGoals.length === 0;
    const reliabilityUnlocked =
      unlocked.has("reliability") ||
      (goalByStage.core.length === 0 ? true : unprovenCoreGoals.length === 0);

    const unprovenReliabilityGoals = goalByStage.reliability.filter(
      (g) => g.status !== "proven",
    );
    const reliabilityCompleted =
      reliabilityUnlocked &&
      goalByStage.reliability.length > 0 &&
      unprovenReliabilityGoals.length === 0;
    const polishUnlocked =
      unlocked.has("polish") ||
      (reliabilityUnlocked &&
        (goalByStage.reliability.length === 0
          ? true
          : unprovenReliabilityGoals.length === 0));

    const unprovenPolishGoals = goalByStage.polish.filter(
      (g) => g.status !== "proven",
    );
    const polishCompleted =
      polishUnlocked &&
      goalByStage.polish.length > 0 &&
      unprovenPolishGoals.length === 0;

    const currentStage = !reliabilityUnlocked
      ? "core"
      : !polishUnlocked
        ? "reliability"
        : "polish";

    const stages = STAGE_ORDER.map((id) => {
      const goals = goalByStage[id];
      const tasks = backlog.filter((b) => normalizeStage(b.phase) === id);
      return {
        id,
        label: STAGE_LABELS[id],
        unlocked:
          id === "core"
            ? true
            : id === "reliability"
              ? reliabilityUnlocked
              : polishUnlocked,
        completed:
          id === "core"
            ? coreCompleted
            : id === "reliability"
              ? reliabilityCompleted
              : polishCompleted,
        goalTotal: goals.length,
        goalProven: goals.filter((g) => g.status === "proven").length,
        taskTotal: tasks.length,
        taskDone: tasks.filter((t) => t.bucket === "done").length,
      };
    });

    return {
      currentStage,
      stages,
      unprovenCoreGoals: unprovenCoreGoals.map((g) => ({
        id: g.id,
        title: g.title,
        status: g.status,
      })),
      unprovenReliabilityGoals: unprovenReliabilityGoals.map((g) => ({
        id: g.id,
        title: g.title,
        status: g.status,
      })),
    };
  }

  advanceStage(runId, { stage, reason = "", force = false } = {}) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const target = normalizeStage(stage);
    if (!target || target === "core") {
      throw new Error("Target stage must be 'reliability' or 'polish'.");
    }
    const progress = this.getStageProgress(run);
    if (!force) {
      if (
        (target === "reliability" || target === "polish") &&
        progress.unprovenCoreGoals.length
      ) {
        throw new Error(
          `Cannot unlock ${target}: ${progress.unprovenCoreGoals.length} Stage 1 (Core) goal criterion(a) remain unproven (${progress.unprovenCoreGoals.map((g) => g.title).join(", ")}). Prove them first or pass force: true as Human Lead.`,
        );
      }
      if (target === "polish" && progress.unprovenReliabilityGoals.length) {
        throw new Error(
          `Cannot unlock polish: ${progress.unprovenReliabilityGoals.length} Stage 2 (Reliability) goal criterion(a) remain unproven (${progress.unprovenReliabilityGoals.map((g) => g.title).join(", ")}).`,
        );
      }
    }
    run.unlockedStages = Array.isArray(run.unlockedStages)
      ? run.unlockedStages
      : ["core"];
    if (target === "polish" && !run.unlockedStages.includes("reliability")) {
      run.unlockedStages.push("reliability");
    }
    if (!run.unlockedStages.includes(target)) {
      run.unlockedStages.push(target);
    }
    this.recordEvent(
      run,
      "stage_unlocked",
      `Unlocked stage "${STAGE_LABELS[target]}"${force ? " (Human Lead override)" : ""}${reason ? `: ${reason}` : ""}`,
    );
    this.recordCheckpoint(run, `Stage Unlocked · ${STAGE_LABELS[target]}`);
    this.saveRun(run);
    return { run, stageProgress: this.getStageProgress(run) };
  }

  dedupeCriteria(run) {
    if (!Array.isArray(run.traceability)) {
      run.traceability = [];
      return 0;
    }
    const seen = new Map();
    const deduped = [];
    let removed = 0;
    for (const item of run.traceability) {
      if (!item || typeof item !== "object") continue;
      const tier = item.tier === "goal" ? "goal" : "milestone";
      const title = String(item.title || "").trim();
      if (!title) continue;
      const key = `${tier}::${title.toLowerCase()}`;
      if (!seen.has(key)) {
        const clean = { ...item, tier, title };
        seen.set(key, deduped.length);
        deduped.push(clean);
      } else {
        removed += 1;
        const idx = seen.get(key);
        const prev = deduped[idx];
        deduped[idx] = {
          ...prev,
          rule: item.rule || prev.rule || "",
          check: item.check || prev.check || "",
          falsifier: item.falsifier || prev.falsifier || "",
          phase: item.phase || prev.phase || undefined,
          threadId: item.threadId || prev.threadId || null,
          link: item.link || prev.link || null,
          status: item.status || prev.status,
          ...(item.riskReason !== undefined
            ? { riskReason: item.riskReason }
            : {}),
          ...(Array.isArray(item.linkedRiskIds)
            ? {
                linkedRiskIds: [
                  ...new Set([
                    ...(prev.linkedRiskIds || []),
                    ...item.linkedRiskIds.filter(Boolean),
                  ]),
                ],
              }
            : {}),
          updatedAt: item.updatedAt || prev.updatedAt,
        };
      }
    }
    run.traceability = deduped;
    return removed;
  }

  computeDocHash(relPath) {
    const clean = String(relPath || "").trim();
    if (!clean) return { exists: false, hash: null, resolvedPath: null };
    const repoRoot = path.resolve(this.config.repoPath || process.cwd());
    const resolved = path.resolve(repoRoot, clean);
    const normalizedRoot = repoRoot.toLowerCase();
    const normalizedResolved = resolved.toLowerCase();
    if (
      normalizedResolved !== normalizedRoot &&
      !normalizedResolved.startsWith(normalizedRoot + path.sep)
    ) {
      return { exists: false, hash: null, resolvedPath: null };
    }
    try {
      if (!fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
        return { exists: false, hash: null, resolvedPath: resolved };
      }
      const hash = crypto
        .createHash("sha256")
        .update(fs.readFileSync(resolved))
        .digest("hex");
      return { exists: true, hash, resolvedPath: resolved };
    } catch {
      return { exists: false, hash: null, resolvedPath: resolved };
    }
  }

  ensureCriteriaSyncState(run) {
    if (!Array.isArray(run.traceability)) run.traceability = [];
    for (const item of run.traceability) {
      if (!item || typeof item !== "object") continue;
      item.tier = item.tier === "goal" ? "goal" : "milestone";
    }
    if (!run.criteriaSync || typeof run.criteriaSync !== "object") {
      const initialVersion =
        run.traceability.length || run.goal || run.context?.contract ? 1 : 0;
      const ts = run.updatedAt || run.createdAt || new Date().toISOString();
      run.criteriaSync = {
        version: initialVersion,
        updatedAt: ts,
        updatedBy: "initial",
        directorAckVersion: initialVersion,
        directorAckAt: ts,
        sourceDocs: [],
      };
    } else {
      run.criteriaSync.version = Number(run.criteriaSync.version || 0);
      run.criteriaSync.directorAckVersion = Number(
        run.criteriaSync.directorAckVersion || 0,
      );
      if (!Array.isArray(run.criteriaSync.sourceDocs)) {
        run.criteriaSync.sourceDocs = [];
      }
    }
    return run.criteriaSync;
  }

  syncContractWithCriteria(run) {
    this.ensureCriteriaSyncState(run);
    const goalItems = (run.traceability || []).filter((t) => t.tier === "goal");
    const goalSummaries = goalItems.map((c) =>
      c.rule ? `${c.title}: ${c.rule}` : c.title,
    );
    if (!run.context) run.context = {};
    if (!run.context.contract) {
      run.context.contract = {
        milestoneTitle: run.title || "",
        goal: run.goal || "",
        goalCriteria: goalSummaries,
        invariants: [],
        outOfScope: [],
        preRegisteredChecks: [],
        undecidedDesignQuestions: [],
      };
    } else {
      if (run.goal) run.context.contract.goal = run.goal;
      run.context.contract.goalCriteria = goalSummaries;
    }
  }

  checkCriteriaSync(run) {
    const cs = this.ensureCriteriaSyncState(run);
    const trace = run.traceability || [];
    const goalCriteriaCount = trace.filter((t) => t.tier === "goal").length;
    const milestoneCriteriaCount = trace.length - goalCriteriaCount;
    const pendingDirectorSync = cs.version > cs.directorAckVersion;
    const driftedDocs = [];
    for (const doc of cs.sourceDocs || []) {
      if (!doc?.path) continue;
      const live = this.computeDocHash(doc.path);
      if (!live.exists) {
        driftedDocs.push({ path: doc.path, reason: "missing" });
      } else if (doc.hash && live.hash !== doc.hash) {
        driftedDocs.push({
          path: doc.path,
          reason: "modified",
          syncedHash: doc.hash.slice(0, 12),
          currentHash: live.hash.slice(0, 12),
        });
      }
    }
    return {
      version: cs.version,
      updatedAt: cs.updatedAt,
      updatedBy: cs.updatedBy || "unknown",
      directorAckVersion: cs.directorAckVersion,
      directorAckAt: cs.directorAckAt || null,
      pendingDirectorSync,
      directorInSync: !pendingDirectorSync,
      goalCriteriaCount,
      milestoneCriteriaCount,
      sourceDocs: (cs.sourceDocs || []).map((d) => ({
        path: d.path,
        syncedAt: d.syncedAt || null,
      })),
      driftedDocs,
      inSync: !pendingDirectorSync && driftedDocs.length === 0,
    };
  }

  validateTeamAlignment(run) {
    this.ensureStopAndPauseState(run);
    this.syncTeamMembers(run);
    const definition = this.normalizeTeamDefinition(run.teamDefinition);
    run.teamDefinition = definition;
    const criteriaSync = this.checkCriteriaSync(run);

    const issues = [];
    const members = run.teamMembers || [];
    const nonRetired = members.filter((m) => m.status !== "retired");
    const active = nonRetired.filter((m) => m.status === "active");
    const paused = nonRetired.filter((m) => m.status === "paused");
    const isRunning = run.status === "running" && !run.paused;

    if (isRunning && paused.length) {
      issues.push({
        code: "paused_member",
        severity: "high",
        message: `${paused.length} team member(s) are still paused while the team is running: ${paused.map((m) => m.label || m.role).join(", ")}.`,
        members: paused.map((m) => m.id),
      });
    }

    if (isRunning && (run.mode === "live" || nonRetired.length > 0)) {
      const roleMatches = (memberRole, requiredRole) => {
        if (memberRole === requiredRole) return true;
        if (
          requiredRole === "consolidator" &&
          (memberRole === "reviewer" || memberRole === "critic")
        )
          return true;
        return false;
      };
      for (const role of definition.requiredRoles) {
        if (!active.some((m) => roleMatches(m.role, role))) {
          issues.push({
            code: "missing_required_role",
            severity: "high",
            message: `Required role "${role}" has no active team member.`,
            role,
          });
        }
      }
    }

    if (isRunning && definition.requireMemberThreads) {
      const missingThreads = active.filter((m) => !m.threadId);
      if (missingThreads.length) {
        issues.push({
          code: "missing_member_thread",
          severity: "high",
          message: `${missingThreads.length} active team member(s) have no T3 thread represented: ${missingThreads.map((m) => m.label || m.role).join(", ")}.`,
          members: missingThreads.map((m) => m.id),
        });
      }
    }

    if (isRunning && definition.singleWriter) {
      const activeWorkers = active.filter((m) => m.role === "worker");
      if (activeWorkers.length > 1) {
        issues.push({
          code: "duplicate_writer",
          severity: "high",
          message: `Single-writer rule violated: ${activeWorkers.length} active workers (${activeWorkers.map((m) => m.label || m.id).join(", ")}).`,
          members: activeWorkers.map((m) => m.id),
        });
      }
    }

    if (isRunning && (definition.requireLeadershipSchedule || !definition.allowPollingSchedules)) {
      const activeScheduleIds = [
        ...new Set(
          [
            ...(Array.isArray(run.options?.boundScheduleIds)
              ? run.options.boundScheduleIds
              : []),
            ...active.flatMap((m) => m.scheduleIds || []),
          ].filter(Boolean),
        ),
      ];
      if (
        definition.requireLeadershipSchedule &&
        (run.mode === "live" || nonRetired.length > 0) &&
        !activeScheduleIds.length
      ) {
        issues.push({
          code: "missing_leadership_schedule",
          severity: "high",
          message: `Continuous leadership coaching (${definition.leadershipCheckInMinutes || 5} min) is required, but no check-in schedule is bound to the team.`,
        });
      }
      if (!definition.allowPollingSchedules && activeScheduleIds.length) {
        issues.push({
          code: "unexpected_polling_schedule",
          severity: "medium",
          message: `Team is defined as event-driven (no polling), but ${activeScheduleIds.length} schedule(s) remain bound: ${activeScheduleIds.join(", ")}.`,
          scheduleIds: activeScheduleIds,
        });
      }
    }

    if (isRunning && definition.requireTaskCriteria) {
      const openTasks = (run.backlog || []).filter(
        (b) => b.bucket === "active" || b.bucket === "next",
      );
      const missingCriteria = openTasks.filter(
        (b) => !(b.acceptanceCriteria || []).length,
      );
      if (missingCriteria.length) {
        issues.push({
          code: "tasks_missing_criteria",
          severity: "medium",
          message: `${missingCriteria.length} active/next task(s) lack acceptance criteria: ${missingCriteria.map((t) => t.title).join(", ")}.`,
          taskIds: missingCriteria.map((t) => t.id),
        });
      }
      if (!openTasks.length && !(run.traceability || []).length) {
        issues.push({
          code: "empty_board",
          severity: "medium",
          message:
            "Running team has no active/next tasks or acceptance criteria on the Studio board.",
        });
      }
    }

    if (isRunning && definition.requireCriteriaSync && criteriaSync.pendingDirectorSync) {
      issues.push({
        code: "criteria_director_desync",
        severity: "high",
        message: `Criteria updated to v${criteriaSync.version} (${criteriaSync.updatedBy}), but Director has only acknowledged v${criteriaSync.directorAckVersion}. Notify or sync the Director.`,
        version: criteriaSync.version,
        directorAckVersion: criteriaSync.directorAckVersion,
      });
    }

    if (
      isRunning &&
      definition.requireCriteriaSync &&
      criteriaSync.driftedDocs.length > 0
    ) {
      issues.push({
        code: "criteria_source_doc_drift",
        severity: "high",
        message: `Linked design doc(s) changed since last criteria sync: ${criteriaSync.driftedDocs.map((d) => `${d.path} (${d.reason})`).join(", ")}. Reconcile Studio criteria with the docs.`,
        driftedDocs: criteriaSync.driftedDocs,
      });
    }

    if (
      isRunning &&
      definition.requireGoalCriteria &&
      criteriaSync.goalCriteriaCount === 0 &&
      criteriaSync.milestoneCriteriaCount > 0
    ) {
      issues.push({
        code: "missing_goal_criteria",
        severity: "medium",
        message:
          "Board has milestone/task checks but zero high-level outcome-oriented goal criteria (tier: \"goal\"). Separate enduring goal outcomes from task checks.",
      });
    }

    const trace = run.traceability || [];
    const seenKeys = new Set();
    const dupTitles = [];
    for (const item of trace) {
      if (!item?.title) continue;
      const key = `${item.tier === "goal" ? "goal" : "milestone"}::${String(item.title).trim().toLowerCase()}`;
      if (seenKeys.has(key)) dupTitles.push(item.title);
      else seenKeys.add(key);
    }
    if (dupTitles.length) {
      issues.push({
        code: "duplicate_criteria",
        severity: "medium",
        message: `Duplicate criteria detected on the board: ${[...new Set(dupTitles)].join(", ")}. Reconcile to keep one canonical row per criterion.`,
        duplicates: [...new Set(dupTitles)],
      });
    }

    if (isRunning && definition.requireGoalCriteria) {
      const uncheckableGoals = trace.filter(
        (t) =>
          t.tier === "goal" &&
          !String(t.check || "").trim() &&
          !String(t.falsifier || "").trim(),
      );
      if (uncheckableGoals.length) {
        issues.push({
          code: "goal_criteria_missing_falsifier",
          severity: "medium",
          message: `${uncheckableGoals.length} goal criterion(a) lack a concrete verification check or falsifier: ${uncheckableGoals.map((t) => t.title).join(", ")}. Specify what failure looks like so loose snapshots cannot pass a broken system.`,
          criteriaIds: uncheckableGoals.map((t) => t.id),
        });
      }
    }

    if (isRunning && definition.maxActiveTasks > 0) {
      const activeTasks = (run.backlog || []).filter(
        (b) => b.bucket === "active",
      );
      if (activeTasks.length > definition.maxActiveTasks) {
        issues.push({
          code: "wip_limit_exceeded",
          severity: "medium",
          message: `WIP focus limit exceeded: ${activeTasks.length} tasks are simultaneously active (limit ${definition.maxActiveTasks}): ${activeTasks.map((t) => t.title).join(", ")}. Focus on one slice at a time.`,
          taskIds: activeTasks.map((t) => t.id),
        });
      }
    }

    if (isRunning && definition.enforcePhaseGate) {
      const stageProg = this.getStageProgress(run);
      const unprovenCoreGoals = stageProg.unprovenCoreGoals;
      const activeLateTasks = (run.backlog || []).filter((b) => {
        if (b.bucket !== "active") return false;
        const st = normalizeStage(b.phase);
        return st === "reliability" || st === "polish";
      });
      if (unprovenCoreGoals.length && activeLateTasks.length) {
        issues.push({
          code: "premature_interface_work",
          severity: "high",
          message: `Stage-gate violation: ${activeLateTasks.length} active Stage 2/3 task(s) (${activeLateTasks.map((t) => t.title).join(", ")}) while ${unprovenCoreGoals.length} Stage 1 (Core) goal criterion(a) remain unproven (${unprovenCoreGoals.map((g) => g.title).join(", ")}). Prove core system dynamics first.`,
          taskIds: activeLateTasks.map((t) => t.id),
          criteriaIds: unprovenCoreGoals.map((g) => g.id),
        });
      }
    }

    return {
      aligned: issues.length === 0,
      issueCount: issues.length,
      definition,
      criteriaSync,
      issues,
    };
  }

  async reconcileTeam(
    runId,
    {
      teamDefinition = null,
      teamMembers = null,
      pruneDisallowedSchedules = false,
      resumeLive = true,
    } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);

    if (teamDefinition) {
      run.teamDefinition = this.normalizeTeamDefinition({
        ...(run.teamDefinition || {}),
        ...teamDefinition,
      });
    } else {
      run.teamDefinition = this.normalizeTeamDefinition(run.teamDefinition);
    }

    if (Array.isArray(teamMembers)) {
      this.syncTeamMembers(run, teamMembers);
    } else {
      this.syncTeamMembers(run);
    }
    this.dedupeCriteria(run);

    let reactivated = [];
    let prunedSchedules = [];
    if (!run.paused && run.status === "running") {
      reactivated = this.reconcileTeamMembers(run, { targetStatus: "active" });
      if (
        pruneDisallowedSchedules &&
        !run.teamDefinition.allowPollingSchedules
      ) {
        const removed = new Set(
          Array.isArray(run.options?.boundScheduleIds)
            ? run.options.boundScheduleIds
            : [],
        );
        if (run.options) run.options.boundScheduleIds = [];
        for (const m of run.teamMembers || []) {
          if (m.status === "retired") continue;
          for (const sid of m.scheduleIds || []) removed.add(sid);
          m.scheduleIds = [];
        }
        prunedSchedules = [...removed];
      }
    }

    let liveDispatched = false;
    if (reactivated.length && resumeLive && run.mode === "live") {
      try {
        liveDispatched = await this.dispatchLiveTeamControl(
          run,
          "resume_team",
          {
            resumeNote: "Team reconciled to match its defined roster.",
          },
        );
      } catch (err) {
        this.recordEvent(
          run,
          "live_resume_warn",
          `Live reconcile webhook warning: ${err.message}`,
        );
      }
    }

    const alignment = this.validateTeamAlignment(run);
    this.recordEvent(
      run,
      "team_reconciled",
      alignment.aligned
        ? "Team reconciled — roster and board match definition."
        : `Team reconciled with ${alignment.issueCount} alignment issue(s).`,
    );
    this.saveRun(run);
    return { run, reactivated, prunedSchedules, liveDispatched, alignment };
  }

  normalizeTeamMember(member, fallbackIdx = 0) {
    if (!member || typeof member !== "object") return null;
    const role = String(member.role || "worker").trim() || "worker";
    const status = ["active", "paused", "retired"].includes(member.status)
      ? member.status
      : "active";
    const scheduleIds = Array.isArray(member.scheduleIds)
      ? [...new Set(member.scheduleIds.map((s) => String(s).trim()).filter(Boolean))]
      : [];
    const threadId = member.threadId ? String(member.threadId).trim() : null;
    const id =
      (member.id && String(member.id).trim()) ||
      (threadId ? `${role}:${threadId}` : `${role}-${fallbackIdx + 1}`);
    return {
      id,
      role,
      label: String(member.label || role).trim(),
      threadId,
      link: member.link || null,
      model: member.model || null,
      scheduleIds,
      status,
      updatedAt: member.updatedAt || new Date().toISOString(),
    };
  }

  syncTeamMembers(run, explicitMembers = null) {
    const existing = Array.isArray(explicitMembers)
      ? explicitMembers
      : Array.isArray(run.teamMembers)
        ? run.teamMembers
        : [];
    const normalized = [];
    const upsert = (candidate) => {
      const m = this.normalizeTeamMember(candidate, normalized.length);
      if (!m) return;
      const idx = normalized.findIndex(
        (x) =>
          (m.threadId && x.threadId && x.threadId === m.threadId) ||
          x.id === m.id,
      );
      if (idx >= 0) {
        normalized[idx] = {
          ...normalized[idx],
          ...m,
          scheduleIds: [
            ...new Set([
              ...(normalized[idx].scheduleIds || []),
              ...(m.scheduleIds || []),
            ]),
          ],
          updatedAt: new Date().toISOString(),
        };
      } else {
        normalized.push(m);
      }
    };

    for (const m of existing) upsert(m);

    if (run.context?.controlThreadId) {
      upsert({
        id: "director",
        role: "director",
        label: "Director",
        threadId: run.context.controlThreadId,
        link: run.context.controlThreadLink || null,
        status: run.paused ? "paused" : "active",
      });
    }
    const workerThreadId =
      run.options?.attachedThreadId ||
      run.nodes?.loops?.threads?.[0]?.threadId ||
      null;
    if (workerThreadId) {
      upsert({
        id: "worker",
        role: "worker",
        label: "Worker",
        threadId: workerThreadId,
        link: run.nodes?.loops?.threads?.[0]?.link || null,
        model: run.nodes?.loops?.threads?.[0]?.model || null,
        status: run.paused ? "paused" : "active",
      });
    }
    const reviewerThread = run.nodes?.evaluator?.threads?.[0] || null;
    if (reviewerThread?.threadId) {
      upsert({
        id: "reviewer",
        role: "reviewer",
        label: "Reviewer",
        threadId: reviewerThread.threadId,
        link: reviewerThread.link || null,
        model: reviewerThread.model || null,
        scheduleIds: Array.isArray(run.options?.boundScheduleIds)
          ? run.options.boundScheduleIds
          : [],
        status: run.paused ? "paused" : "active",
      });
    }

    run.teamMembers = normalized;
    return run.teamMembers;
  }

  reconcileTeamMembers(run, { targetStatus = "active" } = {}) {
    this.syncTeamMembers(run);
    const changed = [];
    const now = new Date().toISOString();
    for (const m of run.teamMembers) {
      if (m.status === "retired") continue;
      if (m.status !== targetStatus) {
        m.status = targetStatus;
        m.updatedAt = now;
        changed.push(m);
      }
    }
    return changed;
  }

  collectTeamControlTargets(run) {
    this.syncTeamMembers(run);
    const activeOrPaused = (run.teamMembers || []).filter(
      (m) => m.status !== "retired",
    );
    const workerThreadId =
      run.options?.attachedThreadId ||
      run.nodes?.loops?.threads?.[0]?.threadId ||
      activeOrPaused.find((m) => m.role === "worker")?.threadId ||
      null;
    const reviewerThreadId =
      run.nodes?.evaluator?.threads?.[0]?.threadId ||
      activeOrPaused.find((m) => m.role === "reviewer")?.threadId ||
      null;
    const threadIds = [
      ...new Set(
        [
          workerThreadId,
          reviewerThreadId,
          run.context?.controlThreadId,
          ...activeOrPaused.map((m) => m.threadId),
        ].filter(Boolean),
      ),
    ];
    const scheduleIds = [
      ...new Set(
        [
          ...(Array.isArray(run.options?.boundScheduleIds)
            ? run.options.boundScheduleIds
            : []),
          ...activeOrPaused.flatMap((m) => m.scheduleIds || []),
        ].filter(Boolean),
      ),
    ];
    return {
      workerThreadId,
      reviewerThreadId,
      threadIds,
      scheduleIds,
      members: activeOrPaused.map((m) => ({
        id: m.id,
        role: m.role,
        label: m.label,
        threadId: m.threadId,
        scheduleIds: m.scheduleIds,
        status: m.status,
      })),
    };
  }

  reportActivity(runId, { id, role, model, state, work }) {
    const run = this.getRun(runId);
    if (
      !run ||
      typeof id !== "string" ||
      !/^[a-z0-9_-]{1,60}$/i.test(id || "") ||
      !["worker", "thinking", "consolidator", "auditor"].includes(role) ||
      !["running", "blocked", "waiting", "finished"].includes(state) ||
      typeof model !== "string" ||
      !model ||
      typeof work !== "string" ||
      !work.trim()
    )
      throw Error("Invalid activity");
    run.activity ||= {};
    run.activity["agent-" + id] = {
      id,
      role,
      model: model.slice(0, 80),
      state,
      work: work.slice(0, 600),
    };
    this.saveRun(run);
    return { ok: true };
  }

  // ================= CRITERIA, THINKING, BACKLOG & RISKS =================
  linkDesignThread(
    runId,
    {
      threadId,
      link,
      title,
      rule,
      check,
      falsifier = undefined,
      phase = undefined,
      evidence = undefined,
      artifacts = undefined,
      status = "testing",
      tier = "milestone",
      riskReason = undefined,
      linkedRiskIds = undefined,
      updatedBy = "user",
      acknowledgeByDirector = false,
      overrideEvidence = false,
    },
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const definition = this.normalizeTeamDefinition(run.teamDefinition);
    const actorNorm = String(updatedBy || "")
      .trim()
      .toLowerCase();
    if (
      definition.separateRubricAuthorship &&
      (actorNorm === "worker" || actorNorm === "builder")
    ) {
      throw new Error(
        "Rubric authorship separation: Lead Builders cannot author, modify, or self-prove Studio goal/milestone criteria. Raise a risk for the Independent Critic or Human Lead instead.",
      );
    }
    const cs = this.ensureCriteriaSyncState(run);
    const validTier = tier === "goal" ? "goal" : "milestone";
    const validPhase = normalizeStage(phase);
    const validStatus = ["proven", "testing", "open", "risk"].includes(status)
      ? status
      : "testing";
    const cleanTitle = String(title || "Design thread").trim();
    const existingIdx = run.traceability.findIndex(
      (t) =>
        (t.tier === "goal" ? "goal" : "milestone") === validTier &&
        String(t.title || "").trim().toLowerCase() === cleanTitle.toLowerCase(),
    );
    const prev = existingIdx >= 0 ? run.traceability[existingIdx] : null;
    const effectiveEvidence =
      evidence !== undefined ? String(evidence || "").trim() : prev?.evidence || "";
    const effectiveFalsifier =
      falsifier !== undefined
        ? String(falsifier || "").trim()
        : prev?.falsifier || "";
    if (
      definition.requireProofEvidence &&
      validTier === "goal" &&
      validStatus === "proven" &&
      !overrideEvidence
    ) {
      if (!effectiveEvidence || !effectiveFalsifier) {
        throw new Error(
          `Proof gate blocked: cannot mark goal criterion "${cleanTitle}" as proven without concrete whole-artifact evidence and a declared falsifier (or pass overrideEvidence: true as Human Lead).`,
        );
      }
    }

    const now = new Date().toISOString();
    const entry = {
      id: `tr-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 4)}`,
      tier: validTier,
      threadId: threadId || null,
      link: link || null,
      title: cleanTitle,
      rule: rule || prev?.rule || "",
      check: check || prev?.check || "",
      ...(falsifier !== undefined
        ? { falsifier: String(falsifier || "").trim() }
        : prev?.falsifier
          ? { falsifier: prev.falsifier }
          : {}),
      ...(evidence !== undefined
        ? { evidence: String(evidence || "").trim() }
        : prev?.evidence
          ? { evidence: prev.evidence }
          : {}),
      ...(artifacts !== undefined
        ? { artifacts: normalizeArtifacts(artifacts, prev?.artifacts || []) }
        : prev?.artifacts?.length
          ? { artifacts: prev.artifacts }
          : {}),
      ...(validPhase ? { phase: validPhase } : prev?.phase ? { phase: prev.phase } : {}),
      status: validStatus,
      ...(riskReason !== undefined
        ? { riskReason: String(riskReason || "").trim() }
        : {}),
      ...(Array.isArray(linkedRiskIds)
        ? { linkedRiskIds: [...new Set(linkedRiskIds.filter(Boolean))] }
        : {}),
      updatedAt: now,
    };
    if (existingIdx >= 0)
      run.traceability[existingIdx] = {
        ...run.traceability[existingIdx],
        ...entry,
        id: run.traceability[existingIdx].id,
      };
    else run.traceability.push(entry);
    this.dedupeCriteria(run);

    if (
      validTier === "goal" &&
      normalizeStage(entry.phase) === "core" &&
      validStatus === "proven" &&
      run.counters
    ) {
      run.counters.patchesWithoutCoreProgress = 0;
    }

    if (
      threadId &&
      !run.nodes.design.threads.some((t) => t.threadId === threadId)
    ) {
      run.nodes.design.threads.push({
        threadId,
        link,
        model: "Design Partner",
        sliceId: title?.slice(0, 18),
      });
    }

    cs.version += 1;
    cs.updatedAt = now;
    cs.updatedBy = updatedBy || "user";
    if (acknowledgeByDirector || updatedBy === "director") {
      cs.directorAckVersion = cs.version;
      cs.directorAckAt = now;
    }
    this.syncContractWithCriteria(run);

    this.recordEvent(
      run,
      "design_linked",
      `Updated ${validTier === "goal" ? "Goal" : "Milestone"} criteria (v${cs.version}): ${entry.title} (${entry.status})`,
    );
    this.saveRun(run);
    return run;
  }

  async updateCriteria(
    runId,
    {
      goal = undefined,
      criteria = undefined,
      replaceTier = null,
      sourceDocs = undefined,
      updatedBy = "user",
      acknowledgeByDirector = false,
      notifyDirector = false,
      overrideEvidence = false,
      summary = "",
    } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const definition = this.normalizeTeamDefinition(run.teamDefinition);
    const actorNorm = String(updatedBy || "")
      .trim()
      .toLowerCase();
    if (
      definition.separateRubricAuthorship &&
      (actorNorm === "worker" || actorNorm === "builder") &&
      (Array.isArray(criteria) || (typeof goal === "string" && goal.trim()))
    ) {
      throw new Error(
        "Rubric authorship separation: implementation workers cannot author or modify Studio goal/milestone criteria. Raise a risk for the Consolidator or Human Lead instead.",
      );
    }
    const cs = this.ensureCriteriaSyncState(run);
    const now = new Date().toISOString();

    if (typeof goal === "string" && goal.trim()) {
      run.goal = goal.trim();
    }

    if (Array.isArray(criteria)) {
      // Pre-validate proof evidence gate before mutating state
      if (definition.requireProofEvidence && !overrideEvidence) {
        for (const raw of criteria) {
          if (!raw || typeof raw !== "object") continue;
          const title = String(raw.title || "").trim();
          if (!title) continue;
          const tier = raw.tier === "goal" ? "goal" : "milestone";
          if (tier === "goal" && raw.status === "proven") {
            const existing =
              (raw.id && run.traceability.find((t) => t.id === raw.id)) ||
              run.traceability.find(
                (t) =>
                  (t.tier === "goal" ? "goal" : "milestone") === tier &&
                  String(t.title || "").trim().toLowerCase() ===
                    title.toLowerCase(),
              );
            const effEvidence =
              raw.evidence !== undefined
                ? String(raw.evidence || "").trim()
                : existing?.evidence || "";
            const effFalsifier =
              raw.falsifier !== undefined
                ? String(raw.falsifier || "").trim()
                : existing?.falsifier || "";
            if (!effEvidence || !effFalsifier) {
              throw new Error(
                `Proof gate blocked: cannot mark goal criterion "${title}" as proven without concrete whole-artifact evidence and a declared falsifier (or pass overrideEvidence: true as Human Lead).`,
              );
            }
          }
        }
      }

      if (replaceTier === "all") {
        run.traceability = [];
      } else if (replaceTier === "goal" || replaceTier === "milestone") {
        run.traceability = run.traceability.filter(
          (t) => t.tier !== replaceTier,
        );
      }

      for (const raw of criteria) {
        if (!raw || typeof raw !== "object") continue;
        const title = String(raw.title || "").trim();
        if (!title) continue;
        const tier = raw.tier === "goal" ? "goal" : "milestone";
        const validPhase = normalizeStage(raw.phase);
        const status = ["proven", "testing", "open", "risk"].includes(
          raw.status,
        )
          ? raw.status
          : "open";
        const idxById = raw.id
          ? run.traceability.findIndex((t) => t.id === raw.id)
          : -1;
        const idxByTitle = run.traceability.findIndex(
          (t) =>
            (t.tier === "goal" ? "goal" : "milestone") === tier &&
            String(t.title || "").trim().toLowerCase() === title.toLowerCase(),
        );
        const idx = idxById >= 0 ? idxById : idxByTitle;
        const prev = idx >= 0 ? run.traceability[idx] : null;
        const entry = {
          id:
            raw.id ||
            `tr-${tier === "goal" ? "g" : "m"}-${crypto.randomUUID().slice(0, 6)}`,
          tier,
          threadId: raw.threadId || null,
          link: raw.link || null,
          title,
          rule: String(raw.rule || prev?.rule || "").trim(),
          check: String(raw.check || prev?.check || "").trim(),
          ...(raw.falsifier !== undefined
            ? { falsifier: String(raw.falsifier || "").trim() }
            : prev?.falsifier
              ? { falsifier: prev.falsifier }
              : {}),
          ...(raw.evidence !== undefined
            ? { evidence: String(raw.evidence || "").trim() }
            : prev?.evidence
              ? { evidence: prev.evidence }
              : {}),
          ...(raw.artifacts !== undefined
            ? { artifacts: normalizeArtifacts(raw.artifacts, prev?.artifacts || []) }
            : prev?.artifacts?.length
              ? { artifacts: prev.artifacts }
              : {}),
          ...(validPhase ? { phase: validPhase } : prev?.phase ? { phase: prev.phase } : {}),
          status,
          ...(raw.riskReason !== undefined
            ? { riskReason: String(raw.riskReason || "").trim() }
            : {}),
          ...(Array.isArray(raw.linkedRiskIds)
            ? { linkedRiskIds: [...new Set(raw.linkedRiskIds.filter(Boolean))] }
            : {}),
          updatedAt: now,
        };
        if (idx >= 0) {
          run.traceability[idx] = {
            ...run.traceability[idx],
            ...entry,
            id: run.traceability[idx].id,
          };
        } else {
          run.traceability.push(entry);
        }
        if (
          tier === "goal" &&
          normalizeStage(entry.phase) === "core" &&
          status === "proven" &&
          run.counters
        ) {
          run.counters.patchesWithoutCoreProgress = 0;
        }
      }
      this.dedupeCriteria(run);
    }

    if (Array.isArray(sourceDocs)) {
      const seen = new Set();
      const nextDocs = [];
      for (const item of sourceDocs) {
        const docPath = String(
          typeof item === "string" ? item : item?.path || "",
        ).trim();
        if (!docPath || seen.has(docPath.toLowerCase())) continue;
        seen.add(docPath.toLowerCase());
        const live = this.computeDocHash(docPath);
        nextDocs.push({
          path: docPath,
          hash: live.hash,
          syncedAt: now,
        });
      }
      cs.sourceDocs = nextDocs;
    } else if (cs.sourceDocs?.length) {
      // Refresh hashes of already-linked docs when criteria are explicitly updated
      cs.sourceDocs = cs.sourceDocs.map((d) => {
        const live = this.computeDocHash(d.path);
        return {
          path: d.path,
          hash: live.exists ? live.hash : d.hash,
          syncedAt: now,
        };
      });
    }

    cs.version += 1;
    cs.updatedAt = now;
    cs.updatedBy = updatedBy || "user";
    if (acknowledgeByDirector || updatedBy === "director") {
      cs.directorAckVersion = cs.version;
      cs.directorAckAt = now;
    }
    this.syncContractWithCriteria(run);

    this.recordEvent(
      run,
      "criteria_updated",
      `Criteria updated to v${cs.version} (${run.traceability.filter((t) => t.tier === "goal").length} goal, ${run.traceability.filter((t) => t.tier !== "goal").length} milestone)${summary ? ` — ${summary}` : ""}`,
    );
    this.recordCheckpoint(run, `Criteria v${cs.version}`);
    this.saveRun(run);

    let notified = false;
    if (notifyDirector) {
      this.syncTeamMembers(run);
      const directorMember = (run.teamMembers || []).find(
        (m) => m.role === "director" && m.status !== "retired",
      );
      const directorThreadId =
        run.context?.controlThreadId || directorMember?.threadId || null;
      const goalCriteria = run.traceability.filter((t) => t.tier === "goal");
      const milestoneCriteria = run.traceability.filter(
        (t) => t.tier !== "goal",
      );
      if (run.mode === "live" && directorThreadId) {
        try {
          await notifyDirectorCriteriaSync({
            threadId: directorThreadId,
            runId: run.id,
            title: run.title,
            version: cs.version,
            goal: run.goal,
            goalCriteria,
            milestoneCriteria,
            sourceDocs: cs.sourceDocs || [],
            summary,
            env: this.env,
          });
          notified = true;
        } catch (err) {
          this.recordEvent(
            run,
            "criteria_notify_warn",
            `Could not directly message Director thread: ${err.message}`,
          );
        }
      }
      if (!notified && run.mode === "live") {
        try {
          notified = await this.postToStudioWebhook({
            action: "criteria_updated",
            runId: run.id,
            title: run.title,
            version: cs.version,
            directorThreadId,
            summary,
          });
        } catch (err) {
          this.recordEvent(
            run,
            "criteria_notify_warn",
            `Criteria webhook warning: ${err.message}`,
          );
        }
      }
    }

    return {
      run,
      criteriaSync: this.checkCriteriaSync(run),
      alignment: this.validateTeamAlignment(run),
      notified,
    };
  }

  acknowledgeCriteria(
    runId,
    {
      version = null,
      actor = "director",
      note = "",
      refreshSourceDocs = false,
    } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const cs = this.ensureCriteriaSyncState(run);
    const now = new Date().toISOString();
    const targetVersion =
      version !== null && version !== undefined
        ? Math.min(Number(version), cs.version)
        : cs.version;
    cs.directorAckVersion = Math.max(cs.directorAckVersion || 0, targetVersion);
    cs.directorAckAt = now;
    if (refreshSourceDocs && Array.isArray(cs.sourceDocs)) {
      cs.sourceDocs = cs.sourceDocs.map((d) => {
        const live = this.computeDocHash(d.path);
        return {
          path: d.path,
          hash: live.exists ? live.hash : d.hash,
          syncedAt: now,
        };
      });
    }
    this.recordEvent(
      run,
      "criteria_acknowledged",
      `Criteria v${cs.directorAckVersion} acknowledged by ${actor}${note ? `: ${note}` : ""}`,
    );
    this.saveRun(run);
    return {
      run,
      criteriaSync: this.checkCriteriaSync(run),
      alignment: this.validateTeamAlignment(run),
    };
  }

  async spawnThinking(runId, { topic, contextNotes = "" }) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (!topic?.trim())
      throw new Error("Topic is required to start a Thinking Partner thread.");

    run.thinkingThreads = run.thinkingThreads || [];
    const template = this.getTemplateForRun(run);
    let launched;
    const webhookUrl =
      this.env.STUDIO_WEBHOOK_URL || process.env.STUDIO_WEBHOOK_URL;

    if (run.mode === "live" && webhookUrl) {
      await this.postToStudioWebhook({
        action: "spawn_thinking",
        runId: run.id,
        templateId: template.id,
        topic: topic.trim(),
        contextNotes: contextNotes.trim(),
      });
      launched = {
        threadId: `pending-think-${crypto.randomUUID().slice(0, 6)}`,
        link: null,
        title: `Think · ${topic.trim()}`,
        topic: topic.trim(),
        model: "Webhook (launching…)",
      };
    } else if (run.mode === "live") {
      launched = await launchThinkingThread({
        config: this.config,
        template,
        run,
        topic: topic.trim(),
        contextNotes: contextNotes.trim(),
        env: this.env,
      });
    } else {
      const fakeId = `preview-think-${crypto.randomUUID().slice(0, 6)}`;
      launched = {
        threadId: fakeId,
        link: null,
        title: `Think · ${topic.trim()}`,
        topic: topic.trim(),
        model: "Preview Thinking Partner",
      };
    }

    const entry = {
      threadId: launched.threadId,
      link: launched.link,
      title: launched.title,
      topic: launched.topic,
      model: launched.model,
      status: "running",
      createdAt: new Date().toISOString(),
    };
    run.thinkingThreads.unshift(entry);
    run.nodes.design.threads.unshift({
      threadId: entry.threadId,
      link: entry.link,
      model: entry.model,
      sliceId: topic.trim().slice(0, 22),
    });
    run.activeEdge = "director->thinking";
    this.recordEvent(
      run,
      "thinking_spawned",
      `Spawned Thinking Partner: "${topic.trim()}"`,
    );
    this.saveRun(run);
    return { run, thread: entry };
  }

  async spawnRiskSession(
    runId,
    { riskId = null, criterionId = null } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);

    let target = null;
    let topic = "";
    let contextNotes = "";

    if (riskId) {
      target = (run.risks || []).find((r) => r.id === riskId);
      if (!target) throw new Error(`Risk not found: ${riskId}`);
      if (target.solvingThread?.link) {
        return { run, thread: target.solvingThread, existing: true };
      }
      topic = `Solve risk · ${target.title}`;
      const historyLines = (target.history || [])
        .slice(-5)
        .map((h) => `- [${h.status}] ${h.note}`)
        .join("\n");
      contextNotes = [
        `DEDICATED PROBLEM-SOLVING SESSION FOR STUDIO RISK (${target.id})`,
        `Risk: ${target.title}`,
        `Severity: ${target.severity} | Status: ${target.status} | Owner: ${target.owner}`,
        target.detail ? `Details & evidence: ${target.detail}` : "",
        historyLines ? `Recent history:\n${historyLines}` : "",
        `Goal: Diagnose the root cause and design tradeoff with the user, decide the clean solution, and update Studio (studio_update_risk / studio_update_criteria / studio_update_backlog) once decided.`,
      ]
        .filter(Boolean)
        .join("\n");
    } else if (criterionId) {
      target = (run.traceability || []).find((t) => t.id === criterionId);
      if (!target) throw new Error(`Criterion not found: ${criterionId}`);
      if (target.solvingThread?.link) {
        return { run, thread: target.solvingThread, existing: true };
      }
      topic = `Solve risk · ${target.title}`;
      contextNotes = [
        `DEDICATED PROBLEM-SOLVING SESSION FOR AT-RISK CRITERION (${target.id})`,
        `Criterion (${target.tier || "milestone"}): ${target.title}`,
        target.riskReason ? `Why it needs user input: ${target.riskReason}` : "",
        target.rule ? `Rule: ${target.rule}` : "",
        target.check ? `Success check: ${target.check}` : "",
        `Goal: Walk through the tradeoff with the user, decide the clean path forward, and update Studio (studio_update_criteria / studio_update_risk) once decided.`,
      ]
        .filter(Boolean)
        .join("\n");
    } else {
      throw new Error("riskId or criterionId is required.");
    }

    const template = this.getTemplateForRun(run);
    let launched;
    const bridgeReady = getOrchestratorStatus(this.env).available;
    const webhookUrl =
      this.env.STUDIO_WEBHOOK_URL || process.env.STUDIO_WEBHOOK_URL;

    if (run.mode === "live" && bridgeReady) {
      try {
        launched = await launchThinkingThread({
          config: this.config,
          template,
          run,
          topic,
          contextNotes,
          env: this.env,
        });
      } catch (err) {
        if (!webhookUrl) throw err;
        this.recordEvent(
          run,
          "risk_session_fallback",
          `Direct T3 bridge unavailable (${err.message}); dispatching via webhook.`,
        );
      }
    }
    if (!launched && run.mode === "live" && webhookUrl) {
      await this.postToStudioWebhook({
        action: "spawn_thinking",
        runId: run.id,
        templateId: template.id,
        topic,
        contextNotes,
      });
      launched = {
        threadId: `pending-risk-${crypto.randomUUID().slice(0, 6)}`,
        link: null,
        title: topic.slice(0, 56),
        topic,
        model: "Webhook (launching…)",
      };
    }
    if (!launched) {
      const fakeId = `preview-risk-${crypto.randomUUID().slice(0, 6)}`;
      launched = {
        threadId: fakeId,
        link: null,
        title: topic.slice(0, 56),
        topic,
        model: "Preview Problem Solver",
      };
    }

    const entry = {
      threadId: launched.threadId,
      link: launched.link,
      title: launched.title,
      topic: launched.topic,
      model: launched.model,
      status: "running",
      createdAt: new Date().toISOString(),
    };

    target.solvingThread = entry;
    run.thinkingThreads = run.thinkingThreads || [];
    run.thinkingThreads.unshift(entry);
    run.activeEdge = "director->thinking";
    this.recordEvent(
      run,
      "risk_session_spawned",
      `Opened T3 problem-solving session for "${target.title}"`,
    );
    this.saveRun(run);
    return { run, thread: entry, existing: false };
  }

  async handToConsolidator(
    runId,
    {
      title,
      rule,
      check,
      status = "testing",
      tier = "milestone",
      threadId = null,
      link = null,
      backlogTitle = "",
      backlogBucket = "next",
      backlogNotes = "",
      notifyConsolidator = false,
    },
  ) {
    const run = this.linkDesignThread(runId, {
      threadId,
      link,
      title,
      rule,
      check,
      status,
      tier,
    });
    run.thinkingThreads = run.thinkingThreads || [];
    if (threadId) {
      const th = run.thinkingThreads.find((t) => t.threadId === threadId);
      if (th) th.status = "settled";
    }

    let backlogNote = "";
    if (backlogTitle?.trim()) {
      this.updateBacklogItem(runId, {
        title: backlogTitle.trim(),
        bucket: backlogBucket || "next",
        owner: "Worker",
        sourceLink: link || null,
        notes: backlogNotes || rule,
        acceptanceCriteria: check ? [{ text: check, status: "pending" }] : [],
      });
      backlogNote = `[${backlogBucket}] ${backlogTitle.trim()}`;
    }

    let notified = false;
    const consolidatorThreadId =
      run.nodes.evaluator?.threads?.[0]?.threadId || null;
    if (notifyConsolidator && run.mode === "live" && consolidatorThreadId) {
      await notifyConsolidatorThread({
        threadId: consolidatorThreadId,
        title,
        rule,
        check,
        backlogNote,
        sourceLink: link || "",
        env: this.env,
      });
      notified = true;
    }

    run.activeEdge = "thinking->consolidator";
    this.recordEvent(
      run,
      "consolidated",
      `Handed settled rule to Consolidator: "${title}"${notified ? " (notified)" : ""}`,
    );
    this.saveRun(run);
    return { run, notified };
  }

  normalizeAcceptanceCriteria(list, existing = []) {
    if (!Array.isArray(list)) return Array.isArray(existing) ? existing : [];
    return list
      .map((item, idx) => {
        if (typeof item === "string") {
          const text = item.trim();
          if (!text) return null;
          const prev = existing.find(
            (e) => e.text.toLowerCase() === text.toLowerCase(),
          );
          return {
            id: prev?.id || `ac-${crypto.randomUUID().slice(0, 6)}`,
            text,
            status: prev?.status || "pending",
            evidence: prev?.evidence || "",
            updatedAt: new Date().toISOString(),
          };
        }
        const text = String(item?.text || "").trim();
        if (!text) return null;
        const prev = item.id
          ? existing.find((e) => e.id === item.id)
          : existing.find((e) => e.text.toLowerCase() === text.toLowerCase());
        const st = ["pending", "passed", "failed"].includes(item.status)
          ? item.status
          : prev?.status || "pending";
        return {
          id:
            item.id ||
            prev?.id ||
            `ac-${idx + 1}-${crypto.randomUUID().slice(0, 4)}`,
          text,
          status: st,
          evidence:
            item.evidence !== undefined
              ? String(item.evidence)
              : prev?.evidence || "",
          updatedAt: new Date().toISOString(),
        };
      })
      .filter(Boolean);
  }

  updateBacklogItem(
    runId,
    {
      id = null,
      title,
      bucket = "next",
      owner = "Lead Builder",
      phase = undefined,
      sourceLink = null,
      notes = "",
      acceptanceCriteria = undefined,
      overrideStageGate = false,
      overrideWip = false,
    },
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    run.backlog = run.backlog || [];
    const definition = this.normalizeTeamDefinition(run.teamDefinition);
    const validBucket = ["active", "next", "deferred", "done"].includes(bucket)
      ? bucket
      : "next";
    const validPhase = normalizeStage(phase);

    const existingIdx = id
      ? run.backlog.findIndex((b) => b.id === id)
      : run.backlog.findIndex(
          (b) => b.title.toLowerCase() === String(title || "").toLowerCase(),
        );
    const prev = existingIdx >= 0 ? run.backlog[existingIdx] : null;
    const effectiveTitle = title || prev?.title || "Untitled task";
    const effectiveStage = validPhase || normalizeStage(prev?.phase);

    if (validBucket === "active") {
      if (definition.enforcePhaseGate && !overrideStageGate && effectiveStage) {
        const prog = this.getStageProgress(run);
        const stageInfo = prog.stages.find((s) => s.id === effectiveStage);
        if (stageInfo && !stageInfo.unlocked) {
          const blockers =
            effectiveStage === "reliability" || prog.unprovenCoreGoals.length
              ? prog.unprovenCoreGoals
              : prog.unprovenReliabilityGoals;
          throw new Error(
            `Stage gate blocked: cannot activate Stage "${STAGE_LABELS[effectiveStage]}" task "${effectiveTitle}" while earlier goal criteria remain unproven (${blockers.map((g) => g.title).join(", ")}). Prove Stage 1 Core first, or pass overrideStageGate: true as Human Lead.`,
          );
        }
      }

      if (definition.maxActiveTasks > 0 && !overrideWip) {
        const otherActive = run.backlog.filter(
          (b) => b.bucket === "active" && (!prev || b.id !== prev.id),
        );
        if (otherActive.length >= definition.maxActiveTasks) {
          throw new Error(
            `WIP focus limit (${definition.maxActiveTasks}): "${otherActive[0].title}" is already active. Finish, move to Up Next, or defer it before activating "${effectiveTitle}" (or pass overrideWip: true).`,
          );
        }
      }
    }

    if (existingIdx >= 0) {
      run.backlog[existingIdx] = {
        ...prev,
        ...(title ? { title } : {}),
        bucket: validBucket,
        owner: owner || prev.owner,
        ...(validPhase ? { phase: validPhase } : {}),
        sourceLink: sourceLink ?? prev.sourceLink,
        notes: notes || prev.notes,
        acceptanceCriteria:
          acceptanceCriteria !== undefined
            ? this.normalizeAcceptanceCriteria(
                acceptanceCriteria,
                prev.acceptanceCriteria || [],
              )
            : prev.acceptanceCriteria || [],
        updatedAt: new Date().toISOString(),
      };
    } else {
      run.backlog.push({
        id: id || `bl-${crypto.randomUUID().slice(0, 6)}`,
        title: effectiveTitle,
        bucket: validBucket,
        owner,
        ...(validPhase ? { phase: validPhase } : {}),
        sourceLink,
        notes,
        acceptanceCriteria: this.normalizeAcceptanceCriteria(
          acceptanceCriteria || [],
          [],
        ),
        updatedAt: new Date().toISOString(),
      });
    }

    this.recordEvent(
      run,
      "backlog_updated",
      `Roadmap [${validBucket}${effectiveStage ? ` · ${effectiveStage}` : ""}]: ${effectiveTitle}`,
    );
    this.saveRun(run);
    return run;
  }

  updateTaskCriterion(
    runId,
    {
      taskId,
      criterionId = null,
      text = "",
      status = "pending",
      evidence = undefined,
      remove = false,
    },
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    const task = (run.backlog || []).find((b) => b.id === taskId);
    if (!task) throw new Error(`Task not found: ${taskId}`);
    task.acceptanceCriteria = task.acceptanceCriteria || [];

    if (remove && criterionId) {
      task.acceptanceCriteria = task.acceptanceCriteria.filter(
        (c) => c.id !== criterionId,
      );
      task.updatedAt = new Date().toISOString();
      this.saveRun(run);
      return run;
    }

    const validStatus = ["pending", "passed", "failed"].includes(status)
      ? status
      : "pending";
    const existing = criterionId
      ? task.acceptanceCriteria.find((c) => c.id === criterionId)
      : null;
    if (existing) {
      if (text?.trim()) existing.text = text.trim();
      existing.status = validStatus;
      if (evidence !== undefined) existing.evidence = String(evidence);
      existing.updatedAt = new Date().toISOString();
    } else {
      if (!text?.trim())
        throw new Error("Acceptance criterion text is required.");
      task.acceptanceCriteria.push({
        id: `ac-${crypto.randomUUID().slice(0, 6)}`,
        text: text.trim(),
        status: validStatus,
        evidence: evidence ? String(evidence) : "",
        updatedAt: new Date().toISOString(),
      });
    }

    task.updatedAt = new Date().toISOString();
    this.recordEvent(
      run,
      "task_criterion_updated",
      `Task "${task.title.slice(0, 40)}" check → ${validStatus}`,
    );
    this.saveRun(run);
    return run;
  }

  upsertRisk(
    runId,
    {
      id = null,
      title,
      detail = "",
      severity = "medium",
      status = "open",
      owner = "Consolidator",
      source = "Manual",
      linkedTaskId = null,
      resolutionNote = "",
    },
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    run.risks = run.risks || [];

    const validSev = ["high", "medium", "low"].includes(severity)
      ? severity
      : "medium";
    const validStatus = [
      "open",
      "investigating",
      "mitigating",
      "resolved",
    ].includes(status)
      ? status
      : "open";
    const normTitle = String(title || "")
      .trim()
      .toLowerCase();

    const idx = id
      ? run.risks.findIndex((r) => r.id === id)
      : normTitle
        ? run.risks.findIndex((r) => r.title.trim().toLowerCase() === normTitle)
        : -1;

    const now = new Date().toISOString();
    if (idx >= 0) {
      const prev = run.risks[idx];
      const nextStatus = status ? validStatus : prev.status;
      const changed =
        nextStatus !== prev.status ||
        (resolutionNote && resolutionNote !== prev.resolutionNote);
      const history = Array.isArray(prev.history) ? [...prev.history] : [];
      if (changed) {
        history.push({
          at: now,
          status: nextStatus,
          note: resolutionNote || `Status changed to ${nextStatus}`,
        });
      }
      run.risks[idx] = {
        ...prev,
        ...(title ? { title: title.trim() } : {}),
        ...(detail ? { detail } : {}),
        severity: severity ? validSev : prev.severity,
        status: nextStatus,
        owner: owner || prev.owner,
        source: source || prev.source,
        linkedTaskId:
          linkedTaskId !== undefined && linkedTaskId !== null
            ? linkedTaskId
            : prev.linkedTaskId || null,
        resolutionNote:
          resolutionNote !== undefined && resolutionNote !== ""
            ? resolutionNote
            : prev.resolutionNote || "",
        history,
        updatedAt: now,
      };
    } else {
      if (!title?.trim()) throw new Error("Risk title is required.");
      run.risks.unshift({
        id: id || `rk-${crypto.randomUUID().slice(0, 6)}`,
        title: title.trim(),
        detail: detail || "",
        severity: validSev,
        status: validStatus,
        owner: owner || "Consolidator",
        source: source || "Manual",
        linkedTaskId: linkedTaskId || null,
        resolutionNote: resolutionNote || "",
        history: [
          {
            at: now,
            status: validStatus,
            note: resolutionNote || `Raised (${source || "Manual"})`,
          },
        ],
        createdAt: now,
        updatedAt: now,
      });
    }

    this.recordEvent(
      run,
      "risk_updated",
      `Risk [${validStatus}]: ${title || id}`,
    );
    this.saveRun(run);
    return run;
  }

  // ================= ANTI-GOODHART CRITIC VERDICT & PIVOT GUARD =================
  enforceCriticVerdictGuards(payload = {}) {
    const requested = ["PASS", "REVISE", "REJECT", "PIVOT_RESET"].includes(
      payload.verdict,
    )
      ? payload.verdict
      : "REVISE";
    const wholeArtifactInspected = payload.wholeArtifactInspected === true;
    const trajectoryVerified = payload.trajectoryVerified === true;
    const proxyGamingDetected = payload.proxyGamingDetected === true;
    const foundationViable = payload.foundationViable !== false;

    let effectiveVerdict = requested;
    const downgradeReasons = [];

    if (!foundationViable && requested !== "PIVOT_RESET") {
      effectiveVerdict = "PIVOT_RESET";
      downgradeReasons.push(
        "foundationViable=false escalated verdict to PIVOT_RESET.",
      );
    } else if (requested === "PASS") {
      if (proxyGamingDetected) {
        effectiveVerdict = "REJECT";
        downgradeReasons.push(
          "Downgraded from PASS to REJECT because proxyGamingDetected=true.",
        );
      } else if (!wholeArtifactInspected || !trajectoryVerified) {
        effectiveVerdict = "REVISE";
        downgradeReasons.push(
          "Downgraded from PASS to REVISE: Critic must directly inspect whole-artifact visuals/raw outputs AND verify full lifecycle trajectory before certifying PASS.",
        );
      }
    }

    return {
      requestedVerdict: requested,
      effectiveVerdict,
      downgraded: effectiveVerdict !== requested,
      downgradeNote: downgradeReasons.join(" "),
      wholeArtifactInspected,
      trajectoryVerified,
      proxyGamingDetected,
      foundationViable,
    };
  }

  async recordCriticVerdict(runId, payload = {}) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);
    const definition = this.normalizeTeamDefinition(run.teamDefinition);
    run.criticReviews = Array.isArray(run.criticReviews)
      ? run.criticReviews
      : [];
    run.counters = run.counters || {};

    const checked = this.enforceCriticVerdictGuards(payload);
    const stage =
      normalizeStage(payload.stage) || this.getStageProgress(run).currentStage;
    const artifacts = normalizeArtifacts(payload.artifacts || []);
    const findings = Array.isArray(payload.findings)
      ? payload.findings.map((f) => String(f || "").trim()).filter(Boolean)
      : [];
    const entry = {
      id: `cr-${run.criticReviews.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
      at: new Date().toISOString(),
      stage,
      requestedVerdict: checked.requestedVerdict,
      verdict: checked.effectiveVerdict,
      downgraded: checked.downgraded,
      downgradeNote: checked.downgradeNote,
      wholeArtifactInspected: checked.wholeArtifactInspected,
      trajectoryVerified: checked.trajectoryVerified,
      proxyGamingDetected: checked.proxyGamingDetected,
      foundationViable: checked.foundationViable,
      rubricAuditNote: String(payload.rubricAuditNote || "").trim(),
      findings,
      targetedFix: String(payload.targetedFix || "").trim(),
      fastestNextCheck: String(payload.fastestNextCheck || "").trim(),
      artifacts,
      model: String(payload.model || "Independent Critic").slice(0, 80),
      threadId: payload.threadId || null,
      link: payload.link || null,
    };

    run.criticReviews.push(entry);
    run.healthStatus =
      entry.verdict === "PASS"
        ? "green"
        : entry.verdict === "REVISE"
          ? "amber"
          : "red";

    let pivotTriggered = false;
    if (entry.verdict === "PASS") {
      run.counters.patchesWithoutCoreProgress = 0;
    } else if (entry.verdict === "PIVOT_RESET" || !entry.foundationViable) {
      pivotTriggered = true;
    } else {
      run.counters.patchesWithoutCoreProgress =
        Number(run.counters.patchesWithoutCoreProgress || 0) + 1;
      if (
        run.counters.patchesWithoutCoreProgress >=
        definition.maxPatchesWithoutCoreProgress
      ) {
        pivotTriggered = true;
      }
    }

    const headline =
      `Critic ${entry.verdict} (${STAGE_LABELS[stage] || stage})` +
      (entry.downgraded ? " [guard enforced]" : "") +
      (findings[0] ? ` — ${findings[0].slice(0, 90)}` : "");
    const reportLines = [
      headline,
      entry.downgradeNote ? `Guard: ${entry.downgradeNote}` : "",
      entry.rubricAuditNote ? `Audit: ${entry.rubricAuditNote}` : "",
      entry.targetedFix ? `Next fix: ${entry.targetedFix}` : "",
    ].filter(Boolean);
    this.addDirectorReport(run.id, {
      author: "director",
      kind: entry.verdict === "PASS" ? "report" : "steer",
      model: entry.model,
      headline,
      text: reportLines.join("\n"),
      threadId: entry.threadId,
      link: entry.link,
    });

    this.recordEvent(
      run,
      "critic_verdict",
      `Independent Critic verdict: ${entry.verdict}${entry.downgraded ? ` (downgraded from ${entry.requestedVerdict})` : ""}`,
    );

    if (pivotTriggered) {
      const stopReason = {
        kind: "pivot_required",
        title:
          entry.verdict === "PIVOT_RESET" || !entry.foundationViable
            ? "Foundation Pivot Needed — Critic Flagged Rotten Foundation"
            : `Pivot Check — ${run.counters.patchesWithoutCoreProgress} cycles without core progress`,
        detail:
          entry.targetedFix ||
          entry.rubricAuditNote ||
          findings[0] ||
          "Patching the current approach is not advancing Stage 1 Core goals. Choose whether to start a clean fresh approach or explicitly continue patching.",
        verdict: entry.verdict,
        criticReviewId: entry.id,
        at: new Date().toISOString(),
      };
      await this.pauseTeam(run.id, {
        reason: stopReason.title,
        stopReason,
        interruptLive: true,
      });
    } else {
      this.saveRun(run);
    }

    return {
      run,
      review: entry,
      pivotTriggered,
      patchesWithoutCoreProgress: run.counters.patchesWithoutCoreProgress || 0,
    };
  }

  async pivotApproach(
    runId,
    {
      lessonsLearned = "",
      freshHypothesis = "",
      resetTaskTitle = "",
      resetTaskCheck = "",
      resume = false,
    } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);
    run.pivots = Array.isArray(run.pivots) ? run.pivots : [];
    const pivotNum = run.pivots.length + 1;
    const now = new Date().toISOString();

    const archivedTasks = [];
    for (const task of run.backlog || []) {
      if (task.bucket === "active" || task.bucket === "next") {
        archivedTasks.push({ id: task.id, title: task.title, bucket: task.bucket });
        task.bucket = "deferred";
        task.notes = `[Archived before Pivot #${pivotNum}] ${task.notes || ""}`.trim();
        task.updatedAt = now;
      }
    }

    const pivotEntry = {
      id: `pivot-${pivotNum}`,
      at: now,
      lessonsLearned: String(lessonsLearned || "").trim(),
      freshHypothesis: String(freshHypothesis || "").trim(),
      archivedTasks,
    };
    run.pivots.push(pivotEntry);

    const newTaskTitle =
      String(resetTaskTitle || freshHypothesis || "").trim() ||
      `Clean-slate Stage 1 Core prototype (Pivot #${pivotNum})`;
    run.backlog.unshift({
      id: `bl-pivot-${pivotNum}-${crypto.randomUUID().slice(0, 4)}`,
      title: newTaskTitle,
      bucket: "active",
      phase: "core",
      owner: "Lead Builder",
      sourceLink: null,
      notes: [
        lessonsLearned ? `Lessons from prior attempt: ${lessonsLearned}` : "",
        freshHypothesis ? `Fresh hypothesis: ${freshHypothesis}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
      acceptanceCriteria: this.normalizeAcceptanceCriteria([
        resetTaskCheck ||
          "Capture whole-artifact visual & lifecycle trajectory evidence and pass Independent Critic review",
      ]),
      updatedAt: now,
    });

    run.unlockedStages = ["core"];
    run.counters.patchesWithoutCoreProgress = 0;
    run.counters.evaluatorRevisions = 0;
    run.counters.loopRetries = 0;
    run.healthStatus = "unknown";
    run.stopReason = null;
    run.pausedReason = null;
    run.lastTransition = `Pivot #${pivotNum} started — fresh Stage 1 Core prototype`;

    this.addDirectorReport(run.id, {
      author: "user",
      headline: `Started Pivot #${pivotNum}: ${newTaskTitle}`,
      text: [
        `Archived ${archivedTasks.length} prior active/next task(s) as reference benchmark.`,
        lessonsLearned ? `Lessons learned: ${lessonsLearned}` : "",
        freshHypothesis ? `Fresh hypothesis: ${freshHypothesis}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    });
    this.recordEvent(
      run,
      "foundation_pivot",
      `Pivot #${pivotNum}: archived prior approach and launched clean Stage 1 Core focus "${newTaskTitle}".`,
    );
    this.recordCheckpoint(run, `Pivot #${pivotNum} · Clean Slate`);
    this.saveRun(run);

    if (resume && run.paused) {
      await this.resumeTeam(run.id, {
        resumeNote: `Pivot #${pivotNum}: ${newTaskTitle}`,
      });
    }
    return { run, pivot: pivotEntry };
  }

  resolveSafeArtifactPath(run, rawPath) {
    const clean = String(rawPath || "").trim();
    if (!clean) return null;
    const repoRoot = path.resolve(this.config.repoPath || process.cwd());
    const runsRoot = path.resolve(this.runsDir);
    const candidates = path.isAbsolute(clean)
      ? [path.resolve(clean)]
      : [path.resolve(repoRoot, clean), path.resolve(runsRoot, clean)];
    const roots = [repoRoot.toLowerCase(), runsRoot.toLowerCase()];
    for (const candidate of candidates) {
      const lower = candidate.toLowerCase();
      const inside = roots.some(
        (root) => lower === root || lower.startsWith(root + path.sep),
      );
      if (!inside) continue;
      if (fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    }
    return null;
  }

  generateTeamBrief(runId) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);
    const tpl = this.getTemplateForRun(run);
    const def = this.normalizeTeamDefinition(run.teamDefinition);
    const stageProg = this.getStageProgress(run);
    const stageId = stageProg.currentStage;
    const stageLabel = STAGE_LABELS[stageId] || stageId;

    const stageGoals = (run.traceability || []).filter(
      (t) =>
        t.tier === "goal" &&
        (!t.phase || normalizeStage(t.phase) === stageId),
    );
    const activeTasks = (run.backlog || []).filter(
      (b) => b.bucket === "active",
    );
    const openRisks = (run.risks || []).filter((r) => r.status !== "resolved");
    const lastPivot = (run.pivots || []).slice(-1)[0] || null;
    const invariants = [
      ...new Set([
        ...(tpl?.invariants || []),
        ...(this.config.harness?.invariants || []),
      ]),
    ];

    const criteriaBlock = stageGoals.length
      ? stageGoals
          .map(
            (g, i) =>
              `${i + 1}. **${g.title}** [${g.status}]\n   - Outcome: ${g.rule || "(define)"}\n   - Verification: ${g.check || "(define)"}\n   - Falsifier (must rule out): ${g.falsifier || "(REQUIRED — specify degenerate failure mode)"}`,
          )
          .join("\n")
      : "- (Add 2–4 falsifiable Stage 1 Core goal criteria before starting work.)";

    const activeTaskBlock = activeTasks.length
      ? activeTasks
          .map(
            (t) =>
              `- [${t.id}] **${t.title}** (${t.phase || stageId})${t.notes ? `\n  Notes: ${t.notes}` : ""}`,
          )
          .join("\n")
      : "- (No active task yet — define ONE Stage 1 Core focus task.)";

    const builderBrief = [
      `# Lead Builder Charter — ${run.title}`,
      `**Studio runId:** \`${run.id}\` | **Current Stage:** ${stageLabel} | **Mode:** ${def.coordinationMode} (ZERO polling timers)`,
      `**Overarching Goal:** ${run.goal}`,
      lastPivot
        ? `**Active Pivot (#${run.pivots.length}):** ${lastPivot.freshHypothesis || lastPivot.lessonsLearned}`
        : "",
      ``,
      `## Your Single Active Focus (WIP = ${def.maxActiveTasks})`,
      activeTaskBlock,
      ``,
      `## Locked ${stageLabel} Criteria & Falsifiers`,
      criteriaBlock,
      ``,
      `## Non-Negotiable Rules`,
      `- **Own hypothesis → code → experiments → visual/raw captures end-to-end.** Prefer deleting or rethinking broken rules over adding compensating constants.`,
      `- **Stage Gate (${stageLabel}):** Do NOT build Stage 2 (Reliability) or Stage 3 (Interface/Polish) work while Stage 1 Core criteria remain unproven. Studio enforces this in code.`,
      `- **No Rubric Authorship:** NEVER edit, weaken, or mark goal/milestone criteria \`proven\`. Raise a risk via \`studio_update_risk\` if a check seems flawed.`,
      `- **Whole-Artifact Evidence Required:** Before requesting Critic review, capture reproducible whole-artifact outputs (visual screenshots / full lifecycle trajectories, NOT just aggregate counters) and pass them to the Critic.`,
      `- **Pivot Honesty:** If 2 revision cycles do not move core outcomes, STOP patching and tell the Critic/Lead so we can decide whether to start clean.`,
      ...invariants.map((inv) => `- ${inv}`),
      openRisks.length
        ? `\n## Open Risks to Watch\n${openRisks.map((rk) => `- [${rk.severity}] ${rk.title}`).join("\n")}`
        : "",
      ``,
      `## Reporting to Studio`,
      `- Update factual status via \`studio_activity\` (role: \`"worker"\`), update per-task checks via \`studio_update_backlog\`, and raise blockers via \`studio_update_risk\`.`,
      `- When your candidate + whole-artifact captures are ready, post a brief summary via \`studio_report\` and wake the **Independent Critic** (event-driven — never on a timer).`,
    ]
      .filter(Boolean)
      .join("\n");

    const criticBrief = [
      `# Independent Critic Charter — ${run.title}`,
      `**Studio runId:** \`${run.id}\` | **Current Stage:** ${stageLabel} | **Fresh-Context Event-Driven Review (ZERO polling)**`,
      `**Overarching Goal:** ${run.goal}`,
      ``,
      `## Locked ${stageLabel} Criteria & Falsifiers`,
      criteriaBlock,
      ``,
      `## Mandatory Adversarial Audit Protocol`,
      `1. **Inspect the Whole Artifact First:** Open and inspect actual visual captures / raw lifecycle trajectories / diffs — NEVER certify from summary counters alone.`,
      `2. **Test Every Falsifier:** Actively try to break the claim. Could a frozen, stunted, or degenerate system pass these metrics?`,
      `3. **Audit Foundation Viability:** Is the approach emerging from clean, simple rules — or accumulating fragile patches on a rotten foundation? If patching isn't working, set \`foundationViable: false\` and return \`verdict: "PIVOT_RESET"\`.`,
      `4. **Record Verdict in Studio:** Call MCP tool \`studio_critic_verdict\` with \`runId: "${run.id}"\`, \`verdict\` (\`PASS | REVISE | REJECT | PIVOT_RESET\`), \`wholeArtifactInspected\`, \`trajectoryVerified\`, \`proxyGamingDetected\`, \`foundationViable\`, \`artifacts\`, \`findings\`, \`targetedFix\`, and \`fastestNextCheck\`.`,
      `5. **Proving Criteria:** Only mark a goal criterion \`proven\` via \`studio_update_criteria\` (\`updatedBy: "critic"\`) with concrete \`evidence\` and attached \`artifacts\` after whole-artifact verification passes.`,
      `6. **Stay Strictly Read-Only:** Never edit runtime code. Never schedule 5-minute polling check-ins.`,
    ].join("\n");

    return {
      runId: run.id,
      title: run.title,
      templateId: tpl.id,
      templateName: tpl.name,
      currentStage: stageId,
      stageLabel,
      coordinationMode: def.coordinationMode,
      maxActiveTasks: def.maxActiveTasks,
      maxPatchesWithoutCoreProgress: def.maxPatchesWithoutCoreProgress,
      builderBrief,
      criticBrief,
    };
  }

  // ================= ON-REQUEST TEAM HEALTH AUDIT =================
  async runHealthAudit(
    runId,
    { reason = "Manual audit requested", forceNotify = false } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.auditorRunning)
      return {
        run,
        audit: (run.healthAudits || []).slice(-1)[0] || null,
        skipped: true,
      };

    run.auditorRunning = true;
    run.auditorError = null;
    run.healthAudits = run.healthAudits || [];
    this.recordEvent(
      run,
      "health_audit_start",
      `Started Team Health Audit (${reason})`,
    );
    this.saveRun(run);

    const webhookUrl =
      this.env.STUDIO_WEBHOOK_URL || process.env.STUDIO_WEBHOOK_URL;
    if (run.mode === "live" && webhookUrl) {
      try {
        await this.postToStudioWebhook({
          action: "health_audit",
          runId: run.id,
          templateId: run.templateId,
          title: run.title,
          reason,
          totalInterventions: (run.interventions || []).length,
        });
        this.recordEvent(
          run,
          "health_audit_dispatched",
          "Dispatched Team Health Audit to orchestrator webhook.",
        );
        this.saveRun(run);
        return { run, dispatched: true };
      } catch (err) {
        run.auditorRunning = false;
        run.auditorError = err.message;
        this.recordEvent(
          run,
          "health_audit_error",
          `Health audit webhook failed: ${err.message}`,
        );
        this.saveRun(run);
        throw err;
      }
    }

    try {
      const template = this.getTemplateForRun(run);
      const prompt = buildHealthAuditorPrompt({
        run,
        reason,
        config: this.config,
        template,
      });
      const res = await this.invokeModelNode(run, {
        stepId: `health-audit-${run.healthAudits.length + 1}`,
        stepType: "auditor",
        title: `Team Health Audit #${run.healthAudits.length + 1} · ${run.title.slice(0, 32)}`,
        roleKey: "auditor",
        prompt,
        outputSchema: TEAM_HEALTH_SCHEMA,
      });

      return this.recordHealthAuditResult(runId, {
        ...res.output,
        reason,
        threadId: res.threadId,
        link: res.link,
        model: res.model,
        forceNotify,
      });
    } catch (err) {
      run.auditorRunning = false;
      run.auditorError = err.message;
      this.recordEvent(
        run,
        "health_audit_error",
        `Health audit failed: ${err.message}`,
      );
      this.saveRun(run);
      throw err;
    }
  }

  async recordHealthAuditResult(runId, payload) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    run.healthAudits = run.healthAudits || [];

    const health = ["green", "amber", "red"].includes(payload.health)
      ? payload.health
      : "amber";
    const entry = {
      id: `ha-${run.healthAudits.length + 1}`,
      at: new Date().toISOString(),
      reason: payload.reason || "Team Health Audit",
      interventionsAtAudit: (run.interventions || []).length,
      threadId: payload.threadId || null,
      link: payload.link || null,
      model: payload.model || "Team Health Auditor",
      health,
      trajectory: payload.trajectory || "converging",
      headline: payload.headline || "Team health audit completed.",
      summary: payload.summary || "",
      risks: Array.isArray(payload.risks) ? payload.risks : [],
      recommendedAction: payload.recommendedAction || "",
      notifyDirector: Boolean(payload.notifyDirector),
      directorNotified: false,
    };

    run.healthAudits.push(entry);
    run.healthStatus = health;
    run.auditorRunning = false;
    run.auditorError = null;
    run.risks = run.risks || [];
    for (const r of entry.risks) {
      const exists = run.risks.some(
        (x) =>
          x.title.trim().toLowerCase() ===
          String(r.title || "")
            .trim()
            .toLowerCase(),
      );
      if (!exists && r.title) {
        this.upsertRisk(runId, {
          title: r.title,
          detail: r.detail || "",
          severity: r.severity || "medium",
          status: "open",
          owner: "Consolidator",
          source: `Health Audit #${run.healthAudits.length}`,
        });
      }
    }
    this.recordEvent(
      run,
      "health_audit_done",
      `Team Health: ${health.toUpperCase()} (${entry.trajectory}) — ${entry.headline}`,
    );
    this.saveRun(run);
    await this.checkStopConditions(run);
    return { run, audit: entry };
  }

  normalizeDirectorReport(raw) {
    if (!raw || typeof raw !== "object") return null;
    const text = String(raw.text || "").trim();
    if (!text) return null;
    const author = raw.author === "user" ? "user" : "director";
    const firstSentence = text
      .replace(/\s+/g, " ")
      .split(/(?<=[.!?])\s+/)[0]
      .trim();
    const rawHeadline = String(raw.headline || firstSentence || text).trim();
    const headline =
      rawHeadline.length > 160
        ? rawHeadline.slice(0, 157).replace(/\s+\S*$/, "") + "…"
        : rawHeadline;
    return {
      id: raw.id || `rep-${Date.now().toString(36)}-${crypto.randomUUID().slice(0, 5)}`,
      at: raw.at || new Date().toISOString(),
      author,
      model: raw.model ? String(raw.model).slice(0, 80) : author === "user" ? "You" : "Director",
      headline,
      text: text.slice(0, 2000),
      threadId: raw.threadId || null,
      link: raw.link || null,
      position:
        raw.position !== undefined && raw.position !== null
          ? Number(raw.position)
          : null,
    };
  }

  addDirectorReport(
    runId,
    {
      text,
      headline = "",
      author = "director",
      kind = "report",
      model = null,
      threadId = null,
      link = null,
      position = null,
      at = null,
    } = {},
  ) {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    run.directorReports = Array.isArray(run.directorReports)
      ? run.directorReports
      : [];
    const directorMember = (run.teamMembers || []).find(
      (m) => m.role === "director" && m.status !== "retired",
    );
    const resolvedThreadId =
      threadId ||
      run.context?.controlThreadId ||
      directorMember?.threadId ||
      null;
    const resolvedLink =
      link ||
      run.context?.controlThreadLink ||
      directorMember?.link ||
      null;
    const resolvedModel =
      model ||
      (author === "user" ? "You" : directorMember?.model || "Director");

    const entry = this.normalizeDirectorReport({
      text,
      headline,
      author,
      model: resolvedModel,
      threadId: resolvedThreadId,
      link: resolvedLink,
      position,
      at,
    });
    if (!entry) throw new Error("Report text is required.");
    entry.kind = kind === "steer" ? "steer" : "report";

    if (entry.position !== null) {
      const idx = run.directorReports.findIndex(
        (r) =>
          r.position === entry.position &&
          (!r.threadId || !entry.threadId || r.threadId === entry.threadId),
      );
      if (idx >= 0) {
        run.directorReports[idx] = { ...run.directorReports[idx], ...entry, id: run.directorReports[idx].id };
        this.saveRun(run);
        return { ok: true, report: run.directorReports[idx], updated: true };
      }
    } else if (
      run.directorReports[0] &&
      run.directorReports[0].author === entry.author &&
      run.directorReports[0].text === entry.text
    ) {
      return { ok: true, report: run.directorReports[0], deduplicated: true };
    }

    run.directorReports = [entry, ...run.directorReports].slice(0, 200);
    if (entry.kind === "steer") {
      run.interventions = Array.isArray(run.interventions)
        ? run.interventions
        : [];
      run.interventions.push({
        id: entry.id,
        position: entry.position ?? run.interventions.length + 1,
        at: entry.at,
        actor: entry.author === "user" ? "human" : "reviewer",
        state: "acknowledged",
        summary: entry.headline,
      });
    }
    if (resolvedThreadId && !run.context.controlThreadId)
      run.context.controlThreadId = resolvedThreadId;
    if (resolvedLink && !run.context.controlThreadLink)
      run.context.controlThreadLink = resolvedLink;
    if (entry.author === "director") run.lastTransition = entry.headline;
    this.recordEvent(
      run,
      entry.kind === "steer" ? "intervention" : "director_report",
      entry.headline,
    );
    this.saveRun(run);
    return { ok: true, report: entry };
  }

  async syncDirectorReports(
    runId,
    { fetchMessages = fetchDirectorThreadMessages } = {},
  ) {
    const run = this.getRun(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.syncTeamMembers(run);
    const directorMember = (run.teamMembers || []).find(
      (m) => m.role === "director" && m.status !== "retired",
    );
    const threadId =
      run.context?.controlThreadId || directorMember?.threadId || null;
    if (!threadId) {
      return {
        synced: 0,
        threadId: null,
        reports: run.directorReports || [],
      };
    }

    const snap = await fetchMessages(threadId, { env: this.env });
    if (snap.link) run.context.controlThreadLink = snap.link;
    const incoming = Array.isArray(snap.messages) ? snap.messages : [];
    run.directorReports = Array.isArray(run.directorReports)
      ? run.directorReports
      : [];

    let synced = 0;
    const chronological = [...incoming].reverse();
    for (const msg of chronological) {
      const normalized = this.normalizeDirectorReport({
        ...msg,
        threadId,
        link: msg.link || snap.link || run.context?.controlThreadLink || null,
        model: msg.model || snap.model || directorMember?.model || "Director",
      });
      if (!normalized) continue;
      const existingIdx =
        normalized.position !== null
          ? run.directorReports.findIndex(
              (x) =>
                x.position === normalized.position &&
                (!x.threadId || x.threadId === threadId),
            )
          : run.directorReports.findIndex(
              (x) =>
                x.author === normalized.author && x.text === normalized.text,
            );
      if (existingIdx >= 0) {
        run.directorReports[existingIdx] = {
          ...run.directorReports[existingIdx],
          ...normalized,
          id: run.directorReports[existingIdx].id,
        };
      } else {
        run.directorReports.unshift(normalized);
        synced += 1;
      }
    }

    run.directorReports.sort((a, b) => {
      if (a.position !== null && b.position !== null && a.threadId === b.threadId) {
        return b.position - a.position;
      }
      return String(b.at || "").localeCompare(String(a.at || ""));
    });
    run.directorReports = run.directorReports.slice(0, 200);
    const latestDir = run.directorReports.find((x) => x.author === "director");
    if (latestDir) run.lastTransition = latestDir.headline;
    if (synced > 0) {
      this.recordEvent(
        run,
        "director_synced",
        `Synced ${synced} message(s) from main Director thread.`,
      );
    }
    this.saveRun(run);
    return {
      synced,
      threadId,
      link: run.context.controlThreadLink || null,
      reports: run.directorReports,
    };
  }

  ensureStopAndPauseState(run, { isLegacyAttached = false } = {}) {
    if (!run.templateId)
      run.templateId = this.config.defaultTemplate || "focused-team";
    if (typeof run.paused !== "boolean") run.paused = run.status === "paused";
    if (!("pausedAt" in run))
      run.pausedAt = run.paused
        ? run.updatedAt || new Date().toISOString()
        : null;
    if (!("pausedFromStatus" in run)) run.pausedFromStatus = null;
    if (!("pausedReason" in run)) run.pausedReason = null;
    if (typeof run.pausedAccumulatedMs !== "number")
      run.pausedAccumulatedMs = 0;
    if (!("stopReason" in run)) run.stopReason = null;
    if (!Array.isArray(run.risks)) run.risks = [];
    if (!Array.isArray(run.criticReviews)) run.criticReviews = [];
    if (!Array.isArray(run.pivots)) run.pivots = [];
    if (!Array.isArray(run.unlockedStages) || !run.unlockedStages.length)
      run.unlockedStages = ["core"];
    if (!run.counters) run.counters = {};
    if (typeof run.counters.patchesWithoutCoreProgress !== "number")
      run.counters.patchesWithoutCoreProgress = 0;
    if (!run.teamDefinition)
      run.teamDefinition = this.normalizeTeamDefinition();
    if (!Array.isArray(run.teamMembers)) run.teamMembers = [];
    if (!Array.isArray(run.directorReports)) run.directorReports = [];
    this.ensureCriteriaSyncState(run);

    if (!run.stopBudget) {
      const sc = resolveStopConditions(this.config, run.profile);
      run.stopBudget = {
        ...sc,
        baselineInterventions: isLegacyAttached
          ? (run.interventions || []).length
          : 0,
        baselineStartedAt: isLegacyAttached
          ? new Date().toISOString()
          : run.createdAt || new Date().toISOString(),
        extendedCount: 0,
      };
    }
    return run;
  }

  getStopGuardMetrics(run) {
    this.ensureStopAndPauseState(run);
    const sb = run.stopBudget;
    const steersUsed = Math.max(
      0,
      (run.interventions || []).length - Number(sb.baselineInterventions || 0),
    );
    const steersMax = Math.max(1, Number(sb.maxInterventions || 25));

    const startMs = Date.parse(
      sb.baselineStartedAt || run.createdAt || new Date().toISOString(),
    );
    const refNow =
      run.paused && run.pausedAt ? Date.parse(run.pausedAt) : Date.now();
    const activeMs = Math.max(
      0,
      refNow - startMs - Number(run.pausedAccumulatedMs || 0),
    );
    const minutesUsed = Math.floor(activeMs / 60_000);
    const minutesMax = Math.max(1, Number(sb.maxRunMinutes || 120));

    const trace = run.traceability || [];
    const backlog = run.backlog || [];
    const allCriteriaProven =
      trace.length > 0 && trace.every((t) => t.status === "proven");
    const allBacklogDone =
      backlog.length > 0 &&
      backlog.every((b) => b.bucket === "done" || b.bucket === "deferred");

    let pressure = "ok";
    if (
      run.stopReason ||
      run.healthStatus === "red" ||
      steersUsed >= steersMax ||
      minutesUsed >= minutesMax
    ) {
      pressure = "tripped";
    } else if (
      steersUsed / steersMax >= 0.8 ||
      minutesUsed / minutesMax >= 0.8 ||
      run.healthStatus === "amber"
    ) {
      pressure = "warn";
    }

    return {
      steersUsed,
      steersMax,
      minutesUsed,
      minutesMax,
      stopOnRedHealth: sb.stopOnRedHealth !== false,
      requireReviewBeforeNextCycle: sb.requireReviewBeforeNextCycle !== false,
      allCriteriaProven,
      allBacklogDone,
      extendedCount: Number(sb.extendedCount || 0),
      pressure,
    };
  }

  async dispatchLiveTeamControl(run, action, extra = {}) {
    const webhookUrl =
      this.env.STUDIO_WEBHOOK_URL || process.env.STUDIO_WEBHOOK_URL;
    if (run.mode !== "live" || !webhookUrl) return false;
    const targets = this.collectTeamControlTargets(run);
    if (!targets.threadIds.length && !targets.scheduleIds.length) return false;
    return this.postToStudioWebhook({
      action,
      runId: run.id,
      title: run.title,
      ...targets,
      ...extra,
    });
  }

  async pauseTeam(
    runId,
    { reason = "Paused by lead", stopReason = null, interruptLive = true } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);

    const alreadyPaused = run.paused && run.status === "paused";
    if (!alreadyPaused) {
      run.pausedFromStatus =
        run.status === "paused"
          ? run.pausedFromStatus || "running"
          : run.status;
      run.pausedAt = new Date().toISOString();
    }
    run.paused = true;
    run.status = "paused";
    run.pausedReason = reason;
    if (stopReason) run.stopReason = stopReason;
    run.lastTransition = stopReason
      ? `${stopReason.title} — awaiting alignment`
      : `Paused — ${reason}`;
    this.reconcileTeamMembers(run, { targetStatus: "paused" });

    if (this.attachedMonitors.has(runId)) {
      clearInterval(this.attachedMonitors.get(runId));
      this.attachedMonitors.delete(runId);
    }

    if (!alreadyPaused) {
      this.recordCheckpoint(
        run,
        stopReason
          ? `Stopped · ${stopReason.title}`
          : "Paused (Progress Preserved)",
      );
      this.recordEvent(
        run,
        stopReason ? "deliberate_stop" : "team_paused",
        stopReason
          ? `${stopReason.title}: ${stopReason.detail}`
          : `Team paused cleanly (${reason}). Progress preserved.`,
      );
    }

    let liveDispatched = false;
    if (interruptLive && run.mode === "live") {
      try {
        liveDispatched = await this.dispatchLiveTeamControl(run, "pause_team", {
          reason,
        });
      } catch (err) {
        this.recordEvent(
          run,
          "live_pause_warn",
          `Live pause webhook warning: ${err.message}`,
        );
      }
    }

    this.saveRun(run);
    return { run, liveDispatched };
  }

  async resumeTeam(runId, { resumeNote = "", resumeLive = true } = {}) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);

    if (run.pausedAt) {
      run.pausedAccumulatedMs =
        Number(run.pausedAccumulatedMs || 0) +
        Math.max(0, Date.now() - Date.parse(run.pausedAt));
    }

    const prevStatus = run.pausedFromStatus;
    run.paused = false;
    run.pausedAt = null;
    run.pausedReason = null;
    run.stopReason = null;
    run.pausedFromStatus = null;

    if (prevStatus === "waiting_human") run.status = "waiting_human";
    else if (run.status !== "completed") run.status = "running";

    run.lastTransition = resumeNote
      ? `Resumed — ${resumeNote}`
      : "Team resumed from preserved checkpoint";
    const reactivated = this.reconcileTeamMembers(run, {
      targetStatus: "active",
    });
    this.recordEvent(
      run,
      "team_resumed",
      `Workflow resumed${resumeNote ? `: ${resumeNote}` : "."}${reactivated.length ? ` Activated ${reactivated.length} member(s).` : ""}`,
    );

    let liveDispatched = false;
    if (resumeLive && run.mode === "live") {
      try {
        liveDispatched = await this.dispatchLiveTeamControl(
          run,
          "resume_team",
          { resumeNote },
        );
      } catch (err) {
        this.recordEvent(
          run,
          "live_resume_warn",
          `Live resume webhook warning: ${err.message}`,
        );
      }
    }

    const isAttachedLive =
      run.mode === "live" &&
      run.options?.attachedThreadId &&
      run.options?.attachedNodeId &&
      run.nodes?.[run.options.attachedNodeId]?.status === "running";

    if (isAttachedLive) {
      this.saveRun(run);
      this.startAttachedMonitor(
        run.id,
        run.options.attachedNodeId,
        run.options.attachedThreadId,
      );
      return { run, liveDispatched };
    }

    this.saveRun(run);
    if (
      run.status === "running" &&
      !run.options?.isDemo &&
      !run.options?.observer
    ) {
      await this.advance(runId);
    }
    return { run, liveDispatched };
  }

  async extendStopBudget(
    runId,
    { addInterventions = 10, addMinutes = 60, resumeNote = "" } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);

    const addI = Math.max(0, Number(addInterventions) || 0);
    const addM = Math.max(0, Number(addMinutes) || 0);
    const metrics = this.getStopGuardMetrics(run);

    run.stopBudget.maxInterventions =
      Math.max(run.stopBudget.maxInterventions, metrics.steersUsed) + addI;
    run.stopBudget.maxRunMinutes =
      Math.max(run.stopBudget.maxRunMinutes, metrics.minutesUsed) + addM;
    run.stopBudget.extendedCount =
      Number(run.stopBudget.extendedCount || 0) + 1;
    if (run.stopReason?.kind === "red_health") {
      run.stopBudget.acknowledgedRedAuditId =
        (run.healthAudits || []).slice(-1)[0]?.id || null;
    }

    this.recordEvent(
      run,
      "budget_extended",
      `Extended stop budget (+${addI} steers, +${addM}m).`,
    );
    this.saveRun(run);
    return this.resumeTeam(runId, {
      resumeNote:
        resumeNote || `Budget extended (+${addI} steers / +${addM}m).`,
    });
  }

  async freezeForReview(
    runId,
    { reason = "Frozen for human review & alignment" } = {},
  ) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);
    const template = this.getTemplateForRun(run);

    if (this.attachedMonitors.has(runId)) {
      clearInterval(this.attachedMonitors.get(runId));
      this.attachedMonitors.delete(runId);
    }

    let liveDispatched = false;
    if (run.mode === "live") {
      try {
        liveDispatched = await this.dispatchLiveTeamControl(run, "pause_team", {
          reason,
        });
      } catch (err) {
        this.recordEvent(
          run,
          "live_pause_warn",
          `Live freeze webhook warning: ${err.message}`,
        );
      }
    }

    run.paused = false;
    run.pausedAt = null;
    run.pausedReason = null;
    run.currentNode = "gate_review";
    run.nodes.gate_review.status = "waiting_human";
    run.nodes.gate_review.startedAt =
      run.nodes.gate_review.startedAt || new Date().toISOString();
    run.status = "waiting_human";
    run.stopReason = {
      kind: "convergence_review",
      title: `${template.humanReviewLabel || "Review"} & Alignment Required`,
      detail: reason,
      at: new Date().toISOString(),
    };
    run.lastTransition = `Frozen for ${template.humanReviewLabel || "Review"} & Alignment`;
    this.recordCheckpoint(
      run,
      `Frozen for ${template.humanReviewLabel || "Review"}`,
    );
    this.recordEvent(
      run,
      "frozen_review",
      `Workflow stopped cleanly for ${template.humanReviewLabel || "review"}: ${reason}`,
    );
    this.saveRun(run);
    return { run, liveDispatched };
  }

  async checkStopConditions(run) {
    this.ensureStopAndPauseState(run);
    if (
      run.paused ||
      run.status === "completed" ||
      run.status === "waiting_human"
    )
      return null;

    const m = this.getStopGuardMetrics(run);
    const latestAudit = (run.healthAudits || []).slice(-1)[0] || null;

    if (
      m.stopOnRedHealth &&
      run.healthStatus === "red" &&
      (!latestAudit || run.stopBudget.acknowledgedRedAuditId !== latestAudit.id)
    ) {
      const stopReason = {
        kind: "red_health",
        title: "Stopped — Team Health is RED",
        detail:
          latestAudit?.headline ||
          "Team Health Auditor flagged critical drift or stall. Align before spending more tokens.",
        at: new Date().toISOString(),
        metrics: m,
      };
      await this.pauseTeam(run.id, {
        reason: stopReason.title,
        stopReason,
        interruptLive: true,
      });
      return stopReason;
    }

    if (m.steersUsed >= m.steersMax) {
      const stopReason = {
        kind: "steer_limit",
        title: `Stopped — Steer cap reached (${m.steersUsed}/${m.steersMax})`,
        detail:
          "The team reached its steer budget without closing out. Align, extend the budget, or freeze for review.",
        at: new Date().toISOString(),
        metrics: m,
      };
      await this.pauseTeam(run.id, {
        reason: stopReason.title,
        stopReason,
        interruptLive: true,
      });
      return stopReason;
    }

    if (m.minutesUsed >= m.minutesMax) {
      const stopReason = {
        kind: "time_limit",
        title: `Stopped — Run-time cap reached (${m.minutesUsed}m/${m.minutesMax}m)`,
        detail:
          "Active wall-clock cap reached so work never drifts indefinitely. Review progress or extend the cap.",
        at: new Date().toISOString(),
        metrics: m,
      };
      await this.pauseTeam(run.id, {
        reason: stopReason.title,
        stopReason,
        interruptLive: true,
      });
      return stopReason;
    }

    if (
      m.requireReviewBeforeNextCycle &&
      m.allCriteriaProven &&
      m.allBacklogDone
    ) {
      await this.freezeForReview(run.id, {
        reason:
          "All declared criteria are proven and active roadmap items are done — human review required before starting the next cycle.",
      });
      return run.stopReason;
    }

    return null;
  }

  maybeTriggerGreaterLoop(run) {
    const gl = this.config.greaterLoop;
    if (
      !gl?.enabled ||
      gl.autoTrigger !== true ||
      run.auditorRunning ||
      run.paused
    )
      return;
    const totalIvs = (run.interventions || []).length;
    const lastAudit = (run.healthAudits || []).slice(-1)[0];
    const lastIvs = lastAudit?.interventionsAtAudit || 0;
    const minMs = (gl.minIntervalMinutes || 30) * 60_000;
    const elapsedOk =
      !lastAudit || Date.now() - Date.parse(lastAudit.at) >= minMs;
    if (totalIvs - lastIvs >= (gl.everyInterventions || 10) && elapsedOk) {
      this.runHealthAudit(run.id, {
        reason: `Greater loop triggered (${totalIvs - lastIvs} new steers)`,
      }).catch(() => {});
    }
  }

  // ================= LIVE THREAD MONITOR & PERSISTENCE =================
  startAttachedMonitor(runId, nodeId, threadId, intervalMs = 15000) {
    if (this.attachedMonitors.has(runId))
      clearInterval(this.attachedMonitors.get(runId));

    const tick = async () => {
      const run = this.runs.get(runId);
      if (!run || run.paused) {
        clearInterval(this.attachedMonitors.get(runId));
        this.attachedMonitors.delete(runId);
        return;
      }
      try {
        const reviewerThreadId =
          run.nodes.evaluator?.threads?.[0]?.threadId || null;
        const snap = await fetchThreadInterventions(threadId, {
          reviewerThreadId,
          env: this.env,
        });
        const node = run.nodes[nodeId];
        const prevItems = node.output?.[0]?.metrics?.items;
        const prevInterventions = (run.interventions || []).length;
        const branch =
          snap.branch || this.config.orchestrator?.baseBranch || "main";
        const summary = "Attached worker: " + snap.status;

        if (run.paused) return;
        run.interventions = snap.interventions.map(
          ({ position, actor, state }) => ({ position, actor, state }),
        );
        if (
          run.context?.controlThreadId &&
          run.context.controlThreadId !== threadId
        ) {
          this.syncDirectorReports(run.id).catch(() => {});
        }
        if (run.interventions.length > prevInterventions) {
          const newest = run.interventions[run.interventions.length - 1];
          this.recordEvent(
            run,
            "intervention",
            `${newest.actor} intervened (#${newest.position})`,
          );
          this.maybeTriggerGreaterLoop(run);
        }

        node.output = [
          {
            sliceId: "active-slice",
            status: snap.status === "completed" ? "ready_for_gate" : "running",
            commitSha: "HEAD",
            branch,
            summary,
            metrics: {
              branch,
              items: snap.itemCount,
              interventions: run.interventions.length,
              status: snap.status,
            },
            caveats: [],
          },
        ];

        if (snap.itemCount !== prevItems) {
          this.recordEvent(run, "live_progress", "Worker activity changed");
        }

        if (node.status === "running" && snap.status === "completed") {
          node.status = "passed";
          node.finishedAt = new Date().toISOString();
          run.context.generatorResults = [
            { threadId, link: snap.link, output: node.output[0] },
          ];
          run.activeEdge = "loops->det_gate";
          run.currentNode = "det_gate";
          run.lastTransition = "Implementation finished → Automated Harness";
          this.recordCheckpoint(run, "Implementation Finished");
          clearInterval(this.attachedMonitors.get(runId));
          this.attachedMonitors.delete(runId);

          if (run.options.autoAdvanceOnComplete) {
            this.saveRun(run);
            this.advance(runId).catch(() => {});
            return;
          }
          run.status = "paused";
        } else if (
          node.status === "running" &&
          ["failed", "cancelled", "interrupted"].includes(snap.status)
        ) {
          if (run.paused) {
            clearInterval(this.attachedMonitors.get(runId));
            this.attachedMonitors.delete(runId);
            this.saveRun(run);
            return;
          }
          node.status = "failed";
          node.error = `Attached thread ended with status: ${snap.status}`;
          node.finishedAt = new Date().toISOString();
          run.status = "failed";
          clearInterval(this.attachedMonitors.get(runId));
          this.attachedMonitors.delete(runId);
        }

        this.saveRun(run);
        await this.checkStopConditions(run);
      } catch (err) {
        this.recordEvent(
          run,
          "monitor_warn",
          `Live thread poll warning: ${err.message}`,
        );
      }
    };

    const handle = setInterval(tick, intervalMs);
    handle.unref?.();
    this.attachedMonitors.set(runId, handle);
    tick();
  }

  loadExistingRuns() {
    for (const file of fs.readdirSync(this.runsDir)) {
      if (!file.endsWith(".json") || file.startsWith(".")) continue;
      try {
        const data = JSON.parse(
          fs.readFileSync(path.join(this.runsDir, file), "utf8"),
        );
        if (data?.id) {
          const isAttachedLive =
            data.mode === "live" &&
            data.options?.attachedThreadId &&
            data.options?.attachedNodeId &&
            data.nodes?.[data.options.attachedNodeId]?.status === "running";
          this.ensureStopAndPauseState(data, {
            isLegacyAttached: isAttachedLive,
          });
          if (
            data.status === "running" &&
            !isAttachedLive &&
            !data.options?.isDemo &&
            !data.options?.observer
          ) {
            data.status = "paused";
            data.paused = true;
          }
          this.runs.set(data.id, data);
          if (isAttachedLive && !data.paused) {
            this.startAttachedMonitor(
              data.id,
              data.options.attachedNodeId,
              data.options.attachedThreadId,
            );
          }
        }
      } catch {
        // ignore corrupt file
      }
    }
  }

  saveRun(run) {
    if (!/^[a-zA-Z0-9_-]{1,120}$/.test(run.id)) throw Error("Invalid run ID");
    run.updatedAt = new Date().toISOString();
    const file = path.join(this.runsDir, run.id + ".json");
    const tmp = file + "." + process.pid + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(run, null, 2));
    fs.renameSync(tmp, file);
    this.emit("run:update", this.summarizeRun(run));
  }

  listRuns() {
    return [...this.runs.values()]
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
      .map((r) => this.summarizeRun(r));
  }

  getRun(runId) {
    return this.runs.get(runId) || null;
  }

  getSleepWhenDone() {
    return { ...this.sleepWhenDone };
  }

  triggerLocalSleep() {
    if (process.platform === "win32") {
      const child = spawn(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Application]::SetSuspendState([System.Windows.Forms.PowerState]::Suspend, $false, $false)",
        ],
        { detached: true, stdio: "ignore", windowsHide: true },
      );
      child.unref();
      return;
    }
    throw new Error(`Sleep PC is only supported on Windows (current: ${process.platform}).`);
  }

  async checkSleepWhenDone({
    checkExternalBusy = null,
    triggerSleep = null,
  } = {}) {
    if (!this.sleepWhenDone.armed) return this.getSleepWhenDone();
    this.sleepWhenDone.lastCheckAt = new Date().toISOString();

    const activeRuns = [...this.runs.values()].filter(
      (r) =>
        !r.settled &&
        !r.paused &&
        !r.options?.isDemo &&
        (r.status === "running" ||
          r.auditorRunning ||
          this.activeExecutions.has(r.id)),
    );
    let busyReason = activeRuns.length
      ? `${activeRuns.length} Studio run(s) still active`
      : null;

    if (!busyReason) {
      if (typeof checkExternalBusy === "function") {
        busyReason = await checkExternalBusy();
      } else if (
        getOrchestratorStatus(this.env).available &&
        this.config.orchestrator?.projectId
      ) {
        try {
          const res = await callOrchestratorMcp(
            "t3_thread_list",
            {
              environmentId: this.config.orchestrator.environmentId,
              projectId: this.config.orchestrator.projectId,
              statuses: ["running", "starting", "queued", "waiting"],
              includeSubagents: true,
              limit: 20,
            },
            this.env,
          );
          const liveThreads = (res.threads || []).filter((t) => !t.settled);
          if (liveThreads.length) {
            busyReason = `${liveThreads.length} T3 thread(s) still active`;
          }
        } catch (err) {
          busyReason = `Waiting for T3 check (${err.message})`;
        }
      }
    }

    if (busyReason) {
      this.sleepWhenDone.quietStreak = 0;
      this.sleepWhenDone.busyReason = busyReason;
      this.emit("sleep:update", this.getSleepWhenDone());
      return this.getSleepWhenDone();
    }

    this.sleepWhenDone.quietStreak += 1;
    this.sleepWhenDone.busyReason =
      this.sleepWhenDone.quietStreak < 2
        ? "Confirming all threads are idle before sleep…"
        : null;

    if (this.sleepWhenDone.quietStreak >= 2) {
      this.sleepWhenDone.armed = false;
      this.sleepWhenDone.status = "triggered";
      this.sleepWhenDone.triggeredAt = new Date().toISOString();
      this.sleepWhenDone.busyReason = null;
      if (this.sleepTimer) {
        clearInterval(this.sleepTimer);
        this.sleepTimer = null;
      }
      this.emit("sleep:update", this.getSleepWhenDone());
      try {
        const fn = triggerSleep || (() => this.triggerLocalSleep());
        await fn();
      } catch (err) {
        this.sleepWhenDone.error = err.message;
        this.emit("sleep:update", this.getSleepWhenDone());
      }
      return this.getSleepWhenDone();
    }

    this.emit("sleep:update", this.getSleepWhenDone());
    return this.getSleepWhenDone();
  }

  setSleepWhenDone({
    armed = true,
    intervalMs = 15000,
    checkExternalBusy = null,
    triggerSleep = null,
  } = {}) {
    if (this.sleepTimer) {
      clearInterval(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (!armed) {
      this.sleepWhenDone = {
        armed: false,
        armedAt: null,
        triggeredAt: this.sleepWhenDone.triggeredAt,
        lastCheckAt: new Date().toISOString(),
        quietStreak: 0,
        busyReason: null,
        status: "idle",
        error: null,
      };
      this.emit("sleep:update", this.getSleepWhenDone());
      return this.getSleepWhenDone();
    }

    this.sleepWhenDone = {
      armed: true,
      armedAt: new Date().toISOString(),
      triggeredAt: null,
      lastCheckAt: null,
      quietStreak: 0,
      busyReason: "Checking active team work…",
      status: "armed",
      error: null,
    };
    this.emit("sleep:update", this.getSleepWhenDone());
    const tick = () => {
      this.checkSleepWhenDone({ checkExternalBusy, triggerSleep }).catch(
        (err) => {
          this.sleepWhenDone.error = err.message;
          this.emit("sleep:update", this.getSleepWhenDone());
        },
      );
    };
    this.sleepTimer = setInterval(tick, intervalMs);
    this.sleepTimer.unref?.();
    tick();
    return this.getSleepWhenDone();
  }

  settleRun(runId, { settled = true } = {}) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    run.settled = Boolean(settled);
    run.settledAt = run.settled ? new Date().toISOString() : null;
    this.recordEvent(
      run,
      run.settled ? "goal_settled" : "goal_reopened",
      run.settled
        ? `Goal settled (hidden from active sidebar; preserved for analysis or reopening).`
        : `Goal reopened to active sidebar.`,
    );
    this.saveRun(run);
    return { ok: true, id: runId, settled: run.settled, settledAt: run.settledAt, run };
  }

  deleteRun(runId) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (this.activeExecutions.has(runId)) {
      throw new Error("Cannot delete a goal while it is actively executing. Pause it first.");
    }
    if (this.attachedMonitors.has(runId)) {
      clearInterval(this.attachedMonitors.get(runId));
      this.attachedMonitors.delete(runId);
    }
    this.runs.delete(runId);
    const file = path.join(this.runsDir, runId + ".json");
    if (fs.existsSync(file)) fs.unlinkSync(file);
    this.emit("run:update", { id: runId, deleted: true });
    return { deleted: true, id: runId };
  }

  getUserActionState(run) {
    if (!run || run.settled || run.status === "completed") {
      return { required: false, kind: null, headline: null, detail: null, ctaLabel: null, ctaTarget: null };
    }
    const tpl = this.getTemplateForRun(run);
    const reviewLabel = tpl?.humanReviewLabel || "Review";

    if (run.status === "waiting_human" && !run.paused) {
      const isDesign = run.currentNode === "gate_design";
      return {
        required: true,
        kind: isDesign ? "gate_design" : "gate_review",
        headline: isDesign
          ? "Team stopped — Waiting for your sign-off on the brief"
          : `Team stopped — Waiting for your ${reviewLabel.toLowerCase()}`,
        detail: isDesign
          ? run.context?.contract?.goal ||
            "Review the milestone scope and pre-registered checks, then approve or request revisions so the team can proceed."
          : run.context?.deliveryResult?.reviewInstructions ||
            run.stopReason?.detail ||
            "Candidate work is ready. Review/playtest and either accept or send feedback for the next cycle.",
        ctaLabel: isDesign ? "Review & approve brief" : `Open ${reviewLabel.toLowerCase()} gate`,
        ctaTarget: "gate",
      };
    }

    if (run.paused && run.stopReason?.kind === "pivot_required") {
      return {
        required: true,
        kind: "pivot_required",
        headline: `Team stopped — ${run.stopReason.title || "Foundation Pivot Decision Needed"}`,
        detail:
          run.stopReason.detail ||
          "Patching the current approach is not advancing Stage 1 Core goals. Decide whether to start a clean fresh approach or explicitly continue patching.",
        ctaLabel: "Start Fresh Approach (Pivot)",
        ctaTarget: "pivot",
      };
    }

    if (run.paused && run.stopReason) {
      return {
        required: true,
        kind: "stop_guard",
        headline: `Team stopped — ${run.stopReason.title || "Waiting for your alignment"}`,
        detail:
          run.stopReason.detail ||
          "The team hit a deliberate stop condition and will not continue until you review, extend limits, or redirect.",
        ctaLabel: "Review limits & resume",
        ctaTarget: "guard",
      };
    }

    const atRiskCriteria = (run.traceability || [])
      .map((c, index) => ({ c, index }))
      .filter(({ c }) => c.status === "risk");
    if ((run.paused || run.status === "waiting_user") && atRiskCriteria.length) {
      const first = atRiskCriteria[0];
      return {
        required: true,
        kind: "risk_decision",
        headline: `Team stopped — Waiting for your decision (${atRiskCriteria.length} item${atRiskCriteria.length === 1 ? "" : "s"} at risk)`,
        detail:
          first.c.riskReason ||
          run.pausedReason ||
          `${first.c.title} requires your input before the team can continue cleanly.`,
        ctaLabel: "Inspect decision needed",
        ctaTarget: "criterion:" + first.index,
        criterionId: first.c.id,
      };
    }

    if (run.status === "waiting_user" || (run.paused && run.pausedReason)) {
      const looksLikeUserWait =
        run.status === "waiting_user" ||
        /user|albert|decision|playtest|review|approval|align|input|choice/i.test(
          String(run.pausedReason || ""),
        );
      if (looksLikeUserWait) {
        return {
          required: true,
          kind: "waiting_user",
          headline: "Team stopped — Waiting for your input",
          detail:
            run.pausedReason ||
            "The team paused because something is expected from you before continuing.",
          ctaLabel: "Resume team",
          ctaTarget: "resume",
        };
      }
    }

    return { required: false, kind: null, headline: null, detail: null, ctaLabel: null, ctaTarget: null };
  }

  summarizeRun(run) {
    return {
      id: run.id,
      templateId: run.templateId || this.config.defaultTemplate || "focused-team",
      title: run.title,
      goal: run.goal,
      mode: run.mode,
      profile: run.profile || this.config.defaultProfile || "lean",
      status: run.status,
      currentNode: run.currentNode,
      stageProgress: this.getStageProgress(run),
      criticReviewsCount: (run.criticReviews || []).length,
      pivotsCount: (run.pivots || []).length,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
      counters: run.counters,
      activeEdge: run.activeEdge,
      lastTransition: run.lastTransition,
      historyCount: run.history.length,
      interventionsCount: (run.interventions || []).length,
      traceabilityCount: (run.traceability || []).length,
      goalCriteriaCount: (run.traceability || []).filter((t) => t.tier === "goal")
        .length,
      milestoneCriteriaCount: (run.traceability || []).filter(
        (t) => t.tier !== "goal",
      ).length,
      criteriaSync: this.checkCriteriaSync(run),
      backlogCount: (run.backlog || []).length,
      openRisksCount: (run.risks || []).filter((r) => r.status !== "resolved")
        .length,
      tasksWithoutCriteriaCount: (run.backlog || []).filter(
        (b) =>
          b.bucket !== "done" &&
          b.bucket !== "deferred" &&
          !(b.acceptanceCriteria || []).length,
      ).length,
      activeMembersCount: (run.teamMembers || []).filter(
        (m) => m.status === "active",
      ).length,
      pausedMembersCount: (run.teamMembers || []).filter(
        (m) => m.status === "paused",
      ).length,
      teamAlignment: this.validateTeamAlignment(run),
      activeThinkingCount: (run.thinkingThreads || []).filter(
        (t) => t.status === "running",
      ).length,
      healthStatus: run.healthStatus || "unknown",
      healthAuditsCount: (run.healthAudits || []).length,
      paused: Boolean(run.paused),
      pausedReason: run.pausedReason || null,
      settled: Boolean(run.settled),
      settledAt: run.settledAt || null,
      stopReason: run.stopReason || null,
      stopGuard: this.getStopGuardMetrics(run),
      userAction: this.getUserActionState(run),
      latestReport: (run.directorReports || [])[0] || null,
      reportsCount: (run.directorReports || []).length,
      controlThreadLink: run.context?.controlThreadLink || null,
      workspaceLock: this.workspaceLock.status(),
    };
  }

  createRun({
    title,
    goal,
    designQuestions,
    templateId = null,
    mode = "dry-run",
    profile = null,
    options = {},
  }) {
    const template = resolveTemplate(
      this.templates,
      templateId,
      this.config.defaultTemplate || "focused-team",
    );
    if (
      mode === "live" &&
      (!this.config.harness?.verifyCommand?.trim() ||
        !this.config.orchestrator?.projectId)
    )
      throw Error(
        "Set orchestrator.projectId and harness.verifyCommand before starting a live workflow.",
      );
    const id = `run-${new Date().toISOString().slice(0, 10)}-${crypto.randomUUID().slice(0, 6)}`;
    const nodes = {};
    for (const nid of NODE_IDS) nodes[nid] = defaultNodeState();
    const prof = resolveProfile(this.config, profile);
    const defaultPreset = template.presets?.[0] || {
      title: "New Milestone",
      goal: "Deliver verified milestone.",
      designQuestions: [],
    };
    const questions = Array.isArray(designQuestions)
      ? designQuestions.map((s) => s.trim()).filter(Boolean)
      : defaultPreset.designQuestions || [];
    const skipDesign = questions.length === 0;
    if (skipDesign) {
      nodes.design.status = "skipped";
      nodes.design.output = {
        skipped: true,
        reason:
          "No open design questions — jumped straight to Brief to save tokens.",
      };
    }

    const run = {
      id,
      templateId: template.id,
      title: title || defaultPreset.title,
      goal: goal || defaultPreset.goal,
      designQuestions: questions,
      mode: mode === "live" ? "live" : "dry-run",
      profile: prof.id,
      options,
      status: "idle",
      paused: false,
      pausedAt: null,
      pausedFromStatus: null,
      pausedReason: null,
      pausedAccumulatedMs: 0,
      stopReason: null,
      stopBudget: {
        ...prof.stopConditions,
        baselineInterventions: 0,
        baselineStartedAt: new Date().toISOString(),
        extendedCount: 0,
        ...(options.stopBudget || {}),
      },
      currentNode: skipDesign ? "contract" : "design",
      activeEdge: null,
      lastTransition: skipDesign
        ? "Design skipped (0 questions) → Contract"
        : null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      counters: {
        loopRetries: 0,
        evaluatorRuns: 0,
        evaluatorRevisions: 0,
        architectReplans: 0,
        detGateRuns: 0,
        patchesWithoutCoreProgress: 0,
      },
      context: {
        designMemos: skipDesign ? [] : null,
        contract: null,
        humanDesignFeedback: null,
        architectPlan: null,
        generatorResults: null,
        hardFail: null,
        evaluatorCritique: null,
        previousRejection: null,
        gateManifest: null,
        evaluatorVerdict: null,
        deliveryResult: null,
        reviewFeedback: null,
        revertedBranches: [],
        controlThreadId: null,
        controlThreadLink: null,
      },
      nodes,
      interventions: [],
      traceability: [],
      backlog: [],
      risks: [],
      teamDefinition: this.normalizeTeamDefinition(
        options.teamDefinition || template.defaultTeamDefinition,
      ),
      teamMembers: [],
      thinkingThreads: [],
      criticReviews: [],
      pivots: [],
      unlockedStages: ["core"],
      healthStatus: "unknown",
      healthAudits: [],
      auditorRunning: false,
      auditorError: null,
      directorReports: [],
      events: [],
      history: [],
    };

    this.recordEvent(
      run,
      "run_created",
      `Created ${run.mode} run "${run.title}" (${template.name} · ${prof.label})`,
    );
    this.runs.set(id, run);
    this.saveRun(run);
    return run;
  }

  recordEvent(run, type, message, data = null) {
    const ev = {
      id: run.events.length + 1,
      at: new Date().toISOString(),
      type,
      node: run.currentNode,
      message,
      data,
    };
    run.events.push(ev);
    this.emit("event", { runId: run.id, event: ev });
  }

  recordCheckpoint(run, label) {
    run.history.push({
      index: run.history.length,
      at: new Date().toISOString(),
      label,
      currentNode: run.currentNode,
      status: run.status,
      counters: clone(run.counters),
      context: clone(run.context),
      nodes: clone(run.nodes),
    });
  }

  rewindRun(runId, checkpointIndex) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (!run.paused) throw Error("Pause before rewinding");
    if (this.activeExecutions.has(runId))
      throw new Error("Cannot rewind while run is actively executing.");
    const snap = run.history[checkpointIndex];
    if (!snap) throw new Error(`Invalid checkpoint index: ${checkpointIndex}`);

    run.currentNode = snap.currentNode;
    run.status = "paused";
    run.paused = true;
    run.pausedFromStatus = snap.status;
    run.counters = clone(snap.counters);
    run.context = clone(snap.context);
    run.nodes = clone(snap.nodes);
    run.activeEdge = null;
    run.history = run.history.slice(0, checkpointIndex + 1);
    this.recordEvent(
      run,
      "rewind",
      `Rewound run to checkpoint #${checkpointIndex} (${snap.label})`,
    );
    this.saveRun(run);
    return run;
  }

  async resolveHumanGate(runId, { action, notes = "", editedContract = null }) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    if (run.paused || run.status !== "waiting_human")
      throw new Error(
        `Run ${runId} is not waiting at a human gate (status=${run.status}).`,
      );

    if (run.currentNode === "gate_design") {
      if (action === "approve") {
        if (editedContract) {
          run.context.contract = editedContract;
          run.nodes.contract.output = editedContract;
        }
        run.nodes.gate_design.status = "passed";
        run.nodes.gate_design.finishedAt = new Date().toISOString();
        run.nodes.gate_design.output = { decision: "approved", notes };
        run.activeEdge = "gate_design->architect";
        run.lastTransition = "Milestone Contract approved → Architect";
        run.currentNode = "architect";
        this.recordEvent(
          run,
          "human_approved",
          `Design contract approved${notes ? `: ${notes}` : ""}`,
        );
        this.recordCheckpoint(run, "After Design Approval");
        this.saveRun(run);
        return this.advance(runId);
      }
      if (action === "revise") {
        run.context.humanDesignFeedback = notes || "Refine scope and checks.";
        run.nodes.gate_design.status = "revising";
        run.nodes.gate_design.output = { decision: "revise", notes };
        run.activeEdge = "gate_design->contract";
        run.lastTransition = "Revision requested → Contract Synthesizer";
        run.currentNode = "contract";
        this.recordEvent(
          run,
          "human_revise",
          `Design revision requested: ${run.context.humanDesignFeedback}`,
        );
        this.saveRun(run);
        return this.advance(runId);
      }
      throw new Error(`Unsupported action for gate_design: ${action}`);
    }

    if (run.currentNode === "gate_review") {
      if (action === "accept") {
        run.nodes.gate_review.status = "passed";
        run.nodes.gate_review.finishedAt = new Date().toISOString();
        run.nodes.gate_review.output = { decision: "accepted", notes };
        for (const slice of run.context.architectPlan?.slices || []) {
          const task = run.backlog.find((b) => b.id === "slice-" + slice.id);
          if (task?.bucket === "active")
            task.bucket =
              slice.id === run.context.evaluatorVerdict?.winningSliceId
                ? "done"
                : "deferred";
        }
        run.status = "completed";
        run.paused = false;
        run.stopReason = null;
        run.activeEdge = null;
        run.lastTransition = "Milestone accepted";
        this.recordEvent(
          run,
          "milestone_completed",
          `Milestone accepted${notes ? `: ${notes}` : ""}`,
        );
        this.recordCheckpoint(run, "Milestone Accepted");
        this.saveRun(run);
        return run;
      }
      if (action === "feedback") {
        run.context.reviewFeedback = notes || "Iterate on next cycle.";
        run.context.humanDesignFeedback = run.context.reviewFeedback;
        run.nodes.gate_review.status = "revising";
        run.nodes.gate_review.output = {
          decision: "next_cycle",
          notes: run.context.reviewFeedback,
        };
        for (const nid of [
          "design",
          "contract",
          "gate_design",
          "architect",
          "loops",
          "det_gate",
          "evaluator",
          "delivery",
        ]) {
          run.nodes[nid] = defaultNodeState();
        }
        run.counters.loopRetries = 0;
        run.counters.evaluatorRevisions = 0;
        run.counters.architectReplans = 0;
        run.paused = false;
        run.pausedAt = null;
        run.pausedAccumulatedMs = 0;
        run.stopReason = null;
        if (run.stopBudget) {
          run.stopBudget.baselineInterventions = (
            run.interventions || []
          ).length;
          run.stopBudget.baselineStartedAt = new Date().toISOString();
          run.stopBudget.acknowledgedRedAuditId = null;
        }
        run.activeEdge = "gate_review->design";
        run.lastTransition = "Review feedback → Next milestone cycle";
        run.currentNode = "design";
        this.recordEvent(
          run,
          "review_feedback",
          `Next cycle triggered: ${run.context.reviewFeedback}`,
        );
        this.recordCheckpoint(run, "Next Cycle Seeded");
        this.saveRun(run);
        return this.advance(runId);
      }
      throw new Error(`Unsupported action for gate_review: ${action}`);
    }

    throw new Error(`Unexpected human gate node: ${run.currentNode}`);
  }

  async invokeModelNode(
    run,
    {
      stepId,
      stepType,
      title,
      roleKey,
      prompt,
      outputSchema,
      workspaceStrategy,
      extra = {},
    },
  ) {
    const prof = resolveProfile(this.config, run.profile);
    const template = this.getTemplateForRun(run);
    const effectiveConfig = {
      ...this.config,
      budgets: prof.budgets,
      orchestrator: {
        ...(this.config.orchestrator || {}),
        models: prof.models,
      },
    };
    if (run.mode === "live") {
      return runLiveNode({
        config: effectiveConfig,
        runId: run.id,
        stepId,
        title,
        roleKey,
        prompt,
        outputSchema,
        workspaceStrategy,
        env: this.env,
      });
    }
    return runDryNode({
      stepType,
      payload: { title, roleKey, maxSlices: prof.maxSlices, ...extra },
      run,
      config: effectiveConfig,
      template,
    });
  }

  async advance(runId) {
    const run = this.runs.get(runId);
    if (!run) throw new Error(`Run not found: ${runId}`);
    this.ensureStopAndPauseState(run);
    if (run.paused || run.options?.observer) return run;
    if (this.activeExecutions.has(runId)) return run;

    this.activeExecutions.add(runId);
    run.status = "running";
    this.saveRun(run);

    try {
      while (run.status === "running" && !run.paused) {
        const stopped = await this.checkStopConditions(run);
        if (stopped || run.paused || run.status !== "running") break;

        const nodeId = run.currentNode;
        if (nodeId === "gate_design" || nodeId === "gate_review") {
          run.nodes[nodeId].status = "waiting_human";
          run.nodes[nodeId].startedAt =
            run.nodes[nodeId].startedAt || new Date().toISOString();
          run.status = "waiting_human";

          if (run.mode === "live") {
            try {
              const gateThread = await openHumanGateThread({
                config: this.config,
                template: this.getTemplateForRun(run),
                run,
                gateNodeId: nodeId,
                env: this.env,
              });
              if (gateThread?.threadId) {
                run.context.controlThreadId = gateThread.threadId;
                run.context.controlThreadLink = gateThread.link;
                run.nodes[nodeId].threads.push(gateThread);
              }
            } catch (err) {
              this.recordEvent(
                run,
                "gate_thread_warn",
                `Could not auto-open gate thread: ${err.message}`,
              );
            }
          }

          this.recordEvent(
            run,
            "waiting_human",
            `Waiting for human lead (${nodeId}).`,
          );
          this.addDirectorReport(run.id, {
            author: "director",
            headline:
              nodeId === "gate_design"
                ? "Milestone brief is ready for your sign-off."
                : "Candidate build delivered — ready for your review.",
            text:
              nodeId === "gate_design"
                ? `Brief prepared for "${run.title}". Review the scope and pre-registered checks, then approve or request revisions.`
                : `Delivered candidate for "${run.title}"${run.context.deliveryResult?.artifactPath ? ` (${run.context.deliveryResult.artifactPath})` : ""}. ${run.context.deliveryResult?.reviewInstructions || "Ready for your review."}`,
          });
          this.recordCheckpoint(run, `Waiting at ${nodeId}`);
          this.saveRun(run);
          break;
        }

        await this.executeNode(run, nodeId);
      }
    } catch (err) {
      run.status = "failed";
      const cur = run.nodes[run.currentNode];
      if (cur) {
        cur.status = "failed";
        cur.error = err.message;
        cur.finishedAt = new Date().toISOString();
      }
      this.recordEvent(
        run,
        "error",
        `Node ${run.currentNode} failed: ${err.message}`,
      );
      this.saveRun(run);
    } finally {
      this.activeExecutions.delete(runId);
    }
    return run;
  }

  async executeNode(run, nodeId) {
    const node = run.nodes[nodeId];
    const template = this.getTemplateForRun(run);
    node.status = "running";
    node.startedAt = new Date().toISOString();
    node.error = null;
    node.attempts += 1;
    this.recordEvent(
      run,
      "node_start",
      `Started node: ${nodeId} (attempt ${node.attempts})`,
    );
    this.saveRun(run);

    if (nodeId === "design") {
      const results = await Promise.all(
        run.designQuestions.map((topic, idx) =>
          this.invokeModelNode(run, {
            stepId: `design-${idx + 1}`,
            stepType: "design",
            title: `Design · ${topic.slice(0, 42)}`,
            roleKey: "design",
            prompt: buildDesignMemoPrompt({
              topic,
              milestoneGoal: run.goal,
              config: this.config,
              template,
            }),
            outputSchema: DESIGN_MEMO_SCHEMA,
            extra: { topic },
          }),
        ),
      );
      node.threads = results.map((r) => ({
        threadId: r.threadId,
        link: r.link,
        model: r.model,
      }));
      node.output = results.map((r) => r.output);
      node.status = "passed";
      node.finishedAt = new Date().toISOString();
      run.context.designMemos = node.output;
      run.activeEdge = "design->contract";
      run.lastTransition = `${results.length} exploration memo(s) completed → Contract`;
      run.currentNode = "contract";
      this.recordCheckpoint(run, "After Exploration Fan-Out");
      this.saveRun(run);
      return;
    }

    if (nodeId === "contract") {
      const res = await this.invokeModelNode(run, {
        stepId: `contract-${node.attempts}`,
        stepType: "contract",
        title: `Milestone Contract · ${run.title.slice(0, 36)}`,
        roleKey: "planner",
        prompt: buildContractPrompt({
          milestoneTitle: run.title,
          milestoneGoal: [run.goal, run.context.humanDesignFeedback]
            .filter(Boolean)
            .join("\nRevision requested: "),
          designMemos: run.context.designMemos,
          config: this.config,
          template,
        }),
        outputSchema: MILESTONE_CONTRACT_SCHEMA,
        extra: { humanFeedback: run.context.humanDesignFeedback },
      });
      node.threads.push({
        threadId: res.threadId,
        link: res.link,
        model: res.model,
      });
      node.output = res.output;
      node.status = "passed";
      node.finishedAt = new Date().toISOString();
      run.context.contract = res.output;
      run.traceability = run.traceability.filter((t) => !t.fromContract);
      for (const [i, gc] of (res.output.goalCriteria || []).entries()) {
        run.traceability.push({
          id: "goal-" + i,
          tier: "goal",
          fromContract: true,
          title: gc.length > 72 ? gc.slice(0, 69) + "…" : gc,
          rule: gc,
          check: "Verified across ordinary runs/scenarios and human review.",
          status: "open",
        });
      }
      for (const [i, c] of (res.output.preRegisteredChecks || []).entries()) {
        run.traceability.push({
          id: "check-" + i,
          tier: "milestone",
          fromContract: true,
          title: c.name,
          rule: c.expectedDirection,
          check: c.matchedControl,
          status: "open",
        });
      }
      const cs = this.ensureCriteriaSyncState(run);
      cs.version += 1;
      cs.updatedAt = new Date().toISOString();
      cs.updatedBy = "contract";
      cs.directorAckVersion = cs.version;
      cs.directorAckAt = cs.updatedAt;
      run.activeEdge = "contract->gate_design";
      run.lastTransition = "Milestone Contract synthesized → Sign-Off Gate";
      run.currentNode = "gate_design";
      this.saveRun(run);
      return;
    }

    if (nodeId === "architect") {
      const prof = resolveProfile(this.config, run.profile);
      const res = await this.invokeModelNode(run, {
        stepId: `architect-${node.attempts}`,
        stepType: "architect",
        title: `Architecture Slice · ${run.title.slice(0, 36)}`,
        roleKey: "architect",
        prompt: buildArchitectPrompt({
          run,
          contract: run.context.contract,
          previousRejection: run.context.previousRejection,
          maxSlices: prof.maxSlices,
          config: this.config,
          template,
        }),
        outputSchema: ARCHITECT_PLAN_SCHEMA,
      });
      if (
        Array.isArray(res.output?.slices) &&
        res.output.slices.length > prof.maxSlices
      ) {
        res.output.slices = res.output.slices.slice(0, prof.maxSlices);
      }
      node.threads.push({
        threadId: res.threadId,
        link: res.link,
        model: res.model,
      });
      node.output = res.output;
      node.status = "passed";
      node.finishedAt = new Date().toISOString();
      run.context.architectPlan = res.output;
      for (const slice of res.output.slices) {
        const id = "slice-" + slice.id;
        if (!run.backlog.some((b) => b.id === id))
          this.updateBacklogItem(run.id, {
            id,
            title: slice.title,
            notes: slice.hypothesis,
            bucket: "active",
            phase: this.getStageProgress(run).currentStage,
            overrideWip: prof.maxSlices > 1,
            acceptanceCriteria: [slice.predictedUserEffect].filter(Boolean),
          });
      }
      run.context.hardFail = null;
      run.context.evaluatorCritique = null;
      run.counters.loopRetries = 0;
      run.counters.evaluatorRevisions = 0;
      run.activeEdge = "architect->loops";
      run.lastTransition = `Sliced into ${res.output.slices.length} worktree slice(s) → Implementation`;
      run.currentNode = "loops";
      this.recordCheckpoint(run, `After Architecture Plan #${node.attempts}`);
      this.saveRun(run);
      return;
    }

    if (nodeId === "loops") {
      const slices = run.context.architectPlan.slices;
      const results = await Promise.all(
        slices.map((slice) => {
          const isTargetHardFail =
            run.context.hardFail?.failedSliceId === slice.id;
          return this.invokeModelNode(run, {
            stepId: `loop-${slice.id}-a${node.attempts}`,
            stepType: "generator",
            title: `Worker · ${slice.title}`,
            roleKey: "generator",
            prompt: buildGeneratorPrompt({
              run,
              contract: run.context.contract,
              slice,
              critique: run.context.evaluatorCritique,
              hardFail: isTargetHardFail ? run.context.hardFail : null,
              attempt: node.attempts,
              config: this.config,
              template,
            }),
            outputSchema: GENERATOR_SLICE_SCHEMA,
            workspaceStrategy: {
              type: "worktree",
              branch: slice.branchName,
              baseRef: this.config.orchestrator?.baseBranch || "main",
              startFromOrigin: false,
            },
            extra: { slice, attempt: node.attempts },
          });
        }),
      );

      node.threads.push(
        ...results.map((r) => ({
          threadId: r.threadId,
          link: r.link,
          model: r.model,
          sliceId: r.output.sliceId,
        })),
      );
      node.output = results.map((r) => r.output);
      node.status = "passed";
      node.finishedAt = new Date().toISOString();
      run.context.generatorResults = results;
      run.activeEdge = "loops->det_gate";
      run.lastTransition = `${results.length} candidate slice(s) committed → Automated Harness`;
      run.currentNode = "det_gate";
      this.recordCheckpoint(run, `After Worker Loop #${node.attempts}`);
      this.saveRun(run);
      return;
    }

    if (nodeId === "det_gate") {
      const gateRes = await runDeterministicGate({
        run,
        slices: run.context.architectPlan.slices,
        generatorResults: run.context.generatorResults,
        config: this.config,
        template,
        workspaceLock: this.workspaceLock,
      });
      run.counters.detGateRuns += 1;
      node.output = gateRes;
      node.finishedAt = new Date().toISOString();

      if (!gateRes.passed) {
        const budgets = resolveProfile(this.config, run.profile).budgets;
        node.status = "failed";
        run.context.hardFail = gateRes;
        if (run.counters.loopRetries < budgets.maxLoopRetries) {
          run.counters.loopRetries += 1;
          run.nodes.loops.status = "revising";
          run.activeEdge = "det_gate->loops";
          run.lastTransition = `Harness hard fail → Retry Loop (${run.counters.loopRetries}/${budgets.maxLoopRetries})`;
          run.currentNode = "loops";
        } else {
          const branches = run.context.architectPlan.slices.map(
            (s) => s.branchName,
          );
          const rev = await recordBranchRevert({
            run,
            branches,
            reason: gateRes.reason,
          });
          run.context.revertedBranches.push(rev);
          if (run.counters.architectReplans >= budgets.maxArchitectReplans)
            throw Error("Verification failed. Replan budget exhausted.");
          run.context.previousRejection = {
            source: "det_gate_budget_exhausted",
            reason: gateRes.reason,
          };
          run.counters.architectReplans += 1;
          run.nodes.loops.status = "reverted";
          run.activeEdge = "evaluator->architect";
          run.lastTransition = "Retry budget exhausted → Reverted & replanning";
          run.currentNode = "architect";
        }
        this.saveRun(run);
        return;
      }

      node.status = "passed";
      run.context.hardFail = null;
      run.context.gateManifest = gateRes.manifest;
      run.activeEdge = "det_gate->evaluator";
      run.lastTransition = "Automated Harness passed → Independent Reviewer";
      run.currentNode = "evaluator";
      this.recordCheckpoint(run, `After Harness #${run.counters.detGateRuns}`);
      this.saveRun(run);
      return;
    }

    if (nodeId === "evaluator") {
      const res = await this.invokeModelNode(run, {
        stepId: `evaluator-${node.attempts}`,
        stepType: "evaluator",
        title: `Review Rubric · ${run.title.slice(0, 34)}`,
        roleKey: "evaluator",
        prompt: buildEvaluatorPrompt({
          run,
          contract: run.context.contract,
          gateManifest: run.context.gateManifest,
          config: this.config,
          template,
        }),
        outputSchema: EVALUATOR_VERDICT_SCHEMA,
        extra: { gateManifest: run.context.gateManifest },
      });

      run.counters.evaluatorRuns += 1;
      node.threads.push({
        threadId: res.threadId,
        link: res.link,
        model: res.model,
      });
      const guarded = this.enforceCriticVerdictGuards(res.output);
      const effectiveOutput = {
        ...res.output,
        requestedVerdict: guarded.requestedVerdict,
        verdict: guarded.effectiveVerdict,
        downgraded: guarded.downgraded,
        downgradeNote: guarded.downgradeNote,
      };
      node.output = effectiveOutput;
      node.finishedAt = new Date().toISOString();
      run.context.evaluatorVerdict = effectiveOutput;
      run.criticReviews = Array.isArray(run.criticReviews)
        ? run.criticReviews
        : [];
      run.criticReviews.push({
        id: `cr-${run.criticReviews.length + 1}-${crypto.randomUUID().slice(0, 4)}`,
        at: new Date().toISOString(),
        stage: this.getStageProgress(run).currentStage,
        requestedVerdict: guarded.requestedVerdict,
        verdict: guarded.effectiveVerdict,
        downgraded: guarded.downgraded,
        downgradeNote: guarded.downgradeNote,
        wholeArtifactInspected: guarded.wholeArtifactInspected,
        trajectoryVerified: guarded.trajectoryVerified,
        proxyGamingDetected: guarded.proxyGamingDetected,
        foundationViable: guarded.foundationViable,
        rubricAuditNote: effectiveOutput.rubricAuditNote || "",
        findings: effectiveOutput.findings || [],
        targetedFix: effectiveOutput.targetedFix || "",
        fastestNextCheck: effectiveOutput.fastestNextCheck || "",
        artifacts: normalizeArtifacts(run.context.gateManifest?.artifacts || []),
        model: res.model || "Independent Critic",
        threadId: res.threadId || null,
        link: res.link || null,
      });

      const verdict = guarded.effectiveVerdict;
      if (verdict === "PASS") {
        run.counters.patchesWithoutCoreProgress = 0;
        node.status = "passed";
        run.activeEdge = "evaluator->delivery";
        run.lastTransition = `Critic PASS (${effectiveOutput.winningSliceId}) → Delivery`;
        run.currentNode = "delivery";
        this.recordCheckpoint(run, "Critic PASS");
        this.saveRun(run);
        return;
      }

      const def = this.normalizeTeamDefinition(run.teamDefinition);
      run.counters.patchesWithoutCoreProgress =
        Number(run.counters.patchesWithoutCoreProgress || 0) + 1;
      if (
        verdict === "PIVOT_RESET" ||
        !guarded.foundationViable ||
        run.counters.patchesWithoutCoreProgress >=
          def.maxPatchesWithoutCoreProgress
      ) {
        node.status = "failed";
        const stopReason = {
          kind: "pivot_required",
          title:
            verdict === "PIVOT_RESET" || !guarded.foundationViable
              ? "Foundation Pivot Needed — Critic Flagged Rotten Foundation"
              : `Pivot Check — ${run.counters.patchesWithoutCoreProgress} cycles without core progress`,
          detail:
            effectiveOutput.targetedFix ||
            effectiveOutput.rubricAuditNote ||
            "Patching is not advancing Stage 1 Core goals. Decide whether to start fresh or continue.",
          verdict,
          at: new Date().toISOString(),
        };
        await this.pauseTeam(run.id, {
          reason: stopReason.title,
          stopReason,
          interruptLive: true,
        });
        return;
      }

      if (res.output.needsHumanDecision) {
        node.status = "revising";
        run.context.humanDesignFeedback =
          res.output.humanQuestion ||
          "Undecided trade-off escalated for human choice.";
        run.activeEdge = "gate_design->contract";
        run.lastTransition = "Reviewer escalated trade-off → Sign-Off Gate";
        run.currentNode = "gate_design";
        this.saveRun(run);
        return;
      }

      const budgets = resolveProfile(this.config, run.profile).budgets;
      if (
        verdict === "REVISE" &&
        run.counters.evaluatorRevisions < budgets.maxEvaluatorRevisions
      ) {
        run.counters.evaluatorRevisions += 1;
        node.status = "revising";
        run.nodes.loops.status = "revising";
        run.context.evaluatorCritique = {
          findings: res.output.findings,
          targetedFix: res.output.targetedFix,
          fastestNextCheck: res.output.fastestNextCheck,
        };
        run.activeEdge = "evaluator->loops";
        run.lastTransition = `Reviewer REVISE (${run.counters.evaluatorRevisions}/${budgets.maxEvaluatorRevisions}) → Worker`;
        run.currentNode = "loops";
        this.recordCheckpoint(
          run,
          `Reviewer REVISE #${run.counters.evaluatorRevisions}`,
        );
        this.saveRun(run);
        return;
      }

      const branches = run.context.architectPlan.slices.map(
        (s) => s.branchName,
      );
      const rev = await recordBranchRevert({
        run,
        branches,
        reason:
          verdict === "REJECT"
            ? res.output.targetedFix
            : "Revision budget exhausted.",
      });
      run.context.revertedBranches.push(rev);
      run.context.previousRejection = res.output;
      node.status = "failed";
      run.nodes.loops.status = "reverted";

      if (run.counters.architectReplans < budgets.maxArchitectReplans) {
        run.counters.architectReplans += 1;
        run.activeEdge = "evaluator->architect";
        run.lastTransition = `REJECT / Revert → Fresh Replan (${run.counters.architectReplans}/${budgets.maxArchitectReplans})`;
        run.currentNode = "architect";
        this.recordCheckpoint(
          run,
          `Rejected & Reverted #${run.counters.architectReplans}`,
        );
      } else {
        run.activeEdge = "gate_design->contract";
        run.lastTransition =
          "Replan budget exhausted → Escalated to Sign-Off Gate";
        run.currentNode = "gate_design";
      }
      this.saveRun(run);
      return;
    }

    if (nodeId === "delivery") {
      const winnerId = run.context.evaluatorVerdict.winningSliceId;
      const winnerSlice = run.context.generatorResults
        .map((r) => r.output)
        .find((o) => o.sliceId === winnerId);
      if (!winnerSlice)
        throw Error("Reviewer must identify a verified candidate");

      const lockOwner = `${run.id}:delivery`;
      await this.workspaceLock.acquire(lockOwner);
      try {
        const res = await this.invokeModelNode(run, {
          stepId: `delivery-${node.attempts}`,
          stepType: "delivery",
          title: `Delivery · ${run.title.slice(0, 34)}`,
          roleKey: "delivery",
          prompt: buildDeliveryPrompt({
            run,
            contract: run.context.contract,
            winnerSlice,
            evaluatorVerdict: run.context.evaluatorVerdict,
            gateManifest: run.context.gateManifest,
            config: this.config,
            template,
          }),
          outputSchema: DELIVERY_RESULT_SCHEMA,
          extra: { winnerSlice },
        });
        node.threads.push({
          threadId: res.threadId,
          link: res.link,
          model: res.model,
        });
        node.output = res.output;
        node.status = "passed";
        node.finishedAt = new Date().toISOString();
        run.context.deliveryResult = res.output;
        run.activeEdge = "delivery->gate_review";
        run.lastTransition = `Build delivered → ${template.humanReviewLabel || "Review"} Gate`;
        run.currentNode = "gate_review";
        this.recordCheckpoint(run, "After Delivery");
        this.saveRun(run);
      } finally {
        this.workspaceLock.release(lockOwner);
      }
      return;
    }

    throw new Error(`Unhandled node: ${nodeId}`);
  }
}
